import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { buildLaunchOptions } from "../src/browser.js";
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
  decideCheckInAction,
  formatQuotaUsd,
  newApiAdapter,
} from "../src/sites/newapi.js";
import { resolveSiteAdapter } from "../src/sites/index.js";

function makeSite(id: string, hostname: string): SiteConfig {
  return {
    id,
    name: id,
    adapter: "newapi",
    baseUrl: new URL(`https://${hostname}/console/personal`),
    userId: 1,
    enabled: true,
  };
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

test("浏览器启动参数固定包含本地代理", () => {
  const runtime: RuntimeConfig = {
    proxyServer: "http://127.0.0.1:7890",
    userDataDir: "user-data",
    cookiesFile: "cookies.txt",
    cookieStateFile: "user-data/.cookie-state.json",
    headless: false,
    keepBrowserOpen: true,
    navigationTimeoutMs: 30_000,
  };
  assert.deepEqual(buildLaunchOptions(runtime).proxy, {
    server: "http://127.0.0.1:7890",
  });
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
  const runtime: RuntimeConfig = {
    proxyServer: "http://127.0.0.1:7890",
    userDataDir: "user-data",
    cookiesFile: "cookies.txt",
    cookieStateFile: "user-data/.cookie-state.json",
    headless: false,
    keepBrowserOpen: true,
    navigationTimeoutMs: 30_000,
  };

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
    first.info(
      "alpha",
      `签到结果：成功；奖励=$1.40；源码=${path.join(privateProjectPath, "src", "index.ts")}`,
    );
    const testError = new Error("测试错误");
    testError.stack = `Error: 测试错误\n    at ${path.join(privateProjectPath, "src", "index.ts")}:1:1`;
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
    assert.ok(content.includes("[项目目录]"));
    assert.ok(!content.includes(privateProjectPath));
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
