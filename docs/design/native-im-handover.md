# 原生 IM 与常驻平台连接的分界

**这是一份缺口分析，不是已经交付的在线模式。** [重构前的验收要求][prior]区分默认的停机维护与可选的常驻入口。现在管理员可从原聊天[确认同基座维护](rust-operations-cli.md#im-与升级的边界)，但停止服务也会停止原生适配器。[CLI](../../src/main.rs) 对 `--channel-online` 在准备候选前[明确拒绝](../../src/upgrade_target.rs)，不会悄悄换成维护。以下对照 DSH `0.3.0-rc.1` 的固定源码，不代表平台或 systemd 实测。

## 可以把长连接单独留在进程外吗？

原则上可以把**平台协议连接**留在常驻进程中，不启动第二个 IM Host。仅把消息转发给新进程不能满足原场景：[宿主仅允许单进程独占 IM 存储][constraints]，而[本项目的适配器](../../packages/assistant-native-im/src/transport.js)目前在同一生命周期内构造平台客户端、接收消息、获取资源、调用平台发送和关闭连接。应在 `registerNativePlatform` 的 `build` 边界分开两者，不能直接让两个业务进程共用存储。

| 唯一负责者 | 需要保留或新增的行为 |
| --- | --- |
| 原生 DSH 进程 | Connector、来源准入、Satori 适配器、命令、会话、审批、工具、调度和[发布意图与回执][send]。适配器收到帧后仍走 `acceptNative` → `receive`；发送仍走 `ctx.im.send` 和 Satori。常驻进程不能自行决定发给谁、是否重发或执行哪个命令。 |
| 常驻协议进程（已有文本 IPC 验证，无生产服务） | 独占每个平台账号的登录、轮询、回调、长连接及平台凭据。接收期间只做协议校验、受限持久暂存、平台 ACK、按序转交；只为当前获准消费的业务代执行已授权的协议调用，回传原始分段结果或明确的未知状态。不能再开一套消息历史、业务任务、权限或发布账本。 |
| [Rust 事务](../../src/upgrade_transaction.rs) | 延用同一实例锁、目标计划、候选准备、停启与离线恢复。在线路径另外需要协议版本、全部启用账号和代次核验，以及可恢复的停派、排空、撤权和接管；候选在接管前不读生产凭据、真实会话或执行副作用。 |

[Connector 启动适配器前会读取 secret][connector]，所以不能只把适配器的 `connect()` 改成连本机 socket。[候选 Connector 补丁](upstream-candidates/README.md#connector-外部协议适配器接口) 提供不读本机平台密钥的显式外部代理挂载，并拒绝退回直连；它不迁移现有账号或 source，也没有随官方 RC 安装。正式启用还需要本地账号引用、可撤销的凭据托管，以及 Web 改密、停用、删除和版本变更处理。临时附件引用不能直接改用公开账号 ID 作为密钥。旧网关、旧配置和旧收件库都不是新协议的兼容入口。

## 切换前要核实什么

1. **分开两个确认点。** 暂存以来源、机器人、稳定平台事件 ID 编址，保留聊天、话题和发送者。按账号限制容量和保留时间，保护尚未获准的内容；不提前下载附件。落盘后才能推进平台游标或确认暂存。原生适配器要在匹配的来源规则就绪后才取件；等 [DSH 确认普通消息已处理入站][intake] 后才能结清对应暂存，不能把它当作 Agent 已执行或结果已送达。权限改变时按现有来源重验，不将历史帧投给替换的机器人。暂存到恢复的时间不能超过宿主有效去重窗口；无法证明时须人工核对。
2. **按钮不是普通消息。** [入站只为 message 建立该持久记录][intake]，[按钮通过事件派发][button]。不能在升级后把点击当普通文本、重新批准或通过旧确认码执行；过期交互应提示原用户重新操作。连接中断、超时、部分发送及结果未知均不得盲目重放；只依据 DSH 的实际回执结算。
3. **排空不是一次计数。** [公开 IM 状态][api]给出待派与待投递数，不是阻止新工作的屏障。[宿主停机清理][dispose]也不是等待一次业务升级完成的交接 API。先停派新帧并保留原连接，阻止新的业务工作进入旧代，再核实在途入站、工具、命令、审批、平台发送与回执是否可结算。包括 Web 或调度仍能触发执行的情况，无法排空就拒绝切换。旧代释放存储和消费权后，才可启动使用同一存储的新代并确认全部原账号接管；任何代次不明时暂停，不允许进程自行改走平台直连。
4. **先按旧场景做离线回归。** 对下表每个平台及多账号正常流，用替身验证切换中持续收件、事务中断、同基座回退、回执未明不重发、旧代迟到拒绝及新代恢复原聊天。任一启用账号或适配器未覆盖、基座需变更、常驻进程自身需更新，都不应给出在线升级计划。真实平台连接连续性、丢失数和等待时间另须部署证据。

| 平台 | 原生适配的具体限制 |
| --- | --- |
| [Telegram](../../packages/channel-telegram/src/platform.js) | `poll` 等待 `emit` 后才推进 offset；相册合并依赖已见消息，话题设置、按钮和预览也有状态。只能有一个轮询者和菜单发布者，不能缓存一份独立的业务准入策略。 |
| [企微回调](../../packages/channel-wecom/src/server.js)与[长连接](../../packages/channel-wecom/src/bot-transport.js) | HTTP 回调等待 `accept`；WS 没有同等 ACK，且被动回复绑定原套接字、原请求和时间窗口。[媒体键](../../packages/channel-wecom/src/platform.js)只在内存映射中，需有归属、时限和失败回报；保留连接不能延长平台时限。 |
| [Discord](../../packages/channel-discord/src/gateway.js) | 心跳的收到序号与等待 `dispatch` 后的 Resume 序号不同。进程内 Resume 状态不能代替持久暂存，不能用重连成功推断期间事件完整。 |
| 飞书/Lark、QQ | 使用官方 Connector，不经过上述 `build` 边界。没有单独覆盖时，不能声称同一实例所有已启用账号都不断连。 |

[prior]: https://github.com/junjiangao/dsh-ai-assistant/blob/73c334bdb18c5f09e157be083b0d9d4a0afe5d8a/docs/design/reliable-upgrade-and-messaging.md#L13-L25
[constraints]: https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/experimental/im/README.zh.md#L286-L299
[connector]: https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/experimental/im-connector/src/index.ts#L482-L505
[intake]: https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/experimental/im/src/intake.ts#L134-L186
[button]: https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/experimental/im/src/outputs.ts#L132-L150
[send]: https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/experimental/im/src/send.ts#L400-L428
[api]: https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/experimental/im/src/api.ts#L708-L741
[dispose]: https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/experimental/im/src/index.ts#L195-L218

## 同基座交接：已实现的离线边界

[协调器](../../deploy/native-handover.mjs)和[常驻协议边界](../notes/native-resident-ingress.md)已有同进程事务回归和独立 Node 子进程的文本接管回归。**没有生产控制端或在线入口。** 下文仍是完整控制端必须兑现的约束，不是官方 rc.1 已有的能力。真实升级仍由 Rust 锁、计划、制品校验和结果文件负责。命令返回后才可由独立事务排空，不能让命令处理函数等待自身排空。

1. **隔离准备。** 上一版与候选都要有完整的助手提交或发布包摘要，且 DSH pin 及宿主构建摘要相同。只向 `prepare` 传入候选代次与上述标识。控制端必须在隔离环境核实制品、无平台凭据的连接和启动屏障；不能把声明版本或存在某个方法当成能力证明。没有控制端、候选不就绪或存在未覆盖账号时，不触碰生产代。用 Connector 的启用记录、显式 `externalTransport`、凭据修订、来源规则和运行状态逐项核对，不拉取密钥。即使只改访问规则也要重新预检。需要[候选宿主接口](upstream-candidates/README.md)提供原生事件回读 `ctx.im.getReceivedEvent(bot,eventId)`；普通消息被原生策略忽略时可结清暂存，但不能记为业务已执行。
2. **停派而不打断。** 平台仍可暂存普通消息。等已派入的帧收到原生入站确认，再由控制端的 `fence` 阻止 Web、调度、恢复等新增工作，但允许旧任务完成。等待原生 [`agent.whenIdle()`][idle]（默认限 30 秒，仅观察，不取消回合），要求 `settle` 证实同一代所有工作、审批、命令、发送和回执已结算，再核对 IM 待处理、各 agent 收件箱和协议在途数。未排空而旧代归属明确时，恢复旧代继续工作，不重放已发请求。
3. **单写与回退。** 旧代释放独占存储并读回无主后，才允许候选持有同一存储；候选仍不能产生业务副作用。逐个卸下旧适配器不应撤销旧代围栏。新适配器可以处于 `CONNECT`，须在 `resumeVerified` 内先等每个端点的状态确认，再回读全部原生 `ONLINE`、打开宿主屏障并核实唯一持有者。等待期间不允许发送或取件。候选未获派发且能确认安全撤销时，重新装入旧制品，用全新代次接管，旧句柄不可复用。已交接但激活回执丢失、归属不明或入站未确认时，不自动再次切换或补发。
4. **故障保留点。** 仅在既有 Rust 事务目录下记录 `native-handover.json`，只含阶段和版本、代次标识。[Rust 恢复](../../src/upgrade_transaction.rs)遇到此文件即保留现场，不能拿停机维护擅自恢复。已核实的接管、保留或回退写到 `run/native-handover-last.json` 后移除活跃标记，仅清理空目录。这不是助手升级成功回执，也不代表业务消息送达。不确定时停止取件并撤销新发送和资源读取，分别报告围栏、检查点能否核实；不能据此断言断电恢复已验收。

### 本轮已验证的部件

- [宿主候选补丁](upstream-candidates/README.md#交接停派与-agent-准入)允许原生 IM 冷启动保持停派，在既有记录处理完后停止下一条派发及恢复，不重放按钮。真实 DSH `AgentRegistry` 与默认 `AgentLoop` 在无活动、无待处理记录时锁住新 Agent 的创建/恢复和收件箱写入；已有工作或未知驱动不会被强制中断。调度、Web 及插件中不经过 Agent 队列的副作用，仍须各自有监督端证明。
- [IPC 试验](../../packages/assistant-native-im/src/resident-ipc.js)由父进程持有平台连接和 SQLite 暂存，用继承的私有 Node IPC 连接可替换子进程；通道绑定唯一代次和账号修订，不传平台密钥或文件路径。入站仍经 `residentBuild` 的源与原生回执校验；断连/未确认时保留状态，不自动重发或允许另一代接管。已知的部分发送 ID 可回传，未知结果不会升级为已发布。
- [跨进程测试](../../packages/assistant-native-im/test/resident-ipc.test.js)使用真实父子进程和 SQLite，平台及 worker 中的 DSH 事件回读用替身。覆盖多账号停派后接管、候选等主管回读期间不能收发、出站回执未明不再发、旧代晚到以及接收 ACK 丢失后的阻止切换。单独的 [协调器测试](../../deploy/test/native-handover.test.js)继续覆盖事务、保持旧代及回退。宿主补丁由独立的实际 DSH 源码用例验证，未把两组离线证据当成一次部署验收。

此桥接只支持**普通文本**。超出范围的附件不会由实验桥接承诺暂存；未覆盖媒体、资源读取、引用/预览、按钮和常驻凭据生命周期。文本模式被协调器明确拒绝作为完整在线交接库存。还缺真实候选隔离执行及构建证明、全入口屏障、真实监督端与跨进程独占存储证明、完整账号及凭据托管、Rust 安装/激活与中断后对账。保持 `--channel-online` 禁用；不能把离线 `activated` 解释为 Rust 已提交或平台已交付。

[idle]: https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/core/agent/src/runtime-types.ts#L216-L229
[startup]: https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/experimental/im/src/index.ts#L237-L274
