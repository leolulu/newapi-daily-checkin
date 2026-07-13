import type {
  APIRequestContext,
  BrowserContext,
  Page,
} from "playwright";
import type { RuntimeConfig, SiteConfig } from "../config.js";
import type { RetryContext } from "../retry.js";

export type CheckInStatus =
  | "checked-in"
  | "already-checked-in"
  | "captcha-required";

export interface CheckInResult {
  status: CheckInStatus;
  message: string;
  rewardUsd?: number;
  quotaBeforeUsd?: number;
  quotaAfterUsd?: number;
}

export interface SiteAdapter {
  id: string;
  displayName: string;
  prepareContext(
    context: BrowserContext,
    runtime: RuntimeConfig,
    site: SiteConfig,
    retry: RetryContext,
  ): Promise<void>;
  checkIn(
    context: BrowserContext,
    page: Page,
    runtime: RuntimeConfig,
    site: SiteConfig,
    retry: RetryContext,
  ): Promise<CheckInResult>;
  /** 认证预检阶段的失败必须抛出 AccessTokenPreflightError；预检后的错误保持原类型。 */
  checkInWithAccessToken?(
    requestContext: APIRequestContext,
    runtime: RuntimeConfig,
    site: SiteConfig,
    retry: RetryContext,
  ): Promise<CheckInResult>;
}
