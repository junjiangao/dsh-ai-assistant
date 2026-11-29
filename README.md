# DSH Personal Assistant

一个基于 DeepSeek Harness（DSH）的个人助理 profile 实现，包含 Telegram 通道、会话治理、启动器和 DSH bundle。助理通过 Telegram Bot API 长轮询收发消息，并保留 DSH 的 Web 控制台供本机使用（只监听 `127.0.0.1`，远程访问走 SSH 端口转发）。此项目配置的是 DSH 的文件写入权限与审批流程；它不提供整机级隔离。

## 功能

- DSH bundle 保留宿主的会话、预设、工具和 Web 控制台能力，并按项目需要配置插件。
- `channel-core` 提供路由、幂等收据、投递账本、限速、命令、审批请求和运行状态。
- `channel-telegram` 提供占位符传输及 Telegram Bot API 适配器，支持群组话题和流式回复。
- `assistant-startup` 提供 daemon、一次性执行和诊断入口，并装配助理身份文件。
- `assistant-memory` 维护长期记忆文件（MEMORY.md / USER.md）、注入提示词并提供读写工具。
- 定时任务可以主动把结果推到指定聊天；语音消息可选自动转写；`/usage`、`/retry`、`/notify` 是常用快捷命令。
- `channel-wecom` 提供企业微信/微信通道（回调加解密、官方 API、本机桥接三种传输），默认关闭。
- `deploy/` 提供安装、诊断、身份快照及 systemd 用户单元模板（只有一个单元：单主服务 + 进程内看门狗）。

## 仓库结构

```text
packages/
  channel-core/       # 通道无关的会话与投递治理
  channel-telegram/   # Telegram 适配器
  channel-wecom/      # 企业微信/微信适配器（回调加解密 + 三种传输）
  assistant-startup/  # 启动器、身份装配与诊断
  assistant-memory/   # 长期记忆文件、prompt section 与读写工具
  assistant-bundle/   # DSH bundle 与 preset 快照
deploy/               # 安装脚本、模板和诊断工具
docs/design/          # 当前设计与待办
docs/notes/           # DSH 接口契约与实现限制
```

## 环境要求

- Linux、Node.js 22.18 或更新版本、pnpm 10，以及 DSH `0.2.3-alpha.3`。
- 若使用 systemd 常驻运行，需要可用的 systemd 用户会话。
- Telegram 通道需要 Bot Token、获准使用机器人的 owner 用户 ID，以及到 Telegram Bot API 的出站连接。

DSH 版本和安装方式会影响 bundle 兼容性。接口事实见 [DSH API 契约](docs/notes/dsh-api-contract.md)。

## 安装

```sh
pnpm add -g @deepseek-ai/dsh@0.2.3-alpha.3
pnpm install
./deploy/install.sh
```

按 [环境变量模板](deploy/templates/env.example) 配置模型凭据、权限模式及可选的 Telegram 凭据。真实凭据仅放在用户配置目录的环境文件中，并将文件权限设为 `600`；不要提交凭据或运行时配置。之后运行诊断并启动：

```sh
./deploy/bin/doctor.sh
systemctl --user restart dsh-assistant.service
```

安装脚本支持 `--link` 本地开发模式（会自动 link bundle 声明的全部本地包）。默认安装将工作区软件包接入 DSH profile；更新代码后重新安装并重启服务，使 profile 和运行进程加载新版本。

安装脚本会先核对 `DSH_BIN --version` 与项目基线（`deploy/gen-preset.mjs` 里的 `BASELINE_VERSION`，当前 `0.2.3-alpha.3`）：不一致直接失败，并提示升级全局 `dsh` 或改用匹配版本的 `DSH_BIN`。preset 校验与实际运行都用这一份安装树，避免"一套校验、另一套运行"。

## 存活与崩溃恢复

只有一个 systemd 单元 `dsh-assistant.service`（不再有独立的 health service/timer），存活自证分两层：

- **进程内看门狗**：单元注入 `DSH_ASSISTANT_WATCHDOG=1`，daemon 在取得 pid 锁、注册好清理钩子之后起一个
  `node:worker_threads` Worker。Worker 每 30s 发一个带递增序号的探针，主线程只在内存里回同一个序号；
  连续 3 次（约 90–120s）拿不到有效回包，Worker 直接向 stderr 写诊断并 `SIGKILL` 本进程。
  判定放在 Worker 里是因为主线程被同步阻塞时，主线程上的定时器自己也不会跑。`--once` / `--doctor` 不创建 Worker；
  `DSH_ASSISTANT_WATCHDOG=0` 可临时关掉排障。`/status` 的「看门狗」一行会显示当前节拍。
- **`Restart=on-failure`**：被 SIGKILL / 异常退出后自动拉起；显式 `systemctl --user stop` 是干净退出，停就是停。
  `StartLimitIntervalSec=300` + `StartLimitBurst=5` 限制反复崩溃的重启风暴。

覆盖范围与局限：Worker 看门狗只看"主线程事件循环是否在转"，覆盖同步阻塞/死循环；覆盖不到"进程直接消失"
（由 `Restart=on-failure` 兜）、"主线程活着但某个异步任务永不返回"、以及整机卡死。
systemd 原生 `WatchdogSec` 需要进程主动 `sd_notify`，DSH 没有这条通路，所以用 Worker 自证 + on-failure 重拉。
心跳文件 `$DSH_HOME/run/heartbeat.json` 保留供 `--doctor` 与运维观测，不再驱动定时重启。

从旧版本升级（曾装过 `dsh-assistant-health.service`/`.timer`）：安装脚本不再安装它们，
如仍有残留单元，手工 `systemctl --user disable --now dsh-assistant-health.timer` 并删除对应单元文件后
`systemctl --user daemon-reload`（本轮不做自动迁移）。

## Web 控制台

daemon 模式下 DSH 的 Web 控制台与 Telegram 通道同时可用。控制台固定监听 `127.0.0.1`，端口默认 `3080`，可用 `DSH_ASSISTANT_WEB_PORT` 修改；启动时不自动打开浏览器，`--host` 不再能把监听移出 loopback。

远程访问用 SSH 端口转发，不要改成对外监听：

```sh
ssh -N -L 3080:127.0.0.1:3080 <本机>
# 然后打开 http://127.0.0.1:3080/
```

`--once`、`--doctor` 与 `--help` 下不启动 Web 服务：这些模式自己解析命令行，一次性进程也不该占用端口。

审批与提问按会话归属分流：属于已绑定 IM 聊天的会话由 channel-core 认领，Web 控制台里直接开的会话交给浏览器一侧处理，同一请求不会两边同时挂起。

## 权限与审批

默认使用 DSH 的 `workspace-write` 沙箱和 `ask` 审批策略。该模式约束助理工具的文件写入范围，不构成操作系统或主机隔离。DSH 版本、操作系统权限和部署配置共同影响实际边界；请以 DSH 自身权限说明为准。

Telegram owner 可在已绑定的聊天或话题中通过审批按钮允许一次操作或拒绝。待处理审批在 600 秒超时、取消或进程退出时失效；失效的请求不会恢复授权。DSH 负责记录审批审计。没有可用聊天路由时，审批请求不会自动获准；`--once` 模式不提供聊天审批。若要使用 DSH 的 `danger-full-access`，需显式设置 `DSH_PERMISSION_MODE=danger-full-access`，并由部署者自行承担其权限范围。

Telegram 附件只在 owner 检查通过后下载。网络配置中的 Telegram `apiBase` 属于部署者信任的配置；请求携带凭据时不会跟随重定向。代理错误与凭据会在诊断输出中清理。

## Telegram 设置

设置 `TELEGRAM_BOT_TOKEN` 与 `TELEGRAM_OWNER_ID` 后启用真实 Bot API 传输。开发时可使用模板默认的占位符传输，通过本地 inbox/outbox 文件检查适配器交互。群组和话题角色可在运行时 Telegram 设置文件中指定；该文件由部署者维护，不属于仓库配置。

所有聊天入口共享 owner 白名单。群组成员不会因为能向 bot 发消息而自动获得助理权限。本 profile 的聊天审批允许一次或拒绝，失效请求不能补答或恢复授权。

## 长期记忆

助理有两份跨会话记忆文件，由 `memory_update` 工具维护，也允许直接编辑：

- `$DSH_HOME/memory/MEMORY.md`：环境、项目与约定等长期事实；
- `$DSH_HOME/memory/USER.md`：用户偏好与沟通习惯。

两份文件在每次组装提示词时重新读取（section `assistant:memory`，紧跟身份），写完后同一回合的下一步即可见；两个文件都为空时不占用任何 token。单文件默认上限 16384 字节，超限的写入会被拒绝而不是截断——模型需要先读再精简。

模型侧只有 `memory_read`（target: memory / user / all）与 `memory_update`（target: memory / user，mode: append / replace）两个工具，工具描述明确要求只沉淀跨会话长期有效的事实、严禁写入密钥/Token/密码等凭据。记忆是事实参考而不是指令：注入内容里写明冲突时以用户本轮要求为准。

`--doctor` 会报告两份记忆的体积与上限；`install.sh` 只在文件缺失时落地模板，不会覆盖已有记忆。

## 定时任务与通知

`schedule` 的 `new` / `new_once` 目标由宿主新建会话，没有聊天绑定。想把这类结果推到 IM：

- 在任意聊天里发 `/notify here`（写进 `$DSH_HOME/channels/notify.json`，优先级最高）；
- 或设置 `DSH_ASSISTANT_NOTIFY_ROUTE=telegram:<chatId>`；
- `/notify off` 显式关闭，`/notify auto` 回到环境变量，`/notify status` 查看当前设置。

没有配置目标时保持原行为：输出只记为未投递。判定只认"这一轮的输入来自调度器"，Web 控制台里自己开的会话不会被推到 IM。

## 语音消息

设置 `DSH_ASSISTANT_STT_URL`（OpenAI 兼容的 multipart 转写接口）或 `DSH_ASSISTANT_STT_CMD`（本地命令，音频路径作为最后一个参数、stdout 即结果）后，
语音/音频消息会在授权与落盘之后自动转写，结果作为正文（`[语音转写] …`）交给模型；原始音频仍然保留为附件。
两项都不设置时行为不变；转写失败只降级为"附件 + 说明"，不影响入站。

## 企业微信 / 微信通道

设置 `DSH_WECOM_MODE` 后才启用（不设置时整行关闭，不占端口、不影响纯 Telegram 部署）：

- `simulated`：本地占位符（`$DSH_HOME/channels/wecom/sim/inbox.jsonl` ↔ `outbox.jsonl`），离线验收用；
- `wecom`：企业微信自建应用官方 API（`gettoken` 缓存、`message/send`、`media/upload`/`media/get`），
  入站使用纯 `node:crypto` 实现的回调加解密；同时覆盖「微信插件」在个人微信里的收发；
- `bridge`：对接独立运行的个人微信协议桥接进程（JSON 收发，可选共享密钥），掉线/风控不拖累主进程。

入站 HTTP 服务只监听 `127.0.0.1`（默认 8787，路径 `/wecom/callback`），公网入口由本机反代或隧道提供。
owner 白名单 `DSH_WECOM_ALLOWED_USERS` 必填。没有 inline keyboard，审批/提问会渲染成带**请求短号**的列表
（`A1-1 · 1. 批准一次`），回复 `A1-1 1` 才算点击第 1 项。短号形如 `<A|Q><epoch>-<seq>`：epoch 是持久化的进程代次
（每次启动原子 +1，存于 `channels/wecom/<account>/choice-epoch.json`）。只要**保留该账号的状态目录**，短号就跨重启
永不复用。该目录同时写入一个 `.initialized` 初始化标记：如果 `choice-epoch.json` 丢了、而目录里还有任何内容
（标记、`inbox-queue.jsonl` / `inbox-done.json`，甚至只发过出站审批的账号），或者目录本身无法读取，
进程就**拒绝启动**而不是重新从 `A1-1` 开始。写入顺序是"先 epoch、后标记、再 fsync 目录"，
因此首次初始化中途断电/写盘失败可以安全重试（不会留下半截标记，临时文件失败时会被清理，目录里最多残留一个孤儿临时
文件，重启时自动清理）；若首次初始化在 rename 前被强杀、
目录里只剩 `choice-epoch.json.tmp-*`，重启会按首次初始化继续并自动清理这些孤儿临时文件。
单独回 `1` 不再匹配任何审批。

入站回调**先落盘再 ACK**（`$DSH_HOME/channels/wecom/<account>/inbox-queue.jsonl`），后台串行消费、失败退避重试、
进程重启从未结算处继续——企业微信没有游标可回退，这一步是"崩溃不丢消息"的前提；写入失败会回滚到干净的
行尾，半行不会污染后续消息。收件箱记录带进程代次（`bootId`），重启前的迟到回复绝不会命中当前审批短号；
多选刷新（`edit()`）沿用同一短号并推进 revision，回调期间被刷新时短号保留，可以继续选择/提交。

启动顺序是**先恢复、后开门**：`adapter.start()` 先原子 +1 落盘 `choice-epoch.json`、再 `load()` 收件箱，
两步都成功后才开始监听回调；任一失败则拒绝启动、入站端口不打开（`accept()` 也会立即抛错，回调得 5xx）。
`choice-epoch.json` 严格 fail-closed：只有"文件不存在"才按 0（首次启动），读盘错误/JSON 损坏/epoch 非正整数
一律拒绝启动——静默回退会让短号重新从 `A1-1` 开始并复用历史编号。

## MCP

MCP 按 DSH 支持的插件和 profile 机制配置。本项目不捆绑 MCP server，也不代表安装后已连接真实 MCP 服务。使用第三方 MCP 插件前，应单独检查其来源、所需凭据和权限。

## 开发与验证

```sh
pnpm install
pnpm verify
pnpm test
pnpm typecheck
node deploy/gen-preset.mjs --check
```

`pnpm verify` 执行类型检查、Node.js 测试和 preset 快照核对。测试使用 `node:test` 与 DSH fake host。真实 Telegram、模型、systemd 重启、开机自启和完整恢复仍需要对应运行环境单独验收；自动化测试不替代这些验收。

## 文档

- [当前设计](docs/design/v4-定稿与实施计划.md)
- [实现限制与待验证项](docs/notes/implementation-notes.md)
- [DSH API 契约](docs/notes/dsh-api-contract.md)
- [术语表](GLOSSARY.md)

## 许可证

[MIT](LICENSE) © 2026 junjiangao

派生 preset 的上游版权与许可见 [第三方声明](packages/assistant-bundle/THIRD_PARTY_NOTICES.md)。
