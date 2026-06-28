import type { BrowserContext } from "playwright";

export type PlaywrightCookie = Parameters<BrowserContext["addCookies"]>[0][number];

export interface ParsedNetscapeCookies {
  cookies: PlaywrightCookie[];
  skippedLineCount: number;
}

function normalizedDomain(domain: string, includeSubdomains: boolean): string {
  const withoutLeadingDot = domain.replace(/^\.+/, "");
  return includeSubdomains ? `.${withoutLeadingDot}` : withoutLeadingDot;
}

export function parseNetscapeCookies(content: string): ParsedNetscapeCookies {
  const cookies: PlaywrightCookie[] = [];
  let skippedLineCount = 0;

  for (const rawLine of content.split(/\r?\n/u)) {
    if (rawLine.trim() === "") {
      continue;
    }

    const httpOnly = rawLine.startsWith("#HttpOnly_");
    if (rawLine.startsWith("#") && !httpOnly) {
      continue;
    }

    const dataLine = httpOnly
      ? rawLine.slice("#HttpOnly_".length)
      : rawLine;
    const fields = dataLine.split("\t");
    if (fields.length < 7) {
      skippedLineCount += 1;
      continue;
    }

    const [
      rawDomain,
      rawIncludeSubdomains,
      rawPath,
      rawSecure,
      rawExpires,
      name,
      ...valueParts
    ] = fields;
    const domain = rawDomain.trim();
    const cookiePath = rawPath.trim();
    const expires = Number(rawExpires.trim());

    if (
      domain === "" ||
      cookiePath === "" ||
      name === "" ||
      !Number.isFinite(expires) ||
      expires < 0
    ) {
      skippedLineCount += 1;
      continue;
    }

    const cookie: PlaywrightCookie = {
      name,
      value: valueParts.join("\t"),
      domain: normalizedDomain(
        domain,
        rawIncludeSubdomains.trim().toUpperCase() === "TRUE",
      ),
      path: cookiePath,
      httpOnly,
      secure: rawSecure.trim().toUpperCase() === "TRUE",
    };

    // Netscape 格式中的 0 表示会话 Cookie；Playwright 中省略 expires 即可。
    if (expires > 0) {
      cookie.expires = expires;
    }
    cookies.push(cookie);
  }

  return { cookies, skippedLineCount };
}

export function cookieDomainMatchesHostname(
  cookieDomain: string,
  hostname: string,
): boolean {
  const normalizedCookieDomain = cookieDomain.toLowerCase();
  const normalizedHostname = hostname.toLowerCase();

  if (!normalizedCookieDomain.startsWith(".")) {
    return normalizedHostname === normalizedCookieDomain;
  }

  const parentDomain = normalizedCookieDomain.slice(1);
  return (
    normalizedHostname === parentDomain ||
    normalizedHostname.endsWith(`.${parentDomain}`)
  );
}
