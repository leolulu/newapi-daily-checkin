import type {
  APIRequestContext,
  APIResponse,
  BrowserContext,
  Page,
} from "playwright";
import { AccessTokenPreflightError } from "../check-in.js";
import type { RuntimeConfig, SiteConfig } from "../config.js";
import {
  emitRetryNotice,
  emitRetryScheduled,
  emitRetrySucceeded,
  isRetryableNetworkError,
  remainingRetryBudgetMs,
  RetryBudgetExceededError,
  RetryExhaustedError,
  timeoutWithinRetryBudget,
  withRetry,
  type RetryContext,
} from "../retry.js";
import type { CheckInResult, SiteAdapter } from "./types.js";

interface ApiEnvelope<T> {
  success: boolean;
  message?: string;
  data?: T;
}

interface SiteUser {
  id: number;
  quota?: number;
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

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

class ApiResponseError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ApiResponseError";
  }
}

class AmbiguousCheckInError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AmbiguousCheckInError";
  }
}

class CheckInNotObservedError extends Error {
  constructor(site: SiteConfig) {
    super(`${site.name} 暂未观察到今日签到记录。`);
    this.name = "CheckInNotObservedError";
  }
}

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

function parseRetryAfter(response: APIResponse): number | undefined {
  const value = response.headers()["retry-after"]?.trim();
  if (!value) {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1_000);
  }
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined;
}

async function readEnvelope<T>(
  response: APIResponse,
  action: string,
): Promise<ApiEnvelope<T>> {
  const status = response.status();
  const retryAfterMs = parseRetryAfter(response);
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new ApiResponseError(
      `${action}失败：服务端没有返回完整 JSON。`,
      status,
      response.ok() || RETRYABLE_HTTP_STATUSES.has(status),
      retryAfterMs,
      { cause: error },
    );
  }
  if (typeof body !== "object" || body === null || !("success" in body)) {
    throw new ApiResponseError(
      `${action}失败：服务端响应格式异常。`,
      status,
      false,
      retryAfterMs,
    );
  }

  const envelope = body as ApiEnvelope<T>;
  if (!response.ok() || !envelope.success) {
    throw new ApiResponseError(
      envelope.message || `${action}失败（HTTP ${status}）。`,
      status,
      RETRYABLE_HTTP_STATUSES.has(status),
      retryAfterMs,
    );
  }
  return envelope;
}

function isRetryableReadError(error: unknown): boolean {
  return (
    isRetryableNetworkError(error) ||
    (error instanceof ApiResponseError && error.retryable)
  );
}

async function getEnvelopeWithRetry<T>(
  requestContext: APIRequestContext,
  runtime: RuntimeConfig,
  retry: RetryContext,
  site: SiteConfig,
  apiPath: string,
  operation: string,
  headers?: Record<string, string>,
): Promise<ApiEnvelope<T>> {
  return withRetry(
    retry,
    { operation, shouldRetry: isRetryableReadError },
    async () => {
      const response = await requestContext.get(apiUrl(site, apiPath), {
        headers,
        timeout: timeoutWithinRetryBudget(
          retry,
          runtime.navigationTimeoutMs,
          operation,
        ),
      });
      return readEnvelope<T>(response, operation);
    },
  );
}

async function getCheckInStatus(
  requestContext: APIRequestContext,
  runtime: RuntimeConfig,
  retry: RetryContext,
  site: SiteConfig,
  headers: Record<string, string>,
  month: string,
): Promise<CheckInStatusData> {
  const envelope = await getEnvelopeWithRetry<CheckInStatusData>(
    requestContext,
    runtime,
    retry,
    site,
    `/api/user/checkin?month=${encodeURIComponent(month)}`,
    `${site.name} 签到状态查询`,
    headers,
  );
  if (!envelope.data?.stats) {
    throw new Error(`${site.name} 签到状态响应中缺少 stats。`);
  }
  return envelope.data;
}

async function getAuthenticatedUser(
  requestContext: APIRequestContext,
  runtime: RuntimeConfig,
  retry: RetryContext,
  site: SiteConfig,
  headers: Record<string, string>,
  operation: string,
  mismatchMessage: string,
): Promise<SiteUser> {
  const envelope = await getEnvelopeWithRetry<SiteUser>(
    requestContext,
    runtime,
    retry,
    site,
    "/api/user/self",
    operation,
    headers,
  );
  const user = envelope.data;
  if (!user || Number(user.id) !== site.userId) {
    throw new Error(mismatchMessage);
  }
  return user;
}

function userQuota(user: SiteUser): number | undefined {
  return typeof user.quota === "number" && Number.isFinite(user.quota)
    ? user.quota
    : undefined;
}

function quotaUsd(
  rawQuota: number | undefined,
  publicStatus: PublicStatus,
): number | undefined {
  const quotaPerUnit = publicStatus.quota_per_unit;
  if (
    rawQuota === undefined ||
    quotaPerUnit === undefined ||
    !Number.isFinite(quotaPerUnit) ||
    quotaPerUnit <= 0
  ) {
    return undefined;
  }
  return rawQuota / quotaPerUnit;
}

async function prepareAuthenticatedContext(
  context: BrowserContext,
  runtime: RuntimeConfig,
  site: SiteConfig,
  retry: RetryContext,
): Promise<void> {
  const user = await getAuthenticatedUser(
    context.request,
    runtime,
    retry,
    site,
    userHeaders(site),
    `${site.name} Cookie 登录校验`,
    `${site.name} 登录失效：Cookie 与 userId 不匹配。`,
  );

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
  runtime: RuntimeConfig,
  site: SiteConfig,
  retry: RetryContext,
): Promise<CheckInResult> {
  if (new URL(page.url()).pathname === "/login") {
    throw new Error(`${site.name} 登录失效，页面被重定向到 /login。`);
  }

  const headers = userHeaders(site);
  const user = await getAuthenticatedUser(
    context.request,
    runtime,
    retry,
    site,
    headers,
    `${site.name} Cookie 签到前额度查询`,
    `${site.name} 登录失效：Cookie 与 userId 不匹配。`,
  );

  return performCheckIn(
    context.request,
    runtime,
    retry,
    site,
    headers,
    userQuota(user),
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function checkInWithAccessToken(
  requestContext: APIRequestContext,
  runtime: RuntimeConfig,
  site: SiteConfig,
  retry: RetryContext,
): Promise<CheckInResult> {
  let headers: Record<string, string>;
  let quotaBefore: number | undefined;
  try {
    headers = buildAccessTokenHeaders(site);
  } catch (error) {
    throw new AccessTokenPreflightError(errorMessage(error), { cause: error });
  }

  try {
    const user = await getAuthenticatedUser(
      requestContext,
      runtime,
      retry,
      site,
      headers,
      `${site.name} AT 预检`,
      "Access Token 与 userId 不匹配。",
    );
    quotaBefore = userQuota(user);
  } catch (error) {
    throw new AccessTokenPreflightError(
      `${site.name} AT 预检失败：${errorMessage(error)}`,
      { cause: error },
    );
  }

  return performCheckIn(
    requestContext,
    runtime,
    retry,
    site,
    headers,
    quotaBefore,
  );
}

function successfulCheckInResult(
  data: CheckInResponseData,
  publicStatus: PublicStatus,
): CheckInResult {
  const quotaPerUnit = publicStatus.quota_per_unit;
  if (quotaPerUnit === undefined) {
    return {
      status: "checked-in",
      message: "签到成功，但站点未返回 quota_per_unit，无法换算美元金额。",
    };
  }
  let formattedReward: string;
  try {
    formattedReward = formatQuotaUsd(data.quota_awarded, quotaPerUnit);
  } catch {
    return {
      status: "checked-in",
      message: "签到成功，但站点返回的 quota_per_unit 无效，无法换算美元金额。",
    };
  }
  return {
    status: "checked-in",
    rewardUsd: data.quota_awarded / quotaPerUnit,
    message: `签到成功，获得 ${formattedReward}。`,
  };
}

async function submitCheckInOnce(
  requestContext: APIRequestContext,
  runtime: RuntimeConfig,
  retry: RetryContext,
  site: SiteConfig,
  headers: Record<string, string>,
  publicStatus: PublicStatus,
): Promise<CheckInResult> {
  const operation = `${site.name} 签到提交`;
  let response: APIResponse;
  try {
    response = await requestContext.post(apiUrl(site, "/api/user/checkin"), {
      headers,
      timeout: timeoutWithinRetryBudget(
        retry,
        runtime.navigationTimeoutMs,
        operation,
      ),
    });
  } catch (error) {
    if (error instanceof RetryBudgetExceededError) {
      throw error;
    }
    if (!isRetryableNetworkError(error)) {
      throw error;
    }
    throw new AmbiguousCheckInError(
      `${operation}结果不明确：${errorMessage(error)}`,
      undefined,
      { cause: error },
    );
  }

  const status = response.status();
  const retryAfterMs = parseRetryAfter(response);
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new AmbiguousCheckInError(
      `${operation}结果不明确：服务端没有返回完整 JSON。`,
      retryAfterMs,
      { cause: error },
    );
  }
  if (typeof body !== "object" || body === null || !("success" in body)) {
    throw new AmbiguousCheckInError(
      `${operation}结果不明确：服务端响应格式异常。`,
      retryAfterMs,
    );
  }

  const envelope = body as ApiEnvelope<CheckInResponseData>;
  if (!envelope.success && envelope.message?.includes("今日已签到")) {
    return { status: "already-checked-in", message: "今日已签到。" };
  }
  if (!response.ok()) {
    if (RETRYABLE_HTTP_STATUSES.has(status)) {
      throw new AmbiguousCheckInError(
        envelope.message || `${operation}失败（HTTP ${status}）。`,
        retryAfterMs,
      );
    }
    throw new Error(
      envelope.message || `${operation}失败（HTTP ${status}）。`,
    );
  }
  if (!envelope.success) {
    throw new Error(envelope.message || `${operation}失败。`);
  }
  if (!envelope.data) {
    throw new AmbiguousCheckInError(
      `${operation}返回成功但缺少结果数据。`,
      retryAfterMs,
    );
  }
  return successfulCheckInResult(envelope.data, publicStatus);
}

function isUnconfirmedCheckIn(error: unknown): boolean {
  return (
    error instanceof RetryExhaustedError &&
    error.lastError instanceof CheckInNotObservedError
  );
}

async function waitForRetryAfter(
  retry: RetryContext,
  site: SiteConfig,
  error: AmbiguousCheckInError,
): Promise<void> {
  const delayMs = error.retryAfterMs ?? 0;
  if (delayMs <= 0) {
    return;
  }
  if (remainingRetryBudgetMs(retry) <= delayMs) {
    throw new RetryBudgetExceededError(
      `${site.name} 签到提交结果确认`,
      error,
    );
  }
  emitRetryNotice(
    retry,
    "warn",
    `${site.name} 签到提交响应要求等待 ${delayMs}ms 后确认结果。`,
  );
  await retry.sleep(delayMs);
}

async function confirmSubmittedCheckIn(
  requestContext: APIRequestContext,
  runtime: RuntimeConfig,
  retry: RetryContext,
  site: SiteConfig,
  headers: Record<string, string>,
  month: string,
): Promise<CheckInResult> {
  return withRetry(
    retry,
    {
      operation: `${site.name} 签到提交结果确认`,
      maxAttempts: 2,
      shouldRetry: (error) => error instanceof CheckInNotObservedError,
    },
    async () => {
      const status = await getCheckInStatus(
        requestContext,
        runtime,
        retry,
        site,
        headers,
        month,
      );
      if (!status.stats.checked_in_today) {
        throw new CheckInNotObservedError(site);
      }
      return {
        status: "checked-in",
        message: "签到已通过状态查询确认成功；提交响应丢失，奖励金额无法确认。",
      };
    },
  );
}

async function recoverAmbiguousCheckIn(
  requestContext: APIRequestContext,
  runtime: RuntimeConfig,
  retry: RetryContext,
  site: SiteConfig,
  headers: Record<string, string>,
  month: string,
  publicStatus: PublicStatus,
  firstError: AmbiguousCheckInError,
): Promise<CheckInResult> {
  emitRetryNotice(
    retry,
    "warn",
    `${firstError.message} 将先查询今日签到状态，不直接重复提交。`,
  );
  await waitForRetryAfter(retry, site, firstError);

  try {
    return await confirmSubmittedCheckIn(
      requestContext,
      runtime,
      retry,
      site,
      headers,
      month,
    );
  } catch (error) {
    if (!isUnconfirmedCheckIn(error)) {
      throw error;
    }
  }

  emitRetryScheduled(retry, {
    operation: `${site.name} 签到提交`,
    failedAttempt: 1,
    nextAttempt: 2,
    maxAttempts: 2,
    delayMs: 0,
    error: firstError,
  });

  let secondResult: CheckInResult;
  try {
    secondResult = await submitCheckInOnce(
      requestContext,
      runtime,
      retry,
      site,
      headers,
      publicStatus,
    );
  } catch (error) {
    if (!(error instanceof AmbiguousCheckInError)) {
      throw error;
    }
    emitRetryNotice(
      retry,
      "warn",
      `${error.message} 补发后仍将只查询状态，不再第三次提交。`,
    );
    await waitForRetryAfter(retry, site, error);
    try {
      return await confirmSubmittedCheckIn(
        requestContext,
        runtime,
        retry,
        site,
        headers,
        month,
      );
    } catch (confirmationError) {
      throw new Error(
        `${site.name} 两次签到提交后仍无法确认最终状态。`,
        { cause: confirmationError },
      );
    }
  }

  emitRetrySucceeded(retry, {
    operation: `${site.name} 签到提交`,
    attempt: 2,
    maxAttempts: 2,
    elapsedMs: retry.now() - retry.startedAtMs,
  });
  return secondResult;
}

async function performCheckIn(
  requestContext: APIRequestContext,
  runtime: RuntimeConfig,
  retry: RetryContext,
  site: SiteConfig,
  headers: Record<string, string>,
  quotaBefore: number | undefined,
): Promise<CheckInResult> {
  const month = new Date().toISOString().slice(0, 7);
  const [publicStatusEnvelope, checkInStatus] = await Promise.all([
    getEnvelopeWithRetry<PublicStatus>(
      requestContext,
      runtime,
      retry,
      site,
      "/api/status",
      `${site.name} 站点状态查询`,
    ),
    getCheckInStatus(
      requestContext,
      runtime,
      retry,
      site,
      headers,
      month,
    ),
  ]);
  const publicStatus = publicStatusEnvelope.data;

  if (publicStatus?.checkin_enabled !== true) {
    throw new Error(`${site.name} 当前未启用签到功能。`);
  }

  const action = decideCheckInAction(
    checkInStatus.stats.checked_in_today,
    publicStatus.turnstile_check === true,
  );
  if (action === "already-checked-in") {
    return {
      status: "already-checked-in",
      quotaBeforeUsd: quotaUsd(quotaBefore, publicStatus),
      message: `今日已签到，累计签到 ${checkInStatus.stats.total_checkins} 天。`,
    };
  }
  if (action === "captcha-required") {
    return {
      status: "captcha-required",
      quotaBeforeUsd: quotaUsd(quotaBefore, publicStatus),
      message: "站点启用了 Turnstile，需要人工完成安全验证。",
    };
  }

  let result: CheckInResult;
  try {
    result = await submitCheckInOnce(
      requestContext,
      runtime,
      retry,
      site,
      headers,
      publicStatus,
    );
  } catch (error) {
    if (!(error instanceof AmbiguousCheckInError)) {
      throw error;
    }
    result = await recoverAmbiguousCheckIn(
      requestContext,
      runtime,
      retry,
      site,
      headers,
      month,
      publicStatus,
      error,
    );
  }

  const quotaBeforeUsd = quotaUsd(quotaBefore, publicStatus);
  if (result.status !== "checked-in") {
    return { ...result, quotaBeforeUsd };
  }

  let quotaAfter: number | undefined;
  try {
    const user = await getAuthenticatedUser(
      requestContext,
      runtime,
      retry,
      site,
      headers,
      `${site.name} 签到后额度查询`,
      `${site.name} 签到后用户信息与 userId 不匹配。`,
    );
    quotaAfter = userQuota(user);
    if (quotaAfter === undefined) {
      emitRetryNotice(
        retry,
        "warn",
        `${site.name} 签到成功，但签到后用户信息缺少有效 quota，无法生成完整额度对比。`,
      );
    }
  } catch (error) {
    emitRetryNotice(
      retry,
      "warn",
      `${site.name} 签到成功，但签到后额度查询失败：${errorMessage(error)}`,
    );
  }

  if (quotaBefore === undefined) {
    emitRetryNotice(
      retry,
      "warn",
      `${site.name} 签到前用户信息缺少有效 quota，无法生成完整额度对比。`,
    );
  }

  return {
    ...result,
    quotaBeforeUsd,
    quotaAfterUsd: quotaUsd(quotaAfter, publicStatus),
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
