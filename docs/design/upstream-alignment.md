# 远程工作助理的上游能力对照与架构收敛计划

2026-12-13 · 修订 1.1 · DSH `0.3.0-rc.1`

**产品目标是让用户通过日常 IM 远程使用工作环境中的 DeepSeek Harness（DSH），从安排工作、跟进执行到收到成果。** 原生 IM 使用独立 Profile；现有 Telegram、企业微信和 Discord 保持原入口。两者使用同一套 DSH 会话与工作区能力，不复制机器人或互相转发任务。

**实施前提**：按 DSH 核心链路默认可用来设计，核对固定版本源码和受影响的配置、接口与定向回归。真实账号、跨端联调和部署后的反馈用于后续改进，不是重构前置。本文不代表已完成实机验收或部署。

## 1. 判断依据

| 对象 | 评估时的状态 | 对规划的影响 |
| --- | --- | --- |
| Assistant | 本轮起点 `73c334b`，运行实现与 `c04d40a` 相同 | 已有实例不自动切换入口，不迁移凭据、会话、未完成任务或送达记录 |
| DSH | [dsh-v0.3.0-rc.1][upstream]，`bb6cdc3826`，与[项目基线](../../deploy/gen-preset.mjs)一致 | 本地上游的 `packages/` 和 `vendor/im/` 与标签一致。IM 等实验性接口需随版本复查 |
| 发布与部署 | 开发分支不等于已发布版本 | 以对应 Release 的 `release-manifest.json` 核对助手提交和 DSH 基线 |

按以下顺序选择实现方式。

1. 上游能满足场景时直接使用。可以通过 Profile、Bundle、Preset 或补丁配置的能力，优先配置。
2. 能力有缺口时先找公开扩展点，只补缺失行为。通用缺陷可向上游反馈。
3. 暂无合适接口时，独立实现所需能力，记录输入输出、持久化数据、替代条件和验证用例。
4. 上游能力增强后，沿用同一组用户场景复测。部分覆盖就收缩，完全覆盖且数据迁移可行时移除重复实现。

是否保留既有设计取决于用户体验、授权边界、可靠性和维护成本。模块数量、旧接口兼容率和代码删除量均不单独作为验收目标。

## 2. 从工作场景定义验收

下面是产品目标，不是所有入口都已支持的功能清单。原生入口先限定一位用户、一个私聊、一个专用机器人和一个工作目录。现有通道保留各自的平台能力。

| 场景 | 用户能观察到的结果 |
| --- | --- |
| 发起工作 | 手机 IM 直接提交任务，助理在选定工作区执行，回复包含结果与实际验证情况 |
| 跟进任务 | 可查询状态、补充要求、排队或取消。用户能区分已接收、执行中、已完成和未送达 |
| 提问与审批 | 原会话的授权用户能回答或拒绝。无人应答时遵循宿主策略，其他聊天和 Web 会话不误认领 |
| 切换工作 | 两个项目或话题可分别延续上下文。明确哪些历史、文件和偏好允许共享 |
| Web 接续 | 验证能否在 Web 查看并继续同一项工作，记录会话 ID、运行状态及后续回复去向 |
| 后台与定时工作 | 用户离开后任务能继续。完成时向约定目标通知，区分执行、成果检查和送达结果 |
| 附件与语音 | 文件、图片和语音能参与工作。转写失败时说明原因，保留可用原件 |
| 重启与恢复 | 能说明已接收、待处理和送达未知的消息如何恢复。恢复通知不重复执行工作 |

### 现有实例与新入口的区别

[新安装模板](../../deploy/templates/env.example)设置 `DSH_IM_DEVICE_MODE=strict`。[安装脚本](../../deploy/install.sh)只在环境文件缺失时复制模板。[设备模式](../../packages/channel-core/src/device-mode.js)还会保留迁移标记。因此新装默认值不能代表所有已有实例。

严格模式下，[通道入口](../../packages/channel-core/src/index.js)拒绝普通平台入站和附件，业务结果通过配对设备读取。[设备说明](../notes/device-companion.md)覆盖本机接口和 SDK，尚无配套移动客户端或跨机器通信。该路径无法单独满足手机 IM 直接工作的场景。

普通平台身份不等于设备签名。不要修改已有准入策略来开启原生 IM。它使用新的数据根和单独的机器人，只接纳配置的私聊与发送者，不提供聊天提权入口。

## 3. 消息与交付

### P0：独立原生 IM

按[原生入口指南](../notes/native-im.md)显式生成 `assistant-native`。它在基础组合之后装配[官方 IM Bundle][bundle]和[助手插件](../../packages/assistant-native-im/src/index.js)，不启动常规通道核心或共享消息入口。

| 环节 | DSH 负责 | 助手的选择 |
| --- | --- | --- |
| 准入 | [Connector][connector] 管理应用、凭据和启停；[IM Host][im] 处理接收、持久化和分发 | 只接受专用机器人的目标用户和目标私聊。保持独立存储，同一账号只运行一个入口 |
| 会话 | [Dispatcher][dispatcher] 和 [ImSessions][api] 托管会话、投递和命令 | 固定工作目录与模型，沿用 [`/status`、`/new` 等命令][commands]。用会话 ID 定位 Web 中的同一项工作，不创建镜像会话 |
| 交互 | DSH 的[审批][approval]和[提问][questions] | 在 Web 处理，不在 IM 和 Web 各消费一次 |
| 终稿 | 上游默认 `output: none` 不自动发终稿；[发送服务][send]按 `operationId` 记录结果 | 显式选用 `assistant-final`。按会话和回合关联 IM 输入，使用已提交正文，IM 工具只读。Web 输入不自动转回聊天，回执不明不重跑任务 |

### P1：已有入口

三个平台继续将事件交给 `channel-core`。适配器处理接收、归一化、分段和协议差异；[入站](../../packages/channel-core/src/inbound.js)统一提交 DSH 会话，提问与审批按会话和请求认领。[终稿投递](../../packages/channel-core/src/final-delivery.js)把执行完成与消息送达分开，保留原账号、聊天、话题和分段回执。

| 平台 | 保留理由 |
| --- | --- |
| Telegram | 保留 Bot API、话题、草稿和按钮。上游 [MTProto 适配器][telegram]的[配置][tgconfig]另需应用凭据，不能直接替换 Bot API |
| 企业微信 | 保留 HTTP 回调、智能机器人长连接、多实例与附件行为。上游 [WeCom 插件][wecom]主要提供 CLI、技能和授权 |
| Discord | 保留 Gateway、私聊、频道与线程的文本路由，不宣称支持平台语音或文件上传 |

平台接收确认不是任务完成，任务完成也不代表消息已送达。只续发明确未达的分段。遇到未知回执，先在原入口核对记录，不使用 `/retry` 重跑任务补通知。

## 4. P2：宿主能力与助手职责

| 范围 | 直接复用 | 保留的扩展及原因 |
| --- | --- | --- |
| Profile 与插件 | DSH 的 [Bundle、插件安装与生命周期][plugins] | 用实例补丁选择组合，保留启动模式和可选通道。只安装原生宿主并不会自动启用 IM 或终稿 |
| 角色与工作区 | [Agent Preset][preset]、Session、`workspaceRegistry.resolveByPath` 与 `create` | [角色入口](../../packages/assistant-roles/src/agent-routing.js)记录角色与聊天的绑定。会话优先采用宿主实际目录和预设；共享目录不代表可跨用户读历史 |
| 任务与调度 | [Subagent][subagent]、[Team][team]、[Jobs][jobs]、[Schedule][schedule] 按各自生命周期工作 | [任务插件](../../packages/assistant-tasks/src/index.js)保留业务依赖、来源与[成果和送达检查](../../packages/assistant-tasks/src/outcomes.js)。读取子会话的活跃 Job 数量，不额外启动 Job。调度优先读取原生目录，来源不明的批次待核对，Web 任务不投到默认聊天 |
| 历史与记忆 | DSH `sessionQuery` 及现有 SQLite 索引 | [历史查询](../../packages/assistant-memory/src/history.js)限定当前私有会话；同一 `cwd` 不代表相同授权。可修订的长期偏好、可见范围与可选 Hindsight 独立保留 |
| 语音 | 已启用且就绪的 [speechToText][stt] | [聊天转写](../install.md#语音转写)单独选择启用。保留兼容 HTTP 或本地命令，不把已提交的音频转发给第二个提供商 |
| 身份与模型回退 | DSH 加载工作区指令、默认模型和[请求重试][retry] | 保留身份文本和显式配置的[备用路由](../../packages/assistant-startup/src/model-fallback.js)。同一步骤的宿主重试不重复执行已耗尽的备用链 |
| 进程与运维 | Cordis 负责插件生命周期，DSH CLI 负责安装插件 | 常驻实例仍需独占锁、有序停服和进程看门狗。运维桥只负责预检、一次确认和回报，不替代 Rust [升级事务](../../src/upgrade_transaction.rs) |

本地维护允许停服，按目标助手的 pin 核对 DSH；已匹配就跳过基座包更新。常规聊天升级不改基座，一体化部署会短暂重连，已配置[共享入口](../notes/shared-im-gateway.md)的实例在全部满足条件时才在线交接。两种确认方式共用升级入口，在线交接不自动降为停机维护。助手可恢复原 Profile，DSH 安装本身不另作备份或自动降级。

## 5. P3：清理与恢复

- **去掉重复处理。** 当前 DSH 通过注册表解析目录，不逐项读取路径；工作区仅在旧注册表缺失原生查询时才扫描列表。宿主负责读取工作区指令，启动器不重复读取 `AGENTS.md` 正文。升级按钮和文字确认走同一条调用路径。旧的单轮临时权限不再作为配置选项，见[会话权限](../install.md#消息通道会话权限)。
- **保留状态。** 不迁移既有 Profile、入口绑定、任务、调度来源和送达账本。停用前先处理待答请求并确认在途事项，切回时保留原数据根、账号和凭据。独立原生入口停用时只停止该进程，不向常规实例导入其数据。常规入口按平台独立启停；替换代码走受管升级，不靠并行启动同一机器人切换。
- **判断何时可删。** 每次更新 DSH 基线时复核公开接口、Profile 装配、旧配置引用与未完成工作。无调用且无持久状态依赖的重复实现可直接清理。仍有状态或平台差异的扩展，仅在有等价替代和恢复办法时移除。
- **按问题定位。** 收不到请求先核对入口与准入；工作区、权限或审批异常先对照原会话；工作已完成却没收到结果先核对原目标与回执。实机问题按部署反馈跟进，见[待办](backlog.md)。

[upstream]: https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-rc.1
[im]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/im/README.zh.md
[connector]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/im-connector/README.zh.md
[bundle]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/im-bundle/cordis.patch.yml
[api]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/im/src/api.ts
[commands]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/im-session-commands/README.zh.md
[approval]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/interaction/user-approval/README.zh.md
[questions]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/interaction/user-questions/README.zh.md
[send]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/im/src/send.ts
[dispatcher]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/im/src/dispatcher.ts
[telegram]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/vendor/im/adapter-telegram/src/index.ts
[tgconfig]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/vendor/im/adapter-telegram/src/config.ts
[wecom]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/connector/wecom/README.zh.md
[plugins]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/boot/plugin-manager/README.zh.md
[preset]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/preset/agent-preset-registry/README.zh.md
[subagent]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/subagent/subagent/README.zh.md
[team]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/team/agent-team/README.zh.md
[jobs]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/jobs/jobs/README.zh.md
[schedule]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/schedule/schedule/README.zh.md
[stt]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/speech-to-text/README.zh.md
[retry]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/llm/llm-retry/README.zh.md
