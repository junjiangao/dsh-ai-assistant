# dsh-ai-assistant 仓库开发约定

## 产品目标与设计原则

本项目通过 DeepSeek Harness（DSH）的 `assistant` Profile 提供远程工作助理。用户应能从日常 IM 直接安排工作，让 DSH 在指定工作区执行，随时跟进、补充要求、回应提问与审批、取消任务并收到成果。需要时可从 Web 查看或接续工作。以这些用户场景评价方案，具体实现可以改变。

**优先复用 DSH，按缺口扩展，随上游演进收缩自研范围。** 新增能力、架构调整和宿主升级按以下顺序决策：

1. 先明确用户要完成的工作和可观察的验收结果。核对目标版本的上游源码、文档和实际装配，区分上游已有、当前 Profile 已启用和真实环境已验证。
2. 优先直接使用 DSH 的模型、工具、会话、工作区、权限、调度、IM 和 Web 能力。可通过 Profile、Bundle、Preset 或 Patch 满足的需求优先配置，避免另建平行体系。
3. 上游只能满足部分需求时，通过公开接口和插件扩展缺失行为。确需独立实现时，说明具体缺口、职责边界、数据归属和后续替代条件，避免依赖上游私有安装布局。
4. 每次升级 DSH 基线时复查相关自研功能。用相同场景验证覆盖程度，部分覆盖就缩小扩展，完整覆盖后处理旧配置、数据和未完成工作，再移除重复实现。

## 当前边界与入口

- 以[原始上游能力对照](docs/archive/upstream-alignment.md)的使用场景为验收依据，对照[当前原生架构](docs/design/native-im-architecture.md)和[等价核对](docs/design/native-im-parity.md)。核对 DSH 固定标签、实际 Profile 和受影响的调用点；按宿主核心链路默认可用实施，不以真实部署或平台联调为重构前置，不把代码证据写成实测。
- 只有 `assistant` Profile。DSH 原生 IM 负责账号、准入、会话、命令与投递。工具权限和审批由 DSH 决定；不增加第二套通道核心、设备配对、授权或自定义审批。明确区分发送者、聊天、工作区和会话的范围，验证同一机器人下不同聊天、话题和发送者由原生托管会话隔离。
- 修改平台先看[扩展契约](docs/notes/channel-extension-contract.md)和[接入指南](docs/notes/native-im.md)。平台只处理协议；命令通过宿主注册。不得根据最近一次聊天猜测投递目标，部分送达或结果未知时不自动重放。
- [Profile 装配](deploy/profile-bundles.mjs)和[插件目录](deploy/plugin-catalog.json)决定加载顺序及能力范围。补丁按行 ID 覆盖，`config` 整段替换；一次性和诊断模式不得启动常驻服务。带 carrier 的宿主事件按接口使用 `{ global: true }`，清理通过 `ctx.effect` 注册。
- [角色](packages/assistant-roles/src/index.js)、[任务](packages/assistant-tasks/src/index.js)、[记忆](packages/assistant-memory/src/index.js)和[语音](packages/assistant-stt/src/index.js)按 DSH 会话及可用服务扩展。任务完成、产物验收、消息送达分别确认。
- [本机维护](docs/design/rust-operations-cli.md)允许停服；当前无原生 IM 无损交接，不在聊天中静默改为维护升级。变更代码不等于获准迁移数据、启用机器人、部署或发布。
- 本文件只供本仓库开发使用。部署时使用[实例模板](deploy/templates/AGENTS.md.tmpl)。实例身份、配置、环境文件和密钥不入库。旧设计文档只供追溯，当前任务见[待办](docs/design/backlog.md)。

## 开发与验证

- JavaScript 使用 ESM 与 JSDoc。工具版本见 [package.json](package.json) 和 [Cargo.toml](Cargo.toml)。用 `pnpm install` 准备开发依赖；按改动运行 `pnpm typecheck` 和定向 `node --test`，例如 `node --test packages/assistant-startup/test/plugin.test.js`。
- 修改 bundle、preset 或宿主版本时运行 `pnpm check:preset`。Shell 和 Rust 按影响范围做语法检查和 `cargo test --locked` 加具体测试名。文档改动检查格式与链接，不默认跑全量、热重载或实机测试。
- 安全问题只做静态检查及正常路径的离线回归，使用本地替身检查不可用状态。严禁漏洞复现、构造利用载荷、模拟攻击、扫描或压测，同样适用于合成样本。不要接入真实模型、机器人、主机或发送外部消息做默认验证。

## Herdr 协作

使用 Herdr 协作时，`architect` 负责架构设计、任务规划、任务边界、验收标准、任务下发与二次复核收口，下发任务后**不监听或轮询执行进度**；`executor` 负责实现、文档更新、整体与全量测试验证及授权的实机部署验收；`reviewer` 负责独立只读审查代码与方案，不承担架构设计任务，不重复运行 `executor` 已附带的全量测试与语法/类型检查，仅针对具体疑点做最小定向核查。`executor` 完成实施与全量验证、`reviewer` 完成只读审查后，均须主动向 `architect` 上报结果与结论，由 `architect` 复核决策后续返工或收口。
