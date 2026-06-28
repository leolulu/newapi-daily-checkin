import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext } from "playwright";
import type { SiteConfig } from "./config.js";
import {
  cookieDomainMatchesHostname,
  parseNetscapeCookies,
  type PlaywrightCookie,
} from "./netscape-cookies.js";

export interface CookieContext {
  cookies: BrowserContext["cookies"];
  addCookies: BrowserContext["addCookies"];
  clearCookies: BrowserContext["clearCookies"];
}

export type CookieImportStatus = "file-missing" | "unchanged" | "imported";

export interface CookieImportResult {
  status: CookieImportStatus;
  siteId?: string;
  parsedCount: number;
  importedCount: number;
  replacedCount: number;
  unmatchedCount: number;
  skippedLineCount: number;
}

export interface DetectedCookieTarget {
  site: SiteConfig;
  cookies: PlaywrightCookie[];
  unmatchedCount: number;
}

interface CookieImportState {
  version: 1;
  imports: Record<
    string,
    {
      sha256: string;
      importedAt: string;
    }
  >;
}

function cookieBelongsToSite(
  cookie: { domain: string },
  site: SiteConfig,
): boolean {
  return cookieDomainMatchesHostname(cookie.domain, site.baseUrl.hostname);
}

function cookieKey(cookie: PlaywrightCookie): string {
  return [
    cookie.name,
    cookie.domain?.toLowerCase() ?? "",
    cookie.path ?? "",
  ].join("\u0000");
}

function deduplicateCookies(cookies: PlaywrightCookie[]): PlaywrightCookie[] {
  const unique = new Map<string, PlaywrightCookie>();
  for (const cookie of cookies) {
    unique.set(cookieKey(cookie), cookie);
  }
  return [...unique.values()];
}

export function detectCookieTarget(
  cookies: PlaywrightCookie[],
  sites: SiteConfig[],
  nowSeconds = Math.floor(Date.now() / 1000),
): DetectedCookieTarget {
  const activeCookies = cookies.filter(
    (cookie): cookie is PlaywrightCookie & { domain: string } =>
      cookie.domain !== undefined &&
      (cookie.expires === undefined || cookie.expires > nowSeconds),
  );
  if (activeCookies.length === 0) {
    throw new Error("cookies.txt 中没有尚未过期的有效 Cookie。");
  }

  const candidates = sites.filter((site) =>
    activeCookies.some((cookie) => cookieBelongsToSite(cookie, site)),
  );
  if (candidates.length === 0) {
    const domains = [
      ...new Set(activeCookies.map((cookie) => cookie.domain).filter(Boolean)),
    ];
    throw new Error(
      `cookies.txt 的域名未匹配任何已配置站点：${domains.join(", ")}`,
    );
  }
  if (candidates.length > 1) {
    throw new Error(
      `cookies.txt 同时匹配多个站点，已拒绝导入：${candidates
        .map((site) => site.id)
        .join(", ")}`,
    );
  }

  const site = candidates[0];
  const targetCookies = deduplicateCookies(
    activeCookies.filter((cookie) => cookieBelongsToSite(cookie, site)),
  );
  return {
    site,
    cookies: targetCookies,
    unmatchedCount: activeCookies.length - targetCookies.length,
  };
}

function sameCookieValue(
  existing: Awaited<ReturnType<BrowserContext["cookies"]>>[number],
  incoming: PlaywrightCookie,
): boolean {
  const incomingExpires = incoming.expires ?? -1;
  return (
    existing.name === incoming.name &&
    existing.domain.toLowerCase() === incoming.domain?.toLowerCase() &&
    existing.path === incoming.path &&
    existing.value === incoming.value &&
    existing.expires === incomingExpires &&
    existing.httpOnly === (incoming.httpOnly ?? false) &&
    existing.secure === (incoming.secure ?? false)
  );
}

async function readState(stateFile: string): Promise<CookieImportState> {
  try {
    const value = JSON.parse(await readFile(stateFile, "utf8")) as CookieImportState;
    if (value.version === 1 && typeof value.imports === "object") {
      return value;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // 状态文件只保存派生信息，损坏时安全地重建即可。
    }
  }
  return { version: 1, imports: {} };
}

async function writeState(
  stateFile: string,
  state: CookieImportState,
): Promise<void> {
  await mkdir(path.dirname(stateFile), { recursive: true });
  const temporaryFile = `${stateFile}.tmp`;
  await writeFile(temporaryFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(temporaryFile, stateFile);
}

async function recordImport(
  stateFile: string,
  siteId: string,
  sha256: string,
): Promise<void> {
  const state = await readState(stateFile);
  state.imports[siteId] = {
    sha256,
    importedAt: new Date().toISOString(),
  };
  await writeState(stateFile, state);
}

export async function importCookieUpdate(
  context: CookieContext,
  sites: SiteConfig[],
  cookiesFile: string,
  stateFile: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<CookieImportResult> {
  let content: string;
  try {
    content = await readFile(cookiesFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        status: "file-missing",
        parsedCount: 0,
        importedCount: 0,
        replacedCount: 0,
        unmatchedCount: 0,
        skippedLineCount: 0,
      };
    }
    throw error;
  }

  const parsed = parseNetscapeCookies(content);
  const detected = detectCookieTarget(parsed.cookies, sites, nowSeconds);
  const fileHash = createHash("sha256").update(content).digest("hex");
  const existingCookies = await context.cookies();
  const alreadyCurrent = detected.cookies.every((incoming) =>
    existingCookies.some((existing) => sameCookieValue(existing, incoming)),
  );

  if (alreadyCurrent) {
    await recordImport(stateFile, detected.site.id, fileHash);
    return {
      status: "unchanged",
      siteId: detected.site.id,
      parsedCount: parsed.cookies.length,
      importedCount: 0,
      replacedCount: 0,
      unmatchedCount: detected.unmatchedCount,
      skippedLineCount: parsed.skippedLineCount,
    };
  }

  const incomingNames = new Set(detected.cookies.map((cookie) => cookie.name));
  const cookiesToReplace = existingCookies.filter(
    (cookie) =>
      incomingNames.has(cookie.name) &&
      cookieDomainMatchesHostname(cookie.domain, detected.site.baseUrl.hostname),
  );

  for (const cookie of cookiesToReplace) {
    const owners = sites.filter((site) => cookieBelongsToSite(cookie, site));
    if (owners.some((site) => site.id !== detected.site.id)) {
      throw new Error(
        `现有 Cookie ${cookie.name} 的域名 ${cookie.domain} 同时属于多个站点，已拒绝替换。`,
      );
    }
  }

  for (const cookie of cookiesToReplace) {
    await context.clearCookies({
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path,
    });
  }
  await context.addCookies(detected.cookies);
  await recordImport(stateFile, detected.site.id, fileHash);

  return {
    status: "imported",
    siteId: detected.site.id,
    parsedCount: parsed.cookies.length,
    importedCount: detected.cookies.length,
    replacedCount: cookiesToReplace.length,
    unmatchedCount: detected.unmatchedCount,
    skippedLineCount: parsed.skippedLineCount,
  };
}
