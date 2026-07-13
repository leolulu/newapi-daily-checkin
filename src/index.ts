import path from "node:path";
import { homedir } from "node:os";
import process from "node:process";
import {
  createIsolatedRequestContext,
  launchBrowserContext,
  openSitePage,
  openSitePageForManualReview,
} from "./browser.js";
import {
  AccessTokenPreflightError,
  runAccessTokenCheckIn,
  runCheckIn,
} from "./check-in.js";
import {
  applyRunMode,
  loadConfig,
  projectRoot,
  selectSites,
} from "./config.js";
import type { CookieImportResult } from "./cookie-loader.js";
import {
  describeCurrentQuota,
  describeQuotaChange,
  RunLogger,
  type RunSummary,
} from "./logger.js";
import { resolveSiteAdapter } from "./sites/index.js";
import type { CheckInResult } from "./sites/types.js";
import { createRetryContext } from "./retry.js";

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

function describeProjectPath(value: string): string {
  const relative = path.relative(projectRoot, value);
  if (relative === "") {
    return ".";
  }
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return "[项目外目录]";
  }
  return relative.split(path.sep).join("/");
}

function createEmptySummary(): RunSummary {
  return {
    totalSites: 0,
    checkedIn: 0,
    alreadyCheckedIn: 0,
    captchaRequired: 0,
    failed: 0,
    totalRewardUsd: 0,
  };
}

function describeAuthMethod(method: "access-token" | "cookie"): string {
  return method === "access-token" ? "Access Token" : "Cookie/user-data";
}

function describeNetwork(useProxy: boolean): string {
  return useProxy ? "通用代理" : "直连";
}

function listSites(): void {
  const config = loadConfig();
  const selection = selectSites(config.sites, process.argv.slice(2));
  if (!selection.listOnly) {
    throw new Error("内部错误：站点列表命令未被正确识别。");
  }
  for (const site of config.sites) {
    console.log(
      `${site.id}\t${site.enabled ? "启用" : "停用"}\t${describeNetwork(site.useProxy)}\t${site.name}\t${site.baseUrl.hostname}`,
    );
  }
}

async function runWithLogging(): Promise<void> {
  const logger = await RunLogger.create({
    logsDir: path.join(projectRoot, "logs"),
    pathRedactions: [
      { path: projectRoot, replacement: "[项目目录]" },
      { path: homedir(), replacement: "[用户目录]" },
    ],
  });
  const summary = createEmptySummary();
  let runFailed = false;

  try {
    const config = loadConfig();
    const selection = selectSites(config.sites, process.argv.slice(2));
    if (selection.listOnly) {
      throw new Error("内部错误：签到命令被识别为站点列表命令。");
    }
    for (const site of config.sites) {
      if (site.accessToken !== "") {
        logger.addSecretRedaction(site.accessToken);
        logger.addSecretRedaction(
          site.accessToken.replace(/^Bearer\s+/iu, "").trim(),
        );
      }
    }
    const runtime = applyRunMode(config.runtime, selection.mode);
    summary.totalSites = selection.sites.length;
    logger.addPathRedaction(runtime.userDataDir, "[用户数据目录]");
    logger.addPathRedaction(runtime.cookiesFile, "[Cookie 文件]");

    logger.info("日志", `文件：${describeProjectPath(logger.logFile)}`);
    logger.info(
      "配置",
      `运行模式：${selection.mode === "manual" ? "手动（显示并保留浏览器）" : "自动（无头运行后退出）"}`,
    );
    logger.info(
      "配置",
      `共用用户目录：${describeProjectPath(runtime.userDataDir)}`,
    );
    logger.info("配置", `通用代理：${runtime.proxyServer}`);
    logger.info(
      "配置",
      `直连站点：${selection.sites.filter((site) => !site.useProxy).map((site) => site.id).join(", ") || "无"}`,
    );
    logger.info(
      "配置",
      `本次站点：${selection.sites.map((site) => site.id).join(", ")}`,
    );
    logger.info(
      "配置",
      `重试策略：单请求最多尝试 ${runtime.retryMaxAttempts} 次；基础等待=${runtime.retryBaseDelayMs}ms；单站预算=${runtime.retrySiteBudgetMs}ms`,
    );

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
    const closeOnSignal = (): void => void closeContext();
    process.once("SIGINT", closeOnSignal);
    process.once("SIGTERM", closeOnSignal);

    logger.info("Cookie", describeCookieResult(cookieResult));
    const keptPages: Awaited<ReturnType<typeof openSitePage>>[] = [];
    const accessTokenContexts = new Map<
      boolean,
      Awaited<ReturnType<typeof createIsolatedRequestContext>>
    >();
    const accessTokenContextErrors = new Map<boolean, string>();
    const accessTokenProxyModes = new Set(
      selection.sites
        .filter((site) => site.accessToken !== "")
        .map((site) => site.useProxy),
    );
    for (const useProxy of accessTokenProxyModes) {
      try {
        accessTokenContexts.set(
          useProxy,
          await createIsolatedRequestContext(runtime, useProxy),
        );
        logger.info(
          "AT",
          `已创建独立无 Cookie 请求上下文（${describeNetwork(useProxy)}）。`,
        );
      } catch (error) {
        const contextError = formatError(error);
        accessTokenContextErrors.set(useProxy, contextError);
        logger.warn(
          "AT",
          `无法创建${describeNetwork(useProxy)}请求上下文，将使用 Cookie 兜底：${contextError}`,
        );
      }
    }

    try {
      for (const site of selection.sites) {
        const adapter = resolveSiteAdapter(site);
        const retry = createRetryContext({
          maxAttempts: runtime.retryMaxAttempts,
          baseDelayMs: runtime.retryBaseDelayMs,
          budgetMs: runtime.retrySiteBudgetMs,
          onEvent: (event) => {
            if (event.type === "retry-scheduled") {
              logger.warn(
                site.id,
                `${event.operation}失败；${event.delayMs}ms 后进行第 ${event.nextAttempt}/${event.maxAttempts} 次尝试；原因=${formatError(event.error)}`,
              );
            } else if (event.type === "retry-succeeded") {
              logger.info(
                site.id,
                `${event.operation}第 ${event.attempt}/${event.maxAttempts} 次尝试成功；单站累计耗时=${event.elapsedMs}ms`,
              );
            } else if (event.level === "warn") {
              logger.warn(site.id, event.message);
            } else {
              logger.info(site.id, event.message);
            }
          },
        });
        logger.info(
          site.id,
          `开始处理：${site.name}；网络=${describeNetwork(site.useProxy)}；地址=${site.baseUrl.toString()}`,
        );
        try {
          let result: CheckInResult | undefined;
          let page: Awaited<ReturnType<typeof openSitePage>> | undefined;
          let authMethod: "access-token" | "cookie" = "cookie";
          let cookieReason = "未配置 Access Token";
          const accessTokenContext = accessTokenContexts.get(site.useProxy);
          const accessTokenContextError = accessTokenContextErrors.get(
            site.useProxy,
          );

          if (site.accessToken !== "") {
            if (accessTokenContext && adapter.checkInWithAccessToken) {
              logger.info(
                site.id,
                `认证尝试：Access Token（独立无 Cookie，${describeNetwork(site.useProxy)}）。`,
              );
              try {
                result = await runAccessTokenCheckIn(
                  adapter,
                  accessTokenContext,
                  runtime,
                  site,
                  retry,
                );
                authMethod = "access-token";
                logger.info(site.id, "AT 预检成功，本次使用 Access Token。");
              } catch (error) {
                if (!(error instanceof AccessTokenPreflightError)) {
                  logger.info(
                    site.id,
                    "AT 预检已通过，但后续签到流程失败；为避免重复提交，本轮不回退 Cookie。",
                  );
                  throw error;
                }
                cookieReason = `AT 预检失败：${formatError(error)}`;
                logger.warn(
                  site.id,
                  `${cookieReason}；切换 Cookie/user-data 兜底。`,
                );
              }
            } else {
              cookieReason = adapter.checkInWithAccessToken
                ? `AT 请求上下文不可用：${accessTokenContextError ?? "未知错误"}`
                : `${adapter.displayName} 适配器不支持 Access Token`;
              logger.warn(
                site.id,
                `${cookieReason}；切换 Cookie/user-data 兜底。`,
              );
            }
          }

          if (!result) {
            logger.info(
              site.id,
              `认证方式：Cookie/user-data（${cookieReason}）。`,
            );
            page = await openSitePage(
              context,
              runtime,
              site,
              adapter,
              retry,
            );
            logger.info(site.id, `页面：${page.url()}（${await page.title()}）`);
            result = await runCheckIn(
              adapter,
              context,
              page,
              runtime,
              site,
              retry,
            );
          }

          const authDescription = describeAuthMethod(authMethod);

          switch (result.status) {
            case "checked-in":
              summary.checkedIn += 1;
              summary.totalRewardUsd += result.rewardUsd ?? 0;
              logger.info(
                site.id,
                `认证方式=${authDescription}；签到结果：成功；${describeQuotaChange(result)}；奖励=${result.rewardUsd === undefined ? "无法换算" : `$${result.rewardUsd.toFixed(2)}`}；${result.message}`,
              );
              break;
            case "already-checked-in":
              summary.alreadyCheckedIn += 1;
              logger.info(
                site.id,
                `认证方式=${authDescription}；签到结果：今日已签到；${describeCurrentQuota(result)}；本次奖励=$0.00；${result.message}`,
              );
              break;
            case "captcha-required":
              summary.captchaRequired += 1;
              if (runtime.keepBrowserOpen && !page) {
                try {
                  page = await openSitePageForManualReview(
                    context,
                    site,
                    runtime,
                    retry,
                  );
                  logger.info(
                    site.id,
                    `已打开人工验证页面：${page.url()}（${await page.title()}）`,
                  );
                } catch (error) {
                  logger.warn(
                    site.id,
                    `无法打开人工验证页面：${formatError(error)}`,
                  );
                }
              }
              logger.info(
                site.id,
                `认证方式=${authDescription}；签到结果：待人工验证；${describeCurrentQuota(result)}；本次奖励=$0.00；${result.message} Cookie 不能替代 Turnstile；${page ? "请在已打开的页面中人工处理" : `请运行 pnpm run start:manual -- --site ${site.id}`}。`,
              );
              break;
          }

          if (page && runtime.keepBrowserOpen) {
            keptPages.push(page);
          } else if (page) {
            await page.close();
          }
        } catch (error) {
          summary.failed += 1;
          logger.error(site.id, `签到结果：失败；${formatError(error)}`, error);
        }
      }

      if (runtime.keepBrowserOpen && keptPages.length > 0) {
        logger.info(
          "浏览器",
          "将保持打开；关闭浏览器窗口或按 Ctrl+C 结束程序。",
        );
        await new Promise<void>((resolve) =>
          context.once("close", () => resolve()),
        );
      }
    } finally {
      await Promise.all(
        [...accessTokenContexts.values()].map((requestContext) =>
          requestContext.dispose(),
        ),
      );
      process.removeListener("SIGINT", closeOnSignal);
      process.removeListener("SIGTERM", closeOnSignal);
      await closeContext();
    }
  } catch (error) {
    runFailed = true;
    logger.error("错误", formatError(error), error);
  }

  const hasIncompleteSite = summary.failed > 0 || summary.captchaRequired > 0;
  runFailed ||= hasIncompleteSite;
  logger.summary(summary);
  await logger.finish(runFailed ? "failed" : "success");

  if (runFailed) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  if (process.argv.slice(2).includes("--list")) {
    listSites();
    return;
  }
  await runWithLogging();
}

main().catch((error: unknown) => {
  console.error(`[错误] ${formatError(error)}`);
  process.exitCode = 1;
});
