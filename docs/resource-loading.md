# 首次加载资源、同源压缩代理与 HTTP Range 下载

2026-09-30 使用全新 Chrome 会话测量当时直连上游的生产构建。中文首页固定资源首次传输约 **10.8 MB**，包含 gzip 压缩后的程序和字体。以下数据是启用同源压缩代理前的基线。下文使用十进制单位，1 MB = 1,000,000 字节。

## 资源清单

| 资源                                                             |           文件大小 | 首次传输量约值 | 加载时机           |
| ---------------------------------------------------------------- | -----------------: | -------------: | ------------------ |
| 正式卡库 `ygopro-database/zh-CN/cards.cdb`                       |     8,087,552 字节 |        8.09 MB | 应用初始化         |
| 先行卡库 `ygopro-super-pre/data/test-release.cdb`                |        69,632 字节 |        0.07 MB | 应用初始化         |
| SQLite `neos-assets/sql-wasm.wasm`                               |       613,426 字节 |        0.61 MB | 应用初始化         |
| 正式环境禁限表 `ygopro-database/zh-CN/lflist.conf`               |       676,679 字节 |        0.68 MB | 应用初始化         |
| 408 环境禁限表 `cn-database/env408-zh-CN/expansions/lflist.conf` |       138,931 字节 |        0.14 MB | 应用初始化         |
| 卡片文案 `ygopro-database/zh-CN/strings.conf`                    |        47,685 字节 |        0.05 MB | 应用初始化         |
| 先行配置 `ygopro-super-pre/data/test-release-v2.json`            |        88,512 字节 |  0.02 MB，gzip | 应用初始化         |
| 入口及首页 JavaScript、CSS                                       |         约 2.69 MB |  0.72 MB，gzip | 页面及首页模块加载 |
| 首页图片、背景纹理、Logo、favicon                                |         约 0.36 MB |        0.36 MB | 页面渲染           |
| 外部字体 CSS、Electrolize 字体、阿里图标脚本                     | 随字体服务响应变化 |        0.06 MB | 页面样式与图标加载 |

卡库和配置来自 `neos.config.prod.json` 中的公共 CDN，文件大小读取自公开资源响应头。真实 Range 请求和首次传输量通过本地 `vite preview` 的生产构建核实，未部署线上。传输量为浏览器网络统计近似值，不是浏览器内存占用。

首页图片包括 `neos-main.webp`、`neos-main-bg.webp`、`neos-logo.svg`、`noise-light.webp` 和 favicon。卡组编辑、匹配、决斗等页面的独立模块在进入对应页面时加载。部分卡组编辑代码仍包含在入口文件中。

首页还会请求公共卡组列表；登录状态下可能加载用户头像等资源，大小随返回数据变化，不计入固定资源合计。字体文件按实际使用的字形加载，进入其他页面时可能增加。

卡图通过 `getCardImgUrl` 按显示需要逐张加载。音乐和音效默认关闭；开启后按播放需要加载，并缓存到 IndexedDB。首次加载不会下载整个卡图库、全部卡盒图片或全部音频。预设卡组已经编入程序，初始化时从 IndexedDB 读取或保存。

## 同源代理与边缘缓存

生产配置 `cdnProxyPath` 为 `/cdn`，开发配置为空，`npm run dev` 默认直连。生产客户端仅在 HTTP 或 HTTPS 页面中，将 `https://sapi.moecube.com:444/cdn/` 下命中白名单的地址改为同源路径。客户端和 Worker 共用 [白名单](../src/infra/cdnRules.ts)。下表路径均相对于 `/cdn/`，语言限 `zh-CN`、`en-US`、`ja-JP`、`ko-KR`、`es-ES`。两份卡库需要下载时使用 `cache: no-store`，避免 WebKit 在重试时复用不同版本的分段。

| 资源                                                                                            | 边缘缓存时间                      |
| ----------------------------------------------------------------------------------------------- | --------------------------------- |
| `ygopro-database/<语言>/` 下的 `cards.cdb`、`lflist.conf`、`strings.conf`                       | 1 小时                            |
| `cn-database/env408-zh-CN/expansions/lflist.conf`                                               | 1 小时                            |
| `ygopro-super-pre/data/version.txt`                                                             | 60 秒                             |
| `ygopro-super-pre/data/` 下的 `test-release.cdb`、`test-release-v2.json`、`script/<文件名>.lua` | 带有效版本号 24 小时，否则 5 分钟 |

仅最后一行保留 1 至 20 位十进制数字的 `v` 参数，其他查询参数不参与回源或缓存。脚本名仅允许英文字母、数字、点、下划线和连字符，不能以点开始或包含连续两个点。卡图和随站点发布的 `script.zip` 直连或走同源静态资产。

Worker 只接受 GET 和 HEAD，使用规范同源 GET 地址查询 `caches.default`。命中时 HEAD 只取缓存头，未命中也只向上游请求 HEAD，不填充缓存。缓存读取失败时继续回源，写入失败不影响客户端下载。

只有校验通过的 200 GET 才写入边缘缓存。卡库按解码后的内容校验 SQLite 文件头和最小长度（正式卡库 4096 字节、超先行卡库 16 字节），随后继续流式转发。压缩后的 `Content-Length` 不参与最小长度判断。卡库标记为 `application/x-protobuf`，文件内容仍为 SQLite，压缩由 Cloudflare 自动协商。

Worker 检查配置文件前缀，在大小上限内完整检查版本号、超先行分类列表和 Lua 脚本。无效版本、损坏的 JSON、缺少有效数字 `id` 的分类条目、空文件、HTML 或 XML 错误页以及部分响应均返回 502，不写入缓存。

代理响应带 `X-Neos-Cdn-Proxy: 1`。缺少标记的 2xx 或 4xx（如静态站返回的 200 首页、404 或 405）会让客户端回退直连并在本会话停用代理。主线程和录像 Worker 会同步这一状态。无论是否带标记，5xx、网络失败或超时只让本次请求回退。带标记的 404、调用方拒收的带标记响应以及主动取消都不触发回退。

代理与直连共用 IndexedDB 中的原始上游地址键 `neos-replay-resource-v1:${url}`，版本号单独保存在缓存记录里。代理断流后，直连重试沿用已报告的最高进度，最终下载成功时才报告一次 100%。

## 首页并发加载与按钮进度

`initializeApp()` 发起超先行资源版本检查的同时，初始化本地卡组、正式卡库、SQLite 的 WebAssembly 模块、两份禁限表和卡片文案。只有超先行卡库 `test-release.cdb` 和分类列表 `test-release-v2.json` 等待 `version.txt`。页面内并发调用共用同一次初始化。首次加载失败且没有可用缓存时，页面显示错误，点击「重新加载资源」可重试未完成的部分，也可点击「知道了」隐藏提示后从账号菜单重新加载。

首页按钮分别跟踪 `cards.cdb`（85%）、`sql-wasm.wasm`（10%）和 `test-release.cdb`（5%）。各项进度只增不减，缓存命中只计入对应权重。WebAssembly 下载占该项的 95%，sql.js 初始化成功后才计满。按钮从 1% 起显示加权进度的 95%，向下取整。例如，超先行卡库和 sql.js 都已就绪、正式卡库尚未收到正文时，按钮显示 14%。两份卡库都能打开后才置为 100% 并解锁。

浏览器读取的是解压后的字节。若上游未编码且声明有效长度，Worker 会在压缩前将长度写入 `X-Uncompressed-Content-Length`。完整下载优先按该长度计算进度；只有未压缩时才使用 `Content-Length`。无法确定解压后总长度时，读取完成才报告完成，避免进度提前跳到 99%。

## 缓存续期与卡库更新

完整资源保存在 IndexedDB，有效期为 24 小时。缓存时间无效或晚于当前时间时，按过期处理。超先行版本检查每次页面加载只执行一次，代理和直连各自最多等待 5 秒；重试沿用检查结果。版本有效时，卡库和分类列表的下载地址附加同一个 `v` 参数，分类列表使用 `cache: no-cache`，卡库使用 `cache: no-store`。版本变化或旧缓存没有版本号时立即请求新版本。检查失败或内容无效时按缓存有效期处理。录像演算按需单独检查超先行 Lua 脚本的版本。

过期正式卡库采用先使用旧缓存、再后台校验更新的策略（stale-while-revalidate，SWR）。页面先用可用的旧库完成初始化，后台续期或下载的结果写入 IndexedDB，**下次刷新页面生效**。即使后台更新先于首次开库完成，本次页面内查卡、组卡草稿和录像演算也始终使用同一份正式卡库。相同资源、版本和分段大小的后台请求只启动一次，取消某次读取不会中断共享刷新。

缓存过期且未指定版本或版本相同时，如果保存过校验头，客户端会发送 `HEAD` 并在本地比对响应头。优先检查 `X-Uncompressed-Content-Length`；仅当此头缺失且响应未编码或编码为 `identity` 时，才检查 `Content-Length`。请求成功且长度是与缓存大小相等的十进制整数时，还要满足以下条件之一：

- 响应有 `ETag`，缓存也有相同的 `ETag`。新出现或变化的 `ETag` 都会触发下载。
- 响应没有 `ETag`，双方都有相同的 `Last-Modified`。续期时保留缓存已有的 `ETag`。

校验通过只续期原记录，正文传输为 0 字节。若等待响应期间缓存已被其他页面更新，迟到的校验结果不会覆盖新记录。校验头不足、长度缺失或不符、请求失败或超过独立的 5 秒时限时，退回 GET 下载。前台请求被取消后停止加载。

读取卡库时检查 SQLite 文件头、`datas` 的 `id` 和 `type` 列、`texts` 的 `id`、`name` 和 `desc` 列。缺表或缺列的旧缓存按未命中处理，前台重新下载。新库写入前还要核对页大小乘页数是否等于文件长度，并通过 `PRAGMA quick_check(1)`；分段冲突后整包恢复还会额外核对 `alias`、`setcode` 列与可搜索行。下载或校验失败时保留可用的旧库及其缓存时间和版本。

若 WebAssembly 加载失败，保留原有缓存，已下载但暂时无法校验的卡库只存入本页内存。点击重新加载资源时先重试校验相同地址和版本的卡库，通过后再写入 IndexedDB，避免重复下载。

在组卡器打开本地或个人云卡组时，如果卡组含有可能的先行卡编号，客户端会查询[百鸽卡号变更记录的萌卡镜像](https://ygocdb-mirror.moecube.com/api/v0/idChangelog.jsonp)。只有对照表给出正式编号、且当前正式卡库确实收录了目标卡，才会在原位置替换并保存到原卡组。没有对应记录或查询失败时保留原编号。仅有离线缓存的云卡组会等服务器确认内容后再更新，避免覆盖其他设备的修改。

## 直连时的 5 MB 分段下载

代理下载不发送 `Range`，使 Cloudflare 能对完整响应进行压缩。回退直连时恢复原来的分段设置。

只有正式卡库 `cards.cdb` 和本地录像脚本包 `script.zip` 显式启用 `pfetch` 的 `chunkSize: 5_000_000`。超先行卡库、单个 Lua 脚本、WebAssembly 和其他初始化配置直接 GET，不携带 `Range` 头。非分段的二进制缓存请求若收到 `206` 或 `Content-Range`，会拒绝该响应，避免缓存残缺内容。

实测正式卡库发出两个请求：

```http
Range: bytes=0-4999999
Range: bytes=5000000-8087551
```

两次响应均为 `206 Partial Content`，第二段的结束位置取决于实际文件长度。

实现会顺序下载各段，失败时最多重试当前段两次。每次请求独立计算 30 秒超时，超时包含响应体读取。完成前校验分段位置、长度、总长度、ETag 和 Last-Modified，随后按字节顺序拼成完整响应，交给 sql.js 初始化。

服务器忽略 Range 并返回 `200 OK` 时，直接使用该完整响应。如果浏览器不能读取 Content-Range，或响应声明使用压缩表示，则重新完整下载。HTTP 允许服务器忽略 Range，详见 [RFC 9110 第 14 节](https://www.rfc-editor.org/rfc/rfc9110.html#name-range-requests)。

正式卡库的各段若在总长度、ETag 或 Last-Modified 上不一致，客户端会丢弃本轮分段，为原地址追加一次性 `retry` 参数并尝试一次不带 Range 的[整包下载](release-database-recovery.md)。整包通过 HTTP 和 SQLite 校验后才写入原缓存键。失败时仍可使用上一份完整缓存，没有可用缓存时可从提示或账号菜单重新加载。

分段不会降低总下载量。sql.js 仍需拿到完整卡库才能初始化。不保存未完成分段，下载完成后才写入 IndexedDB；刷新页面时按上述缓存和版本规则决定是否重新下载。

## 验证

```bash
npm run typecheck
npm run lint
npm run test:unit
npm run test:e2e -- tests/e2e/resource-download.spec.ts tests/e2e/pre-release-database.spec.ts tests/e2e/pre-release-scripts.spec.ts
npm run build
```

单元测试覆盖加权进度、校验头比较、原子续期、取消请求、后台刷新去重、卡库完整性、分段版本冲突整包恢复和初始化失败重试。浏览器测试按顺序放行分段并检查首页按钮进度，挂起版本检查验证并发启动，挂起 HEAD 或 GET 验证旧缓存可用，并在后台写入完成后分别验证本页仍读取旧库、刷新后读取新库。下载测试还覆盖分段拼接、回退、重试、超时、取消以及分段冲突恢复与诊断提示。
