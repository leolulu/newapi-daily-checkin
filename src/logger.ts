import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { CheckInResult } from "./sites/types.js";

export const DEFAULT_LOG_TIME_ZONE = "Asia/Shanghai";

export interface RunSummary {
  totalSites: number;
  checkedIn: number;
  alreadyCheckedIn: number;
  captchaRequired: number;
  failed: number;
  totalRewardUsd: number;
}

export interface RunLoggerOptions {
  logsDir: string;
  timeZone?: string;
  now?: () => Date;
  runId?: string;
  echo?: boolean;
  pathRedactions?: PathRedaction[];
}

export interface PathRedaction {
  path: string;
  replacement: string;
}

type RunOutcome = "success" | "failed";

interface TextRedaction {
  pattern: RegExp;
  replacement: string;
  sourceLength: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function pathVariants(value: string): string[] {
  const resolved = path.resolve(value);
  return [
    resolved,
    resolved.replace(/\\/gu, "/"),
    pathToFileURL(resolved).href,
  ];
}

function dateParts(date: Date, timeZone: string): Record<string, string> {
  return Object.fromEntries(
    new Intl.DateTimeFormat("zh-CN", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
}

export function formatLogDate(
  date: Date,
  timeZone = DEFAULT_LOG_TIME_ZONE,
): string {
  const parts = dateParts(date, timeZone);
  return `${parts.year}${parts.month}${parts.day}`;
}

export function formatLogTimestamp(
  date: Date,
  timeZone = DEFAULT_LOG_TIME_ZONE,
): string {
  const parts = dateParts(date, timeZone);
  const milliseconds = String(date.getMilliseconds()).padStart(3, "0");
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}.${milliseconds}`;
}

export function formatRunSummary(summary: RunSummary): string {
  return [
    `站点总数=${summary.totalSites}`,
    `签到成功=${summary.checkedIn}`,
    `今日已签到=${summary.alreadyCheckedIn}`,
    `待人工验证=${summary.captchaRequired}`,
    `失败=${summary.failed}`,
    `本次奖励=$${summary.totalRewardUsd.toFixed(2)}`,
  ].join("，");
}

function formatUsd(value: number | undefined): string {
  return value === undefined ? "无法获取" : `$${value.toFixed(2)}`;
}

export function describeQuotaChange(result: CheckInResult): string {
  const before = formatUsd(result.quotaBeforeUsd);
  const after = formatUsd(result.quotaAfterUsd);
  const delta =
    result.quotaBeforeUsd === undefined || result.quotaAfterUsd === undefined
      ? undefined
      : result.quotaAfterUsd - result.quotaBeforeUsd;
  const change =
    delta === undefined
      ? "无法计算"
      : `${delta >= 0 ? "+" : "-"}$${Math.abs(delta).toFixed(2)}`;
  return `签到前额度=${before}；签到后额度=${after}；额度变化=${change}`;
}

export function describeCurrentQuota(result: CheckInResult): string {
  return `当前额度=${formatUsd(result.quotaBeforeUsd)}`;
}

export class RunLogger {
  readonly logFile: string;
  readonly runId: string;

  private readonly timeZone: string;
  private readonly now: () => Date;
  private readonly echo: boolean;
  private readonly startedAt: Date;
  private readonly redactions: TextRedaction[] = [];
  private writeFailure: unknown;
  private writeQueue: Promise<void> = Promise.resolve();

  private constructor(
    logFile: string,
    runId: string,
    startedAt: Date,
    options: RunLoggerOptions,
  ) {
    this.logFile = logFile;
    this.runId = runId;
    this.startedAt = startedAt;
    this.timeZone = options.timeZone ?? DEFAULT_LOG_TIME_ZONE;
    this.now = options.now ?? (() => new Date());
    this.echo = options.echo ?? true;
    for (const redaction of options.pathRedactions ?? []) {
      this.addPathRedaction(redaction.path, redaction.replacement);
    }
  }

  static async create(options: RunLoggerOptions): Promise<RunLogger> {
    const timeZone = options.timeZone ?? DEFAULT_LOG_TIME_ZONE;
    const now = options.now ?? (() => new Date());
    const startedAt = now();
    const runId = options.runId ?? randomUUID().slice(0, 8);
    const logFile = path.join(
      options.logsDir,
      `${formatLogDate(startedAt, timeZone)}.log`,
    );

    await mkdir(options.logsDir, { recursive: true });
    const logger = new RunLogger(logFile, runId, startedAt, {
      ...options,
      timeZone,
      now,
    });
    logger.append(
      `${"=".repeat(80)}\n${logger.line("INFO", "运行", `开始；运行 ID=${runId}`)}\n`,
    );
    await logger.flush();
    return logger;
  }

  info(scope: string, message: string): void {
    const safeMessage = this.redact(message);
    if (this.echo) {
      console.log(`[${scope}] ${safeMessage}`);
    }
    this.append(`${this.line("INFO", scope, safeMessage)}\n`);
  }

  warn(scope: string, message: string): void {
    const safeMessage = this.redact(message);
    if (this.echo) {
      console.warn(`[${scope}] ${safeMessage}`);
    }
    this.append(`${this.line("WARN", scope, safeMessage)}\n`);
  }

  error(scope: string, message: string, error?: unknown): void {
    const safeMessage = this.redact(message);
    if (this.echo) {
      console.error(`[${scope}] ${safeMessage}`);
    }
    this.append(`${this.line("ERROR", scope, safeMessage)}\n`);

    if (error instanceof Error && error.stack) {
      const stack = this.redact(error.stack).replace(/\r?\n/gu, "\n    ");
      this.append(`${this.line("ERROR", scope, `堆栈：${stack}`)}\n`);
    }
  }

  addPathRedaction(value: string, replacement: string): void {
    if (!value.trim() || !replacement.trim()) {
      return;
    }
    for (const variant of new Set(pathVariants(value))) {
      this.redactions.push({
        pattern: new RegExp(escapeRegExp(variant), "giu"),
        replacement,
        sourceLength: variant.length,
      });
    }
    this.redactions.sort((left, right) => right.sourceLength - left.sourceLength);
  }

  addSecretRedaction(value: string, replacement = "[Access Token]"): void {
    const secret = value.trim();
    if (!secret || !replacement.trim()) {
      return;
    }
    this.redactions.push({
      pattern: new RegExp(escapeRegExp(secret), "gu"),
      replacement,
      sourceLength: secret.length,
    });
    this.redactions.sort((left, right) => right.sourceLength - left.sourceLength);
  }

  summary(summary: RunSummary): void {
    this.info("汇总", formatRunSummary(summary));
  }

  async finish(outcome: RunOutcome): Promise<void> {
    const finishedAt = this.now();
    const durationMs = Math.max(0, finishedAt.getTime() - this.startedAt.getTime());
    this.info(
      "运行",
      `结束；运行 ID=${this.runId}；结果=${outcome === "success" ? "成功" : "失败"}；耗时=${durationMs}ms`,
    );
    this.append(`${"=".repeat(80)}\n`);
    await this.flush();
  }

  async flush(): Promise<void> {
    await this.writeQueue;
    if (this.writeFailure !== undefined) {
      throw this.writeFailure;
    }
  }

  private line(
    level: "INFO" | "WARN" | "ERROR",
    scope: string,
    message: string,
  ): string {
    return `${formatLogTimestamp(this.now(), this.timeZone)} ${level} [${scope}] ${message}`;
  }

  private redact(value: string): string {
    let redacted = value;
    for (const { pattern, replacement } of this.redactions) {
      redacted = redacted.replace(pattern, () => replacement);
    }
    return redacted;
  }

  private append(content: string): void {
    this.writeQueue = this.writeQueue.then(async () => {
      try {
        await appendFile(this.logFile, content, "utf8");
      } catch (error) {
        this.writeFailure ??= error;
      }
    });
  }
}
