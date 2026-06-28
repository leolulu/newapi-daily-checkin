import type { BrowserContext, Page } from "playwright";
import type { RuntimeConfig, SiteConfig } from "../config.js";

export type CheckInStatus =
  | "checked-in"
  | "already-checked-in"
  | "captcha-required";

export interface CheckInResult {
  status: CheckInStatus;
  message: string;
  rewardUsd?: number;
}

export interface SiteAdapter {
  id: string;
  displayName: string;
  prepareContext(
    context: BrowserContext,
    runtime: RuntimeConfig,
    site: SiteConfig,
  ): Promise<void>;
  checkIn(
    context: BrowserContext,
    page: Page,
    runtime: RuntimeConfig,
    site: SiteConfig,
  ): Promise<CheckInResult>;
}
