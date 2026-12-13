# dsh-ai-assistant 仓库开发约定

## 产品目标与设计原则

本项目通过 DeepSeek Harness（DSH）的 `assistant` Profile 提供远程工作助理。用户应能从日常 IM 直接安排工作，让 DSH 在指定工作区执行，随时跟进、补充要求、回应提问与审批、取消任务并收到成果。需要时可从 Web 查看或接续工作。以这些用户场景评价方案，具体实现可以改变。

**优先复用 DSH，按缺口扩展，随上游演进收缩自研范围。** 新增能力、架构调整和宿主升级按以下顺序决策：

1. 先明确用户要完成的工作和可观察的验收结果。核对目标版本的上游源码、文档和实际装配，区分上游已有、当前 Profile 已启用和真实环境已验证。
2. 优先直接使用 DSH 的模型、工具、会话、工作区、权限、调度、IM 和 Web 能力。可通过 Profile、Bundle、Preset 或 Patch 满足的需求优先配置，避免另建平行体系。
3. 上游只能满足部分需求时，通过公开接口和插件扩展缺失行为。确需独立实现时，说明具体缺口、职责边界、数据归属和后续替代条件，避免依赖上游私有安装布局。
4. 每次升级 DSH 基线时复查相关自研功能。用相同场景验证覆盖程度，部分覆盖就缩小扩展，完整覆盖后处理旧配置、数据和未完成工作，再移除重复实现。

## 后续工作边界

- 规划与选型以[远程工作助理架构收敛评估](docs/design/upstream-alignment.md)为入口。按目标版本的 DSH 默认核心链路可用来设计，以源码契约和受影响的定向检查为依据。真实机器人、全平台联调和部署反馈不是重构前置；不得把设计假设写成实测结果。
- 现有架构和历史设计用于理解行为、回归风险和迁移成本。`channel-core`、角色体系、设备配对、共享网关、投递账本及各自存储均可重新评估。无需为保留旧模块而增加抽象，也无需为接入上游而一次性重写。日常缺陷修复按实际影响处理。
- 机器人、聊天、工作区、会话与智能体的对应关系由场景决定。允许多个插件协作，明确各次提交、命令和投递的作用范围与幂等行为。分别核对聊天准入、工具权限、历史与记忆可见范围、审批归属和结果去向。
- 日常 IM 直接工作是产品目标。评估设备签名等增强措施时，区分日常工作和高权限操作。现有严格模式见[设备说明](docs/notes/device-companion.md)，不得静默降低既有实例的授权要求。
- 开发和生产迁移分别按任务授权执行。[独立原生 IM 入口](docs/notes/native-im.md)隔离实例目录、机器人、凭据、索引和 IM 存储。设计文档中的候选方案不代表已批准停用通道、迁移数据、修改运行实例或对外发送消息。

## 当前实现与源码入口

宿主基线为 DSH `0.3.0-rc.1`，版本由 [preset 生成器](deploy/gen-preset.mjs)定义，安装与升级据此核对 DSH 版本及安装树。JavaScript 使用 ESM 与 JSDoc，Node.js 与包管理器要求以 [package.json](package.json) 的 `engines` 为准。插件服务端运行时依赖限于 Node.js 内建模块与本仓库包。Rust 运维 CLI 的最低版本见 [Cargo.toml](Cargo.toml)。

| 模块 | 职责及入口 |
| --- | --- |
| `assistant-core-bundle` / `assistant-bundle` | 基础组合插入唯一可选槽位并配置 Web/模式门控，全功能组合启用能力；[补丁生成器](deploy/plugin-bundles.mjs)与[目录](deploy/plugin-catalog.json)是生成补丁的修改入口。基础组合携带 standard preset，旧路径保留兼容镜像。 |
| `assistant-runtime` | [中立运行时](packages/assistant-runtime/src/index.js)唯一解析模式并提供诊断注册表及进程守护、有序停服；共享工作区、代理与状态文件辅助函数，无通道包依赖。 |
| `assistant-startup` | [启动入口](packages/assistant-startup/src/index.js)消费运行时模式并注册身份、执行一次性任务和聚合诊断，独立的[模型回退插件](packages/assistant-startup/src/model-fallback.js)接入宿主模型流。 |
| `channel-core` | [插件入口](packages/channel-core/src/index.js)装配会话路由、收据、投递账本、限速、提问与审批，扩展注册表与通用会话策略。[入站](packages/channel-core/src/inbound.js)向 DSH 提交会话消息，[出站](packages/channel-core/src/outbound.js)消费宿主事件。 |
| `channel-telegram` / `channel-wecom` / `channel-discord` | 实现 [Telegram](packages/channel-telegram/src/index.js)、[企业微信](packages/channel-wecom/src/index.js)和 [Discord](packages/channel-discord/src/index.js) 的传输、归一化、渲染和平台交互，通过 `channelCore.registerAdapter` 接入核心。 |
| `assistant-native-im` | [独立入口](deploy/native-im.mjs)仅用于 `assistant-native`，复用 DSH 的 Connector、托管会话与输出；不与现有平台入口争用账号。 |
| `assistant-ops-bridge` | [运维桥](packages/assistant-ops-bridge/src/index.js)通过扩展 API 注册 `/upgrade` 和确认回调，[管理器](packages/assistant-ops-bridge/src/manager.js)保留受限 argv 与升级状态文件契约。 |
| `assistant-tasks` | [任务能力](packages/assistant-tasks/src/index.js)独立提供角色委派、结果读取与调度路由；通道为可选注入。 |
| `assistant-stt` | [独立转写插件](packages/assistant-stt/src/index.js)可选接入核心入站转换与状态项，单独注册 doctor 探针；显式启用时优先使用[原生转写](packages/assistant-stt/src/native.js)，[兼容转写器](packages/assistant-stt/src/transcriber.js)实现 HTTP / 本地命令。 |
| `assistant-roles` | [中性角色服务](packages/assistant-roles/src/index.js)提供人格、工作区、Web 配置与会话作用域；可选接入核心命令。 |
| `assistant-memory` | [记忆插件](packages/assistant-memory/src/index.js)提供长期记忆读写工具和动态提示词注入，从可选角色服务获取角色或任务记忆作用域。 |
| `src/` / `deploy/` | [Rust CLI](src/main.rs)提供运维入口，[升级事务](src/upgrade_transaction.rs)负责切换、回滚和恢复。[安装脚本](deploy/install.sh)装配 Profile、实例文件与 [systemd 用户单元](deploy/systemd/dsh-assistant.service.in)，[升级脚本](deploy/upgrade.sh)负责运行时准备及 Profile 安装等步骤。 |

`assistant` Profile 按 `dsh-base` → `dsh-web-app` → `assistant-core-bundle` → 按需能力包 / `assistant-bundle` 加载，随后应用 Profile 补丁、`$DSH_HOME/cordis.patch.yml` 和显式 `--patch` 覆盖。daemon 在同一 DSH 进程内运行 Web、调度和启用的通道。`--once` 和 `--doctor` 保留身份与记忆装配，关闭 Web 服务、调度和通道。

仓库根 `AGENTS.md` 供维护本仓库的开发代理使用。[部署模板](deploy/templates/AGENTS.md.tmpl)由安装器在文件缺失时写入实例的 `$DSH_HOME/AGENTS.md`。实例数据、身份、用户配置和凭据留在各实例目录，凭据环境文件权限为 `600`。实例补丁写入对应 Profile。

## 修改前查阅

| 修改范围 | 入口文档 |
| --- | --- |
| 通道、会话、事件、审批和调度 | [DSH 接口契约](docs/notes/dsh-api-contract.md) §3–7、§13–14、§17，以及 [Profile 设计](docs/design/v4-定稿与实施计划.md) §7。 |
| 插件化扩展点与适配器注销 | [消息通道扩展契约](docs/notes/channel-extension-contract.md)和[重构计划](docs/design/plugin-architecture-plan.md) §4.3–4.4，M4b 生命周期协议与超时封口。 |
| 通道适配器、入站回调和平台降级 | [ChannelAdapter 契约](packages/channel-core/src/protocol.js)、DSH 接口契约 §18 和[消息通道设计](docs/design/reliable-upgrade-and-messaging.md)。 |
| 工具、动态提示词、角色委派和 Web 设置 | DSH 接口契约 §16、§20–21 和[角色与后台任务设计](docs/design/agent-delegation.md)。 |
| Bundle、preset 或宿主版本 | [Cordis 补丁](packages/assistant-bundle/cordis.patch.yml)顶部说明、[生成器](deploy/gen-preset.mjs)的替换次数与引用校验，以及 DSH 接口契约 §2、§9、§15、§24。 |
| 安装、服务生命周期、升级或备份 | [运维 CLI 设计](docs/design/rust-operations-cli.md)、[升级事务设计](docs/design/reliable-upgrade-and-messaging.md)和 DSH 接口契约 §19。 |

[实现说明](docs/notes/implementation-notes.md)记录已知限制与真实环境验收缺口，[Backlog](docs/design/backlog.md)记录待办。核对现状时以对应版本源码、配置和接口契约为依据。改动行为或接口时同步更新对应文档，区分已实现、待验证和候选方案。

## 维护现有实现时的约束

以下约定适用于仍在使用的实现。替换某条路径时，按目标版本的宿主契约验证新路径，保留必要的权限隔离、数据完整性和恢复语义，无需照搬原有内部机制。

- 带 carrier 的 DSH 事件使用 `ctx.on(name, fn, { global: true })`。IM 提问和审批还需 `prepend: true`，按会话绑定认领，未认领时调用 `next()` 交还宿主。
- Patch 按 row ID 覆盖，`config` 整段替换。启动模式的 `disabled: !!js` 只使用全局对象与进程参数或环境变量，求值时服务尚未注入。保持一次性模式下的 Web 启动行与依赖行成组门控。
- 入站先查收据和 owner 白名单，再下载附件。保持平台确认、通道收据与 DSH `requestId` 的各自语义。终稿按会话与回合结算，崩溃恢复只处理已有投递状态，不重放工具副作用。
- `channel-core` 的 JSON 状态快照用 [`writeJsonAtomicSync`](packages/channel-core/src/json-store.js) 写入。收件箱日志、记忆 Markdown 和升级事务沿用各自的持久化实现。
- 插件通过 `ctx.effect` 登记清理，由 DSH 启动器统一处理进程退出与信号。受管 daemon 由单一 systemd 用户单元托管，进程内 Worker 探测主线程停摆，systemd 按 `Restart=on-failure` 重启异常退出的实例。

## 开发与验证

- 初始化开发依赖时运行 `pnpm install`。Node.js 测试使用 `node:test`，用例位于各包的 `test/` 或 `deploy/test/`。按改动运行对应文件，例如 `node --test packages/channel-core/test/outbound.test.js`。需要假宿主时优先复用[现有实现](packages/channel-core/test/support/fake-dsh.js)。
- 修改 bundle、preset 或宿主基线时运行 `pnpm check:preset`，核对匹配基线的 DSH 安装树、快照与补丁引用。Shell 或 Rust 改动按实际影响选择脚本语法检查及相关测试，Rust 用例可使用 `cargo test --locked` 加测试名过滤。
- 根目录 `pnpm typecheck` 按 [tsconfig.json](tsconfig.json) 检查各包的 `src/`、`types/` 及 `deploy/*.mjs`。`pnpm test` 运行各业务包和部署的 Node.js 测试，`pnpm verify` 汇总两者及 preset 检查。无过滤的 `cargo test --locked` 运行整个 Rust 测试套件。仅在任务授权相应范围时运行这些全量命令，纯文档改动检查 diff、格式和引用。
- 真实 IM、模型、Web 和 systemd 行为以目标环境验收为准。安全问题仅采用静态分析、语法或类型检查、构建及不触发漏洞的常规回归。禁止漏洞复现、构造或运行利用载荷、模拟攻击及攻击性探测，同样适用于合成样本。

## Herdr 协作

使用 Herdr 协作时，`architect` 负责架构设计、任务规划、任务边界、验收标准、任务下发与二次复核收口，下发任务后**不监听或轮询执行进度**；`executor` 负责实现、文档更新、整体与全量测试验证及授权的实机部署验收；`reviewer` 负责独立只读审查代码与方案，不承担架构设计任务，不重复运行 `executor` 已附带的全量测试与语法/类型检查，仅针对具体疑点做最小定向核查。`executor` 完成实施与全量验证、`reviewer` 完成只读审查后，均须主动向 `architect` 上报结果与结论，由 `architect` 复核决策后续返工或收口。
