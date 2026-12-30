# 原生 DSH 助手架构

本方案替代 1.1 中的双入口过渡设计。以 [DSH `0.4.1-alpha.1`][upstream] 为基线（`c66d0951286d8351e85186dc50d660ae2703ba4c`），按宿主核心链路可用设计。以下描述代码和接口，不代表已经发布、部署或用真实账号验收。

## P0：一个 Profile，一条消息路径

[安装器](../../deploy/profile-bundles.mjs)按 `dsh-base → dsh-web-app → dsh-im-bundle → assistant-core-bundle` 组装 `assistant`；`full` 再加入 `assistant-bundle`。官方 [IM Bundle][bundle] 与基座锁定同版。daemon 中的 Web 和机器人共享 DSH 会话；一次性和诊断模式关闭 Web、IM 与定时调度。

1. [Connector][connector] 管理机器人、平台密钥和连接生命周期。可选[本机首次配置](../notes/native-im.md)只调用原生创建接口，已有账号不覆盖。
2. [DSH IM][im] 根据来源、发送者和聊天决定准入；[dispatcher][dispatcher] 管理收件、工作区和会话。Assistant 的扩展按来源、机器人、发送者、聊天、话题、角色和工作区选择 DSH 托管会话，不再把相同来源当作相同工作。
3. [会话命令][commands]、[提问][questions]、[审批][approval]、沙箱和工具权限归宿主。助手不提供设备配对或独立权限体系。原生 `/permission` 可查询当前会话预设，已准入且可写的入口可直接切换当前会话预设（同时仍受宿主 `im-session-commands` 策略约束）。原有设备强认证需求不能用账号白名单替代。
4. [发送][send] 归 DSH。原生工具可直接回复；可选 [`assistant-final`](../../packages/assistant-native-im/src/index.js) 仅在当前回合明确认领且目标仍可写时投递终稿。不按全局最近聊天推断目标，不为补发而重跑工具。

## P1：仅扩展平台协议

官方提供飞书 / Lark 与 QQ。[上游 Telegram][tgconfig] 使用 MTProto，与 Bot API 不同；[上游企业微信][wecom] 不提供这里需要的应用回调和机器人长连接。助手通过[同一个适配器接口](../notes/channel-extension-contract.md)注册 Telegram Bot API、企业微信和 Discord。各平台只处理连接、事件与消息格式、附件和平台回执，不独立运行会话或执行命令。

## P2：宿主与助手的分工

| 直接使用的 DSH 能力 | 助手保留的扩展 |
| --- | --- |
| [预设][preset]、会话、工作区注册表 | [角色](../../packages/assistant-roles/src/index.js)关联人格、工作目录和模型；角色旧 preset/presetLocked 字段兼容读取但已退役，模式由入口配置、宿主默认与会话实际挂载决定 |
| [作业][jobs]与[调度][schedule] | [任务](../../packages/assistant-tasks/src/index.js)补充业务委派、结果与产物验收、来源和送达状态，不另建计时器调度任务 |
| Web 会话搜索与 `sessionQuery` | [私聊历史](../../packages/assistant-memory/src/history.js)按消息来源和记忆作用域核对归属，仅检索本人当前入口的可见记录 |
| [会话标题][titles]与共享辅助模型 | [IM 标题](../../packages/assistant-native-im/src/session-title.js)补齐 IM 来源，遵守用户改名和宿主标题优先级 |
| [WorkspaceFiles][workspace-files] | [终稿附件](../../packages/assistant-native-im/src/presented-files.js)固定声明时的会话、主机和文件，正文与附件分别记账 |
| [语音提供方][stt] | [转写工具](../../packages/assistant-stt/src/index.js)解析本轮 IM 附件，可选本机格式转换，不接入另一套外部转写服务 |
| [模型重试][retry] | [模型回退](../../packages/assistant-startup/src/model-fallback.js)按显式配置选择备用路由 |
| [插件安装和生命周期][plugins] | [本机 CLI](rust-operations-cli.md)负责用户服务、升级事务、看门狗、备份与恢复 |

### 0.4.1-alpha.1 接口复核

依赖对齐 `0.4.1-alpha.1`：IM Core `5.1.1-alpha.1`、Schemastery `3.21.1-alpha.1`、Cordis `4.3.1-alpha.1`。上游 Web 默认模式改为 `ptc`，`standard` 作为 legacy、`minimal` 隐藏、内置 `cordis` 移除；助手只维护一份 `preset-ptc` 覆盖（沿用上游 persona/注册器/tool-cua/插件管理条件，仅 `tool-ask-user` timed/60 秒），两个旧生成文件名保留为旧 CLI 发布兼容路径。角色 `preset`/`presetLocked` 退役；IM `/preset` 按宿主 `remoteExportList` 与传统模式开关给出候选，`/new` 按入口配置且不继承旧挂载；`sessionIdleTimeoutMs` 默认 `0`。PTC 嵌套工具优先通过原生 `tools/result` 的结构化值观测，缺失时用 `tool/ptc-dispatch-start`/`tool/ptc-dispatch` 补足尝试与来源，未知结果不视为成功。普通 timed 问题支持原入口按钮续答和失效反馈，审批文案覆盖整批调用且不接受迟答。机器人 `dispatch.agentPreset` 迁移与程序升级分离，需单独授权并在提交后执行；旧会话通过 DSH legacy 定义和单字段迁移记录兼容，不自动重写历史。

### 0.4.0-rc.1 接口复核

从 alpha.2 升级时同步 IM Core 5.1.0、Schemastery 3.21.0 和 Cordis 4.3.0。上游将 [LLM 映射声明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/docs/upgrade-guide/v0.4.0-alpha.3/llm-type-map-declarations/guide.zh.md) 移至 `@deepseek-ai/dsh-llm/types`。助手插件未扩充这些类型，Web 设置页也未使用消息列宽度变量。两套 Preset 仅来源版本变化，沿用现有 IM 托管会话、调度与投递接口，无需新增数据迁移。

### 0.4.0-alpha.2 接口复核

Web 侧栏使用 [session-search-sqlite][search] 的预热索引。该索引只收录 `source.kind === 'user'` 的用户输入，无法按 IM 入口限制私聊历史。`assistant` 保留按首次查询打开的 `session-query-sqlite`。宿主内建标题候选同样筛选 `user`，IM 标题扩展继续与内建标题共用 `session-title` 辅助模型。

Web 的命令和输入触发器沿用上游注册顺序。[Web 命令目录](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/client/ui-commands/src/client/service.ts)拒绝与客户端同名的宿主命令。Web 保留原生 `/model`，IM 将同名输入映射到 `assistant-model`，再经过宿主的权限检查和回执处理。Web 列表也能看到内部注册名，只有来自原 IM 入口的调用可以执行。

调度仍由 [DSH][schedule] 拥有。[结果路由](../../packages/assistant-tasks/src/schedule-routes.js)按执行会话处理 `workspace/session-stop`。停止活动或永久删除时清除本轮缓存，未发出的旧结果进入核对状态。普通归档、IM 重置和已确认的结果各自保留原处理路径。宿主保留任务状态和投递历史，助手保留创建入口和业务回执。

## P3：切换与恢复

移除独立 IM Profile、自建通道核心、自有配对与权限命令、在线运维桥和独立网关。新入口不导入旧的授权、凭据、投递或会话绑定。部署前按[切换说明](../install.md#从旧版切换)处理原实例；切换仓库代码不会替用户迁移生产服务。

现有 DSH IM 没有跨进程无损交接。本机维护和有明确断线提示的同基座聊天维护共用 CLI；不将其称为无损在线升级。可选的跨进程独立入口交接仍未覆盖，不静默改成停服。每次变更基座前复核 Bundle、Connector、命令和投递接口；上游能满足协议及恢复需求后再缩减扩展。

[upstream]: https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.1-alpha.1
[search]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/session-search/session-search-sqlite/src/extract.ts
[titles]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/session/session-title/src/index.ts
[workspace-files]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/api/workspace-files/src/scope-auth.ts
[im]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im/README.zh.md
[connector]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im-connector/README.zh.md
[bundle]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im-bundle/cordis.patch.yml
[commands]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im-session-commands/README.zh.md
[approval]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/interaction/user-approval/README.zh.md
[questions]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/interaction/user-questions/README.zh.md
[send]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im/src/send.ts
[dispatcher]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im/src/dispatcher.ts
[tgconfig]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/vendor/im/adapter-telegram/src/config.ts
[wecom]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/connector/wecom/README.zh.md
[plugins]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/boot/plugin-manager/README.zh.md
[preset]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/preset/agent-preset-registry/README.zh.md
[jobs]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/jobs/jobs/README.zh.md
[schedule]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/schedule/schedule/README.zh.md
[stt]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/speech-to-text/README.zh.md
[retry]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/llm/llm-retry/README.zh.md
