# 实现说明

> **历史设计，非当前使用说明。** 下文保留当时的接口、命令和决策背景。当前版本以[原生 DSH 架构](../design/native-im-architecture.md)和[安装指南](../install.md)为准。

## 1. 宿主兼容性

接口基线是 DSH npm `0.3.0-rc.1`。生成器自动查找**与基线版本一致**的 `dsh-web-app`。显式传入 `--web-app` 时只提示版本差异。
`0.2.2-rc.1` 曾有两处行差异（npm 版缺 `mcp-manager`、`ui-agent-team`，且 `dsh-mcp-manager` 包不存在）。
`0.2.3-alpha.4` 相对 `alpha.2` 的 preset 变化：`tool-fs` 去掉 `config.applyPatch`、`tool-office` 改名 `tool-document`。
bundle 不再自带"禁用表现层"名单，升级核对改为检查本补丁引用的 row id 与插入包名是否仍存在。

本次迁移以两个上游标签和插件调用点为依据，见 [DSH 接口契约 §24](dsh-api-contract.md) 与跨基座迁移。未在 RC 上实装或联调真实消息通道、systemd 和 SSH；下文旧版本的实测记录仅用于说明历史行为。

### 1.1 升级到 0.2.3-alpha.4 的影响面（2026-12-06）

- preset 快照相对 alpha.3 只差源版本注释一行，实际变化都在包与接口层。
- 模型目录从 `sessionController.modelCatalog()` 迁到 `modelController.catalog()`：通道 `/model`、IM 控制与 Web 设置全部改为惰性 `ctx.get('modelController')`，服务缺位时按原有降级文案/HTTP 状态返回。
- 会话行改名 `dsh-session-store` 并新增 `session-data-persisted`；Cordis 在 `name` 不符时跳过整行，实例补丁残留旧包名的 `id: session` 会静默丢配置。
- `session-controller.config.nativeOpen` 移除，原生打开迁到 `workspace-files`。
- pi-ai 的 `CONTEXT_WINDOW_EXCEEDED` 只来自溢出判定，纯 HTTP 413 落 `INVALID_REQUEST`：备用模型只对前者回退。
- Cordis 监听器同步异常汇总成 `AggregateError` 且不阻断其余监听器；行卸载后不接收已开始 dispatch 的事件。
- 宿主 CLI 的 `engines.node` 是 `^24.22.3 || >=26.13.1`（两个 tag 相同）；当前仓库的 Node.js 开发要求与宿主对齐，见 [package.json](../../package.json)。
- 验收缺口：宿主 HMR 夹具需要完整安装树，本机缺 `DSH_INSTALL_ROOT` 时以 `t.skip` 跳过（`DSH_HOST_HMR_REQUIRED=1` 可把跳过改成失败）；真实 IM 与 systemd 行为仍以目标环境验收为准。

### 插件化重构 M1a（2026-12-02）

- 新增 `assistantRuntime` 服务，唯一解析启动模式。`argv` 显式模式优先于 `DSH_ASSISTANT_MODE`（`daemon` / `once` / `doctor`），未配置时为 daemon。加载前的静态门控仍只读全局 argv/env，按同一规则关闭 Web、调度与守护通道。
- 启动器仅依赖 runtime；两个通道各提供只注入 runtime 的 `./doctor` 子导出。启动器等 Loader 收敛后统一执行探针，不动态导入具体通道。卸载探针时注销幂等，旧注销函数不能删除同 ID 的后继注册。
- 探针逐一限时、并行执行并保持注册顺序输出；默认上限 10 秒，Telegram 默认 5 秒。超时、异常和无效结果归为 error，warn / info 不使诊断失败，未配置显式标记跳过。探针可使用取消信号协作释放网络资源；忽略取消的第三方探针不会拖住报告，但其副作用不能由超时强制撤销。
- 通道 doctor row 的 `config.timeoutMs` 可覆盖默认值；既有 `assistant-startup.config.probeTimeoutMs` 显式设置继续覆盖 Telegram 探针，未设置时不覆盖 doctor row 配置。
- 中性工作区、代理与原子 JSON 写函数提前迁入 runtime，核心原路径继续转发，业务 JSON 路径、格式和锁语义不变。完整守护生命周期与有序停服仍属 M3a，本次没有实现热卸载。
- 验证：类型检查与 preset 快照通过；153 项定向测试中 151 项通过、2 项因缺少全局 DSH / 指定 pnpm 版本跳过。覆盖新增 runtime / 启动器、锁、代理、工作区、两个通道配置/传输/探针与安装诊断/依赖刷新等定向回归。真实 DSH `0.2.3-alpha.4` 以本机回环模型验证 help、doctor、环境模式 doctor、once、daemon；不代替真实 Telegram / 企微网络与 systemd 验收。

### 插件化重构 M1b（2026-12-02）

- 核心新增四类扩展注册 API 与只读消息绑定查询。命令统一审计并动态更新 `/help` 和 Telegram 三类 scope 菜单；`any` 仍须通过入口 owner 白名单，管理命令保留独立权限谓词。
- 扩展回调使用核心签发的短票据，绑定入口、操作者、权限与 TTL，先一次性认领再执行处理器；ACK 与审计集中处理。系统及现有内置回调前缀不可覆盖。
- 转换器只接收深度只读输入和身份上下文，仅允许返回正文及 voice/audio 转写结果。出站解析器使用同步三态契约；明确拒投、异常或无效返回值终止后续回退。内置调度解析器先接入同一注册表，unattended 分类仍归核心。
- 核心显式 owner 配置（包括 `[]`）优先，缺键时使用适配器声明；TG 与企微已自报账号及白名单。传输调用前重验授权，`host.updateOwners` 可以撤销适配器内存声明中的 owner，并停止其待发送结果。传输层自己的白名单仍独立生效。
- `host.unregister()` 提供幂等注销与同 ID 再注册原语；旧 host 不写游标或新状态。完整 drain、stop 超时、epoch/tombstone 和隔离态恢复仍留待 M4b，本次业务文件路径与 schema 不变。
- 验证：类型检查、preset 快照检查及 248 项定向测试全部通过，无跳过。覆盖扩展、命令、入出站、调度、角色、工作区、提问审批、任务、升级命令、Telegram 适配器和企微插件。真实 DSH `0.2.3-alpha.4` 配本地回环 Telegram/企微协议及模型，验证动态命令、菜单更新、回调票据、转换，以及原有推理档位、团队、Topic 与企微流式输出；不代替真实平台网络与 systemd 验收。

接口和使用示例见 消息通道扩展契约。

### 插件化重构 M2a

`assistant-ops-bridge` 独立承接 `/upgrade check|run|status`、确认/取消交互及重启回报。核心无 `systemd-run` 引用，禁用运维桥不影响其他命令。`upgrade-notice.json` / `upgrade-result.json` 路径和字段保持兼容，受限 argv 执行及回滚状态判定沿用原管理器。回推同时校验原发起 owner，避免白名单撤销后仍发送历史通知。

验证：120 项定向测试、类型检查、preset 检查通过；真实 DSH 配本地 TG/企微协议与假升级 runner 验证独立运维桥预检和已有消息场景，未实际操作宿主服务。

独立 row 配置优先，旧 `channel-core.config.upgrade` 继续由兼容视图读取。确认与取消使用核心分组票据，任一操作都会撤销整组。适配器就绪订阅由注册所有权保护，插件退出后不再收到新回调。升级仍通过宿主 Rust CLI 执行，不把事务逻辑重新实现到 JS 中。

### 插件化重构 M2b

`assistant-stt` 独立提供 HTTP / 本地命令转写、配置解析、入站转换、可选状态项与 doctor 探针。核心移除配置解析及转写器，仅消费通用 `transcript` / `transcriptError` 附件字段。插件禁用后音频附件按原有说明透传，失败仍保留附件并附降级原因。

既有环境变量和核心 row 的 `stt` 配置继续支持，独立 STT row 的配置优先。doctor 通过 Loader 合并配置读取已禁用核心 row 的旧设置，无需启动通道；只检查配置和本地命令可执行性，不发送音频请求。核心入站在首次分派前等待 Loader 收敛，避免能力插件尚未注册时处理输入。

验证：63 项定向测试、类型检查和 preset 检查通过。真实 DSH 配本地 Telegram 媒体端点与 HTTP STT 模拟端点完成下载、转写及模型输入；独立 doctor 在核心禁用时读取旧 STT row；隔离安装 runtime + STT 可加载诊断。未调用外部 ASR 服务。

### 插件化重构 M3a

`assistant-runtime` 拥有 PID 锁、心跳、看门狗、审计与原子 JSON 底座，daemon 纯 Web 组合也获得相同守护。显式 supervisor 协调参与者与宿主同时发起的清理：同步停看门狗、等待通道收尾、停心跳、释放锁。停服后的心跳回调不再写盘；单通道注销不停止进程看门狗。

`assistant-roles` 独立拥有角色设置、人格快照、工作区及会话作用域。默认按策略 A 共享默认目录，显式 cwd 使用独立目录。Web 角色卡片可创建绑定角色的原生会话；可选核心注入注册 `/agent`。既有 Profile 设置和角色会话文件保持原路径与格式。记忆直接查询可选角色服务，已持久绑定的角色/任务在服务缺失时明确失败，未绑定会话仍用全局记忆。只读元数据索引从原有台账恢复作用域事实，不重写业务数据。

验证：223 项迁移与消息回归、4 项新增纯 Web/停服验证通过，类型检查与 preset 检查通过。真实 DSH `0.2.3-alpha.4` 禁用通道核心后验证角色会话原生工作区归组、人格快照、记忆作用域、真实 watchdog Worker 与停服释放锁。外部 IM 与 systemd 验收仍以部署环境为准。

### 插件化重构 M3b

新增 `assistant-tasks`，完整迁移后台任务引擎、跨工作区原生子会话、结构化委派工具、`/task` 及调度路由捕获/分页对账/归档迁移。能力服务只强制注入 runtime、roles 与宿主会话控制器；通道侧通过命令、三态出站解析、通用会话策略和只读绑定接口接入。纯 Web 角色会话可以委派并回读结果，产出留在 Web；IM 任务在 owner 撤销后停止授权和投递。

核心继续拥有 `source.kind` / 字符串 `source` 的 schedule 分类、unattended 结算和投递隔离，移除任务插件不会改变该判据。`tasks.json` 与 `schedule-routes.json` 原路径、字段和状态恢复语义不变。新加版本 1 的 `channels/session-scopes.json` 只保存 `scopes: {sessionId: memoryScope}`，用于保存动态 `new` 调度会话已观察的作用域；角色服务负责唯一解释和写入，记忆缺少角色服务时据此拒绝降为全局记忆。旧版本可忽略该补充文件，现有台账无需迁移。

验证：108 项迁移/命令/工作区回归和 102 项角色/扩展/消息回归通过；新增纯 Web 委派与调度作用域卸载恢复测试通过。类型和 preset 检查通过。真实 DSH 配本地平台与模型完成全功能回归及原生角色任务；另一个禁用通道核心的真实 DSH 实例完成角色委派、结果落盘与任务记忆隔离。真实平台与托管服务验收仍需部署环境。

### 插件化重构 M4a

新增纯 Web `assistant-core-bundle`；默认 `assistant-bundle` 仅组合全部能力。基础组合集中插入稳定可选槽位，单包只交付启用补丁和 `dsh.bundle.patch`，多种组合不会重复 insert。部署器显式排序基础层并保留用户额外 bundle，旧 Profile 的按 ID 覆盖与设置文件无需改写。重复插入保留 ID 会在迁移前报告。生成器统一模式表达式、检查全局插入唯一性、导出路径和完整依赖闭包；基础组合与兼容位置保留同一 preset 快照。

`--bundle core|full` 支持首次安装，升级/恢复默认沿用 core 类型。`file:` 生产快照与受管冷重建继续保留；`--link` 根据递归闭包连接每个本地包。新鲜度从每条依赖边的实际父包解析位置查找安装副本；循环、同名多源、缺失或坏源清单直接失败，不能误判为可冷重建的陈旧状态。个人助手设置按实际加载的任务/通道能力隐藏不可用页签。

验证：58 项部署/升级辅助回归（另 2 项因环境跳过）、81 项升级脚本与组合回归通过；新增依赖闭包、唯一插入、旧覆盖预检、锁文件一致性与嵌套副本离线恢复检查。真实 DSH 0.2.3-alpha.4 使用仅包含分发文件的隔离安装树验证纯 Web 与完整 TG/企微/任务组合；实际 `dsh plugin add file:.../channel-telegram` 在最小组合上成功装入并激活唯一核心。当前环境 pnpm 11.25.0 可运行该独立 Profile 安装，但仓库根要求 pnpm 12，根安装/指定版本刷新测试仍受此环境限制；Rust/Cargo 与真实 systemd 未提供，本次未声称完成目标主机的升级回滚演练。

### 插件化重构 M4b

运行时集中保存跨 fiber 的适配器代次、lease、停止 Promise 和隔离占位。单通道停用先暂停入站，保留已受理回复；默认 15 秒排空、5 秒停止，均可配置。平台 HTTP、轮询、消费者、WebSocket 与回调监听由适配器统一停止。旧入站/限速队列按代次分离，延迟完成不会改写新路由、游标或在途计数。共享能力注册随自己的 fiber 管理，单通道只撤销其交互票据、提问与审批。

排空超时对旧活跃会话落盘 `tombstone:{epoch,at}`，沿用 ledger 版本 1 与 `aborted` 状态，发送中分段标记 `unknown`，不自动补发。账本保存独立分段快照，避免迟到请求通过共享数组篡改封口记录；定向回归覆盖迟到后再次落盘。会话仍保留在 Web，IM 新输入开启新会话；已执行工具副作用不会回滚。停止超时或清理失败进入进程级 `quarantined`，同 ID 不可重装，必须受管重启恢复；其他通道/Web/watchdog 继续运行。ESM 已缓存代码升级仍走受管重启。

验证：完整 Node 回归 730 项中 728 通过、2 项环境跳过，类型检查与匹配基线的 preset 检查通过。新增正常排空、晚终稿/转换封口、旧回调失效、停止隔离、企微初始化失败清理和监听器并发启停回归。可复现宿主测试 `DSH_INSTALL_ROOT=/path/to/install node --test packages/channel-core/test/host-hmr.test.js` 使用真实 DSH `0.2.3-alpha.4` 的 HMR/plugin-manager/loader，验证 TG 与企微原生行停用/启用、TG 配置重载和新 epoch、旧轮询/socket 停止、另一通道继续响应、原 Web 监听与 watchdog/PID 保持。平台端点为本地模拟；真实平台凭据、客户端和 systemd 托管升级回滚仍需目标环境验收。本环境 pnpm 11，直接执行 Node/TypeScript 完成检查；未运行缺少工具链的 Cargo。

## 2. 实现取舍

- 身份 section 由启动器运行期注册且关闭插值，避免 patch 求值时读取尚未注入的服务。
  注册分两条路径：`systemPrompt` 已就绪就同步注册（`--once`、测试），否则用 `ctx.inject`
  等它注入后再注册。启动器只 `inject: ['cmdlineArgs']`，daemon 下 apply 时 `systemPrompt`
  通常还没挂上——早先这里直接 `return`，`SOUL.md`/`SYSTEM.md` 整层从未进入 system prompt，
  而日志里没有任何提示。判断"是否注入"以会话的 `system/message` 事件为准，不要只看文件存在。
- Telegram 在 patch 层按 env 整行门控。企微常驻时按实例解析模式，Telegram 看
  `TELEGRAM_BOT_TOKEN`（空或占位符即关闭）。关闭的含义是通道不存在——不注册适配器、
  不建数据目录、控制台不出现卡片，而不是挂一个占位符适配器空转。
  Telegram 的判据必须与 `channel-telegram/src/config.js` 的 `PLACEHOLDER` 保持一致：
  `!!js` 里不能 require，所以正则抄在 patch 里，改一处就要改另一处。
- 企业微信多实例共用一个 daemon，每个实例有单独的适配器 ID、收件箱和路由。控制台聚合已挂载实例的状态。`--doctor` 由企微独立探针枚举实例，遵循实例级模式优先规则。`bot` 的配置检查与实际 WebSocket 订阅状态分别由诊断和运行中的服务提供。
- 新会话**优先用宿主的 `workspaceId`** 建：先 `ensureWorkspace` 登记目录拿到 `workspace.id`，
  再 `sessionController.create({workspaceId})`。DSH 中 `workspaceId` 与 `cwd` 互斥，同传会被拒；
  拿不到工作区条目时才退回 `create({cwd})` 再补挂。宿主不会因为"有会话用过这个目录"就自动建条目，
  只登记目录的话 Web 侧归组里只剩 `schedule` 走 `joinWorkspace` 建的会话。
- 挂接是**非原子**的：`create` 已经建好会话、`attachSession` 才失败（`session/workspace-attach-failed`）。
  此时必须保留宿主返回的 `sessionId`（错误负载在 `error.details`，`RemoteError` 不是 `instanceof` 判据，按 `code` 判）
  并标 `pending` 交给重试，**不能**回退成 `create({cwd})`——那会留下两个会话，其中一个没有任何入口记得。
  启动后先 `retry()` 再按路由表的活跃与历史会话核对实际 `cwd` 补登，`/resume` 也按目标会话的 `cwd` 补挂。
- `--once` 不启用调度，避免一次性进程成为第二个定时投递者。
- 工具状态来自持久会话事件；终稿按回合结算，崩溃后不重放副作用。
- 入站附件延后到白名单检查之后准备；收据和请求 id 保持各自的幂等职责。
- 权限继承底座默认值。聊天审批使用独立的内存待办，避免与普通问题的超时补答语义混用。
- 不在安装器中隐式安装额外 MCP 管理插件，扩展由部署者独立选择。
- Web 控制台保留上游实现，只把 `webserver.host` 钉在 `127.0.0.1`、`web-runtime.openBrowser` 置 false；
  `--once` / `--doctor` / `--help` 下 `web-startup` + `webserver` + `web-runtime` 三行同关，
  因为 web-startup 会用 commander 解析同一份 argv（未知 flag 直接退出），而没有 `webStartup` 时
  后两行会 pending 成 app-boot 的必需行失败。
- `connection` 保留 `inject: []` + `trustedHosts: []`：它是必需行，三种启动模式下都必须可用；
  仅监听 loopback 时 loopback/bind-IP 围栏已经足够，不需要额外 trustedHosts。
- 长期记忆用**函数式** prompt section（每次组装重新读文件），而不是 apply 时读一次的静态文本：
  后者只有重启才更新。实测 DSH 会把变化的 section 以 `system/message` 增量下发，见接口契约 §16.3。
- 记忆写入超限**拒绝而非截断**：静默截断会让模型以为自己记住了；手改超限的文件在注入侧才做裁剪并注明。
- 记忆模板只放 `<!-- -->` 运维注释，注入时剥掉：注释是给人看的，进提示词既浪费 token 又容易被当成规则。
- 调度推送的判据是**这一轮** `user/message` 的 `source.kind === 'schedule'`，不是会话 origin、也不是"会话是新建的"：
  后者会把 Web 控制台里用户自己开的会话也推给 IM。人类消息会清掉标记，一次推送结束也会清空，
  所以同一个调度会话之后在 Web 里继续聊不会继续进 IM。
- `outbound-dropped` 的记账下沉到**回合产出内容或结束**时结算：真机上 `turn/start` 早于带 `source.kind` 的用户消息，
  按事件即时记账会把调度回合标成 `no-route`，并用去重键吞掉随后唯一能指出 `/notify here` 的 `schedule-no-notify`，
  推送成功也照样把 `dropped` 计数加 2。没有投递目标的观察先只留在内存里，路由解析成功即丢弃。
- 定时任务投不回去，多半是"入口靠猜"：`$DSH_HOME/channels/schedule-routes.json` 显式记录
  `scheduleId → {channel, account, chatId, threadId?, owner, roleId?, targetKind, targetSessionId?}`。
  两个来源：本进程里 `schedule_create` 成功（`tool/result` 首个 text 块可 `JSON.parse`）时实时捕获，
  记 `source: created`；启动对账扫 `ctx.schedule.list()` 时按 `involvedSessionIds` 经路由表唯一映射，记 `source: migrated`。
  命中 0 个入口（Web 创建）不绑定，命中 ≥2 个标 `ambiguous` 并告警——宁可走默认通知路由，也不猜一个聊天。
  `created` 记录的物理入口不随后续编辑漂移，只同步 `targetKind`/`targetSessionId`；任务删除即清理记录。
  对账按 `limit/offset` **翻页拉全量**（宿主默认每页 100 条），否则页外任务会被当成"已删除"清掉路由记录；
  翻页触及安全上限时 `listAllSchedules` 返回 `complete: false`，此时**跳过陈旧清理**只做补建，绝不误删页外记录。
  对账本身用单飞队列 + dirty 重跑串行化，避免并发 `schedule/changed` 拿着交叉快照互相覆盖。
- 调度回合的投递优先级：绑定记录 → 会话来源回溯（活跃 + `history`，覆盖 `/new` 之后退入历史的 `this_session` 任务）
  → `resolveNotify()`。记录里的 owner 不在 `config.owners[channel]` 白名单时记 `schedule-owner-denied` 并拒绝，
  不回落其他聊天。**空白名单与入站同一口径：拒绝所有人**——移除最后一个 owner 之后旧任务不能再往回投，
  否则"删掉唯一 owner"看起来生效了，实际定时产出还在发。
- 调度提醒的正文由宿主 `renderReminderFraming` 写死：单次是 `schedule_id_json: "<id>"`，
  同目标会话的周期任务合成 `reminders_json: [{schedule_id, ...}]`。出站按行解析（坏 JSON 降级为空集合，不影响投递），
  `new` 目标每次新建的会话因此能认回原任务，从而恢复 roleId、人格与记忆作用域。
  投递状态按 `(routeKey, sessionId, turn)` 归位：日常会话与独立调度会话可能同时落在同一个聊天、
  都从 turn 0 开始，只按 `(routeKey, turn)` 会把两条投递并成一条（终稿互相覆盖、在途名额被扣）。
  `turn/start` 早于调度消息（真机顺序）时，识别到 `source.kind === 'schedule'` 会把**已开出**的那条投递
  改判为 `unattended`（已有原生回复入口的 IM 用户回合除外）。若因此换了投递目标（具名角色的路由键带
  owner/角色段，调度记录解析出的是物理入口键），把这条投递**原地改挂**到新目标并沿用同一份账本——
  这一回合并没有中止，只是改投了地方。账本按 `(sessionId, turn)` 查重，这里绝不能标 `aborted`：
  那会让新目标上的 `turn/end` 命中"已终结"直接返回，终稿永远发不出去。跨状态库或已经发过草稿时
  不搬动投递（旧目标的草稿不能丢），但也只从内存里摘掉，不终结账本。
- 调度回合的 `kind` **先看这一轮的用户消息是否来自调度器**（`source.kind === 'schedule'` → `unattended`），
  否则再看 `state.routeOfSession(sessionId)` 是否等于当前路由。两条都必须：旧会话上的调度回合与日常会话
  共用同一个路由键，只按 `inFlight` 判会把它算成用户回合并消耗日常在途名额；反过来只按来源判，
  日常回合在调度标记残留时会被漏扣。
- `/new` 对具名角色同样按**有效目录**建会话：清空显式 `cwd` 后不会再被旧 `binding.cwd` 拉回旧项目目录；
  `default` 角色保持 `event.topic?.cwd ?? binding?.cwd ?? workspaceDir` 的原语义。
- 角色工作区匹配按**有效目录**（显式 `cwd`，否则具名角色用默认工作区），不再只看 `role.cwd !== undefined`：
  策略 A 之后清空显式 `cwd` 意味着回到默认工作区，只按"有没有配 cwd"跳过校验会继续发往旧项目目录的会话。
  `default` 角色没配 `cwd` 时不校验（沿用话题/历史目录，不改旧行为）。
- 会话归档时自动迁移绑定它的 `this_session` 任务：`target.kind === 'session'` 且会话在
  `workspaceRegistry.archivedSessionIds` 内时，用 `ctx.schedule.edit`
  （`{id, action:'update', patch:{target}, expectedUpdatedAt}`）改成 `new_once`，`cwd`/`agentPreset`
  优先取原会话 header 的实际值（再退到角色配置），成功后向原聊天发一条通知；owner 已撤销或解析不到入口时放弃并记日志。
  `new` 目标与 Web 创建的任务不动。
- **迁移的介入点是 `workspace/session-activity`，不是 `workspace/session-archived`**：普通归档在
  `stopActivity !== true` 时先跑这个 waterfall，宿主 `schedule` 会把仍指向该会话的活跃任务报成 activity，
  从而**直接拒绝归档**。所以要在 `next()` 之前把任务迁走；`session-archived` 只作兜底。
  `stopActivity: true` 的强制归档由宿主先跑 `session-stop` 删掉这些任务，再发 `session-archived`——
  那条路径没有可迁移对象，通道层不介入也不报错。
- IM 会话额外注入一段引导：`schedule_create` 默认用 `new_once`（周期/固定提醒）或 `new`（每次独立上下文），
  别用 `this_session`——任务会被 `/new` 或归档断掉，产出也会混进日常对话。
- 语音转写是**同步阻塞**入站的一步（默认 60s 超时）：宁可慢一条语音，也不要"提交了却没听懂"。
  失败只降级为"附件 + 说明"，不重投——重投会把同一条语音反复送去转写。
- `/usage` 直接汇总持久事件里的 `assistant/message.usage`，不读 `sessionStats` 投影：
  投影没有输入/缓存 token，而且多一个可选的读取面就多一处"组合变了就空"的风险。
- `/retry` 只重放人类的最后一条消息：调度注入、文件变更提示、子代理回传都不是"用户说的话"。
  重放会产生一次**新的回合**，因此上一条消息里的工具调用会被再执行一遍（见 §4 的限制）。
- 安装脚本先做**版本闸门**：`DSH_BIN --version` 必须等于 `deploy/gen-preset.mjs` 里的基线，否则直接失败；
  随后用 `--print-web-app --dsh-bin` 解析这一份 DSH 自己的 `dsh-web-app` 并以 `--web-app` 传下去。
  这样"安装 / preset 校验 / 实际运行"是同一棵安装树——分批拼装（一套校验、另一套运行）是这类部署最隐蔽的坑。
- `--link` 要显式 link 的包清单从 bundle 的 `file:` 依赖推导，不再手写：
  新增通道/工具包时漏 link 只会表现为"profile 里 import 不到"，很难从日志看出来。
- 存活自证只有**一个 systemd 单元**：旧的 `dsh-assistant-health.service`/`.timer` 与 `deploy/bin/health.sh`
  已删除。旧方案靠"心跳过期就 restart"，确实也能把卡死的进程拉起来，代价是：多一对 systemd 单元、
  多一套独立的 DSH_HOME 渲染与路径回退，检测间隔只有 5 分钟，而且"心跳写盘时间"并不等于"主线程还在推进"
  （写盘之后卡住，最长要等一个完整周期）。现在由单元内的 `Restart=on-failure` + 进程内 Worker 看门狗负责：
  同一个进程里就能在 90–120s 内判定主线程事件循环停摆，不需要额外的轮询单元。
- 看门狗为什么是 Worker 而不是主线程定时器：主线程同步阻塞时，主线程上的定时器自己也不跑——
  用"Worker 发探针、主线程在内存里回同一个 seq"才是真的可观测。诊断走**异步** `fs.write(2, …)` 并配 500ms
  兜底定时器（同步写会在 stderr 背压时卡住 Worker 线程本身），强退用 `process.kill(pid,'SIGKILL')`
  （Worker 里的 `process.exit()` 只退线程）——三者都不依赖主线程，也不依赖日志是否写得出去。
- 看门狗**默认关闭**，只有受管单元注入 `DSH_ASSISTANT_WATCHDOG=1` 才启用：单测/嵌入式场景拿到的是关闭实例，
  不会意外 SIGKILL 掉测试进程；`DSH_ASSISTANT_WATCHDOG=0` 可临时关掉排障。
- 探针的防误杀：一次只挂一个探针、迟到旧 seq 不计、有效回包清零、启动宽限（默认 20s）内不计 strikes、
  探针自身被挂起时（超时回调远晚于预期）只重新采样不补算——避免把"机器整体卡顿"误判成主线程阻塞。
- 启动/退出顺序：取 pid 锁 → 注册清理钩子 → 起看门狗 → 才第一次写心跳（首次心跳是同步原子写，
  慢盘时它自己就是卡点）；退出时 disposer **第一件事**就是停看门狗（同步、幂等），之后才 `await adapter.stop()`
  等异步清理——否则正常重启时一次慢 stop 可能拖过一个探针窗口，白白挨一次 SIGKILL。
- `worker.unref()` 必须在 `message`/`error`/`exit` 监听器都注册之后：注册 `message` 会让消息端口重新 ref，
  先 unref 再 listen 等于没 unref，空闲 daemon 会因此退不出去（有隔离子进程回归测试守着）。
- `--doctor` 有真实 Telegram token 时调用 `getMe`，空或占位 token 只记录跳过。未配置企业微信时同样报告未启用。
- 企业微信/桥接入站**先落盘再 ACK**：回调只等 5 秒且没有游标可回退，"先 ACK 再处理"会在崩溃时丢消息。
  收件箱用 JSONL 追加 + fsync（队列）与有界收据（去重），后台串行消费、失败退避重试、重启从未结算处继续；
  落盘失败回 5xx 让平台重试，而不是假装成功。
- 企业微信的审批/提问用**显式请求短号**（`A1-1 · 1. …` + "回复 A1-1 1"）：并发两条审批时纯数字 `1` 无法判断归属，
  而误批准一次不可撤销。形状 `<A|Q><epoch>-<seq>`：epoch 是持久单调的进程代次（`choice-epoch.json`，
  每次启动原子 +1，拿不到就拒绝启动），重启后是 `A2-1`——旧短号在新进程里**永不**被分配，是数学保证而非概率
  （随机码只能压低碰撞率）。短号只在发送成功后登记，普通消息不清空待办，600 秒过期；
  **只在 core 确认受理后消耗**：denied（非 owner）与 failed 都保留，别人点不掉 owner 的审批。
  多选题的 edit() 刷新沿用同一短号（messageId → 短号映射），可以连续按短号完成选择。
- 短号待办只在内存：重启后旧编号失效。这是刻意的——core 侧的请求本身也会失效，持久化一份"看起来还能点"的编号反而危险。
- 企业微信智能机器人的原生流按入站请求与宿主回合绑定，默认仅终稿，按实例可启用进度或正文。自建应用与桥接使用普通终稿。真实私聊、群组、断线降级和折叠思考需部署验收。
- 自建应用的出站消息格式（`msgFormat`：`text` 默认 / `markdown`）由 `createWecomTransport` **每次发送时动态读取**
  （`msgFormat: () => …`），所以 Web 控制台切换后不需要重启或重建传输，下一条消息即生效；只影响 `message/send` 的
  `msgtype` 与载荷（`text` 或 `markdown` 字段），附件消息（`file`）不变。markdown 只支持企业微信的标题、加粗、链接、
  列表等子集（不支持表格与内联代码块），并且**微信插件里看不到**——插件只渲染纯文本，因此默认仍是 `text`。
  渲染层依旧按纯文本生成正文（不额外转义），格式只决定平台如何解释这些标记。
- 该格式与智能机器人的回复展示**共用一份实例设置文件**（`assistant-wecom-replies.json`）和同一个 revision 计数器：
  一个实例只会是 bot 或自建应用，两类字段互斥，所以并发写只会有一次成功，另一次按 409 要求刷新。
  配置解析阶段就把非法值拒掉（大小写不敏感），避免线上直到第一次出站才发现写错。
  这条能力声明缺省即"全支持"，Telegram 行为一行未改。
- 企业微信没有 inline keyboard：审批/提问的按钮在适配器里翻成"请求短号 + 序号"（`A1-1 · 1. …`），
  用户回 `A1-1 1` 再由适配器还原成 callback 事件（core 的审批只认 callback，纯文本会被当成普通消息）。
  短号按 epoch（持久单调的进程代次）+ seq 分配，跨重启不复用；待办表只在内存，重启后旧短号随 core 侧待办一起失效。
- 企业微信回调**没有游标可回退**（不像 Telegram 的 offset）：入站先落盘收件箱，后台循环持续退避重试
  直到 core 受理（1s→60s 封顶），既不丢消息也不阻塞队列。队列文件按"循环写满 + fsync"落盘；
  加载时若末尾缺少换行（崩溃截断）先修复尾部再追加，否则新旧两条记录会拼成一行同时失效。
- 企业微信语音若带 `Recognition`，归一化直接写进 `attachment.transcript`，core 见到已有转写的附件就不再跑 STT：
  既不浪费一次外部调用，也不会在正文里出现两份转写。
- 桥接模式（`bridge`）把"个人微信协议"隔离在独立进程：入站 `POST /bridge/inbound`、出站 `POST <BRIDGE_URL>`，
  可选共享密钥；没配密钥时只接受 loopback。主进程不为风控/掉线买单。
- 终稿处理权按 `(session, turn)` **独占**（reviewer #4）：并发 turn/end（重放、上游重复发射、订阅与恢复同时命中）
  都能通过账本的 prior 检查，也都会看到同一个 delivery；因此在 `await sendingPromise` **之前**就置 `finalized`
  并登记 `finalizing` 集合，第二个事件直接短路。置位同时让正在飞的那次草稿发送收尾后不再调度新一轮 flush；
  `finally` 里无条件释放（失败路径也释放），否则这一回合以后再也进不来。
- 记忆文件由插件直接写数据根（与 channel-core 写状态文件同一类），**不经过 DSH 的文件沙箱**：
  路径固定为 `$DSH_HOME/memory`、单文件有字节上限、只接受 `memory_update` 的两种写模式。
  记忆内容本身不构成额外权限——它只是提示词里的事实背景。

## 3. 自动化验证

`pnpm verify` 包含 JSDoc 类型检查、Node.js 业务回归（`assistant-memory` 的存储/配置/提示词/工具/插件面，
通知路由、调度推送、语音转写与 `/usage`、`/retry`、`/notify` 的命令面，
以及 `channel-wecom` 的加解密、XML、四种传输、媒体处理、多实例和状态接口）、preset 快照与本 bundle 的 row 引用核对。
工具与提示词契约另用 DSH 自身的 `assertSupportedJsonSchema` / `validateJsonSchemaValue` / `projectToolSchema` 做过一次性核对（不入库、不成为 CI 依赖）。
假宿主按 [DSH 接口契约](dsh-api-contract.md) 提供事件和服务，审批测试只覆盖普通请求的生命周期，
不执行需要扩大权限的真实文件或命令操作。安全修复采用静态复核。

## 4. 已知限制与待验证项

| 项目 | 当前范围或所需验证 |
|---|---|
| 真实 Telegram 客户端 | 需要验证附件、菜单、私聊草稿、群话题、输入状态及其开关、原生表格以及降级后的分条呈现。 |
| 聊天审批 | 普通生命周期回归；真实 DSH 工具请求与 Telegram 按钮交互需要环境验收 |
| DSH 沙箱 | 依赖宿主执行后端及系统支持，工作区写入模式不隔离整机读权限或网络 |
| 既有会话 | 会话保留原权限策略，新默认值不自动修改既有记录 |
| 定时任务聊天目标 | IM 里建的任务按 `schedule-routes.json` 投回原聊天（覆盖 `new_once`/`new` 与 `/new` 后的旧会话）；Web 创建或多入口歧义的只走默认通知路由，没有通知路由时只留未投递记录。迁移、撤销 owner 与 ambiguous 分支有单测，真实宿主的编辑时序需部署环境验收。 |
| 无路由审批及 --once | 无可用应答方时拒绝，不将请求转发给其他聊天 |
| 真实 429 与断连恢复 | 常规错误语义有单测，线上限速和恢复需业务环境验证 |
| 多 owner、多话题并发 | 需要相应真实使用场景验收 |
| 消息通道命令与设置 | 固定版本 Harness、浏览器与模拟平台已验证 `/think`、Team、Topic 隔离、企微插话与单流结算。Rust 备份后核对了入口覆盖与会话文件。真实账号的跨端场景与托管单元切换需在部署环境验证。 |
| /compact、/goal、模型切换 | 模型切换使用 DSH `selectModel`，宿主默认值由 DSH 异步写入 profile。/compact 与 /goal 的真实效果仍需会话验证。 |
| 开机自启、完整恢复 | 需部署环境验收 |
| 第三方 MCP | 项目安装器不额外安装第三方管理插件或服务。`@junjiangao/dsh-mcp-manager@0.5.2` 可在 DSH `0.2.3-alpha.4` 加载，其 Web 管理页读取工具列表时调用 `ctx.tools.schemas()` 报错。 |
| 配置变更 | 身份和话题设置在启动时加载，修改后重启生效；记忆文件每次组装重新读取，不需要重启 |
| 记忆沉淀质量 | 机制（文件、注入、工具、上限、原子写）有单测与抓包实测；"值得记什么"靠模型判断，真实会话里的事实准确性、去重效果与长期漂移需要运行一段时间后回看 `MEMORY.md`。 |
| 记忆并发写入 | 同一进程内是同步原子写；两个进程（daemon 与 `--once`）同时写同一文件时是"最后写入者胜"，不提供跨进程锁。 |
| 记忆容量 | 单文件 16384 字节上限按 UTF-8 计；达到上限后模型需要 `memory_read` + `replace` 重写，实际是否会做这一步需要真实会话观察。 |
| 调度推送真机 | 单测覆盖判据、幂等与降级；`schedule-routes.json` 的捕获与对账、归档自动迁移与 topic 投递需要真实 `schedule` 触发验收，跨重启恢复亦然。截至 `0.2.3-alpha.4` 真机验证：`new_once` + 通知路由可按回合推到企业应用（`wecom`）与智能机器人（`bot-chat`）私聊，审计记为 `outbound-final`；`turn/start` 先于调度消息到达的时序已按上条说明处理。 |
| 语音转写真机 | HTTP 与命令两条路径都有桩测试；真实 Telegram 语音格式（ogg/opus）、真实 whisper 服务与本地命令的超时/大文件行为需要环境验收。 |
| /usage 的 provider 差异 | 汇总的是 provider 报的 usage；不报 cache 字段的 provider 会显示 0，需按真实模型核对口径。 |
| /retry 的副作用 | 重放是一个新回合：上一条消息里的工具调用会再执行一次（对写文件、发消息这类操作不是幂等的）。命令只在运行中拒绝，不提供"仅重放最后一步"的细粒度控制。 |
| 企业微信真机 | 智能机器人模式连接后以订阅回执报告健康，发送后以对应请求回执结算。企业应用后台的回调验证、频控退避、媒体上传大小限制仍需在各自的部署环境验收。 |
| 智能机器人模式 | 长连接收取图片、视频、文件和混合消息中的图片，解密使用每条回调自带的密钥。交付物使用分片上传的素材 ID 发送。群聊回复受被动回复窗口约束。真实账号的媒体域名、上限和交付时序需要实机验收。 |
| 模型回退 | `fallback_providers` 是独立的顺序列表。主模型的能力和选择由 DSH 保存，回退发生在流式请求阶段。备用路由会重新调用 DSH 的能力和鉴权校验，并移除跨路由的私有回放状态。DSH 会话的模型归属使用主模型，备用路由命中由插件日志记录。 |
| 角色与任务 | 命名角色的记忆按账号、owner 和角色分开，委派任务使用独立记忆。任务启动前写台账。重启只恢复排队执行，未结算的执行或投递标记待核对。`assistant_delegate` 返回任务 ID，任务结果投递到原聊天，原会话可按 ID 回读并汇总。多行人格、入口绑定、独立工作区及结构化任务见 [多角色入口与协作](../design/multi-role-routing.md)。实际 DSH 宿主、本地模型和模拟通道可验证角色与子任务的原生工作区归组。新增平台实机验收与轮询投递条件见 [Backlog](../design/backlog.md)。 |
| 自定义 `--home` 的 systemd 验收 | 单元渲染已按同一数据根实现并有 dry-run/单测；真实 `systemctl --user` 下切换 `--home` 后重启需要部署环境验收。 |
| 看门狗的真机验收 | Worker 强杀链路有隔离子进程测试（真实 Worker + 真实 SIGKILL + 残留 pid 锁接管）；真实 systemd 下"卡死后被拉起重启"、StartLimit 触发与 `Restart=on-failure` 的实际行为需要部署环境验收。 |
| DSH 版本闸门 | 版本不匹配与 dsh-web-app 缺失两条失败路径已用假 `DSH_BIN` 验证；桌面随包/PATH shim/`--dsh-bin` 三种来源的解析有 dry-run 证据，其它机器布局可能仍需补路径线索。 |
| 企业微信收件箱 | 队列/收据/去重/重试/重启恢复/末尾截断修复/写入回滚/load 失败保持 poisoned 都有单测（含落盘失败回 500）；真实企业微信的重发节奏（同一 MsgId 重投的间隔）需要真机观察。 |
| 短号交互 | 渲染/解析/epoch 单调性（跨重启不重复）/登记与消耗时机/多选刷新/过期都有单测；真实客户端里用户的输入习惯（是否愿意回 "A1-1 1"）与 600 秒内多轮交错仍需人测。 |
| 桥接模式 | 桥接进程的协议只覆盖文本与文件；个人微信的协议稳定性、掉线重连与风控行为不在本项目范围内。 |
| Web 控制台 | 上游表现层整层保留，只钉 loopback；浏览器侧能力（话题、菜单、SSE 重连）与 `api-remotes` 协同需真实浏览器验收。`--host` 被有意忽略；`DSH_ASSISTANT_WEB_PORT` 未做端口占用/权限失败的专项回归。 |
| 会话归属分流 | waterfall 只认领有 IM 路由的会话（单测覆盖提问与审批的 `next()` 放行）；真实 Web 会话与 IM 会话并存、同一会话两边切换的交互需环境验收。 |
| `deploy/upgrade.sh` 真机验收 | 来源识别（pnpm/npm/源码/未知/双安装、pnpm shim 无全局记录、npm shim 与清单不一致）、执行顺序、失败保护（脏树、缺 tag、tag 冲突、构建失败、preset 手改、插件安装失败、跨树链接、全局目录不可写、工具链不符）、过渡态（`activating`/`deactivating`/查询失败）拒写、运行中的发布目录不重建、连续两次源码升级、`--link` 保持、`file:` 快照三种脏法与冷重建（成功、二次仍不一致、事务拒绝移走目录、非受管入口拒绝、清单损坏不误判）、`--no-restart`/`--no-systemd`、心跳/PID 验收失败与 doctor 后复查失败都在沙盒里用假 pnpm/npm/systemctl/git 覆盖；冷重建的中断断点（`moving` 未 rename / 已 rename 仍 `moving`）与提交后清理在 `cargo test` 集成用例里用真实 CLI 覆盖；真实机器上的一次完整升级（源码模式的 `pnpm install && pnpm run build` 耗时、真实 `git worktree`、systemd Stop 与 `ControlPID` 时序、真实 pnpm 的硬链接刷新）仍需部署环境验收。 |
| 跨版本运行时准备 | 仅在维护窗口按目标 pin 原位更新全局 DSH，助手回滚不自动降级 DSH。此前在 DSH `0.2.3-alpha.4` 隔离实例验证的是旧版独立前缀方案；当前托管实例的停启、回滚耗时及通道重连仍需验收。 |
| 升级的写入门禁与单元核对 | 过渡态/PID 缺失或非纯数字/`--no-systemd` 下的 pid 锁、`EnvironmentFile` 多份或自定义文件名、env 里覆盖数据根或 `DSH_BIN`、安装后 `ExecStart`/数据根/node 不一致，都在沙盒里用假 systemctl 覆盖；真实 systemd 的 `ControlPID` 时序与 drop-in 覆盖情况仍需部署环境确认。 |
| `--dry-run` 的探测副作用 | Rust CLI 读取 npm、pnpm 10/11 和源码树的安装记录。直接调用旧 `deploy/upgrade.sh` 仍可能运行 pnpm 或 Corepack 的全局探测。 |
| 包管理器版本基线与预检脱敏 | 仓库不再在 `package.json` 里写死 pnpm 补丁号，只声明 `engines.pnpm >= 12` 与 `engines.npm >= 12`（最低主版本要求）；依赖版本由 `pnpm-lock.yaml`（本仓库）与 Profile 自己的锁文件锁定，并由 `pnpm install --frozen-lockfile` 校验。预检探测 pnpm 与 npm 的路径/版本（`--dry-run` 零执行），主版本 < 12 时分别告警（pnpm 10 非交互无 TTY 会 abort 刷新 `node_modules`；npm 的告警只在本次来源是 npm 时附注影响）。脱敏按白名单实现：URL 只输出协议 + 主机端口（`http://proxy:8080（已脱敏）`），userinfo、路径、查询参数与片段根本不出现，解析失败统一给 `已设置（已隐藏）` 而不回退原文；`NO_PROXY` 单独按主机/IP/CIDR 字符集校验，不符合就整份隐藏；大小写同名变量值不同时附注提示。运行期这些变量仍原样透传给子进程。沙盒与 `deploy/test/upgrade-lib.test.js` 覆盖 pnpm<12、npm<12 告警与 URL/NO_PROXY 白名单；真实环境的 npm 全局安装来源与私有 registry 仍需部署环境验收。 |
| 心跳新鲜度阈值 | 默认 `UPGRADE_HEARTBEAT_MAX_AGE_MS=90000`（约两个心跳周期）；极慢盘/极大间隔的部署需要按实际心跳周期调大，否则复查会误判。 |
| 升级的失败回滚边界 | Rust CLI 在切换前保留 Profile 和用户单元。安装、启动或健康检查失败会恢复旧配置及原服务状态。冷重建后回滚一律用事务目录里的 `previous-profile` 离线恢复（不调 pnpm、不联网），提交/回滚清掉 `stale-node-modules`；rename 遇 EXDEV 或备份位置已存在时直接失败、不退化成删除后重装，本次已尝试过冷重建时拒绝重试。跨版本 npm/pnpm 安装保留旧二进制，`link:` 使用当前 checkout。直接运行旧脚本按原有失败语义处理。真实实例的维护窗口和回滚仍需验收。 |
| 升级结果的应用 commit 可观测性 | `upgrade-result.json` 的 `fromAppCommit`/`toAppCommit` 分别是"开始（`--sync` 之前）"与"结束时重新读取"的仓库 HEAD，`effectiveAppCommit` 只来自可靠来源（提交=安装后 HEAD；回滚成功=checkpoint 从上一份结果取出的 `previousEffectiveAppCommit`；回滚失败=`null`；`--sync` 失败=上一份结果的生效值），没有来源一律 `null`；冷重建状态在 journal 里按 `moving`/`moved`/`rebuilt` 落盘。四种情形（首次失败、提交后连续两次失败回滚、回滚本身失败、`--sync` 已 checkout 但仓库校验失败）都有集成用例；真实实例上"先 `git pull` 再升级失败"与跨版本 `--sync` 仍建议在部署环境核对一次。 |
| 源码发布 worktree 的磁盘占用 | 每个基线 × commit 一个 `$ASSISTANT_HOME/dsh-releases/<baseline>-<commit>`，含 `node_modules` 与构建产物；脚本不自动清理旧目录（正在运行的那份就在里面，删错代价太高），由运维自行清理。 |
| `file:` 快照的同路径刷新 | 依据包清单的 `files` 核对打包范围，并比较内容哈希、残留文件、同级本地依赖与"声明了却没装出来"的本地包（`absent`）。三类结论严格区分：`fresh` 放行、`stale`/`missing` 走冷重建、权限或坏清单直接报错（绝不当成陈旧去动 `node_modules`）。仓库侧的 bundle 与每个本地子包目录/清单**先全部校验再下任何 missing/absent 结论**（安装端整份缺失也先验仓库），`compareTrees` 缺源清单同样报错而不是退回"比全部文件"；因此半个 checkout 不会把升级引到冷重建。受管事务（`dsh-assistant upgrade`）下把 `profiles/assistant/node_modules` 整份移进 `<journal>/stale-node-modules` 再 `dsh plugin --profile assistant install`，最多一次，二次仍不一致即失败并交 Rust 事务离线回滚。非受管入口（直接跑 `deploy/upgrade.sh`）拒绝自动移走目录，只报差异并指向 `dsh-assistant upgrade`。真机实测：pnpm 12.25.1 的普通 `pnpm install --frozen-lockfile` 会重新链接 `file:` 依赖（`fixture` 与真实 profile 副本均如此），pnpm 10.18.3 在无 TTY 时对需要重建的 `node_modules` 直接 `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY` 并保持陈旧，`--force` 与冷重建都能刷新（冷重建 241ms，全部命中本地 store）。 |

## 5. 维护

DSH 升级后重新核对接口契约、生成 preset 并查看差异，再运行 `pnpm verify`。
常驻部署的升级从 `dsh-assistant upgrade` 进入（预检 → 源码构建 → 维护窗口 → 拉起验收）。
来源判定在 Rust 中，systemd 门禁与快照校验仍可用 `deploy/upgrade-lib.mjs` 的 `unit-state` 和 `freshness` 子命令排查，
诊断实例时用 `doctor.sh --home <数据根> --dsh-bin <那份 dsh>`：这两个值会被锁定，不会被 env 文件里的同名变量覆盖。
部署路径由环境和安装器计算，凭据与运行状态不进入公开仓库。


### Telegram 完善验证

新增接收队列、相册聚合、共享预算、Topic 与分段结算有自动化回归。固定 DSH `0.2.3-alpha.4` 和实际浏览器搭配本地平台及模型端点验证了 Web 创建话题、配置继承、移动布局、群与私聊 Topic、模型与 Team 以及企微插话单流。真实 Telegram 账号、各客户端表现和 systemd 重启需要部署环境验收。本次环境提供 pnpm 11.25.0，通过直接执行 TypeScript、Node 测试和 preset 检查覆盖 `pnpm verify` 的检查内容。需要全局 DSH 安装或 pnpm 12.25.1 的既有两项环境用例由测试自行跳过。
