# CI 历史故障样本与防护映射

以 91662650 为盘点边界，索引最近 300 条主题以 fix 开头的提交，以及 494b88a0..91662650 的全部 232 条提交。按提交号去重后有 373 条。对照合并差异、修复代码和测试选出以下 60 个代表性样本，每条只计一种可定位的触发条件。本表不是全部 373 条提交的故障率统计。

新增守卫以对应机制的合成负例和正例验证；已有快速测试以对应该触发条件的行为断言为证据。覆盖率按样本计算，没有把每个旧提交完整地逆向应用，也不把一次合并里的其他变更视为已覆盖。例如，异步规则能拦截漏写 await，但哪个会话应当有效仍需由会话切换测试断言。

另用 Git 中的原始源码验证了三个静态样本：614b095c 的父版本画廊宽度、19df7f37 的父版本金色面板边缘，以及 91662650 第一父版本的卡号列表键。守卫检出了三者；宽视口修复与合并后的复合键通过相同规则。

| 分类 | 样本 | 已接入并验证 | 未计入 |
| --- | ---: | ---: | ---: |
| 静态与产物 | 9 | 9 | 0 |
| 协议、牌面与回放 | 13 | 13 | 0 |
| 会话、草稿与异步 | 10 | 10 | 0 |
| 卡库与资源下载 | 14 | 14 | 0 |
| 房间、卡池与语言 | 10 | 10 | 0 |
| 浏览器与系统长尾 | 4 | 0 | 4 |
| 总计 | 60 | 56（93.33%） | 4 |

| 提交与分类 | 拦截层 | 触发条件与证据 |
| --- | --- | --- |
| [31b266d2](https://github.com/DarkNeos/neos-ts/commit/31b266d2) · 静态与产物 | TSRS / Lint | 抽牌、移动和变表示原地修改位置会跳过 Valtio；原地赋值触发只读错误，启用全局 PixiJS 定时器也会被拒绝。 [检查](../tests/unit/ci-lint-contracts.test.mjs) |
| [c1375323](https://github.com/DarkNeos/neos-ts/commit/c1375323) · 静态与产物 | Lint / 构建 | Service 反向静态加载 UI 组件；负例重导出 UI 值，正例使用类型导入与惰性引擎导入。 [检查](../tests/unit/ci-lint-contracts.test.mjs) |
| [916c84af](https://github.com/DarkNeos/neos-ts/commit/916c84af) · 静态与产物 | 静态守卫 | 大厅或决斗路由漏掉预热，使首包等待运行时冷加载；负例删除惰性路由预热包装。 [检查](../tests/unit/ci-guardrails.test.mjs) |
| [91662650](https://github.com/DarkNeos/neos-ts/commit/91662650) · 静态与产物 | Lint | 合并为 CardResults 恢复了槽位键；负例重现只用卡号作为 DeckCard 列表键。 [检查](../tests/unit/ci-lint-contracts.test.mjs) |
| [0cc535ef](https://github.com/DarkNeos/neos-ts/commit/0cc535ef) · 静态与产物 | Lint / 单测 | 跨组件卡图绕过共享注册表会重复请求；单测锁定跨域设置及同一 Image 复用。 [检查](../tests/unit/card-image-registry.test.ts) |
| [614b095c](https://github.com/DarkNeos/neos-ts/commit/614b095c) · 静态与产物 | 静态守卫 | 宽视口画廊依赖鼠标设备标记；负例复现嵌套选择器和宽度声明。 [检查](../tests/unit/ci-guardrails.test.mjs) |
| [19df7f37](https://github.com/DarkNeos/neos-ts/commit/19df7f37) · 静态与产物 | 静态守卫 | 组卡框和面板上的装饰性金色左边框；同一声明规则也覆盖 PR #166 的 baked 样式。 [检查](../tests/unit/ci-guardrails.test.mjs) |
| [5a679412](https://github.com/DarkNeos/neos-ts/commit/5a679412) · 静态与产物 | 构建契约 | 1103 数据库需要独立产物；负例令数据库缺失或被首屏入口引用。 [检查](../tests/unit/ci-guardrails.test.mjs) |
| [e14dc34a](https://github.com/DarkNeos/neos-ts/commit/e14dc34a) · 静态与产物 | 单测 | 通用守备也使用横置投影；测试覆盖各朝向锚点与旋转。 [检查](../tests/unit/pixi-projection.test.ts) |
| [497d2e6a](https://github.com/DarkNeos/neos-ts/commit/497d2e6a) · 协议、牌面与回放 | 单测 | 双打换人后录像姓名跟随当前队友；覆盖首次和交换后的名字编码。 [检查](../tests/unit/ygopro-codecs.test.ts) |
| [22469b9b](https://github.com/DarkNeos/neos-ts/commit/22469b9b) · 协议、牌面与回放 | 单测 | 确认卡组顶之前的同槽移动必须保留位置，随后给出正确公开卡号。 [检查](../tests/unit/ygopro-codecs.test.ts) |
| [976efae9](https://github.com/DarkNeos/neos-ts/commit/976efae9) · 协议、牌面与回放 | 单测 | 本地回放洗切盖卡后要重新解码查询；定位不能沿用先前结果。 [检查](../tests/unit/replay-released-cards.test.ts) |
| [2f2c7e40](https://github.com/DarkNeos/neos-ts/commit/2f2c7e40) · 协议、牌面与回放 | 单测 | 录像与联机适配器按同一洗切地址检查卡号转换候选。 [检查](../tests/unit/replay-released-cards.test.ts) |
| [3fdbebdc](https://github.com/DarkNeos/neos-ts/commit/3fdbebdc) · 协议、牌面与回放 | 录像比较 | 移动后仍保留宣言地址；比较字段不依赖攻击图层可见性。 [检查](../tests/fixtures/yrp-comparison/compare.test.mjs) |
| [f418acd3](https://github.com/DarkNeos/neos-ts/commit/f418acd3) · 协议、牌面与回放 | 录像比较 | 致死伤害后的负生命值在 Store 与渲染快照中分别跟内核比较。 [检查](../tests/fixtures/yrp-comparison/compare.test.mjs) |
| [57b728c3](https://github.com/DarkNeos/neos-ts/commit/57b728c3) · 协议、牌面与回放 | 录像比较 | 终局中断连锁时清空比较用连锁，同时保持原始场地查询。 [检查](../tests/fixtures/yrp-comparison/compare.test.mjs) |
| [66669e3b](https://github.com/DarkNeos/neos-ts/commit/66669e3b) · 协议、牌面与回放 | 单测 | 玩家未收到读秒时不能把房间时限显示为他的剩余时间。 [检查](../tests/unit/duel-player-timer.test.ts) |
| [d43df2c0](https://github.com/DarkNeos/neos-ts/commit/d43df2c0) · 协议、牌面与回放 | 单测 | 收到结果包关闭等待输入的提示，但不打断生命值或战斗演出。 [检查](../tests/unit/duel-dialogs.test.ts) |
| [5a4c66d0](https://github.com/DarkNeos/neos-ts/commit/5a4c66d0) · 协议、牌面与回放 | 单测 | 已替换或断线的请求、旧选择入口不能继续回应。 [检查](../tests/unit/shared-duel-actions.test.ts) |
| [16585650](https://github.com/DarkNeos/neos-ts/commit/16585650) · 协议、牌面与回放 | 单测 | 成功回应同步触发清理后，旧请求仍以已提交结算。 [检查](../tests/unit/duel-choice.test.ts) |
| [195f6358](https://github.com/DarkNeos/neos-ts/commit/195f6358) · 协议、牌面与回放 | 单测 | 回应期间创建新请求时，旧请求结束不能关闭新请求。 [检查](../tests/unit/duel-choice.test.ts) |
| [a522183b](https://github.com/DarkNeos/neos-ts/commit/a522183b) · 会话、草稿与异步 | 单测 | 提交抛错也要释放原请求等待，且不能记录成功。 [检查](../tests/unit/duel-choice.test.ts) |
| [ef7aece5](https://github.com/DarkNeos/neos-ts/commit/ef7aece5) · 会话、草稿与异步 | 单测 | 上一轮释放未用卡组编号后，本会话再次扫描待上传记录。 [检查](../tests/unit/local-deck-sync.test.ts) |
| [78e975fa](https://github.com/DarkNeos/neos-ts/commit/78e975fa) · 会话、草稿与异步 | 单测 | 列表刷新与保留编号交错；在创建私有卡组前识别编号冲突。 [检查](../tests/unit/personal-cloud-decks.test.ts) |
| [a80f6b28](https://github.com/DarkNeos/neos-ts/commit/a80f6b28) · 会话、草稿与异步 | 单测 | 待写卡组变化或编号被占用后不授权旧更新。 [检查](../tests/unit/local-deck-sync.test.ts) |
| [562a220c](https://github.com/DarkNeos/neos-ts/commit/562a220c) · 会话、草稿与异步 | 单测 | 不确定的旧写入安排版本修复，并通知其他已登录标签页。 [检查](../tests/unit/local-deck-sync.test.ts) |
| [468c06ec](https://github.com/DarkNeos/neos-ts/commit/468c06ec) · 会话、草稿与异步 | 单测 | 在分配卡组编号期间换账号，不能落盘旧账号的工作。 [检查](../tests/unit/local-deck-sync.test.ts) |
| [02f0a152](https://github.com/DarkNeos/neos-ts/commit/02f0a152) · 会话、草稿与异步 | 单测 | 上传结果丢失后重查状态，不能复用已公开的卡组编号。 [检查](../tests/unit/personal-cloud-decks.test.ts) |
| [5baefdf2](https://github.com/DarkNeos/neos-ts/commit/5baefdf2) · 会话、草稿与异步 | 单测 | 旧决斗重连通知不能当作新房间；只有入房前的有效通知可触发。 [检查](../tests/unit/rematch.test.ts) |
| [dec7fcad](https://github.com/DarkNeos/neos-ts/commit/dec7fcad) · 会话、草稿与异步 | 单测 | 重连许可绑定一次断线；快照需核对席位、回合和阶段。 [检查](../tests/unit/duel-resume.test.ts) |
| [36019546](https://github.com/DarkNeos/neos-ts/commit/36019546) · 会话、草稿与异步 | 单测 | 练习、训练和电脑对手可授权 Agent；在线匹配和未验证来源不授予。 [检查](../tests/unit/duel-agent.test.ts) |
| [3b8359f4](https://github.com/DarkNeos/neos-ts/commit/3b8359f4) · 卡库与资源下载 | 单测 | 原源分段偏移错误时，安全镜像可以完成请求。 [检查](../tests/unit/card-resource.test.ts) |
| [9d4043c0](https://github.com/DarkNeos/neos-ts/commit/9d4043c0) · 卡库与资源下载 | 单测 | 镜像响应头挂起时，按预算回原源做最后一次请求。 [检查](../tests/unit/card-resource.test.ts) |
| [b59a8835](https://github.com/DarkNeos/neos-ts/commit/b59a8835) · 卡库与资源下载 | 单测 | 在 URL 规范化前拒绝不合法的镜像源。 [检查](../tests/unit/card-resource.test.ts) |
| [97734f1f](https://github.com/DarkNeos/neos-ts/commit/97734f1f) · 卡库与资源下载 | 单测 | 慢版本检查给镜像保留时间；不无限重试异常分段。 [检查](../tests/unit/card-resource.test.ts) |
| [9ee7604e](https://github.com/DarkNeos/neos-ts/commit/9ee7604e) · 卡库与资源下载 | 单测 | 无备用镜像的卡库配置也不能接受部分响应。 [检查](../tests/unit/card-resource.test.ts) |
| [3057828b](https://github.com/DarkNeos/neos-ts/commit/3057828b) · 卡库与资源下载 | 单测 / 静态守卫 | 按当前环境选择镜像映射，保持请求路径及查询参数。 [检查](../tests/unit/card-resource.test.ts) |
| [b166db52](https://github.com/DarkNeos/neos-ts/commit/b166db52) · 卡库与资源下载 | 单测 | 退回单源整包时，部分响应不写缓存。 [检查](../tests/unit/card-resource.test.ts) |
| [6ef22305](https://github.com/DarkNeos/neos-ts/commit/6ef22305) · 卡库与资源下载 | 单测 | 等待响应体之前拒绝不可用的分段响应头。 [检查](../tests/unit/card-resource.test.ts) |
| [feb9c127](https://github.com/DarkNeos/neos-ts/commit/feb9c127) · 卡库与资源下载 | 单测 | 终止不合格响应的流；挂起的错误正文不能截断重试。 [检查](../tests/unit/card-resource.test.ts) |
| [d8db0160](https://github.com/DarkNeos/neos-ts/commit/d8db0160) · 卡库与资源下载 | 单测 | 提前返回的部分响应不能抢赢完整下载。 [检查](../tests/unit/card-resource.test.ts) |
| [698b4c66](https://github.com/DarkNeos/neos-ts/commit/698b4c66) · 卡库与资源下载 | 单测 | 试用镜像期间不终止仍可完成的原源请求。 [检查](../tests/unit/card-resource.test.ts) |
| [269047b9](https://github.com/DarkNeos/neos-ts/commit/269047b9) · 卡库与资源下载 | 单测 | 不同版本或没有匹配强实体标签的字节段不能拼接。 [检查](../tests/unit/card-resource.test.ts) |
| [ca5d748f](https://github.com/DarkNeos/neos-ts/commit/ca5d748f) · 卡库与资源下载 | 单测 | 过期卡库请求不能晚于新请求写缓存。 [检查](../tests/unit/sqlite-init.test.ts) |
| [a10808ab](https://github.com/DarkNeos/neos-ts/commit/a10808ab) · 卡库与资源下载 | 单测 | 发起整包恢复时，保留原 URL 上的查询参数。 [检查](../tests/unit/resource-cache.test.ts) |
| [b2955d59](https://github.com/DarkNeos/neos-ts/commit/b2955d59) · 房间、卡池与语言 | 单测 | 408 卡池拒绝错列、空表和夹有非法卡号的表。 [检查](../tests/unit/deck-pool.test.ts) |
| [fbf65b38](https://github.com/DarkNeos/neos-ts/commit/fbf65b38) · 房间、卡池与语言 | 单测 | 普通房间随附卡组与允许的配置和卡目对应。 [检查](../tests/unit/room-starter-decks.test.ts) |
| [f4cb60ea](https://github.com/DarkNeos/neos-ts/commit/f4cb60ea) · 房间、卡池与语言 | 单测 | 日语客户端选择日语卡片文本及英语卡图。 [检查](../tests/unit/language.test.ts) |
| [f913dac4](https://github.com/DarkNeos/neos-ts/commit/f913dac4) · 房间、卡池与语言 | 单测 | 默认房名缩短后仍符合服务器密码的单位上限。 [检查](../tests/unit/room-code.test.ts) |
| [5291302e](https://github.com/DarkNeos/neos-ts/commit/5291302e) · 房间、卡池与语言 | 单测 | 各房间设置序列化为规定顺序的短码。 [检查](../tests/unit/room-code.test.ts) |
| [703bcc8b](https://github.com/DarkNeos/neos-ts/commit/703bcc8b) · 房间、卡池与语言 | 单测 | 缓存的电脑对手菜单必须由合法第一页确认。 [检查](../tests/unit/room-ai.test.ts) |
| [ae646a4e](https://github.com/DarkNeos/neos-ts/commit/ae646a4e) · 房间、卡池与语言 | 单测 | 截断的分隔符不能让其他字符串被解析成命令。 [检查](../tests/unit/room-ai.test.ts) |
| [4a6316f4](https://github.com/DarkNeos/neos-ts/commit/4a6316f4) · 房间、卡池与语言 | 单测 | 同名对手必须用明确卡组编号消除歧义。 [检查](../tests/unit/room-ai.test.ts) |
| [744f4bf2](https://github.com/DarkNeos/neos-ts/commit/744f4bf2) · 房间、卡池与语言 | 单测 | 跨页重叠且标题截断时保留先前菜单选项。 [检查](../tests/unit/room-ai.test.ts) |
| [9fcdcbbb](https://github.com/DarkNeos/neos-ts/commit/9fcdcbbb) · 房间、卡池与语言 | 单测 | 相同的截断标题不能选择错误对手。 [检查](../tests/unit/room-ai.test.ts) |
| [31b06fba](https://github.com/DarkNeos/neos-ts/commit/31b06fba) · 浏览器与系统长尾 | 未计入 | 需要浏览器解析 HTML 根级属性；纯文本卡池单测未覆盖。 [检查](../tests/e2e/deck-1103.spec.ts) |
| [b1a8fe28](https://github.com/DarkNeos/neos-ts/commit/b1a8fe28) · 浏览器与系统长尾 | 未计入 | 全页卡池筛选与卡组广场例外需要浏览器串联交互。 [检查](../tests/e2e/deck-1103.spec.ts) |
| [d3a084e8](https://github.com/DarkNeos/neos-ts/commit/d3a084e8) · 浏览器与系统长尾 | 未计入 | 软件键盘改变 Safari 可视区域和几何，快速门禁未复现。 [检查](../tests/e2e/deck-tour-first-visit.spec.ts) |
| [e224bc39](https://github.com/DarkNeos/neos-ts/commit/e224bc39) · 浏览器与系统长尾 | 未计入 | 强制配色下场地标记的可读性需要浏览器验证。 [检查](../tests/e2e/field-interaction.spec.ts) |
| [8dd19331](https://github.com/DarkNeos/neos-ts/commit/8dd19331) · 协议、牌面与回放 | 录像比较 | 额外卡组洗切后的内核查询与真实 Chrome 牌面重建（兼容 DOM 与 PixiStage WebGL 锚点正反面投影）逐帧对比零差异通过。 [检查](../tests/fixtures/yrp-comparison/compare.test.mjs) |
