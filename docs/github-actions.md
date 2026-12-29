# GitHub Actions 持续集成与生产构建

向 main 打开或更新拉取请求，以及向 main 推送新版本，都会运行 CI。Ubuntu 作业执行完整门禁并上传生产产物。macOS 作业使用同一个静态检查命令验证原生类型检查器及 Lint。两个作业都使用 Node.js 24、固定的场地图子模块和 npm ci。GitLab 镜像保留原有的 [.gitlab-ci.yml](../.gitlab-ci.yml)。

| 本地命令 | 检查内容 |
| --- | --- |
| npm run check | TSRS（TypeScript 的 Rust 移植版）7.1.0、类型感知 ESLint、翻译与配置等仓库不变量。 |
| npm run check:ci | 再运行 TypeScript 5.9.3 对照检查、Node 单测和 Duel Agent 测试。不需要连接决斗服务器。 |
| npm run test:e2e -- --list | 加载 Playwright 配置和用例，核对离线夹具可被测试运行器导入；不运行用例。 |
| npm run test:replay-comparison | 启动本地 Vite 和 Chrome，比较合成 YRP（YGOPro 录像）的内核与浏览器牌面。不需要外部决斗服务器，需要本地端口。 |
| npm run build 后执行 npm run check:build | 用实际产物检查首页 HTML、静态导入图、SQLite 的 WebAssembly 地址模块和 1103 卡库。 |

TSRS 与 TypeScript 5.9 使用同一个 tsconfig.json，检查应用、Agent、Worker、测试、脚本和构建配置。保留 TypeScript 严格模式，新增覆盖返回路径和类继承的检查。npx tsrs --version 显示的是底层 TypeScript 7.1.2 和 TSRS 7.1.0 两个版本号。标准模式用于门禁；可用 npx tsrs --noEmit --fast 做本地对照。tsrs-lint 是 Oxlint 的类型感知后端，现有依赖未包含 Oxlint，ESLint 的项目服务负责类型感知 Lint。

ESLint 禁止丢弃决斗处理器的 Promise；独立音效和可被替换的选择请求需要明确处理异常。浏览器测试从 tests/e2e/offline.ts 导入 test。专用 mock 优先，未匹配的外部 HTTP 请求和 WebSocket 由统一夹具拦截；卡号变更目录从仓库夹具读取。自行创建浏览器上下文时使用 newOfflineContext。tests/e2e/live 下的联机测试继续使用原生 Playwright 夹具。

构建验证使用 Rollup 输出的模块图和 dist/index.html，而不是仅按 chunk 名称判断。CI 验证结束后排除 .ci-build-graph.json，再上传 dist。要离线构建，可用 NEOS_REPLAY_SCRIPT_ARCHIVE 指向本地已准备的 MyCard 录像脚本压缩包。SQLite 引擎、PixiJS、本地录像内核及 1103 数据库留在惰性路径。保留 Vite 的 540 kB 单个 chunk 提示线，以容纳目前约 525 kB 的独立 PixiJS 资源；首屏的惰性依赖始终会失败，无论 chunk 体积。Browserslist 使用锁文件中的数据，不在构建中提示联网更新。

如需新增守卫，在 [负例与正例测试](../tests/unit/ci-guardrails.test.mjs) 或 [Lint 与类型自检](../tests/unit/ci-lint-contracts.test.mjs) 放入最小触发片段，并更新 [历史样本映射](ci-regressions.md)。不要用固定行号或业务局部变量名匹配源码。Node 单测在独立进程里用内存存储替代浏览器存储，关闭 Node 的实验 Web Storage；单测和录像比较只屏蔽混合模块项目的 MODULE_TYPELESS_PACKAGE_JSON 提示，保留其他进程警告。

本次在 macOS arm64、Node.js 26.8.2 与工作树已安装依赖下，TSRS 标准模式耗时 0.43 秒、快速模式 0.51 秒、TypeScript 5.9.3 耗时 8.06 秒。对相同文件范围，ESLint 关闭项目服务和五条类型感知规则耗时 12.77 秒，完整 Lint 门禁耗时 21.86 秒。语义不变量 0.37 秒，产物验证 0.17 秒。这些是本机单次墙钟耗时；持续集成使用 Node.js 24。
