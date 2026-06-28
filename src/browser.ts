import { mkdir } from "node:fs/promises";
import { chromium, type BrowserContext, type Page } from "playwright";
import type { RuntimeConfig, SiteConfig } from "./config.js";
import {
  importCookieUpdate,
  type CookieImportResult,
} from "./cookie-loader.js";
import type { SiteAdapter } from "./sites/index.js";

export type PersistentLaunchOptions = NonNullable<
  Parameters<typeof chromium.launchPersistentContext>[1]
>;

export interface BrowserRuntime {
  context: BrowserContext;
  cookieResult: CookieImportResult;
}

export function buildLaunchOptions(
  config: RuntimeConfig,
): PersistentLaunchOptions {
  return {
    headless: config.headless,
    proxy: { server: config.proxyServer },
  };
}

export async function launchBrowserContext(
  runtime: RuntimeConfig,
  sites: SiteConfig[],
): Promise<BrowserRuntime> {
  await mkdir(runtime.userDataDir, { recursive: true });
  const context = await chromium.launchPersistentContext(
    runtime.userDataDir,
    buildLaunchOptions(runtime),
  );
  context.setDefaultNavigationTimeout(runtime.navigationTimeoutMs);

  try {
    const cookieResult = await importCookieUpdate(
      context,
      sites,
      runtime.cookiesFile,
      runtime.cookieStateFile,
    );

    // 专用自动化 profile 只保留本轮明确创建的页面，避免恢复旧标签干扰流程。
    await Promise.all(context.pages().map((page) => page.close()));
    return { context, cookieResult };
  } catch (error) {
    await context.close();
    throw error;
  }
}

export async function openSitePage(
  context: BrowserContext,
  runtime: RuntimeConfig,
  site: SiteConfig,
  adapter: SiteAdapter,
): Promise<Page> {
  await adapter.prepareContext(context, runtime, site);
  const page = await context.newPage();
  try {
    await page.goto(site.baseUrl.toString(), { waitUntil: "domcontentloaded" });
    return page;
  } catch (error) {
    await page.close();
    throw error;
  }
}
