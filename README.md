# dsh-ai-assistant

基于 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 构建的个人 AI 助理部署方案。

在完整保留 DSH 会话、工具、预设与本机 Web 控制台的基础上，提供多 IM 通道接入、跨会话长期记忆、定时任务主动推送、语音转写以及单服务常驻运行能力。

**先选择入口**：[常规安装](docs/install.md)使用 `assistant`，新实例的消息通道默认只接收[已配对设备](docs/notes/device-companion.md)的业务请求，未配对时可用 Web。旧实例保留已有准入策略。飞书、Lark 或 QQ 可另选[独立原生 IM 入口](docs/notes/native-im.md)，不会接管已有机器人。

两条入口的功能范围、状态归属与切换方式见[架构与迁移说明](docs/design/upstream-alignment.md)。以下命令和配置面向常规 `assistant` 实例。

## 核心能力

| 能力 | 说明 |
|---|---|
| **多通道接入** | 按配置启用 **Telegram**（Bot API 长轮询、群话题与流式回复）、**企业微信 / 微信**（支持多实例）及 [Discord](docs/notes/discord-channel.md)（可选，当前仅文本）。账号白名单不能代替严格模式下的设备配对。 |
| **本机 Web 控制台** | daemon 模式下同步提供 DSH Web UI，仅绑定回环地址，远程维护通过 SSH 端口转发访问；IM 与 Web 会话审批自动隔离分流。 |
| **跨会话长期记忆** | 默认在本地 Markdown 保存事实与偏好；可选[接入 Hindsight](docs/notes/hindsight-memory.md)，按工作区、IM 聊天和角色跨会话记住或查找项目决定。 |
| **会话全文检索** | 默认启用 sqlite 会话索引（`openAt: first-search`，首次搜索才打开），跨重启可检索历史会话内容。 |
| **会话日志不上传** | 默认关闭官方 API 的额外 Session Log 上传（`session-log-deepseek`）。模型请求仍按 DSH 规则发送当前上下文。 |
| **定时推送与指令** | 支持将独立定时任务的产出推送至指定聊天，提供 `/status`、`/usage`、`/retry`、`/notify` 等快捷命令。 |
| **语音消息转写** | 可选用 DSH 原生转写服务、兼容的外部接口或本地命令，保留原始附件。 |
| **常驻与自愈** | 默认由一个 systemd 用户服务托管，内置进程监测；可另设独立的[共享消息入口](docs/notes/shared-im-gateway.md)，在助手切换期间保持通道连接。 |
| **独立插件与通道热重载** | 支持纯 Web / 全功能组合；原生插件行启停和配置重载按通道排空，超时封口并隔离停止失败的实例，其他通道及 Web 继续运行。代码升级仍使用受管重启。详见[安装指南](docs/install.md#通道热启停与配置重载)。 |

## 环境要求

- **操作系统**：Linux（常驻运行需可用的 `systemd --user` 会话）
- **运行时**：Node.js `^24.22.3 || >=26.13.1`、pnpm 12+（使用 npm 安装全局 DSH 时要求 npm 12+）
- **运维 CLI 构建**：Rust >= 1.74
- **DSH 基线**：本份源码为 `@deepseek-ai/dsh@0.3.0-rc.1`（预发布版）；已发布的助手以各自 `release-manifest.json` 中的 `dshBaseline` 为准。
- **网络**：启用真实 IM 通道时需具备对应平台的连通性

## 快速开始

### 1. 安装依赖与 Profile

**首次安装稳定版**：先查看[最新稳定版清单](https://github.com/junjiangao/dsh-ai-assistant/releases/latest/download/release-manifest.json)，将下方 `<dshBaseline>` 替换为清单中的版本号。不要把开发分支的 DSH 版本套用到旧发布包。

```sh
pnpm add -g "@deepseek-ai/dsh@<dshBaseline>"
cargo install --root ~/.local --git https://github.com/junjiangao/dsh-ai-assistant.git --locked
dsh-assistant install --channel stable
```

使用当前源码或从旧版跨基座升级时，先看[版本选择与迁移说明](docs/install.md#跨基座迁移)。曾使用实验性 SSH 插件的会话，升级后须重新选择执行主机，避免在本机执行远程任务。

预编译二进制分发与上述 `--root ~/.local` 安装均将 `dsh-assistant` 放到 `~/.local/bin`（请确保 `~/.local/bin` 在 shell 的 `PATH` 中）；若使用默认 `cargo install` 本地编译安装到 `~/.cargo/bin`，请确保 `~/.cargo/bin` 在用户 `PATH` 中。

在空白数据根中由 CLI 安装时，默认优先使用 GitHub Release；若获取失败，未显式指定通道的首次安装可以回退到 Git。只接受稳定版时用 `dsh-assistant install --channel stable`。日常使用 `stable` 跟踪已经发布的版本，使用 `dev` 跟踪开发分支。

| 场景 | 用法 |
|---|---|
| 纯 Web、角色与记忆 | `dsh-assistant install --bundle core` |
| 首次安装（优先稳定版） | `dsh-assistant install` |
| 按当前通道更新已安装实例（允许停服务） | `dsh-assistant upgrade --maintenance --sync` |
| 用当前 checkout | 在 checkout 内运行 `dsh-assistant install --local`，或用 `dsh-assistant --repo <目录> install --local` |
| 跳过仓库同步并复用已有缓存 | `dsh-assistant install --offline`。所需包应已缓存，见[安装选项](docs/install.md#常用安装选项速查) |
| 本地开发（`link:` 挂载） | 在本地 checkout 运行 `dsh-assistant install --link`，修改运行时代码后重启服务 |
| 指定仓库和版本 | `dsh-assistant install --repo-url <url> --ref <tag-or-branch>`，或设置 `DSH_ASSISTANT_REPO_URL` 和 `DSH_ASSISTANT_REPO_REF` |

> 版本化实例的 `repo` 是当前运行版本的指针。不要在指向的目录里改代码或删除它，也不要把 `install` 当成升级命令。同步升级先准备独立候选，再切换；受管实例可用 `upgrade --to <tag>` 指定本次 GitHub Release，不改变更新通道。只有显式 `pin` 才锁定后续更新。

### 组合与独立能力

默认 `--bundle full` 提供常规通道与运维能力，不自动启动独立原生 IM 入口；`--bundle core` 只安装 Web、身份、记忆、角色和进程守护。已有最小组合在升级或恢复时保留类型。个人助手设置页按实际启用能力展示页签。

在已安装的基础组合上可直接添加能力包，例如在仓库根目录执行：

```sh
dsh plugin --profile assistant add "file:$PWD/packages/channel-telegram"
dsh plugin --profile assistant add "file:$PWD/packages/assistant-tasks"
```

DSH 的数据根须指向该助理实例（`DSH_HOME`）。独立包交付 `dsh.bundle.patch`；Telegram 会同时启用唯一的通道核心槽位。基础组合统一插入稳定行，附加包只覆盖启用状态，既有 Profile 中按 ID 的配置继续最后生效。第三方新通道可使用自己的唯一行并复用 `channel-core` 槽位。详见[安装指南](docs/install.md)。已加载 JS 代码的版本升级仍使用受管重启。

### 2. 配置环境变量

安装器在环境文件缺失时从[模板](deploy/templates/env.example)写入默认值。编辑 `~/.config/dsh-assistant/env`，保持权限为 `600`。消息通道可按需启用，纯 Web 部署可以保留默认占位值。

### 3. 自检并启动服务

```sh
dsh-assistant doctor
dsh-assistant service restart
```

### 4. 访问 Web 控制台

助理 Web 控制台默认监听 `127.0.0.1:18080`，可以与默认监听 `127.0.0.1:3080` 的 DSH `web` Profile 同时运行。修改端口可在实例配置文件 `~/.config/dsh-assistant/env` 中设置 `DSH_ASSISTANT_WEB_PORT`。直接启动 `assistant` Profile 时，可向 DSH 进程传入同名环境变量，其优先级高于 `--port`。

从旧版升级时，若实例的 `env` 显式设置了 `DSH_ASSISTANT_WEB_PORT=3080`，改为 `18080` 或删除该设置后重启助理服务，即可使用新版默认端口。在服务所在机器的图形桌面运行 `dsh-assistant web`，可直接打开当前服务的登录地址。

远程访问使用 SSH 端口转发，下面以默认端口为例。

```sh
ssh -N -L 18080:127.0.0.1:18080 <remote-host>
```

转发建立后，在本机打开服务日志中当前的 `dsh web:` 登录地址，保留地址的 `?token=…` 参数。登录地址含凭据。

> 一次性执行（`--once`）与诊断模式（`--doctor`）不启动 Web、调度和守护通道，也不获取 PID 锁。诊断由已安装的独立探针提供，不要求启动器安装通道核心。

直接运行 DSH 时也可临时设置 `DSH_ASSISTANT_MODE=daemon|once|doctor`；显式 `--once` / `--doctor` / `--help` 参数优先。此变量控制进程启动模式，不是聊天设置；daemon 服务沿用默认即可。

## 配置概览

基础配置见 [deploy/templates/env.example](deploy/templates/env.example)。通道配置仍受实例准入策略约束。

| 配置类别 | 常用变量 | 说明 |
|---|---|---|
| **模型与权限** | `DEEPSEEK_API_KEY`、`DSH_PERMISSION_MODE` | 模型凭据（留空可复用 DSH 凭据库）与 DSH 文件写入策略（默认工作区受限模式） |
| **Web 控制台** | `DSH_ASSISTANT_WEB_PORT` | 本机回环监听端口，默认 `18080` |
| **Telegram 通道** | `TELEGRAM_BOT_TOKEN`、`TELEGRAM_OWNER_ID` | 配置 Bot API 凭据，owner ID 可用逗号分隔。可选 `DSH_TELEGRAM_STREAMING` 和 `DSH_TELEGRAM_PROXY`。 |
| **企业微信 / 微信** | `DSH_WECOM_MODE`、`DSH_WECOM_ALLOWED_USERS`、`DSH_WECOM_INSTANCES` | 智能机器人使用 `bot` 长连接，企业应用和桥接默认在回环地址接收 HTTP 回调。可选 `DSH_WECOM_PROXY`。多实例部署见[安装指南](docs/install.md#42-企业微信多实例)。 |
| **定时推送** | `DSH_ASSISTANT_NOTIFY_ROUTE` | 默认通知目标，不接管 Web 任务或来源不明的提醒 |
| **语音转写（STT）** | `DSH_ASSISTANT_STT_NATIVE`、`DSH_ASSISTANT_STT_URL` / `DSH_ASSISTANT_STT_CMD` | 可选；见[转写配置](docs/install.md#语音转写) |

## 使用说明

### 常用聊天命令

- `/help [命令]` 查看当前命令及用法。用 `/status` 查看入口、角色、当前会话和投递状态
- `/topic [new 名称|list|status|restore ID]` 创建私聊话题、查看或迁移同一私聊内的会话
- `/delivery [status|retry]` 查看投递状态，只补发明确未送达的分段或附件；Telegram 的未知回执可按状态提示在原话题核对
- `/think high` 直接调整当前会话的推理档。`/think` 查看模型支持的档位，`/think reset` 恢复该模型默认档
- `/model [模型] [档位]` 查看或切换当前会话的模型。模型短名唯一时可省略供应商
- `/team_mode [on|off|status]` 控制 Harness 智能体团队。`/plan` 和 `/permission` 使用当前会话可用的原生功能。
- 权限切换作用于当前会话，不随单轮结束而复原。从 Full access 切回用 `/permission workspace-write`。见[配对与权限](docs/notes/device-companion.md)。
- `/display` 查看聊天或 Topic 的投递设置。`/display progress off` 关闭等待、分析与工具进度提示，`/display replies final` 只保留最后回答
- `/input [queue|steer]` 设置当前入口的忙时输入方式。`/queue <消息>` 和 `/steer <消息>` 仅对这一条输入生效
- `/agent list`、`/agent use <角色>`、`/agent reset`：查看、切换或恢复当前入口的默认角色
- `/task start <角色> <任务>`、`/task list`、`/task status <ID>`：分派和查看后台任务
- `/task reply <ID> <内容>`、`/task cancel <ID>`：补充说明、回答任务提问或取消任务
- `/task retry <ID>`：只在原会话续发该任务明确未达的分段，不重新执行任务
- `/usage [turn|session]` 查看最近已完成回合或当前会话的用量
- `/retry` 会重新执行请求，不用于补发结果。送达不明时先核对原聊天与 `/delivery status`
- `/notify [here|off|auto|status]` 管理默认通知目标，不覆盖定时任务的来源绑定
- `/upgrade [check|run <确认码>|status]`：先预检，再确认同一助手目标（Telegram 内联按钮或各通道的文字确认码）。仅授权 owner 或入口管理员可执行；跨 DSH 基座版本只能在本地维护。默认一体化部署是停机维护；采用[共享消息入口](docs/notes/shared-im-gateway.md)后，Telegram、企微和 Discord 共用在线交接，全部已启用实例就绪才允许切换，否则不自动改走停机流程。可用 `/upgrade status` 查看进度和结果。

完整命令、作用范围与 Telegram／企微兼容规则见[消息通道命令与设置](docs/design/im-command-and-settings-plan.md)。

### 模型回退与 Agent 角色

部署默认模型由 DSH 的 `agent-default-model` 保存。IM 的 `/model` 与 `/think` 写入当前会话，`/new` 按角色与 Profile 配置初始化。在同一 Profile 的 `cordis.patch.yml` 中可用 `fallback_providers` 配置有序备用路由。以下两条路由需先在 DSH 的 provider 配置中登记。

在有图形桌面的机器上运行 `dsh-assistant web`，命令会启动用户服务并打开已认证的本机控制台。从左下角账号菜单进入「设置 → 个人助手」。在「Agent 角色」编辑职责、人格、工作目录、预设和模型，在「消息通道」管理 Bot 默认设置、聊天或 Topic 覆盖与角色绑定，在「后台任务」调整期限并查看任务，在「备用模型」管理回退顺序。

```yaml
- id: agent-default-model
  config:
    provider: primary-provider
    model: vendor/main-model
- id: assistant-model-fallback
  config:
    fallback_providers:
      - provider: backup-provider
        model: vendor/backup-model
```

出现限流、超时等错误时，备用路由可在主模型产生内容前接管请求。备用路由使用自己的推理配置，`/model` 和 `/status` 可显示近期已确认的回退。可用 `timeout_ms` 限制备用路由的总用时，`attempt_timeout_ms` 限制单个备用路由首次产生内容的时间。主路由沿用 DSH 和供应商的请求超时。备用链耗尽后，DSH 对同一步骤的重试只走主路由，避免重复轮询备用模型。

角色可以从「个人助手」保存，也可以用 `channel-core.config.agents` 提供部署默认值。未指定 `cwd` 的具名角色默认共享工作目录；需要独立目录时为角色显式指定。工作区由 DSH 按路径复用，原有标题保留。共享目录不等于共享会话或私有历史。

后台任务通过 DSH 子代理执行，结果回到原聊天。主会话可用 `assistant_delegate` 分派目标、约束、验收项和前置任务，再用 `assistant_task_results` 按 ID 回读并汇总。也可用 `/task status <ID>` 查看执行与投递状态。任务状态列出子会话的活跃 Job 数量；任务结束不等同于成果验收通过或消息已送达。任务从开始执行起默认限时 30 分钟。角色配置示例、设置优先级和恢复行为见 [Agent 角色与后台任务](docs/design/agent-delegation.md)。

### 消息通道

下面的普通平台交互适用于允许账号准入的已有实例。严格模式下，普通平台消息、按钮和附件不会进入助手，业务结果由配对设备读取。单独填写 Bot Token 不能开启普通聊天。

启用企业微信智能机器人时，在实例环境文件中设置 `DSH_WECOM_MODE=bot`、`DSH_WECOM_BOT_ID`、`DSH_WECOM_BOT_SECRET` 和 `DSH_WECOM_ALLOWED_USERS`。支持接收图片、视频、文件及混合消息中的图片，并通过分片上传发送助手交付物。长连接的实际订阅状态可在「设置 → 个人助手 → 消息通道」按实例查看。

Telegram 新发的 Markdown 终稿可用 `sendRichMessage` 渲染表格，接口不支持或解析被拒时回退至 `sendMessage` + `entities`，表格以列表呈现。默认 `auto` 模式下，私聊优先使用原生流式草稿，群聊与话题使用消息编辑。`edit` 统一使用消息编辑，`off` 只发终稿。IM 的审批与提问按会话路由优先认领。

在「消息通道 → 角色入口绑定」可绑定 Telegram Topic、企微实例或某个聊天，也可用 `channel-core.config.roleBindings` 提供部署默认值。无统一绑定时沿用现有 Telegram `topics[].role`。多机器人群可设置首响、点名上限和轮询，详见[多角色入口与协作](docs/design/multi-role-routing.md)。

### 默认工作区与新建会话

Telegram 和企业微信默认闲置 **6 小时**后，在同一个聊天或话题收到下一条普通消息时新开 DSH 会话；不会创建平台话题，也不会删除旧记录。各机器人实例、聊天、话题和已绑定角色分别计算。可用 `/sessions` 查看、`/resume` 接回旧会话，或继续用 `/new` 手动切换。正在运行、排队、待答或终稿尚未结算时不会自动切换；Telegram 的未知回执先按 `/delivery status` 提示在原聊天核对，再确认或放弃；`/delivery retry` 不重发未知分段。企微正文已达、附件未达时，可在原会话查看部分结果并补发明确失败的原附件，不重发正文。

在实例 Profile 的 `cordis.patch.yml` 中给已有 `channel-core` 行的 `config` 加 `sessionIdleTimeoutMs`（毫秒，例如 `21600000`），设为 `0` 可关闭。补丁的 `config` 整段覆盖，需保留同一行原有配置。历史对话仍可在 Web 检索；工作区和长期记忆不随会话过期重置。

默认角色的新会话落在 `~/.dsh-assistant/workspace`，兼容已有话题目录。具名角色或显式绑定到默认工作区的入口用该角色的有效目录。
daemon 启动时会把该目录幂等登记为名为 **Assistant** 的工作区，Web 控制台据此把这些会话归到同一组；
已有同路径条目时保留原有标题，不覆盖。工作区内的文件就是助理可见的默认目录，
上传的附件在 `workspace/inbox/` 下按日期归档。

### 会话检索与会话日志

- **会话全文检索默认开启（推荐）**：sqlite 索引位于 `~/.dsh-assistant/storages/session-query.sqlite`，
  `openAt: first-search` 让它在第一次搜索时才打开，启动阶段不额外占用资源。
- **历史与记忆分开**：`session_history_search` 复用 DSH 索引，仅查询当前私有会话的历史对话，不跨会话、群聊或父会话。长期偏好仍由 `memory_read`、`memory_update` 和可选的 Hindsight 管理。
- **Session Log 上传默认关闭**：`session-log-deepseek` 被显式设为 `enabled: false`，会话内容不会作为请求字段
  随模型调用发往官方 API。需要排查官方 API 问题时，可在 Web「设置 → 通用 → 在使用官方模型 API 时上传 Session Log」
  按需开启；该开关写入 profile 层，加载顺序在 bundle 补丁之后，因此能覆盖默认值。

### 权限与安全模型

- **最小权限与审批**：默认遵循 DSH 工作区写入限制与显式审批策略，不在主机层提供额外系统隔离。所有聊天入口严格校验 owner 白名单，未授权用户无法触发助理能力或下载附件；审批请求仅单次有效，超时、取消或重启后自动失效。
- **网络收敛**：Web 控制台与可选回调入口默认仅监听 `127.0.0.1`，公网接入由部署者自行通过反向代理或加密隧道控制边界。
- **MCP 插件**：遵循 DSH 原生插件机制，本仓库不捆绑第三方 MCP Server。

### 运维与诊断

```sh
dsh-assistant service status          # 支持 status / start / stop / restart / enable / disable
dsh-assistant health                  # 聚合检查 systemd 状态、心跳新鲜度、回环监听与单元 PATH（支持 --json）
dsh-assistant logs -f                 # 包装 journalctl 查看服务日志（支持 -n / --since / --priority）
dsh-assistant doctor                  # 检查实例配置、心跳新鲜度、单元 PATH 与通道状态
dsh-assistant web
dsh-assistant upgrade --dry-run --check-target  # 预检当前通道的远端目标
dsh-assistant upgrade --maintenance --sync
dsh-assistant self-update             # 更新 dsh-assistant CLI（支持 --from-release / --from-source）
```

在 checkout 外执行安装、升级或诊断时，CLI 可查找数据根下的 `repo` 缓存。也可用 `dsh-assistant --repo <checkout> <命令>` 或 `DSH_ASSISTANT_REPO` 显式指定。
Rust CLI 管理升级切换和回滚，部署脚本负责准备依赖、安装 Profile 和渲染用户服务。传入 `--sync` 时按通道准备候选助手，不覆盖在用版本或本地开发 checkout。安装和实际升级需要 pnpm 12+；`dsh-assistant upgrade --dry-run` 只检查启动器是否可找到，并从磁盘读取 DSH 安装来源和版本。
升级会在切换前预检，切换后用新进程的心跳和 doctor 验收。切换后失败会尝试恢复旧 Profile 与用户单元；中断后可执行 `dsh-assistant upgrade --recover`。聊天触发的升级结束后，助理可用时会向原聊天或话题回报成功、跳过、失败、回滚或结果未知。旧版若在 Telegram 里找不到 pnpm，见[安装指南中的过渡步骤](docs/install.md#6-常见问题与排错)。
日志可用 `dsh-assistant logs` 或 `journalctl --user -u dsh-assistant.service` 查看。

先停止目标实例及同一数据根的一次性任务，再使用 GNU tar 备份。示例使用默认数据根，备份目标目录须已存在。

```sh
dsh-assistant service stop
dsh-assistant backup --output ./assistant-backup.tar.gz
dsh-assistant restore --input ./assistant-backup.tar.gz
dsh-assistant uninstall               # 停用并移除用户单元，默认保留数据；加 --purge --yes 一并删除
```

备份包含会话、调度状态、工作区和 Profile 清单，跳过运行锁、仓库缓存、发布构建和已安装依赖。
设置 `--include-env` 才归档外部环境文件。数据根本身也可能包含凭据，应按敏感文件保存归档。
自定义实例可传 `--home`，外部环境文件从 `ASSISTANT_CONFIG_DIR` 读取。`restore` 会校验归档无路径穿越、持有 `host.pid` 锁、按 `0600` 可选恢复 `config/env`（加 `--include-env`）并重建 Profile 依赖。详细说明见 [运维 CLI 设计](docs/design/rust-operations-cli.md)。

## 仓库结构

```text
packages/
  channel-core/       # 通道无关的会话路由、投递治理、审批与健康监测
  channel-telegram/   # Telegram 适配器
  channel-wecom/      # 企业微信 / 微信适配器（可选）
  channel-discord/    # Discord 文本适配器（可选）
  assistant-startup/  # 启动器、身份装配与诊断入口
  assistant-memory/   # 会话历史查询、长期记忆管理与读写工具
  assistant-native-im/ # 飞书、Lark、QQ 独立入口
  assistant-bundle/   # DSH bundle 与 preset 快照
deploy/               # 安装脚本、preset 生成器、诊断脚本与 systemd 模板
src/                  # Rust 运维 CLI 和离线备份
docs/                 # 架构设计与接口文档
```

## 开发与验证

```sh
pnpm install
pnpm verify          # 类型检查 + 单元测试 + preset 快照校验
cargo test --locked  # Rust CLI 转发与备份恢复回归
pnpm test            # 仅运行单元测试
pnpm typecheck       # TypeScript 类型检查
pnpm check:preset    # 核对 preset 快照
# 可选：真实 DSH HMR 回归，安装树中需有 node_modules/@deepseek-ai
DSH_INSTALL_ROOT=/path/to/dsh-install node --test packages/channel-core/test/host-hmr.test.js
```

> 自动化测试基于本地模拟宿主运行；真实通道、模型调用与 systemd 托管场景需在目标环境中单独验收。

## 许可证

[MIT](LICENSE) © 2026 junjiangao

派生 preset 的上游版权与许可见 [packages/assistant-bundle/THIRD_PARTY_NOTICES.md](packages/assistant-bundle/THIRD_PARTY_NOTICES.md)。
