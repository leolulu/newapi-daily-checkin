import type {
  APIRequestContext,
  APIResponse,
  BrowserContext,
  Page,
} from "playwright";
import { AccessTokenPreflightError } from "../check-in.js";
import type { RuntimeConfig, SiteConfig } from "../config.js";
import type { CheckInResult, SiteAdapter } from "./types.js";

interface ApiEnvelope<T> {
  success: boolean;
  message?: string;
  data?: T;
}

interface SiteUser {
  id: number;
  [key: string]: unknown;
}

interface PublicStatus {
  checkin_enabled?: boolean;
  turnstile_check?: boolean;
  quota_display_type?: string;
  quota_per_unit?: number;
}

interface CheckInStats {
  checked_in_today: boolean;
  total_checkins: number;
}

interface CheckInStatusData {
  stats: CheckInStats;
}

interface CheckInResponseData {
  quota_awarded: number;
  checkin_date: string;
}

export type CheckInAction =
  | "already-checked-in"
  | "captcha-required"
  | "check-in";

export function decideCheckInAction(
  checkedInToday: boolean,
  turnstileEnabled: boolean,
): CheckInAction {
  if (checkedInToday) {
    return "already-checked-in";
  }
  return turnstileEnabled ? "captcha-required" : "check-in";
}

export function formatQuotaUsd(
  rawQuota: number,
  quotaPerUnit: number,
  digits = 2,
): string {
  if (!Number.isFinite(rawQuota)) {
    throw new Error("原始额度必须是有效数字。");
  }
  if (!Number.isFinite(quotaPerUnit) || quotaPerUnit <= 0) {
    throw new Error("quota_per_unit 必须是大于 0 的有效数字。");
  }
  if (!Number.isInteger(digits) || digits < 0 || digits > 20) {
    throw new Error("金额小数位数必须是 0 到 20 之间的整数。");
  }
  return `$${(rawQuota / quotaPerUnit).toFixed(digits)}`;
}

function apiUrl(site: SiteConfig, apiPath: string): string {
  return new URL(apiPath, site.baseUrl).toString();
}

function userHeaders(site: SiteConfig): Record<string, string> {
  return { "New-Api-User": String(site.userId) };
}

export function normalizeAccessToken(accessToken: string): string {
  return accessToken.trim().replace(/^Bearer\s+/iu, "").trim();
}

export function buildAccessTokenHeaders(
  site: SiteConfig,
): Record<string, string> {
  const accessToken = normalizeAccessToken(site.accessToken);
  if (!accessToken) {
    throw new Error(`${site.name} 没有配置有效的 Access Token。`);
  }
  return {
    Authorization: `Bearer ${accessToken}`,
    "New-Api-User": String(site.userId),
  };
}

async function readEnvelope<T>(
  response: APIResponse,
  action: string,
): Promise<ApiEnvelope<T>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`${action}失败：服务端没有返回 JSON。`);
  }
  if (typeof body !== "object" || body === null || !("success" in body)) {
    throw new Error(`${action}失败：服务端响应格式异常。`);
  }

  const envelope = body as ApiEnvelope<T>;
  if (!response.ok() || !envelope.success) {
    throw new Error(envelope.message || `${action}失败（HTTP ${response.status()}）。`);
  }
  return envelope;
}

async function prepareAuthenticatedContext(
  context: BrowserContext,
  _runtime: RuntimeConfig,
  site: SiteConfig,
): Promise<void> {
  const response = await context.request.get(apiUrl(site, "/api/user/self"), {
    headers: userHeaders(site),
  });
  const envelope = await readEnvelope<SiteUser>(response, `${site.name} 登录校验`);
  const user = envelope.data;
  if (!user || Number(user.id) !== site.userId) {
    throw new Error(`${site.name} 登录失效：Cookie 与 userId 不匹配。`);
  }

  // NewAPI 前端从各自 origin 的 localStorage.user 生成 New-Api-User 请求头。
  await context.addInitScript(
    ({ origin, authenticatedUser }) => {
      if (globalThis.location.origin === origin) {
        globalThis.localStorage.setItem(
          "user",
          JSON.stringify(authenticatedUser),
        );
      }
    },
    { origin: site.baseUrl.origin, authenticatedUser: user },
  );
}

async function checkIn(
  context: BrowserContext,
  page: Page,
  _runtime: RuntimeConfig,
  site: SiteConfig,
): Promise<CheckInResult> {
  if (new URL(page.url()).pathname === "/login") {
    throw new Error(`${site.name} 登录失效，页面被重定向到 /login。`);
  }

  return performCheckIn(context.request, site, userHeaders(site));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function checkInWithAccessToken(
  requestContext: APIRequestContext,
  _runtime: RuntimeConfig,
  site: SiteConfig,
): Promise<CheckInResult> {
  let headers: Record<string, string>;
  try {
    headers = buildAccessTokenHeaders(site);
  } catch (error) {
    throw new AccessTokenPreflightError(errorMessage(error), { cause: error });
  }

  try {
    const response = await requestContext.get(apiUrl(site, "/api/user/self"), {
      headers,
    });
    const envelope = await readEnvelope<SiteUser>(
      response,
      `${site.name} AT 预检`,
    );
    const user = envelope.data;
    if (!user || Number(user.id) !== site.userId) {
      throw new Error("Access Token 与 userId 不匹配。");
    }
  } catch (error) {
    throw new AccessTokenPreflightError(
      `${site.name} AT 预检失败：${errorMessage(error)}`,
      { cause: error },
    );
  }

  return performCheckIn(requestContext, site, headers);
}

async function performCheckIn(
  requestContext: APIRequestContext,
  site: SiteConfig,
  headers: Record<string, string>,
): Promise<CheckInResult> {
  const month = new Date().toISOString().slice(0, 7);
  const [publicStatusResponse, checkInStatusResponse] = await Promise.all([
    requestContext.get(apiUrl(site, "/api/status")),
    requestContext.get(
      apiUrl(site, `/api/user/checkin?month=${encodeURIComponent(month)}`),
      { headers },
    ),
  ]);
  const publicStatus = await readEnvelope<PublicStatus>(
    publicStatusResponse,
    `${site.name} 站点状态查询`,
  );
  const checkInStatus = await readEnvelope<CheckInStatusData>(
    checkInStatusResponse,
    `${site.name} 签到状态查询`,
  );

  if (publicStatus.data?.checkin_enabled !== true) {
    throw new Error(`${site.name} 当前未启用签到功能。`);
  }
  if (!checkInStatus.data?.stats) {
    throw new Error(`${site.name} 签到状态响应中缺少 stats。`);
  }

  const action = decideCheckInAction(
    checkInStatus.data.stats.checked_in_today,
    publicStatus.data.turnstile_check === true,
  );
  if (action === "already-checked-in") {
    return {
      status: "already-checked-in",
      message: `今日已签到，累计签到 ${checkInStatus.data.stats.total_checkins} 天。`,
    };
  }
  if (action === "captcha-required") {
    return {
      status: "captcha-required",
      message: "站点启用了 Turnstile，需要人工完成安全验证。",
    };
  }

  const response = await requestContext.post(
    apiUrl(site, "/api/user/checkin"),
    { headers },
  );
  let envelope: ApiEnvelope<CheckInResponseData>;
  try {
    envelope = (await response.json()) as ApiEnvelope<CheckInResponseData>;
  } catch {
    throw new Error(`${site.name} 签到失败：服务端没有返回 JSON。`);
  }

  if (!envelope.success && envelope.message?.includes("今日已签到")) {
    return { status: "already-checked-in", message: "今日已签到。" };
  }
  if (!response.ok() || !envelope.success || !envelope.data) {
    throw new Error(
      envelope.message || `${site.name} 签到失败（HTTP ${response.status()}）。`,
    );
  }

  const quotaPerUnit = publicStatus.data?.quota_per_unit;
  if (quotaPerUnit === undefined) {
    return {
      status: "checked-in",
      message: "签到成功，但站点未返回 quota_per_unit，无法换算美元金额。",
    };
  }
  let formattedReward: string;
  try {
    formattedReward = formatQuotaUsd(
      envelope.data.quota_awarded,
      quotaPerUnit,
    );
  } catch {
    return {
      status: "checked-in",
      message: "签到成功，但站点返回的 quota_per_unit 无效，无法换算美元金额。",
    };
  }
  const rewardUsd = envelope.data.quota_awarded / quotaPerUnit;

  return {
    status: "checked-in",
    rewardUsd,
    message: `签到成功，获得 ${formattedReward}。`,
  };
}

export const newApiAdapter: SiteAdapter = {
  id: "newapi",
  displayName: "NewAPI",
  prepareContext: prepareAuthenticatedContext,
  checkIn,
  checkInWithAccessToken,
};

export const newApiPaths = {
  self: "/api/user/self",
  status: "/api/status",
  checkIn: "/api/user/checkin",
} as const;
