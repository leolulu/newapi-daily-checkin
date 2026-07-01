import { mkdir } from "node:fs/promises";
import {
  chromium,
  request,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "playwright";
import type { RuntimeConfig, SiteConfig } from "./config.js";
import {
  importCookieUpdate,
  type CookieImportResult,
} from "./cookie-loader.js";
import type { SiteAdapter } from "./sites/index.js";
import {
  isRetryableNetworkError,
  timeoutWithinRetryBudget,
  withRetry,
  type RetryContext,
} from "./retry.js";

export type PersistentLaunchOptions = NonNullable<
  Parameters<typeof chromium.launchPersistentContext>[1]
>;
export type IsolatedRequestContextOptions = NonNullable<
  Parameters<typeof request.newContext>[0]
>;

export interface BrowserRuntime {
  context: BrowserContext;
  cookieResult: CookieImportResult;
}

export function buildLaunchOptions(
  config: RuntimeConfig,
  sites: SiteConfig[] = [],
): PersistentLaunchOptions {
  const directHosts = [
    ...new Set(
      sites
        .filter((site) => !site.useProxy)
        .map((site) => site.baseUrl.hostname),
    ),
  ];
  return {
    headless: config.headless,
    proxy: {
      server: config.proxyServer,
      ...(directHosts.length > 0 ? { bypass: directHosts.join(",") } : {}),
    },
  };
}

export function buildIsolatedRequestContextOptions(
  runtime: RuntimeConfig,
  useProxy: boolean,
): IsolatedRequestContextOptions {
  return {
    ...(useProxy ? { proxy: { server: runtime.proxyServer } } : {}),
    timeout: runtime.navigationTimeoutMs,
  };
}

export async function createIsolatedRequestContext(
  runtime: RuntimeConfig,
  useProxy: boolean,
): Promise<APIRequestContext> {
  return request.newContext(
    buildIsolatedRequestContextOptions(runtime, useProxy),
  );
}

export async function launchBrowserContext(
  runtime: RuntimeConfig,
  sites: SiteConfig[],
): Promise<BrowserRuntime> {
  await mkdir(runtime.userDataDir, { recursive: true });
  const context = await chromium.launchPersistentContext(
    runtime.userDataDir,
    buildLaunchOptions(runtime, sites),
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
  retry: RetryContext,
): Promise<Page> {
  await adapter.prepareContext(context, runtime, site, retry);
  const page = await context.newPage();
  try {
    await withRetry(
      retry,
      {
        operation: `${site.name} 页面导航`,
        shouldRetry: isRetryableNetworkError,
      },
      async () => {
        await page.goto(site.baseUrl.toString(), {
          waitUntil: "domcontentloaded",
          timeout: timeoutWithinRetryBudget(
            retry,
            runtime.navigationTimeoutMs,
            `${site.name} 页面导航`,
          ),
        });
      },
    );
    return page;
  } catch (error) {
    await page.close();
    throw error;
  }
}

export async function openSitePageForManualReview(
  context: BrowserContext,
  site: SiteConfig,
  runtime: RuntimeConfig,
  retry: RetryContext,
): Promise<Page> {
  const page = await context.newPage();
  try {
    await withRetry(
      retry,
      {
        operation: `${site.name} 人工验证页面导航`,
        shouldRetry: isRetryableNetworkError,
      },
      async () => {
        await page.goto(site.baseUrl.toString(), {
          waitUntil: "domcontentloaded",
          timeout: timeoutWithinRetryBudget(
            retry,
            runtime.navigationTimeoutMs,
            `${site.name} 人工验证页面导航`,
          ),
        });
      },
    );
    return page;
  } catch (error) {
    await page.close();
    throw error;
  }
}
