# NewAPI 签到项目

项目基于 Playwright、TypeScript 和 pnpm。所有 NewAPI 站点共用一份 Chromium `user-data/`，Cookie 与 LocalStorage 由浏览器按域名自然隔离；站点账号信息集中记录在 `sites.json`。

## 目录结构

```text
user-data/           所有站点共用的浏览器用户目录
cookies.txt          唯一的 Netscape Cookie 更新入口
sites.json           本机站点注册表
sites.example.json   站点配置示例
src/sites/newapi.ts  所有 NewAPI 实例共用的签到适配器
```

`.env`、`sites.json`、`cookies.txt` 和实际浏览器用户数据均已加入 `.gitignore`。

## 添加站点

在 `sites.json` 的 `sites` 数组中增加配置：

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

- `id` 是运行时使用的简短别名。
- `userId` 是个人设置页显示的 NewAPI 用户 ID，用于 `New-Api-User` 请求头。
- 同一份 `user-data` 不支持同域名的两个账号；不同域名可以使用相同名称的 `session` Cookie。

## Cookie 更新规则

始终把浏览器导出的 Netscape 文件命名为项目根目录的 `cookies.txt`。程序启动时会：

1. 读取 Cookie 的 domain，自动匹配 `sites.json` 中唯一站点。
2. 如果未知域名或同时匹配多个站点，拒绝修改浏览器状态。
3. 只清除该站点与新文件同名的旧 Cookie，再写入新 Cookie。
4. 其他站点 Cookie、该站点其他不同名 Cookie 及所有 LocalStorage 保持不变。
5. 文件内容和浏览器 Cookie 都没变化时跳过重复导入。
6. 随后通过 `/api/user/self` 验证每个站点的登录状态。

导入记录仅保存 SHA-256 和时间，不保存 Cookie 内容，位置为 `user-data/.newapi-cookie-imports.json`。

## 运行

```powershell
# 列出站点
pnpm sites

# 运行 sites.json 中全部启用站点
pnpm start

# 只运行指定站点
pnpm start -- --site venlacy
```

多站点在同一个持久化 Chromium 上下文中顺序执行。某个站点登录失效时会单独报错，其他站点仍会继续运行。

## 签到规则

- 登录校验：`GET /api/user/self`
- 签到状态：`GET /api/user/checkin?month=YYYY-MM`
- 执行签到：`POST /api/user/checkin`
- 已签到时不重复发送 POST。
- Turnstile 开启时停止自动提交并提示人工验证。
- 签到奖励按各站点 `/api/status` 返回的 `quota_per_unit` 换算为美元，默认显示两位小数。
- 浏览器流量默认经过 `http://127.0.0.1:7890`。

## 初始化和检查

```powershell
pnpm install
pnpm run browser:install
Copy-Item .env.example .env
Copy-Item sites.example.json sites.json

pnpm run check
pnpm test
pnpm run build
```
