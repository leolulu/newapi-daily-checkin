# NewAPI 多站点签到项目

这是一个基于 Playwright、TypeScript 和 pnpm 的 NewAPI 多站点签到工具。

项目的目标不是为每个网站复制一套脚本，而是把 NewAPI 的通用行为实现为一个适配器；不同网站只保存实例配置和各自的认证信息。程序优先使用每站点的系统 Access Token（简称 AT）签到，AT 不可用时再回退到共享浏览器中的 Cookie 登录状态。只要网站仍遵循标准 NewAPI 接口，新增网站通常不需要修改源码。

## Quick Start

开始前请准备 Node.js 22 或更高版本、pnpm。只要存在 `useProxy: true` 的站点，还需确保本机代理正在监听 `127.0.0.1:7890`。

### 1. 安装依赖并生成本机配置

在项目根目录执行：

```powershell
node --version
pnpm --version
pnpm install
pnpm run browser:install
Copy-Item .env.example .env
Copy-Item sites.example.json sites.json
```

`node --version` 必须为 `v22` 或更高版本；两个版本命令都应能正常输出后再继续。

### 2. 配置第一个网站

打开 `sites.json`，填写网站个人设置页地址和页面上显示的用户 ID：

```json
{
  "sites": [
    {
      "id": "example",
      "name": "示例站点",
      "adapter": "newapi",
      "baseUrl": "https://newapi.example.com/console/personal",
      "userId": 1234,
      "accessToken": "",
      "useProxy": true,
      "enabled": true
    }
  ]
}
```

`id` 是运行时使用的站点简称；`baseUrl` 通常是浏览器地址栏中的 `/console/personal` 页面地址。`useProxy` 默认为 `true`；只有确认该站必须直连时才改为 `false`。

### 3. 配置 AT，并准备 Cookie 兜底

在站点的“个人设置 → 安全设置”中生成系统 Access Token，把原始值填入该站点的 `accessToken`：

```json
"accessToken": "站点生成的系统-Access-Token"
```

这里需要的是用于用户认证的系统 Access Token，不是令牌管理页面创建的 `sk-...` 模型调用令牌；也不要手动添加 `Bearer ` 前缀。暂时没有 AT 时可保留空字符串，程序会直接使用 Cookie。

在浏览器中登录该网站，用 Cookie-Editor 等工具导出 Netscape 格式 Cookie，保存到项目根目录并命名为：

```text
cookies.txt
```

可以参考仓库中的 `cookies.example.txt` 了解文件格式，但其中只有占位值，不能直接登录。

一次只放一个网站的 Cookie。程序会根据 Cookie domain 自动识别对应站点，并把登录状态保存到共享的 `user-data/`；Cookie 导入成功后，日常运行不需要重复导出。已配置且有效的 AT 不依赖这份 Cookie，但保留浏览器登录状态便于失效回退和人工处理。

### 4. 首次运行

先确认站点配置已被识别：

```powershell
pnpm sites
```

然后选择运行模式：

```powershell
# 手动模式：显示浏览器，适合首次观察和排查
pnpm run start:manual -- --site example

# 自动模式：无头运行并自动退出，适合计划任务
pnpm run start:auto -- --site example
```

如果要为多个网站初始化 Cookie 兜底，可以依次替换根目录的 `cookies.txt`，并用对应 `--site <id>` 各运行一次。所有网站仍共用同一个 `user-data/`，不同域名的 Cookie 不会互相覆盖。

### 5. 查看结果

终端会显示每个站点的签到状态和美元奖励，完整记录保存在按北京时间命名的日志中：

```text
logs/20260628.log
```

后续无人值守运行全部启用站点，只需执行：

```powershell
pnpm run start:auto
```

遇到 AT 失效时，程序会在终端和日志中明确记录 AT 预检失败及 Cookie 回退。可以更新 `sites.json` 中该站点的 `accessToken`；如果暂时无法取得新 AT，也可以重新导出该网站的 Netscape Cookie，覆盖根目录的 `cookies.txt` 后再次运行。程序只会替换自动识别出的那个站点的 Cookie。

## 先理解四个核心结论

1. **标准接入需要地址和用户 ID，认证优先使用可选 AT，Cookie 作为兜底。** 未配置 AT 时会直接走 Cookie；AT 预检失败时才会自动回退 Cookie。
2. **所有不同域名的网站共用一份 `user-data/`。** Cookie 和 LocalStorage 会由 Chromium 按域名或 origin 隔离。
3. **代理地址全局只配置一次，是否使用代理由各站点决定。** `useProxy` 省略时为 `true`，设为 `false` 时该站直连。
4. **标准 NewAPI 网站只改 `sites.json`。** 只有网站改变了接口、认证、验证码或签到协议时，才需要修改或新增适配器源码。

## 为什么地址、用户 ID、AT 和 Cookie 就足够

标准 NewAPI 实例使用相同的前后端协议，变化的主要是域名和账号。

| 信息 | 作用 | 是否属于登录凭据 |
| --- | --- | --- |
| `baseUrl` | 决定访问哪个服务器，并作为所有 API 路径的基础地址 | 否 |
| `userId` | 生成 `New-Api-User: <ID>` 请求头 | 不是秘密，但属于账号信息 |
| `accessToken` | 优先通过 `Authorization: Bearer <AT>` 证明用户身份 | 是；可选 |
| `session` Cookie | 向服务端证明浏览器已经登录 | 是 |

AT 与 Cookie 是两条认证通道，都会携带 `New-Api-User`：

```text
baseUrl ────────────────→ 确定目标 NewAPI 实例
userId ─────────────────→ 生成 New-Api-User 请求头
                            │
               ┌────────────┴────────────┐
               │                         │
        系统 Access Token           session Cookie
        独立无 Cookie 请求          共享 user-data 浏览器
               │                         │
               └────────────┬────────────┘
                            ▼
                   GET /api/user/self
                            │
                  认证账号必须匹配 userId
                            │
                            ▼
              GET /api/user/checkin?month=YYYY-MM
                            │
                   今日未签到且无需验证码
                            │
                            ▼
                   POST /api/user/checkin
```

程序先在完全不携带浏览器 Cookie 的独立请求上下文中验证 AT，避免服务端误用现有 Session，让坏 AT 看起来仍然有效。只有 AT 的 `/api/user/self` 预检失败时，才切换到 Cookie/browser 通道。Cookie 通道会获取完整用户对象，并只在该网站自己的 origin 下写入 `localStorage.user`，让 NewAPI 前端恢复正常登录状态。

## 目录和职责

```text
.
├─ src/
│  ├─ browser.ts             共享 Chromium、隔离 AT 请求上下文和代理
│  ├─ config.ts              .env、sites.json 和命令行参数校验
│  ├─ cookie-loader.ts       Cookie 自动识别、定向替换和导入记录
│  ├─ logger.ts              每日运行日志、错误堆栈和汇总
│  ├─ netscape-cookies.ts    Netscape Cookie 解析
│  ├─ retry.ts               重试次数、退避、单站预算和事件
│  ├─ index.ts               多站点顺序执行与错误隔离
│  └─ sites/
│     ├─ newapi.ts           标准 NewAPI 通用适配器
│     ├─ index.ts            适配器注册表
│     └─ types.ts            适配器接口
├─ user-data/                所有网站共用的 Chromium 用户目录
├─ logs/                     按北京时间生成的每日运行日志
├─ cookies.txt               唯一的 Cookie 更新入口
├─ cookies.example.txt       Netscape Cookie 格式示例，不含真实凭据
├─ sites.json                本机真实站点、用户 ID 和 AT 配置
├─ sites.example.json        可提交的配置示例
├─ .env                      本机运行配置
└─ .env.example              可提交的运行配置示例
```

以下内容包含账号信息或本机状态，已经加入 `.gitignore`：

- `.env`
- `sites.json`
- `cookies.txt`
- `user-data/`
- `logs/`
- `node_modules/`
- `dist/`

因此，新增标准网站只修改本机 `sites.json` 时，`git status` 没有变化是正常现象。如果团队需要共享站点模板，应更新 `sites.example.json`，使用占位用户 ID、空 `accessToken`，并避免提交真实凭据。

## 首次初始化

环境要求：Node.js 22 或更高版本、pnpm；存在需要代理的站点时，还需要本机 `127.0.0.1:7890` 代理。

```powershell
pnpm install
pnpm run browser:install
Copy-Item .env.example .env
Copy-Item sites.example.json sites.json
```

编辑 `sites.json`。建议填入系统 Access Token；需要初始化或更新 Cookie 兜底时，再把浏览器扩展导出的 Netscape Cookie 文件放到项目根目录并命名为 `cookies.txt`。

首次验证建议执行：

```powershell
pnpm sites
pnpm run start:manual -- --site example
```

## 运行配置 `.env`

```dotenv
USER_DATA_DIR=./user-data
COOKIES_FILE=./cookies.txt
SITES_FILE=./sites.json
PROXY_SERVER=http://127.0.0.1:7890
NAVIGATION_TIMEOUT_MS=30000
RETRY_MAX_ATTEMPTS=3
RETRY_BASE_DELAY_MS=2000
RETRY_SITE_BUDGET_MS=120000
```

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `USER_DATA_DIR` | `./user-data` | 所有站点共用的持久化 Chromium profile |
| `COOKIES_FILE` | `./cookies.txt` | 唯一 Cookie 更新入口 |
| `SITES_FILE` | `./sites.json` | 本机站点注册表 |
| `PROXY_SERVER` | `http://127.0.0.1:7890` | 所有 `useProxy: true` 站点共用的统一代理 |
| `NAVIGATION_TIMEOUT_MS` | `30000` | 页面导航超时，单位为毫秒 |
| `RETRY_MAX_ATTEMPTS` | `3` | 单个可重试操作的总尝试次数，包含首次请求；设为 `1` 等于关闭重试 |
| `RETRY_BASE_DELAY_MS` | `2000` | 第一次重试前等待时间；后续按约 2 倍退避并加入少量随机抖动 |
| `RETRY_SITE_BUDGET_MS` | `120000` | 单个站点从认证到签到完成可使用的总时间预算，单位为毫秒 |

`.env` 可省略；缺少时全部使用表中的默认值。相对路径统一基于项目根目录解析，不取决于启动命令的当前目录。`.env` 只保存相对稳定的路径、代理、超时和重试配置。手动/自动运行模式不再通过 `.env` 控制，而是在每次启动时使用 `--mode` 明确指定。旧版本的 `HEADLESS` 和 `KEEP_BROWSER_OPEN` 已停用，即使旧 `.env` 中仍有这两行也不会生效，可以直接删除。

## 添加一个标准 NewAPI 网站

先在个人设置页确认以下信息：

- 地址通常是 `https://域名/console/personal`；
- 用户卡片上显示的数字 ID；
- “个人设置 → 安全设置”生成的系统 Access Token（推荐）；
- 当前域名导出的 Netscape Cookie（登录状态与兜底，可选更新）。

然后在 `sites.json` 的 `sites` 数组中添加：

```json
{
  "id": "example",
  "name": "示例站点",
  "adapter": "newapi",
  "baseUrl": "https://newapi.example.com/console/personal",
  "userId": 1234,
  "accessToken": "",
  "useProxy": true,
  "enabled": true
}
```

字段说明：

| 字段 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `id` | 是 | 无 | 本机唯一的短别名，只允许小写字母、数字、短横线和下划线 |
| `name` | 否 | 与 `id` 相同 | 日志中显示的名称；空字符串也会回退为 `id` |
| `adapter` | 否 | `newapi` | 标准 NewAPI 使用 `newapi` |
| `baseUrl` | 是 | 无 | 个人设置页完整地址，只支持 HTTP/HTTPS |
| `userId` | 是 | 无 | 页面显示的正整数用户 ID |
| `accessToken` | 否 | 空字符串 | 系统 Access Token 原始值，不要加 `Bearer `；为空时直接使用 Cookie |
| `useProxy` | 否 | `true` | 是否使用 `.env` 中的统一代理；设为 `false` 时该站直连 |
| `enabled` | 否 | `true` | 运行全部站点时是否包含该站点；使用 `--site` 显式选择时仍可运行停用站点 |

注意：同一份 `user-data` 不支持同一 origin 下的两个不同账号。配置中出现重复 origin 时，程序会直接拒绝启动。不同域名的多个账号不受影响。

`sites.json` 是标准 JSON，不支持注释、尾随逗号或单引号。修改后先执行 `pnpm sites`；只有配置能被完整解析并列出站点，才继续签到。

## 站点级代理开关

代理服务器仍然只在 `.env` 的 `PROXY_SERVER` 中配置一次，不为每个网站重复保存地址、端口或认证信息。每个站点只决定是否使用它：

```json
{
  "id": "normal-site",
  "useProxy": true
}
```

```json
{
  "id": "direct-only-site",
  "useProxy": false
}
```

具体行为：

- `useProxy` 省略或设为 `true`：页面、Cookie 兜底和 AT 请求都使用统一代理；
- `useProxy: false`：该站配置的 hostname 加入共享 Chromium 的代理绕过列表，AT 则使用完全未配置代理的独立请求上下文；
- 代理站点和直连站点仍共用同一份 `user-data`，不需要拆分浏览器目录；
- 一轮同时运行两类站点时，会分别建立“通用代理”和“直连”两个无 Cookie AT 上下文，互不混用；
- `pnpm sites` 会在每个站点旁显示“通用代理”或“直连”，运行日志也会记录本轮实际网络方式。

这个开关只决定网络路径，不改变 AT 优先、Cookie 兜底、Cookie 域名隔离或 Turnstile 处理规则。

## AT 优先与 Cookie 回退

每个站点独立配置自己的 `accessToken`，但仍共用一份 `user-data`。运行时认证决策如下：

1. `accessToken` 为空：直接使用 Cookie/user-data；
2. 已配置 AT：创建与浏览器完全隔离、初始 Cookie 为空的 API 请求上下文；
3. 使用 AT 和 `New-Api-User` 请求 `GET /api/user/self`；
4. AT 无效、用户不匹配、预检网络失败或独立上下文无法创建：记录具体原因，回退 Cookie/user-data；
5. AT 预检成功：本轮固定使用 AT 完成状态查询和签到，不再混入 Cookie；
6. AT 预检成功后的业务错误、Turnstile 要求或 POST 结果不确定：不回退 Cookie，避免重复签到或把验证码误判为认证失败。

终端和日志会记录“尝试使用 Access Token”“AT 预检成功”“AT 预检失败，回退 Cookie”以及最终认证方式，但不会输出 AT 内容。

### 为什么 Turnstile 不触发 Cookie 回退

Turnstile 是对“提交签到”这一步的人机验证，不等于 AT 失效。即使换成浏览器 Session Cookie，同一个 `POST /api/user/checkin` 仍可能要求验证码。因此程序只报告“待人工验证”，不会假装 Cookie 能绕过 Turnstile，也不会自动带空字符串提交。需要人工处理时使用手动模式打开对应站点。

### AT 的维护方式

- AT 是按站点保存的：更新 A 站 `accessToken` 不影响 B、C 两站；
- 同一个字段名不会混淆，因为每个值都位于各自的站点对象内；
- 如果站点重新生成 AT，直接替换该站点字段即可；
- 如果临时没有 AT，可将字段改为空字符串，让该站直接使用 Cookie；
- `sites.json` 已加入 `.gitignore`，但 AT 仍应按密码级凭据保管。

## 网络重试与 POST 防重复

重试发生在单个网络操作层，不会从头重跑整个站点。AT 预检、Cookie 登录校验、`GET /api/status`、签到状态 GET 和页面导航都可以独立重试；其中一个 GET 失败时，不会重复已经成功的另一个 GET。

默认 `RETRY_MAX_ATTEMPTS=3` 表示首次请求加两次重试。使用默认基础等待时，失败后的等待大约是 `2 秒 → 4 秒`，实际会加入少量随机抖动。所有认证、请求、等待和结果确认共同受单站 `120000ms` 预算约束；预算不足以完成下一次重试时会立即停止，继续处理其他站点。

自动重试的瞬时错误包括：

- 请求超时、连接重置、连接拒绝、DNS 临时失败和响应中断；
- 安全 GET 返回不完整 JSON；
- HTTP `408`、`429`、`500`、`502`、`503`、`504`；
- `429` 或其他响应提供 `Retry-After` 时，等待时间不会短于服务端要求。

以下错误不会重试：AT/Cookie 无效、`userId` 不匹配、普通 `4xx`、Turnstile、签到功能关闭、配置错误和明确的业务失败。AT 预检遇到瞬时错误时先用完读取重试，仍失败才进入 Cookie 兜底；明确认证失败则直接兜底。

`POST /api/user/checkin` 不会在超时后立即重发。程序会先查询今日签到状态：如果已经签到，就视为成功但把奖励标记为无法确认；如果连续两次仍未观察到签到记录，才最多补发一次 POST。补发结果再次不明确时只查询状态，不会进行第三次提交。

重试过程会实时写入终端和当天日志，中间失败不计入汇总失败数。例如：

```text
[elysiver] 烁 站点状态查询失败；2014ms 后进行第 2/3 次尝试；原因=请求超时
[elysiver] 烁 站点状态查询第 2/3 次尝试成功；单站累计耗时=34122ms
```

## Cookie 自动识别与更新

仓库中的 `cookies.example.txt` 只用于展示 Netscape 列结构和 `#HttpOnly_` 写法，其中的域名和值都是占位内容，不能直接用于登录。实际使用时，应由浏览器扩展导出真实 Cookie，并保存为被 `.gitignore` 忽略的 `cookies.txt`。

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
pnpm run start:manual -- --site example
```

启动时程序会：

1. 解析 Netscape 文件中的 domain；
2. 在 `sites.json` 中自动寻找唯一匹配的网站；
3. 过滤已过期 Cookie；
4. 只清除目标站点中与新文件同名的旧 Cookie；
5. 写入新 Cookie；
6. 保留其他站点 Cookie、目标站点其他不同名 Cookie 和所有 LocalStorage；
7. 后续只有当某个已选站点实际走 Cookie/user-data 通道时，才通过 `/api/user/self` 验证该站登录状态。

如果根目录没有 `cookies.txt`，程序会直接复用 `user-data`。如果文件内容和 profile 中的 Cookie 已一致，则跳过重复导入。

导入记录位于：

```text
user-data/.newapi-cookie-imports.json
```

该文件只保存站点 ID、SHA-256 和导入时间，不保存 Cookie 值。

`cookies.txt` 是全局更新入口，每次签到启动时都会检查，与本次 `--site` 选择无关。例如根目录保留的是 C 站 Cookie，即使本轮只运行 A 站，日志仍可能显示“已自动识别站点 C”；只要结果是“未变化”或正常导入，这不会让 A 站使用 C 站 Cookie，也不会影响 AT 认证。更新完成后可以保留该文件，也可以删除；已经导入的状态仍保存在 `user-data/`。

### 验证 Cookie 兜底是否真的可用

AT 正常并不能证明 Cookie 兜底也有效。首次接入或更新 Cookie 后，建议单独验证一次：

1. 确认新 Cookie 已放入根目录，且 `useProxy` 与该站实际网络要求一致；
2. 暂时把目标站点的 `accessToken` 改为空字符串，不要填入故意伪造的值；
3. 执行 `pnpm run start:auto -- --site <站点 id>`；
4. 检查终端或日志是否出现 `认证方式=Cookie/user-data`，并确认结果为“签到成功”或“今日已签到”；
5. 验证完成后立即恢复原来的 `accessToken`。

如果这一步失败，应先更新 Cookie 或修正 `userId`、`useProxy`，不要等到 AT 真正失效后才发现兜底不可用。

### 自动识别的安全边界

- Cookie domain 没有匹配任何站点：拒绝导入；
- 一份文件同时匹配多个已配置站点：拒绝导入；
- 父域 Cookie（例如 `.example.com`）同时覆盖多个子域站点：拒绝替换；
- 文件中所有 Cookie 都已过期：拒绝导入；
- Cookie 与 profile 完全一致：记录状态但不重复写入。

这些拒绝策略的原则是：宁可要求维护者确认，也不误删另一个网站的登录状态。

## 运行方式

运行模式由启动参数决定：

| 参数 | 浏览器行为 | 适用场景 |
| --- | --- | --- |
| `--mode manual` | 显示浏览器；走 Cookie 通道或 AT 检出 Turnstile 时保留站点页面，关闭窗口或按 `Ctrl+C` 才结束；AT 无需人工处理时直接退出 | 首次登录、观察 Cookie 回退过程、人工处理问题 |
| `--mode auto` | 无头运行，处理完全部站点后自动关闭浏览器并退出 | Windows 计划任务、无人值守运行 |

所有签到入口都必须明确指定模式，不再提供含糊的 `start` 或默认模式。日常运行使用 `start:manual`、`start:auto`；运行编译产物使用 `start:prod:manual`、`start:prod:auto`。这些脚本内部都会显式传入对应的 `--mode`，不读取 `.env` 中的模式配置。

```powershell
# 列出全部站点及启用状态
pnpm sites

# 手动模式
pnpm run start:manual

# 自动模式：适合计划任务，运行完成后自行退出
pnpm run start:auto

# 自动模式运行全部启用站点
pnpm run start:auto -- --all

# 自动模式只运行一个站点；显式选择时即使 enabled=false 也可运行
pnpm run start:auto -- --site example

# 快捷命令也可继续传递站点参数
pnpm run start:auto -- --site site-a --site site-b

# 构建后运行
pnpm run build
pnpm run start:prod:manual -- --site example
pnpm run start:prod:auto -- --site example
```

程序会兼容 pnpm 传入的独立 `--`。例如 `pnpm run start:auto -- --site example` 和 `pnpm run start:auto --site example` 都可以使用。四个启动脚本已经内置明确的模式，不要再额外传入 `--mode`；如果绕过 package scripts 直接执行源码或 `dist/index.js`，则必须手动提供 `--mode manual` 或 `--mode auto`，缺少、拼错或重复指定都会直接报错。

所有站点顺序执行。Cookie 通道共用同一个持久化 Chromium 上下文，避免多个浏览器进程争用同一个 profile；AT 通道使用独立无 Cookie 的 API 请求上下文。某个站点失败后，程序会记录错误并继续处理其他站点；只要存在失败或待人工验证的站点，进程最终退出码为 `1`。

## Windows 计划任务

计划任务推荐直接调用 `start:auto`。先在日常使用的 PowerShell 中取得 `pnpm.cmd` 的绝对路径：

```powershell
(Get-Command pnpm.cmd).Source
```

然后打开“任务计划程序”，创建任务并填写：

| 项目 | 配置 |
| --- | --- |
| 运行用户 | 与手动测试项目时相同的 Windows 用户；这样才能访问同一项目目录和 `user-data` |
| 触发器 | 每天一次，时间按需要设置 |
| 程序或脚本 | `powershell.exe` |
| 添加参数 | `-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "& 'C:\实际路径\pnpm.cmd' run start:auto; exit $LASTEXITCODE"` |
| 起始于 | 项目根目录的绝对路径，例如 `C:\Projects\newapi-check-in`；不要加引号 |

“起始于”非常重要：`pnpm` 需要从包含 `package.json` 的项目根目录启动。任务设置建议选择“如果任务已在运行，则不启动新实例”，避免两个 Chromium 同时争用 `user-data`。AT 与无头浏览器不要求桌面窗口，因此可以按系统条件选择“无论用户是否登录都运行”。

保存任务后不要等到第二天，先右键“运行”做一次验收：

1. 查看任务历史中的返回码；全部站点成功或今日已签到时为 `0`，任一站失败或等待人工验证时为 `1`；
2. 检查当天 `logs/YYYYMMDD.log` 是否新增了一个运行 ID；
3. 确认日志中的“本次站点”“通用代理/直连”和最终汇总符合预期；
4. 再次触发时应安全地显示“今日已签到”，不会重复获得奖励。

如果改用编译产物，应先执行 `pnpm run build`，再让计划任务运行 `node dist/index.js --mode auto`。每次更新 TypeScript 源码后都要重新构建；日常维护更简单的方案仍是 `pnpm run start:auto`。

## 运行日志

每次执行签到命令时，程序会自动创建 `logs` 目录，并按北京时间的运行开始日期写入日志：

```text
logs/20260628.log
```

同一天可以运行多次。程序不会覆盖旧内容，而是追加到当天文件；每次运行都有独立分隔线和随机“运行 ID”，便于从同一个文件中分辨每一轮。`pnpm sites` 只列出配置，不属于签到运行，因此不会生成日志。

每轮日志包含：

- 开始时间、结束时间、运行 ID、耗时和整轮结果；
- 本次选中的站点、脱敏后的共享用户目录、统一代理地址和直连站点；
- `cookies.txt` 是否缺失、未变化或已导入，以及自动识别出的站点和替换数量；
- 每个站点的实际网络方式、是否尝试 AT、AT 预检是否成功、Cookie 回退原因和最终认证方式；
- 每次可重试操作的失败原因、等待时间、当前尝试次数，以及重试成功或预算耗尽；
- 每个站点的名称和地址；走 Cookie 通道或手动打开验证页时，还会记录实际页面和标题；
- 每个站点是签到成功、今日已签到、待人工验证还是失败；
- 新签到获得的美元额度；今日已签到或未完成时，本次奖励记录为 `$0.00`；
- 签到前额度、签到后额度及两次快照之间的变化；今日已签到或待人工验证时显示当前额度；
- 异常消息和堆栈；
- 最终汇总：站点总数、各状态数量和本轮新增奖励合计。

示例：

```text
2026-06-28 08:30:00.000 INFO [site-a] AT 预检成功，本次使用 Access Token。
2026-06-28 08:30:00.500 INFO [site-a] 认证方式=Access Token；签到结果：成功；签到前额度=$10.20；签到后额度=$11.60；额度变化=+$1.40；奖励=$1.40；签到成功，获得 $1.40。
2026-06-28 08:30:01.000 WARN [site-b] AT 预检失败：Access Token 无效；切换 Cookie/user-data 兜底。
2026-06-28 08:30:01.500 INFO [site-b] 认证方式：Cookie/user-data（AT 预检失败：Access Token 无效）。
2026-06-28 08:30:02.000 INFO [site-b] 认证方式=Cookie/user-data；签到结果：今日已签到；当前额度=$8.20；本次奖励=$0.00；今日已签到，累计签到 6 天。
2026-06-28 08:30:02.000 INFO [汇总] 站点总数=2，签到成功=1，今日已签到=1，待人工验证=0，失败=0，本次奖励=$1.40
```

日志文件不会记录 AT、Cookie 值、完整认证请求头或 `cookies.txt` 正文。项目内的日志文件和用户数据目录只显示 `logs/20260628.log`、`user-data` 这样的相对路径；普通消息和异常堆栈中的项目根目录、用户主目录、Cookie 文件及用户数据目录会分别替换为 `[项目目录]`、`[用户目录]`、`[Cookie 文件]` 和 `[用户数据目录]`。日志仍会包含站点域名和页面地址，因此 `logs/` 已加入 `.gitignore`，向他人发送前仍应按需要检查和脱敏。

如果程序连日志目录都无法创建，会直接在终端报告错误并退出。常见原因是项目目录只读、磁盘空间不足或日志文件被其他程序独占。手动模式只有在 Cookie 通道保留了页面，或 AT 检出 Turnstile 并打开了人工验证页时，才会等待浏览器关闭后写入本轮结束和汇总信息；全部站点都由 AT 无需人工处理地完成时会直接退出。计划任务应使用 `--mode auto`。

## 标准签到流程

通用适配器执行以下步骤：

1. 如果配置了 AT，在隔离无 Cookie 上下文中使用 AT 与 `New-Api-User` 请求 `GET /api/user/self`；瞬时网络错误先按配置重试；
2. AT 预检最终失败时，改用 Cookie 与 `New-Api-User` 请求 `/api/user/self`，把用户对象写入对应 origin 的 `localStorage.user` 并打开 `baseUrl`；Cookie 校验与页面导航同样只重试各自失败的操作；
3. 请求 `GET /api/status`，读取签到开关、Turnstile 和额度单位；
4. 请求 `GET /api/user/checkin?month=YYYY-MM`；步骤 3、4 并发执行，任一请求失败只重试自身；
5. 如果 `checked_in_today=true`，直接结束，不发送 POST；
6. 如果启用 Turnstile，停止自动提交，不切换认证通道；
7. 否则请求 `POST /api/user/checkin`；如果响应超时、中断或结果不完整，先用 GET 确认今日状态，连续两次未确认后最多补发一次 POST；
8. 补发结果仍不明确时只继续确认状态，不发送第三次 POST；
9. AT 路径直接复用预检响应中的 `quota` 作为签到前额度；Cookie 路径在提交前重新读取一次；签到成功后再次请求 `/api/user/self`，读取签到后的 `quota`；
10. 将 `quota_awarded` 以及签到前后的 `quota` 按 `quota_per_unit` 转换为美元并默认显示两位小数。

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
| `node` 或 `pnpm` 无法识别 | Node.js/pnpm 未安装，或计划任务使用的账户没有对应 PATH | 在同一账户下执行 `node --version`、`pnpm --version`；Node.js 必须为 22 或更高版本，并为计划任务使用 `pnpm.cmd` 绝对路径 |
| `Executable doesn't exist`、找不到 Chromium | Playwright 包已安装，但对应浏览器尚未下载或升级后版本不匹配 | 执行 `pnpm run browser:install` 后重试 |
| `无法读取站点配置文件` 并包含 JSON 解析错误 | `sites.json` 使用了注释、单引号、尾随逗号，或括号不完整 | 按标准 JSON 修正；先执行 `pnpm sites` 验证，不要直接运行签到 |
| `找不到站点配置文件` | 尚未创建 `sites.json`，或 `SITES_FILE` 路径错误 | 从 `sites.example.json` 复制并检查 `.env` |
| `sites.json 至少需要配置一个站点` | `sites` 数组为空 | 添加至少一个站点 |
| `id 只能包含小写字母...` | `id` 使用了空格、大写字母、中文或其他字符 | 改成由小写字母、数字、短横线和下划线组成的本机唯一简称 |
| `baseUrl 不是有效网址` 或 `只支持 http/https` | 地址缺少协议、拼写错误或使用了其他协议 | 从浏览器地址栏复制完整个人设置页地址，并保留 `https://` |
| `userId 必须是正整数` | 填写了用户名、空值、零或小数 | 使用个人设置页用户卡片显示的数字 ID |
| `enabled 必须是布尔值` | 写成字符串 `"true"`、数字或 `null` | 使用不带引号的 JSON 布尔值 `true`/`false`；省略时默认启用 |
| `NAVIGATION_TIMEOUT_MS 必须是正整数` | `.env` 中的超时为空以外的非正整数或非数字 | 改成毫秒正整数，例如 `30000` |
| `RETRY_MAX_ATTEMPTS`、`RETRY_BASE_DELAY_MS` 或 `RETRY_SITE_BUDGET_MS 必须是正整数` | 重试配置为空以外的非正整数或非数字 | 改成正整数；可设 `RETRY_MAX_ATTEMPTS=1` 关闭自动重试，但其余两项仍需为正整数 |
| `没有启用的站点` | 未指定 `--site`，同时所有站点的 `enabled` 都是 `false` | 启用需要自动运行的站点，或使用 `--site <id>` 显式运行一个停用站点 |
| `重复站点 id` | 两个实例使用了同一个别名 | 修改其中一个 `id` |
| `同一份 user-data 不支持同域名多账号` | 配置了相同 origin 的多个账号 | 使用不同 Chromium profile，或只保留一个账号 |
| `未知适配器` | `adapter` 字段拼写错误或适配器未注册 | 标准站点使用 `newapi`；非标准站点需要开发新适配器 |
| `accessToken 必须是字符串` | 配置中填入了数字、对象或 `null` | 填站点生成的原始字符串；不使用 AT 时填 `""` 或省略字段 |
| `useProxy 必须是布尔值` | 写成了字符串 `"false"`、数字或 `null` | 使用 JSON 布尔值 `true`/`false`，不要加引号；省略时默认走代理 |
| `AT 预检失败，将回退 Cookie/user-data` | AT 无效、已被重新生成、用户 ID 不匹配，或预检网络被拦截 | 查看紧随其后的原因；更新该站点 `accessToken`，同时确认 Cookie 兜底可用 |
| AT 有效但签到仍提示 Turnstile | 身份认证成功，站点单独要求签到人机验证 | 不会自动回退 Cookie；使用手动模式人工处理，不能用空字符串绕过 |
| AT 请求出现 Cloudflare/WAF 403 | 边缘防护拦截了无浏览器 API 请求，不等于 NewAPI 拒绝 AT | 程序会在预检阶段回退 Cookie/browser；查看日志确认最终认证方式 |
| 把 `sk-...` 填入后 AT 预检失败 | 误用了模型调用令牌 | 到个人设置的安全设置生成系统 Access Token，不要使用令牌管理中的模型 Token |
| `cookies.txt 的域名未匹配任何已配置站点` | Cookie 对应网站尚未加入 `sites.json`，或导错网站 | 检查 Cookie 第一列 domain 和 `baseUrl` hostname |
| `cookies.txt 同时匹配多个站点` | 文件包含多个站点 Cookie，或父域覆盖多个子域 | 每次只导出一个网站；避免使用有歧义的父域 Cookie |
| `没有尚未过期的有效 Cookie` | 导出的 Cookie 已过期 | 重新登录网站并导出新 Cookie |
| 运行 A 站时 Cookie 日志显示 B 站 | 根目录保留的是 B 站 `cookies.txt`；该全局入口每次启动都会检查 | 这是预期行为，不代表 A 站使用了 B 站 Cookie；确认日志为“未变化/正常导入”，不再需要更新时也可删除 `cookies.txt` |
| `登录状态校验失败`、`Unauthorized` | Cookie 失效、`userId` 错误，或二者属于不同账号 | 核对个人设置页 ID，覆盖根目录 `cookies.txt` 后重跑 |
| 页面跳转到 `/login` | 浏览器会话无效，或前端没有恢复登录信息 | 优先检查 Cookie 与 `userId`；确认 `/api/user/self` 可用 |
| 某站失败但其他站继续运行 | 设计行为：单站错误隔离 | 查看对应 `[site-id] 失败` 日志，单独运行该站排查 |
| 日志显示“第 2/3 次尝试” | 请求遇到可恢复的超时、断连或瞬时 HTTP 状态 | 通常无需人工处理；后续若显示成功，该中间失败不计入汇总失败数 |
| 日志显示重试次数已耗尽 | 同一操作在允许次数内始终失败 | 检查站点可达性、代理开关和服务状态；稳定后用 `--site <id>` 单独重跑，不要为了延长等待而盲目提高尝试次数 |
| 日志显示单站重试预算不足或已耗尽 | 该站认证、请求、等待与结果确认的累计时间达到 `RETRY_SITE_BUDGET_MS` | 先排查代理或站点响应速度；确有长期慢响应时再适度提高预算，其他站点不会因此停止 |
| POST 超时后显示“已通过状态确认签到成功” | 服务端可能已经收到 POST，只是响应没有完整返回 | 这是成功结果；奖励金额可能无法从原响应恢复，不要手动立即再次签到 |
| `当前未启用签到功能` | 网站管理员关闭了签到 | 无法由客户端解决，等待站点重新开启 |
| 提示 Turnstile | 网站启用了签到人机验证，与 AT/Cookie 是否有效无关 | 程序不会绕过验证码或用 Cookie 重试；需要人工完成或单独设计合规交互流程 |
| `签到状态响应中缺少 stats` | 网站版本与标准 NewAPI 不兼容 | 检查实际响应，并为该网站增加专用适配器 |
| 签到成功但无法换算美元 | `/api/status` 缺少或返回了无效 `quota_per_unit` | 检查站点状态接口；签到本身可能已成功，不要盲目重试 |
| 显示金额和网页不一致 | 网站改变了货币显示规则或兑换率 | 检查 `quota_display_type`、`quota_per_unit`，必要时扩展格式化逻辑 |
| `ERR_PROXY_CONNECTION_FAILED` 或导航超时 | 7890 代理未启动，或目标站不允许当前代理线路 | 普通站点启动代理并检查端口；确认只能直连的站点在 `sites.json` 设置 `useProxy: false` |
| Chromium 提示 profile 正在使用 | 另一进程正在打开同一 `user-data` | 关闭旧浏览器/脚本进程；不要并行运行两个项目实例 |
| `pnpm run start:manual` 一直不退出 | 本轮使用了 Cookie 通道，或 AT 检出 Turnstile 后打开了人工验证页 | 完成人工处理后关闭浏览器，或按 `Ctrl+C`；计划任务改用 `pnpm run start:auto` |
| `--mode 后必须提供 manual 或 auto` | 模式值漏写或拼写错误 | 手动运行使用 `--mode manual`，计划任务使用 `--mode auto` |
| `--all 与 --site 不能同时使用` | 同一命令混用了两种站点选择方式 | 删除其中一种；不传二者时默认运行所有 `enabled: true` 站点 |
| 当天日志里出现多轮记录 | 同一天执行了多次，日志采用追加模式 | 根据“运行 ID”和分隔线定位对应的一轮 |
| `logs` 目录没有生成 | 只执行了 `pnpm sites`，或目录无法写入 | 列表命令不写日志；签到命令失败时检查终端中的文件系统错误 |
| 计划任务显示完成但没有新日志 | 工作目录、运行账户或 `pnpm.cmd` 路径配置错误，任务实际没有进入项目 | 按“Windows 计划任务”章节填写绝对路径和“起始于”，先手动右键运行并查看任务历史 |
| 计划任务返回码为 `1` | 至少一个站点失败或需要人工验证 | 打开当天日志，按运行 ID 查找“失败”或“待人工验证”的站点；单独用 `--site` 重跑排查 |
| 新增网站后 Git 没有差异 | 只修改了被忽略的 `sites.json` 和 `user-data` | 这是预期安全行为；需要共享时更新脱敏后的 `sites.example.json` |

## 什么情况下必须修改源码

以下情况不应强行套用 `newapi` 适配器：

- `/api/user/self`、`/api/status` 或 `/api/user/checkin` 路径被修改；
- 既不接受系统 Access Token，也不使用标准 `session` Cookie；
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

- 不在日志中输出 AT、Cookie 值或完整认证请求头；
- 不提交 `.env`、`sites.json`、`cookies.txt` 或 `user-data`；
- 分享问题日志前检查是否包含账号、域名或响应正文；
- AT 和 Cookie 都是登录凭据；泄露后应立即在站点重新生成 AT、退出会话或重新登录使旧凭据失效；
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
- AT 格式规范化、认证请求头和隔离无 Cookie 请求；
- AT `/api/user/self` 预检成功与认证失败分类；
- 通用代理、浏览器 hostname 绕过与直连 AT 请求上下文；
- NewAPI 签到决策；
- 瞬时 GET 失败的指数退避、成功恢复与单站预算限制；
- AT 预检重试，以及明确认证失败不重试；
- POST 响应不明确时先确认状态、最多补发一次且绝不第三次提交；
- 按 `quota_per_unit` 换算美元；
- 真实 Chromium 共用 profile 时，不同域名同名 `session` 可以共存。
