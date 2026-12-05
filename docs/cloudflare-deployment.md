# Cloudflare 部署

本 fork 使用 Cloudflare Workers Static Assets 发布网页。正式站配置 `wrangler.jsonc` 已随仓库提交，`npm run deploy` 会将 `dist` 发布到 `neos.ihex.dev`。测试站使用独立的本地配置 `wrangler.beta.jsonc`，不随仓库提交。

## 首次部署

部署工具要求 Node.js 22 或更高版本。先下载固定版本的场地图，再安装依赖：

```bash
npm run fields:init
npm ci
```

部署到其他域名时，可参考 `wrangler.example.jsonc` 调整 Worker 名称和 `routes[].pattern`。需要部署测试站时，运行 `cp -n wrangler.beta.example.jsonc wrangler.beta.jsonc`，然后填写自己的测试域名。

完成配置后，登录 Cloudflare 并部署：

```bash
npx wrangler login
npm run deploy
```

Cloudflare 账号需要拥有配置中对应域名的管理权限。Wrangler 会为配置的域名
创建 Worker 自定义域名及对应的 DNS 和证书配置。

## 后续更新

```bash
npm ci
npm run deploy
```

部署命令会先执行 `npm run build`，再上传 `dist`。生产构建读取
`neos.config.prod.json`，并包含 `neos-assets` 下的 WebAssembly、图片和音频。
不要使用 `build:prod`，该命令保留了原站的 CDN 路径。

测试站示例域名为 `neos-beta.example.com`，实际部署使用本地的
`wrangler.beta.jsonc`，通过 `npm run deploy:beta` 部署。
两个站点都使用当前工作区的同一套生产构建。

只部署浏览器网页及静态资源，不运行或上传 `agent/` 中的 AI Agent，
也不需要配置 LLM 凭据。登录、匹配、卡牌数据和对战继续使用生产配置中的外部服务。
新域名下的登录回调和外部服务跨域权限需要由对应服务支持。

SPA 回退已启用，直接访问或刷新 `/match/`、`/build`、`/duel` 等路径
会加载同一应用入口。

当前使用 Wrangler 手动部署；推送到 Git 远端不会自动发布。
