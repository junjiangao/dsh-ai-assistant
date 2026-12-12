# 消息通道扩展契约（M1b）

基线：DSH `0.2.3-alpha.3`；2026-12-02 实现 M1b。扩展通过 `channelCore` 服务接入，服务端依赖限于 Node.js 内建模块及本仓库包。接口类型位于 `packages/channel-core/src/extensions.js`，并从包入口提供 JSDoc 类型别名。

## 注册与清理

| 接口 | 参数与结果 |
| --- | --- |
| `registerCommand(spec)` | `name`、`description`、`handler(context)`；可选 `input`、`permission`、`hidden`。返回幂等 disposer |
| `registerCallback(prefix, handler)` | 注册按钮处理器；返回 disposer，注销时同时撤销该注册的待处理票据 |
| `createCallback(spec)` | 根据 `prefix`、`routeKey`、`actor` 和可选的 `payload`、`ttlMs`、`permission` 签发一次性回调数据 |
| `registerInboundTransform(spec)` | `id`、`transform(input, context)`、可选整数 `order`。返回 disposer |
| `registerOutboundRouteResolver(spec)` | `id`、同步 `resolve(context)`、可选非负整数 `order`。返回 disposer |
| `resolveMessageBinding(sessionId, { history? })` | 查询当前绑定；`history: true` 包含历史来源。只返回深度只读的 `routeKey`、`route`、`entry` |
| `listMessageBindings()` | 深度只读绑定列表；不暴露状态库或可写对象 |

同类 ID 或命令名冲突时注册直接失败。注册时复制并冻结定义；注销只删除自己持有的注册，旧 disposer 不会删除同名后继注册。调用方使用 `ctx.effect` 将 disposer 归属插件作用域。Cordis 会并发执行多个 disposer，不能依赖它们的先后完成顺序。

```js
export const inject = ['channelCore'];
export function apply(ctx) {
  const core = ctx.get('channelCore');
  ctx.effect(() => core.registerCallback('example:', () => '操作已完成。'), 'example callback');
  ctx.effect(() => core.registerCommand({
    name: 'example', description: '执行示例操作', permission: 'owner',
    async handler(command) {
      const data = command.createCallback('example:', { action: 'confirm' });
      await command.reply('确认执行？', [[{ label: '确认', data }]]);
    }
  }), 'example command');
}
```

## 命令与菜单

名称为 `[a-z][a-z0-9_]{0,31}`，描述为 3–256 字符；内置命令及 `/start` 别名不可覆盖。处理器返回字符串时核心代发回复，返回 `void` 时可自行调用上下文的 `reply`。上下文包含只读事件、命令参数、物理入口、角色对应的 `routeKey` 及可选的 `sessionId`，不提供可写状态库。

| `permission` | 含义 |
| --- | --- |
| `any`（默认） | 已通过入口 owner 门禁的用户 |
| `entry` | 入口展示设置管理者：私聊 owner、单 owner 群或显式入口管理员 |
| `notify` | 单 owner 入口或显式入口管理员 |
| `owner` | 与升级操作相同的管理谓词：私聊 owner，或有管理权限的群 owner |

所有命令先执行 owner 校验并记录统一 `command` 审计，再分派处理器。`hidden` 命令不出现在 `/help` 和菜单。命令注册与注销会串行刷新支持 `setCommandMenu` 的适配器；队列执行前核对注册所有权，已注销适配器不再同步。Telegram 保留 default、all_private_chats、all_group_chats 三种 scope，群菜单排除私聊 `/topic`。

## 回调票据

扩展回调只接受核心签发的短票据。前缀必须为小写字母开头、以 `:` 结尾的 ASCII 名称，长度不超过 30；系统保留 `q:`、`a:`、`ap:`、旧提问编码，以及现有 `im-think:`、`im-select:` 处理器的前缀。M2a 运维桥通过注册表持有 `im-upgrade:`，禁用该插件即释放该前缀。

命令上下文的 `createCallback(prefix, payload?, options?)` 自动绑定当前物理账号、聊天、Topic、角色路由、操作者与命令权限。options 可用数字指定 TTL，或使用 `{ ttlMs, group }`。默认 TTL 为 300 秒，可设置为 1ms–24 小时；同注册、入口、操作者下的同组按钮任一认领后，组内其他票据一并失效，适用于确认/取消。最多保留 1024 个待处理票据，过期项先回收。数据最长 46 字节，满足 Telegram 的 64 字节限制。payload 为深度只读副本。

认领时重新校验 owner、命令权限、入口、操作者与 TTL，验证通过后先删除票据再执行处理器。重复点击、旧注册票据及过期票据不执行处理器。ACK 与 `callback` 审计由核心统一负责；处理器通过上下文 `reply` 回复或直接返回字符串。调用顶层 `core.createCallback` 时由调用方显式指定入口、操作者和所需权限；消息命令优先使用命令上下文方法。

## 入站转换

普通消息依次经过收据去重、owner 校验、命令/问答等拦截、角色路由和附件准备，再执行转换，最后调用 DSH `prompt`。M2b 起，STT 已由独立插件在 order 100 注册为转换器。带附件的 `/plan` 使用同一转换入口。重复收据、未授权事件和已被命令处理的输入不进入普通消息转换。

转换器按 `order` 从小到大执行，同值保持注册顺序。`input` 包含只读 `text` 和附件快照，`context` 包含深度只读的完整归一化事件，以及 `requestId` 和可选的 `sessionId`。身份、路由、收据键与请求 ID 不通过可写引用暴露。

转换返回值只允许以下字段，不支持替换身份、路径或附件文件标识：

```js
{ text: '加工后的正文', transcripts: [{ index: 0, text: '转写文本', error: '可选降级说明' }] }
```

`transcripts` 只能更新已存在的 voice/audio 附件。转换异常或返回值不符合契约时返回入站 `failed`，不推进收据与游标，不提交模型。预期可以降级的能力（例如 STT）应自行捕获异常并返回转写错误说明。提交前再次核对 owner，覆盖下载与转换期间发生的撤销。

## 出站解析

解析器必须同步返回三态之一；异步 Promise、异常及无效返回值均按拒投处理：

```js
{ status: 'resolved', route: { channel, account, chatId, threadId, owner } }
{ status: 'not-applicable' }
{ status: 'denied', reason: '说明' }
```

`threadId` 可省略，其他目标字段必须非空。核心重新校验目标账号与 owner，并自行取得状态库。解析上下文包括 `sessionId`、`source`（`schedule` 或非调度的 `user`）和只读 `scheduleIds`；`source: 'user'` 本身不保证存在 IM 绑定，需通过绑定查询确认来源。

当前顺序是内置 schedule-routes 解析器（保留 order -1000）、外部解析器、既有会话来源、默认通知。后两项仅按既有规则用于调度回合。`not-applicable` 继续，`denied` 或异常立即结束，不能回落到其他入口。M3b 将内置调度解析器迁入任务包。调度来源分类及 `(routeKey, sessionId, turn)` 投递隔离留在核心，解析器注销不改变 unattended 分类，不消耗日常用户回合的在途名额。

传输调用前重新检查目标、owner 和当前适配器，覆盖限速排队期间的撤销；已有草稿、终稿、附件和企微原生回复沿用同一授权边界。

### 正文与附件回执

非 Telegram 通道的正文全部提交后，核心先保存正文回执，再逐个调用 `sendDocument`。成功指适配器已确认平台受理，不代表用户已读；企微上传素材本身不算发送成功。只有 `published: 'no'` 表明明确未发布。发送超时、回执不明、重启时仍在发送的附件记为 `unknown`，不自动重发。任一附件未确认时会在原入口提示，账本标记 `aborted / attachment-incomplete` 并保留逐项状态，不阻止会话闲置轮换。

`/delivery status` 查看当前绑定会话最近一条未完整交付的附件回执；`/delivery retry` 仅由原 owner 在同一实例、账号、聊天与话题补发该回合明确未送达且 SHA-256 一致的附件。不重发正文、已送达或回执不明的附件，不重新运行模型。仅本地可核验的绝对路径普通文件（≤50 MiB）支持此操作。企微自建应用和智能机器人会在上传前再次校验待发字节；仅显式声明 `capabilities.documentRetry: true` 的入口可以补发，旧网关和仅转交路径的桥接传输不提供此能力。已结算历史按原账本上限保留（默认 200 条），淘汰后不可补发。真实企微服务的最终投递仍须在目标环境验收。

## 能力插件接线（M2）

`sendMessage(chat, text, options?)` 使用同一出站授权与限速；传入 `options.owner` 可明确关联发起者。`recordAudit(kind, data)` 写入既有审计日志。`canManageOperation(event)` 重用 owner 管理谓词。

`registerStatusProvider({ id, label, read })` 返回 disposer，注册可选的同步状态项；同名 ID 或 label 不允许重复，不能覆盖核心状态字段。

`onAdapterReady(listener)` 返回 disposer，会对已完成启动对账的适配器回放一次，并监听后续就绪事件；通知执行前核对订阅与适配器注册所有权。用于能力插件在不引用具体通道的情况下处理重启回报。`legacyConfig` 是旧核心 row 的配置兼容视图，独立能力 row 的显式配置优先；它不代表能力实现仍归核心。

## 适配器 owners 与注销

一个适配器 ID 绑定一个账号，`adapter.account` 默认为 `default`；host 拒绝其他账号或其他通道 ID 的入站。现有 TG / 企微适配器均已声明账号。

- 核心 `owners[id]` 键存在时始终优先，包括显式 `[]`；键缺少时采纳 `adapter.owners`，两者不做并集。
- Telegram 自报 `TELEGRAM_OWNER_ID`，企微自报实例 `allowedUsers`。传输层自己的白名单仍独立生效。
- `host.updateOwners(list)` 更新适配器的内存声明并撤销不再授权的在途投递；核心显式配置不被该方法覆盖，持久配置仍由所属插件维护。
- `host.unregister()` 同步停止接收新入站，再等待适配器停止与清理；重复调用返回同一个 Promise。成功后允许同 ID 重新注册，旧 host 不再推进游标、写附件或汇报新实例状态。清理或停止失败时保留 ID 占位，防止另一个实例争用未确认释放的资源。

M4b 的生命周期为 `active → draining → stopping → stopped`，失败则进入 `quarantined`。`host.withLease(action)` 将适配器初始化、Web 发起的通道操作纳入排空屏障；入站和发送由核心自动纳入。`host.lifecycle()` 返回 `{id,epoch,phase,leases,reason?}`，`channelCore.adapterLifecycles()` 提供当前进程注册项。默认 `adapterDrainTimeoutMs=15000`、`adapterStopTimeoutMs=5000`，在核心 row 配置，均须为正整数。

`unregister()` 进入 draining 后新输入返回 `failed`，不落收据、不推进游标；已受理的 lease 和已有会话终稿可排空。`pause()` 只停入站，保留已受理回复所需传输；`stop()` 才关闭底层资源。排空超时后旧异步作用域不能再写通道状态或发送，旧输入/限速队列与新代次分离。账本以可选 `tombstone:{epoch,at}` 和 `aborted` 封口，发送中的段标记为 `unknown`，不猜测平台结果或自动重发。封口覆盖该通道旧活跃会话；Web 历史保留，后续 IM 输入新建会话。正在执行的宿主模型/工具并不因此回滚。

停止超时或清理失败保留进程级隔离占位，同 ID 不可重装；即使迟到的 stop 返回也不自动解封，需 `dsh-assistant service restart`。单通道停用不停止 watchdog、Web 或其他通道。撤销目标通道交互票据、提问和审批；共享命令/转换器和独立 doctor row 由各自 fiber disposer 管理，不因一个适配器卸载而删除。

运行期热重载依赖宿主 `hmr` 服务；支持插件行启停、配置重载和首次动态装入。升级已经加载的 JavaScript 代码仍走受管重启，不能仅以 `dsh plugin add` 成功判断旧代码已替换。

## 能力会话与入口复用

`registerSessionPolicy({id,suppress?,interaction?,scopes?})` 以所有权 token 注册能力会话策略。`suppress(sessionId)` 阻止原生子会话流被当作日常通道回复；`interaction(sessionId)` 返回 `{route,owner,scope,denied?,taskId?}`，由核心统一处理提问/审批和存储；`scopes(event)` 提供当前入口可回答的提问短号范围。注销后不再调用该策略。

能力命令可调用 `ensureMessageSession(event)` 复用入口授权、角色工作区和会话绑定规则；`answerScopedQuestion(event,scope)` 仍执行 owner 校验。`isOwnerAuthorized(route,owner)` 与 `isRouteReachable(route)` 提供动态授权及可用性查询。`registerStatusProvider.read` 可返回字符串或 Promise，核心等待结果并在失败时显示状态不可用。

调度能力通过普通三态解析器接入；核心独立识别调度消息来源和无人值守结算，即使解析器已卸载也不占日常对话在途名额。

## 独立入口：一套通道契约，两个进程

默认仍由 daemon 挂载适配器。可选的独立网关持有平台连接，助手 daemon 的 `channelCore` 在
`DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET` 指定的私有 Unix socket 上领取工作代次，
将整个实例清单挂为普通 `ChannelAdapter`；包含同平台的多个账号/企微实例，不按平台做升级分支。
只设 socket 时每次启动自动生成代号；连接失败时不回退直连。工作进程的环境应剥离平台凭据。
切换部署方式须先在本机停稳原来直连的服务。平台专属 Web 设置页或主题创建工具目前不在网关中挂载；
通用入口策略和原有权限、收据及投递逻辑仍在核心。

继承升级栅栏的新一代只登记实例，不拉取消息，不发送菜单，也不执行待投递账本恢复。
此时 `workerReady` 仅表示新代已装配，**不是**恢复了派单；控制端显式 `resume`
之后才恢复账本，待所有入口对账完成，报 `workerActive` 再开始消费。旧代的 `drained` 也只证明 IM 回合、投递及助手派发任务已排空，
不是宿主进程退出的证明。升级程序还需单独确认旧进程已停止。同一条消息若无法判断工具是否已执行，
网关隔离待核对，不自动重放。系统收件与耗时回合是不同语义，不能将以上步骤解读为端到端零中断保证。

附件只在 worker 的原有收据及授权校验之后由 RPC 请求网关准备。企业微信短期原生回复保持原请求关联，
进度与结束动作按顺序交给持连接的网关。平台分段计算也由原适配器提供，无第二份业务实现。
不启动生产 daemon 的离线候选检查另行执行，不需要获取代号、token 或连接任何消息平台。
