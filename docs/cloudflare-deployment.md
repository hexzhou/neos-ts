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

部署命令会先执行 `npm run build`，再上传 `dist` 和 `worker/index.ts` 打包生成的 Worker。生产构建读取
`neos.config.prod.json`，并包含 `neos-assets` 下的 WebAssembly、图片和音频。
不要使用 `build:prod`，该命令保留了原站的 CDN 路径。

测试站示例域名为 `neos-beta.example.com`，实际部署使用本地的
`wrangler.beta.jsonc`，通过 `npm run deploy:beta` 部署。
两个站点都使用当前工作区的同一套生产构建。

部署不运行或上传 `agent/` 中的 AI Agent，也不需要配置大语言模型凭据。
登录、匹配和对战继续使用生产配置中的外部服务。
新域名下的登录回调和外部服务跨域权限需要由对应服务支持。

SPA 回退已启用，直接访问或刷新 `/match/`、`/build`、`/duel` 等路径
会加载同一应用入口。

当前使用 Wrangler 手动部署；推送到 Git 远端不会自动发布。

## 同源资源代理

四份 Wrangler 配置均使用 `assets.run_worker_first: ["/cdn/*"]`。只有该路径优先调用 Worker，网页、脚本、场地图和其他静态资源仍由 Static Assets 直接提供。可在构建后运行 `npx wrangler deploy --dry-run --config wrangler.jsonc` 检查打包结果。

Worker 仅向 `https://sapi.moecube.com:444` 请求白名单中的卡库、禁限表、卡片文案、超先行版本、配置和单个 Lua 脚本。它用规范的同源 GET 地址写入 `caches.default`，把卡库的响应类型设为 `application/x-protobuf`，由 Cloudflare 根据客户端支持的编码自动协商 Brotli 或 Gzip。Worker 本身不执行压缩。响应头 `X-Uncompressed-Content-Length` 保留已知的原始大小。

生产构建默认使用 `/cdn`。静态托管返回缺少 `X-Neos-Cdn-Proxy: 1` 的 2xx 或 4xx 时，本会话切换到上游直连。5xx 仅触发本次回退。白名单、边缘缓存时间和失败处理见[资源加载说明](resource-loading.md)。
