# 远程工作助理的上游能力对照与架构收敛计划

首轮规划于 2026-12-13 制定，进度更新于 2026-12-24。

## 当前进度

第 5 阶段核查已完成，第 6 阶段持续跟随上游。当前基线为 DSH `0.4.0-alpha.1`（已完成 Thread-as-Chat 原生 IM 适配，并清理未合入上游的无损交接实验与候选补丁）。T01～T05 已部署。T06～T10 已列为[下一步计划](../design/next-steps.md)，暂缓执行。恢复后按本机离线、隔离 DSH 集成、真实平台集中验收三层验证远程工作流程，状态见[工作清单](../design/backlog.md)。

| 阶段 | 状态 | 结果 |
| --- | --- | --- |
| 0 确认需求 | 已完成 | 以 IM 发起、跟进、交付和 Web 接续为验收场景 |
| 1 官方能力验证 | 已完成 | 已核对固定版本源码、Profile 装配和离线行为 |
| 2 最小工作助理 | 已验收 | 用户确认通过 |
| 3 平台迁移 | 已完成 | 统一使用 DSH 原生 IM，保留必要的平台协议适配 |
| 4 业务收敛 | 已完成本轮范围 | 按场景明确宿主与扩展职责 |
| 5 清理重复实现 | 已完成本轮核查 | 用户确认命令行为、附件等交互和重复能力三项核查完成，见[核查记录](../design/native-im-parity.md) |
| 6 持续跟随上游 | 进行中 | 按版本变化和实际使用反馈复查受影响的能力 |

## 首轮规划背景

> 本文保留为重构前的设计与验收依据。实际装配与未覆盖项见[原生 IM 架构](../design/native-im-architecture.md)及[功能等价核对](../design/native-im-parity.md)。当前决策不把真实机器人联调作为代码合入前置，但不取消原有使用场景的等价验收。设备配对和 Assistant 自有权限层是明确移除项，DSH 原生准入、权限与审批保留。

**产品目标是让用户通过日常 IM 远程使用工作环境中的 DeepSeek Harness（DSH），从安排工作、跟进执行到收到成果。** 以下各节保留首轮评估时的版本、假设和退出条件，供后续升级时对照。

## 1. 判断依据

| 对象 | 评估时的状态 | 对规划的影响 |
| --- | --- | --- |
| Assistant | `main`，`c04d40a`，共 13 个业务包，另有 Rust CLI 和部署脚本 | 用于盘点已有行为、用户数据和迁移成本 |
| DSH | [dsh-v0.3.0-rc.1][upstream]，`bb6cdc3826`，与当时的项目基线一致 | 本地上游的 `packages/` 和 `vendor/im/` 与标签一致。IM 等实验性接口需随版本复查 |
| 本机 Assistant 服务 | 评估时运行进程指向的安装包为 `0.3.0-alpha.1` | 不能据此认定已在 rc.1 上完成验收 |
| 本机 Desktop | 据环境同步，rc.1 已加载 IM Bundle 和智能体会话搜索，机器人未绑定，搜索未实测 | 独立 Assistant Profile 需单独装配，凭据、索引及 IM 存储分开 |

按以下顺序选择实现方式。

1. 上游能满足场景时直接使用。可以通过 Profile、Bundle、Preset 或补丁配置的能力，优先配置。
2. 能力有缺口时先找公开扩展点，只补缺失行为。通用缺陷可向上游反馈。
3. 暂无合适接口时，独立实现所需能力，记录输入输出、持久化数据、替代条件和验证用例。
4. 上游能力增强后，沿用同一组用户场景复测。部分覆盖就收缩，完全覆盖且数据迁移可行时移除重复实现。

是否保留既有设计取决于用户体验、授权边界、可靠性和维护成本。模块数量、旧接口兼容率和代码删除量均不单独作为验收目标。

## 2. 从工作场景定义验收

首个原型以一位已授权用户、一个测试机器人、一个工作区为起点。以下为建议的验收场景，范围在阶段 0 确认。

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

### 当前最直接的产品冲突

[新安装模板](../../deploy/templates/env.example)设置 `DSH_IM_DEVICE_MODE=strict`。[安装脚本](../../deploy/install.sh)只在环境文件缺失时复制模板。[设备模式](https://github.com/junjiangao/dsh-ai-assistant/blob/73c334bdb18c5f09e157be083b0d9d4a0afe5d8a/packages/channel-core/src/device-mode.js)还会保留迁移标记。因此新装默认值不能代表所有已有实例。

严格模式下，[通道入口](https://github.com/junjiangao/dsh-ai-assistant/blob/73c334bdb18c5f09e157be083b0d9d4a0afe5d8a/packages/channel-core/src/index.js)拒绝普通平台入站和附件，业务结果通过配对设备读取。[设备说明](https://github.com/junjiangao/dsh-ai-assistant/blob/73c334bdb18c5f09e157be083b0d9d4a0afe5d8a/docs/notes/device-companion.md)覆盖本机接口和 SDK，尚无配套移动客户端或跨机器通信。该路径无法单独满足手机 IM 直接工作的场景。

建议验证普通 IM 在明确的用户、聊天、工作区与 DSH 工具权限下完成日常工作的可行性。逐项评估哪些操作确实需要额外确认或设备签名。设备配对可作为高可信访问选项。**本计划不变更现有授权设置，也不将普通 IM 身份视为设备签名的等价替代。** 已启用严格模式的实例若需切换，应明确告知权限变化并由管理员选择。

## 3. 优先验证的 IM 方案

候选链路由平台适配器和 Connector 接入 [IM Host][im]。宿主完成接纳、持久化与分发，插件通过 `im/message` 选择工作会话。DSH 执行工作，用户通过 IM 工具或输出渲染器收到结果。

| 环节 | rc.1 已有机制 | 首轮需要回答的问题 |
| --- | --- | --- |
| 机器人管理 | [Connector][connector] 管理平台注册、凭据、启停和接纳规则，[组合包][bundle]挂载飞书/Lark、QQ 与 Web 页面 | Assistant Profile 如何按需挂载，启动时规则是否先于适配器连接生效 |
| 消息接收 | 平台事件去重、持久化后 ACK、按聊天串行分发、失败后重试 | ACK 与工作完成分开展示。监听器重试沿用稳定投递 ID，验证重启后不重复提交 |
| 路由 | 命令或路由插件先处理，首个返回 `handled` 的监听器终止事件链。未接管的定向消息可交给 Dispatcher | 先实测默认行为。仅为工作区选择、隐私隔离或交互归属等明确缺口增加路由 |
| 会话 | [ImSessions][api] 支持 `ensure`、`deliver`、`deliveredTo`、聊天和线程绑定、工具限制及父会话 | 对照当前 [sessionController.prompt](https://github.com/junjiangao/dsh-ai-assistant/blob/73c334bdb18c5f09e157be083b0d9d4a0afe5d8a/packages/channel-core/src/inbound.js) 的插入与排队行为，验证 Web 可见性和旧会话接续 |
| 命令 | [官方命令插件][commands] 提供停止、重置、状态、帮助及命令透传 | 核对命令作用范围、管理员和回复目标，尤其是一个聊天绑定多个会话时 |
| 审批与提问 | DSH 提供 [审批][approval]、[提问][questions] 和 IM 交互事件 | 验证交互归属、取消、过期及 Web 分流，必要时补应答插件 |
| 输出 | 默认 `output: none`，智能体通过 IM 工具主动发送。指定渲染器可发布轮次输出 | 对比主动发送和自动终稿。测试普通回答、主动通知、进度、附件及工具已发送后的终稿 |
| 回执 | [发送服务][send]用 `operationId` 记录意图和结果 | 区分已确认、明确失败、部分发送及送达未知。相同 ID 返回原记录，流式发送不能按普通消息重放 |

### 需要单独验证的边界

- **会话共享。** [默认 Dispatcher][dispatcher]按接纳规则共享历史，多个聊天可进入同一会话。先验证单用户体验，再对比按工作区、聊天、话题划分的方案。若使用自定义路由，明确未接管消息是否允许进入默认分派。
- **权限。** 会话的 `writable` 限制与插件直接回复的接纳检查不同。机器人接纳、聊天读写、工具执行、私人记忆和历史访问分别核对。
- **交付。** 多个插件可以协作。按提交、命令、结果通知分别定义幂等键和恢复行为，不要求同一机器人所有环节由一个组件承担。
- **恢复。** 官方 IM 存储目录限单进程独占，流式输出不能跨重启续传。会话重置会更换 ID，旧任务的通知目标需单独验证。以用户可接受的中断时间评估[共享入口](https://github.com/junjiangao/dsh-ai-assistant/blob/73c334bdb18c5f09e157be083b0d9d4a0afe5d8a/docs/notes/shared-im-gateway.md)是否值得保留。

### 平台选择

| 平台 | 建议验证路径 |
| --- | --- |
| 飞书/Lark、QQ | 先选一个已有测试条件的平台，直接使用官方连接器建立参照，避免把适配器问题与助理业务混在一起 |
| Telegram | 官方 [MTProto 适配器][telegram]支持机器人和用户账号，[配置][tgconfig]另需应用 `apiId` 和 `apiHash`。比较补齐官方 Connector 和把现有 Bot API 传输接入官方体系两条路径。验收凭据成本、代理、话题、按钮、草稿、编辑、附件与恢复 |
| 企业微信 | 上游 [WeCom 插件][wecom]提供 CLI、技能和授权，不能据此认定覆盖机器人收发。评估复用现有协议实现并提供官方适配器与 Connector，验证多实例、回调、分段和送达未知 |
| Discord | 保留现有文本场景作为对照，待平台接入方式明确后验证私聊、频道与线程 |

## 4. 全项目能力对照

表中每项均为候选决策。已有功能见[插件目录](../../deploy/plugin-catalog.json)与[历史实现说明](implementation-notes.md)。

| 项目范围 | 优先复用的上游能力 | Assistant 可能仍需承担的职责与收缩条件 |
| --- | --- | --- |
| `assistant-core-bundle`、`assistant-bundle` | Profile、Bundle、Preset、[插件管理][plugins] | 保留可复现的组合、实例覆盖和模式门控。验证纯 Web、daemon、once、doctor 后简化生成补丁 |
| `channel-core` | IM Host、托管会话、命令、发送回执、IM 工具 | 逐项验证后移除重复的收据、会话提交与投递实现。剩余业务按缺口扩展，不预设保留统一核心 |
| `channel-telegram`、`channel-wecom`、`channel-discord` | 官方平台协议、适配器与 Connector | 按上一节的平台验收结果决定保留哪些传输与降级逻辑 |
| `assistant-roles` | [Agent Preset][preset]、Workspace、Session、Skills、工作区指令 | 项目映射到工作区，工作上下文映射到会话，能力组合映射到预设。再判断是否需要人格、快捷切换和独立设置页 |
| `assistant-tasks` | [Subagent][subagent]、[Team][team]、[Jobs][jobs]、[Schedule][schedule]、[Workflow][workflow] | 已使用原生调度和部分委派。分别验证跨目录权限、长期任务归属、成果检查、通知目标与送达，避免把不同生命周期视为等价 |
| `assistant-memory` | [会话搜索][search]、工作区指令和 Skills | 结构化偏好、长期事实、记忆修订、可见范围与可选 Hindsight 按需保留。历史回忆优先查询原始会话 |
| `assistant-stt` | [转写服务][stt]、DeepSeek 和 SenseVoice Provider | 先验证 `ctx.speechToText`，语音附件处理留在 IM 层。自定义 HTTP 和本地命令仅补缺失 Provider |
| `assistant-startup` | Agent Instructions、默认模型、[LLM Retry][retry]、CLI | 保留必要身份和启动配置。官方请求重试与[跨模型回退](../../packages/assistant-startup/src/model-fallback.js)分别验证，测量叠加后的尝试次数、等待时间和费用 |
| `assistant-runtime` | Cordis 生命周期、服务注册和宿主诊断 | 复查自建生命周期、锁、元数据与诊断。按常驻服务的故障恢复需求决定守护能力 |
| `assistant-ops-bridge` | 命令注册、插件与配置管理 | 仅保留确有需求的受控运维入口，分别评估插件启停和整套部署升级 |
| Rust CLI 与 `deploy/` | DSH CLI、宿主启动、插件安装 | 保留 Linux 服务、实例隔离、备份恢复及[升级事务](../../src/upgrade_transaction.rs)中未被覆盖的部分 |

### 两项容易误判的能力

**会话搜索与长期记忆。** 当前[基础补丁](../../packages/assistant-core-bundle/cordis.patch.yml)已配置 `session-query-sqlite`。智能体的[搜索组合包][searchbundle]另有隔离的查询服务，默认索引为内存。需要持久化时为 Assistant 单独配置路径，验证重启检索。跨会话查询要求相同 `cwd`，该条件不能表达同目录下不同用户的授权范围。验证前不统一开放私人历史。

**工作执行与通知。** [现有任务实现](../../packages/assistant-tasks/src/index.js)在调度创建时记录来源。[任务结果](../../packages/assistant-tasks/src/outcomes.js)另行区分执行、成果和送达。应以后台任务、定时任务、会话重置后回传三个场景验证上游覆盖，不能仅凭官方已有调度器就移除来源绑定。

## 5. 执行顺序与退出条件

| 阶段 | 工作 | 进入下一阶段的依据 |
| --- | --- | --- |
| 0　确认需求 | 将第 2 节场景分为首版必需、可选和实验，明确授权范围、首个测试平台及可接受的中断时间 | 每项必需场景有可观察结果，列出不再要求沿用的旧行为 |
| 1　官方能力验证 | 匹配 rc.1 的独立 Profile 先运行官方组合，记录默认结果，再逐个加入最小扩展 | 逐项标明原生满足、配置满足、需扩展、受阻或未测，给出证据与限制 |
| 2　最小工作助理 | 打通 IM 指令、DSH 会话、工具执行、交互确认、结果回传和 Web 接续 | 一项真实工作可从手机发起并跟进到完成。说明重启、取消和无法送达时的用户体验 |
| 3　平台迁移 | 以官方平台结果作参照，依次比较 Telegram、企业微信、Discord，复核飞书和 QQ | 每个平台单独记录功能差异、部署成本、旧数据处理与可恢复切换方案 |
| 4　业务收敛 | 按工作区与预设、任务与通知、搜索与记忆、语音、模型和运维逐项评估 | 每项给出复用、补充、保留或移除决定及理由，可独立交付 |
| 5　清理重复实现 | 核对调用方、旧配置、状态文件、未完成任务及回执，更新安装升级文档 | 替代路径完成对应场景验收，旧数据有明确处理方式，再移除旧代码 |
| 6　持续跟随上游 | 每次基线升级复查公开接口、实验插件、默认行为及新增能力 | 更新对照记录，明确本轮可收缩项和仍存在的缺口 |

### 首轮验证记录模板

每次实验记录 DSH 版本、Profile 组合、平台、授权范围和测试时间。使用隔离的实例目录与测试账号，保留现有服务和用户数据。无真实平台条件时，区分模拟结果与待实测项。

| 场景 | 官方默认行为 | 最小配置或扩展 | 证据与未测部分 | 去留决定 |
| --- | --- | --- | --- | --- |
| 手机发起工作并在 Web 接续 | 待测 | 待定 | 核对会话标识、工作目录、回复目标 | 待定 |
| 交互确认后继续执行 | 待测 | 待定 | 核对应答归属、过期与取消 | 待定 |
| 重启后接收后台结果 | 待测 | 待定 | 核对执行次数、回执和原聊天 | 待定 |

在阶段 1 得出结论前，建议将新增开发集中在验证所需的最小范围。现有缺陷修复照常进行。本文不授权变更生产配置、迁移凭据或停用现有通道。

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
[workflow]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/workflow/workflow/README.zh.md
[search]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/tool-session-query/README.zh.md
[stt]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/speech-to-text/README.zh.md
[retry]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/llm/llm-retry/README.zh.md
[searchbundle]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/session-search/cordis.patch.yml
