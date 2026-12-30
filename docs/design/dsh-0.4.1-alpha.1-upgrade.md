# DSH 0.4.1-alpha.1 升级设计与验收计划

2026-12-30 · 设计定稿 · 项目基点 `7c7dc3d` · 尚未实施

机器人当前配置已选用 ptc 时，目标是让用户在已授权 IM 入口执行一次 `/new` 后，能在原角色和工作区使用 PTC，既有工作仍能追踪，结果只回到可核实的原入口。助手只维护一份 PTC 定制。版本变更不包含部署、发布、修改实例配置或迁移用户数据的授权。

## 已确认的升级原则与范围

- Q1 复核本次升级涉及的自研功能。按同一用户场景对照 DSH，等价覆盖后处理存量工作并移除重复实现，部分覆盖只保留缺口。与本次无关的重构不纳入。
- Q3 保留用户数据和未完成工作，允许通过 /new 换用 PTC。旧配置只做必要兼容或明确迁移，迁移实例数据需另行授权。
- Q4 保留已明确的助手身份、权限边界、原入口交互和可靠交付要求。优先用宿主配置及公开接口满足，其他行为跟随上游默认值。
- Q2.1 普通 Web 完全沿用 DSH 的模式设置与可见性。
- Q2.2 按 Q9.1 在程序升级事务提交后，经单独授权通过原生接口一次性将已有机器人 dispatch 中的 standard 迁为 ptc。其他模式及没有 dispatch 的机器人保持原样。新机器人沿用上游配置流程，Web 不自动填入全局默认模式。
- Q2.3 无参数 /new 按机器人当前配置新建，不继承旧会话模式。机器人后续主动修改的配置继续生效。
- Q2.4 保留 IM /preset 查询和切换，切换受 DSH 传统模式开关及会话状态约束。

### Q2.3 角色退出预设选择（已确认）

见 [ADR 0001](../adr/0001-session-mode-ownership.md)。退役角色配置中的 preset 和 presetLocked，取代此前统一写入 ptc 或按旧锁阻断升级的提议。此决定尚未实施。

[角色编辑器](../../packages/assistant-startup/client.js#L348)给新增角色预填 standard，选「沿用 DSH 预设」则保存时省略该字段。[内置 default](../../packages/assistant-roles/src/agent-routing.js#L18)本身没有固定预设。[配置合成](../../packages/assistant-roles/src/agent-settings.js#L40)在已有用户角色表时整表优先，否则使用部署配置。不能为了换预设给未启用角色的实例创建覆盖表，也不能把部署默认值整表固化成用户配置。

- 部署配置与用户配置均兼容读取旧字段，忽略其语义，不创建覆盖表，不要求升级前逐个修改。只保存现有配置中的其他字段，不批量改写实例。验证升级后编辑角色再回退时，原配置可恢复。
- 移除 Web 角色预设与锁定控件、角色保存对预设目录的依赖、IM 角色锁判断和角色切换时的强制选模。Web 创建角色会话和后台委派不再从角色传入预设。保留模型、推理强度、人格、工作区、固定入口与授权校验。
- 区分角色配置和会话实际模式。保留 IM composition、工作区会话快照、调度执行目标中的真实预设及宿主锁定。核对旧角色带锁、不带锁、未指定和自定义四种情况。移除角色字段不会自动解决 /new 继承旧模式的问题。

### Q2.3.2 历史恢复优先沿用 DSH

按[上游兼容规则](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/docs/upgrade-guide/v0.4.1-alpha.1/session-modes/guide.zh.md)恢复，不重写历史 ID，不为旧模式另建映射表，不用新角色默认值强制改变旧会话。上游能恢复的会话仍须通过本项目原入口、角色、工作区、权限和忙碌状态核验。无法加载时保留历史和绑定，明确报告失败，不用换新冒充恢复。

[现行角色策略](../notes/native-im-routing.md)的 presetLocked 限制角色使用哪些预设。DSH 的 agent-preset/locked 保护已开始工作的单个会话。两者用途不同。退役前者，保留后者。升级说明应明确原角色不再限制新建、切换或接回时的模式。

重点核验冷恢复差异。上游 packages/experimental/im/src/hosting.ts 第 91～105 行按 IM composition 挂载，packages/api/session-controller/src/agent.ts 第 300～319 行按会话投影恢复。以宿主解析后的有效模式对比 IM 记录、已提交投影和实际挂载，区分别名、未记录和真实冲突。出现真实冲突时报告并保留原数据，不用角色默认值覆盖。此项为源码推断，待隔离复核。

验收用例为原角色配置锁定 standard 的实例升级且机器人完成 ptc 迁移后，旧会话仍可按宿主规则续聊，/new 使用 ptc，/resume 在原作用域内接回旧 ID，冷启动后实际模式与恢复记录一致。另测上游无法加载的自定义模式、同名自定义 cordis 和不同作用域。对宿主未覆盖的实际失败单独记录缺口。

## 审定结论

**设计已定稿，尚未实施。** 助手只定制 PTC，历史会话沿用 DSH 兼容机制。保留编码代理身份、实例人格和角色人格。调度、权限、模式切换及插件管理沿用宿主能力，助手补齐原入口交互和可靠投递的缺口。程序升级与机器人配置迁移分开执行，详见第 5 节。

### 实施时需处理的六项问题

| 所属步骤 | 问题或风险 | 处理要求 |
|---|---|---|
| D · A1 | 机器人迁移后，普通消息可能触发换新 | 仅对有迁移记录的模式差异保持原绑定，用户主动修改配置仍按正常规则处理 |
| D · A1 | 一次 /new 可能创建两个 PTC 会话，并跳过原会话忙碌检查 | 首次选择前识别迁移，检查原会话，成功只换新一次，失败保留原绑定 |
| C · A2 | PTC 内调用 schedule_create 可能遗漏 IM 来源 | 关联内部调用与原触发消息，保存可核实的来源，禁止猜测投递目标 |
| C · A2 | 程序内主动发送后，终稿可能重复投递 | 按实际发送结果决定终稿处理，部分送达或结果未知时不自动重放 |
| D · A3 | 普通问题超时转入 continued 后，旧按钮无法继续回答 | 原入口按钮与 /answer 共用宿主答复机制，已失效时明确反馈，审批不接受迟答 |
| D · A3 | 助手误读问题投影，影响待答判断和显式空闲换新 | 读取 `values.userQuestions.active`，区分未加载和已失效，同步修正测试替身 |

### 实施验收条件

| 编号 | 放行条件 | 未通过时的处置 |
|---|---|---|
| A1 | 机器人当前配置为 ptc 时，旧 standard 冷启与已加载两种状态下，空闲且已授权的原入口一次 /new 只产生一个有效 PTC 新会话，重启后仍挂载 ptc | 保留旧绑定，定位旧 Agent 加载、命令回执或新会话恢复失败点，不绕过宿主命令策略 |
| A2 | 实际目标管线能把程序内调用唯一关联到原回合，取得可核实的任务来源和发送结果，取消后不误补发 | 暂停默认切换，保留未知结果供核对，不能通过重复执行任务获取证据 |
| A3 | 验证 timed/60、PTC 先取消和审批。正常转入 continued 后原入口按钮和命令均可回答，同一问题只接受一次，失效有反馈 | 若宿主预算不能满足原承诺，先审定变化后的交互行为 |
| A4 | 新旧模式的实际工具、身份和入口限制可核验，旧任务保留原有显式限制，插件管理按 Q6.1 执行 | 对受影响配置阻断升级并报告，不静默禁用限制或迁移数据 |
| B1 | 旧 CLI 能接收新包，候选实际装配可核实，源树、安装及复用运行时结果一致 | 不发布，保留原有固定路径和校验约束 |
| E1 | C、D 的用户场景及切换失败、数据回读、回退通过定向验证 | 不宣称兼容或自动回滚安全 |

A1～A4 是验收编号，随第 6 节对应改动验收。已有隔离记录仅说明当时的样例结果和局限，不要求在设计阶段补跑。实施时复用已有证据，对受影响路径补充定向验证。默认切换前核对 A1～A4，发布前核对 B1 和 E1。

## 1. 基线与判断依据

按[原始工作场景](../archive/upstream-alignment.md)、[当前架构](native-im-architecture.md)、[等价核对](native-im-parity.md)和[现有待办](backlog.md)评估。历史设备配对、双 Profile、Web 任意根会话接管、无损跨进程交接均不重新引入。原有无头机 Telegram 验收、旧实例接管与恢复专项仍单独跟踪。

本次核对本地 `../deepseek-harness` 的 [rc.1 到 alpha.1 差异](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.4.0-rc.1...dsh-v0.4.1-alpha.1)，起点 `a27af8b272`，终点 `c66d095128`。包括 [0.4.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-rc.2/docs/upgrade-guide/v0.4.0-rc.2) 与 [0.4.1-alpha.1](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.1-alpha.1/docs/upgrade-guide/v0.4.1-alpha.1) 升级说明。下文上游路径相对目标标签，项目链接相对本仓库。可用以下命令复核关键差异。

```bash
git -C ../deepseek-harness diff dsh-v0.4.0-rc.1 dsh-v0.4.1-alpha.1 -- packages/bundle/web-app/{package.json,cordis.patch.yml,presets} packages/preset/agent-preset-registry/src
git -C ../deepseek-harness diff dsh-v0.4.0-rc.1 dsh-v0.4.1-alpha.1 -- packages/experimental/{im,im-session-commands,im-connector}/src packages/schedule/{schedule,tool-schedule}/src packages/subagent/subagent/src
```

结论来自标签、当前实现和测试用例阅读。未装目标 npm 包，未验证实例最终配置、平台连接、运行数据和双向回退。下列验收均待执行。

## 2. 当前系统的所有权与边界

| 用户路径 | 谁持有状态，助手补足什么 | 升级必须保持 |
|---|---|---|
| 启动与配置 | [Profile 装配](../../deploy/profile-bundles.mjs)按 base → web-app → 官方 im-bundle → assistant-core-bundle → 可选 assistant-bundle → 用户附加包排列。实例补丁可最后覆盖。[插件目录](../../deploy/plugin-catalog.json)管理槽位 | 只有 assistant 一个 Profile。core 已有身份、原生 IM、角色、记忆和模型回退。full 启用任务、语音和三个自研平台。诊断、一次性和帮助路径不得拉起 Web、机器人和调度。按行 ID 覆盖，config 整段替换 |
| 身份与运行 | [启动器](../../packages/assistant-startup/src/index.js)从实例加载身份并注册 section。[一次性任务](../../packages/assistant-startup/src/once.js)通过 sessionController 建会话。[核心补丁](../../packages/assistant-core-bundle/cordis.patch.yml)清空 personaPrefix、限制 Web 监听、默认关闭 Session Log 上传 | 保留身份优先级、用户显式配置、辅助标题模型、隐私默认值和运行模式。宿主负责重试，助手只按显式配置回退模型 |
| 消息入口 | DSH Connector 持有账号、凭据和连接，DSH IM 管准入、托管会话和发布。飞书与 QQ 使用官方平台，Telegram Bot API、企业微信、Discord 按[平台契约](../notes/channel-extension-contract.md)补协议 | 平台不运行命令、模型或审批。话题保留 parent 和 rootMessageId，平台受理与确认送达分开。原生适配器变化没有消除现有协议差异 |
| 会话与工作区 | [路由](../../packages/assistant-native-im/src/routing.js)按来源、机器人、发送者、聊天、话题、角色、工作区选择托管会话。[角色](../../packages/assistant-roles/src/index.js)记录人格、工作区、模型、预设。Web 可继续同一会话 | 角色不授予权限，切换角色不搬动已有工作区。保留入口限制、话题读工具限制、忙碌时排队/转向/取消、历史可见范围和原生命令回执 |
| 交互与输出 | 宿主负责提问、权限、审批、发布。[终稿输出器](../../packages/assistant-native-im/src/index.js)仅在 assistant-final 且本轮认领和可写条件成立时补充输出。[发布判定](../../packages/assistant-native-im/src/output-publications.js)区分发送结果 | output=none 仍由原生工具发送。Web 独立回合、混合来源、失去授权不代发。已确认不重复，部分或未知不重放正文和文件。进度只展示公开片段和状态 |
| 文件、记忆、语音 | [附件](../../packages/assistant-native-im/src/presented-files.js)固定声明会话和主机、核对版本与内容。[记忆](../../packages/assistant-memory/src/index.js)按受众分区，私聊历史依赖 sessionQuery。语音使用[宿主 speechToText](../../packages/assistant-stt/src/index.js) | 保留单文件 10 MiB 预算、正文与附件分段回执、历史来源过滤、语音失败保留原件。Web 用户搜索索引不能替代 IM 范围核对 |
| 业务委派 | [任务入口](../../packages/assistant-tasks/src/index.js)区分可信 IM 来源和登记过的 Web 父会话。[任务执行](../../packages/assistant-tasks/src/tasks.js)通过 subagents.startActivation 使用 spawn 和 caller，传角色目录、预设及模型 | 保留依赖、取消、重启核对、产物验收和送达状态。子会话尝试主动发布后不得自动二次投递。不能用调度通知的替换规则放宽委派授权 |
| 定时工作 | DSH 负责时间、目标、Inbox 和历史。助手在 [schedule-routes](../../packages/assistant-tasks/src/schedule-routes.js) 保存 schedule-origins.json 与 schedule-results.json，按[来源规则](../../packages/assistant-tasks/src/origin.js)核验 | 任务创建、执行、通知各自有证据。仅 full 默认装配此扩展。Web 创建任务、仅有提醒文本或最近聊天都不能产生发送资格 |
| 运维 | [Rust CLI](rust-operations-cli.md)负责通道、私有运行时、Profile、停服、备份、激活、恢复。IM 维护须走原生管理员和明确确认 | 不连接全局 DSH 拼装运行时，不以重连代替无损交接。实际维护与代码升级分开授权 |

## 3. 升级会改变哪些真实行为

### 3.1 只维护 PTC 快照，原生模式按实际选择装配

[上游模式说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/docs/upgrade-guide/v0.4.1-alpha.1/session-modes/guide.zh.md)及 `packages/preset/agent-preset-registry/src/index.ts` 表明 Web 默认改为 ptc，standard 属于 legacy，minimal 隐藏，内置 cordis 移除，同名自定义定义优先于别名。已保存偏好、部署默认值和显式请求不同。IM 的 `dispatch.agentPreset` 是明确字段，现有[账号示例](../notes/native-im.md)仍写 standard。只改 Web 默认值无法达到目标。

默认仅有 ptc 可供普通 Web 新建时，选择器隐藏。可在「设置 → 会话模式 → 内置 → 高级设置」开启聊天或传统模式。聊天模式还受导入对话、既有选择和显式关闭影响。历史会话能继续加载不代表其模式出现在新建入口。

上游注册器 list() 枚举已注册定义，remoteExportList() 才按 offered() 区分可选和不可选项，聊天模式还经过客户端筛选。[助手角色设置](../../packages/assistant-roles/src/agent-settings-web.js#L68)目前只过滤 broken，[IM 预设命令](../../packages/assistant-native-im/src/commands.js#L215)直接展示 list()。不能用任一列表单独推断用户实际可选范围。验收应分别覆盖默认、用户启用、再次关闭和历史恢复。

当前两个 generated 文件是相同预设的两处产物。运行时由 [core 清单](../../packages/assistant-core-bundle/package.json)加载， [full 清单](../../packages/assistant-bundle/package.json)只加载自己的槽位补丁。计划以目标 `presets/ptc.patch.yml` 生成唯一受管的 `preset-ptc` 覆盖行，保留上游原生历史定义。保留两处 generated/preset-standard.patch.yml 作为旧 CLI 的兼容文件名，文件头明确声明上游 ptc.patch.yml，内容只覆盖 preset-ptc。两份同源，禁止重复注册，详见第 5 节。同步更新生成器的源码、bin、私有运行时定位、行名、包名、来源头和测试。

- 原样保留上游 PTC 的 persona。升级时移除[生成器](../../deploy/gen-preset.mjs#L528)删除 persona 的逻辑及禁止其存在的断言，改为核对该行与目标上游一致。同步更新产物说明和定向测试。唯一受管差异为 tool-ask-user 的 mode: timed 和 timeout: 60（秒）。Q6.1 C 已确认，取消生成器强制关闭 tool-plugin-manager 的改写和断言。
- 保留 PTC 的 tool-plugin-market 上游条件，不主动装配可选市场 Bundle。详见第 3.9 节。
- 保留 PTC 注册器、tool-cordis、调度、技能、目标、文件交付等目标声明。tool-cordis 与已删除的 preset-cordis 分属不同层。新增 tool-cua 的 PTC 暴露名是 cua，保留宿主开关和权限，不主动接入桌面。
- 按 core/full、额外 Bundle、最后实例补丁逐层核对。预检报告陈旧 preset-cordis 覆盖、同名自定义、旧插件列表、实际默认值和权限差异。静态表达式无法判定的项目交由隔离宿主验证。不得清空实例补丁或整体替换账号。

#### 单项配置与发布快照

本次只维护 tool-ask-user 的 timed 配置差异，默认前台等待 60 秒，按 3.4 验证。上游 [AgentPreset](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/preset/agent-preset/src/index.ts#L23) 要求 config.id 和 config.plugins。[补丁函数](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/vendor/include/src/patch.ts#L119)只递归登记 group 的数组配置，覆盖 config 时整段赋值。

使用目标标签 ptc.patch.yml 和 applyPatches 在内存验证。直接覆盖 tool-ask-user 会告警找不到该行，原 29 项不变。只向 preset-ptc 提供单项 plugins 会丢失 config.id 且仅剩 1 项。保留完整 config 并改写该工具配置，结果仍为 ptc、29 项且 mode 为 timed。仅验证补丁合成，未启动宿主或执行表达式。29 是本次观测值，不作为未来版本固定数量。

沿用生成器从目标版本提取完整配置，以 preset-ptc 覆盖已有行，不重复 insert。验证移除允许的提问配置差异后，预设其余字段、插件顺序和表达式与来源一致。保留第 5 节发布契约，实例最后覆盖仍需核对。若未来默认支持等价延迟回答或公开局部补丁，再评估退役快照。

### 3.2 从旧聊天执行 /new

当前 [select 与命令处理](../../packages/assistant-native-im/src/routing.js#L240) 在兼容时继承已挂载预设，之后才回退到角色和 dispatch。命令先选择记录、再转发。上游 `packages/experimental/im-session-commands/src/commands.ts:317` 先打开旧 Agent，再执行 assistant-new。冷启动由 `packages/experimental/im/src/hosting.ts` 挂载 composition.agentPreset 并应用 restrict。删除旧定义可能让命令根本进不了助手处理器。

| 情况 | 计划行为和验证 |
|---|---|
| 旧 standard 会话，机器人已迁为 ptc | 按机器人当前配置新建，跳过旧预设继承。检查试建 Agent 实际挂载及授权后切换，回复报告实际模式。旧 ID、历史、未完成工作保留。首次命令、旧会话已加载、冷启动分别验证 |
| 新入口、/clear、显式启用的闲置换新、切换至尚无会话的角色 | 共用助手新建规则。复用已有会话和 /resume 仍走原校验。忙碌时拒绝手动换新，自动换新失败按原规则保留可用的旧路径。不要为同一条首次 /new 留下两个可用新会话 |
| 旧角色预设与历史会话不同 | 按 Q2.3.2 分开处理默认值和历史恢复。核对[角色创建](../../packages/assistant-roles/src/agent-routing.js)、复用、/new、/preset、/resume 的额外约束。不将现有自定义 cordis 当作内置别名 |
| /new 带非 PTC 参数、/preset、Web 角色设置、委派、一次性执行 | 角色不再参与模式选择。IM 显式选择统一执行 Q2.4，普通 Web 沿用上游，委派和一次性执行分别核对宿主契约 |
| 旧 Agent 缺定义或无法加载 | 给出可定位的预检结果，保留旧绑定。验证原生命令是否能到达，不能用绕过准入的自建指令处理器兜底 |

**机器人迁移只执行一次。** 授权执行前预览差异并备份，核对原生写入、失败恢复和回滚。不得在每次启动时覆盖用户设置。dispatch.agentPreset 参与 sourcePolicy，影响复用、回执范围及 Telegram 私聊话题跨入口接回。普通 /sessions 的 visible() 不直接比较 sourcePolicy，它核对入口、scopeKey、角色、目录和工具限制。投递 scopeKey 则包含聊天、话题、发送者、角色和目录，不含预设。两个判断用途不同。验证 /sessions、/resume、同话题通知、跨角色和跨工作区隔离时分别覆盖。历史 standard 即使可以加载也可能缺原有身份和工具限制，旧会话续聊、历史任务恢复须核对有效工具和身份，不能仅凭成功加载放行。

旧 standard 可能重新加载上游 persona 和随 profileContext 启用的 tool-plugin-manager，且默认 ask-user 变为非助手配置。A4 必须比较 rc.1 有效配置、目标历史恢复及新 PTC 三者。先核验宿主公开的限制机制能否在保持命令加载的同时保留身份和限制。Q6.1 已接受原生管理工具恢复可见，不能据此提高会话权限或撤销用户限制。也不能只把旧会话设为只读就假定不影响调度。

**Q2.4 在 IM 中切换预设。** /preset 始终报告当前实际模式。传统模式未开启或只有一个有效选项时提示无法切换。列表与按 ID 提交时均重新读取 DSH 的模式清单和 legacyEnabled，排除不可用及损坏项，禁止直接输入隐藏 ID 绕过开关。无法确认时保留查询、拒绝切换。历史会话恢复不受新选限制。Q2.4.1 已确认方案 B。仅在 legacyEnabled 为真时允许切换，候选取宿主 presets 中的 ptc 及 legacyIds 标记的传统模式，排除 broken 项。不开辟聊天或其他自定义模式入口，不把仅在 unavailable 或 legacyIds 中出现的别名当作选项。机器人默认配置、其他会话和既有定时任务不随切换改变。

仅允许空闲且未开始首轮的会话按宿主规则切换。已锁定时提示先 /new，切换只作用于当前会话。验证单选、开启、列出后关闭、直接输入隐藏 ID、历史恢复和重启。任何显式指定模式的新建入口均应在替换旧绑定前校验。

当前 [预设命令](../../packages/assistant-native-im/src/commands.js#L233)切换后会刷新会话并同步 IM composition。保留 generation、入口和触发消息复核，验收同时核对实际挂载、持久化投影与重启后 composition。首次 /new 先选择命令所需的记录，避免在宿主授权前直接创建或切换工作目标，重复消息应沿用宿主回执。

### 3.3 PTC 嵌套工具改变了助手观察到的事件

这是切换执行模式暴露的既有差异。两个版本中核心工具管线已有 PTC。目标 [PTC 注册器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/core/tool-registry-ptc/src/index.ts)只向模型提供程序入口。普通批次由 `packages/core/tools/src/batch.ts` 写 tool/call 和 tool/result。程序内调用由 [ptc.ts](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/core/tool-registry-ptc/src/ptc.ts#L588) 写 tool/ptc-dispatch-start 和 tool/ptc-dispatch，携带 rootCallId、parentCallId、subCallId、name，缺少顶层 turn。日志内容允许被替换为预览。只给现有监听器增加两个名称会漏掉回合关联和真实回执。

| 现有消费者 | 当前假设 | 需要验证的结果 |
|---|---|---|
| [终稿入口](../../packages/assistant-native-im/src/index.js#L219)与 output-publications | 无 turn 会提前返回。用直接调用 ID 和单块 JSON 判断 im_send、im_reply、im_send_file | 程序内发送后不重复正文或附件，失败、部分、未知和多次混合结果保持既有判定 |
| [调度来源](../../packages/assistant-tasks/src/schedule-routes.js#L401) | 以 schedule_create 调用 ID 匹配结果，并记录主动发送 | PTC 创建成功后仍捕获真实 IM 触发者。调度回合主动发送后不二次补发 |
| [委派子任务](../../packages/assistant-tasks/src/tasks.js#L91) | 看到发送尝试即持久化 unknown | 取消、超时、未拿到结果也不能误判为从未发送 |
| [迟到答复](../../packages/assistant-native-im/src/late-question-delivery.js#L73) | 看到发送尝试标记混合回合 | 已主动回复时不再回传迟到答复终稿 |

先用原生 PTC 和实际 Profile 分别验证上表，逐项记录可直接沿用、配置即可满足、仍有缺口三种结论。若原生已能满足某项验收，收缩对应助手逻辑，保留旧会话仍依赖的路径。不预设新增公共模块或改造全部消费者。

- IM 发送、操作回执和相同 operationId 的重试由 DSH 负责（上游 packages/experimental/im/src/tools.ts、send.ts）。核对主动发送和终稿是否属于同一操作。仅在宿主没有处理跨操作重复时保留助手判断，部分送达或结果未知不自动重放。
- 调度创建和执行由 DSH 负责。上游 schedule/changed 无参数，单凭该事件不能确定创建者。先核对原生任务、触发记录和通知能否唯一确定原 IM 入口，再补足缺失关联。委派验收、迟到答复仅核对原入口和是否已发送。
- 确需判断内层调用时，优先用原生 [tools/result](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/core/tools/src/events.ts#L42) 的 exec 和结构化结果，验证直接与嵌套调用覆盖。只有缺少尝试或回合信息时才补读相应事件。外层成功、预览文本及模型描述均不能证明内层成功。关联不唯一或取消后副作用未知时保持待核对。覆盖并行同名调用、跨会话重复 ID、迟到结果和重复结算。带 carrier 的事件按契约使用 global，清理由 ctx.effect 注册。

进度来自[公开展示片段](../../packages/assistant-native-im/src/progress.js)，文件声明来自 deliverables/presented，均需单独核验，不将程序、参数、推理或工具结果转发到 IM。

### 3.4 提问、审批、执行预算

上游 web-app 的 ptc.patch.yml 未指定 tool-ask-user 模式，插件默认 legacy。助手原有 timed/600 为实例预设差异。继续通过原生 timed 和 userQuestions 支持稍后回答。上游 packages/interaction/user-questions/src/projection.ts 已识别成功返回 pending 的 tool/ptc-dispatch，按 subCallId 记录 continued，收到 user-question-reply 后结算。审批沿用宿主，不套用提问的延迟回答机制。

Node PTC 默认程序预算 120 秒，默认上限 600 秒，包含嵌套工具与审批等待。timed 自身默认前台等待 120 秒，现有助手配置 600 秒。两种计时起点不同。先核对最终装配及真实调用参数，用隔离替身验证及时回答、产生 pending 后从原 IM 回答、程序先取消、/stop 和审批等待。仅在宿主确认问题仍可回答时提示继续。若现有配置不满足，先评估仅调整原生 timed 参数，验证剩余预算不足的情况。不扩大全局预算，不增加提问或审批服务。确有用户可见的行为取舍时再审定。

#### IM 选项与迟到回答

用户要求可以在原 IM 入口查看并选择选项。现有 [交互插件](../../packages/assistant-native-im/src/interactions.js#L49)接收 user-questions/request，legacy 和 timed 都能在前台展示。Telegram、Discord 单题单选至多 6 项且每个标签最多 45 个字符时生成按钮，其他情况使用带编号的文本。多选、批量和自由输入保留 /answer。选项须由工具调用提供。

legacy 使用 ask，不传提问期限。助手的 IM 等待器 15 分钟后调用下一个处理器，不生成可迟答的 pending。PTC 程序也可能先取消。timed 仅在宿主正常产生 pending 并确认 continued 时允许迟答。当前 /answer 可经原生 userQuestions.answer 回到原会话，按钮只查前台 pending 表。保存的路由最多保留 7 天，落盘保留最近 200 条，不代表问题在此期间必定有效。超时不自动重置 IM 会话。

补齐普通问题的迟答按钮与失效反馈。保存已确认的原卡片消息键，核对原账号、聊天、话题、发送者、会话及当前授权，复用 /answer 的宿主提交路径。宿主已结算、取消或不可查证时不得提交。既有路由无卡片键时保留命令。审批与计划复核不扩展迟答。定向验证 PTC 先取消、问题先转 pending、重复点击、Web 已回答和重启。

**隔离验证记录。** 目标版本 UserQuestionService.askTimed、foldUserQuestions、answer 与本项目 installImInteractions 组合，复用原生计时，替身提供 Agent、触发消息和发送回执，手工构造 PTC 结果事件，未运行真实 run_code、模型或平台。前台等待 80 毫秒先到期时返回 pending，投影有 1 个 continued，旧按钮未提交，原入口 /answer 只提交 1 次。改为 20 毫秒先取消时返回 ASK_ABORTED，投影无 continued，/answer 未提交。由此确认两条路径不同，实际程序预算与日志投影仍按 A3 验收。

**Q7.2 B 已确认。** 受管 PTC 使用原生 timed，默认前台等待 60 秒，不修改 PTC 全局预算。60 秒只限制默认前台等待，迟答以宿主状态及原入口授权为准。模型可指定 timeout，程序可指定 timeoutMs。提问较晚、程序预算较短或显式无限等待均可能使外层先结束。attachWait 只接管提问等待，不延长程序期限。迟答需要宿主仍认可原问题。使用原生 answer 后答案作为 user-question-reply 输入原会话，不恢复已退出的程序。无法继续时提示用户重新提问，不自动重跑有副作用的操作。

#### A3 第五轮隔离证据（2026-12-30）

本轮加载目标 AgentLoop、Node PTC、原生提问服务、timed/60 工具和助手 installImInteractions。脚本模型在 run_code 内发起单题双选项的单选题。使用临时目录，替身提供原入口、授权、平台和确认回执，按 im/button 事件形状提交按钮。未连接真实平台或运行完整助手 Profile。

- **及时回答。** 卡片包含两个选项，点击第二项后内层工具结果含所选标签。
- **实际等待 60 秒。** 未指定工具或程序超时。原生结果为 pending，投影为 continued，原 Agent 已退出运行状态。旧按钮未提交，原入口 /answer 提交第二项后，同一 Agent 只收到一次 steer，问题从活动列表消失，重复命令没有二次提交。保存的路由含内层 callId，缺少原卡片键。按本节补齐按钮，旧路由保留命令。
- **程序先结束。** 提问仍配置 60 秒，程序限时 1500 毫秒。外层失败，宿主活动问题为空，旧按钮及 /answer 都没有提交。助手回复“原会话当前未接受此答复”，查询仍返回存在未结算项。该误判可能阻止显式正值空闲策略换新，不影响宿主对迟答的最终裁决。
- **修正已有投影读取错误。** 两个版本的 [wire 视图](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/interaction/user-questions/src/projection.ts#L331)都将内部 state.questions 直接导出。[助手读取](../../packages/assistant-native-im/src/interactions.js#L159)与[测试替身](../../packages/assistant-native-im/test/interactions.test.js#L151)均多嵌套了一层 questions。改读 getProjections 返回的 values.userQuestions.active。已知为空或该 callId 已结算时不再算待答，区分未加载与确认失效。重开原 Agent 后复核投影和授权，仍由原生 answer 最终裁决。覆盖 Web 已答、取消、重复提交与重启。
- **卡片归属。** 上游 [IM 交互解析](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im/src/outputs.ts#L259)可能只提供 session 而缺少 message。无法核对原卡片时不接受按钮，提示使用原入口命令核对。
- **审批隔离。** 在真实开放回合调用原生 approval.request，传入上游 failurePrompt 生成的三调用说明。允许一次、拒绝、取消及 never 四例均只产生一次审批决定。前三例卡片包含调用数量，结束后旧按钮及命令不能再批准，never 未发卡片。均未写普通问题迟答文件。该探针未执行 Auto 评审模型，也未验证真实平台展示。

### 3.5 定时任务的执行与 IM 回传

**装配与版本差异。** [core 补丁](../../packages/assistant-core-bundle/cordis.patch.yml#L140)控制宿主 Schedule 的运行模式。[full 补丁](../../packages/assistant-bundle/cordis.patch.yml#L3)加载 assistant-tasks，由[插件入口](../../packages/assistant-tasks/src/index.js#L32)安装结果通知。不能把 full 的回传能力计入仅加载 core 的场景。对比两个标签，tool-schedule/src 无变化。schedule/src 调整初始化、关闭及错误处理，助手未引用被移除的 SOURCE_DISPOSAL_FAILED。验证启动、关闭和恢复即可，不为生命周期变化新增补偿调度器。

**上游机器人对照。** 官方 im-bundle 中一个 Connector 机器人提供一个来源。[默认 dispatcher](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im/src/dispatcher.ts#L124)按来源复用，多个聊天可共享同一会话，默认 chat 保留首次聊天。默认 output 为 none，模型须显式使用 IM 工具指定目标。this_session 可保留 IM 工具调用条件，独立创建的调度会话不自动获得原聊天的托管关系。[原生工具](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im/src/tools.ts#L310)要求可解析 IM 托管记录。不能据此保证定时结果送回发起聊天，也不能直接替代助手的入口隔离和结果路由。

原生 dispatcher 未发现按空闲时长换代的规则，composition 变化可触发 reset。Q4.2 B 已确认。保留助手按入口隔离，默认长期复用有效会话。将[路由默认值](../../packages/assistant-native-im/src/routing.js#L134)从 21600000 改为 0，不回填实例配置。显式 0 继续关闭，显式正值沿用[现有空闲换新策略](../notes/native-im-routing.md#L34)，仅下一条普通输入到达时判断。保留忙碌、排队和未结算保护。显式 /new、/resume、权限和工作区校验不变。[会话日志](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/core/session-store/README.zh.md)采用追加写，压缩降低模型上下文压力，换新和压缩均不保证清理历史文件。IM 消息保留策略与会话日志分开。升级不附带历史清理。

**两次投递分开验收。** [宿主 Schedule](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/schedule/schedule/README.zh.md)负责把指令投到执行会话。history 记录不能证明业务完成或 IM 送达。involvedSessionIds 可含多个参与会话，schedule/changed 没有任务参数，只用于唤醒复核。保留助手已有的创建入口与结果回执，不另存计划、计时或补跑。

| 路径 | 升级处置 |
|---|---|
| 从 IM 创建 | [created](../../packages/assistant-tasks/src/schedule-routes.js#L140)依赖当前触发消息和单块 JSON。[现有监听器](../../packages/assistant-tasks/src/schedule-routes.js#L401)跳过缺 turn 的事件，无法单凭该路径识别嵌套 schedule_create。按 3.3 优先验证原生创建结果，确认任务 ID、目标和创建时的 IM 触发者唯一对应。未知时不得按最近聊天补绑 |
| 到点执行与回传 | 保留[回传核验](../../packages/assistant-tasks/src/schedule-routes.js#L177)及[入口授权](../../packages/assistant-tasks/src/origin.js#L62)。验证嵌套主动发送能阻止自动重复回传，未主动发送的完成结果仍能回原入口。无有效授权或有多个候选时等待 |
| 升级已有机器人 | [来源策略](../../packages/assistant-native-im/src/routing.js#L252)包含 dispatch.agentPreset。单改配置会使旧记录不满足复用条件。Q4.1 B 已确认。迁移本身不触发换代。未满足既有空闲换新条件时，首条普通消息仍接续原会话，显式 /new 按新配置创建。仅对可证明的本次单字段迁移处理兼容，不放宽其他来源、工作区、权限校验。不得据此改写任务目标或创建者 |
| 升级中断与重启 | 核对变更前已创建、已投执行会话但未回传、已开始发送而结果未知三种状态。确认同一任务不重建、未发结果重新核验、未知结果不自动重放 |

**既有行为与验收。**

- IM 提示优先 new_once，每次需要新上下文时用 new。这是引导，实际目标以 DSH 记录为准。session 绑定原执行 ID，new_once 独立执行并可在首次投递后转为 session，new 每次按保存的创建参数启动。上游 `packages/schedule/tool-schedule/src/index.ts:339` 在创建独立目标时取实际挂载的预设。
- 普通 /new 不触发原生 reset，不调用 schedule.edit，不改写已保存的创建参数。原执行会话和结果接收会话允许不同。通知先查原绑定，再查同一路由换代或唯一且仍可写的同作用域入口。授权不足或目标不唯一时等待，不猜测。
- 正常归档和原生 reset 按现有条件将空闲活动 session 目标通过 expectedUpdatedAt 转到 new_once，优先 workspaceId，保留原预设和历史回执。重启仅补偿可证明的换代。强制停止和永久删除仍走停止及清理逻辑。不要借升级改变历史任务执行语义。若旧预设或其工具限制不可恢复，报告具体受影响目标，单独处理。
- 核对 Inbox 认领、任务引用的原始创建会话、history 的 messageId、scheduledAt 和 targetSessionId。只有未开始发送的结果可以恢复，部分和未知不重放。沿用[现有调度用例](../../packages/assistant-tasks/test/schedule-routes.test.js#L411)，新增从 PTC 嵌套创建到重启后投递的完整离线场景。
- 原生任务使用目标会话的上下文，不能保证历史 standard 中新建的调度自动变为 PTC。应明确区分从新 PTC 会话创建与历史任务延续。无需复制宿主调度存储。

#### A2、E1 第四轮隔离证据（2026-12-30）

复用上游 [Schedule 测试宿主](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/schedule/schedule/tests/harness.ts)，使用真实 JsonStorageBackend、临时目录和受控时钟，SessionController 与 Agent 为替身。rc.1 标签源码和目标源码均使用本地已安装的第三方依赖。rc.1 以同一 IM 创建者分别创建 session、new_once、new 三个每日任务。两组独立数据分别验证手动 run 和推进时钟到期，未使用真实平台。

- 手动组在目标版触发前逐项核对 view 与旧版创建结果相等。两组中目标版均取得三个任务各一条 history 记录，按 messageId 找到执行侧 followup，任务保留原创建者。new_once 首次执行后变为 session，new 仍为 new。rc.1 分别回读两组，三个任务各有一条历史。定时器要等待每条历史真正写入，推进时钟本身不代表落盘。尚未验证同一任务跨多次周期、完整执行会话和全部存储域回滚。
- 将两组六条真实调度消息、view 和 history 送入[助手路由](../../packages/assistant-tasks/src/schedule-routes.js#L140)。沿用[项目替身](../../packages/assistant-tasks/test/support/dsh.js)，模拟创建事件、认领、终稿及发送。下表每行六例，分别覆盖三个目标和两个触发方式。PTC 事件按首轮实测字段构造，未把整条调度执行链路连接至真实 PTC。

| 来源与执行 | 当前结果 | 验收 |
|---|---|---|
| 直接创建并记录来源，执行中未主动发送 | 六例各向原话题发一次，操作 ID 包含原回执消息 ID | 保持 |
| 仅通过嵌套 schedule_create 创建 | 六例均未自动回传 | 阻断。通过可核验的内层成功结果和认领来源登记，缺失来源不得猜测 |
| 已有来源，执行中模拟嵌套 im_send 确认成功 | 六例仍各尝试自动发送一次终稿 | 阻断。按尝试和实际回执抑制重复发送，未知结果不重放 |

另外对定时器组三类任务分别模拟 confirmed 和 uncertain。重新加载已保存的来源后各发起一次，重新加载结果后未重发，uncertain 留待核对。共六例。模拟重启时清除旧替身事件监听，避免两套监听同时运行。此结果不覆盖真实进程中断。保留现有助手来源和结果文件，沿用上游调度存储，不批量改写历史目标。

### 3.6 角色委派与原生子任务

[委派入口](../../packages/assistant-tasks/src/tasks.js#L214)已调用 subagents.startActivation，使用 spawn 与 delivery=caller。继续让宿主管理子会话执行、递归深度、取消和结果返回。目标版本 [childSessionMeta 和 applyChildComposition](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/subagent/subagent/src/child-agent.ts#L105)在未指定 agentPreset 且父会话可用时，读取父会话实际装配的预设并通过 composeFrom 组合子会话。移除 role.preset 参数即可，不另查机器人默认值，不强制 ptc。历史 standard 父会话和已切换模式的父会话各按宿主规则委派。已运行的子任务不因升级重建。

助手保留授权入口、角色目录与模型、业务依赖、产物验收和原入口送达核验。原生 caller 返回结果只证明调用方拿到执行结果。验证子会话主动发送、取消、父入口换代、重启后的待核对状态。不得将定时任务的换代通知规则直接用于委派。目标版本 manager 改用 ctx.use 与 isLive，核对卸载中的取消与结果结算，不替换宿主管理器。

### 3.7 Jobs、Subagents、Team 与助手委派队列

按同一场景核对。用户依次委派生成文件和复核文件，后者须在前者完成且约定产物可读后自动启动。中途服务重启、入口权限变化或回传不确定都不能触发重复执行。

| 上游能力 | 当前装配和边界 | 升级处置 |
|---|---|---|
| [Jobs Local](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/jobs/jobs-local/README.zh.md) | base 加载 jobs-local，PTC 挂载 tool-jobs。按所属会话管理后台工作。持久化的注册和结算事件可回读，运行实例和输出环不跨进程恢复 | 保留 [activeJobCount](../../packages/assistant-tasks/src/tasks.js#L346) 只读展示，不二次 jobs.start，不把 Job 数量作为业务完成凭据 |
| [Subagents](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/subagent/subagent/README.zh.md) | 默认每棵树 8 个子级名额，包括启动、驻留和停止中的子级。容量耗尽拒绝接纳，不排队。capacityOf 只读不预留 | 继续由宿主准入。助手单实例未终结任务上限 50，活动委派上限 3，同一父会话上限 2，同一 role.cwd 串行。保留这些不同范围的现有约束，不把宿主上限改成 3 |
| [Agent Team](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/team/agent-team/README.zh.md) | base 提供 Team。开启后共享持久任务板，检查依赖是否完成，写入范围重叠仅提示，任务变更不唤醒空闲 Agent | 交互协作沿用 Team。后台委派需核验同一来源、产物可读和目录互斥，依赖满足后自动启动。保留[现有队列](../../packages/assistant-tasks/src/tasks.js#L272)，不双写 Team、不强制打开 Team |
| 取消与重启 | 助手 taskTimeoutMs 默认 1800000 毫秒，进入 execute 才计时，0 关闭。委派通过 signal、dispose 交由原生停止 | 保留[现有恢复规则](../../packages/assistant-tasks/src/tasks.js#L100)。排队任务重新核对授权和依赖，启动中、运行中、取消中且未结算的任务转 unknown，发送中断不重放。原生冷恢复不证明业务已完成 |

定向验证沿用 [Web 委派用例](../../packages/assistant-tasks/test/standalone.test.js)，补核 IM 入口、Team 开关、同目录冲突、缺少产物、容量拒绝与重启。现有 startActivation 抛出 ACTIVATION_LIMIT_REACHED 时走启动失败，助手有空位也可能发生。该行为与本次升级无直接版本差异。保留明确失败及错误码，不新增轮询、自动重试或跨实例接管。

### 3.8 身份、角色、长期记忆和历史搜索

两个标签的 persona、system-prompt 和 agent-instructions 生产源码未见变化。升级的变化来自受管预设切到 PTC，历史 standard 回到上游定义。沿用 DSH 的 systemPrompt、工作区指令、上下文压缩、工具注册和历史查询服务。仅保留助手已有的文件来源、角色选择和访问范围。

- **身份。** 上游 [persona](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/preset/persona/src/index.ts#L55) 使用 deployment 前后缀。默认 PTC 和 standard 的编码助手前缀没有 complete 标记，只会替换同名段。受管 PTC 和历史 standard 都保留上游编码代理身份，另保留原生 harness:identity、AGENTS.md 和[实例 SOUL、SYSTEM](../../packages/assistant-startup/src/identity.js#L63)。[角色人格](../../packages/assistant-roles/src/index.js#L76)依会话记录动态选择。按 A4 核验编码代理前缀只出现一次，助手身份和适用的角色人格各自生效，工具权限单独核对。现有 core 清空全局 personaPrefix 与预设内 persona 分开处理，核对无预设入口后再决定是否移除全局覆盖，尊重实例显式配置。complete 模式可排除其他段，不宣称其具有助手身份。同步修正生成器中对普通 persona 遮蔽范围的说明。
- **记忆。** [本地记忆](../../packages/assistant-memory/src/index.js#L38)继续按组装读取 MEMORY.md、USER.md。沿用[作用域规则](../../packages/assistant-memory/src/audience.js#L9)和[原键](../../packages/assistant-runtime/src/im-origin.js#L33)。模式与会话 ID 不参与 IM 记忆键。相同授权入口、发送者、角色和目录执行 /new 后仍可使用原库，重新认领前不得读取。角色、独立委派和独立调度分别验收。Hindsight 保留已有开关，群聊和调度不自动召回。无需迁移记忆文件或新增索引。
- **历史搜索。** [既有工具](../../packages/assistant-memory/src/history.js#L96)调用原生 sessionQuery.searchEvents，限定当前会话、序号区间和 current 表层，IM 还需核对私聊原消息。保留 [first-search 配置](../../packages/assistant-core-bundle/cordis.patch.yml#L42)。上游实验性 session-search 提供工作区跨会话检索，默认关闭，不用它扩大 IM 的读取范围。/new 可沿用长期记忆，不自动获得旧会话全文。
- **定向验收。** 使用隔离样例核对 PTC 新建、旧 standard 冷恢复、角色切换、委派和定时执行的最终提示段名称及出现次数。区分同一次 run_code 内部调用与下一次模型请求，验证 memory_update 后下次组装可见。核对无认领、混合调度输入和跨入口均不回退个人库。使用本地替身检查召回，不输出真实身份或记忆内容。

#### A4 第六轮隔离证据（2026-12-30）

在目标标签的 IM sessions 测试宿主中，手动挂载上游 Persona、工作区指令和对应工具注册表，接入助手身份、角色、记忆与原生 IM 插件。使用临时目录、模拟模型和连接器替身，关闭外部记忆连接。standard 和 PTC 两个用例均通过。

- 每种模式新建三个托管会话，共产生四次主请求和三次标记为 `session-title` 的辅助请求。每次主请求中，编码代理前缀、SOUL、SYSTEM、角色人格、工作区 AGENTS.md 的标记各出现一次。SOUL 和 SYSTEM 中的双花括号原样保留。
- 入口仅允许 `memory_update` 时，standard 只向模型暴露该工具，PTC 只暴露 `run_code`，PTC 提示包含 `memory_update`，未出现 `memory_read`。直接调用和程序内调用均成功。下次模型请求及相同来源、发送者、角色和目录的另一新会话能看到写入标记，换发送者后看不到。这里直接创建独立会话，未经过 /new 命令。
- 升级预检沿用[宿主工具限制](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/core/tools/src/index.ts#L267-L290)。allow 和 deny 都不能列出保留入口 `run_code`，allow 还会校验继承工具名。按实际装配核对旧限制，报告不兼容的入口和字段，禁止自动删项或把允许列表改成 `run_code`。

结论仅覆盖上述组合。完整 Profile、旧 standard 冷恢复、角色切换后保留当前模式、无认领及独立调度等仍待验证。工具可见性与正常调用结果不能证明所有权限路径，A4 保持开放。

### 3.9 插件管理、市场、Cordis 与电脑操作（Q6.1 C 已确认）

区分 Web 插件页、宿主服务、模型工具和调用授权。base 的 plugin-manager 服务依赖 profileContext，web-app 关闭全局工具，PTC 和 standard 在预设内按 profileContext 声明工具。旧助手生成器额外禁用管理工具，旧 standard 本身已关闭市场工具。禁用预设工具不等于关闭 Web 插件页。

- [plugin_manager](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/boot/plugin-manager/src/tools.ts#L105)可更改整个 Profile，包括安装和卸载包。执行前按当前会话策略申请 danger-full-access，已有该权限时不能承诺逐次人工确认。Web 和 IM 均使用上游条件和原生审批，不增加助手专用禁令，不自动提权。尊重已有 dispatch.restrict 和实例显式限制。
- [plugin_market](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/boot/plugin-market/src/tools.ts#L88)只读，挂载 pluginMarket 服务才注册。默认助手装配未包含可选 plugin-market-bundle。保留上游条件，不主动添加索引、服务或凭据。用户额外启用时验证只读查询可用，单独核对私有索引可见范围。
- tool-cordis 提供只读运行时查询，沿用上游。web-app 的 cua.patch.yml 内置 macOS 和 Windows 提供方。PTC 的 cua 声明不代表当前 Linux 已有可用桌面提供方，不主动启用或增加授权。
- 现有 [IM 路由](../../packages/assistant-native-im/src/routing.js#L253)在 dispatch.restrict 基础上补充部分聊天读取限制。原生 hosting 挂载时应用 restrict，不能假定覆盖 Web、独立调度或所有恢复路径。验收比较各入口实际可见工具和有效权限，隔离替身验证，不执行真实安装和桌面操作。

### 3.10 工作区文件与 IM 附件交付

- [原生 present](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/deliverables/tool-present/src/index.ts#L79)从活动回合取 turn，成功后追加 deliverables/presented，包含 turn、callId 和文件路径。继续消费此事件，不从 PTC 程序或终稿文字推断附件。im_send_file 已主动发送的场景按 3.3 单独核验，声明文件不等于已送达。
- [助手读取](../../packages/assistant-native-im/src/presented-files.js#L72)目前按 1 MiB 分块。目标版本新增 [WorkspaceFiles.readFileBytes](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/api/workspace-files/src/index.ts#L342)，复用它可移除手写循环。保留声明时唯一主机、发送前原会话 scopeOf 复核、每批最多 16 项、单件 10 MiB、15 秒读取预算及重试内容一致性。不得因 /new、远端离线或授权变化回退到同名本地文件。
- 远端分支分块并复查路径和版本。本地分支直接返回读取前版本，助手需在读取后复查 stat。比较实际路径、版本和字节数，不一致或无法验证则不发。仅在定向验证等价后移除旧分块逻辑。不增加新存储或第二套发送器。
- [已有用例](../../packages/assistant-native-im/test/delivery-status.test.js#L109)按行为验证空文件、上限、读中变化、原主机丢失、重启续发和不同内容拒绝补发。助手测试不再约束宿主分块大小。用隔离 PTC 验证声明能回原 IM，正文和附件回执分别结算。

### 3.11 模型选择、推理档位与重试

- 继续用 [会话模型接口](../../packages/assistant-runtime/src/session-model.js)调用 DSH 校验、agent.model.select 和 sessions.flush。目标 [SessionController.selectModel](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/api/session-controller/src/commands.ts#L178)还会异步保存部署默认值，不能直接用于角色初始化或 IM 切换。验证角色模型优先于机器人配置，角色未指定时沿用入口配置。切换、重置推理档和失败后分别检查当前会话、另一聊天及部署默认值，冷恢复复核。重置档位后按实际模型解析生效值。
- [原生重试](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/llm/llm-retry/src/index.ts)在 agent/request-finish 处理提供方重试，目标版通过 fiber.task、signal 和 isLive 管理取消。[助手备用路由](../../packages/assistant-startup/src/model-fallback.js#L74)在 llm/stream 内按显式配置切换提供方或模型。未配置时不安装，带 purpose 的请求绕过。备用请求重新 prepareCall，不照搬主模型推理档。保留该差异，禁止新增默认备用提供方。
- 用替身记录实际请求顺序。覆盖无备用、首段有效输出前可重试错误、已有输出后中断、图片能力不匹配、备用耗尽后宿主重试、持续重试时 /stop 和卸载。检查同一步备用尝试不重复、取消后无新请求、会话选择未改写。核对 [诊断](../../packages/assistant-startup/src/doctor.js#L101) 的 uid 判断与目标插件实际可用状态，默认模型诊断不代表本轮使用的路由。

### 3.12 Auto 评审与 IM 审批范围（Q8.1 A 已确认）

- 先在最终 Profile 核对 Auto 集成是否注册及会话权限模式。仅有辅助模型配置不能证明已启用。目标 [权限预设](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/interaction/permission-presets/src/index.ts)区分已保存的默认 Auto 与已选择 Auto 的会话。集成缺失时前者回到组合默认值，后者执行受保护调用时核对 AUTO_PRESET_UNAVAILABLE，不自动切换权限。
- Auto 生效时，[评审器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/auto-review/src/index.ts#L220)明确拒绝即按原生裁决处理。技术失败且允许询问时，同一响应只发一次审批，首个工具名和调用 ID 承载整组决定。never 下不询问。嵌套执行跳过该评审入口，不承诺逐个内层调用出现审批。
- [IM 展示](../../packages/assistant-native-im/src/interactions.js#L56)使用“DSH 审批”作标题，保留原生 displayReason、工具名作为参考及原入口校验。批准文案改为“批准本次请求涉及的全部调用”。不解析本地化文字推断范围，不拆单、不补批、不允许迟答。用单调用和多调用替身核对数量、原因、批准、拒绝、取消和入口失效。明确拒绝时不出现二次审批，普通提问的 60 秒设置不影响审批。

## 4. 上游变化与自研范围复核

| 变化 | 处置与依据 |
|---|---|
| 依赖和运行环境 | [基线](../../deploy/gen-preset.mjs)与 im-bundle、dsh-im、dsh-session-title-llm 一致为 0.4.1-alpha.1。[直接依赖](../../packages/assistant-native-im/package.json)的 IM Core 5.1.1-alpha.1、Schemastery 3.21.1-alpha.1，检查锁文件中 Cordis 4.3.1-alpha.1 的实际解析。CLI 两标签的 Node 范围均为 ^24.22.3 或 >=26.13.1。先核验目标包和同树装配，不能从仓库版本推断已发布 |
| IM、标题、子代理、模型重试 | IM Connector、飞书、QQ 改用 ctx.use，命令和 IM 生命周期判断调整，IM 文件写入指定 0600。IM Core 的 src 差异限测试替身。标题 LLM、调度工具的生产源码未见本次直接变更。子代理管理和 llm-retry 生命周期调整，验证取消、卸载和显式 fallback。保留 IM 标题、身份、任务验收和自研协议补足 |
| Cordis | [权限判断](../../packages/assistant-runtime/src/im-admin.js)仍读 ACTIVE=2 与 effectiveConfig，目标枚举仍匹配。改用 isReady 时保持仅唯一已生效配置可授权。[诊断](../../packages/assistant-startup/src/doctor.js)和[运行证据](../../packages/assistant-startup/src/runtime-evidence.js)区分 isReady、isLive、isDisposed 和失败原因。uid 弃用尚可读。核对 FiberError、卸载信号、bail/serial 返回 false 的调用点，不改写普通 waterfall 的 next 语义 |
| 会话和调度 API | select 已在使用。Snapshot 改 InboxDisplay 和 admitting 主要影响客户端，逐项验证服务端 claimed/discarded 与恢复路径。Schedule 移除 SOURCE_DISPOSAL_FAILED，保留任务结果核验。不要因此重建计时器 |
| 文件与工作区 | rc.2 的文本新建权限、alpha.1 的 createMode、远端执行端兼容和安装目录确认由宿主管理。按第 3.10 节核验原生整文件读取，等价后移除助手分块循环 |
| 模型与权限 | pi-ai 目录、容量和图像能力变化按实际 provider/model 组合核对，覆盖入口、角色、标题、子代理和备用路由。Auto Review 评审及拒绝交给 DSH，验证原入口收到正确结果。Bash/PowerShell 的共享执行器在目标装配检查，不额外实现执行器 |
| 客户端及账号 | 浏览器 Blob、文本预览、账号通知服务优先由官方 Web Bundle 承担。验证助手设置页、Web 续聊和附件读取，未证明缺口前不新增客户端插件。保留旧会话实际工具限制和自定义部署配置 |

## 5. 发布与可恢复升级

[发布构建](../../deploy/build-release.mjs)检查两处快照来源。[Profile 预检](../../deploy/profile-preflight.mjs)和[发布输入表](../../deploy/release-profile-inputs.json)含 core 文件名。[Rust 发布校验](../../src/upgrade_transaction/release_inputs.rs)编译固定输入表并精确比较补丁数组。[运行时准备](../../src/private_runtime/prepare.rs#L253)复用运行时时按旧文件存在性决定是否校验。只改 JS 或改文件名会造成拒绝或跳过检查。

1. **旧 CLI 先校验 Release，后自更新。** [upgrade_inner](../../src/main.rs#L649) 先调用 [source.checkout](../../src/private_runtime/source.rs#L155)，Release 分支经 [install_release_tarball](../../src/channel.rs#L560) 校验 profileInputs，再到 [CLI 自更新](../../src/main.rs#L678)。[构建器](../../deploy/build-release.mjs#L323)会写出该字段。0.2.3 编译了旧文件表和 core patch 数组，直接换文件名将先被旧 CLI 拒绝。单独提高 CLI 版本无法解决。这个结论限定于当前带 profileInputs 的 Release 路径。
2. **本次固定发布布局。** 保留发布输入表、core 补丁数组、full 槽位补丁和两个旧文件名。生成器改读 ptc.patch.yml，更新来源头、许可和构建检查，断言行 ID、config.id、唯一 PTC 注册器及工具策略。旧基线验证旧内容，新基线拒绝错放的 standard、缺文件或错包。不得删去 profileInputs、放宽任意路径或以空占位文件通过校验。复用运行时的存在性分支须验证缺文件不会跳过必要检查。若需 Rust 改动，同步评估 CLI 补丁版及 Cargo.lock。以隔离旧 CLI 配本地制品验证从校验到自更新重入，另测 dev、local 各自路径。未来如需改名，先让旧布局发布的过渡 CLI 支持两个固定契约，并处理跨版本直升。
3. 现有 [兼容分类](../../src/private_runtime/model.rs#L161) 会把此次同代升级判为 bidirectional。隔离数据分别验证切换前失败、候选启动后失败、旧 Profile 恢复和旧宿主读取新写记录。覆盖 IM 绑定、PTC 投影、调度目标、助手回执。验证失败则调整对应回滚条件，不能把同代判定当成数据可逆证据。保留 v1 IM 存储阻断。
4. 维护继续走私有候选、预检、停服备份、切换、心跳与必需插件证据、提交或恢复。IM 入口遵循通道和管理员确认，local 留在本机。候选未通过时保留旧版本可用性。真实部署与无头机 Telegram 验收另行授权。

### Q9.1 机器人配置迁移与程序回滚的先后顺序（A 已确认）

[同代回滚](../../src/private_runtime/switch.rs#L810)在触及数据后恢复程序并保留数据。不能假设切回旧 Profile 会撤销原生机器人配置写入。

升级预检先列出受影响机器人。完成健康检查并提交程序升级事务后，再按单独授权执行 Q2.2。程序升级失败或未获迁移授权时不写机器人配置。

迁移前重新核对原值，跳过已被用户修改的记录，逐项记录写入与回读结果。只处理仍符合条件的 standard，失败时明确列出未完成项，不重复覆盖成功项。

分别报告程序升级结果和每个机器人的迁移结果。写入结果未知时先回读，仍无法确认则留待核对。部分迁移失败不触发程序回滚。每个机器人执行 /new 时都按其当前配置选择，新旧机器人可处于不同模式。

迁移后如需逆向恢复，只处理可确认仍是本次写入的字段，存在后续变更时保留并报告。不得用整库覆盖撤销单字段变化。验收覆盖程序升级失败未写配置、部分迁移后中断、重试、用户改动和历史入口续聊。

## 6. 实施顺序与退出条件

沿用原步骤编号 B～E，便于对照既有记录。将目标宿主契约核对并入相关改动，不单设预验证阶段。

| 顺序 | 交付内容 | 必须观察到的结果 |
|---|---|---|
| B 绑定和装配（B1、A4） | 更新版本、依赖、PTC 单快照、发布输入及 CLI 兼容。更新生成器测试、dsh-source、plugin-bundles、private-runtime、profile-measure、build-release 与 release-profile-contract | 目标同树 pnpm check:preset 及显式严格行检查通过。core/full 最终装配无重复、无漏覆盖，额外包和实例覆盖保留。一次性、帮助、诊断无常驻服务 |
| C 业务事件（A2） | 逐项复用宿主能力，仅补验证发现的缺口，保留原权限和回执决策 | 一个程序内多次调用、并行完成、部分失败、外层取消、主动发送后终稿、日志预览、错序和重启均不误投、不重发。定时和业务委派分别验收 |
| D 会话和交互（A1、A3、A4） | 修改新建策略、角色入口、诊断、示例、Web 角色编辑器，落实 Q8.1 审批范围提示，修正 userQuestions 公开投影读取和测试替身，补齐普通问题迟答按钮及失效反馈。同步更新空闲策略文档和[六小时用例](../../packages/assistant-native-im/test/routing.test.js#L245)，分别验证缺省、显式 0 和显式六小时 | 旧聊天 /new 报告实际模式，机器人已迁移且未再修改时为 ptc，失败保留旧绑定。两发送者、主聊天和话题、不同角色和目录互不串用。/resume、模型、思考档位、/stop、审批、迟到答复、Web 接续、语音和文件均符合第 2 节 |
| E 恢复与交付（E1） | 补定向 JS、Rust 用例，更新安装、原生 IM、架构、等价核对与维护说明 | 旧 CLI 入口可升级，候选失败可恢复，插件证据准确，按 Q9.1 分别验收程序提交和配置迁移。报告分别列出源码、离线宿主、真实平台三类证据。真实平台联调不作为重构前置 |

实施时按改动运行 pnpm typecheck，定向选择 routing、commands、output、late-question-delivery、interactions、progress、tasks、schedule-routes、origin 等现有测试文件。Rust 使用 cargo test --locked 加具体用例名。禁止默认扩大到全仓测试、真实账号、真实模型、真实桌面或生产升级。

**审定范围**。本次设计保留旧定义以恢复历史，退役角色级预设和预设锁定，插件管理及市场均沿用上游的启用和授权条件。若要求连历史模式也从宿主删除，必须先解决旧 Agent 命令前置加载及存量调度恢复，不能沿用本稿的兼容假设。未经确认的自动迁移、删除实例数据和取消历史接续均不进入实施范围。

## 附录　前三轮隔离记录（2026-12-30）

第四至六轮记录分别见第 3.5、3.4、3.8 节。

### 首轮

目标标签 dsh-v0.4.1-alpha.1，Node 26.15.1。复用上游 schedule 测试的内存存储和 Agent 替身、ptc-runtime-node 测试的 mountRuntime，挂载真实 PTC 注册器并通过 ctx.tools.execute 调用 run_code。没有运行完整 assistant Profile、模型、Connector 或真实投递。以下为临时探针结果，后续需在项目中固化定向回归。

- **A1 当前基线暴露两个冲突。** 复用[路由替身](../../packages/assistant-native-im/test/routing.test.js#L163)，先用 standard 发送，再仅将 dispatch.agentPreset 改为 ptc。三个独立场景均复现当前行为。无角色锁时普通消息直接换了会话 ID，显式 /new 后选中 ptc。旧角色锁定 standard 时 /new 仍选中 standard。前者违反 Q4.1 B，后者违反 Q2.3。必须同时验证迁移后保留当前会话与显式换新，不可只测 /new。尚缺目标宿主冷启动和重启实测。
- **A2 真实嵌套结果可取。** 同一程序通过 Promise.all 发起 schedule_create 和提问。全局 tools/result 收到两个内层结果和一个外层结果，内层有原会话、各自 callId 和共同 rootCallId，创建返回结构化任务 ID。exec.parent 提供 token 和 host，不能用 parent.callId 关联。另一次创建后查询不存在的任务，schedule_view 返回 id 和 schedule_not_found，内外层 isError 均为 false。按具体工具的成功结构判断，不能以有 ID 代替成功。
- **A2 主动发送。** 挂载真实 im_send，替身负责会话、目标解析及 sendMarkdown。一个程序发起四次调用，分别模拟 confirmed、partial、uncertain、failed。四个操作 ID 不同，四个内层结果都保留对应 status，内外层 isError 均为 false。将持久化日志替换为预览后，四条 tool/ptc-dispatch 都缺 turn 且只留下预览正文。[现有调度监听](../../packages/assistant-tasks/src/schedule-routes.js#L401)会直接跳过这些事件。应从 tools/result 取结构化结果，另核对调用尝试、原回合和触发者。尚未证明真实 IM 来源绑定或终稿去重。
- **A3 真实程序时限与迟答。** 原生 timed 缩短为 1 秒，程序预算 6 秒。无前台回答时，问题按内层 callId 进入 continued，原生 answer 将答案交给替身 steer 一次，重复提交被拒。改用 800 毫秒程序预算时，提问和外层均失败，投影无活动问题，同程序先前的创建仍返回任务 ID。不能重放整个程序。未覆盖生产 60 秒配置、IM 按钮、审批或完整模型接续。
- **A4 静态对照。** 以 config.plugins 直接子项计，旧助手 standard 为 26 项，目标 Web 原生 standard 为 28 项，ptc 为 29 项。后两者都声明 persona、tool-cua 和 tool-schedule。两者的管理工具均受 profileContext 条件控制，市场工具在 standard 禁用，在 ptc 受 profileContext 控制。声明数量不等于可调用工具数量，尚需组合实例补丁、入口限制和权限后核验。

### 第二轮

**A1 宿主冷恢复。** 目标标签下复用 [IM 测试宿主](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im/tests/support/sessions-harness.ts)，关闭默认空预设替身，挂载真实 Loader 和 AgentPresetRegistry。两个精简预设使用测试工具及本地已有的 persona 构建产物。先用 standard 完成一轮，关闭宿主，复用内存 IM 存储池和临时 JSONL 目录，再以 ptc 为默认启动。按旧 ID 打开仍挂载 standard，历史输入只插入一次，恢复本身未发模型请求。追加消息后脚本模型收到旧正文和编码代理前缀。另建显式 ptc 记录后挂载 ptc。两次启动均用目标宿主，未验证 rc.1 数据跨版、真实 /new 或完整预设。

**A2 单一 IM 认领与 PTC 主动发送。** 在上述宿主的新会话挂载真实 Node PTC、PTC 注册器和 IM 工具。脚本模型发起一次 run_code，目标解析与 sendMarkdown 使用替身。断言所观察的事件子序列为 turn/start → agent/inbox/claimed → tool/call → tool/ptc-dispatch-start → 替身发送 → im_send 结果 → run_code 结果 → turn/end。认领消息 ID 等于该次原生投递 ID 派生值，认领与外层调用的 turn 一致，内层结果的 rootCallId 对应外层 callId，原会话 ID 和 confirmed 可取。两个宿主探针都通过，临时文件已清理。

- 实施时沿用[已有回合认领](../../packages/assistant-native-im/src/index.js#L253)校验来源。以会话、回合、外层调用 ID 关联，内层调用 ID 区分每次结果。只在当前可唯一关联的调用上使用该信息。尝试时记录已认领来源，结果到达时复核，不能仅用结果时刻的 currentTrigger 推断发起者。该值会随同入口 steer 更新，混合来源时失效。重名调用、迟到、重启或来源不明仍按第 3.3 节验收。
- 本轮未加载助手的实际认领、投递与调度路由插件，不能据此认定终稿去重或定时回传已通过。无需为单一入口另建消息认领机制。

**A4 组合补丁。** 按[清单顺序](../../deploy/profile-bundles.mjs)读取目标 base、web-app、im-bundle 和当前助手 core、full 的补丁。在内存将旧生成行替换为目标完整 ptc 配置，仅改提问为 timed/60。目标 applyPatches 在 core 和 full 均无告警，ptc 与 standard 各一行，standard 与目标原生声明一致。core 中任务、语音和三个自研平台槽位均禁用，full 通过模式条件覆盖这些槽位。表达式按数据保留，未求值。未加载实例补丁、额外 Bundle 或启动完整 Profile，不能据此判断实际权限或插件已就绪。

### 第三轮

**A1、E1 跨版本回读限于普通 standard 会话。** 分别以 rc.1 标签源码和目标源码启动上游 IM 测试宿主，复用本地已安装第三方依赖，用脚本模型、预设挂载记录替身、临时 JSONL 及序列化的内存 IM 存储池。三个独立进程依次执行 rc.1 写入一条输入、目标版按旧 ID 恢复并追加、rc.1 回读。打开时均请求挂载 standard，保留测试 scopeKey，未因打开额外发起推理。目标版追加时可见旧正文，旧版回读时有两条输入。未覆盖真实底层数据库、完整插件树、新 PTC 记录、调度数据或整机回滚。

**A2 实际助手认领。** 在目标 IM 测试宿主加载当前 assistant-native-im，使用真实 AgentLoop、Node PTC 和 im_send，以替身提供 Connector、角色、聊天解析和发送。按平台消息键投递，内层 tools/result 到达时助手 currentTrigger 返回原消息键，回执为 confirmed，回合结束后触发者已清空。仅验证单次认领，尚未验证助手终稿、混合来源和定时回传。

**A1 会话选择问题。** 使用目标 CommandRuntime、im-session-commands、实际助手插件和原生托管会话，经 im/message 转发 assistant-new。测试启用该命令的 passthrough，使用替身来源与回复，预设挂载为替身。对照组设 output 为 none，排除缺少终稿渲染器导致的待结算状态。另在 assistant-final 配置、未接入渲染器时也观察到迁移后直接换新生成两条 PTC 记录。下表从一个已绑定的 standard 会话开始，统计助手托管记录，不代表已写入同等数量的对话日志。

| 操作 | 当前观测 | 升级验收 |
|---|---|---|
| 未改配置，空闲时 /new | 共两条 standard | 按当前配置只新增一条 |
| 仅将机器人 standard 改为 ptc，直接 /new | 一条 standard、两条 PTC，均关联原聊天。只有一次成功回复，命令承载会话是中间记录 | 原会话承载命令，只新增一条 PTC，回复指向该条 |
| 同样迁移后先发普通消息再 /new | 普通消息已换 ID，执行命令后共三条 | 普通消息沿用旧 ID，执行命令后共两条 |
| 脚本模型仍在处理旧回合时 /new | 未迁移时提示先 /stop，迁移后却成功新建，最终共三条 | 两种情况均检查原会话忙碌状态，保持原绑定，不创建新记录 |

[命令入口](../../packages/assistant-native-im/src/routing.js#L592)先 select，再 forward。[首次选择](../../packages/assistant-native-im/src/routing.js#L252)因 sourcePolicy 不同提前建会话，随后 [assistant-new](../../packages/assistant-native-im/src/routing.js#L427)对中间会话判断 busy，再以 fresh 新建一次。按 Q4.1 B 在第一次选择前识别可证实的迁移，仅兼容该次 standard 到 ptc 差异，保持其余准入、角色、工作区、模型和限制校验。用户主动改配置不自动享受迁移例外。不得只在第二次选择中去重。补验迁移中断、旧会话冷启、相同命令重投、忙碌时 /stop、失败后旧绑定、真实终稿结算及重启后不重复建会话。
