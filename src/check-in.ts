import type {
  APIRequestContext,
  BrowserContext,
  Page,
} from "playwright";
import type { RuntimeConfig, SiteConfig } from "./config.js";
import type { CheckInResult, SiteAdapter } from "./sites/index.js";
import type { RetryContext } from "./retry.js";

/**
 * 后续的登录校验、签到按钮定位和签到结果判断统一从这里接入。
 */
export async function runCheckIn(
  adapter: SiteAdapter,
  context: BrowserContext,
  page: Page,
  runtime: RuntimeConfig,
  site: SiteConfig,
  retry: RetryContext,
): Promise<CheckInResult> {
  return adapter.checkIn(context, page, runtime, site, retry);
}

export async function runAccessTokenCheckIn(
  adapter: SiteAdapter,
  requestContext: APIRequestContext,
  runtime: RuntimeConfig,
  site: SiteConfig,
  retry: RetryContext,
): Promise<CheckInResult> {
  if (!adapter.checkInWithAccessToken) {
    throw new AccessTokenPreflightError(
      `${adapter.displayName} 适配器暂不支持 Access Token。`,
    );
  }
  return adapter.checkInWithAccessToken(requestContext, runtime, site, retry);
}

export class AccessTokenPreflightError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AccessTokenPreflightError";
  }
}
