# DSH 接口契约（本项目实际依赖的部分，基线 0.4.0-alpha.1）

> **历史设计，非当前使用说明。** 下文保留当时的接口、命令和决策背景。当前版本以[原生 DSH 架构](../design/native-im-architecture.md)和[安装指南](../install.md)为准。

> 当前基线的源码差异见 §24。旧版行号及实测结果保留原版本标注，不代表已在 RC 上复测。
> 正文源码行号采集自 `0.2.2-rc.1`；升到 `0.2.3-alpha.2` 时复核了 preset 新增行的插件包是否存在、两处构建的行清单是否一致（§11.1）；
> 升到 `0.2.3-alpha.4` 时新增 §15（Web 表现层与启动审计），行号取自桌面随包构建（`app.asar.unpacked/dsh`），定位以符号名为准。
> `$DSH_NM` 表示当前 DSH 安装树下的 `node_modules/@deepseek-ai`；以下源码位置均相对于该目录。

## 1. 插件（Cordis row）形态

一个插件包 = ESM 模块，导出：

| 导出 | 含义 |
|---|---|
| `name` | 稳定插件名（写进 Loader 行 id 之外的调试名） |
| `inject` | 依赖的**服务名**列表；缺服务则该行停在 pending |
| `Config` | schemastery 或 zod schema；**可选**。本项目不引入 schema 依赖，自行校验 config |
| `apply(ctx, config)` | 挂载体；`ctx` 是该插件自己的 fiber 上下文 |

依据：`$DSH_NM/dsh-cmdline/lib/index.js:27-32`（`ctx.provide`）、`$DSH_NM/dsh-time-context/lib/index.js` 等官方插件导出形态、`$DSH_NM/cordis/lib/index.js:903`（`ctx.on` 的 `{global:true}`）。

本项目所用的 ctx 能力：

- `ctx.get(name)`：读服务，未就绪返回 `undefined`；`ctx.inject([...], cb)`：服务就绪时回调。
- `ctx.provide(name, value)`：提供服务；`ctx.set(name, value)` 不可用于跨 fiber 注入。
- `ctx.effect(fn, label)`：`fn` 返回 disposer（或 generator）。基线 Cordis 的 `_unload()` 用 `Promise.all` 执行清理，不能依赖多个 effect 的逆序串行完成；有顺序要求时必须由单个 disposer 显式协调。
- `ctx.on(event, listener, { global: true })`：**必须**带 `global: true`，否则带 carrier 的 agent/session 事件会被 scope 过滤掉（`cordis/lib/index.js:829-835`：`hook.global || !filter || filter(...)`）。
- `ctx.logger.{debug,info,warn,error}`。
- `ctx.interval(fn, ms)`：**不要用**。本项目用 `setInterval` + `ctx.effect` 自管，避免依赖 `cordis-plugin-timer` 是否挂载。

## 2. `!!js` 表达式（patch 层）

```js
// $DSH_NM/cordis-plugin-loader/lib/index.js:360-364
const evaluate = new Function("ctx", "expr", "with (ctx) { return eval(expr) }");
```

⇒ 表达式只能访问 **`ctx` 上可见的服务/属性**与**全局对象**。`require` 在该作用域中**不存在**（`new Function` 的函数体不在模块作用域），因此
“用 `!!js` 读身份文件”的写法不成立（身份文件由启动器运行期注册 section）。
`process`、`process.env` 可用（全局对象）。

## 3. 会话控制（`ctx.sessionController`）

服务名 `sessionController`（`dsh-api-session-controller/lib/index.js:3885` `super(ctx, "sessionController", …)`）。

| 方法 | 签名（host 侧） | 说明 |
|---|---|---|
| `create` | `({ sessionId?, cwd?, workspaceId?, agentPreset? }) => Promise<{sessionId, agentPreset?}>` | `cwd` 缺省为进程 cwd（`:731`）；`workspaceId` 与 `cwd` 互斥（`:725`） |
| `prompt` | `(request, signal) => Promise<{accepted:true}>` | `request = { sessionId, content: ContentBlock[], requestId, mode?: 'queue'|'steer', clientTimeZone? }`（`:4145-4158`）；`requestId` 幂等：同 id 重复提交返回 `{accepted:true}`（`:891,916,925,942`） |
| `resolveAgent` | `(sessionId) => Promise<{agent} \| {error}>` | 冷会话会被 resume（`:3979`、`:175-177`） |
| `cancel` | `({ sessionId }) => {accepted:true}` | 仅对已 attach 的会话；`agent.cancel({kind:'user'}, {keepInbox:true})`（`:1063-1069`） |
| `create` 的预设语义 | 见 `composeAgent` | 预设由 `agentPresets.resolve(id)` + `mount(agentCtx, id)` 组成（`:258-271`） |

错误：`RemoteError`，`error.code` 形如 `session/not-found`、`session/agent-busy`、`agent-preset/locked`、`agent-preset/not-found`。

- `create` 的 `workspaceId` 经 `workspaceRegistry.get` 解析，未知时抛 `workspace/not-found`。
- **挂接是非原子的**：会话已经建好、`attachSession` 才失败时抛 `session/workspace-attach-failed`，
  结构化负载在 `error.details`（`{ sessionId, workspaceId }`），**不是** `error.data`。`RemoteError`
  跨进程还原后不再是原类的实例，判据一律用 `error.code`。调用方应保留 `details.sessionId` 后再补挂，
  不要回退成 `create({cwd})` 重建会话。

## 4. Agent 注册表（`ctx.agents`）

- `agents.get(sessionId) => Agent | undefined`：**只对已挂载（live）会话**有值。
- `agents.turnBoundaryOf(session) => { turn, step, openTurnStartSeq, lastTurn }`（`dsh-agent/lib/index.js:486-488`）。
- `agent.whenIdle()`、`agent.status`（`'idle' | 'running' …`）、`agent.session`、`agent.id`。
- `agents.withoutInitiator(fn)`：不继承 initiator（schedule 用它投递）。

## 5. 事件

### 5.1 `agent/assistant-stream`

payload = `{ agent, frame }`（`agent` 由 `agentEvents` 注入，`dsh-agent/lib/types/dispatch.js:31-42`；发射点 `dsh-agent-loop/lib/index.js:873`）。

frame：

- `{ type:'start', attemptId, revision, turn, step }`
- `{ type:'chunk', attemptId, revision, index, time, chunk }`，chunk.type ∈
  `text-delta`（`{text}`）、`reasoning-delta`、`block-start`、`block-end`、`tool-call-delta`、`usage`、`finish`
- `{ type:'end', … , outcome: {kind:'committed',eventType,seq} | {kind:'abandoned'} }`

（`dsh-agent-loop/lib/index.js:351-470`）

### 5.2 `session/event`

payload = `(session, event)`（`dsh-session/lib/index.js:1590-1602`）。本项目关心：

- `turn/start` `{turn}`
- `turn/end` `{ turn, reason: { kind: 'completed'|'error'|'interrupted'|…, error? } }`
- `assistant/message` `{ message: { content: Block[] } }`（终稿取文本块）
- `user/message`（`surfaceOp === 'append'`）

**注意**：这两个事件都带 carrier（agent/session 作用域），监听必须 `{ global: true }`。

工具状态行的数据源也是 `session/event`，不是流帧：

- `assistant/message` 的 `message.content` 里 `{ type: 'tool-call', id, name }` 给出 callId 与工具名（`dsh-session/lib/index.js:827-831`）；
- `tool/result` 的 `data.message.source.callId` 用于清除对应状态（`dsh-session/lib/index.js:839`）。
- 工具状态行选**持久事件**而不是流帧：`assistant/message` 的 tool-call 块带确定的名字与 callId，`tool/result` 带 callId；流中只检查工具块的类型以撤回该步旁白，不读取其参数。
- 通道正文只接受公开文本块。收到工具块后，不将同一步的旁白并入终稿；已确认的工具阶段只能作为独立临时预览，原始推理、调用参数与工具结果不投递。流中若只有普通 `text-delta`，后续块到达前无法预知它是工具步骤的旁白。

## 6. 提问（`ctx.userQuestions`）

- 应答方注册：`ctx.on('user-questions/request', async (request, next) => …)`，**必须 `{ global: true, prepend: true }`**（保证排在 `api-remotes` 之前）；不认领就 `return next()`（`cordis/lib/index.js:903-918`）。
  `request = { questions, agent?, signal?, wait?: { callId, timed } }`；`questions[i] = { id, question, detail?, header?, options?: [{label, description?}], multiSelect?, intent? }`
  （`dsh-user-questions/lib/index.js:680-711`）。
- [阻塞式审批问题](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/interaction/user-questions/src/index.ts#L327-L366)（`intent.kind === 'approval'`）不带 `wait`，只有一道单选题。通道保留本次同意、拒绝及可选的 `remember.approve` / `remember.reject` 标签，也兼容旧版 `always`。仅接受原题列出的一个选项（按钮或短号），不把自由文本当成审批；`/skip` 返回本次拒绝，不记住决定。没有 `callId` 的过期问题不能补答，也不再拦截新消息。
- 迟到补答：`ctx.userQuestions.answer(agent, callId, { answers: [{id, selected: string[], custom?}] })` → `true` 表示仍是 continued 并可补入；`false` 表示问题已不再等待（`:560-596`）。
  约束：`answers` 必须**逐题各一条**（`:568`）；已有排队应答时抛 `REPLY_QUEUED`（`:566`）。
- 超时：`tool-ask-user` 用 `{mode:'timed',timeout:600}` 时，到时返回 `{pending:true, callId}`，**不是错误**（`:648-651`）。
- 状态投影：`userQuestions.attachWait` 是 Remote 流，**host 侧不使用**；本项目以自身账本 + `answer()` 的返回值判定。

## 7. 调度（`ctx.schedule`）

- 任务 target：`session` / `new_once` / `new`，`create: {cwd?, agentPreset?}`。
- 读写面：`list({active?}) => {items, shown, total, limit, offset}`、`view({id}) => entry`、
  `catalog() => ScheduleCatalogEntry[]`；`ScheduleCatalogEntry` = 记录 + `{target, involvedSessionIds, status, createdAt?, updatedAt?, executionActive?, deliveryFloorEndsAt?, lastDelivery?}`。
- `edit(request, actorSessionId?, signal?)` 的请求形状是 `{id, action:'update'|'delete', patch, expectedUpdatedAt}`——
  **目标要包在 `patch.target` 里**，不是写在顶层。`update` 返回更新后的 entry 或 `{code:'schedule_conflict'|'schedule_not_found'}`，
  `delete` 返回 `{id, deleted:true}`。`schedule/changed` 在持久写完成后同步 emit。
- 激活路径：`schedule/resolve-agent` waterfall（`dsh-schedule/lib/index.js:1495-1497`），**web-app 已自带兜底**：
  `ctx.inject(['sessionController']) → sessionController.resolveAgent(sessionId)`（`:2117-2129`）。
  ⇒ 本版本无需由通道层额外注册调度激活兜底。
- 存储：`$DSH_HOME/storages`（`storageDomain`），文件由 `dsh-schedule` 自管。

## 8. 提示词（`ctx.systemPrompt`）

- `systemPrompt.section({ name, order, text, interpolate? })`：注册到**调用上下文的 scope 层**；同名只在**同一层**冲突（`dsh-system-prompt/lib/index.js:254-257`）。
- section order 常量：`HARNESS_IDENTITY=-1000`、`DEPLOYMENT_PERSONA_PREFIX=0`、`DEPLOYMENT_PERSONA_SUFFIX=10200`（`:10-45`）。
- `interpolate: false` 的 section **原样保留**，不解析 `{{var}}`（`renderPrompt`，`:118-120`）。
- 全局层已由 `system-prompt` 插件注册 `deployment:persona-prefix/suffix` 两个 section；同一全局层再注册同名会抛错。
  ⇒ 本项目用**不同名**（`assistant:identity-soul` / `assistant:identity-system`）+ `interpolate:false`，并把 `personaPrefix` 置空。

## 9. Profile / Bundle

- Profile 目录：`$DSH_HOME/profiles/<name>`，`package.json` 里 `dsh.profile.bundles` 为**有序** bundle 名列表；`cordis.patch.yml` 为用户层。
- Bundle 包：`package.json` 声明 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`（可为数组，按序应用）（`dsh-app-boot/lib/index.js:1335-1349`）。
- Patch 语义：按行 id **整段替换 config**（不深合并）；`insert:` 追加新行（`composeEntries`/`applyPatches`）。
- Profile 自建 `pnpm-workspace.yaml` 固定 `nodeLinker: hoisted`、`autoInstallPeers: false`（`dsh-app-boot/lib/index.js:1373-1378`）。
- 模块解析双锚点：先 dsh 安装目录，再 profile 目录（`profile.js` 注释 `:1317-1321`）。

## 10. 启动与命令行

- 启动器只解析自己的 flag；**其余参数原样交给被启动的树**（`dsh/lib/bin-CRFkuRU_.js:9-19,128`），由插件用 `dsh-cmdline` 的 `parseCmdline` 解析。
- `ctx.cmdlineArgs.get()` 返回冻结的参数数组；`ctx.appExit(code)` 请求退出（`dsh-cmdline/lib/index.js:27-32`）。
- 官方 one-shot 参考实现：`dsh-headless`（`lib/startup.js` + `lib/index.js`）。本项目 `--once` 走 `sessionController`（保留 preset 工具面），不复用 headless 的直连 `agents.create`（那会绕过 preset，见 `assertAdoptable` 拒绝带 preset 的会话）。

## 11. 兼容性补充

1. **同一版本号可能有两个构建**：`~/.local/opt/deepseek-harness/resources/app/dsh`（Electron 随包）
   与 `dsh` 命令实际加载的 npm 全局安装。`0.2.2-rc.1` 时两者不一致（npm 版 `dsh-web-app` 少
   `mcp-manager`、`ui-agent-team` 两行，且 `@deepseek-ai/dsh-mcp-manager` 包不存在）；`0.2.3-alpha.2`
   两者行清单一致，`presets/standard.patch.yml` 也相同。判断"当前是哪一份"：
   `command -v dsh` 的 shim 里写死的 `NODE_PATH`（`gen-preset.mjs` 就是这么找的）。
2. **`disabled` 在启动审计阶段求值，此时行 `inject` 未生效**（细节与后果见 §15.2）：因此 `!!js` 里不能出现
   `ctx.<service>`，连 `ctx.get('<service>')` 也会让该行被判 `failed to import`（审计只打印这句，不带原因）。
   只能读 `process.*` 等全局对象。
3. **会话存储是 zstd 压缩的 JSONL**：`sessions/<cwd 编码>/<session-id>/session.v4.jsonl.zstd` + `session.lock`。
4. **`sessionController.prompt(request, signal)` 的 `signal` 必填**（内部先 `signal.throwIfAborted()`）。
5. **`turn/start` 可能在 `prompt()` resolve 之前同步发出**：依赖"在途回合"判断的逻辑必须在 submit **之前**置位。
6. **`deliverables/presented` 事件**：`present` 工具在工具结果成功后 append
   `{ turn, callId, files: [{ path, description? }] }`（`dsh-tool-present/lib/index.js:119`），
   是"把交付物发到聊天"的唯一数据源。路径是 process path（宿主机绝对路径）。
7. **权限行**：`sandbox-policy.mode`、`approval.policy`、`permission.presets` + `defaultPreset` 三处共同决定
   会话头里的 `permission/preset`、`sandbox/mode`、`approval/policy`；只改 `sandbox-policy` 不改 `permission.presets`
   会得到 "custom" 状态并可能启动失败（`dsh-permission-presets` 显式拒绝该组合）。
8. **pnpm 的 `file:` 与 `link:`**：`file:` 会把包文件硬链接进 profile（`.pnpm/<name>@file+...` 里一份），
   `link:` 只链接包本身、不展开依赖。本地开发用 `install.sh --link`（把清单里的同级包显式 link 进 profile），生产用 `file:`。
   **快照清单必须从 bundle 的 `dependencies` 派生，不能写死包名个数**：production 的
   `assistant-bundle` 当前声明 5 个本地依赖（`channel-core`、`channel-telegram`、`channel-wecom`、
   `assistant-startup`、`assistant-memory`），每个都是独立的一份 `file:` 快照，
   漏掉任何一个都会让"旧代码还在跑"看起来像已升级。
## 12. 命令面与会话/模型接口

### 12.1 人类命令注册表 `ctx.commands`

| 项 | 事实 | 位置 |
|---|---|---|
| 服务行 | base 里 `commands` 是全局行；web-app 只把 host 层的 `command-goal`、`command-compact` 关掉，交给 preset 挂载 | `dsh-base/cordis.patch.yml:321`；`dsh-web-app/cordis.patch.yml:530,546,549`；`dsh-web-app/presets/standard.patch.yml:44,76-78` |
| 注册 | `register({ name, description, input?, recordInput?, handler })` 返回 disposer；同名同层抛错 | `dsh-commands/lib/index.js:266-268` |
| 发现 | `list(agent)` → `[{ name, description, input? }]`；`find(agent, name)` → definition | `:287-297` |
| 执行 | `execute(agent, line, attachments, signal)` → `{ commandId, result: { kind: 'success'\|'error', text?, sourceEventSeq? } }`，语法/名字不认时返回 `undefined`；会 append `command/run` 与 `command/done` | `:327-407` |
| 作用域 | 注册落 global 或 agent scope；agent 层遮蔽同名全局命令 | `:423`（`view(agent)` + `ScopedLayers`） |

⇒ 通道层不要重写 `/compact`、`/goal`：拿到 live agent 后直接 `execute`，结果只回一条消息（不产生回合）。

### 12.2 `sessionController` 的列表/模型接口

| 方法 | 形状 | 说明 |
|---|---|---|
| `list(_request, signal)` | `{ items: SessionSummary[] }` | 不 resume、不建会话 |
| SessionSummary | `{ sessionId, updatedAt, agentAvailable, formatStatus, running, blank, cwd?, origin?, parentSessionId?, projections? }` | **没有 title，也没有 agentPreset**（`summaryFor` `:2733-2747`；`listFields` `:2922-2928`） |
| `selectModel({ sessionId, provider, model, reasoningEffort? })` | `{ selected }` | 会 resume 会话；成功后**同时** `agentDefaultModel.saveSelection`，即改默认模型（`:704-728`） |
| `modelCatalog()` | `{ default, routableProviders, groups, failures }`；group = `{ id, name, models: [{ id, name, reasoning?, badge? }] }` | 不需要会话，按 provider 隔离失败（`:455-520`，服务方法 `:3942-3950`）。**0.2.3-alpha.4 起移除**，改用 `modelController.catalog()`（见 §23.1） |
| `resolveAgent(sessionId)` | `{ agent } \| { error }` | 冷会话会被 resume（`:3882-3884`） |
| `agent.model.current()` | `{ provider, model, reasoningEffort? }` 或 `undefined` | 未选择时回落到会话头的路由（`dsh-agent/lib/index.js:191-200`） |
| `agent.model.select(selection)` + `ctx.sessions.flush(agent.session)` | 会话模型事件、持久化确认 | IM 的 `/model` 与 `/think` 使用会话级接口。在等待写盘后确认目标选择 |
| `llm.resolveModelInfo`、`llm.resolveCallConfig` | 模型能力及有效调用配置 | 从目录查询档位，交给当前供应商校验并解析有效推理档 |
| `agentTeams.isEnabled(agent)`、`agentTeams.setEnabled(agent, enabled)` | 根会话 Team 模式 | IM 与原生 Web 使用同一状态。当前预设提供的 Plan、Goal、Compact 和 Permission 通过 `ctx.commands` 查找和执行 |

来源文件：`dsh-api-session-controller/lib/index.js`（`$DSH_NM` 下的 npm 全局安装）。

### 12.3 Telegram 侧事实

- Bot API `getMe` 返回 `can_join_groups`、`can_read_all_group_messages`：后者为 `true` 表示群隐私模式关闭（bot 能读到群里所有消息），`/status` 与 doctor 用它诊断。
- `setMyCommands` 的 `scope` 是对象（`{ type: 'default' }`、`{ type: 'all_group_chats' }`、`{ type: 'chat', chat_id }`）；命令名 `[a-z0-9_]{1,32}`，描述 3–256 字符。
- `sendMessage` 拒绝 `message_thread_id = 1`（General），而 `sendChatAction` **需要** 1 才能显示在 General：两条路径故意不对称。
- 群里的命令形如 `/new@BotName`，目标与 `getMe` 返回的机器人用户名比较。Telegram 标记为 `bot_command` 的未知命令返回帮助，普通斜杠路径仍可作为文本提交。

### 12.4 本项目消息通道扩展

M1b 已提供动态命令、受控回调票据、入站转换、三态出站解析、只读绑定查询以及适配器注销原语。具体签名、权限与 owners 优先级见 消息通道扩展契约。它们属于本项目 `channelCore` 服务，不是 DSH 原生命令注册接口。

## 13. 调度投递与会话目标

- 到点后 `schedule` 把指令作为 **user 角色消息**追加进目标会话：`session/event` 的 `type` 是 `user/message`，
  `data.source.kind === "schedule"`。单次投递正文以 `[SCHEDULE REMINDER]` 开头并带 `schedule_id_json` /
  `occurrence_at` / `reminder_prompt_json`；批次投递带 `reminders_json`。源码：
  `dsh-schedule/lib/index.js:885`、`…:1387`、`…:2561`。
- 三种目标：`session` 复用已有会话（天然带着既有聊天绑定）；`new_once` 预留一个会话 id、首次投递创建后复用；
  `new` 每次投递新建。后两种由宿主创建会话，**不携带任何 channel/chat 信息**——`schedule` 只认识会话，不认识聊天。
- 推论：把定时产出送到某个聊天，必须由 channel 层自己建立「会话 → 聊天」的映射。
  `channel-core` 用 `$DSH_HOME/channels/schedule-routes.json` 保存 `scheduleId → 物理入口`
  （建任务时实时捕获 + 启动与 `schedule/changed` 对账按 `involvedSessionIds` 唯一映射），
  投递时再按「记录 → 会话来源回溯（含 routes history）→ 默认通知路由」解析，
  因此 `new_once`/`new` 目标也能送回发起的聊天。没有 IM 来源（Web 创建）或多入口歧义时不猜聊天。
- 并发与归档：`new_once` 用 `target.sessionId` 预留会话 id，投递前若该会话已归档会抛 `schedule/target-archived`；
  `new` 每次投递生成随机会话 id 并写进 `lastDelivery.targetSessionId`。两者创建会话后都走
  `registry.resolveByPath(cwd)?.attachSession(sessionId)` 挂工作区，失败只记日志、不阻断投递。
  归档顺序（`dsh-workspace/src/index.ts` `archiveSession`）决定了迁移的介入点：
  `stopActivity !== true` 时**先**跑 `workspace/session-activity` waterfall（`(payload, next) => Promise<Activity[]>`），
  `dsh-schedule` 的监听器把仍指向该会话的活跃任务报成 activity，**有 activity 就直接拒绝归档**；
  `stopActivity: true` 时不问 activity，写入归档集合后跑 `workspace/session-stop` 由 `dsh-schedule` 删掉这些任务；
  最后才发 `workspace/session-archived`（parallel，载荷 `{sessionId}`）。所以迁移必须在
  `session-activity` 里、`next()` 之前完成——`session-archived` 时任务往往已被删光。
  `workspaceRegistry.archivedSessionIds` 是只读 getter，可用于启动时的兜底对账。
- 会话 header 里的 `cwd` 与 `agentPreset` 是**事实来源**（`dsh-session/src/types.ts` `SessionWireHeader`、
  `ctx.get('sessions').get(id).header`）：迁移 `new_once` 目标时优先继承它们，会话记录读不到才回退角色配置。

## 14. 权限审批

- `approval/request` 是独立 waterfall，不是 §6 的审批问题，不提供持久授权。监听需 `{ global: true, prepend: true }`。
- 请求为 `{ agent, toolName, callId?, reason?, displayReason?, signal? }`；`displayReason` 是按语言索引的文本对象。
- 返回 `allowed-once`、`rejected`、`cancelled`、`unavailable`，不认领时调用 `next()`。
- DSH 在开放回合中写入 `approval/asked` 与 `approval/decided`。只有 `allowed-once` 授权原操作一次。
- 无应答方或应答异常时返回 `unavailable`；请求信号取消时返回 `cancelled`。
- `dsh-base/cordis.patch.yml` 以 `DSH_PERMISSION_MODE` 决定默认写入模式，缺省 `workspace-write`；
  完整访问配 `never`，其他模式配 `ask`。本项目保留底座的权限预设组合。

来源：`dsh-user-approval/lib/index.js:153-213`、`lib/types/types.d.ts`；
`dsh-sandbox/lib/index.js:137-156`；`dsh-base/cordis.patch.yml:243-276`。

与 Web 控制台共存时，认领范围按会话归属划分：`api-remotes` 只接管带 carrier（浏览器会话）的请求（§15.4），
本项目只接管本通道路由表里的会话，其余一律 `next()`。

## 15. Web 表现层与启动审计（按 0.2.3-alpha.4 核对）

### 15.1 Patch 合并语义（决定"覆盖行怎么写"）

- `applyPatches` 按 id 逐键覆盖：`for (const [key, value] of Object.entries(overrides)) target[key] = value`；
  `config` 是整段替换（`dsh-app-boot/lib/index.js:7177-7230`）。
- `insert:` 的子条目会进入 id 表，可以按 id 覆盖一个已插入的行；
  **未知 id 只告警并跳过**（`patch: entry %C not found`），所以改名会让覆盖悄悄失效。
- 覆盖行若写了 `name` 且与上游不一致，Loader **告警并跳过整行**（`:7223`）。
  ⇒ 本项目的覆盖行不写 `name`，包名/行名漂移改由 `gen-preset.mjs` 的 row id 核对暴露。

### 15.2 必需行清单（为什么 `--once` 必须成组关 Web 行）

- `requiredStartupEntryIds = [agent-loop, tool-registry-native, tool-registry-ptc, webserver, web-runtime, modules, connection, headless-runner, acp, sdk-jsonrpc-server]`
  （`dsh-app-boot/lib/index.js:12074-12085`）：其中任一行 pending/failed 会抛 `StartupError`，其余行只告警。
- `disabled` 的行**不参与**审计（`inactiveEntries` 先 `if (entry.disabled) continue`，`:12190`），
  而且 disabled 的行根本不会 init（`cordis-plugin-loader/lib/index.js:743`）。
  ⇒ 关掉一个必需行是安全的；但**只关一半**（例如关 `webserver` 留着 `web-runtime`）会让后者 pending 成必需行失败。

### 15.3 Web 行与命令行

| 行 | 事实 | 位置 |
|---|---|---|
| `web-startup` | 用 commander 解析 `ctx.cmdlineArgs` 的**同一份** argv（`--host/--port/--public-url/--trusted-host/--no-open/--tls-*`），成功后 `ctx.provide("webStartup", { openBrowser: options.open, … })` | `dsh-web-app/lib/startup.js:24-70` |
| 未知选项 | `program.error(...)` → `parseCmdline` 捕获 CommanderError → `ctx.appExit`：**进程直接退出**，其它插件没机会解析自己的 flag；`--help` 同样以 web 版帮助为终止 | `dsh-web-app/lib/startup.js:70`；`dsh-cmdline/lib/index.js`（`parseCmdline`） |
| `webserver` | `inject: [webStartup]`；`host: ctx.webStartup.host ?? '127.0.0.1'`、`port: … ?? 3080`、`tls`、gzip 压缩参数 | `dsh-web-app/cordis.patch.yml:196-207` |
| `web-runtime` | `inject: [webStartup]`；`publicUrl`、`surfaceContext: true`、`openBrowser: !!js ctx.webStartup.openBrowser`、`printUrl: true`（`--no-open` 未给出时 `openBrowser` 为 **true**） | `…:213-220` |
| `connection` | 插件自身 `inject = []`，config `trustedHosts: z.array(String).default([])`；`/api` 路由在 `ctx.inject(["webServer"])` 内注册，没有 webServer 时**仍然提供 `connection` 服务** | `dsh-client-connection/lib/index.js:711-746` |
| 信任围栏 | 只接受 loopback、监听地址本身（bind IP）或 `trustedHosts`；advertised `publicUrl` 不参与 | `dsh-client-connection/lib/index.js:235-240` |

⇒ 本项目把 `webserver` 的 `host` 钉在 `127.0.0.1`、`web-runtime.openBrowser` 钉在 `false`，
并在 `--once` / `--doctor` / `--help` 下把 `web-startup`+`webserver`+`web-runtime` 三行一起 `disabled`；
`connection` 改为 `inject: []`，让必需的会话链路（`session-controller → file-upload → connection`）在没有 `webStartup` 的模式下也成立。

### 15.4 与 `api-remotes` 的共存

- `api-remotes` 只 inject `typertGateway`，把 allowlist 里的 Host 事件（含 `approval/request`、`user-questions/request`）
  通过 typert Gateway 转发给浏览器（`dsh-api-remotes/lib/index.js:1-160`）。
- `dsh-user-questions` 触发 `user-questions/request` 时对所有带 `Agent` 的会话均会传入 `scopeTarget(agent, agent)`；`api-remotes` 只认 `carrierKeyOf(this)`，因此 IM 会话同样会命中先注册的 `api-remotes` 监听器并被转入浏览器队列挂起。
  ⇒ 本项目的 `approval/request` 与 `user-questions/request` 必须以 `{ global: true, prepend: true }` 注册在 waterfall 最前：本通道路由表内的会话由 `channel-core` 优先认领，其余（Web 控制台）会话立即 `next()` 放行给 `api-remotes`。

## 16. 工具与提示词注册契约（0.2.3-alpha.4 核对，assistant-memory 的实现依据）

### 16.1 `ctx.tools.register(tool)`

工具定义只需这几项（`assertToolDefinition`，`dsh-tools/lib/shared-B6s8-yfD.js:663-671`）：

| 字段 | 要求 |
|---|---|
| `name` | 非空字符串；`run_code` 是 PTC 保留名，不能注册也不能遮蔽 |
| `description` | 模型看到的能力说明 |
| `parameters` | **JSON Schema 对象**，必须落在 DSH 支持的子集内 |
| `output` | 必须声明 `{ schema, render }`；`schema` 同样走子集校验，`render(args, value)` 返回内容块数组 |
| `execute(args, exec)` | 可选；返回值按 `output.schema` 校验，不匹配抛 `ToolOutputError` |

- 支持的 schema 子集：`type`（单个字符串）、`properties`、`required`、`additionalProperties`、`items`、`enum`、`const`、`oneOf`，外加 `description`/`title` 这类注解；其它关键字一律拒绝（`checkSchemaNode`，同文件 `:173-260`）。
- `defineTool` 只是包装：把参数 spec 编译成 JSON Schema，并在 `execute` 外面套一层 `validateJsonSchemaValue`（`dsh-tools/lib/index.js:274-355`）。**不引它的包也能注册**，代价是参数校验要自己写——本项目在 `execute` 里显式拒绝非法 target/mode/content。
- 投影给模型时只保留 `name/description/parameters/deferLoading`（`projectToolSchema`）。
- `register` 返回 Cordis disposer；带 `guidance` 的注册会额外挂一个 prompt section。

### 16.2 `ctx.systemPrompt.section(definition)`

- `definition = { name, order, text, interpolate?, retirement?, replacement?, complete? }`，`order` 必须是有限数（`dsh-system-prompt/lib/index.js:480-497`）。
- `text` **可以是函数** `(context) => string`：每次组装都会重新调用（`:665`）。这是"写入后立即生效"的实现基础。
- `interpolate: false` 原样保留文本；默认会解析 `{{var}}`，未知变量直接抛错。
- 组装时每段 `text.trim()`，空串被过滤（`:337`）——空 section 不会留下只有标题的噪音。
- 内置 order 常量（`SECTION_ORDERS`，`:231-266`）：`HARNESS_IDENTITY=-1000`、`DEPLOYMENT_PERSONA_PREFIX=0`、`TOOL_*: 1000-3100`、`DEPLOYMENT_PERSONA_SUFFIX=10200`。本项目：身份 0 / 10200，记忆 20（紧跟 SOUL）。
- 同一全局层同名 section 会冲突，因此本项目用 `assistant:identity-*` 与 `assistant:memory` 两个命名空间。

### 16.3 "写入后立即生效"的实际链路

`agent-loop` 在每个 step 的 `preStep` 重新 `systemPrompt.assemble(...)`（`dsh-agent-loop/lib/index.js:714`），再用 `assembly.systemUpdates(session, renderedSections, retry)`（`:867`）与已提交状态比对，只把**变化过的 section** 以 `system/message` 下发，文本形如 `The following replaces the earlier instructions from <section>.`。

实测（本机 0.2.3-alpha.4，假 provider 抓包）：模型在一步里调用 `memory_update` 后，**同一回合的下一步**请求里就出现了这条替换消息，内容包含刚写入的事实。

⇒ 记忆 section 用函数式 `text` 是正确做法；若在 `apply` 时读一次文件注册静态文本，则只有重启后才会更新。

## 17. 定时推送、用量与语音（0.2.3-alpha.4 核对）

### 17.1 调度投递的标识特征

- `schedule` 到点后把指令**注入**为普通用户消息：`createUserMessage({ content, source: { kind: 'schedule' } })`，然后 `agent.inject(...)`（`dsh-schedule/src/runtime.ts:386`、`src/index.ts:766`）。落到会话里就是 `user/message` 事件，`data = UserMessage`（`role`/`content`/`source`），**没有** `turn` 字段。
- `session.header.origin` 在 0.2.3-alpha.4 为 `'subagent' | 'side'`，0.3.0-rc.1 还可读取 `'rewind'`；`new` / `new_once` 目标用 `controller.create(...)` 建会话时不写 origin（`dsh-schedule/src/runtime.ts:506-512`）。
  ⇒ **不能用 origin 或"会话是新建的"来识别调度会话**，唯一可靠判据是那条 `user/message` 的 `source.kind`。
- `user/message` 的 `data` 就是消息本体（`adoptSessionEvent` 对 `user/message` 深冻结的是 `event.data` 而非 `event.data.message`，`dsh-session/src/index.ts:120-121`）。
  `assistant/message` / `tool/result` 才是 `{ turn, step, message }` 形状。

### 17.2 用量数据

- `assistant/message.data.usage` 是 `TokenUsage`：`{ inputTokens, outputTokens, totalTokens?, cacheReadTokens?, cacheWriteTokens?, reasoningTokens? }`；
  计数**互斥**：`inputTokens` 只含未缓存输入，缓存读取/写入单独计（`dsh-llm/src/types.ts:176-196`、`dsh-session/src/types.ts:353-367`）。
- `sessionStats`（投影单元）只提供 turns/steps/llmMs/toolMs/ttft/decodeTokens，**没有** 输入/缓存 token，
  所以 `/usage` 直接读持久事件的 `usage`，不依赖投影，也不依赖 `sessionProjections` 的读取面。

### 17.3 语音与音频

- 归一化：`voice`/`audio`/`video` 都进 `attachmentsOf`（`packages/channel-telegram/src/normalize.js`），带 `file_id` 与 `file_size`；
- 下载：适配器 `attachFiles` 在 `prepareAttachments` 阶段调用 `transport.downloadFile({ fileId })` → `host.saveAttachment`（落 `workspace/inbox/<date>/`），
  路径写回 `attachment.path`；下载失败只记日志，不挡这条消息。
- ⇒ 转写只需要读 `attachment.path`；core 在授权与落盘之后跑 STT，失败只降级。

## 18. 企业微信回调与通道能力声明（0.2.3-alpha.4 实测）

### 18.1 `ChannelAdapter.capabilities`（本项目新增的契约扩展）

```js
/** @type {{ edit?: boolean, buttons?: boolean, typing?: boolean }} */
capabilities = { edit: false }
```

- 缺省视为"全支持"，因此既有 Telegram 适配器一行不改。
- `edit: false` 时 core 的 outbound 会：
  1. `flushDraft` 直接返回（不发流式草稿，避免每条草稿变成一条撤不回的消息）；
  2. `turn/end` 走 `send` 而不是 `edit`（`current.messageId === null || !canEdit(channel)`）。
- 代码位置：`packages/channel-core/src/protocol.js`（类型）、`src/outbound.js`（`canEdit()`）。

### 18.2 企业微信回调加解密（纯 node:crypto）

| 项 | 事实 |
|---|---|
| key | `EncodingAESKey` 43 位 base64（无 padding），补 `=` 后解出 32 字节；IV = 前 16 字节 |
| 算法 | AES-256-CBC |
| 补位 | **PKCS#7，块长 32**（不是 AES 的 16）⇒ `setAutoPadding(false)` + 自己补/去补位 |
| 明文 | `random(16) + msg_len(4, 大端) + msg + receiveid` |
| 签名 | `sha1(sort([token, timestamp, nonce, encrypt]).join(''))`，小写十六进制 |
| 校验 | 解密后 `receiveid` 必须等于本企业 CorpID（否则是别的企业/套件发来的包） |
| 验证 URL | GET 的 `echostr` 同样加密：验签 → 解密 → **原样**返回明文 |

实现：`packages/channel-wecom/src/crypto.js`。注意：去补位必须留在 `Buffer` 上，
先把明文转成 utf8 字符串再转回来会破坏前面 20 字节的随机数与长度字段。

### 18.3 回调入口与消息形状

- 回调是**扁平 XML**：`<xml><Key><![CDATA[value]]></Key>…</xml>`，没有属性与嵌套业务字段
  （`packages/channel-wecom/src/xml.js` 只实现这个子集；不展开实体，天然免疫实体膨胀攻击）。
- 企业微信只等 **5 秒**：本项目按「验签解密 → 落盘收件箱 → ACK」处理，不做被动回复（见 §18.6）。
- 消息类型：`text` / `image` / `voice` / `video` / `file`；`event`、位置、链接等一律判为 unsupported 只记日志。
- 媒体只给 `MediaId`：`cgi-bin/media/get` 取字节（错误时返回 JSON，需要按 errcode 判失败）。
- 文本上限 **2048 字节**；`message/send` 用 `touser`（成员 UserID），自建应用是"应用 ↔ 成员"一对一。
- 频控错误码 45009 / 45033 等视为可重试：异常上带 `retryAfterMs`，由 core 的限速器重排队。
- **没有消息编辑 API**，也没有 inline keyboard —— 这两点直接决定了 §18.1 与「请求短号」的实现（见 §18.6）。

### 18.3a 实例（同进程多账号）

core 的 `registerAdapter` 以 `adapter.id` 为键去重，重复即抛错；账本、路由与收件箱目录也都按这个 id 分。
因此"一个进程接多个企业微信账号"必须靠**实例名**区分，而不是只靠 `account`：

| 项 | 来源 | 默认 |
|---|---|---|
| 实例名 = `adapter.id` | `config.instance` → `DSH_WECOM_INSTANCE` → `'wecom'` | `wecom` |
| 字符集 | `^[a-z0-9][a-z0-9_-]{0,31}$`（同时用作目录名与 URL 路径段） | — |
| 收件箱与 sim 目录 | `$DSH_HOME/channels/<instance>/<account>/`、`…/channels/<instance>/sim/` | — |
| 状态接口 | `/assistant-settings/wecom` 返回全部实例（`instances` 数组）；非默认实例另挂 `/assistant-settings/wecom/<instance>` 单实例视图 | — |

保留实例名 `wecom` 即可继续使用既有数据目录和默认设置接口。

默认 Profile 与控制台使用相同的启用口径。空或占位的 `TELEGRAM_BOT_TOKEN` 会让 bundle 跳过 Telegram；手动挂载模拟适配器时也没有 Telegram 设置路由。企业微信没有启用实例时同样没有设置路由。前端收到 404 即隐藏对应卡片，两个都不存在时显示空态。

**状态接口按"一次看全"设计**：每个实例各注册一次同路径会互相覆盖，所以注册动作由 `apply`
在所有实例挂载完成后执行一次。默认路径的响应体把 `wecom` 实例（缺失时取首个实例）的字段摊在顶层（旧脚本读
`mode`/`account`/`health` 不受影响），另附 `instances: [{ instance, mode, account, allowedUserCount, health }]`。
控制台按数组逐实例显示启动、连接和错误状态。`allowedUserCount` 来自该实例的传输配置，实际入站权限再由 core 的同名 `owners` 校验。

**多实例由 env 驱动，不靠 patch 行数。** 原因：`applyPatches` 只按**已存在的顶层行 id** 覆盖 config，
实例 profile 补丁里新增的 id 会被跳过（只告警），所以"每个实例一行 patch"根本不生效。
现在的做法是一行插件按 `DSH_WECOM_INSTANCES` 循环挂载：

```sh
# 列出的就是全部实例；默认实例要一起写进去，不做隐式包含
DSH_WECOM_INSTANCES=wecom,work
# 默认实例也使用自己的模式
DSH_WECOM_WECOM_MODE=wecom
DSH_WECOM_CORP_ID=...
DSH_WECOM_PORT=28790
# 非默认实例：前缀 = DSH_WECOM_<实例名大写，- 变 _>_
DSH_WECOM_WORK_MODE=bot
DSH_WECOM_WORK_BOT_ID=...
DSH_WECOM_WORK_BOT_SECRET=...
DSH_WECOM_WORK_ALLOWED_USERS=work-owner-id
```

- 实例名只认 env；patch 里手写不一致的 `instance` 会在启动时直接报错，而不是被静默改写。
- 常驻模式由插件解析实例。非空 `DSH_WECOM_INSTANCES` 时，列表中每个实例只读实例级模式。全局模式保留用于无列表的单实例。
- 显式配置模式、凭据与白名单。模式为空时显示停用，缺失时显示迁移提示。接入身份变化须使用新的实例名，避免消费旧收件箱。
- `wecom`/`bridge` 模式各占一个监听端口，多实例要各自分配（例如 28790 / 28791）。

还有一处不在插件里、但漏了就"静默失败"：**`channel-core` 的 `owners` 按适配器 id 索引**。
M1b 起，核心 `owners` 没有实例同名键时采纳适配器自报的 `allowedUsers`；有同名键时以核心配置为准，显式 `[]` 仍拒绝全部用户，两者不做并集。传输层白名单继续独立校验。配置示例见安装指南。

### 18.3b 智能机器人原生回复流

`sessionController.prompt` 将 `requestId` 持久化为 `message.source.rpcId`。DSH 0.2.3-alpha.4 的 `agent/inbox/claimed` 全局事件携带 `{agent,message,turn}`，队列输入每回合领取一条。用实例原始 `req_id`、Session 和 `rpcId` 关联回复流。被取消的队列输入由 `agent/inbox/discarded` 结算。终帧发送前更新投递账本，回执不确定时保留待核对结果。

智能机器人回复帧使用同一 `stream.id`，`finish=true` 结算。流式内容按 UTF-8 字节切分，在现有实例消息字节限制内工作。已有推送、短号及交付物通过各自的路径处理。企业微信真实私聊、群聊频控、超时降级与折叠思考以实机验收为准。 [企业微信 Node.js SDK](https://github.com/WecomTeam/aibot-node-sdk)

被动回复（`aibot_respond_msg`）只能用原始 `req_id`，且只在收到消息后的 **5 秒**窗口内有效。因此终稿满足以下任一条件时必须改走主动发送（`aibot_send_msg`）：流式已关闭（`mode: 'off'`），或已超过首帧窗口。`mode: 'off'` 还要保证**所有分段**都走主动发送的同一条 per-chat 串行队列——首段若留在被动通道，会与后续分段分属两条路径，出现"后一段先到、前一段不显示"。`aibot_send_msg` 的 markdown 上限是 4096 字节，所以 bot 模式的 `maxTextBytes` 默认 4096（自建应用与桥接仍为 2048），显式配置优先。

### 18.4 桥接协议（`bridge` 模式）

- 入站：`POST <path>`（默认 `/bridge/inbound`），JSON 形状
  `{ id, userId, chatId?, text, attachments?: [{ kind, url, name?, transcript? }], ts? }`；
  配了 `DSH_WECOM_BRIDGE_KEY` 就校验 `x-bridge-key` 或 `Authorization: Bearer`，没配则只接受 loopback。
- 出站：`POST <DSH_WECOM_BRIDGE_URL>`，`{ kind: 'text'|'file', chatId, text|path, caption? }`，成功可回 `{ id }`。
- 附件下载直接 GET 附件 URL（仅 http/https）。

### 18.5 与 schedule 推送的关系

企业微信没有"游标"可回退：入站先落盘收件箱（§18.6），由后台循环**持续退避重试**直到 core 受理
（1s→60s 封顶；一条持久失败的消息不会阻塞队列），平台侧重投由收件箱按 id 去重，不依赖 offset。
定时任务的主动推送仍走 §7.6 的默认通知路由，
目标可以是 wecom（`/notify here` 写在企业微信聊天里即可）。

### 18.6 持久化收件箱与"短号"交互（reviewer #2 / #3 的实现依据）

**收件箱**（`packages/channel-wecom/src/inbox-store.js`）：

| 文件 | 内容 | 语义 |
|---|---|---|
| `inbox-queue.jsonl` | 未结算事件（一行一条，追加写 + `fsync`） | 只有落到这里的记录才算"已接收"；ACK 在它之后 |
| `inbox-done.json` | 已结算 id 的收据（有界 FIFO） | 跨重启去重：同一 id 再入队判 duplicate |

- 目录 `0700`、文件 `0600`；队列有上限（默认 2000），满了抛 `InboxFullError` → 服务回 5xx 让平台重试，不静默丢。
- 加载时坏行被跳过并计数，随后压缩掉；`settle` 写收据 + 移除内存记录，累计 32 次结算压缩一次队列文件。
- 写盘边界：追加与重写都用"循环写满 + fsync"（`writeSync` 允许短写）；加载时若队列末尾缺少换行
  （崩溃截断），先把已恢复的有效记录原子重写并补上换行，**再**允许追加——否则新记录会与旧尾巴拼成一行，两条都丢。
- 运行期失败回滚：append 前记下 `fstatSync(fd).size`；短写/ENOSPC 等写入或 fsync 失败时立刻
  `ftruncateSync` 回滚到写入前的干净行尾（并 fsync），半行不会污染下一条成功入队的消息；
  回滚本身失败则置 `poisoned`，拒绝后续追加直到重新 `load()`（会修复尾部）。
- `load()` 期间同样默认 `poisoned`（**构造时初始即为 true**）：只有读盘 + 尾部修复 + fsync 全部成功后才会解禁。
  `load()` 抛错时实例保持有毒、内存状态被清空，后续 `enqueue()` 一律抛错（HTTP 回 5xx），绝不会"修尾失败还回 200"。
- 启动顺序（**先恢复后开门**）：`adapter.start()` 先 `bumpEpoch()` 再 `inbox.load()`，两步成功后才 `ready = true`；
  HTTP 回调服务只在这之后才 `listen()`。任一步失败 ⇒ 不监听、`accept()` 抛"尚未完成启动恢复"（回调 5xx），
  端口始终不开。
- 消费是**串行**的（同一时刻只有一个事件在 `host.ingest` 里），但每轮从队首扫一遍并**跳过仍在退避窗口内的记录**，
  继续处理后面的：一条持久失败的消息不会把整个队列卡住。失败留队列、指数退避（1s→60s 封顶），成功才结算。
  重启时 `start()` 调 `load()` 继续消费，已结算的不会重复提交。

**请求短号**（`render.js` + `adapter.js`）：

- 渲染：`A1-1 · 1. 批准一次` / `A1-1 · 2. 拒绝`，末尾提示回复格式；审批前缀 `A`、提问前缀 `Q`，
  依据是 callback data 的前缀（`ap:` vs `v1|`）。形状是 `<A|Q><epoch>-<seq>`：`epoch` 来自
  `channels/wecom/<account>/choice-epoch.json`（每次 `start()` 原子 +1 并 fsync，拿不到就拒绝启动），
  `seq` 进程内递增并查重。**不能**用 A1/A2 这种"每次启动从 1 开始"的递增：重启后计数器归零，
  迟到的 "A1 1" 会误命中新审批；随机码也只是概率上不撞——epoch 是数学保证。
  前提是**保留该账号的状态目录**：epoch 文件与收件箱同目录，只要它还在，短号就跨重启永不复用；
  文件被删而历史状态还在时（见下）会拒绝启动，而不是重新从 `A1-1` 开始。
- 登记时机：**transport.sendMessage 成功之后**才把 `code → { options, expiresAt }` 放进该聊天的待办表；
  发送抛错则不登记（用户没看到那条请求）。
- 匹配：只接受 `<code> <index>` 两段（`A1-1 1`、`a2-1 2`、全角 `Ａ１－１　１` 也认），命中后合成 callback 事件；
  纯数字回复按普通文本处理。**消耗时机在 core 确认受理之后**：denied（非 owner）与 failed 都保留待办，
  否则别人能把 owner 的审批点掉、临时失败也会白白消耗用户的一次回复。
- 多选题刷新：core 的 `questions.redrawQuestion` 走 `adapter.edit(chat, messageId, text, { buttons })`；
  wecom 的 `edit` 记住"messageId → 短号"，刷新时沿用同一短号并刷新选项与过期时间（找不到才新分配），
  用户可以连续按短号完成多选与提交。
- 过期：默认 600 秒（与 core 的审批超时对齐），每次交互与每 60 秒的定时器各清理一次。
- 跨代次隔离（P1）：适配器每次启动生成一个 `bootId`（`crypto.randomUUID()`），收件箱记录入队时带上它；
  消费时**只有 `record.bootId === 当前 bootId` 的记录**才允许用内存待办表解析短号，旧代次（含旧版本文件里没有
  `bootId` 的记录）一律按普通消息处理。这样重启后即使短号碰巧复用，迟到的旧回复也不可能命中新审批——
  这是确定性隔离，不依赖概率。
- 代次 epoch（P1 最终收口）：`choice-epoch.json` **严格 fail-closed** —— 只有文件不存在（`ENOENT`）才按 0；
  读盘错误（EIO/EACCES…）、JSON 损坏、epoch 非正整数一律抛 `WECOM_EPOCH_INVALID` 拒绝启动，绝不静默回退到 0
  （那会让新进程重新分配 `A1-1` 并复用历史短号）。更极端的情形：`choice-epoch.json` 缺失时用
  `readdirSync(dir)` 判断"是否真首次初始化"——
  · 目录不存在或**完全为空** ⇒ 按 0 生成 `epoch = 1`（真首次）；
  · 目录存在且**除孤儿临时文件外非空**（`.initialized` 标记、`inbox-queue.jsonl` / `inbox-done.json`，或任何其它状态文件）
    ⇒ 抛 `WECOM_EPOCH_MISSING` 拒绝启动；
  · 目录里**只有** `choice-epoch.json.tmp-*`（上次首次初始化在 rename 前被 SIGKILL/断电，临时文件从未生效）
    ⇒ 按"首次初始化未完成"返回 0，`bumpEpoch()` 写入前会顺手清理这些孤儿临时文件；
  · `readdirSync` 抛 `EIO`/`EACCES` 等 ⇒ 直接拒启（绝不吞错按 0 处理）。
  落盘顺序（首次中断必须可安全重试）：**先**原子写 `choice-epoch.json`（临时文件写满 + fsync + rename，失败清理临时文件）
  → **再**原子写 `.initialized`（`0600`，已存在则跳过，同样失败清理临时文件）→ **最后** `fsyncDir(dir)`。
  两类中断都安全：epoch 写失败时标记尚未创建、目录干净，恢复后重试仍是 `epoch = 1`；epoch 成功但标记失败时，
  重启读到 `epoch = 1` 并推进到 `epoch = 2`、同时补写标记。`start()` 只在两步都落盘且 `fsyncDir` 之后才放行出站，
  因此**任何发过短号的账号必有 `.initialized`**；此后 epoch 文件丢失、而目录里还有任何内容，依然严格触发
  `WECOM_EPOCH_MISSING` 拒启。
  目录 fsync（`fsync.js`）的错误容忍与代码逐项一致：**open 阶段**容忍 `EINVAL`/`EBADF`/`EPERM`/`EISDIR`
  （平台不允许按只读打开目录），**fsync 阶段**只容忍 `EINVAL`/`EBADF`（平台/文件系统不支持目录 fsync）；
  `EIO`/`ENOSPC`/`EACCES` 等真实持久化错误一律向上抛（带 `code`/`cause`）。短号里的 `epoch` 由该文件持久单调 +1 保证；
  因此**重启后才首次送达**的旧回复（不进收件箱、`bootId` 拦不住）也一定对不上——旧 epoch 的短号在新进程里
  永不会被分配。收件箱恢复的旧回复由 `bootId` 拦截，两条路径都覆盖。
- 生命周期（P2）：待办条目带 `revision`（初始 1），`edit()` 刷新选项时 +1。消费短号时先记下
  `matchedRevision`，`host.ingest()` 成功后只有在"条目还在 && revision 未变"时才删除；回调期间被 `edit()`
  刷新过（多选还在进行）就保留，用户可以继续用同一短号选择/提交。
- 待办只在内存：重启后旧短号失效——core 侧的审批/提问本来也会超时失效，语义一致。

## 19. 存活自证：单主服务 + 进程内 Worker 看门狗（0.2.3-alpha.4）

### 19.1 为什么不是 systemd health timer

旧的 `dsh-assistant-health.timer` 每 5 分钟跑一次 `health.sh`，读 `heartbeat.json` 过期就 `systemctl restart`。
它也能发现主线程被同步阻塞（工具调用/流解析卡死）：进程还活着但不再写心跳，timer 到期照样会重启。
差别在检出速度与维护成本——5 分钟量级的检测间隔比进程内看门狗（约 90–120s）更长，事件循环停摆要等到下一次
timer 才被看见；而且要额外维护一个 timer 单元，以及一套独立的 `DSH_HOME` 渲染与路径回退。
daemon 仍只由 `dsh-assistant.service` 管理。升级恢复 oneshot 只在已有升级事务时处理日志，不是常驻健康监视器。

### 19.2 两层分工

| 层 | 覆盖 | 不覆盖 |
| --- | --- | --- |
| 进程内 Worker 看门狗（`DSH_ASSISTANT_WATCHDOG=1`） | 主线程事件循环停摆（同步阻塞、死循环、卡在某个不可中断调用） | 进程直接消失；"主线程活着但某个异步任务永不返回"；整机卡死 |
| systemd `Restart=on-failure` | 被 SIGKILL / 非 0 退出 / 被信号杀死 | 显式 `systemctl --user stop`（干净退出，本来就不该重启） |

与原生 `WatchdogSec` 的关系：`WatchdogSec` 要求进程周期性 `sd_notify(WATCHDOG=1)`，DSH 没有这条通路，
所以用 Worker 探针自证，再由 `Restart=on-failure` 完成"重拉"。`StartLimitIntervalSec=300` 与
`StartLimitBurst=5` 限制反复崩溃的重启风暴（原来写的是 `StartLimitIntervalSec=0`，等于关掉限流）。

### 19.3 探针协议（`watchdog-probe.js`）

- Worker 是**计时与判定方**：主线程同步阻塞时，主线程上的定时器也不会跑，所以判定必须在 Worker 里。
- 主线程只在内存里回同一个 seq（不碰磁盘、不做异步等待）：`worker.on('message') → postMessage({type:'pong', seq})`。
- 一轮 = 发一个递增 seq 的探针，`timeoutMs`（默认 10s）内等**精确匹配**的回包：
  - 匹配 ⇒ 本轮成功、`strikes = 0`、等 `intervalMs`（默认 30s）再发下一轮；
  - 不匹配（上一轮迟到）⇒ 忽略，不能替当前轮通过，也不清零 `strikes`；
  - 超时 ⇒ `strikes + 1`，达到 `maxStrikes`（默认 3，约 90–120s）触发；
  - 超时回调来得远晚于预期（> `timeoutMs + intervalMs`）⇒ 说明**探针自己**被挂起/失调度，本轮作废并重新采样，
    不补算成连续失败；
  - `startupGraceMs`（默认 20s）内的超时不计 `strikes`（启动阶段本来就会长时间同步加载）。
- 触发动作全部在 Worker 内完成，不依赖主线程，且**强杀不以日志写出去为前提**（`watchdog-trip.js`）：
  - 诊断用**异步** `fs.write(2, buffer, cb)` 直写 fd 2（`console.error` 要等主线程转发，不能用；
    同步 `writeSync` 在 stderr 写不动时会把 **Worker 线程**一起卡住，反而阻止强杀）；
  - 同时挂一个 **500ms 兜底定时器**，写完成、写失败、定时器到点三条路径都汇到幂等的 `killOnce()`：
    即使 stderr 管道写满且无读者（回调永远不来），**最多 500ms 必然 `process.kill(process.pid, 'SIGKILL')`**；
  - **不能**用 Worker 里的 `process.exit()`（那只退线程）；刻意不删 pid 锁，下次启动按既有"接管已死进程遗留锁"
    的规则处理，与崩溃恢复同一条路径。
- Worker 用 `execArgv: []`：不继承宿主的调试/加载旗标（`--inspect` 会争用端口、`--input-type=module -e`
  对文件 Worker 直接报错）。`unref()` **必须在所有 `on('message'/'error'/'exit')` 监听器注册之后**调用——
  注册 `message` 监听器会让消息端口重新 ref，先 unref 再 listen 等于没 unref，空闲 daemon 会因此无法自然退出。
- 启动顺序（P2）：**取 pid 锁 → 注册清理钩子 → 起看门狗 → 才第一次写心跳**。首次心跳是同步原子写，
  慢盘/卡住的文件系统上它自己就可能是卡点，必须落在监控范围内；`--once` / `--doctor` 在 `apply` 开头就 return，
  走不到这段代码，绝不会创建 Worker。
  disposer **第一件事**就是停看门狗（同步、幂等），之后才 `await adapter.stop()` 等异步清理。

### 19.4 心跳

`$DSH_HOME/run/heartbeat.json` 保留，只作为 `--doctor` 与运维观测数据，不再驱动任何定时重启。

## 20. 后台委派（0.2.3-alpha.4）

- `ctx.get('subagents').startActivation(spec)` 的 `spawn` 后端支持预留 `childId`。参数包括 live `parent`、`prompt`、`signal` 和可选的 `cwd`、`agentPreset`、`agentOptions`。未指定 `cwd` 时，宿主解析父会话的实际工作目录。
- `spawn` 的 `cwd` 会更新子代理的活动工作目录，但 `childSessionMeta` 从父会话继承持久化页头的 `cwd`。原生 `workspaceRegistry.attachSession` 校验持久化页头。跨工作区的角色任务使用 `ctx.agents.create` 写入目标 `meta.cwd`、父会话和委派来源，再由 Agent 的 `followup`、`steer`、`whenIdle` 和 handle 的 `dispose` 管理本次运行。同目录继续使用 `spawn`。
- 返回的 `result` 在 activation 结算时给出 `stopReason` 与 `output`。设 `delivery: 'caller'` 时，宿主由调用方接收结果，跳过给父会话发送结算消息。台账与 IM 投递由项目处理。
- `signal` 管理启动阶段；已获 activation 后用 `dispose()` 请求停止。宿主会等本地子代理 idle，保存最终状态并释放 activation。应用等待结算后才释放任务占用的调度名额。
- 补充消息调用 `sendMessage(parent, childId, blocks, { signal })`，第四个参数必填。请求接受前可由信号取消。

来源：`@deepseek-ai/dsh-subagent@0.2.3-alpha.4/lib/index.js` 的 `startActivation`、`startLocalNamed`、`resolveDirectory`、`finishDisposal`、`notifySettlement` 和 `sendMessage`。

## 21. 个人助手 Web 设置（0.2.3-alpha.4）

- `dsh-client-ui-settings-general` 声明 `settings.section`，注册项通过 `id`、`order` 和 `label` 显示在原生设置导航。浏览器入口继续由 `assistant-startup` 的 `dsh.client` 投递。
- Host 用 `webServer.register({ kind: 'exact', path, auth: 'required', handler })` 注册设置路由。处理器还要求 `peer.principal.kind === 'owner'`，写入验证同源请求。
- `ctx.get('profileContext').dir` 是当前 Profile 的目录。角色与任务期限独立落盘，由通道层热更新。直接编辑 `channel-core` 的普通 Loader 配置会触发插件生命周期，因而备用模型继续用 `configEditor.edit`，角色策略变更走通道层的原子状态文件。
- `agentPresets.list()` 提供预设 ID 与显示名。模型目录由 `modelController.catalog()` 提供（见 §23.1），推理强度来自 `groups[].models[].reasoning.efforts`。


## 22. Telegram 接收与分段结算

适配器可提供 `admit(event, entryView)` 和 `command(event)`。核心在 owner 校验后、附件下载前调用准入，平台命令在同一入口的串行队列中处理。Telegram 入站元数据保存原始消息 ID、实体点名、回复对象和有限引用文本，回合通过原生 `agent/inbox/claimed` 的 `rpcId` 关联引用锚点。

Telegram `receiver-<botId>.json` 负责接收游标与尚未提交的更新，core 的 `offset.json` 保留执行游标兼容性。`bot-identity.json` 记录首个迁移 Bot 和当前 Bot，轮换同一 Bot 的 Token 复用原状态，更换 Bot 时使用新的接收文件与请求命名空间。接收和回合请求的幂等键各自持久化。

终稿账本的可选 `segments` 保存文字、文件或相册，以及 `pending/sending/sent/unknown` 状态。每个操作前后各写一次。已确认的消息 ID 可用于安全编辑，原始发送的回执未知时保留待核对。后台恢复和 `/delivery retry` 只处理授权路由中的既有投递。手动续发只检查当前入口所绑定会话的终稿分段，跳过仍在发送的回合，不对正在生成的草稿执行重启封口，也不重跑模型。旧版可继续读取原账本字段。

Telegram 的 `/delivery resolve <核对码> <段号> received|discard` 只处理原路由当前绑定用户、会话和唯一终稿的 `unknown` 段。人工核实收到后记录 `sent` 与 `confirmedByOwner: true`，不会伪造消息 ID；全部送达时同次写入结算，否则等显式 `/delivery retry` 再续发。`discard` 将整份未决终稿结为 `aborted`。当前仅用本地模拟适配器验证，未连接真实 Telegram。

支持文件的非 Telegram 通道可以记录部分交付：正文已由平台确认、附件独立记录送达状态。以企业微信为例，`/delivery status` 在原会话显示正文与每个附件的状态，`/delivery retry` 只补发确认未送达且仍与首次记录内容一致的附件；未知回执不重发，正文不重发，也不重跑模型。企微自建应用和智能机器人可核验原件；外部桥接或未宣告此能力的分离入口只显示部分交付，不执行补发。部分交付不阻止后续会话自动轮换；已换会话时可从原入口接回原会话再查看尚保留的回执。当前用本地模拟平台验证，不代表已完成真实企微验收。

通道可以可选实现 `react(chat, messageId, emoji)`，core 用一次性句柄（`reactions.js`）驱动：入站确定要提交模型时贴一次 👀，随后由终稿、异常结束、排队取消、通道撤销或"根本没提交成功"（建会话失败、角色不可用、空内容、prompt 被拒）任一路径撤掉。

句柄的关键约束：
- 贴与撤挂在**同一条 promise 链**上，因此平台看到的顺序永远是 👀 → null；`clear()` 幂等。
- 真正发请求前再验一次入口授权：撤权后才轮到执行的那条，既不会补贴 👀，也不会多发一个 null（从未添加过就不撤）。
- 打开时就把 chat / messageId 与**发起这枚 👀 的适配器代次**绑定下来，所以路由解绑、owner 撤销之后仍能清理这枚已经发出的表情（只清自己发的那一枚）。
- 独立于 pacer 队列、令牌桶与正文投递；贴失败只按路由记一次 warn，撤失败静默（平台会自己过期）。
- 纯内存实现，不落盘；注册表与 inputAnchors 同样有界。

清理路径必须覆盖"已认领"和"未领取"两种状态：

| 触发 | 已认领（挂在投递上） | 未领取（还在注册表里） |
|---|---|---|
| 回合终稿 / 异常结束 | `delivery.reactions` 逐个 clear | — |
| 排队请求被取消 / 认领时无授权路由 | 认领即 clear | `take` 后 clear |
| 入口 owner 撤销（`revokeUnauthorized`） | 删除投递时 clear；投递仍授权时按句柄的 `authorized()` 逐条清（多 owner 群里 7 建会话、8 被撤权） | `clearUnauthorized(isAuthorized)` |
| 通道注销 / 核心 teardown（`stopChannel`） | `clearChannelReactions(channel)` | `closeChannel(channel)` |

一个回合可能认领多条输入（排队插话），所以投递上是**数组**：覆盖语义会让前面的 👀 永远没人撤。

停服顺序（`index.js` 的 `stopChannel`，显式 `unregister` 与核心 teardown 共用）：

1. `entry.closing = true`（该代次的 `host.ingest` 直接返回 `failed/adapter-closing`）+ 触发 `pauseOnce()`（每个代次只调一次 `adapter.pause`，与 drain 共用同一个 Promise，**不 await**：卡住也由 drain 期限兜底），不再受理新入站；
2. 同步调用 `outbound.clearChannelReactions(channel)`；它自己同步摘走已认领的旧句柄，并在内部同步调用 `reactions.closeChannel(channel)`（先把该通道标记为关闭，新句柄不再创建、尚未发出的 👀 不再发，再清空**活跃句柄集合**——已认领 + 排队 + 尚在入站准备中——与未领取句柄），最后返回一个 `Promise.allSettled` 的聚合 Promise；
3. `stopChannel` 只对这个返回值做 `Promise.race([..., delay(300)])` 等待——正在飞的添加会先落地，再由同一条链补撤 null；
4. 最后才 `lifecycle.stop()` 封口。

同一进程内重新 `registerAdapter` 同名通道（HMR / 重装）时必须调 `reactions.reopenChannel(channel)` 解掉关闭标记，否则新代次永远贴不出 👀。

顺序不能反：draining/stopping 之后该代次的 react 一律被拒，那时候再撤只会被静默吞掉。`sealChannel` 里保留同一次幂等清理兜底。

清理屏障必须**同步建立**：`reactions.closeChannel` / `outbound.clearChannelReactions` 在返回 Promise 之前就把关闭标记加上、把该通道的旧句柄从活跃集合、认领表与投递数组里**摘走**（摘一次就清空）。await 之后绝不能再按通道名扫一遍表——旧代次迟到的清理会碰到刚重注册的同名新代次，把新消息的 👀 撤掉。

Telegram 用 `setMessageReaction`，企业微信暂无等价接口。

发送失败时通道用 `error.published` 声明平台的投递判定：`'no'` 表示平台明确没收到（带合法 JSON 的 4xx 回执、本地前置校验、限流），账本记为 `pending` 允许安全重发；`'unknown'` 表示可能已经落库，账本记为 `unknown` 交人工核对。有效判定只算一次：显式 `published` 最高优先，缺字段时按旧字段推断——`retryAfterMs` 与幂等编辑（`part.editId`）视为 `'no'`，遗留 `telegramCode` 只有 `400 <= code < 500` 视为 `'no'`，`0`/5xx/非数值以及网络超时一律 `'unknown'`。

`'unknown'` 会阻止一切"重发式"兜底：限速器不再按 `retryAfterMs` 重试，相册不拆成单条，实体/富文本不降级成纯文本，媒体不发成文件。这些降级只在平台明确没收到时才有意义。

成功回执必须同时满足 HTTP 响应 ok 与 `payload.ok === true`（HTTP 5xx 里的 `ok: true` 不可信）；`message is not modified` 只在 `'no'` 判定成立时算 `unchanged`，网关错误页里出现同一句话仍按 `'unknown'` 处理。企业微信回执的 `errcode` 必须是有限数值型（`null`/`false`/`'0'` 都不算 0），否则按未确认处理。

入站重复投递按平台事件 id 判重并正常 ACK。账本/收件箱另存首次落盘的内容摘要（正文、引用、转发来源、附件标识），该摘要必须在 `/queue`、`/steer` 去前缀与入站转换之前固定；同一 id 再次到达而摘要不同时记一条 warn 并保留首次记录，旧文件没有摘要时跳过比对。

`ChannelHost.saveAttachment` 接受 `bytes` 或可信适配器的 `sourcePath`，源文件通过独占复制保存到收件箱并设为 0600。Telegram 下载在应用上限内流式写入临时文件，完成复制后清理。

## 23. 0.2.3-alpha.4 兼容要点（本项目实际依赖的部分）

### 23.1 模型目录改由 `modelController.catalog()` 提供

`sessionController.modelCatalog()` 在 0.2.3-alpha.4 移除。目录改由独立服务 `modelController`（命名空间 `models`，`Remote catalog()`）提供，返回同一形状：

| 字段 | 含义 |
|---|---|
| `default` | 部署默认路由 `{ provider, model, reasoningEffort? }` |
| `routableProviders` | 当前可路由的 provider ID 列表 |
| `groups` | `[{ id, name, models: [{ id, name, reasoning?, badge? }] }]`，只保留 `models` 非空的 provider |
| `failures` | 单个 provider 失败原因，按 provider 隔离 |

适配要点：`modelController` 与 `sessionController` 的注入顺序不保证，读取必须惰性（`ctx.get('modelController')` 包成 getter，或用 `ctx.inject?.(['webServer','configEditor','modelController'], ...)`）。服务缺位时通道层 `/model` 回复“当前组合不支持模型目录。”，Web 设置侧 GET 返回 `groups: null`、PUT 返回 503，不抛到请求线程之外。

### 23.2 `dsh-session-store` 与 `session-data-persisted`

基线中会话行的包名从 `@deepseek-ai/dsh-session` 改为 `@deepseek-ai/dsh-session-store`，并新增 `@deepseek-ai/dsh-session-data-persisted` 行。Cordis 的行覆盖在 `name` 与目标 entry 不一致时会**告警并整行跳过**，因此实例补丁里仍写旧包名的 `id: session` 不会报错，只会让该行的自定义项静默丢失；照抄旧模板禁用 `session-data-persisted` 则会让会话不再落盘。升级实例时应删掉旧的 `name`（改由宿主解析）并保留 `session-data-persisted` 启用。

### 23.3 `session-controller` 的 `config.nativeOpen` 已移除

原生工作区打开迁到 `workspace-files`。实例补丁里残留 `nativeOpen` 不生效，需按新行改写。

### 23.4 pi-ai 错误分类：溢出与请求体过大是两件事

`CONTEXT_WINDOW_EXCEEDED` 只由用量比较（`isContextOverflow`）或错误文本（`isContextWindowExceededError`）产生，并且该判定先于状态码分类生效；纯 HTTP 413（请求体过大）落 `INVALID_REQUEST`。因此备用模型回退只把 `CONTEXT_WINDOW_EXCEEDED` 当作可重试，纯 413 原样返回失败。

### 23.5 Cordis 监听器异常与行卸载语义

同步监听器抛错时 Cordis 收集后抛一个 `AggregateError`，其余监听器照常执行；卸载中的行不再接收已开始 dispatch 的事件。通道 seal 阶段按通道撤销回调票据、提问与审批（未结算提问按 `ASK_ABORTED` 结算），未绑定本通道的会话事件必须经 `next()` 交还宿主。

## 24. 0.3.0-rc.1 迁移核对

上游 [`dsh-v0.3.0-rc.1`](https://github.com/deepseek-ai/deepseek-harness/tree/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87)（`bb6cdc3`）与 [`dsh-v0.2.3-alpha.4` 的差异](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.2.3-alpha.4...dsh-v0.3.0-rc.1)：

- **Profile**：上游 `presets/standard.patch.yml` 内容不变，仍由生成器写入两个同源快照。[工作目录上下文](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/upgrade-guide/v0.2.3-alpha.4/working-directory-context-plugin/guide.zh.md)已由 `dsh-base` 加载；[会话导入](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/upgrade-guide/v0.2.3-alpha.4/deepseek-chat-import-bundle-retired/guide.zh.md)改由 `dsh-web-app` 挂载，勿再手工追加旧 bundle。原来未启用导入、需要保持关闭的实例可在补丁里覆盖 `- {id: deepseek-chat-import, disabled: true}`。
- **通道**：审批选择见 §6，与 §14 的一次性工具审批分开。[投影发布](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/upgrade-guide/v0.2.3-alpha.4/session-projection-publication/guide.zh.md)可合并一批事件的视图通知；终稿仍从 `session/event` 和 `agent/assistant-stream` 获取，不靠投影帧数结算。
- **角色和委派**：[助手委派](../../packages/assistant-tasks/src/tasks.js)继续调用 `subagents.startActivation`，内置 [`spawn`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/subagent/subagent-spawn-in-process/src/index.ts) 已声明 `continuable = true`；独立工作区使用 `ctx.agents.create`。自定义本地子代理提供方用 `continuable: true` 取代 `prepareContinuable()`，一次性提供方仍实现 `start`；原先声明式创建 Agent 的插件改用 `ctx.agents.create` 和 `ctx.agents.resume`。
- **可选执行主机**：工具改用 `host`、`exec.host` 和 `ctx.tools.setHosts`；[工作目录投影](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/session/working-directory/src/index.ts#L126-L151)保留本地 `cwd`，仅从 `workspace-root/change.data.host` 恢复远端选择。旧配置与会话处理见跨基座迁移。

## 25. 0.3.0-rc.2 再适配

以 [官方预发行版](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.2) 的 Git 提交 `3c8592f5417a5cb74e52832ac656260f3a3b58ee` 核对源码；运行版与 Web preset 使用 npm 的精确版本，不追随 dist-tag，也不把 npm 版本号当作源码构建证明。

- [AgentLoop](https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/core/agent-loop/src/index.ts#L168-L207) 忽略旧的声明式 `agents`，不会据其创建 Agent。Assistant 安装预检仍明确提示迁移废弃配置，避免启动成功却未恢复原工作流。创建及恢复仍走宿主 `ctx.agents`。
- rc.2 的官方 Web Bundle 新增 `cua.patch.yml`，这不是助手增加工具。曾选用独立 `dsh-cua-bundle` 的 Profile，连配置转储时也会触发[上游迁移](https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/boot/app-boot/src/migrate-cua.ts#L37-L82)，写回 Profile 配置并保留显式开关；生产 Profile 迁移应在备份后维护，核验请用新临时目录。
- 飞书/Lark 的 rc.2 Git 源码调整了 Markdown 出站渲染，npm 安装仍按官方 IM Bundle 的 `~4.0.1` 解析适配器；实核的 `4.0.1` 未包含这组源码改动。源码与安装版的验收分别记录，不据此改变助手的入站内容、来源或启用门槛。
- 当前不启用原生 IM 跨进程交接；跨宿主版本不作为同基座切代，`--channel-online` 保持关闭。

本轮组件证据：

- 发布版 Base 的 1 层与 Web 的 7 层，和固定 Git 源码声明顺序及文件内容一致。生成器按声明读全层，缺层或 Web/Base 版本不匹配时拒绝，即使手工传路径；标准 preset 正文与 rc.1 一致。
- 官方 rc.2 的 Telegram、企微与 Discord 在 DSH 原生 IM、Connector、会话与权限生命周期中，用正常请求替身验证原话题及原聊天回传、语音与审批/提问；未确认的发送不补发。飞书/Lark 文本与单图、QQ 被动文本分别在固定 Git SDK 与 npm 4.0.1 SDK 中复验，仍有未覆盖的媒体、交互和持续连接。
- 用固定 rc.2 源码逐个应用 10 份候选补丁，组合树是 `76d51282c39a49e450bcf3a26eca241616003b86`。27 项宿主组件回归和 2 项跨进程存储回读通过；源码树与真实部署不是同一项验证。
- 官方未加补丁的 CLI 在新 Profile 转储中只注册一套 IM/Connector 和五类适配器；转储不代表启动。安装版 CLI 加候选补丁的 Linux Profile 实际启动，并核对 Web、调度、设置与凭据准入，以及默认未启用 CUA。QQ 双 Loader 与真实 Rust 检查点的正常切代、放行前回退均在离线夹具通过；候选进程用相同宿主源码及合成账号，不等同于生产在线升级。

## 26. 0.3.0-rc.4 依赖更新

历史版本曾锁定 [DSH RC4](https://github.com/deepseek-ai/deepseek-harness/tree/22a53e17f6b4c38096bfa655da76c46f2f9887b3)。CLI、Web、Base 和 Profile 的 IM Bundle 使用同一版本。按该标签重新生成两个标准预设后，仅来源版本注释变化。

第 25 节的集成验证和上游候选补丁仍对应 RC2，不能据此认定 RC4 已通过候选补丁或真实平台验收。

## 27. 0.4.0-alpha.1 适配

当前版本以 [DSH 0.4.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-alpha.1) 为准。CLI、Base、Web、IM Bundle 和标题模型库使用同一基线。旧章节记录历史版本。当前加载顺序与预设覆盖见[架构说明](../design/native-im-architecture.md)，数据兼容和恢复步骤见[跨基座迁移](../install.md#跨基座迁移)。

托管会话使用可选的 `record.chat`，话题有自己的聊天键。入口准入在 `im/resolve-chat` 核对，状态与帮助在 `im/publish` 中处理元素树。IM 自动标题通过 `bindSessionTitleModel` 读取辅助槽，每次请求重新解析选项，失败保留本地标题。离线验证使用[真实加载器及存储后端](../../deploy/test/dsh-source.test.js)。

本版本同步移除未合入上游的常驻无损交接实验（`resident-*`、`native-handover`、`externalTransport`）、Web 根会话接管（`adopt-root`）及上游候选补丁；本机维护统一沿用停服升级事务与私有运行时管理。
