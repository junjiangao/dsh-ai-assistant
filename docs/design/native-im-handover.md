# 原生 IM 与常驻平台连接的分界

**这是一份缺口分析，不是已经交付的在线模式。** [重构前的验收要求][prior]区分默认的停机维护与可选的常驻入口。现在管理员可从原聊天[确认同基座维护](rust-operations-cli.md#im-与升级的边界)，但停止服务也会停止原生适配器。[CLI](../../src/main.rs) 对 `--channel-online` 在准备候选前[明确拒绝](../../src/upgrade_target.rs)，不会悄悄换成维护。以下对照 DSH `0.3.0-rc.2` 的固定源码，不代表平台或 systemd 实测。组合结果按[离线验收条件](native-im-acceptance-gates.md)分别记录。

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
| 飞书/Lark、QQ | 默认走官方 Connector，仍没有配套常驻端点。任一账号**启用**但未被覆盖，即使离线、注册撤下或没有 source 也拒绝交接；停用记录不计入启用库存。飞书默认使用 `lark:<appId>` 作为 bot ID，但 Satori 的运行平台可报告 `feishu`，未来应按官方产品设置核对两份身份，不能把任意平台名当成别名。 |

[prior]: https://github.com/junjiangao/dsh-ai-assistant/blob/73c334bdb18c5f09e157be083b0d9d4a0afe5d8a/docs/design/reliable-upgrade-and-messaging.md#L13-L25
[constraints]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/experimental/im/README.zh.md#L286-L299
[connector]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/experimental/im-connector/src/index.ts#L482-L505
[intake]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/experimental/im/src/intake.ts#L134-L186
[button]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/experimental/im/src/outputs.ts#L132-L150
[send]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/experimental/im/src/send.ts#L400-L428
[api]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/experimental/im/src/api.ts#L708-L741
[dispose]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/experimental/im/src/index.ts#L195-L218

## 同基座交接：已实现的离线边界

[协调器](../../deploy/native-handover.mjs)和[常驻协议边界](../notes/native-resident-ingress.md)已有 Rust 交接记录、OS 子进程监督与平台 IPC 的隔离回归。**没有正式 RC 生产接入或在线入口。** 下文仍是完整控制端必须兑现的约束，不是官方 rc.2 已有的能力。真实升级仍由 Rust 锁、计划、制品校验和结果文件负责。命令返回后才可由独立事务排空，不能让命令处理函数等待自身排空。

1. **隔离准备。** 上一版与候选都要有完整的助手提交或发布包摘要，且 DSH pin 及宿主构建摘要相同。只向 `prepare` 传入候选代次与上述标识。控制端必须在隔离环境核实制品、无平台凭据的连接和启动屏障；不能把声明版本或存在某个方法当成能力证明。没有控制端、候选不就绪或存在未覆盖账号时，不触碰生产代。用 Connector 的启用记录、显式 `externalTransport`、凭据修订、来源规则和运行状态逐项核对，不拉取密钥。候选启动和试探必须提供独立的 `connectorHeld` 读回，不能从 IM/Agent 停派推断账号已冻结；旧代也只有拿到配置冻结凭证后才过交接。Rust 检查写入者和阶段时核对这两类读回一致。即使只改访问规则也要重新预检。需要[候选宿主接口](upstream-candidates/README.md)提供原生事件回读 `ctx.im.getReceivedEvent(bot,eventId)`；普通消息被原生策略忽略时可结清暂存，但不能记为业务已执行。
2. **停派而不打断。** 平台仍可暂存普通消息。等已派入的帧收到原生入站确认，再由控制端的 `fence` 阻止 Web、调度、恢复等新增工作，但允许旧任务完成。等待原生 [`agent.whenIdle()`][idle]（默认限 30 秒，仅观察，不取消回合），要求 `settle` 证实同一代所有工作、审批、命令、发送和回执已结算，再核对 IM 待处理、各 agent 收件箱和协议在途数。未排空而旧代归属明确时，恢复旧代继续工作，不重放已发请求。
3. **单写与回退。** 旧代释放独占存储并读回无主后，才允许候选持有同一存储；候选仍不能产生业务副作用。逐个卸下旧适配器不应撤销旧代围栏。新适配器可以处于 `CONNECT`，须在 `resumeVerified` 内先等每个端点的状态确认，再回读全部原生 `ONLINE`、打开宿主屏障并核实唯一持有者。等待期间不允许发送或取件。候选未获派发且能确认安全撤销时，重新装入旧制品，用全新代次接管，旧句柄不可复用。已交接但激活回执丢失、归属不明或入站未确认时，不自动再次切换或补发。
4. **故障保留点。** 候选交接在既有 Rust 事务目录下记录 `native-handover.json`。副作用前写入阶段、版本、代次和独占写入者证明；确认丢失时不启动第二个事务。[Rust 恢复](../../src/upgrade_transaction.rs)遇到此文件即保留现场，不能拿停机维护擅自恢复。已核实的接管、保留或回退写到 `run/native-handover-last.json` 后移除活跃标记，仅清理空目录。这不是助手升级成功回执，也不代表业务消息送达。不确定时停止取件并撤销新发送和资源读取，分别报告围栏、检查点能否核实；不能据此断言断电恢复已验收。

### 已验证的部件与证据边界

- **监督与检查点。** [监督端](../../deploy/native-supervisor.mjs)先在隔离目录探测候选构建；运行代通过真实子进程持有 SQLite 独占租约，旧代确认关库并正常退出后再次读回无主，才允许启动下一代。每批状态来自在运行的子进程；通知端点上线之后、放行之前要重新核对整个账户库存。[Rust 检查点适配](../../deploy/rust-handover-checkpoint.mjs)沿继承 stdio 交给持现有升级锁的同一个 Rust 进程；丢确认不会改用 Node 文件写入。Rust 核对代次、写入者和阶段顺序；发出开闸前落盘，开闸回执不明就保留检查点，只允许人工核对，不重放、不抢占。
- **最小控制读回。** 工作进程只回报账户标识、修订、连接状态及来源是否配置派发。在进程内为来源规则、可访问范围和通道选项计算带临时密钥的比较值，供同一监督进程跨代核对，不传回配置正文、提示词和名单，不持久化密钥或比较值。只改准入规则但未改变账号修订，也必须拦截这次交接；在监督进程重启后不得把旧比较值当作恢复证据。
- **已运行的组合验收。** [组合用例](../../deploy/test/native-handover-combined.test.js)使用实际 Rust CLI、Node 协调器、两个 OS 进程及持久 SQLite 独占租约，以替身提供宿主和平台。覆盖正常交接、确认新代还未开闸时以全新代次恢复旧构建，和新代已开闸但回执丢失时保持隔离。[单独的原生存储回归](../../deploy/test/support/native-supervisor-store.mjs)直接加载固定上游 `ImStore` 和两类存储后端，验证旧代写入后的原生消息、回执和顺序可在新代读回，涵盖默认 JSON 及可选 SQLite。租约仍只约束参与协议的进程，不证明整个 DSH 的 JSONL 会话、其他插件域或不参与的默认宿主已经释放。
- **原生 IM/Agent 部件。** 见[固定上游候选](upstream-candidates/README.md)。IM 可在启动时保持停派，并在运行期停止下一条记录；默认 AgentLoop 仅在没有回合、维护、创建和排队记录时停止准入。[收尾补丁](upstream-candidates/bb6cdc3-handover-output-quiescence.patch)检查原生分发、接收、会话链、渲染器、发送流及回执落盘，已进入的终稿继续收尾，不主动取消；只有正向读回安静后才封住新的原生发送。调度 FIFO 与 Web 会话写入的候选也接入准入检查，可避免停派后提前预留投递或让后台模型保存继续写库。[Connector 配置冻结](upstream-candidates/bb6cdc3-connector-freeze.patch)拒绝新增、原生开户、修改（包括启停与选项重启）、换密和删除，已进入队列的动作先完成，拒绝的动作不排队重放。平台注册/卸载仍属生命周期，直接凭据接口、其他 Web 设置、驻留进程自身的密钥轮换与绕过服务的写入不在该冻结范围；这些入口必须各自落实停写或证明确实不参与交接。[后续候选](upstream-candidates/bb6cdc3-settings-admission.patch)已在 Web 设置、默认模型、配置编辑器及绑定后的本地凭据接入同一准入；启动认证、外部存储、独立插件和直接编辑文件仍不由此证明。
- **通道 IPC。** 实验桥接不传平台密钥、公开 socket 或 worker 提供的任意文件路径。端点用准确的原生消息回执清理暂存；未知结果和局部发送不重发。受限媒体模式已覆盖 TG、企微应用/机器人和 Discord 的多账号替身；每次请求附件合计不超过 128 KiB。TG/Discord 已接收入站的资源引用限原驻留实例、同账号及修订；resident 重启后不恢复旧引用。企微临时入站附件、走外置桥的文件、按钮、预览和出站引用仍拒绝。它仍是能力试验，不能作为完整库存，协调器拒绝任何声明的试验模式。

[完整 Profile 配置检查](../../deploy/test/support/assistant-profile-layout.mjs)仍只是官方 RC 配置组合。[安装版 Profile 夹具](../../deploy/test/support/profile/README.md)用固定补丁实际装载 Web、Scheduler 和助手插件，验证冻结、开放、再次冻结，并用两个独立宿主进程跑正常接管及放行前回退。替身 Telegram 入口保留同一会话 ID、两轮历史，终稿经原生回执各确认一次。旧、新进程使用同一份源码和不同的合成制品标识；可选组件和传输替身见夹具说明，不以此证明不同正式安装产物、所有写入口或真实通道。

- **飞书/Lark 普通文本及单图候选。** [候选](upstream-candidates/bb6cdc3-lark-resident.patch)使用官方 Connector、WebSocket 和产品身份，宿主收件回读必须匹配当前代次、来源与消息；旧代、处理结果未知或回读不一致不返回平台确认。单图先核对原生历史，由 ImMediaStore 按归属读取最多 128 KiB；换代后旧引用不可读。[复现脚本](../../deploy/test/support/verify-lark-resident.mjs)用同进程端点和模拟网络覆盖话题、引用、点名；单图正向场景用打补丁的原生 ImService 与内存存储核对重复入站和按需读图，故障场景仍用宿主回读替身。不含卡片、其他媒体、发送或跨进程接管。
- **QQ 被动纯文本试验。** [复现脚本](../../deploy/test/support/verify-qq-resident.mjs)用固定官方适配器、SQLite 和模拟连接验证端点换代，原账号的单聊、群聊被动预算不重置。组合脚本的 `--qq-resident` 另用两个独立 Loader 进程和原生 IM、Connector 与 JSON 存储验证同一历史的收件、投递回执和被动回复续接，回执未知不转主动发送。不验证安装版 Profile、Rust 升级事务、常驻进程重启恢复或其他消息类型。协调器拒绝该试验模式；两类官方账号都仍不计入生产可交接库存。

[单锁安装交接试验](rust-operations-cli.md)另用不同内容的本地 Git 构建和两个最小 Profile，由 Rust 持同一把锁切换源码指针、Profile 和监督进程。实际加载入口的 SHA 在执行模块前核对，开闸前回退恢复这两个指针；首条或开闸回执缺失时保留已知代次和阻断记录。该夹具不运行正式安装器，不把交接审计写成升级成功。

**正式产物与最小 Git 交接分开验收。** 本地 `build-release.mjs` 产出带归档 SHA 和 18 项 Profile 输入摘要的 Release。解包到全新目录后，用真实 rc.2 CLI 和 pnpm 运行正式安装器（`--local --no-systemd`，不启服务，不执行依赖生命周期脚本）；`profile-preflight.mjs --measure-managed` 回读的 8 项 Assistant 安装文件与归档摘要一致，另核对官方 IM 包的清单及组合文件。原版 CLI 的配置转储仍只有一套 IM/Connector 与五种适配器。Release 的清单准备与回读不是常驻宿主加载证明，不允许直接拿归档启动一套新持久运行时。

[常驻控制会话](../../deploy/native-control.mjs)已在最小 Git 布局中验证先启动旧进程、随后由 Rust 持锁接单。继承管道的首帧只给出受管暂存编号、两代入口摘要及写入者证据；常驻进程从自身实例目录核对，不接受任意路径，也不开监听端口。成功切换或恢复后原常驻连接继续处理；任何关键确认丢失都不换控制端重试。正式服务单元仍启动官方 DSH，并未分配这条控制管道；真实 Release 的启动入口和完整账号能力尚未接进同一次交接。

上线前仍需固定构建作为受支持宿主、完整 Profile 的各写入口与生命周期证明、全量启用账号与凭据迁移，以及正式安装事务与常驻监督的激活接口。保持 `--channel-online` 禁用；离线 `activated` 既不是 Rust 安装事务的 `committed`，也不是平台已交付。没有触发发布、真实平台、systemd 或 HMR。

[idle]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/core/agent/src/runtime-types.ts#L216-L229
[startup]: https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/experimental/im/src/index.ts#L237-L274
