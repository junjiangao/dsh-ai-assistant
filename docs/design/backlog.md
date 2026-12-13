# Backlog（滚动清单）

此清单记录尚未完成的能力验证与候选工作。实现限制及权威未验证项见 [`docs/notes/implementation-notes.md`](../notes/implementation-notes.md)。变更验证遵循 [`AGENTS.md`](../../AGENTS.md) 约定：按影响范围执行最小必要定向验证，全量 `pnpm verify` / `cargo test --locked` 仅在明确授权范围内运行。

## DSH 原生能力与兼容入口

[架构与迁移说明](upstream-alignment.md)按 P0 原生 IM、P1 现有通道、P2 宿主复用、P3 清理记录实现与保留项。依据目标版本的源码契约与定向检查推进；下方真实账号、服务与多端场景仅用于部署后的反馈，不是本次重构的前置条件。反馈先按入口、会话与权限、结果投递定位，不重复执行已经完成的工作。

## 已有实现记录

### 插件化架构演进（M1a–M4b 全部完成）

2026-12-02 已完成 M1a：启动器解除全部通道包依赖，模式与诊断注册表归属 `assistant-runtime`，Telegram / 企微以独立 doctor row 注册探针。M1b 同日完成四类扩展点、回调票据、只读绑定查询、统一 owner 策略与适配器注销原语；接口见 [消息通道扩展契约](../notes/channel-extension-contract.md)。M2a 已抽离运维桥并保留升级状态文件兼容；M2b 已抽离 STT 并验证独立诊断和媒体转写接入；M3a 已抽离运行时守护和角色，M3b 已抽离任务与调度；M4a 已完成双组合、唯一槽位和递归依赖检查。2026-12-03 完成 M4b：通道有界排空、超时封口、停止隔离与同 ID 新代次重装；真实 Harness HMR 行启停及配置重载验证通过。各阶段 PR #7–#13 已于 2026-12-03 依次合入 main。

基于 DeepSeek Harness 的四层插件模型，按 M1a–M4b 渐进建立最小 `assistant-runtime`（含独立 `doctor` 探针引导）、`channel-core` 扩展点（命令/回调/入站转换/出站路由解析/`owners` 契约）、剥离运维桥与 STT、抽离中性 `assistant-roles` 与 `assistant-tasks`（统一承接后台任务与 `schedule-routes`），并在 M4 支持单包即插件、纯 Web / 全功能双组合、递归依赖闭包与通道热卸载/热重载。详见 [插件化架构演进设计与实施计划](plugin-architecture-plan.md)。

## 部署后按需跟进

### Agent 角色与任务汇总

角色配置、任务回读与恢复行为见 [Agent 角色与后台任务](agent-delegation.md)，多角色路由范围见 [多角色入口与协作设计](multi-role-routing.md)。

- **已实现基线（`3c99138`）**：多角色绑定、人格、默认共享默认工作区（策略 A）、`session/workspace-attach-failed` 保留原 `sessionId`、按实际目录补挂与任务编排已完成，且有固定版本 DSH、浏览器及模拟通道自动化覆盖。
- **待部署环境实机验收**：真实账号下的跨端入口与双端专席、历史按钮与短号、子任务工作区投递、不同企微机器人是否收到同一原始消息 ID，以及群轮选实际投递范围（正式启用群轮选前须先在目标群确认消息范围和原始 `msgid`）。

### 真实模型回退验收

模型回退插件已实现（独立导出），保留真实供应商验收：验证主模型限流、超时、多个备用模型按顺序尝试，以及主模型开始输出后发生错误的行为；核对回退期间的会话模型归属、调用记录和企业微信终稿投递。

### 真实第三方 MCP server

- **已知阻塞前置**：[`docs/notes/implementation-notes.md`](../notes/implementation-notes.md) 已记录 `@junjiangao/dsh-mcp-manager@0.5.2` 的 Web 管理页调用 `ctx.tools.schemas()` 报错；需先明确修复、替换或停用该管理页的前置方案。
- **待验收**：前置解决后，在部署者自选的真实 MCP 服务上验证带凭据的工具发现、断线恢复与单工具失败隔离。

### Telegram 真实环境验收

群触发、独立 typing、持久接收、相册、私聊 Topic、引用、选择器和分段恢复见 [Telegram 完善计划](telegram-hermes-improvement-plan.md)。新增核心能力已做模拟平台和固定 Harness 回归，实际使用出现问题时按受影响功能跟进。

验证私聊原生草稿、群组编辑流、Markdown 终稿与原生表格降级、话题角色、命令菜单和 typing，以及 `/compact` 和 `/goal` 在真实 DSH 会话中的端到端效果。

### 受管升级验收与阶段三候选

- **已实现基线（`8985d7a`、`e23407d`）**：受管一次冷重建、离线 Profile 回滚、中断恢复、`fromAppCommit/toAppCommit/effectiveAppCommit` 追踪、`pnpm`/`npm >= 12` 基线校验与预检代理/registry 白名单脱敏已完成代码与自动化验证，且已在远程 Linux 主机与本机完成常规升级验收（并在本机 Telegram 探活超时导致 `doctor` 非零时实机触发并验证了自动离线回滚与 `effectiveAppCommit=null` 语义）。
- **待实机演练**：在真实 systemd 用户单元下完整演练「启动失败自动回滚」「中断后 `--recover` 恢复」与「`pnpm < 12` 或陈旧快照触发冷重建」，记录停机、冷重建与通道重连耗时，并核对会话、收件箱与调度状态。参见 [升级验收方案](reliable-upgrade-and-messaging.md#目标与验收顺序)。
- **后续候选（升级阶段三）**：将目标 Profile 依赖刷新移出维护窗口（前提：不可变发布目录 `$DSH_HOME/assistant-releases/<commit>`、隔离候选 Profile，并将 `--sync` 纳入升级锁保护；不在活动 Profile 停服/checkpoint 前原地冷重建）。

### 完整恢复演练

在隔离测试实例中验证 `dsh-assistant backup` / `restore` 端到端演练，确认依赖重装后会话、Profile 配置与调度状态均可正常运行。

### 定时推送真机验收（`schedule-routes`）

验证 IM 创建的 `new`/`new_once` 定时任务通过 `schedule-routes` 投回原聊天与 Topic；Web 创建的任务留在 Web，来源不明确时进入待核对，不转到默认聊天。覆盖创建捕获、变更对账、普通归档前迁移（注意 `stopActivity` 强制归档为宿主删任务路径）、owner 撤销与跨重启恢复。已有 WeCom 私聊 `new_once + notify` 真机记录，尚未覆盖上述全部路径。

### 语音转写真机验收

按实际语音格式记录 DSH 原生或兼容转写器的识别质量与等待时间；出现错误时区分格式转换、服务选择和已提交的转写请求。

### 企业微信通道真机验收

- **自建应用回调模式**：验证公网回调 URL（反代/隧道）GET 校验与加密 POST、频控退避、媒体上传限制、个人微信「微信插件」收发、无 inline keyboard 时的请求短号审批（如 `A1-1 1`），以及 `bdad227` 新增的出站格式开关 `msgFormat`（默认 `text`、Web 在线切换 `text`/`markdown` 下一条消息生效、切回 `text` 与附件 `msgtype=file` 不受影响；注意该开关仅面向自建应用，微信插件不支持 `markdown` 渲染）。
- **智能机器人长连接模式**：核对媒体下载解密与上传限制、群聊被动回复窗口、任务结果投递与掉线恢复。
- **多实例部署**：使用各自账号、白名单和回调端口，验收路由、收件箱及单实例断线隔离。

### Web 控制台验收

在真实浏览器中（`127.0.0.1` + SSH 端口转发）验证会话操作、审批/提问交互与 SSE 重连，并确认与 Telegram/企业微信通道并存时同一会话的请求只由一侧认领（既有设置页子功能作为回归基线保留）。

## 候选能力

- 根据实际需要评估 Slack 等新通道，标明接纳与路由范围。飞书、Lark、QQ 的独立单人入口不等于群组协作。
- 项目级共享记忆、目录授权与跨 owner 成员协作（需显式授权边界后单独设计，不混入当前单 owner 多角色验收）。

## 当前不计划

- 对外监听端口，或把 Web 控制台暴露到非 loopback 地址（远程访问一律 SSH 端口转发）。
- 自行维护“禁用表现层”的 row 名单（Web 控制台保留上游实现，只钉 loopback）。
- 未经 owner 授权的群组成员访问。
- 自动修改主机安全策略或提供整机隔离 / 进程内第三方代码沙箱。
