import type { BrowserContext, Page } from "playwright";
import type { RuntimeConfig, SiteConfig } from "./config.js";
import type { CheckInResult, SiteAdapter } from "./sites/index.js";

/**
 * 后续的登录校验、签到按钮定位和签到结果判断统一从这里接入。
 */
export async function runCheckIn(
  adapter: SiteAdapter,
  context: BrowserContext,
  page: Page,
  runtime: RuntimeConfig,
  site: SiteConfig,
): Promise<CheckInResult> {
  return adapter.checkIn(context, page, runtime, site);
}
