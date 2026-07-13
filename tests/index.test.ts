import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  chromium,
  type APIRequestContext,
  type APIResponse,
  type BrowserContext,
  type Page,
} from "playwright";
import {
  buildIsolatedRequestContextOptions,
  buildLaunchOptions,
} from "../src/browser.js";
import { AccessTokenPreflightError } from "../src/check-in.js";
import {
  applyRunMode,
  selectSites,
  type RuntimeConfig,
  type SiteConfig,
} from "../src/config.js";
import {
  detectCookieTarget,
  importCookieUpdate,
  type CookieContext,
} from "../src/cookie-loader.js";
import {
  describeCurrentQuota,
  describeQuotaChange,
  formatLogDate,
  formatLogTimestamp,
  formatRunSummary,
  RunLogger,
} from "../src/logger.js";
import {
  cookieDomainMatchesHostname,
  parseNetscapeCookies,
  type PlaywrightCookie,
} from "../src/netscape-cookies.js";
import {
  buildAccessTokenHeaders,
  decideCheckInAction,
  formatQuotaUsd,
  newApiAdapter,
  normalizeAccessToken,
} from "../src/sites/newapi.js";
import { resolveSiteAdapter } from "../src/sites/index.js";
import {
  createRetryContext,
  RetryBudgetExceededError,
  withRetry,
  type RetryContext,
  type RetryEvent,
} from "../src/retry.js";

function makeSite(id: string, hostname: string): SiteConfig {
  return {
    id,
    name: id,
    adapter: "newapi",
    baseUrl: new URL(`https://${hostname}/console/personal`),
    userId: 1,
    accessToken: "",
    useProxy: true,
    enabled: true,
  };
}

function makeRuntime(
  overrides: Partial<RuntimeConfig> = {},
): RuntimeConfig {
  return {
    proxyServer: "http://127.0.0.1:7890",
    userDataDir: "user-data",
    cookiesFile: "cookies.txt",
    cookieStateFile: "user-data/.cookie-state.json",
    headless: false,
    keepBrowserOpen: true,
    navigationTimeoutMs: 30_000,
    retryMaxAttempts: 3,
    retryBaseDelayMs: 2_000,
    retrySiteBudgetMs: 120_000,
    ...overrides,
  };
}

function makeRetry(events: RetryEvent[] = []): RetryContext {
  let clockMs = 0;
  return createRetryContext({
    maxAttempts: 3,
    baseDelayMs: 10,
    budgetMs: 10_000,
    now: () => clockMs,
    sleep: async (delayMs) => {
      clockMs += delayMs;
    },
    random: () => 0.5,
    onEvent: (event) => events.push(event),
  });
}

function storedCookie(
  name: string,
  value: string,
  domain: string,
  cookiePath = "/",
) {
  return {
    name,
    value,
    domain,
    path: cookiePath,
    expires: 2_147_483_647,
    httpOnly: true,
    secure: true,
    sameSite: "Lax" as const,
  };
}

function apiResponse(body: unknown, status = 200): APIResponse {
  return {
    ok: () => status >= 200 && status < 300,
    status: () => status,
    headers: () => ({}),
    json: async () => body,
  } as unknown as APIResponse;
}

function createMemoryCookieContext(initialCookies: ReturnType<typeof storedCookie>[]) {
  let cookies = [...initialCookies];
  const cleared: Array<{ name?: string | RegExp; domain?: string | RegExp; path?: string | RegExp }> = [];
  let addCallCount = 0;

  const matches = (actual: string, expected?: string | RegExp): boolean =>
    expected === undefined ||
    (typeof expected === "string" ? actual === expected : expected.test(actual));

  const context = {
    cookies: async () => cookies,
    clearCookies: async (options = {}) => {
      cleared.push(options);
      cookies = cookies.filter(
        (cookie) =>
          !(
            matches(cookie.name, options.name) &&
            matches(cookie.domain, options.domain) &&
            matches(cookie.path, options.path)
          ),
      );
    },
    addCookies: async (incomingCookies: PlaywrightCookie[]) => {
      addCallCount += 1;
      for (const incoming of incomingCookies) {
        cookies = cookies.filter(
          (cookie) =>
            !(
              cookie.name === incoming.name &&
              cookie.domain === incoming.domain &&
              cookie.path === incoming.path
            ),
        );
        cookies.push(
          storedCookie(
            incoming.name,
            incoming.value,
            incoming.domain ?? "",
            incoming.path ?? "/",
          ),
        );
      }
    },
  } as unknown as CookieContext;

  return {
    context,
    getCookies: () => cookies,
    getCleared: () => cleared,
    getAddCallCount: () => addCallCount,
  };
}

test("解析 Netscape Cookie，并识别 HttpOnly 与会话 Cookie", () => {
  const content = [
    "# Netscape HTTP Cookie File",
    "#HttpOnly_.example.com\tTRUE\t/\tTRUE\t2147483647\tsid\tabc123",
    "example.com\tFALSE\t/\tFALSE\t0\ttheme\tdark",
    "invalid-line",
  ].join("\n");

  const result = parseNetscapeCookies(content);
  assert.equal(result.cookies.length, 2);
  assert.equal(result.skippedLineCount, 1);
  assert.deepEqual(result.cookies[0], {
    name: "sid",
    value: "abc123",
    domain: ".example.com",
    path: "/",
    httpOnly: true,
    secure: true,
    expires: 2_147_483_647,
  });
  assert.equal(result.cookies[1]?.expires, undefined);
});

test("Cookie 域名匹配遵循主机 Cookie 与子域 Cookie 的区别", () => {
  assert.equal(cookieDomainMatchesHostname("example.com", "example.com"), true);
  assert.equal(cookieDomainMatchesHostname("example.com", "api.example.com"), false);
  assert.equal(cookieDomainMatchesHostname(".example.com", "api.example.com"), true);
  assert.equal(cookieDomainMatchesHostname(".example.com", "notexample.com"), false);
});

test("根据 Netscape domain 自动识别唯一站点", () => {
  const alpha = makeSite("alpha", "api.alpha.example");
  const beta = makeSite("beta", "api.beta.test");
  const detected = detectCookieTarget(
    [
      {
        name: "session",
        value: "alpha-session",
        domain: "api.alpha.example",
        path: "/",
      },
    ],
    [alpha, beta],
  );
  assert.equal(detected.site.id, "alpha");
  assert.equal(detected.cookies.length, 1);
});

test("未知域名和同时匹配多个站点的父域 Cookie 会被拒绝", () => {
  const alpha = makeSite("alpha", "a.example.com");
  const beta = makeSite("beta", "b.example.com");
  assert.throws(
    () =>
      detectCookieTarget(
        [{ name: "session", value: "x", domain: "unknown.test", path: "/" }],
        [alpha, beta],
      ),
    /未匹配任何已配置站点/u,
  );
  assert.throws(
    () =>
      detectCookieTarget(
        [{ name: "session", value: "x", domain: ".example.com", path: "/" }],
        [alpha, beta],
      ),
    /同时匹配多个站点/u,
  );
});

test("只替换自动识别站点的同名 Cookie，并跳过重复导入", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "newapi-cookie-import-"));
  const cookiesFile = path.join(directory, "cookies.txt");
  const stateFile = path.join(directory, "user-data", ".cookie-state.json");
  const alpha = makeSite("alpha", "api.alpha.example");
  const beta = makeSite("beta", "api.beta.test");
  await writeFile(
    cookiesFile,
    "#HttpOnly_api.alpha.example\tFALSE\t/\tTRUE\t2147483647\tsession\tnew-alpha",
    "utf8",
  );

  const memory = createMemoryCookieContext([
    storedCookie("session", "old-alpha", "api.alpha.example"),
    storedCookie("theme", "dark", "api.alpha.example"),
    storedCookie("session", "keep-beta", "api.beta.test"),
  ]);

  try {
    const first = await importCookieUpdate(
      memory.context,
      [alpha, beta],
      cookiesFile,
      stateFile,
    );
    assert.equal(first.status, "imported");
    assert.equal(first.siteId, "alpha");
    assert.equal(first.replacedCount, 1);
    assert.deepEqual(memory.getCleared(), [
      { name: "session", domain: "api.alpha.example", path: "/" },
    ]);
    assert.equal(
      memory.getCookies().find((cookie) => cookie.domain === "api.alpha.example" && cookie.name === "session")?.value,
      "new-alpha",
    );
    assert.equal(
      memory.getCookies().find((cookie) => cookie.domain === "api.alpha.example" && cookie.name === "theme")?.value,
      "dark",
    );
    assert.equal(
      memory.getCookies().find((cookie) => cookie.domain === "api.beta.test" && cookie.name === "session")?.value,
      "keep-beta",
    );

    const second = await importCookieUpdate(
      memory.context,
      [alpha, beta],
      cookiesFile,
      stateFile,
    );
    assert.equal(second.status, "unchanged");
    assert.equal(memory.getAddCallCount(), 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("根目录没有 cookies.txt 时直接复用共享用户目录", async () => {
  const memory = createMemoryCookieContext([]);
  const result = await importCookieUpdate(
    memory.context,
    [makeSite("alpha", "alpha.example")],
    path.join(tmpdir(), "missing-newapi-cookies.txt"),
    path.join(tmpdir(), "unused-cookie-state.json"),
  );
  assert.equal(result.status, "file-missing");
  assert.equal(memory.getAddCallCount(), 0);
});

test("浏览器使用通用代理，并为 useProxy=false 的站点配置绕过", () => {
  const runtime = makeRuntime();
  const directSite = {
    ...makeSite("direct", "direct.example"),
    useProxy: false,
  };
  assert.deepEqual(buildLaunchOptions(runtime, [directSite]).proxy, {
    server: "http://127.0.0.1:7890",
    bypass: "direct.example",
  });
  assert.deepEqual(buildIsolatedRequestContextOptions(runtime, true).proxy, {
    server: "http://127.0.0.1:7890",
  });
  assert.equal(
    buildIsolatedRequestContextOptions(runtime, false).proxy,
    undefined,
  );
});

test("显式指定模式后默认运行全部启用站点，也支持按 id 选择", () => {
  const alpha = makeSite("alpha", "alpha.example");
  const beta = { ...makeSite("beta", "beta.example"), enabled: false };
  const allEnabledSelection = selectSites(
    [alpha, beta],
    ["--mode", "manual"],
  );
  assert.equal(allEnabledSelection.mode, "manual");
  assert.deepEqual(allEnabledSelection.sites.map((site) => site.id), ["alpha"]);
  assert.deepEqual(
    selectSites([alpha, beta], ["--mode", "manual", "--site", "beta"]).sites.map(
      (site) => site.id,
    ),
    ["beta"],
  );
  assert.deepEqual(
    selectSites(
      [alpha, beta],
      ["--", "--mode", "manual", "--site", "beta"],
    ).sites.map((site) => site.id),
    ["beta"],
  );
});

test("运行模式由 --mode 参数决定，并拒绝无效或重复配置", () => {
  const site = makeSite("alpha", "alpha.example");
  const runtime = makeRuntime();

  const automatic = selectSites([site], ["--mode", "auto"]);
  assert.equal(automatic.mode, "auto");
  assert.deepEqual(applyRunMode(runtime, automatic.mode), {
    ...runtime,
    headless: true,
    keepBrowserOpen: false,
  });
  assert.deepEqual(applyRunMode(runtime, "manual"), {
    ...runtime,
    headless: false,
    keepBrowserOpen: true,
  });
  const listOnly = selectSites([site], ["--list"]);
  assert.equal(listOnly.listOnly, true);
  assert.equal(listOnly.mode, null);
  assert.throws(
    () => selectSites([site], []),
    /必须通过 --mode manual 或 --mode auto/u,
  );
  assert.throws(
    () => selectSites([site], ["--mode", "automatic"]),
    /manual 或 auto/u,
  );
  assert.throws(
    () => selectSites([site], ["--mode", "auto", "--mode", "manual"]),
    /只能指定一次/u,
  );
});

test("Access Token 会规范为 Bearer 请求头且不会混入 Cookie", () => {
  const site = {
    ...makeSite("alpha", "alpha.example"),
    userId: 1234,
    accessToken: "  bearer secret-access-token  ",
  };
  assert.equal(normalizeAccessToken(site.accessToken), "secret-access-token");
  assert.deepEqual(buildAccessTokenHeaders(site), {
    Authorization: "Bearer secret-access-token",
    "New-Api-User": "1234",
  });
  assert.equal("Cookie" in buildAccessTokenHeaders(site), false);
});

test("AT 预检成功后遇到 Turnstile 会停止提交且不混入 Cookie", async () => {
  const site = {
    ...makeSite("alpha", "alpha.example"),
    accessToken: "secret-access-token",
  };
  const calls: Array<{
    method: "GET" | "POST";
    url: string;
    headers?: Record<string, string>;
  }> = [];
  const requestContext = {
    get: async (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => {
      calls.push({ method: "GET", url, headers: options?.headers });
      if (url.endsWith("/api/user/self")) {
        return apiResponse({ success: true, data: { id: 1 } });
      }
      if (url.endsWith("/api/status")) {
        return apiResponse({
          success: true,
          data: {
            checkin_enabled: true,
            turnstile_check: true,
            quota_per_unit: 500_000,
          },
        });
      }
      return apiResponse({
        success: true,
        data: { stats: { checked_in_today: false, total_checkins: 8 } },
      });
    },
    post: async (url: string, options?: { headers?: Record<string, string> }) => {
      calls.push({ method: "POST", url, headers: options?.headers });
      return apiResponse({ success: true });
    },
  } as unknown as APIRequestContext;

  assert.ok(newApiAdapter.checkInWithAccessToken);
  const result = await newApiAdapter.checkInWithAccessToken(
    requestContext,
    makeRuntime({ headless: true, keepBrowserOpen: false }),
    site,
    makeRetry(),
  );
  assert.equal(result.status, "captcha-required");
  assert.equal(calls.some((call) => call.method === "POST"), false);
  assert.deepEqual(calls[0]?.headers, {
    Authorization: "Bearer secret-access-token",
    "New-Api-User": "1",
  });
  assert.equal("Cookie" in (calls[0]?.headers ?? {}), false);
});

test("AT 签到复用预检额度并在成功后查询最新额度", async () => {
  const site = {
    ...makeSite("alpha", "alpha.example"),
    accessToken: "valid-access-token",
  };
  let selfCalls = 0;
  const requestContext = {
    get: async (url: string) => {
      if (url.endsWith("/api/user/self")) {
        selfCalls += 1;
        return apiResponse({
          success: true,
          data: { id: 1, quota: selfCalls === 1 ? 5_000_000 : 6_000_000 },
        });
      }
      if (url.endsWith("/api/status")) {
        return apiResponse({
          success: true,
          data: {
            checkin_enabled: true,
            turnstile_check: false,
            quota_per_unit: 500_000,
          },
        });
      }
      return apiResponse({
        success: true,
        data: { stats: { checked_in_today: false, total_checkins: 8 } },
      });
    },
    post: async () =>
      apiResponse({
        success: true,
        data: { quota_awarded: 1_000_000, checkin_date: "2026-07-13" },
      }),
  } as unknown as APIRequestContext;

  assert.ok(newApiAdapter.checkInWithAccessToken);
  const result = await newApiAdapter.checkInWithAccessToken(
    requestContext,
    makeRuntime({ headless: true, keepBrowserOpen: false }),
    site,
    makeRetry(),
  );

  assert.equal(result.status, "checked-in");
  assert.equal(result.quotaBeforeUsd, 10);
  assert.equal(result.quotaAfterUsd, 12);
  assert.equal(result.rewardUsd, 2);
  assert.equal(selfCalls, 2);
});

test("AT 签到后额度查询失败不会改变签到成功结果", async () => {
  const site = {
    ...makeSite("alpha", "alpha.example"),
    accessToken: "valid-access-token",
  };
  let selfCalls = 0;
  const requestContext = {
    get: async (url: string) => {
      if (url.endsWith("/api/user/self")) {
        selfCalls += 1;
        return selfCalls === 1
          ? apiResponse({ success: true, data: { id: 1, quota: 5_000_000 } })
          : apiResponse({ success: false, message: "额度查询暂不可用" }, 400);
      }
      if (url.endsWith("/api/status")) {
        return apiResponse({
          success: true,
          data: {
            checkin_enabled: true,
            turnstile_check: false,
            quota_per_unit: 500_000,
          },
        });
      }
      return apiResponse({
        success: true,
        data: { stats: { checked_in_today: false, total_checkins: 8 } },
      });
    },
    post: async () =>
      apiResponse({
        success: true,
        data: { quota_awarded: 1_000_000, checkin_date: "2026-07-13" },
      }),
  } as unknown as APIRequestContext;

  assert.ok(newApiAdapter.checkInWithAccessToken);
  const result = await newApiAdapter.checkInWithAccessToken(
    requestContext,
    makeRuntime({ headless: true, keepBrowserOpen: false }),
    site,
    makeRetry(),
  );

  assert.equal(result.status, "checked-in");
  assert.equal(result.quotaBeforeUsd, 10);
  assert.equal(result.quotaAfterUsd, undefined);
  assert.equal(result.rewardUsd, 2);
  assert.equal(selfCalls, 2);
});

test("Cookie 兜底签到也会查询前后额度且不携带 AT", async () => {
  const site = makeSite("alpha", "alpha.example");
  let selfCalls = 0;
  const selfHeaders: Array<Record<string, string> | undefined> = [];
  const requestContext = {
    get: async (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => {
      if (url.endsWith("/api/user/self")) {
        selfCalls += 1;
        selfHeaders.push(options?.headers);
        return apiResponse({
          success: true,
          data: { id: 1, quota: selfCalls === 1 ? 5_000_000 : 5_500_000 },
        });
      }
      if (url.endsWith("/api/status")) {
        return apiResponse({
          success: true,
          data: {
            checkin_enabled: true,
            turnstile_check: false,
            quota_per_unit: 500_000,
          },
        });
      }
      return apiResponse({
        success: true,
        data: { stats: { checked_in_today: false, total_checkins: 8 } },
      });
    },
    post: async () =>
      apiResponse({
        success: true,
        data: { quota_awarded: 500_000, checkin_date: "2026-07-13" },
      }),
  } as unknown as APIRequestContext;
  const context = { request: requestContext } as unknown as BrowserContext;
  const page = {
    url: () => site.baseUrl.toString(),
  } as unknown as Page;

  const result = await newApiAdapter.checkIn(
    context,
    page,
    makeRuntime({ headless: true, keepBrowserOpen: false }),
    site,
    makeRetry(),
  );

  assert.equal(result.status, "checked-in");
  assert.equal(result.quotaBeforeUsd, 10);
  assert.equal(result.quotaAfterUsd, 11);
  assert.equal(result.rewardUsd, 1);
  assert.equal(selfCalls, 2);
  assert.deepEqual(selfHeaders, [
    { "New-Api-User": "1" },
    { "New-Api-User": "1" },
  ]);
  assert.equal(
    selfHeaders.some((headers) => "Authorization" in (headers ?? {})),
    false,
  );
});

test("AT 登录校验失败会抛出可回退到 Cookie 的预检错误", async () => {
  const site = {
    ...makeSite("alpha", "alpha.example"),
    accessToken: "invalid-access-token",
  };
  let authCalls = 0;
  const requestContext = {
    get: async () => {
      authCalls += 1;
      return apiResponse({
        success: false,
        message: "Unauthorized, invalid access token",
      });
    },
  } as unknown as APIRequestContext;

  assert.ok(newApiAdapter.checkInWithAccessToken);
  await assert.rejects(
    newApiAdapter.checkInWithAccessToken(
      requestContext,
      makeRuntime({ headless: true, keepBrowserOpen: false }),
      site,
      makeRetry(),
    ),
    AccessTokenPreflightError,
  );
  assert.equal(authCalls, 1);
});

test("AT 预检后的业务失败不会伪装成可回退错误", async () => {
  const site = {
    ...makeSite("alpha", "alpha.example"),
    accessToken: "valid-access-token",
  };
  const requestContext = {
    get: async (url: string) => {
      if (url.endsWith("/api/user/self")) {
        return apiResponse({ success: true, data: { id: 1 } });
      }
      if (url.endsWith("/api/status")) {
        return apiResponse({
          success: true,
          data: { checkin_enabled: true, turnstile_check: false },
        });
      }
      return apiResponse({ success: false, message: "签到状态暂不可用" }, 503);
    },
  } as unknown as APIRequestContext;

  assert.ok(newApiAdapter.checkInWithAccessToken);
  await assert.rejects(
    newApiAdapter.checkInWithAccessToken(
      requestContext,
      makeRuntime({ headless: true, keepBrowserOpen: false }),
      site,
      makeRetry(),
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error instanceof AccessTokenPreflightError, false);
      assert.match(error.message, /签到状态暂不可用/u);
      return true;
    },
  );
});


test("通用重试执行器按 2 倍退避并在第三次成功", async () => {
  const events: RetryEvent[] = [];
  const retry = makeRetry(events);
  let attempts = 0;
  const result = await withRetry(
    retry,
    { operation: "测试读取", shouldRetry: () => true },
    async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new Error("Timeout 30000ms exceeded");
      }
      return "ok";
    },
  );

  assert.equal(result, "ok");
  assert.equal(attempts, 3);
  assert.deepEqual(
    events
      .filter((event) => event.type === "retry-scheduled")
      .map((event) => event.delayMs),
    [10, 20],
  );
  assert.equal(events.at(-1)?.type, "retry-succeeded");
});

test("剩余预算不足时不会发起下一次重试", async () => {
  let attempts = 0;
  let clockMs = 0;
  const retry = createRetryContext({
    maxAttempts: 3,
    baseDelayMs: 100,
    budgetMs: 50,
    now: () => clockMs,
    sleep: async (delayMs) => {
      clockMs += delayMs;
    },
    random: () => 0.5,
  });

  await assert.rejects(
    withRetry(
      retry,
      { operation: "预算测试", shouldRetry: () => true },
      async () => {
        attempts += 1;
        throw new Error("Timeout 30000ms exceeded");
      },
    ),
    RetryBudgetExceededError,
  );
  assert.equal(attempts, 1);
});

test("AT 状态 GET 超时后只重试失败的读取请求", async () => {
  const site = {
    ...makeSite("alpha", "alpha.example"),
    accessToken: "valid-access-token",
  };
  const events: RetryEvent[] = [];
  let selfCalls = 0;
  let publicStatusCalls = 0;
  let checkInStatusCalls = 0;
  const requestContext = {
    get: async (url: string) => {
      if (url.endsWith("/api/user/self")) {
        selfCalls += 1;
        return apiResponse({ success: true, data: { id: 1 } });
      }
      if (url.endsWith("/api/status")) {
        publicStatusCalls += 1;
        if (publicStatusCalls === 1) {
          throw new Error("apiRequestContext.get: Timeout 30000ms exceeded.");
        }
        return apiResponse({
          success: true,
          data: { checkin_enabled: true, turnstile_check: false },
        });
      }
      checkInStatusCalls += 1;
      return apiResponse({
        success: true,
        data: { stats: { checked_in_today: true, total_checkins: 9 } },
      });
    },
  } as unknown as APIRequestContext;

  assert.ok(newApiAdapter.checkInWithAccessToken);
  const result = await newApiAdapter.checkInWithAccessToken(
    requestContext,
    makeRuntime({ headless: true, keepBrowserOpen: false }),
    site,
    makeRetry(events),
  );

  assert.equal(result.status, "already-checked-in");
  assert.equal(selfCalls, 1);
  assert.equal(publicStatusCalls, 2);
  assert.equal(checkInStatusCalls, 1);
  assert.ok(
    events.some(
      (event) =>
        event.type === "retry-scheduled" &&
        event.operation.includes("站点状态查询"),
    ),
  );
});

test("POST 超时后查询到已签到时不会重复提交", async () => {
  const site = {
    ...makeSite("alpha", "alpha.example"),
    accessToken: "valid-access-token",
  };
  let checkInStatusCalls = 0;
  let postCalls = 0;
  const requestContext = {
    get: async (url: string) => {
      if (url.endsWith("/api/user/self")) {
        return apiResponse({ success: true, data: { id: 1 } });
      }
      if (url.endsWith("/api/status")) {
        return apiResponse({
          success: true,
          data: {
            checkin_enabled: true,
            turnstile_check: false,
            quota_per_unit: 500_000,
          },
        });
      }
      checkInStatusCalls += 1;
      return apiResponse({
        success: true,
        data: {
          stats: {
            checked_in_today: checkInStatusCalls >= 2,
            total_checkins: 10,
          },
        },
      });
    },
    post: async () => {
      postCalls += 1;
      throw new Error("apiRequestContext.post: Timeout 30000ms exceeded.");
    },
  } as unknown as APIRequestContext;

  assert.ok(newApiAdapter.checkInWithAccessToken);
  const result = await newApiAdapter.checkInWithAccessToken(
    requestContext,
    makeRuntime({ headless: true, keepBrowserOpen: false }),
    site,
    makeRetry(),
  );

  assert.equal(result.status, "checked-in");
  assert.equal(result.rewardUsd, undefined);
  assert.match(result.message, /状态查询确认成功/u);
  assert.equal(postCalls, 1);
});

test("POST 结果不明且两次未确认时最多补发一次", async () => {
  const site = {
    ...makeSite("alpha", "alpha.example"),
    accessToken: "valid-access-token",
  };
  const events: RetryEvent[] = [];
  let postCalls = 0;
  const requestContext = {
    get: async (url: string) => {
      if (url.endsWith("/api/user/self")) {
        return apiResponse({ success: true, data: { id: 1 } });
      }
      if (url.endsWith("/api/status")) {
        return apiResponse({
          success: true,
          data: {
            checkin_enabled: true,
            turnstile_check: false,
            quota_per_unit: 500_000,
          },
        });
      }
      return apiResponse({
        success: true,
        data: { stats: { checked_in_today: false, total_checkins: 10 } },
      });
    },
    post: async () => {
      postCalls += 1;
      if (postCalls === 1) {
        throw new Error("apiRequestContext.post: ECONNRESET");
      }
      return apiResponse({
        success: true,
        data: { quota_awarded: 1_000_000, checkin_date: "2026-07-01" },
      });
    },
  } as unknown as APIRequestContext;

  assert.ok(newApiAdapter.checkInWithAccessToken);
  const result = await newApiAdapter.checkInWithAccessToken(
    requestContext,
    makeRuntime({ headless: true, keepBrowserOpen: false }),
    site,
    makeRetry(events),
  );

  assert.equal(result.status, "checked-in");
  assert.equal(result.rewardUsd, 2);
  assert.equal(postCalls, 2);
  assert.ok(
    events.some(
      (event) =>
        event.type === "retry-scheduled" &&
        event.operation.includes("签到提交") &&
        event.nextAttempt === 2,
    ),
  );
});

test("第二次 POST 结果仍不明确时只确认状态且绝不第三次提交", async () => {
  const site = {
    ...makeSite("alpha", "alpha.example"),
    accessToken: "valid-access-token",
  };
  let checkInStatusCalls = 0;
  let postCalls = 0;
  const requestContext = {
    get: async (url: string) => {
      if (url.endsWith("/api/user/self")) {
        return apiResponse({ success: true, data: { id: 1 } });
      }
      if (url.endsWith("/api/status")) {
        return apiResponse({
          success: true,
          data: {
            checkin_enabled: true,
            turnstile_check: false,
            quota_per_unit: 500_000,
          },
        });
      }
      checkInStatusCalls += 1;
      return apiResponse({
        success: true,
        data: {
          stats: {
            checked_in_today: checkInStatusCalls >= 4,
            total_checkins: 10,
          },
        },
      });
    },
    post: async () => {
      postCalls += 1;
      throw new Error("apiRequestContext.post: ECONNRESET");
    },
  } as unknown as APIRequestContext;

  assert.ok(newApiAdapter.checkInWithAccessToken);
  const result = await newApiAdapter.checkInWithAccessToken(
    requestContext,
    makeRuntime({ headless: true, keepBrowserOpen: false }),
    site,
    makeRetry(),
  );

  assert.equal(result.status, "checked-in");
  assert.equal(postCalls, 2);
  assert.equal(checkInStatusCalls, 4);
});

test("NewAPI 适配器与签到决策可由所有实例复用", () => {
  assert.equal(resolveSiteAdapter(makeSite("alpha", "alpha.example")), newApiAdapter);
  assert.equal(decideCheckInAction(true, true), "already-checked-in");
  assert.equal(decideCheckInAction(false, true), "captcha-required");
  assert.equal(decideCheckInAction(false, false), "check-in");
});

test("原始额度按各站点 quota_per_unit 换算为美元", () => {
  assert.equal(formatQuotaUsd(698_765, 500_000), "$1.40");
  assert.equal(formatQuotaUsd(905_558, 500_000), "$1.81");
  assert.equal(formatQuotaUsd(2_406_325, 500_000, 6), "$4.812650");
  assert.equal(formatQuotaUsd(100, 100), "$1.00");
  assert.throws(() => formatQuotaUsd(100, 0), /quota_per_unit/u);
});

test("额度日志展示签到前后快照、变化值和当前额度", () => {
  assert.equal(
    describeQuotaChange({
      status: "checked-in",
      message: "签到成功。",
      quotaBeforeUsd: 10.2,
      quotaAfterUsd: 11.6,
    }),
    "签到前额度=$10.20；签到后额度=$11.60；额度变化=+$1.40",
  );
  assert.equal(
    describeQuotaChange({
      status: "checked-in",
      message: "签到成功。",
      quotaBeforeUsd: 10.2,
    }),
    "签到前额度=$10.20；签到后额度=无法获取；额度变化=无法计算",
  );
  assert.equal(
    describeCurrentQuota({
      status: "already-checked-in",
      message: "今日已签到。",
      quotaBeforeUsd: 8.2,
    }),
    "当前额度=$8.20",
  );
});

test("日志文件名和时间戳固定使用北京时间", () => {
  const instant = new Date("2026-06-27T16:30:45.123Z");
  assert.equal(formatLogDate(instant), "20260628");
  assert.equal(formatLogTimestamp(instant), "2026-06-28 00:30:45.123");
});

test("日志支持同日追加、结果汇总、错误堆栈和本机路径脱敏", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "newapi-logs-"));
  const instant = new Date("2026-06-27T16:30:45.123Z");
  const privateProjectPath = path.join(
    directory,
    "Users",
    "private-user",
    "private-project",
  );
  const summary = {
    totalSites: 2,
    checkedIn: 1,
    alreadyCheckedIn: 0,
    captchaRequired: 0,
    failed: 1,
    totalRewardUsd: 1.4,
  };

  try {
    const first = await RunLogger.create({
      logsDir: directory,
      now: () => instant,
      runId: "run-one",
      echo: false,
      pathRedactions: [
        { path: privateProjectPath, replacement: "[项目目录]" },
      ],
    });
    first.addSecretRedaction("secret-access-token");
    first.info(
      "alpha",
      `签到结果：成功；奖励=$1.40；源码=${path.join(privateProjectPath, "src", "index.ts")}`,
    );
    first.warn("alpha", "AT 预检失败，切换 Cookie 兜底");
    const testError = new Error(
      "测试错误：Authorization: Bearer secret-access-token",
    );
    testError.stack = `Error: 测试错误：Authorization: Bearer secret-access-token\n    at ${path.join(privateProjectPath, "src", "index.ts")}:1:1`;
    first.error("beta", "签到结果：失败", testError);
    first.summary(summary);
    await first.finish("failed");

    const second = await RunLogger.create({
      logsDir: directory,
      now: () => instant,
      runId: "run-two",
      echo: false,
    });
    second.info("alpha", "今日已签到");
    await second.finish("success");

    assert.deepEqual(await readdir(directory), ["20260628.log"]);
    const content = await readFile(path.join(directory, "20260628.log"), "utf8");
    assert.match(content, /运行 ID=run-one/u);
    assert.match(content, /运行 ID=run-two/u);
    assert.match(content, /奖励=\$1\.40/u);
    assert.match(content, /堆栈：Error: 测试错误/u);
    assert.match(content, /WARN \[alpha\] AT 预检失败/u);
    assert.ok(content.includes("[项目目录]"));
    assert.ok(!content.includes(privateProjectPath));
    assert.ok(content.includes("Bearer [Access Token]"));
    assert.ok(!content.includes("secret-access-token"));
    assert.ok(content.includes(formatRunSummary(summary)));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "真实 Chromium 的同一 user-data 可同时保存两个域名的同名 Cookie",
  { timeout: 30_000 },
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "newapi-shared-profile-"));
    const userDataDir = path.join(directory, "user-data");
    try {
      const firstContext = await chromium.launchPersistentContext(userDataDir, {
        headless: true,
      });
      await firstContext.addCookies([
        {
          name: "session",
          value: "alpha",
          domain: "alpha.example",
          path: "/",
          expires: 2_147_483_647,
        },
        {
          name: "session",
          value: "beta",
          domain: "beta.example",
          path: "/",
          expires: 2_147_483_647,
        },
      ]);
      await firstContext.close();

      const secondContext = await chromium.launchPersistentContext(userDataDir, {
        headless: true,
      });
      try {
        const cookies = await secondContext.cookies();
        assert.equal(
          cookies.find((cookie) => cookie.domain === "alpha.example")?.value,
          "alpha",
        );
        assert.equal(
          cookies.find((cookie) => cookie.domain === "beta.example")?.value,
          "beta",
        );
      } finally {
        await secondContext.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
