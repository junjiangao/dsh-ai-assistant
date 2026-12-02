# 实现说明

## 1. 宿主兼容性

接口基线是 DSH npm `0.2.3-alpha.3`。生成器自动查找**与基线版本一致**的 `dsh-web-app`。显式传入 `--web-app` 时只提示版本差异。
`0.2.2-rc.1` 曾有两处行差异（npm 版缺 `mcp-manager`、`ui-agent-team`，且 `dsh-mcp-manager` 包不存在）。
`0.2.3-alpha.3` 相对 `alpha.2` 的 preset 变化：`tool-fs` 去掉 `config.applyPatch`、`tool-office` 改名 `tool-document`。
bundle 不再自带"禁用表现层"名单，升级核对改为检查本补丁引用的 row id 与插入包名是否仍存在。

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
- 企业微信多实例共用一个 daemon，每个实例有单独的适配器 ID、收件箱和路由。控制台聚合已挂载实例的状态。`--doctor` 读取无实例前缀的企业微信设置。`bot` 的配置检查与实际 WebSocket 订阅状态分别由诊断和运行中的服务提供。
- 新会话建好后由 `channel-core` 调 `workspaceRegistry.resolveByPath(cwd).attachSession(sessionId)`
  挂到 `Assistant` 工作区。宿主不会因为"有会话用过这个目录"就自动建条目或挂接，
  只 `ensureWorkspace` 登记目录的话，Web 侧归组里只有 `schedule` 走 `joinWorkspace` 建的会话。
  挂接失败只记 warn，不影响收消息。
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
| 定时任务聊天目标 | 已绑定的 session 可投递；new/new_once 不自动建立聊天绑定，无路由输出只留未投递记录 |
| 无路由审批及 --once | 无可用应答方时拒绝，不将请求转发给其他聊天 |
| 真实 429 与断连恢复 | 常规错误语义有单测，线上限速和恢复需业务环境验证 |
| 多 owner、多话题并发 | 需要相应真实使用场景验收 |
| 消息通道命令与设置 | 固定版本 Harness、浏览器与模拟平台已验证 `/think`、Team、Topic 隔离、企微插话与单流结算。Rust 备份后核对了入口覆盖与会话文件。真实账号的跨端场景与托管单元切换需在部署环境验证。 |
| /compact、/goal、模型切换 | 模型切换使用 DSH `selectModel`，宿主默认值由 DSH 异步写入 profile。/compact 与 /goal 的真实效果仍需会话验证。 |
| 开机自启、完整恢复 | 需部署环境验收 |
| 第三方 MCP | 项目安装器不额外安装第三方管理插件或服务。`@junjiangao/dsh-mcp-manager@0.5.2` 可在 DSH `0.2.3-alpha.3` 加载，其 Web 管理页读取工具列表时调用 `ctx.tools.schemas()` 报错。 |
| 配置变更 | 身份和话题设置在启动时加载，修改后重启生效；记忆文件每次组装重新读取，不需要重启 |
| 记忆沉淀质量 | 机制（文件、注入、工具、上限、原子写）有单测与抓包实测；"值得记什么"靠模型判断，真实会话里的事实准确性、去重效果与长期漂移需要运行一段时间后回看 `MEMORY.md`。 |
| 记忆并发写入 | 同一进程内是同步原子写；两个进程（daemon 与 `--once`）同时写同一文件时是"最后写入者胜"，不提供跨进程锁。 |
| 记忆容量 | 单文件 16384 字节上限按 UTF-8 计；达到上限后模型需要 `memory_read` + `replace` 重写，实际是否会做这一步需要真实会话观察。 |
| 调度推送真机 | 单测覆盖判据、幂等与降级；真实 `schedule` 的 `new`/`new_once` 触发、跨重启恢复与"推送到话题"需要部署环境验收。截至 `0.2.3-alpha.3` 真机验证：`new_once` + 通知路由可按回合推到企业应用（`wecom`）与智能机器人（`bot-chat`）私聊，审计记为 `outbound-final`；`turn/start` 先于调度消息到达的时序已按上条说明处理。 |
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
| `deploy/upgrade.sh` 真机验收 | 来源识别（pnpm/npm/源码/未知/双安装、pnpm shim 无全局记录、npm shim 与清单不一致）、执行顺序、失败保护（脏树、缺 tag、tag 冲突、构建失败、preset 手改、插件安装失败、跨树链接、全局目录不可写、工具链不符）、过渡态（`activating`/`deactivating`/查询失败）拒写、运行中的发布目录不重建、连续两次源码升级、`--link` 保持、`file:` 快照三种脏法、`--no-restart`/`--no-systemd`、心跳/PID 验收失败与 doctor 后复查失败都在沙盒里用假 pnpm/npm/systemctl/git 覆盖；真实机器上的一次完整升级（源码模式的 `pnpm install && pnpm run build` 耗时、真实 `git worktree`、systemd Stop 与 `ControlPID` 时序）仍需部署环境验收。 |
| 跨版本运行时准备 | Rust 用 npm 安装到数据根下的独立前缀，保留原全局运行时。此前用真实 DSH `0.2.3-alpha.3` 在隔离实例验证过版本切换。实际托管实例的停启、回滚耗时及通道重连仍需验收。旧脚本直接运行时的全局包更新由模拟用例覆盖。 |
| 升级的写入门禁与单元核对 | 过渡态/PID 缺失或非纯数字/`--no-systemd` 下的 pid 锁、`EnvironmentFile` 多份或自定义文件名、env 里覆盖数据根或 `DSH_BIN`、安装后 `ExecStart`/数据根/node 不一致，都在沙盒里用假 systemctl 覆盖；真实 systemd 的 `ControlPID` 时序与 drop-in 覆盖情况仍需部署环境确认。 |
| `--dry-run` 的探测副作用 | Rust CLI 读取 npm、pnpm 10/11 和源码树的安装记录。直接调用旧 `deploy/upgrade.sh` 仍可能运行 pnpm 或 Corepack 的全局探测。 |
| 心跳新鲜度阈值 | 默认 `UPGRADE_HEARTBEAT_MAX_AGE_MS=90000`（约两个心跳周期）；极慢盘/极大间隔的部署需要按实际心跳周期调大，否则复查会误判。 |
| 升级的失败回滚边界 | Rust CLI 在切换前保留 Profile 和用户单元。安装、启动或健康检查失败会恢复旧配置及原服务状态。跨版本 npm/pnpm 安装保留旧二进制，`link:` 使用当前 checkout。直接运行旧脚本按原有失败语义处理。真实实例的维护窗口和回滚仍需验收。 |
| 源码发布 worktree 的磁盘占用 | 每个基线 × commit 一个 `$ASSISTANT_HOME/dsh-releases/<baseline>-<commit>`，含 `node_modules` 与构建产物；脚本不自动清理旧目录（正在运行的那份就在里面，删错代价太高），由运维自行清理。 |
| `file:` 快照的同路径刷新 | 依据包清单的 `files` 核对打包范围，并比较内容哈希、残留文件和同级本地依赖。pnpm 同路径升级可能保留旧快照，脚本重新 `add` 后复查。仍有差异时可换独立 checkout 或改用 `link:`。 |

## 5. 维护

DSH 升级后重新核对接口契约、生成 preset 并查看差异，再运行 `pnpm verify`。
常驻部署的升级从 `dsh-assistant upgrade` 进入（预检 → 源码构建 → 维护窗口 → 拉起验收）。
来源判定在 Rust 中，systemd 门禁与快照校验仍可用 `deploy/upgrade-lib.mjs` 的 `unit-state` 和 `freshness` 子命令排查，
诊断实例时用 `doctor.sh --home <数据根> --dsh-bin <那份 dsh>`：这两个值会被锁定，不会被 env 文件里的同名变量覆盖。
部署路径由环境和安装器计算，凭据与运行状态不进入公开仓库。
