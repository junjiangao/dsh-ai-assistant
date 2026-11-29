# DSH 接口契约（本项目实际依赖的部分，基线 0.2.3-alpha.3）

> 本文只记录**本项目代码实际调用**的接口，以及从随包源码核对到的事实。关键条给出源码位置；升级 DSH 后按当前设计 §9.7 重新核对。
> 正文源码行号采集自 `0.2.2-rc.1`；升到 `0.2.3-alpha.2` 时复核了 preset 新增行的插件包是否存在、两处构建的行清单是否一致（§11.1）；
> 升到 `0.2.3-alpha.3` 时新增 §15（Web 表现层与启动审计），行号取自桌面随包构建（`app.asar.unpacked/dsh`），定位以符号名为准。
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
- `ctx.effect(fn, label)`：`fn` 返回 disposer（或 generator），卸载时逆序释放。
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
- 工具状态行选**持久事件**而不是流帧：`assistant/message` 的 tool-call 块带确定的名字与 callId，`tool/result` 带 callId；流帧里可能有 `tool-call-delta`，但字段形状与是否带 name 未核对，不作为数据源。

## 6. 提问（`ctx.userQuestions`）

- 应答方注册：`ctx.on('user-questions/request', async (request, next) => …)`，**必须 `{global:true}`**；不认领就 `return next()`（`cordis/lib/index.js:903-918`）。
  `request = { questions, agent?, signal?, wait?: { callId, timed } }`；`questions[i] = { id, question, detail?, header?, options?: [{label, description?}], multiSelect?, intent? }`
  （`dsh-user-questions/lib/index.js:680-711`）。
- 迟到补答：`ctx.userQuestions.answer(agent, callId, { answers: [{id, selected: string[], custom?}] })` → `true` 表示仍是 continued 并可补入；`false` 表示问题已不再等待（`:560-596`）。
  约束：`answers` 必须**逐题各一条**（`:568`）；已有排队应答时抛 `REPLY_QUEUED`（`:566`）。
- 超时：`tool-ask-user` 用 `{mode:'timed',timeout:600}` 时，到时返回 `{pending:true, callId}`，**不是错误**（`:648-651`）。
- 状态投影：`userQuestions.attachWait` 是 Remote 流，**host 侧不使用**；本项目以自身账本 + `answer()` 的返回值判定。

## 7. 调度（`ctx.schedule`）

- 任务 target：`session` / `new_once` / `new`，`create: {cwd?, agentPreset?}`。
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
8. **pnpm 的 `file:` 与 `link:`**：`file:` 会复制包及其依赖，`link:` 只链接包本身、不展开依赖。
   本地开发用 `install.sh --link`（会把三个同级包显式 link 进 profile），生产用 `file:`。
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
| `modelCatalog()` | `{ default, routableProviders, groups, failures }`；group = `{ id, name, models: [{ id, name, reasoning?, badge? }] }` | 不需要会话，按 provider 隔离失败（`:455-520`，服务方法 `:3942-3950`） |
| `resolveAgent(sessionId)` | `{ agent } \| { error }` | 冷会话会被 resume（`:3882-3884`） |
| `agent.model.current()` | `{ provider, model, reasoningEffort? }` 或 `undefined` | 未选择时回落到会话头的路由（`dsh-agent/lib/index.js:191-200`） |

来源文件：`dsh-api-session-controller/lib/index.js`（`$DSH_NM` 下的 npm 全局安装）。

### 12.3 Telegram 侧事实

- Bot API `getMe` 返回 `can_join_groups`、`can_read_all_group_messages`：后者为 `true` 表示群隐私模式关闭（bot 能读到群里所有消息），`/status` 与 doctor 用它诊断。
- `setMyCommands` 的 `scope` 是对象（`{ type: 'default' }`、`{ type: 'all_group_chats' }`、`{ type: 'chat', chat_id }`）；命令名 `[a-z0-9_]{1,32}`，描述 3–256 字符。
- `sendMessage` 拒绝 `message_thread_id = 1`（General），而 `sendChatAction` **需要** 1 才能显示在 General：两条路径故意不对称。
- 群里的命令形如 `/new@BotName`，命令名后带 `@` 与 bot 用户名；解析时必须兼容。

## 13. 调度投递与会话目标

- 到点后 `schedule` 把指令作为 **user 角色消息**追加进目标会话：`session/event` 的 `type` 是 `user/message`，
  `data.source.kind === "schedule"`。单次投递正文以 `[SCHEDULE REMINDER]` 开头并带 `schedule_id_json` /
  `occurrence_at` / `reminder_prompt_json`；批次投递带 `reminders_json`。源码：
  `dsh-schedule/lib/index.js:885`、`…:1387`、`…:2561`。
- 三种目标：`session` 复用已有会话（天然带着既有聊天绑定）；`new_once` 预留一个会话 id、首次投递创建后复用；
  `new` 每次投递新建。后两种由宿主创建会话，**不携带任何 channel/chat 信息**——`schedule` 只认识会话，不认识聊天。
- 推论：把定时产出送到某个聊天，必须由 channel 层自己建立「会话 → 聊天」的映射；`channel-core` 目前不做这件事，
  所以只有 `session` 目标能把输出送进聊天（实现限制见 `implementation-notes.md` §4）。

## 14. 权限审批

- `approval/request` 是独立 waterfall，监听需 `{ global: true }`。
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

## 15. Web 表现层与启动审计（按 0.2.3-alpha.3 核对）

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
- 它的 waterfall 处理器先看 `carrierKeyOf(this)`：**没有 carrier（IM 会话发起的请求）就 `next()`**（`:178-184`）。
  ⇒ IM 会话的提问/审批由本项目的 `{global:true}` 监听认领，浏览器会话的请求由 api-remotes 认领；
  本项目另外只用"该会话是否在本通道路由表里"来判定认领范围，两侧都不会重复挂起同一请求。

## 16. 工具与提示词注册契约（0.2.3-alpha.3 核对，assistant-memory 的实现依据）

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

实测（本机 0.2.3-alpha.3，假 provider 抓包）：模型在一步里调用 `memory_update` 后，**同一回合的下一步**请求里就出现了这条替换消息，内容包含刚写入的事实。

⇒ 记忆 section 用函数式 `text` 是正确做法；若在 `apply` 时读一次文件注册静态文本，则只有重启后才会更新。

## 17. 定时推送、用量与语音（0.2.3-alpha.3 核对）

### 17.1 调度投递的标识特征

- `schedule` 到点后把指令**注入**为普通用户消息：`createUserMessage({ content, source: { kind: 'schedule' } })`，然后 `agent.inject(...)`（`dsh-schedule/src/runtime.ts:386`、`src/index.ts:766`）。落到会话里就是 `user/message` 事件，`data = UserMessage`（`role`/`content`/`source`），**没有** `turn` 字段。
- `session.header.origin` 只有 `'subagent' | 'side'`（`dsh-session/src/types.ts:144`）；`new` / `new_once` 目标用 `controller.create(...)` 建会话时不写 origin（`dsh-schedule/src/runtime.ts:506-512`）。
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

## 18. 企业微信回调与通道能力声明（0.2.3-alpha.3 实测）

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
- 企业微信只等 **5 秒**：本项目先回 `success`，再异步处理；不使用被动回复（模型回合远不止 5 秒）。
- 消息类型：`text` / `image` / `voice` / `video` / `file`；`event`、位置、链接等一律判为 unsupported 只记日志。
- 媒体只给 `MediaId`：`cgi-bin/media/get` 取字节（错误时返回 JSON，需要按 errcode 判失败）。
- 文本上限 **2048 字节**；`message/send` 用 `touser`（成员 UserID），自建应用是"应用 ↔ 成员"一对一。
- 频控错误码 45009 / 45033 等视为可重试：异常上带 `retryAfterMs`，由 core 的限速器重排队。
- **没有消息编辑 API**，也没有 inline keyboard —— 这两点直接决定了 §18.1 与编号化按钮的实现。

### 18.4 桥接协议（`bridge` 模式）

- 入站：`POST <path>`（默认 `/bridge/inbound`），JSON 形状
  `{ id, userId, chatId?, text, attachments?: [{ kind, url, name?, transcript? }], ts? }`；
  配了 `DSH_WECOM_BRIDGE_KEY` 就校验 `x-bridge-key` 或 `Authorization: Bearer`，没配则只接受 loopback。
- 出站：`POST <DSH_WECOM_BRIDGE_URL>`，`{ kind: 'text'|'file', chatId, text|path, caption? }`，成功可回 `{ id }`。
- 附件下载直接 GET 附件 URL（仅 http/https）。

### 18.5 与 schedule 推送的关系

企业微信没有"游标"可回退：入站失败时本项目在适配器内**重试 3 次**再放弃并上报错误，
不依赖平台重投（Telegram 才有 offset 回退）。定时任务的主动推送仍走 §7.6 的默认通知路由，
目标可以是 wecom（`/notify here` 写在企业微信聊天里即可）。
