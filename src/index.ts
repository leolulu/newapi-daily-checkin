import process from "node:process";
import {
  launchBrowserContext,
  openSitePage,
} from "./browser.js";
import { runCheckIn } from "./check-in.js";
import {
  applyRunMode,
  loadConfig,
  selectSites,
} from "./config.js";
import type { CookieImportResult } from "./cookie-loader.js";
import { resolveSiteAdapter } from "./sites/index.js";

function describeCookieResult(result: CookieImportResult): string {
  switch (result.status) {
    case "file-missing":
      return "根目录没有 cookies.txt，本次直接复用共享 user-data。";
    case "unchanged":
      return `已自动识别站点 ${result.siteId}；Cookie 与共享 user-data 一致，无需重复导入。`;
    case "imported":
      return `已自动识别站点 ${result.siteId}，导入 ${result.importedCount} 个 Cookie，替换 ${result.replacedCount} 个旧 Cookie。`;
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const selection = selectSites(config.sites, process.argv.slice(2));
  const runtime = applyRunMode(config.runtime, selection.mode);
  if (selection.listOnly) {
    for (const site of config.sites) {
      console.log(
        `${site.id}\t${site.enabled ? "启用" : "停用"}\t${site.name}\t${site.baseUrl.hostname}`,
      );
    }
    return;
  }

  console.log(
    `[配置] 运行模式：${selection.mode === "manual" ? "手动（显示并保留浏览器）" : "自动（无头运行后退出）"}`,
  );
  console.log(`[配置] 共用用户目录：${runtime.userDataDir}`);
  console.log(`[配置] 浏览器代理：${runtime.proxyServer}`);
  console.log(`[配置] 本次站点：${selection.sites.map((site) => site.id).join(", ")}`);

  const { context, cookieResult } = await launchBrowserContext(
    runtime,
    config.sites,
  );
  let contextClosed = false;
  context.once("close", () => {
    contextClosed = true;
  });
  const closeContext = async (): Promise<void> => {
    if (!contextClosed) {
      await context.close();
    }
  };
  process.once("SIGINT", () => void closeContext());
  process.once("SIGTERM", () => void closeContext());

  console.log(`[Cookie] ${describeCookieResult(cookieResult)}`);
  const keptPages = [];
  let failureCount = 0;

  try {
    for (const site of selection.sites) {
      const adapter = resolveSiteAdapter(site);
      console.log(`[${site.id}] 开始处理：${site.name}`);
      try {
        const page = await openSitePage(
          context,
          runtime,
          site,
          adapter,
        );
        console.log(`[${site.id}] 页面：${page.url()}（${await page.title()}）`);
        const result = await runCheckIn(
          adapter,
          context,
          page,
          runtime,
          site,
        );
        console.log(`[${site.id}] ${result.message}`);

        if (runtime.keepBrowserOpen) {
          keptPages.push(page);
        } else {
          await page.close();
        }
      } catch (error) {
        failureCount += 1;
        console.error(`[${site.id}] 失败：${formatError(error)}`);
      }
    }

    if (runtime.keepBrowserOpen && keptPages.length > 0) {
      console.log("[浏览器] 将保持打开；关闭浏览器窗口或按 Ctrl+C 结束程序。");
      await new Promise<void>((resolve) =>
        context.once("close", () => resolve()),
      );
    }
  } finally {
    await closeContext();
  }

  if (failureCount > 0) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(`[错误] ${formatError(error)}`);
  process.exitCode = 1;
});
