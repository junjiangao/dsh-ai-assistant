# 安装与部署指南

本文说明常规 `assistant` 实例的安装与维护。飞书、Lark、QQ 使用[独立原生 IM 入口](notes/native-im.md)，不需要改动这里的实例。

---

## 1. CLI 与 `deploy/install.sh` 的关系

`dsh-assistant`（Rust CLI）与 `deploy/install.sh` 属于**上层统一入口与底层安装执行器**的关系，默认安装路径均指向同一份本地缓存（`~/.dsh-assistant/repo`）：

| 组件 | 定位 | 主要职责 |
|---|---|---|
| `dsh-assistant`（Rust CLI，`src/`） | 统一运维与生命周期入口 | 依次查找 `--repo`、`DSH_ASSISTANT_REPO`、当前目录及其上级、数据根下的 `repo`。首次安装可从 GitHub 自举，再调用 `deploy/install.sh`。同时提供升级与缓存同步（`upgrade`、`upgrade --sync`、`upgrade --recover`）、CLI 自更新（`self-update`）、离线备份与恢复（`backup`、`restore`）、卸载（`uninstall`）、健康聚合与日志（`health`、`logs`）、服务操作（`service status\|start\|stop\|restart\|enable\|disable`）和 Web 入口（`web`）。详见[运维 CLI 设计](design/rust-operations-cli.md)。 |
| `deploy/install.sh` | 底层 Profile 与单元安装脚本 | 同步/更新 `$DSH_HOME/repo` 本地缓存（`--local` / `--link` 时使用本地 checkout）、校验 `@deepseek-ai/dsh` 基线版本、初始化数据与配置目录权限、写入不覆盖已有内容的模板文件、安装 `@junjiangao/assistant-bundle` 快照、生成 preset 并渲染 `systemd --user` 服务单元。 |

调用关系：

- 运行 `dsh-assistant install` 时，CLI 定位或拉取仓库后，将参数透传给 `deploy/install.sh` 完成实际安装；
- 在没有 Rust 工具链的主机上，可直接克隆仓库并运行 `./deploy/install.sh` 完成同样的部署；
- 执行 `dsh-assistant upgrade` 时，默认以对应 checkout 自身为准（内部传递 `--local`），不会在升级途中切换远端代码；需要同步 `$DSH_HOME/repo` 缓存后再升级时，可显式传入 `--sync`（本地开发 checkout 不会被覆盖）。

---

## 2. 空白机器前置条件与权限边界

### 2.1 权限模型

全程以**普通用户**身份安装与运行，不需要 `root` 或 `sudo`（除非系统需要全局安装 Node.js、Git 或由管理员开启 user lingering）：

| 路径 | 默认权限 | 用途说明 |
|---|---|---|
| `~/.dsh-assistant` | `0700` | 数据根（`DSH_HOME`），保存身份模板、记忆、会话、工作区（`workspace/`）、sqlite 索引及代码缓存（`repo/`）。 |
| `~/.config/dsh-assistant` | `0700` | 配置目录，存放环境变量与运行凭据。 |
| `~/.config/dsh-assistant/env` | `0600` | 实例环境变量与通道凭据文件，仅当前用户可读写。 |
| `~/.config/systemd/user/dsh-assistant.service` | 用户单元 | `systemd --user` 服务定义文件（`--no-systemd` 时不写入）。 |

> 说明：若服务需要在用户退出登录或主机重启后自动保持常驻，需在用户会话外支持 lingering（由管理员或当前用户在支持 polkit 的环境执行 `loginctl enable-linger "$USER"`）。

### 2.2 软件依赖

- **操作系统**：Linux（支持 `systemd --user`；容器或无 systemd 环境可用 `--no-systemd`）
- **基础工具**：`bash`、`git`、`tar`（GNU tar，用于备份/恢复）
- **Node.js 运行时**：跟随当前 `@deepseek-ai/dsh` 基线的 `engines.node` 要求（`0.3.0-rc.1` 要求 `^24.22.3 || >=26.13.1`），安装与升级预检会自动校验。
- **pnpm 启动器**：即使用 npm 安装全局 DSH，助手仓库依赖和 Profile 仍需可执行的 pnpm 12 或更高主版本，不锁补丁号。请使用持久的启动器目录，而非仅在当前终端有效的临时目录。若使用自定义 `PNPM_HOME`，请设为绝对路径；安装器会在服务单元中保留它。
- **包管理器与全局 DSH**：仅支持宿主机已通过 `npm >= 12` 或 `pnpm >= 12` 全局安装的 `@deepseek-ai/dsh`（本项目不自带全局 DSH 副本，也不再支持官方 DSH 源码构建模式）。升级时以目标助手锁定的版本为准；已匹配则跳过 DSH 包操作，不匹配才由宿主机原包管理器更新 DSH（`npm 12` 自动放行 `@deepseek-ai/dsh-subprocess-local`、`koffi`、`node-pty`、`protobufjs` 的 install 脚本），严格校验版本匹配后才更新本项目。
- **代理与 registry**：`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`（含小写变体）与 `npm_config_registry` 原样透传给 pnpm/npm 子进程。升级预检只展示 URL 的**协议与主机端口**（`http://proxy:8080（已脱敏）`），userinfo、路径、查询参数与片段一律不输出；无法解析的值只显示 `已设置（已隐藏）`，`NO_PROXY` 仅在整份列表都符合主机/IP/CIDR 写法时才原样展示。
- **DSH 基线版本**：安装前需有可执行的 `dsh`。本份源码锁定 `0.3.0-rc.1`（预发布版）；安装助手稳定包时以该包的 `release-manifest.json` 为准。
- **Rust / Cargo（可选）**：Rust >= 1.74，仅构建或安装 `dsh-assistant` CLI 时需要

---

## 3. 空白机器标准安装流程

### 方式 A：使用 `dsh-assistant` CLI（推荐，无需预先手动克隆）

1. 打开[最新助手稳定版的 release-manifest.json](https://github.com/junjiangao/dsh-ai-assistant/releases/latest/download/release-manifest.json)，核对 `version`，将下方 `<dshBaseline>` 换成同一份清单里的 `dshBaseline` 值。安装使用这个精确版本号，不使用助手的 tag 或浮动的 `dshChannel`（此 RC 对应 `next`）。

   ```sh
   pnpm add -g "@deepseek-ai/dsh@<dshBaseline>"
   ```

2. **安装 `dsh-assistant` CLI**（标准安装目录为 `~/.local/bin`，与二进制分发一致；可直接从 GitHub 编译安装，或在本地源码目录执行 `cargo install --root ~/.local --path . --locked`）：

   ```sh
   cargo install --root ~/.local --git https://github.com/junjiangao/dsh-ai-assistant.git --locked
   ```

   > 若通过预编译二进制分发安装，直接将 `dsh-assistant` 放入 `~/.local/bin` 并赋予可执行权限即可（不依赖 `~/.cargo/bin`）。若使用默认 `cargo install`（未指定 `--root ~/.local`）做本地编译安装，二进制会落在 `~/.cargo/bin`，请确保 `~/.cargo/bin` 在当前用户 `PATH` 中；执行 `deploy/install.sh` 渲染 systemd 单元时会自动继承净化后的当前用户 `PATH`（并置顶 `node`、`pnpm` 与 `~/.local/bin`）。

3. **执行安装**：

   ```sh
   dsh-assistant install --channel stable
   ```

   在空白数据根中，默认优先获取 GitHub 稳定版并核对 DSH 基线；未指定通道且获取失败时可以回退到 Git。用 `install --channel stable` 可要求仅使用稳定版。CLI 准备 `~/.dsh-assistant/repo` 后再执行安装脚本，初始化数据、安装 bundle、生成 preset 并注册用户单元。日常升级不要重新运行默认联网安装。

### 方式 B：不使用 Rust CLI，直接运行 `deploy/install.sh`

克隆或切换到要安装的助手源码目录。先核对 [`deploy/gen-preset.mjs`](../deploy/gen-preset.mjs) 中的 `BASELINE_VERSION`；以下命令只适用于基线为 `0.3.0-rc.1` 的 checkout。

```sh
pnpm add -g @deepseek-ai/dsh@0.3.0-rc.1
./deploy/install.sh --local
```

`--local` 使用该 checkout，不切换到另一个分支。已安装 Rust CLI 时也可用 `dsh-assistant install --local`。

### 常用安装选项速查

| 选项 | 说明 |
|---|---|
| `--channel <stable\|dev>` | CLI 安装时选择更新通道：`stable`（默认，拉取 GitHub Release 稳定版压缩包并校验 SHA-256）或 `dev`（跟随 `main` 分支） |
| `--pin <version\|commit>` | 安装后立即锁定到指定版本或提交，后续 `upgrade` 默认跳过 |
| `--local` | 使用选中的本地 checkout（源码安装模式），跳过远端同步 |
| `--offline` | 复用已有的 `$DSH_HOME/repo`。补齐部署脚本依赖时使用 pnpm 的离线模式 |
| `--link` | 使用当前 checkout 的工作区包以 `link:` 协议挂载（用于本地开发调试） |
| `--repo-url <url>` | 指定仓库地址（也可通过 `DSH_ASSISTANT_REPO_URL` 设置） |
| `--ref <branch-or-tag>` | 指定分支或标签（也可通过 `DSH_ASSISTANT_REPO_REF` 设置） |
| `--home <dir>` | 指定数据根（默认 `~/.dsh-assistant`，也可通过 `ASSISTANT_HOME` 设置） |
| `--no-systemd` | 跳过 `systemd --user` 单元写入与启用（适用于无 systemd 环境） |
| `--dry-run` | 打印脚本安装计划。首次通过 CLI 在空白主机上执行时，CLI 仍可能先克隆仓库；需要只读预览时，在已有 checkout 运行 `dsh-assistant install --local --dry-run` |

`--local` 和 `--offline` 均跳过 Git 同步。新建或重装 Profile 时，DSH 仍需解析插件依赖。离线安装前应准备好本地包和缓存。

安装器会按需复制内置 skill 模板，如 `herdr-dev`，到实例的 `$DSH_HOME/skills/`。已有的 `SKILL.md` 会保留。

---

## 4. 配置运行凭据与模型

1. 编辑 `~/.config/dsh-assistant/env`，并确认权限保持为 `0600`：

   ```sh
   chmod 600 ~/.config/dsh-assistant/env
   ```

   凭据与选项见[环境变量模板](../deploy/templates/env.example)。消息通道可按需启用，纯 Web 部署可跳过下面的通道配置。

2. 按需通过 DSH 配置模型供应商（或启动后在仅监听 `127.0.0.1` 的 Web 控制台中完成模型与备用模型配置）。

### 4.1 消息通道

**新安装默认采用严格设备模式。** 配置机器人与白名单不等于开通普通平台聊天。请先读[设备说明](notes/device-companion.md)；没有已配对的本机客户端时使用 Web。已有实例沿用原来的准入设置，启用过严格模式的实例不会因移除环境变量而退回账号准入。

以下平台交互说明适用于允许普通平台消息的实例。各通道独立配置，不需要复制账号凭据或迁移其他通道。切换前停止原入口，保留同一数据根中的会话绑定、待办、收据和送达记录；恢复时只启用原来的通道，避免同一机器人被重复消费。

| 通道 | 启用配置 |
| --- | --- |
| Discord | 参见[私聊、频道及线程配置](notes/discord-channel.md)，默认关闭。 |
| Telegram | 填写 BotFather 签发的 `TELEGRAM_BOT_TOKEN`，并用 `TELEGRAM_OWNER_ID` 配置一个或多个数字用户 ID（逗号分隔）。Token 为空或占位值时，默认 Profile 跳过 Telegram。 |
| 企业微信智能机器人 | `DSH_WECOM_MODE=bot`，并设置 `DSH_WECOM_BOT_ID`、`DSH_WECOM_BOT_SECRET` 和逗号分隔的成员白名单 `DSH_WECOM_ALLOWED_USERS`。 |
| 企业微信自建应用 / 微信桥接 | 分别用 `DSH_WECOM_MODE=wecom` 或 `bridge`，按[模板](../deploy/templates/env.example)填写凭据和回调配置。两种模式默认监听本机，外部回调通过反向代理或隧道到达。 |

修改 `env` 后重启服务。在「设置 → 个人助手 → 消息通道」核对 Telegram 的生效配置和企业微信各实例的健康状态。已启用的 Telegram 支持用 `DSH_TELEGRAM_STREAMING` 选择 `auto`（默认：私聊优先用原生流式草稿 `sendMessageDraft`，群聊用 `editMessageText` 编辑同一条消息，原生草稿不可用时自动退化为编辑）、`edit`（一律编辑同一条消息）或 `off`（只发终稿）。两个通道可分别设置 `DSH_TELEGRAM_PROXY` 和 `DSH_WECOM_PROXY`。

在同一页的 Telegram 区域可关闭「显示思考与进度提示」，从下一回合起隐藏临时阶段提示。开启时，工具进度也只用于原生临时草稿，不与公开回答拼接，不会回退成群聊消息；「正在输入」不再受它控制：只要 `channel-core` 的 `typingIntervalMs` 大于 0（默认 4000ms），收到用户消息时先打一次，回合进行中按该间隔续期，回合结束即停。私聊和群组话题的正文按原流式模式发送，提问和审批仍会作为消息投递。部署默认值为 `DSH_TELEGRAM_SHOW_THINKING=true`。Web 覆盖写入 `$DSH_HOME/channels/telegram/reply-settings.json`，可在页面恢复部署默认。模型推理强度由 DeepSeek Harness 设置。

### 4.2 企业微信多实例

在同一个 `assistant` 进程中接入多个企业微信账号时，用 `DSH_WECOM_INSTANCES` 列出全部实例。下面以两个智能机器人为例，在环境文件中替换示例凭据和成员 ID。

```sh
DSH_WECOM_INSTANCES=wecom,work
DSH_WECOM_WECOM_MODE=bot
DSH_WECOM_WECOM_BOT_ID=default-bot-id
DSH_WECOM_WECOM_BOT_SECRET=default-bot-secret
DSH_WECOM_WECOM_ALLOWED_USERS=owner-id
DSH_WECOM_WORK_MODE=bot
DSH_WECOM_WORK_BOT_ID=work-bot-id
DSH_WECOM_WORK_BOT_SECRET=work-bot-secret
DSH_WECOM_WORK_ALLOWED_USERS=work-owner-id
DSH_WECOM_WORK_STREAMING=stream
DSH_WECOM_WORK_SHOW_THINKING=false
```

- 非空 `DSH_WECOM_INSTANCES` 以清单为准。每个实例的模式只读对应的 `DSH_WECOM_<实例名大写>_MODE`，包括 `wecom`。模式缺失时诊断指出缺少的变量，空值表示停用。旧多实例配置升级前补齐实例级模式，可运行 `dsh-assistant doctor` 查看迁移提示。全局 `DSH_WECOM_MODE` 用于兼容无清单的单实例。
- 实例名中的连字符转为下划线。各实例显式填写当前模式所需的凭据和白名单。自建应用与桥接实例使用不同的回调端口。若更换机器人 ID、应用身份或传输模式，使用新实例名并核对需要迁移的角色绑定，保留既有收件箱和投递记录。
- 核心未配置该实例的 `owners` 键时，自动采用实例的 `allowedUsers`，无需重复填写白名单。若需要额外收紧，可在 `$DSH_HOME/profiles/assistant/cordis.patch.yml` 的 `channel-core.config.owners` 添加同名键，如 `work: ['work-owner-id']`；显式 `[]` 拒绝全部用户。覆盖时保留原有 `config` 和其他白名单。默认 `wecom` 的 Bundle 白名单仍从实例或兼容环境变量读取。
- 智能机器人展示可用 `off`（仅终稿，默认）、`status`（进度与终稿）或 `stream`（原位流式正文）。优先级为实例 Web 覆盖、实例环境变量、全局 `DSH_WECOM_STREAMING`、默认值。通过「设置 → 个人助手 → 消息通道」修改展示或恢复部署默认。传输配置仍通过环境文件重启生效。自建应用与桥接提供终稿投递。
- 每个智能机器人可在同一页面关闭「显示思考与进度提示」，从下一条消息起生效。部署默认由实例的 `DSH_WECOM_<实例名大写>_SHOW_THINKING`、全局 `DSH_WECOM_SHOW_THINKING` 依次决定，缺省为 `true`。关闭后，`status` 等待终稿，`stream` 等首段正文再开流。若正文超过企微 5 秒的流式首帧窗口才出现，改为投递终稿。
- 企业微信自建应用可在同一页面选择出站消息格式：`text`（默认，微信插件也能看）或 `markdown`（只支持企业微信的标题、加粗、链接、列表等子集，微信插件里看不到）。优先级为实例 Web 覆盖、实例环境变量 `DSH_WECOM_<实例名大写>_MSG_FORMAT`、全局 `DSH_WECOM_MSG_FORMAT`、默认 `text`；切换后下一条消息生效，选择「恢复部署默认」删除覆盖。智能机器人、桥接与占位符模式不使用该设置。

### 4.3 Telegram 和企业微信聊天设置

在「设置 → 个人助手 → 消息通道 → 聊天与话题设置」选择已连接的聊天或 Topic。页面显示字段继承来源、实际回复模式和平台降级原因。可单独恢复某个字段，也可清除该入口的全部覆盖。聊天与 Topic 的覆盖优先于 Bot 的 Web 默认值和部署环境，写入 `$DSH_HOME/channels/entry-settings.json`。设定从下一次输入起生效，当前打开的回复沿用原设置。

| 设置 | 聊天命令 | 行为 |
| --- | --- | --- |
| 正文投递 | `/display reply final\|stream\|status` | Telegram 支持终稿和流式草稿或编辑。企微智能机器人还支持进度与终稿模式。自建应用和桥接投递终稿 |
| 等待与工作提示 | `/display progress on\|off` | 控制分析、排队与工具进度。Telegram 输入指示由独立 typing 设置控制。提问、审批、错误和附件按相应事件送达 |
| 工作步骤 | `/display steps compact\|standard\|detailed` | 分别展示阶段、工具名称、工具结算结果及有记录的耗时 |
| 终稿范围 | `/display replies all\|final` | 全部公开阶段文本或最后回答。仅最后回答时，回合结束后才发送正文 |
| 用量尾注 | `/display usage off\|compact\|detailed` | 关闭、显示总量或显示输入、输出和已记录的缓存用量 |
| 忙时输入 | `/input queue\|steer` | 为当前入口选择排队或插话。发送 `/queue <消息>` 或 `/steer <消息>` 可临时覆盖，支持附带媒体 |

`/display reset [字段]` 恢复指定展示设置或全部展示设置，`/input reset` 恢复输入默认值。用 `/think` 查看当前模型允许的推理档，直接发送 `/think high` 修改当前会话。Harness 的 `llm-deepseek.config.thinking` 约束 DeepSeek 的推理策略，`reasoningEffort` 设置默认档。用 `/team_mode on` 开启当前会话的智能体团队协作。用 `/permission` 查询当前会话，切换条件见[会话权限](#消息通道会话权限)。

群聊有多位 owner 时，可用 Profile 的 `channel-core.config.entryAdministrators` 指定聊天或 Topic 的管理者。每项填写 `channel`、`account`、`chatId`、`userId` 和可选的 `threadId`。多实例企微使用对应的适配器 ID。保留原有 `config` 中的其他字段。

`/sessions` 只列出当前入口和操作者可接回的会话。将 Web 或 CLI 已创建的会话接到指定入口时，宿主所有者可在「聊天与话题设置」明确接入同工作区、空闲、尚无 IM 绑定的根会话。之后用 `/resume` 切换回该入口的历史会话。

### 4.4 Telegram 群聊、话题与投递恢复

现有实例沿用 `legacy` 触发。新环境模板使用 `DSH_TELEGRAM_GROUP_TRIGGER=mention`，群中通过 `@Bot` 或回复 Bot 触发。可选值为 `legacy/mention/all/off`，入口覆盖使用 `/display trigger <值>`，专属 Topic 可设为 `all`。仍按已有 owner 白名单校验。`DSH_TELEGRAM_ALLOWED_CHATS` 可用逗号分隔允许接入的聊天 ID，填写时一并包含需要使用的私聊 ID。

**复用已有机器人时的旧命令菜单。** 助手用当前注册表替换默认、所有私聊和所有群组的无语言菜单，并移除旧的「所有群管理员」无语言覆盖，让管理员沿用新群菜单。每次启动重新同步；运行中只发送有变化的菜单。此操作只改客户端展示，不开放命令权限，也不会修改 Bot 的菜单按钮或聊天记录。

Telegram [按范围及语言选择第一个匹配的菜单](https://core.telegram.org/bots/api#determining-list-of-commands)。例如某个群有自己的旧菜单，只更新所有群组不会覆盖它；语言专用菜单也可能优先。[getMyCommands](https://core.telegram.org/bots/api#getmycommands) 只能查看指定范围与语言，不能列出旧应用建过的全部组合。如果知道具体范围，可在实例环境文件中指定迁移清单（**以下 ID 仅为示例**）：

```sh
DSH_TELEGRAM_COMMAND_MENU_CLEANUP='[{"type":"all_private_chats","language_code":"zh"},{"type":"chat","chat_id":-1001234567890},{"type":"chat_member","chat_id":-1001234567890,"user_id":12345,"language_code":"en"}]'
```

重启助手后，它先用 [setMyCommands](https://core.telegram.org/bots/api#setmycommands) 发布当前菜单，再按清单调用 [deleteMyCommands](https://core.telegram.org/bots/api#deletemycommands)，让匹配的用户回落到当前菜单。要清同一聊天的无语言、中文两条旧记录，须分别列出。只填本实例明确接管的范围（最多 32 条）；不会从聊天白名单推断清理权限。确认后可从环境文件移除该清单。多应用共用同一 Bot 时，须约定由一个应用维护全局菜单，否则仍可被后写入的应用覆盖。

Telegram 的 `/display typing off` 关闭当前入口的输入指示，`/display progress off` 关闭思考和工具阶段提示，`/display anchor off|first|all` 分别关闭引用、仅首段引用或每段引用。这些设置均可在「个人助手 → 消息通道 → 聊天与话题设置」修改和恢复默认。

在 BotFather 启用私聊话题后，用 `/topic new 运维` 创建专席。进入该话题后可切换角色，或在 Web 的角色入口绑定中设为固定角色。Web「私聊角色话题」也可向已授权的私聊创建话题。`/topic list` 列出话题，`/topic restore <完整会话 ID>` 将同一私聊中符合 owner、角色工作区和空闲条件的会话迁移到当前话题。原目标绑定及新目标的历史在一次状态写入中调整。

Telegram 更新先写入有界接收队列，再推进接收游标。相册按同一发送者与 Topic 合并提交，迟到项作为追加附件处理。语音继续使用现有 STT；静态贴纸、动画和视频便笺也可接收。交付物按类型显示为图片、视频、音频、语音或文件，纯图片组可作为相册投递。

长回复和附件按分段保存送达状态。用 `/delivery status` 查看当前会话的待发终稿。`unknown` 表示平台没有返回明确回执，重启和续发都不会重发该段。请用原账号在原聊天或话题中核对记录，复制状态里对应回合、分段的命令：

- 已看到该段：`/delivery resolve <核对码> <段号> received`。还有待发段时，再用 `/delivery retry` 续发。
- 不再需要这份终稿：`/delivery resolve <核对码> <段号> discard`。放弃的是**整份终稿**，不会删除已收到的消息。
- 还不能确认：保持原状。待核对期间该会话不会自动按闲置时间切换。

以上操作都不会重新调用模型。`/retry` 是另一条命令，会重新执行模型请求。

详细范围和验收见 [Telegram 对标与完善计划](design/telegram-hermes-improvement-plan.md)。

---

## 5. 启动与验收

1. **运行环境与配置自检**（检查 DSH 版本、目录权限、通道配置、`heartbeat.json` 新鲜度及已加载 systemd 单元的有效 `PATH`）：

   ```sh
   dsh-assistant doctor
   # 未使用 CLI 时可运行：
   # ~/.dsh-assistant/repo/deploy/bin/doctor.sh
   ```

2. **启动并检查服务与健康状态**。默认安装时已启用用户单元，用户退出登录后继续运行还需要 lingering。

   ```sh
   dsh-assistant service enable
   dsh-assistant service start
   dsh-assistant service status
   dsh-assistant health           # 支持 --json，healthy 返回 0，degraded/down 返回 1
   ```

   或直接使用 `systemd --user`：

   ```sh
   systemctl --user enable --now dsh-assistant.service
   systemctl --user status dsh-assistant.service
   ```

3. **查看运行日志与访问 Web 控制台**：

   ```sh
   dsh-assistant logs -f          # 等价于 journalctl --user -u dsh-assistant.service -f
   dsh-assistant logs -n 50 --since "1 hour ago"
   ```

   Web 控制台默认绑定 `127.0.0.1:18080`。在服务所在机器的图形桌面运行 `dsh-assistant web`，CLI 会使用当前服务日志中的 DSH 登录地址。在远程部署时，通过 SSH 端口转发访问：

   ```sh
   ssh -N -L 18080:127.0.0.1:18080 <remote-host>
   ```

   在本机打开当前服务日志中以 `dsh web:` 开头的地址，保留 `?token=…`。若两端转发端口不同，使用本地端口。登录地址含凭据。

4. **日常升级、恢复与卸载**：

   - **从 v2026.12.07.1 稳定包首次迁移**：等包含此改动的稳定版发布后，在本机终端先执行 `dsh-assistant self-update --from-release`，确认 `command -v dsh-assistant` 指向更新后的 CLI，再按下方步骤预检和维护升级。旧服务首次迁移不能按分离网关在线交接。若先用了旧 CLI，且因缺少 Release 校验标记已中止，缓存可能已被覆盖、缺少部署依赖。此时请在更新 CLI 后改用 `dsh-assistant upgrade --channel stable --maintenance --sync`，由新版 CLI 重新取得并校验候选。已有版本锁不会自动清除。
   - **CLI 升级**：先执行 `dsh-assistant upgrade --dry-run --check-target` 预检同步目标（仅检查当前本地 checkout 可用 `--dry-run`），再执行 `dsh-assistant upgrade --maintenance --sync`（先准备独立候选，不覆盖在用代码；正式切换会停服务再启动）。受管实例的 `--to <tag>` 仅选择本次 GitHub Release，不改变更新通道或版本锁；源码路线用 `--sync --ref <ref>` 或显式本地 checkout；需要锁定时显式运行 `dsh-assistant pin --current`。更新 CLI 本身可运行 `dsh-assistant self-update`（支持 `--from-release` / `--from-source`）。
   - **IM 聊天内升级**：仅限私聊 owner 或单 owner / 群管理员。发送 `/upgrade`（或 `/upgrade check`）只读检查版本与预检；只有 DSH 已匹配目标 pin 才给聊天确认，跨 DSH 版本改用本机终端。预检通过后，在 Telegram 点击「确认升级」按钮，或在支持的通道发送 `/upgrade run <确认码>` 后，助理会通过独立的用户服务单元执行已确认的升级。默认一体化部署会短暂断连；启用[共享消息入口](notes/shared-im-gateway.md)后，Telegram、企微和 Discord 走同一在线交接路径，任何已启用账号未就绪都不会改走停机升级。目标或当前运行版本变化后须重新确认。只要聊天通道仍可用，升级结案会主动向原聊天或话题报告成功、跳过、失败、回滚或结果未知。自动通知不附升级日志全文。若服务未能恢复，无法立即从聊天通道通知，请在终端查看服务状态和升级日志。通道在线时也可用 `/upgrade status` 查询。
   - **归档恢复与卸载**：使用 `dsh-assistant restore --input <archive.tar.gz>`（可选 `--include-env`、`--force`）从备份恢复并重建 Profile；使用 `dsh-assistant uninstall` 停用并移除用户单元（默认保留 `~/.dsh-assistant` 与 `~/.config/dsh-assistant`，仅同时传入 `--purge --yes` 时一并清理）。
   - **恢复旧备份要配同版本的 checkout**：备份归档不记录助手与 DSH 的版本，`restore` 用**当前 checkout** 的基线重建 Profile。升级之后想回到升级前的备份，必须换回与备份同版本的旧 checkout：
     `DSH_BIN=<旧版 dsh> dsh-assistant --repo <旧版 checkout> restore --input <archive.tar.gz> --home <数据根>`
     （直接用新 checkout 会因 `dsh --version` 与 `deploy/gen-preset.mjs` 的基线不一致而失败。）

   **参数与安装来源**：`--repo` 是全局参数，必须放在子命令之前，例如 `dsh-assistant --repo <checkout> upgrade --maintenance`。宿主 DSH 仅支持 npm 或 pnpm 全局安装；普通 `npm install --prefix <dir>` 或官方源码树不属于支持范围。

---

## 跨基座迁移

**先选助手版本，再核对 DSH。** 稳定包看该 Release 的 `release-manifest.json → dshBaseline`，Git 版本看目标提交的 `deploy/gen-preset.mjs → BASELINE_VERSION`。例如助手 `v2026.12.07.1` 仍用 DSH `0.2.3-alpha.4`，不能按本份源码先换到 `0.3.0-rc.1`。从该稳定包首次迁移，先按上面的步骤更新 CLI。

- **同基座**：跳过全局 DSH 包操作。各 IM 通道可按原流程确认升级；只有配置了共享入口且全部启用的账号就绪，才走在线交接。
- **跨基座**：在服务所在机器用 CLI 预检目标，再安排维护升级。停服后由原包管理器更新唯一一套全局 DSH。回滚只恢复助手文件、Profile 和服务单元，不降级 DSH、不回退会话。若旧助手不兼容，按提示恢复对应的全局 DSH，再执行 `dsh-assistant upgrade --recover`。

### 从 DSH 0.2.3-alpha.4 迁至 0.3.0-rc.1

默认组合未启用实验性 SSH 插件。若自行添加过插件或补丁，升级前检查以下三项：

1. **执行主机**：按[上游改名清单](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/upgrade-guide/v0.2.3-alpha.4/exec-host-rename/guide.zh.md)更新 `environment` 系列包、行 ID 和工具接口。旧的下载设置移入 [`bootstrap`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/upgrade-guide/v0.2.3-alpha.4/exec-host-ssh-bootstrap-settings/guide.zh.md)；未指定 `node` 时插件改为[准备托管 Node](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/upgrade-guide/v0.2.3-alpha.4/exec-host-ssh-node-runtime/guide.zh.md)。**升级和降级后都要重新选择并核对远程主机与目录，再执行任务。** 两版读取不同的[主机选择字段](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/persistence-changes/2026-12-07-workspace-root-change-host.zh.md)，旧选择可能被当作本机。
2. **自定义 Agent**：从 `agent-loop` 行删除 [`config.agents`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/upgrade-guide/v0.2.3-alpha.4/declarative-agent-config/guide.zh.md)，即使是空数组也不能保留。自定义子代理提供方按[新注册契约](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/upgrade-guide/v0.2.3-alpha.4/subagent-continuable-provider/guide.zh.md)迁移；助手内置的角色配置无需删除。
3. **仅试用过 0.3.0-alpha.1 的撤回插件时**：移除[已退役的 rewind 组件](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/upgrade-guide/v0.3.0-alpha.1/client-ui-rewind-removed/guide.zh.md)。RC 能读已有 `origin: rewind` 的子会话，降回 0.2.3-alpha.4 [无法读取这些记录](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/persistence-changes/2026-12-03-session-origin-rewind.zh.md)。

安装器在装配 Profile 前、升级器在停服和改动全局 DSH 前，会检查 `$DSH_HOME/profiles/assistant/package.json` 的 bundle 列表、同目录的 `cordis.patch.yml` 和 `$DSH_HOME/cordis.patch.yml`。若列表包含已退役的 bundle，或按行 ID 叠加后仍直接引用旧执行环境插件、撤回插件或声明 `agent-loop.config.agents`，流程会中止，不自动改写配置。显式 `disabled: true` 的行跳过此项检查。检查不执行 `!!js`，不解析第三方插件源码、会话记录或额外的 `--patch` 文件。仅凭 `--dry-run --check-target` 通过，不能断定自定义插件已经兼容。

---

## 6. 常见问题与排错

- **Telegram 升级反复提示找不到 pnpm 并回滚**：先别在聊天中重复确认。在运行助手的 Linux 用户终端执行：
  ```sh
  command -v pnpm && pnpm --version  # 应为 12 或更高主版本
  dsh-assistant doctor          # 看「运行中单元工具链」及「下次启动单元工具链」
  dsh-assistant channel status
  ```
  一旦当前通道包含修复，先在这个终端执行一次 `dsh-assistant upgrade --maintenance --sync`，让运行中的旧版运维桥和服务单元一起更新。随后在 Telegram 发送 `/upgrade check`，通过后再确认升级。`stable` 取已发布的 GitHub Release，不会因修复合入 `main` 就自动获得；`dev` 跟随 `main`。自管 checkout 应先更新代码，再用 `dsh-assistant --repo <checkout> upgrade --maintenance`。若使用自定义数据根，为命令加上 `--home <数据根>`；若有版本锁定，先核对目标版本，不必反复重试。
- **升级提示已锁定版本**：先用 `dsh-assistant channel status` 确认当前实例；如果不需要保留版本锁，运行 `dsh-assistant unpin`，再用原通道预检。旧版遗留的锁无法与手动锁区分，升级不会替你清掉。自定义实例请给两条命令加上相同的 `--home <数据根>`。
- **DSH 版本不匹配**：首次安装先核对 `command -v dsh` 和 `dsh --version`，按目标 Release 的 `dshBaseline` 或源码的 `BASELINE_VERSION` 选版本。已有实例按[跨基座迁移](#跨基座迁移)处理，不要用重新安装代替升级。
- **无 `systemd --user` 会话**：安装时添加 `--no-systemd`。前台运行或自行托管时，将 `DSH_HOME` 指向安装数据根，并通过启动环境提供实例的 `env` 配置，再运行 `dsh --profile assistant`。升级时的 `--no-systemd` 表示完全不读也不碰 systemd（隔离演练/容器里 `systemctl` 往往连得到宿主机），此时"实例还在跑"由数据根里的 `run/host.pid` 兜底拒绝写入。
- **登出终端后服务停止**：确认已执行 `loginctl enable-linger "$USER"`。
- **维护升级中途退出**：先执行 `dsh-assistant upgrade --recover`，不要删除 `run/upgrade-transaction` 或手工覆盖助手目录。若提示旧助手的 DSH 基座不兼容，先用原包管理器恢复提示的 DSH 版本，再继续恢复。
- **安装提示已使用版本化助手目录**：日常升级请用 `dsh-assistant upgrade --maintenance --sync`，而不是重新运行默认联网安装。已有 `assistant-releases/` 的实例不要把 `repo` 指针或版本目录当作可随意清理的下载缓存。
- **Telegram 卡片缺失**：确认受管服务已读取真实的 `TELEGRAM_BOT_TOKEN`，修改后重启服务。使用占位值的默认 Profile 不会启动 Telegram。
- **企业微信实例已连接但收不到消息**：先检查实例 `allowedUsers`，再检查 `channel-core.config.owners` 是否有同名覆盖；显式空覆盖仍会拒收。连接状态只反映传输。

## 双组合与单包插件

`dsh-assistant install --bundle core` 安装纯 Web 组合；`--bundle full` 是默认全功能组合。脚本模式为 `deploy/install.sh --bundle core --local`。未显式传类型时，已有 core 实例继续使用 core，首次安装默认 full。两种组合都由 runtime 持有同样的守护锁、心跳和看门狗；生产使用 `file:` 快照，`--link` 仅用于开发。

基础层为 `[dsh-base, dsh-web-app, assistant-core-bundle]`，全功能再加 `assistant-bundle`。DSH 不自动激活间接 npm 依赖；基础组合统一声明稳定可选槽位，未安装的包保持 disabled，不导入其模块。独立能力层只启用对应槽位，通道层也启用唯一的 `channel-core`。全功能与单包同时选中不会重复插入行。基础组合依赖闭包不包含通道包。

在仓库根目录、正确实例的 `DSH_HOME` 环境中添加：

```sh
dsh plugin --profile assistant add "file:$PWD/packages/channel-telegram"
dsh plugin --profile assistant add "file:$PWD/packages/channel-wecom"
dsh plugin --profile assistant add "file:$PWD/packages/assistant-tasks"
```

可独立添加 roles、memory、tasks、stt、ops-bridge、channel-core、Telegram、企微与 [Discord](notes/discord-channel.md)；包目录均位于 `packages/`。先有 `assistant-core-bundle` 基础层，再添加能力层。管理单个通道优先启停其插件行；关闭完整组合内的一项能力不能只移除该包的独立 bundle，因为完整组合仍会启用它。运行期启停的前置条件和状态验收见热卸载说明。

安装器递归检查本地 `file:` / `link:` 依赖，循环、包名冲突或源清单缺失会在 Profile 包管理操作前失败。`--link` 按依赖顺序显式连接全部本地包；生产安装仍用快照。升级新鲜度检查从每个父包的实际解析作用域查找子包，能检测多层漏装与陈旧副本。Profile 排序器去除完整组合已提供的重复能力层并保留用户额外 bundle。

本项目保留的插件行可沿用旧实例的 ID 覆盖；上游改名或移除的行见[跨基座迁移](#跨基座迁移)。安装预检会拒绝用户补丁再次 `insert` 保留 ID，需将该段改为普通 ID 覆盖。Profile 内角色设置、入口偏好与实例业务台账保持原路径。升级 checkpoint 与离线回滚仍由 Rust CLI 负责，本次没有扩大业务台账的回滚范围。

## 通道热启停与配置重载

DSH 的运行期插件管理依赖 `hmr` 服务。可在 Harness 插件管理中启停 `channel-telegram` 或 `channel-wecom` 行，以及重载通道配置；企微插件行包含全部启用实例，每个实例按自己的适配器 ID 独立排空。只改配置文件而宿主未执行 HMR reconcile 时不会自动生效；无 HMR 的启动方式需要重启服务。验收应检查运行期插件行和 `/status` 生命周期状态、轮询/连接释放及重装后的收发，不能只看 `dsh plugin add` 返回成功。

停用先拒绝新输入并暂停轮询/回调消费，然后等待已受理消息与终稿。核心 row 可配置等待时间，默认如下（实例 Profile 补丁中的 `config` 是整段覆盖，需保留原有其他核心配置）：

```yaml
- id: channel-core
  config:
    adapterDrainTimeoutMs: 15000
    adapterStopTimeoutMs: 5000
```

正常排空后关闭平台资源并撤销注册，可重启同 ID 通道。排空超时会封口旧活跃会话，平台结果未确认的分段标记为未知，不自动重发；后续 IM 消息创建新会话，旧记录仍可在 Web 查看。宿主中已经执行的工具副作用不会撤销。账本路径及版本不变，仅新增可选 tombstone；旧版本仍能读到 `aborted` 状态，不会因此重放未知投递。

停止超时或清理失败会显示 `quarantined` 并保留该 ID，避免新连接与旧资源争用。此时使用 `dsh-assistant service restart` 恢复；迟到的 stop 返回也不会自动解除隔离。单通道热停用不会停止 Web、其他通道或进程 watchdog。

JavaScript 代码版本更新受 Node.js ESM 缓存影响，仍使用 `dsh-assistant upgrade --maintenance` 完成受管重启。热启停与配置重载不替代升级事务和失败回滚。

## 消息通道会话权限

`/permission` 查询当前会话。旧的单轮临时权限命令不再执行，`temporaryPermissionPresets` 已忽略。旧队列中的此类请求不会按新权限重放；先核对权限，再单独发送任务。

只有部署方显式启用 `channel-core.config.allowSessionFullAccess` 后，已配对的本人才能在自己的独立空闲私聊会话中请求 Full access 并再次确认。修改作用于后续回合，直到主动切回；使用 `/permission workspace-write` 从 Full access 恢复。其他会话的默认值不变。详见[设备配对与配置范围](notes/device-companion.md)。

## 语音转写

原有 `DSH_ASSISTANT_STT_URL` 和 `DSH_ASSISTANT_STT_CMD` 二选一的配置可继续使用。要优先使用宿主转写，需先装配 DSH 的 `speechToText` 服务并配置可用的提供商，再设置 `DSH_ASSISTANT_STT_NATIVE=1`。例如，官方 `@deepseek-ai/dsh-experimental-voice-input-bundle` 包含云端和本地方案。确认音频处理位置后再启用；仅启用 Web 麦克风不会自动开启聊天附件转写。

原生转写接收 16 kHz 单声道 PCM16 WAV。输入格式不同（例如 Ogg）时，可将 `DSH_ASSISTANT_STT_FFMPEG` 指向本机 ffmpeg 可执行文件，由助手先转换。

原生服务未启用、没有可用的提供商或音频格式不适用时，才使用已配置的兼容转写器。开始转写后发生错误不再把音频转交其他提供商；没有转写结果时仍保留原附件。
