import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export interface RuntimeConfig {
  proxyServer: string;
  userDataDir: string;
  cookiesFile: string;
  cookieStateFile: string;
  headless: boolean;
  keepBrowserOpen: boolean;
  navigationTimeoutMs: number;
  retryMaxAttempts: number;
  retryBaseDelayMs: number;
  retrySiteBudgetMs: number;
}

export interface SiteConfig {
  id: string;
  name: string;
  adapter: string;
  baseUrl: URL;
  userId: number;
  accessToken: string;
  useProxy: boolean;
  enabled: boolean;
}

export interface ProjectConfig {
  runtime: RuntimeConfig;
  sites: SiteConfig[];
}

export type RunMode = "manual" | "auto";

export type SiteSelection =
  | { listOnly: true; mode: RunMode | null; sites: [] }
  | { listOnly: false; mode: RunMode; sites: SiteConfig[] };

interface RawSitesFile {
  sites?: unknown;
}

interface RawSite {
  id?: unknown;
  name?: unknown;
  adapter?: unknown;
  baseUrl?: unknown;
  userId?: unknown;
  accessToken?: unknown;
  useProxy?: unknown;
  enabled?: unknown;
}

export const projectRoot = path.resolve(
  fileURLToPath(new URL("..", import.meta.url)),
);

function loadDotEnv(): void {
  const envFile = path.join(projectRoot, ".env");
  if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
  }
}

function parsePositiveInteger(
  name: string,
  value: string | undefined,
  defaultValue: number,
): number {
  if (value === undefined || value.trim() === "") {
    return defaultValue;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} 必须是正整数。`);
  }
  return parsed;
}

function resolveProjectPath(value: string | undefined, fallback: string): string {
  const configuredPath = value?.trim() || fallback;
  return path.isAbsolute(configuredPath)
    ? path.normalize(configuredPath)
    : path.resolve(projectRoot, configuredPath);
}

function parseSite(raw: RawSite, index: number): SiteConfig {
  const label = `sites.json 中第 ${index + 1} 个站点`;
  if (typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9_-]*$/u.test(raw.id)) {
    throw new Error(`${label}的 id 只能包含小写字母、数字、短横线和下划线。`);
  }
  if (typeof raw.baseUrl !== "string") {
    throw new Error(`${label}缺少 baseUrl。`);
  }

  let baseUrl: URL;
  try {
    baseUrl = new URL(raw.baseUrl);
  } catch {
    throw new Error(`${label}的 baseUrl 不是有效网址。`);
  }
  if (!["http:", "https:"].includes(baseUrl.protocol)) {
    throw new Error(`${label}的 baseUrl 只支持 http:// 或 https://。`);
  }

  const userId = Number(raw.userId);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error(`${label}的 userId 必须是正整数。`);
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new Error(`${label}的 enabled 必须是布尔值。`);
  }
  if (raw.accessToken !== undefined && typeof raw.accessToken !== "string") {
    throw new Error(`${label}的 accessToken 必须是字符串。`);
  }
  if (raw.useProxy !== undefined && typeof raw.useProxy !== "boolean") {
    throw new Error(`${label}的 useProxy 必须是布尔值。`);
  }

  return {
    id: raw.id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : raw.id,
    adapter:
      typeof raw.adapter === "string" && raw.adapter.trim()
        ? raw.adapter.trim()
        : "newapi",
    baseUrl,
    userId,
    accessToken:
      typeof raw.accessToken === "string" ? raw.accessToken.trim() : "",
    useProxy: raw.useProxy ?? true,
    enabled: raw.enabled ?? true,
  };
}

function loadSites(sitesFile: string): SiteConfig[] {
  let parsed: RawSitesFile;
  try {
    parsed = JSON.parse(readFileSync(sitesFile, "utf8")) as RawSitesFile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`找不到站点配置文件：${sitesFile}`);
    }
    throw new Error(`无法读取站点配置文件：${String(error)}`);
  }
  if (!Array.isArray(parsed.sites) || parsed.sites.length === 0) {
    throw new Error("sites.json 至少需要配置一个站点。");
  }

  const sites = parsed.sites.map((site, index) =>
    parseSite(site as RawSite, index),
  );
  const ids = new Set<string>();
  const origins = new Set<string>();
  for (const site of sites) {
    if (ids.has(site.id)) {
      throw new Error(`sites.json 中存在重复站点 id：${site.id}`);
    }
    if (origins.has(site.baseUrl.origin)) {
      throw new Error(
        `同一份 user-data 不支持同域名多账号：${site.baseUrl.origin}`,
      );
    }
    ids.add(site.id);
    origins.add(site.baseUrl.origin);
  }
  return sites;
}

export function loadConfig(): ProjectConfig {
  loadDotEnv();
  const userDataDir = resolveProjectPath(
    process.env.USER_DATA_DIR,
    "user-data",
  );
  const sitesFile = resolveProjectPath(process.env.SITES_FILE, "sites.json");

  return {
    runtime: {
      proxyServer:
        process.env.PROXY_SERVER?.trim() || "http://127.0.0.1:7890",
      userDataDir,
      cookiesFile: resolveProjectPath(process.env.COOKIES_FILE, "cookies.txt"),
      cookieStateFile: path.join(userDataDir, ".newapi-cookie-imports.json"),
      headless: false,
      keepBrowserOpen: true,
      navigationTimeoutMs: parsePositiveInteger(
        "NAVIGATION_TIMEOUT_MS",
        process.env.NAVIGATION_TIMEOUT_MS,
        30_000,
      ),
      retryMaxAttempts: parsePositiveInteger(
        "RETRY_MAX_ATTEMPTS",
        process.env.RETRY_MAX_ATTEMPTS,
        3,
      ),
      retryBaseDelayMs: parsePositiveInteger(
        "RETRY_BASE_DELAY_MS",
        process.env.RETRY_BASE_DELAY_MS,
        2_000,
      ),
      retrySiteBudgetMs: parsePositiveInteger(
        "RETRY_SITE_BUDGET_MS",
        process.env.RETRY_SITE_BUDGET_MS,
        120_000,
      ),
    },
    sites: loadSites(sitesFile),
  };
}

export function selectSites(
  sites: SiteConfig[],
  args: string[],
): SiteSelection {
  let listOnly = false;
  let selectAll = false;
  let mode: RunMode | undefined;
  const requestedIds: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--") {
      // pnpm run script -- --flag 会把独立的 -- 一并传给部分脚本环境。
      continue;
    } else if (argument === "--list") {
      listOnly = true;
    } else if (argument === "--all") {
      selectAll = true;
    } else if (argument === "--mode") {
      const requestedMode = args[index + 1];
      if (requestedMode !== "manual" && requestedMode !== "auto") {
        throw new Error("--mode 后必须提供 manual 或 auto。");
      }
      if (mode !== undefined) {
        throw new Error("--mode 只能指定一次。");
      }
      mode = requestedMode;
      index += 1;
    } else if (argument === "--site") {
      const id = args[index + 1];
      if (!id || id.startsWith("--")) {
        throw new Error("--site 后必须提供站点 id。");
      }
      requestedIds.push(id);
      index += 1;
    } else {
      throw new Error(`未知参数：${argument}`);
    }
  }

  if (selectAll && requestedIds.length > 0) {
    throw new Error("--all 与 --site 不能同时使用。");
  }
  if (listOnly) {
    return { listOnly: true, mode: mode ?? null, sites: [] };
  }
  if (mode === undefined) {
    throw new Error(
      "运行签到时必须通过 --mode manual 或 --mode auto 明确指定模式。",
    );
  }
  if (selectAll || requestedIds.length === 0) {
    const enabledSites = sites.filter((site) => site.enabled);
    if (enabledSites.length === 0) {
      throw new Error("没有启用的站点。");
    }
    return { listOnly: false, mode, sites: enabledSites };
  }

  const selectedSites = requestedIds.map((id) => {
    const site = sites.find((candidate) => candidate.id === id);
    if (!site) {
      throw new Error(`找不到站点：${id}`);
    }
    return site;
  });
  return { listOnly: false, mode, sites: selectedSites };
}

export function applyRunMode(
  runtime: RuntimeConfig,
  mode: RunMode,
): RuntimeConfig {
  return {
    ...runtime,
    headless: mode === "auto",
    keepBrowserOpen: mode === "manual",
  };
}
