import { setTimeout as sleep } from "node:timers/promises";

export type RetryEvent =
  | {
      type: "retry-scheduled";
      operation: string;
      failedAttempt: number;
      nextAttempt: number;
      maxAttempts: number;
      delayMs: number;
      error: unknown;
    }
  | {
      type: "retry-succeeded";
      operation: string;
      attempt: number;
      maxAttempts: number;
      elapsedMs: number;
    }
  | {
      type: "retry-notice";
      level: "info" | "warn";
      message: string;
    };

export interface RetryContext {
  maxAttempts: number;
  baseDelayMs: number;
  startedAtMs: number;
  deadlineMs: number;
  now: () => number;
  sleep: (delayMs: number) => Promise<void>;
  random: () => number;
  onEvent?: (event: RetryEvent) => void;
}

export interface CreateRetryContextOptions {
  maxAttempts: number;
  baseDelayMs: number;
  budgetMs: number;
  now?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
  onEvent?: (event: RetryEvent) => void;
}

export interface WithRetryOptions {
  operation: string;
  shouldRetry: (error: unknown) => boolean;
  maxAttempts?: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RetryExhaustedError extends Error {
  constructor(
    readonly operation: string,
    readonly attempts: number,
    readonly lastError: unknown,
  ) {
    super(
      `${operation}在 ${attempts} 次尝试后仍失败：${errorMessage(lastError)}`,
      { cause: lastError },
    );
    this.name = "RetryExhaustedError";
  }
}

export class RetryBudgetExceededError extends Error {
  constructor(operation: string, cause?: unknown) {
    super(`${operation}未继续重试：单站重试时间预算已耗尽。`, { cause });
    this.name = "RetryBudgetExceededError";
  }
}

export function createRetryContext(
  options: CreateRetryContextOptions,
): RetryContext {
  const now = options.now ?? Date.now;
  const startedAtMs = now();
  return {
    maxAttempts: options.maxAttempts,
    baseDelayMs: options.baseDelayMs,
    startedAtMs,
    deadlineMs: startedAtMs + options.budgetMs,
    now,
    sleep: options.sleep ?? ((delayMs) => sleep(delayMs)),
    random: options.random ?? Math.random,
    onEvent: options.onEvent,
  };
}

export function remainingRetryBudgetMs(context: RetryContext): number {
  return Math.max(0, context.deadlineMs - context.now());
}

export function timeoutWithinRetryBudget(
  context: RetryContext,
  configuredTimeoutMs: number,
  operation: string,
): number {
  const remainingMs = remainingRetryBudgetMs(context);
  if (remainingMs <= 0) {
    throw new RetryBudgetExceededError(operation);
  }
  return Math.max(1, Math.min(configuredTimeoutMs, remainingMs));
}

function retryAfterMs(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function retryDelayMs(
  context: RetryContext,
  failedAttempt: number,
  error: unknown,
): number {
  const exponentialDelay =
    context.baseDelayMs * 2 ** Math.max(0, failedAttempt - 1);
  const jitterFactor = 0.8 + context.random() * 0.4;
  const jitteredDelay = Math.max(0, Math.round(exponentialDelay * jitterFactor));
  return Math.max(jitteredDelay, retryAfterMs(error) ?? 0);
}

export function emitRetryScheduled(
  context: RetryContext,
  event: Omit<Extract<RetryEvent, { type: "retry-scheduled" }>, "type">,
): void {
  context.onEvent?.({ type: "retry-scheduled", ...event });
}

export function emitRetrySucceeded(
  context: RetryContext,
  event: Omit<Extract<RetryEvent, { type: "retry-succeeded" }>, "type">,
): void {
  context.onEvent?.({ type: "retry-succeeded", ...event });
}

export function emitRetryNotice(
  context: RetryContext,
  level: "info" | "warn",
  message: string,
): void {
  context.onEvent?.({ type: "retry-notice", level, message });
}

export function isRetryableNetworkError(error: unknown): boolean {
  const fragments: string[] = [];
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current);
    if (current instanceof Error) {
      fragments.push(current.message);
      current = current.cause;
      continue;
    }
    if (typeof current === "object") {
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string") {
        fragments.push(code);
      }
    }
    break;
  }

  return /(?:Timeout .* exceeded|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|connection (?:closed|reset)|network (?:changed|reset)|fetch failed|aborted)/iu.test(
    fragments.join("\n"),
  );
}

export async function withRetry<T>(
  context: RetryContext,
  options: WithRetryOptions,
  action: (attempt: number) => Promise<T>,
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? context.maxAttempts;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (remainingRetryBudgetMs(context) <= 0) {
      throw new RetryBudgetExceededError(options.operation);
    }
    try {
      const result = await action(attempt);
      if (attempt > 1) {
        emitRetrySucceeded(context, {
          operation: options.operation,
          attempt,
          maxAttempts,
          elapsedMs: context.now() - context.startedAtMs,
        });
      }
      return result;
    } catch (error) {
      if (!options.shouldRetry(error)) {
        throw error;
      }
      if (attempt >= maxAttempts) {
        throw new RetryExhaustedError(options.operation, attempt, error);
      }

      const delayMs = retryDelayMs(context, attempt, error);
      if (remainingRetryBudgetMs(context) <= delayMs) {
        throw new RetryBudgetExceededError(options.operation, error);
      }
      emitRetryScheduled(context, {
        operation: options.operation,
        failedAttempt: attempt,
        nextAttempt: attempt + 1,
        maxAttempts,
        delayMs,
        error,
      });
      await context.sleep(delayMs);
    }
  }
  throw new Error(`${options.operation}出现无法到达的重试状态。`);
}
