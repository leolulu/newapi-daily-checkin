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
}

export interface SiteConfig {
  id: string;
  name: string;
  adapter: string;
  baseUrl: URL;
  userId: number;
  enabled: boolean;
}

export interface ProjectConfig {
  runtime: RuntimeConfig;
  sites: SiteConfig[];
}

export interface SiteSelection {
  listOnly: boolean;
  sites: SiteConfig[];
}

interface RawSitesFile {
  sites?: unknown;
}

interface RawSite {
  id?: unknown;
  name?: unknown;
  adapter?: unknown;
  baseUrl?: unknown;
  userId?: unknown;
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

function parseBoolean(
  name: string,
  value: string | undefined,
  defaultValue: boolean,
): boolean {
  if (value === undefined || value.trim() === "") {
    return defaultValue;
  }

  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  throw new Error(`${name} 必须是 true/false、1/0、yes/no 或 on/off。`);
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

  return {
    id: raw.id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : raw.id,
    adapter:
      typeof raw.adapter === "string" && raw.adapter.trim()
        ? raw.adapter.trim()
        : "newapi",
    baseUrl,
    userId,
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
  const headless = parseBoolean("HEADLESS", process.env.HEADLESS, false);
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
      headless,
      keepBrowserOpen: parseBoolean(
        "KEEP_BROWSER_OPEN",
        process.env.KEEP_BROWSER_OPEN,
        !headless,
      ),
      navigationTimeoutMs: parsePositiveInteger(
        "NAVIGATION_TIMEOUT_MS",
        process.env.NAVIGATION_TIMEOUT_MS,
        30_000,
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
    return { listOnly: true, sites: [] };
  }
  if (selectAll || requestedIds.length === 0) {
    const enabledSites = sites.filter((site) => site.enabled);
    if (enabledSites.length === 0) {
      throw new Error("没有启用的站点。");
    }
    return { listOnly: false, sites: enabledSites };
  }

  const selectedSites = requestedIds.map((id) => {
    const site = sites.find((candidate) => candidate.id === id);
    if (!site) {
      throw new Error(`找不到站点：${id}`);
    }
    return site;
  });
  return { listOnly: false, sites: selectedSites };
}
