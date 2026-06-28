# NewAPI 多站点签到项目

这是一个基于 Playwright、TypeScript 和 pnpm 的 NewAPI 多站点签到工具。

项目的目标不是为每个网站复制一套脚本，而是把 NewAPI 的通用行为实现为一个适配器；不同网站只保存实例配置和各自的登录状态。只要网站仍遵循标准 NewAPI 接口，新增网站通常不需要修改源码。

## 先理解三个核心结论

1. **首次接入不只有地址和用户 ID，还需要一份有效的 `session` Cookie。** Cookie 导入后会保存在共享 `user-data/`，日常运行才不需要重复提供。
2. **所有不同域名的网站共用一份 `user-data/`。** Cookie 和 LocalStorage 会由 Chromium 按域名或 origin 隔离。
3. **标准 NewAPI 网站只改 `sites.json`。** 只有网站改变了接口、认证、验证码或签到协议时，才需要修改或新增适配器源码。

## 为什么地址、用户 ID 和 Cookie 就足够

标准 NewAPI 实例使用相同的前后端协议，变化的主要是域名和账号。

| 信息 | 作用 | 是否属于登录凭据 |
| --- | --- | --- |
| `baseUrl` | 决定访问哪个服务器，并作为所有 API 路径的基础地址 | 否 |
| `userId` | 生成 `New-Api-User: <ID>` 请求头 | 不是秘密，但属于账号信息 |
| `session` Cookie | 向服务端证明浏览器已经登录 | 是 |

服务端通常会同时检查 Cookie 和 `New-Api-User`：

```text
baseUrl ────────────────→ 确定目标 NewAPI 实例
session Cookie ─────────→ 证明当前登录会话
userId ─────────────────→ 生成 New-Api-User 请求头
                            │
                            ▼
                   GET /api/user/self
                            │
               Cookie 与 userId 必须属于同一账号
                            │
                            ▼
              GET /api/user/checkin?month=YYYY-MM
                            │
                   今日未签到且无需验证码
                            │
                            ▼
                   POST /api/user/checkin
```

程序通过 `/api/user/self` 获取完整用户对象，并只在该网站自己的 origin 下写入 `localStorage.user`。NewAPI 前端随后可以像正常登录一样生成 `New-Api-User` 请求头。

## 目录和职责

```text
.
├─ src/
│  ├─ browser.ts             共享 Chromium 生命周期和代理
│  ├─ config.ts              .env、sites.json 和命令行参数校验
│  ├─ cookie-loader.ts       Cookie 自动识别、定向替换和导入记录
│  ├─ netscape-cookies.ts    Netscape Cookie 解析
│  ├─ index.ts               多站点顺序执行与错误隔离
│  └─ sites/
│     ├─ newapi.ts           标准 NewAPI 通用适配器
│     ├─ index.ts            适配器注册表
│     └─ types.ts            适配器接口
├─ user-data/                所有网站共用的 Chromium 用户目录
├─ cookies.txt               唯一的 Cookie 更新入口
├─ sites.json                本机真实站点和账号配置
├─ sites.example.json        可提交的配置示例
├─ .env                      本机运行配置
└─ .env.example              可提交的运行配置示例
```

以下内容包含账号信息或本机状态，已经加入 `.gitignore`：

- `.env`
- `sites.json`
- `cookies.txt`
- `user-data/`
- `node_modules/`
- `dist/`

因此，新增标准网站只修改本机 `sites.json` 时，`git status` 没有变化是正常现象。如果团队需要共享站点模板，应更新 `sites.example.json`，使用占位用户 ID，并避免提交真实 Cookie。

## 首次初始化

环境要求：Node.js 22 或更高版本、pnpm，以及本机 `127.0.0.1:7890` 代理。

```powershell
pnpm install
pnpm run browser:install
Copy-Item .env.example .env
Copy-Item sites.example.json sites.json
```

编辑 `sites.json`，再把浏览器扩展导出的 Netscape Cookie 文件放到项目根目录并命名为 `cookies.txt`。

首次验证建议执行：

```powershell
pnpm sites
pnpm start -- --site example
```

## 运行配置 `.env`

```dotenv
USER_DATA_DIR=./user-data
COOKIES_FILE=./cookies.txt
SITES_FILE=./sites.json
PROXY_SERVER=http://127.0.0.1:7890
HEADLESS=false
KEEP_BROWSER_OPEN=true
NAVIGATION_TIMEOUT_MS=30000
```

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `USER_DATA_DIR` | `./user-data` | 所有站点共用的持久化 Chromium profile |
| `COOKIES_FILE` | `./cookies.txt` | 唯一 Cookie 更新入口 |
| `SITES_FILE` | `./sites.json` | 本机站点注册表 |
| `PROXY_SERVER` | `http://127.0.0.1:7890` | 浏览器和 API 请求使用的代理 |
| `HEADLESS` | `false` | `false` 时显示浏览器窗口 |
| `KEEP_BROWSER_OPEN` | 非无头模式默认 `true` | 运行结束后是否保留成功站点页面 |
| `NAVIGATION_TIMEOUT_MS` | `30000` | 页面导航超时，单位为毫秒 |

## 添加一个标准 NewAPI 网站

先在个人设置页确认以下信息：

- 地址通常是 `https://域名/console/personal`；
- 用户卡片上显示的数字 ID；
- 当前域名导出的 Netscape Cookie。

然后在 `sites.json` 的 `sites` 数组中添加：

```json
{
  "id": "example",
  "name": "示例站点",
  "adapter": "newapi",
  "baseUrl": "https://newapi.example.com/console/personal",
  "userId": 1234,
  "enabled": true
}
```

字段说明：

| 字段 | 说明 |
| --- | --- |
| `id` | 本机唯一的短别名，只允许小写字母、数字、短横线和下划线 |
| `name` | 日志中显示的名称 |
| `adapter` | 标准 NewAPI 使用 `newapi` |
| `baseUrl` | 个人设置页完整地址，只支持 HTTP/HTTPS |
| `userId` | 页面显示的正整数用户 ID |
| `enabled` | `pnpm start` 是否默认运行该站点 |

注意：同一份 `user-data` 不支持同一 origin 下的两个不同账号。配置中出现重复 origin 时，程序会直接拒绝启动。不同域名的多个账号不受影响。

## Cookie 自动识别与更新

### 为什么同名 `session` 不会冲突

浏览器识别 Cookie 的关键不是文件名，也不只是 Cookie 名称，而是类似下面的组合：

```text
name + domain + path
```

因此以下 Cookie 可以同时存在于同一份 `user-data`：

```text
session @ site-a.example /
session @ site-b.example /
session @ site-c.example /
```

LocalStorage 则按 origin 隔离，例如 `https://site-a.example` 与 `https://site-b.example` 的 `localStorage.user` 互不影响。

### 更新某个站点的 Cookie

无论更新哪个站点，始终覆盖根目录同一个 `cookies.txt`：

1. 在需要更新的网站中导出 Netscape Cookie；
2. 将文件命名为 `cookies.txt` 并覆盖项目根目录旧文件；
3. 运行该站点或全部站点。

```powershell
pnpm start -- --site example
```

启动时程序会：

1. 解析 Netscape 文件中的 domain；
2. 在 `sites.json` 中自动寻找唯一匹配的网站；
3. 过滤已过期 Cookie；
4. 只清除目标站点中与新文件同名的旧 Cookie；
5. 写入新 Cookie；
6. 保留其他站点 Cookie、目标站点其他不同名 Cookie 和所有 LocalStorage；
7. 通过 `/api/user/self` 验证登录状态。

如果根目录没有 `cookies.txt`，程序会直接复用 `user-data`。如果文件内容和 profile 中的 Cookie 已一致，则跳过重复导入。

导入记录位于：

```text
user-data/.newapi-cookie-imports.json
```

该文件只保存站点 ID、SHA-256 和导入时间，不保存 Cookie 值。

### 自动识别的安全边界

- Cookie domain 没有匹配任何站点：拒绝导入；
- 一份文件同时匹配多个已配置站点：拒绝导入；
- 父域 Cookie（例如 `.example.com`）同时覆盖多个子域站点：拒绝替换；
- 文件中所有 Cookie 都已过期：拒绝导入；
- Cookie 与 profile 完全一致：记录状态但不重复写入。

这些拒绝策略的原则是：宁可要求维护者确认，也不误删另一个网站的登录状态。

## 运行方式

```powershell
# 列出全部站点及启用状态
pnpm sites

# 运行 sites.json 中所有 enabled=true 的站点
pnpm start

# 显式运行全部启用站点
pnpm start -- --all

# 只运行一个站点；显式选择时即使 enabled=false 也可运行
pnpm start -- --site example

# 一次选择多个站点
pnpm start -- --site site-a --site site-b

# 构建后运行
pnpm run build
pnpm run start:prod -- --site example
```

程序会兼容 pnpm 传入的独立 `--`。也可以使用不带分隔符的简写，例如 `pnpm start --site example`。

所有站点在同一个持久化 Chromium 上下文中顺序执行，避免多个浏览器进程争用同一个 profile。某个站点失败后，程序会记录错误并继续处理其他站点；只要存在失败，进程最终退出码为 `1`。

## 标准签到流程

通用适配器执行以下步骤：

1. 使用 Cookie 与 `New-Api-User` 请求 `GET /api/user/self`；
2. 将返回的用户对象写入该 origin 的 `localStorage.user`；
3. 打开 `baseUrl`；
4. 请求 `GET /api/status`，读取签到开关、Turnstile 和额度单位；
5. 请求 `GET /api/user/checkin?month=YYYY-MM`；
6. 如果 `checked_in_today=true`，直接结束，不发送 POST；
7. 如果启用 Turnstile，停止自动提交；
8. 否则请求 `POST /api/user/checkin`；
9. 将 `quota_awarded / quota_per_unit` 转换为美元并默认显示两位小数。

例如：

```text
quota_awarded = 698765
quota_per_unit = 500000
显示金额 = $1.40
```

如果并发情况下服务端返回“今日已签到”，程序会将其视为幂等成功，而不是签到失败。

## 常见情况与处理方法

| 现象或错误 | 原因 | 处理方式 |
| --- | --- | --- |
| `找不到站点配置文件` | 尚未创建 `sites.json`，或 `SITES_FILE` 路径错误 | 从 `sites.example.json` 复制并检查 `.env` |
| `sites.json 至少需要配置一个站点` | `sites` 数组为空 | 添加至少一个站点 |
| `重复站点 id` | 两个实例使用了同一个别名 | 修改其中一个 `id` |
| `同一份 user-data 不支持同域名多账号` | 配置了相同 origin 的多个账号 | 使用不同 Chromium profile，或只保留一个账号 |
| `未知适配器` | `adapter` 字段拼写错误或适配器未注册 | 标准站点使用 `newapi`；非标准站点需要开发新适配器 |
| `cookies.txt 的域名未匹配任何已配置站点` | Cookie 对应网站尚未加入 `sites.json`，或导错网站 | 检查 Cookie 第一列 domain 和 `baseUrl` hostname |
| `cookies.txt 同时匹配多个站点` | 文件包含多个站点 Cookie，或父域覆盖多个子域 | 每次只导出一个网站；避免使用有歧义的父域 Cookie |
| `没有尚未过期的有效 Cookie` | 导出的 Cookie 已过期 | 重新登录网站并导出新 Cookie |
| `登录状态校验失败`、`Unauthorized` | Cookie 失效、`userId` 错误，或二者属于不同账号 | 核对个人设置页 ID，覆盖根目录 `cookies.txt` 后重跑 |
| 页面跳转到 `/login` | 浏览器会话无效，或前端没有恢复登录信息 | 优先检查 Cookie 与 `userId`；确认 `/api/user/self` 可用 |
| 某站失败但其他站继续运行 | 设计行为：单站错误隔离 | 查看对应 `[site-id] 失败` 日志，单独运行该站排查 |
| `当前未启用签到功能` | 网站管理员关闭了签到 | 无法由客户端解决，等待站点重新开启 |
| 提示 Turnstile | 网站启用了人机验证 | 程序不会绕过验证码；需要人工完成或单独设计合规交互流程 |
| `签到状态响应中缺少 stats` | 网站版本与标准 NewAPI 不兼容 | 检查实际响应，并为该网站增加专用适配器 |
| 签到成功但无法换算美元 | `/api/status` 缺少或返回了无效 `quota_per_unit` | 检查站点状态接口；签到本身可能已成功，不要盲目重试 |
| 显示金额和网页不一致 | 网站改变了货币显示规则或兑换率 | 检查 `quota_display_type`、`quota_per_unit`，必要时扩展格式化逻辑 |
| `ERR_PROXY_CONNECTION_FAILED` 或导航超时 | 7890 代理未启动或无法访问目标站 | 启动代理并执行 `Test-NetConnection 127.0.0.1 -Port 7890` |
| Chromium 提示 profile 正在使用 | 另一进程正在打开同一 `user-data` | 关闭旧浏览器/脚本进程；不要并行运行两个项目实例 |
| `pnpm start` 一直不退出 | `KEEP_BROWSER_OPEN=true` 且浏览器窗口仍打开 | 关闭浏览器或按 `Ctrl+C`；自动任务建议使用无头模式并设为 `false` |
| 新增网站后 Git 没有差异 | 只修改了被忽略的 `sites.json` 和 `user-data` | 这是预期安全行为；需要共享时更新脱敏后的 `sites.example.json` |

## 什么情况下必须修改源码

以下情况不应强行套用 `newapi` 适配器：

- `/api/user/self`、`/api/status` 或 `/api/user/checkin` 路径被修改；
- 不再使用 `session` Cookie；
- 不再要求或改变了 `New-Api-User` 请求头；
- 签到改成其他方法、请求体或多步骤流程；
- 使用了 Turnstile 以外的验证方式；
- 签到状态字段不再是 `checked_in_today`；
- 奖励单位或货币转换规则被定制；
- 页面需要额外的 LocalStorage、IndexedDB 或设备绑定信息。

推荐做法：

1. 在 `src/sites/` 新增独立适配器；
2. 实现 `prepareContext` 与 `checkIn`；
3. 在 `src/sites/index.ts` 注册新适配器；
4. 在站点配置中使用新的 `adapter` 名称；
5. 添加覆盖登录失效、已签到、成功签到和验证码分支的测试。

不要为了适配一个特殊网站而破坏标准 `newapi` 适配器，除非该变化是所有 NewAPI 实例共有的上游协议更新。

## 安全与维护原则

- 不在日志中输出 Cookie 值；
- 不提交 `.env`、`sites.json`、`cookies.txt` 或 `user-data`；
- 分享问题日志前检查是否包含账号、域名或响应正文；
- Cookie 是登录凭据，泄露后应立即退出会话或重新登录使其失效；
- 修改 Cookie 导入逻辑时，必须测试“更新 A 站不会影响 B 站”；
- 修改多站点运行逻辑时，不要为每个站点并行启动同一 profile；
- 升级 Playwright 后重新执行浏览器安装和完整测试。

## 开发检查

```powershell
pnpm run check
pnpm test
pnpm run build
```

当前测试重点覆盖：

- Netscape Cookie 与 `#HttpOnly_` 解析；
- 主机 Cookie 与父域 Cookie 匹配；
- 自动识别唯一站点；
- 未知域名和歧义域名拒绝；
- 只替换目标站点同名 Cookie；
- 重复导入跳过；
- 多站点选择；
- NewAPI 签到决策；
- 按 `quota_per_unit` 换算美元；
- 真实 Chromium 共用 profile 时，不同域名同名 `session` 可以共存。
