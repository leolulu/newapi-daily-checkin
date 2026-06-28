# NewAPI 多站点签到项目

这是一个基于 Playwright、TypeScript 和 pnpm 的 NewAPI 多站点签到工具。

项目的目标不是为每个网站复制一套脚本，而是把 NewAPI 的通用行为实现为一个适配器；不同网站只保存实例配置和各自的登录状态。只要网站仍遵循标准 NewAPI 接口，新增网站通常不需要修改源码。

## Quick Start

开始前请准备 Node.js 22 或更高版本、pnpm，并确保本机代理正在监听 `127.0.0.1:7890`。

### 1. 安装依赖并生成本机配置

在项目根目录执行：

```powershell
pnpm install
pnpm run browser:install
Copy-Item .env.example .env
Copy-Item sites.example.json sites.json
```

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
      "enabled": true
    }
  ]
}
```

`id` 是运行时使用的站点简称；`baseUrl` 通常是浏览器地址栏中的 `/console/personal` 页面地址。

### 3. 提供登录 Cookie

在浏览器中登录该网站，用 Cookie-Editor 等工具导出 Netscape 格式 Cookie，保存到项目根目录并命名为：

```text
cookies.txt
```

一次只放一个网站的 Cookie。程序会根据 Cookie domain 自动识别对应站点，并把登录状态保存到共享的 `user-data/`；Cookie 导入成功后，日常运行不需要重复导出。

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

如果有多个网站，依次替换根目录的 `cookies.txt`，并用对应 `--site <id>` 各运行一次。所有网站仍共用同一个 `user-data/`，不同域名的 Cookie 不会互相覆盖。

### 5. 查看结果

终端会显示每个站点的签到状态和美元奖励，完整记录保存在按北京时间命名的日志中：

```text
logs/20260628.log
```

后续无人值守运行全部启用站点，只需执行：

```powershell
pnpm run start:auto
```

遇到登录失效时，重新导出该网站的 Netscape Cookie，覆盖根目录的 `cookies.txt` 后再次运行即可。程序只会替换自动识别出的那个站点的 Cookie。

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
│  ├─ logger.ts              每日运行日志、错误堆栈和汇总
│  ├─ netscape-cookies.ts    Netscape Cookie 解析
│  ├─ index.ts               多站点顺序执行与错误隔离
│  └─ sites/
│     ├─ newapi.ts           标准 NewAPI 通用适配器
│     ├─ index.ts            适配器注册表
│     └─ types.ts            适配器接口
├─ user-data/                所有网站共用的 Chromium 用户目录
├─ logs/                     按北京时间生成的每日运行日志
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
- `logs/`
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
pnpm run start:manual -- --site example
```

## 运行配置 `.env`

```dotenv
USER_DATA_DIR=./user-data
COOKIES_FILE=./cookies.txt
SITES_FILE=./sites.json
PROXY_SERVER=http://127.0.0.1:7890
NAVIGATION_TIMEOUT_MS=30000
```

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `USER_DATA_DIR` | `./user-data` | 所有站点共用的持久化 Chromium profile |
| `COOKIES_FILE` | `./cookies.txt` | 唯一 Cookie 更新入口 |
| `SITES_FILE` | `./sites.json` | 本机站点注册表 |
| `PROXY_SERVER` | `http://127.0.0.1:7890` | 浏览器和 API 请求使用的代理 |
| `NAVIGATION_TIMEOUT_MS` | `30000` | 页面导航超时，单位为毫秒 |

`.env` 只保存相对稳定的路径、代理和超时配置。手动/自动运行模式不再通过 `.env` 控制，而是在每次启动时使用 `--mode` 明确指定。旧版本的 `HEADLESS` 和 `KEEP_BROWSER_OPEN` 已停用，即使旧 `.env` 中仍有这两行也不会生效，可以直接删除。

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
| `enabled` | 运行全部站点时是否包含该站点 |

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
pnpm run start:manual -- --site example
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

运行模式由启动参数决定：

| 参数 | 浏览器行为 | 适用场景 |
| --- | --- | --- |
| `--mode manual` | 显示浏览器，签到结束后保留成功站点页面，关闭窗口或按 `Ctrl+C` 才结束 | 首次登录、观察运行过程、人工处理问题 |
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

所有站点在同一个持久化 Chromium 上下文中顺序执行，避免多个浏览器进程争用同一个 profile。某个站点失败后，程序会记录错误并继续处理其他站点；只要存在失败或待人工验证的站点，进程最终退出码为 `1`。

## 运行日志

每次执行签到命令时，程序会自动创建 `logs` 目录，并按北京时间的运行开始日期写入日志：

```text
logs/20260628.log
```

同一天可以运行多次。程序不会覆盖旧内容，而是追加到当天文件；每次运行都有独立分隔线和随机“运行 ID”，便于从同一个文件中分辨每一轮。`pnpm sites` 只列出配置，不属于签到运行，因此不会生成日志。

每轮日志包含：

- 开始时间、结束时间、运行 ID、耗时和整轮结果；
- 本次选中的站点、脱敏后的共享用户目录和代理地址；
- `cookies.txt` 是否缺失、未变化或已导入，以及自动识别出的站点和替换数量；
- 每个站点的名称、地址、实际页面和标题；
- 每个站点是签到成功、今日已签到、待人工验证还是失败；
- 新签到获得的美元额度；今日已签到或未完成时，本次奖励记录为 `$0.00`；
- 异常消息和堆栈；
- 最终汇总：站点总数、各状态数量和本轮新增奖励合计。

示例：

```text
2026-06-28 08:30:00.000 INFO [site-a] 签到结果：成功；奖励=$1.40；签到成功，获得 $1.40。
2026-06-28 08:30:01.000 INFO [site-b] 签到结果：今日已签到；本次奖励=$0.00；今日已签到，累计签到 6 天。
2026-06-28 08:30:02.000 INFO [汇总] 站点总数=2，签到成功=1，今日已签到=1，待人工验证=0，失败=0，本次奖励=$1.40
```

日志文件不会记录 Cookie 值、完整 Cookie 请求头或 `cookies.txt` 正文。项目内的日志文件和用户数据目录只显示 `logs/20260628.log`、`user-data` 这样的相对路径；普通消息和异常堆栈中的项目根目录、用户主目录、Cookie 文件及用户数据目录会分别替换为 `[项目目录]`、`[用户目录]`、`[Cookie 文件]` 和 `[用户数据目录]`。日志仍会包含站点域名和页面地址，因此 `logs/` 已加入 `.gitignore`，向他人发送前仍应按需要检查和脱敏。

如果程序连日志目录都无法创建，会直接在终端报告错误并退出。常见原因是项目目录只读、磁盘空间不足或日志文件被其他程序独占。程序在手动模式下会等浏览器关闭后才写入本轮结束和汇总信息；计划任务应使用 `--mode auto`。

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
| `pnpm run start:manual` 一直不退出 | 手动模式会保留浏览器窗口 | 关闭浏览器或按 `Ctrl+C`；计划任务改用 `pnpm run start:auto` |
| `--mode 后必须提供 manual 或 auto` | 模式值漏写或拼写错误 | 手动运行使用 `--mode manual`，计划任务使用 `--mode auto` |
| 当天日志里出现多轮记录 | 同一天执行了多次，日志采用追加模式 | 根据“运行 ID”和分隔线定位对应的一轮 |
| `logs` 目录没有生成 | 只执行了 `pnpm sites`，或目录无法写入 | 列表命令不写日志；签到命令失败时检查终端中的文件系统错误 |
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
