# Telegram 对标 Hermes Agent 与完善方案

## 基线与结论

本项目使用 `main@ac00c250cdcdf94f9b6dd4e88bb3c1402a7f4d76`。Hermes Agent 使用 `main@90f5ed2c426c6eb41f8975d243e4f697033ee760`。对照 Telegram 适配器、Hermes Gateway 的项目外能力以及 Telegram 官方接口。本文记录现状与待实施方案。

本项目已有 DSH 角色工作区、私聊草稿和群内编辑流、审批、任务、通道设置及受管升级。最值得补齐的是群聊触发规则、长回复投递恢复、账号与聊天共享限流、私聊 Topic 生命周期、引用回复和原生媒体。优先沿用 DSH 的会话、角色、工具与调度服务，Telegram 插件处理平台差异。

## 实施记录

已完成群触发与聊天白名单、按入口独立 typing 和引用方式、同聊天草稿/typing 共享预算、Bot 身份分区的持久接收队列、相册聚合、逐段终稿恢复、群编辑流 Rich 结算、原生媒体及相册、私聊 Topic 和 Web 创建界面、同一私聊中的会话迁移、模型与会话分页选择器以及菜单作用域。通用能力接入现有 core 服务，平台特有状态位于 Telegram 插件。

- 兼容部署继续使用 `legacy` 群触发，新安装模板使用 `mention`。入口可用 `/display trigger mention|all|off|legacy` 单独覆盖。
- `/display typing on|off` 单独控制输入指示，`progress` 管理思考和工具阶段。`/display anchor off|first|all` 控制文字回复的引用锚点。
- 接收状态在 `receiver-<botId>.json`，相册在持久队列中聚合 750ms，硬上限 5 秒。迟到的附件作为明确的追加输入受理。每个聊天与 Topic 串行，最多 8 个入口同时受理，队列上限 1000。
- `/delivery status|retry` 查阅当前会话的分段送达状态并续发可确认的待发段。未知发送回执保留 `unknown`，恢复和重试均不自动重复发送。模型重新生成继续使用 `/retry`。
- 私聊使用 `/topic new <名称>`、`/topic list` 和 `/topic status`。新话题内的 `/topic restore <完整会话 ID>` 将同一私聊、同一 owner、匹配角色工作区且空闲的会话原子迁移。Web「私聊角色话题」可创建话题，随后沿用角色入口绑定。
- 普通草稿继续使用稳定文本，终稿按安全的普通消息分段上限处理，支持 Rich 编辑。交付物按类型发送，连续纯图片交付可使用相册。下载流式写临时文件，大小上限 20 MB，普通上传上限 50 MB，相册每张图片上限 10 MB。
- 现有全局 Bot 配置、入口覆盖、角色、收件箱与 DSH 会话格式继续兼容。新增状态随原来的数据根备份。

固定版本 Harness 与真实浏览器、模拟 Telegram/企微/模型端点已验证 Web 保存、私聊话题创建、Topic 隔离、推理档与 Team、企微插话单流，以及手机宽度布局。真实 Bot、不同 Telegram 客户端及目标机器重启仍需要部署验收。第 4 项中的 Webhook、多 Bot、本地 Bot API、TTS、Rich Draft、反应和公开入口按各自采用条件保留为可选工作。

## 功能对照

| 能力 | Hermes Agent | dsh-ai-assistant 当前行为 | 取舍 |
| --- | --- | --- | --- |
| 群准入 | 用户/群/Topic 策略，@点名、回复 Bot、触发模式、免点名入口和多 Bot 排他点名 | 用户 owner 白名单和 `/命令@Bot` 目标过滤。Telegram 不走当前企微群认领策略，缺少可配置的 Telegram 聊天准入和普通文本触发规则 | 复用 owner，再按群和 Topic 授权，增加点名、回复本 Bot 和明确的专属 Topic 模式 |
| 群 Topic | 按线程隔离会话，可绑定 Skill 和提示词 | 已有 Topic 与角色/人格/工作区/预设/模型的关联，支持固定角色和默认角色 | 沿用项目角色模型，补 Topic 发现、状态和策略管理 |
| 私聊 Topic | 管理者预配置固定 Topic，或通过 `/topic` 进入多会话模式，支持创建、恢复和自动命名 | 带 `message_thread_id` 的私聊已有基础路由和草稿尝试，尚无能力探测、私聊 Topic 管理和显式恢复工作流 | 分别实现固定角色专席和用户临时会话；普通私聊沿用已有路由 |
| 引用与上下文 | 引用入站原消息，支持首段或每段锚定，能读取 Telegram 引用和原回复媒体 | 当前归一化不保存用户消息 ID 与回复锚点，发消息只使用聊天和 Topic | 首条回复锚定原输入；限长读取明确引用；没有锚点时仍保留原 Topic |
| 回复流 | 私聊原生草稿、群消息编辑、可选纯文本或 Rich Draft，429 时同聊天共享停发窗口 | `auto/edit/off`，私聊普通原生草稿、群编辑，已有 429 重试和草稿失败降级。Typing 单独发送，Core 的出站队列含 Topic，附件还可使用不同队列键 | 共享 Bot 和物理聊天的配额，保留按路由的顺序；终稿优先，草稿合并为最新帧 |
| 思考与输入状态 | 草稿和 typing 共用预算，可选表情反馈 | 最新提交在入站先尝试 typing，在回合中续期。思考与工具进度和 typing 已独立，`typingIntervalMs` 控制服务级 typing | 给入口补独立 typing 开关，显示来源；重新同步文档和行为 |
| Markdown | MarkdownV2 或纯文本退回；表格、任务清单、折叠区、公式等选用 Rich Message，编辑流支持 Rich 终稿 | 新发 Markdown 终稿优先试 `sendRichMessage`。群编辑流的终稿走 entities，当前发送前统一按旧消息上限切片。已有围栏/UTF-16 安全切片和表格展平 | 发送与编辑共用渲染计划，按能力挑选内容和分段，稳定预览与丰富终稿可独立设置 |
| 会话控制 | 模型选择器、话题会话管理、忙时控制、审批和澄清按钮 | 已有 `/think` 档位按钮、`/model`、`/sessions`、`/resume`、`/agent`、`/plan`、`/team_mode`、`/queue`、`/steer`、`/stop` 及审批和问答按钮；菜单默认全局作用域 | 用同一命令注册表补分页按钮、菜单作用域与回调权限；保留既有 DSH 语义 |
| 入站媒体 | 相册合并、部分连续文本合并、贴纸和多种音视频处理，可选本地 Bot API | 接收图片、文档、语音、音频、视频，按单条 update 处理，已有 STT。无法处理的种类有诊断分类，下载失败主要写日志 | 相册一次提交，失败对用户可见，增加最大体积、流式落盘和有用的媒体类型 |
| 出站媒体 | 原生照片、相册、视频、动画、音频、语音气泡与普通文件 | DSH `present` 交付物由 Telegram `sendDocument` 发送 | 保留结构化交付物来源，按媒体类型选择接口并回退文件；TTS 作为明确启用项 |
| 接收与网络 | 长轮询或 Webhook、长轮询健康探针、重连和出站恢复、Bot 级收据、代理和可选连接备援 | 长轮询、代理、可配置 API URL、持久游标和收据、进程心跳及 doctor；轮询串行处理 update，终稿账本重启时主要封口中断草稿 | 保留长期在线部署的长轮询；拆出持久接收和执行，增加探针、分片恢复和错误分类 |
| 通知与运维 | HOME 路由、Cron、直接发送和投递记录 | 已有按原始入口的调度投递、`/notify`、`/upgrade` 与重启后回报 | 复用当前调度权限，补送达状态和诊断；`/upgrade` 迁移依赖运维桥接计划 |
| 配置 | 平台配置、环境变量、BotFather 与仪表板 | 统一「个人助手 → 消息通道」页面，具有账号默认值和聊天/Topic 覆盖；默认装配注册一个 Telegram 适配器 | 继续使用现有页面和覆盖文件；按需引入多 Bot，先统一账号身份与状态分区 |

## 方案一览

| 顺序 | 交付范围 | 完成条件 |
| --- | --- | --- |
| 1 | Telegram 准入、路由校验、输入状态与共享限流 | 群内无误触发，多 Topic 不争抢终稿，配置可查可重置 |
| 2 | 持久接收队列、逐段出站账本、富文本结算 | 单个坏 update 不阻塞其他入口，网络降级、跨重启续发与投递待核对可分辨 |
| 3 | 私聊 Topic、引用回复、命令选择器、原生媒体 | 私聊可建多个会话或角色专席，一组附件提交一次，回复和交付物留在目标 Topic |
| 4 | 可选增强与部署验收 | 由部署需求决定 Webhook、多 Bot、本地 Bot API 或 TTS；核心路径通过真实私聊和群测试 |

以下各节定义完整范围、行为与验收。顺序反映依赖关系。

## 1. 准入、路由与交互

- 物理路由保持 Bot/账号、聊天、Topic 三层。会话键继续加上当前 owner 和角色所需的现有维度。引入 Telegram 目标对象，分开保存规范化 Topic、平台原始 Topic、发送锚点和聊天类型。编辑只使用聊天与消息 ID。论坛群 General 的发送与 typing 单独映射，私聊 Topic 按实际能力和字段映射。
- 新增加入项目配置的群默认「@本 Bot 或回复本 Bot」。专属 Topic 可设「授权成员可直接对话」，另提供禁用入口。保留已部署群的触发行为，Web 标明兼容继承，管理者可显式迁移。群/Topic 的许可与现有 owner 条件共同校验。解析正文、媒体 caption 的 Telegram 实体以及 `reply_to_message.from.id`，区分其他 Bot、匿名身份及普通正文中的名字。
- 指定其他 Bot 的命令和点名在进入会话、下载附件前结算。Bot 自身消息忽略。普通组内观察记录按明确启用设计，默认仅把通过门控的消息送入 DSH；免费响应 Topic 仍受已有 owner 限制。回调、配置和运维权限继续按各自身份和入口检查。
- `reply-to=off/first/all` 控制出站锚点。群默认首段回复原消息，私聊继承现有行为；可明确允许在原 Topic 内去掉已删除的锚点重试。当 Topic 无效，记录目标失效并引导修正，保持会话和投递目标一致。引用用户明确选中的内容时限制长度、保持原作者元数据，并沿用媒体、Harness 上下文与角色边界。
- 统一按钮注册需要的操作者、账号、聊天、Topic、当前会话/候选版本、有效期及消费状态。补 `/model` 与 `/sessions` 分页，`/agent` 固定入口只展示有效选择，`/think high` 和原有文本用法均保留。菜单提供私聊、群和按聊天可用命令，审批快捷入口复用现有明确请求 ID。菜单可见性与服务端授权分别校验。

## 2. 输入状态、Markdown 与流式传输

- 统一配置继续位于「个人助手 → 消息通道」。区分 `typing`（Telegram 输入指示，可加 `/display typing on|off`）、`progress`（等待、分析和工具阶段提示）、`reply`（流式或终稿）及 `replies`（保留全部公开阶段文本或最后回答）。修正安装指南中通用表把 Telegram typing 放进 `progress` 的描述。现有 `DSH_TELEGRAM_STREAMING`、`DSH_TELEGRAM_SHOW_THINKING` 和旧覆盖继续生效。
- 保留私聊默认 draft，以及群/Topic 默认 edit。每次回合优先复用所选传输。入站快速 typing、执行期间续期和草稿帧共用账号/物理聊天预算，同聊天各 Topic 共用平台配额。预览合并最新文本，typing 可跳过过期 tick，终稿、审批、取消反馈优先。按操作和 Bot API 回执处理 429，等待期无需连续发过时帧；编辑顺序按回合保护。
- 终稿由 Telegram 适配器按渲染类型规划分段。普通段继续使用现有 entities 渲染，表格、任务清单和其他 Rich 构件走能力探测后的 Rich Message；编辑流第一段支持 `editMessageText(rich_message)`，后续段按计划补发。富文本拒绝时降级为 entities，解析失败时降级为纯文本。图片/媒体和按钮保留其实际归属。
- 按代码块、段落、表格行以及平台实际大小分段。保持 UTF-16 entity 偏移、emoji、代码语言与有序段落。长输出仍在生成时展示已产出的正文，超长内容可选保存为 Markdown 附件，不以截断掩盖丢失。极长富文本可回退至普通分段。Rich Draft、消息反应和 Telegram 原生取消按钮作为可选能力，优先建立稳定的纯文本预览与最终态。
- 严格仅最终回答继续使用 DSH 持久回合事件识别末段，预览仅在可证明公开可展示时发送。取消绑定 DSH 当前回合与有权操作者，复用 `/stop` 的原生受理和终止事件。思考提示只渲染阶段名，工具详情来自已有受控事件。

## 3. 私聊 Topic 和媒体闭环

- 管理者可从 Web 创建固定角色 Topic，先用 `getMe` 展示 BotFather 私聊 Topic 能力状态。复用现有 `roleBindings` 与工作区规则。普通私聊根入口保持可用；显式启用后，根入口可配置为会话列表。
- 私聊支持 `/topic status`、`/topic new [名称]` 和 `/topic list`。Topic 内沿用 `/new` 与 `/sessions`。恢复自己已有的 Telegram 会话需明确选中，校验账号、owner、角色工作区、运行状态和旧绑定；已有活动路由时提示去原入口，迁移时明确更换目标并保留历史引用。群已有 Topic 可发现、命名和配置，创建或重命名需要管理员授权。
- 相册组键使用 Bot/账号、chat、Topic、发送者和 `media_group_id`。合并原始顺序和有效 caption，默认短静默窗口并设置硬截止。组内接收使用独立持久收据，提交使用稳定相册 ID；重复更新或重启仍聚合一次。手动发送的单张照片，以及其他聊天的命令和审批可独立受理。
- 入站采用限体积与限并发的临时文件流写入，成功后安全发布至收件箱并上报实际媒体类型。失败时展示缺失项和原因。文本和已可用附件仍能提交；只有缺失附件时提示补传。云 API 的 `getFile` 下载上限为 20 MB。本地 Bot API 另行显式启用，设置自己的允许目录、应用限额与配额。[Telegram 文件接口](https://core.telegram.org/bots/api#file)
- 出站复用 `present` 交付物与现有授权，按类型尝试图片、视频、音频、语音或相册，再回退为文档。处理媒体格式、数量、大小和内容降级。语音入口延续已有 STT 并保留原文件；TTS 需要单独设置服务、格式和是否附带文本。

## 4. 接收连续性与投递恢复

- 长轮询保持常驻部署默认。接收模块先验身份和格式，再分批持久提交到有界接收队列，确认游标后按路由受理至 DSH；执行前再次验证授权。高水位的推进以已持久的连续接收范围为准。保留重试、拒绝、失效和隔离失败状态，避免一条附件请求卡住其他聊天和按钮。
- 使用 `getMe.id` 识别稳定 Bot 身份。Token 轮换继续使用同 Bot 状态，新 Bot 使用新命名空间，旧收据迁移兼容。Telegram 服务器最多保留更新 24 小时，并在至少一周没有新更新后可能重新随机选 ID，因此需要可回退的轮询代次和有时效的收据。保持当前格式可迁移，按实际停机、平台返回及接收时间测试游标重建。[Telegram 更新契约](https://core.telegram.org/bots/api#update)
- 识别网络错误、限流、失效 Token、并发轮询、残留 Webhook 和聊天/Topic 不可达。记录最近成功轮询、Bot 身份、当前退避、连续失败原因、接收和出站队列深度。代理配置与日志脱敏保持统一。必要时重建连接；对明确冲突给出诊断。Webhook 有实际部署需求时再接入，使用独立路径、密钥校验与相同接收队列，成功回执以持久接收为准，同 Bot 与轮询互斥。
- 最终投递按 `session/turn/segment` 持久记录文本、媒体及目标路由。每段状态区分待发、确认送达、可重试失败和确认未知。可确认未发送的段可续发；拿不到结果的发送保留待核对，避免自动重发形成双终稿。已确认的编辑可按同一消息 ID 重试，已确认的分段和媒体无需重发。恢复时复检 owner、Topic 和角色归属。保留 `/retry` 的模型重跑语义，另提供受限投递状态与送达重试入口。
- 通知、定时任务、文件和 `/upgrade` 回执共用 Telegram 目标映射和限流，原有 DSH 调度权威、Rust 维护窗口与回滚保持在各自层。将 `channel-core` 中新增的通用生命周期钩子放在现有插件架构的 M1b 扩展点，Topic、Telegram 传输和渲染留在 Telegram 包，`/upgrade` 移交 M2a 运维桥接。

## 可选能力的适用场景

| 能力 | 采用条件 |
| --- | --- |
| 多 Bot 账号 | 私聊专席和独立 Topic 无法满足凭据、团队或部署隔离时引入。每个 Bot 有独立白名单、接收状态、投递账本及健康状态；同一 Bot 一次只启一个入站消费者 |
| Webhook | 需要休眠唤醒、托管平台主动投递或集中入口时启用；常驻自托管走现有长轮询 |
| 直连备援 | 仅在目标部署确有 DNS 或路由问题时评估，连接切换保留原 TLS 主机校验。监测长轮询和出站分别能否工作 |
| 观察群对话、Guest、Inline | Hermes 具备此类扩展入口。需要共享群上下文或公开使用时单独评估数据范围、触发与访问策略 |
| 文本消息合并 | 在用户经常连续补充文字时可显式开启，仅合并同人、同 Topic 的短窗口消息。命令、审批、取消和有明确引用的消息各自受理 |
| 语音合成、反应和 Rich Draft | 在原生媒体与终稿已稳定后按入口开启。平台拒绝、频控或缺少依赖时继续正常交付正文 |

## 配置实施与验收

| 验收面 | 场景和通过条件 |
| --- | --- |
| 群聊与路由 | 独立的私聊、群 General、两个群 Topic、两个私聊 Topic。业主/其他用户/其他 Bot/过期按钮分离。用一个命令和一个文件验证目标，验证权限撤销后旧交互拒绝 |
| 流式与渲染 | 私聊草稿和群编辑。同一聊天两个 Topic 并发，注入 429、草稿拒绝、编辑失败、删除引用。最终正文完整，有明确降级和失败状态。隐藏进度时仍按独立 typing 设置，提问和审批可达 |
| Markdown | 表格、任务清单、代码块、公式、emoji 和长文。新发与编辑终稿一致，降级后无乱码、缺段或重复终稿 |
| 媒体 | 混合相册、同一相册重投、语音转写、文档、超限或部分文件下载失败。预期单次提交，原文件和重试信息能回读 |
| 恢复 | 停在接收入队后、DSH 受理后、传完第 1 段后、HTTP 结果未知时分别恢复。会话执行最多一次的约束由稳定 DSH 请求键承担，投递仅自动续发可确认未发送的段 |
| Web 与兼容 | 统一页面显示继承来源、有效状态和帮助。验证已有 `settings.json`、`reply-settings.json` 和入口覆盖数据、旧 BotFather 权限与禁用功能的降级路径 |
| 发布 | 模拟 Bot API 和固定版本 DSH 回归先行，真实 Telegram 客户端核对私聊/群组与各端表现，覆盖至少一个普通用户和权限管理入口。核心改动同时回归企业微信的投递与审批 |

本次现状核对运行了 Telegram 适配器、渲染、入站 typing 与出站测试，共 97 项通过。待实施方案的验收矩阵需要在功能实现后执行。

## 源码与协议索引

- 本项目：[适配器](../../packages/channel-telegram/src/adapter.js)、[传输](../../packages/channel-telegram/src/transport.js)、[归一化](../../packages/channel-telegram/src/normalize.js)、[入站](../../packages/channel-core/src/inbound.js)、[出站](../../packages/channel-core/src/outbound.js)、[插件化计划](plugin-architecture-plan.md)。
- Hermes：[Telegram 适配器](https://github.com/NousResearch/hermes-agent/blob/90f5ed2c426c6eb41f8975d243e4f697033ee760/plugins/platforms/telegram/adapter.py)、[私聊 Topic](https://github.com/NousResearch/hermes-agent/blob/90f5ed2c426c6eb41f8975d243e4f697033ee760/gateway/run_topics.py)、[相册合并](https://github.com/NousResearch/hermes-agent/blob/90f5ed2c426c6eb41f8975d243e4f697033ee760/plugins/platforms/telegram/telegram_media_group.py)、[Draft 与 typing 配额](https://github.com/NousResearch/hermes-agent/blob/90f5ed2c426c6eb41f8975d243e4f697033ee760/plugins/platforms/telegram/telegram_draft_budget.py)、[更新收据](https://github.com/NousResearch/hermes-agent/blob/90f5ed2c426c6eb41f8975d243e4f697033ee760/plugins/platforms/telegram/update_admission.py)、[投递账本](https://github.com/NousResearch/hermes-agent/blob/90f5ed2c426c6eb41f8975d243e4f697033ee760/gateway/delivery_ledger.py)。
- 文档：[Hermes Telegram 使用说明](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/telegram)、[Telegram Bot API](https://core.telegram.org/bots/api)、[Telegram 草稿限流](https://core.telegram.org/api/bots/ai)。
