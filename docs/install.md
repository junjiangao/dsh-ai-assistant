# 安装与维护

本说明对应当前源码，只有一个 `assistant` Profile。安装前决定数据根和运行用户；确认当前 checkout 或实际下载的发布包已经包含原生 IM 版。**相同的 DSH 版本号不能证明助手包提供相同功能。**

## 从旧版切换

这是一次不兼容切换，不是无感升级。新代码不会读取旧通道的环境变量、设备授权、会话权限、机器人绑定、任务投递记录和待发队列来接管工作。旧文件也不会因为切换代码自动消失。

1. 先用原版本处理未完成的升级事务、任务与待确认投递。停止原实例，另存原版本的备份、版本号、Profile 和配置，妥善保管凭据。不要用新 CLI 恢复旧的在线交接事务。
2. 如曾安装独立消息入口，停用它，移走旧用户单元 `dsh-assistant-im-gateway.service` 并刷新用户管理器。新安装器检测到该单元时会拒绝继续。确认没有别的程序仍在消费同一账号。
3. 推荐在独立数据根重新安装，按需保留原有用户资料，重新核对模板、个人补丁、模型和工作区。`--home` 只更换助手数据根，不能自动隔离同一用户的 systemd 单元、环境文件、全局 DSH 或端口。要同时保留可运行实例，使用独立运行环境及不同机器人。
4. 按[受限机器人配置](notes/native-im.md)重新选择 DSH 准入范围。账号和聊天 ID 不能证明物理设备身份；如果原部署必须认证设备，不要直接启用这些机器人。先使用 Web，重新确认访问边界。

## 运行环境

```sh
node --version
pnpm --version
```

- Linux 普通用户，Bash、Git、GNU tar；常驻部署推荐 `systemd --user`。注销后常驻需要用户管理器支持 lingering。
- Node.js `^24.22.3 || >=26.13.1`、pnpm 12+。私有运行时模式下**无需另装全局 DSH**；助手 CLI 会在实例数据根内安装精确版本的官方 `@deepseek-ai/dsh`，与桌面 AppImage 及全局 npm/pnpm 隔离。
  - **多种 DSH 安装形态支持**：受管实例默认使用私有运行时（`<实例根>/runtimes/<runtimeId>/`）；离线预检与 [`deploy/gen-preset.mjs`](../deploy/gen-preset.mjs) 同时兼容 npm/pnpm 全局安装（自动发现或 `--dsh-bin`）、DSH 源码目录（`DSH_SOURCE_DIR`）与私有运行时（`--runtime-root`）。若终端默认 `dsh` 为桌面 AppImage 包装脚本，因无法定位同树 `dsh-web-app`，工具会给出明确提示引导指定私有运行时、全局包或源码目录。
  - 旧非受管全局实例不再支持旧版全局升级脚本，请通过 `dsh-assistant legacy inventory` 盘点并按需执行 `dsh-assistant legacy adopt --prepare` 接管或重新安装。
- 通过 fnm、nvm 等管理 Node 时，先在安装终端选择对应版本，确保 `node`、`pnpm` 和 CLI 在持久有效的目录。自定义 `PNPM_HOME` 用绝对路径。用户服务不会加载交互式 shell 初始化脚本。
- 仅在编译 CLI 时需要 Rust / Cargo 1.74+。源码基线见 [`deploy/gen-preset.mjs`](../deploy/gen-preset.mjs)。
- 仓库根目录的 [`pnpm-workspace.yaml`](../pnpm-workspace.yaml) 与私有运行时安装器已内置 `minimumReleaseAgeExclude: ["@deepseek-ai/*"]`，官方预发布包无需手工放宽全局 pnpm 策略即可安装。

## 从源码安装

在当前仓库根目录运行。当前源码锁定 [DSH 0.4.1-alpha.1](https://github.com/deepseek-ai/deepseek-harness/tree/c66d0951286d8351e85186dc50d660ae2703ba4c)，仍是预发布版。不要用会移动的 `latest` 或 `next` 代替精确版本。安装器会在 `<实例根>/runtimes/<runtimeId>/` 安装精确版本的官方 DSH，核对同一安装树的 `dsh-web-app`、`dsh-base`，在 Profile 内单独安装同版本的 `dsh-im-bundle`，并把用户单元配置为通过 `dsh-assistant run --home <实例根>` 启动（受管实例禁止回退到 `PATH`）。

```sh
export PATH="$HOME/.local/bin:$PATH"
cargo install --root "$HOME/.local" --path . --locked
dsh-assistant install --local --bundle full
```

`--local` 使用选中源码，不切换分支。Rust CLI 委托 [`deploy/install.sh`](../deploy/install.sh) 准备私有运行时、装配 Profile、初始化实例和写入用户单元。也可在源码根目录执行 `./deploy/install.sh --local`，但日常维护和事务恢复建议使用同版本 CLI。自管源码请保留 checkout；离开仓库后用 `dsh-assistant --repo <checkout> <命令>` 明确路径。

### 受管安装

仅在目标版本已经发布时使用。核对对应 [GitHub Release](https://github.com/junjiangao/dsh-ai-assistant/releases) 的 `release-manifest.json`（助手版本、commit 与 `dshBaseline`），安装同版本 CLI 即可。在 checkout **外**运行 `dsh-assistant install --channel stable`，由 CLI 在实例数据根内准备固定助手制品（`releases/<artifactId>/`）、私有运行时（`runtimes/<runtimeId>/`）与部署代（`deployments/<generationId>/`）。`--channel dev` 跟随 Git 开发分支。旧稳定包按对应 tag 的说明处理。

### 部署来源和更新通道

`dsh-assistant channel status` 分别显示已部署的制品来源和下次更新使用的通道。切换通道只修改实例的 `run/channel.json`，不切换运行版本。三个通道共用准备、维护切换和回滚流程。

| 通道 | 新装 | 已安装实例 | 默认来源 |
| --- | --- | --- | --- |
| stable | `install --channel stable` | `channel set stable` | GitHub Release |
| dev | `install --channel dev` | `channel set dev` | 远端 main |
| local | `install --local` 或 `install --channel local` | `channel set local /绝对路径/源码目录` | 已绑定的本地工作区 |

受管新装使用 `--repo <目录> install` 或 `install --local` 时默认绑定 local，显式指定其他通道时按指定值记录。已有实例需首次绑定，之后可用 `channel set local` 复用路径。工作区必须独立于实例目录。路径失效时停止更新，移动工作区后需要重新绑定。指定 `upgrade --channel dev` 或 `--channel stable` 只覆盖本次选择。

local 包含工作区未提交修改，按快照部署。修改源码后直接运行 `dsh-assistant upgrade`（或先用 `dsh-assistant upgrade --check` 只读预览），会先比对 `Cargo.toml` 版本号按需更新 CLI，再完成准备与停服切换。聊天仅可预检本地来源，不能远程确认。切换通道或重新绑定目录后重新执行升级即可。

### 常用安装选项速查

| 选项 | 用途 |
| --- | --- |
| `--bundle core` | 基础组合含 Web、官方 IM 平台、角色与记忆，不是禁用 IM 的开关 |
| `--bundle full` | 默认组合，另装 Telegram、企业微信、Discord、任务和语音工具 |
| `--home <绝对路径>` | 默认 `~/.dsh-assistant`，或用 `ASSISTANT_HOME`；安装器不沿用外部 DSH 进程的 `DSH_HOME` |
| `--link` | 仅开发时使用当前 checkout 的链接包 |
| `--offline` | 复用受管缓存。Profile 依赖也需预先备好 |
| `--no-systemd` | 不写用户单元。自行托管受管实例时提供对应环境，使用 `dsh-assistant run --home <实例根>` |
| `--local --dry-run` | 从现有 checkout 预览本地安装，避免首次安装自举 |

## 配置与启动

默认数据根 `~/.dsh-assistant` 和配置目录 `~/.config/dsh-assistant` 均为 `0700`。服务读取 [`env`](../deploy/templates/env.example)（`0600`）。用 DSH 配置供应商凭据，也可在环境文件里设置 `DEEPSEEK_API_KEY`。不要提交环境文件或机器人密钥。

```sh
dsh-assistant doctor
dsh-assistant service start
dsh-assistant service status
dsh-assistant health
dsh-assistant web
```

- Web 默认监听 `127.0.0.1:18080`。如需改端口，在环境文件设置 `DSH_ASSISTANT_WEB_PORT` 后重启。远程访问使用受保护的本机端口转发，无须开放公网 Web 监听。`dsh-assistant logs -n 50` 可见启动信息，带 token 的登录链接不可共享。
- 运行中心跳的 `runtime.webListening` 按宿主 [`webServer.port`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/host/webserver/src/index.ts) 采样。未挂载时为 `null`，尚未绑定时为 `false`，绑定端口后为 `true`。实际登录和页面加载需另行核对。
- 先在 DSH 配置模型、工作区和原生权限。只使用 Web 时无需添加机器人。接入 Telegram、企业微信、Discord、飞书 / Lark、QQ 时，按[原生 IM 配置](notes/native-im.md)决定准入、回复与语音策略。
- `doctor` 核对基座、目录、心跳、运行中进程与下次启动单元的工具搜索路径；不登录机器人、不验证端到端收发。工具缺失时分别检查运行进程和单元 PATH。systemd 的环境文件不展开 `$HOME`、`$PATH`；如需覆盖，写完整绝对路径列表。
- `doctor` 与 `health --json` 分列已提交代（`run/active.json`）、运行进程通过 `heartbeat.json` 报告的实际加载证据（代、运行时入口与版本、IM Bundle、助手包摘要及插件状态）、下次启动目标及不一致原因。`health --json` 同时通过 `diagnostics` 明确区分本地 `plugins` 装配/激活故障与外部 `im` 平台连接瞬断。安装文件相同只能证明磁盘内容一致，运行健康需同时核对新心跳与进程 PID。维护未结束时不沿用旧的版本记录。
- 默认模型按 DSH 当前提供方和原生凭据状态检查。未配置 API 密钥会报错，无法读取状态或需要账号登录时给出提示。已配置不代表模型调用成功。诊断不再通过旧环境变量访问网关。DSH 默认模型与机器人、角色和当前会话实际选择的模型可能不同。
- `--once` 和 `--doctor` 不启动 Web、IM 或定时调度。常驻进程随心跳记录已启用机器人的平台与连接状态。Doctor 只展示来自当前存活锁持有者且未过期的快照。重连、账号冲突和启动失败会提示，旧版本无快照时请查看 DSH Web。连接状态不能证明消息已送达。

## 升级与恢复

已使用受管运行时的实例，参见[服务器升级与旧版本清理手册](notes/assistant-upgrade-and-cleanup.md)，了解如何识别计划编号、执行维护切换、验收服务和清理旧版本。

DSH 原生 IM 和助手共用进程，当前没有可保障收件连续性的跨进程交接协议。**请安排停机窗口。** 原聊天的 DSH 管理员可用 `/upgrade check`（或 `/upgrade`）只读检查计划、`/upgrade confirm` 确认执行（支持跨基座升级，本机 `local` 工作区除外）、`/upgrade cancel` 撤回未确认计划，或 `/upgrade status` 核对状态。未明确配置 DSH 原生命令管理员时只提示本机操作。`upgrade --channel-online` 在下载、加锁或停服前拒绝，不自动改走维护模式。服务重启期间可能无法接收新消息。

日常升级只需一条命令（会自动按当前通道完成 CLI 自更新、准备候选运行时与可移动 Profile、停服备份、切换并启动、必需插件激活与 `doctor` 验收；任一步失败自动回滚到升级前快照）：

```sh
# 1. 可选：只读检查当前状态与目标版本
dsh-assistant channel status
dsh-assistant upgrade --check

# 2. 一键升级（按当前通道：stable / dev / local）
dsh-assistant upgrade

# 3. 升级后核对服务、插件激活状态与 IM 通道在线状态
dsh-assistant health
```

按需覆盖本次目标来源（不修改持久化通道）：

```sh
# 临时指定 dev 分支或特定提交
dsh-assistant upgrade --channel dev --ref <完整提交>
# 临时指定稳定版 tag（不创建版本锁）
dsh-assistant upgrade --to <tag>
# 使用指定本地源码目录
dsh-assistant --repo <checkout> upgrade
```

原有两阶段参数（`--prepare`、`--maintenance --plan <planId>`、`--maintenance --sync`）仍保留为隐藏的内部兼容入口，日常运维无需使用。私有实例从活动代清单校验 DSH，不需要指定全局 `--dsh-bin`。仅显式 `pin` 或安装时的 `--pin` 锁定版本，按需用 `unpin` 解除。

- 终态查看 CLI、日志和 `$DSH_HOME/run/upgrade-result.json`（含 `committed` / `skipped` / `rolled_back` / `failed` / `needs_attention` 及代际信息）。由聊天确认的维护会向原账号、聊天和话题汇报可核对的状态，未知送达回执绝不自动重发；直接在本机发起的操作不会主动发到聊天。
- 事务中断时，保留事务目录和日志。受管实例可由独立恢复单元接手；处理好基座或系统问题后用 `dsh-assistant upgrade --recover` 幂等恢复未完成的维护事务。显式降版请使用 `dsh-assistant upgrade --rollback [--to-generation <genId>]`。

### IM 升级与服务环境

`/upgrade` 先发送说明，收到原生投递确认后才开放操作。卡片缺失时可在原聊天发送 `/upgrade confirm`。未收到说明时先查 `/upgrade status`，过期或无可用计划时重新预检。终态送达不明时不自动重发。

主服务读取安装时配置的环境文件，默认是 `~/.config/dsh-assistant/env`。PATH 整项覆盖，需要写完整绝对路径，保留 Node、pnpm、CLI 及系统工具目录。修改后重启主服务。IM 维护单元只转发所需的路径等变量，不加载整份环境文件。外部工具的登录凭据和非交互认证须单独核实。

CLI 0.2.4（在 0.2.3 上补齐本次自更新重入，避免 `dev`/`local` 通道因同版跳过更新）及 0.2.3 从源码更新自身时按 PATH、`CARGO_HOME/bin`、`~/.cargo/bin` 查找 Cargo 和 rustc。旧 CLI 缺 Cargo 时，先在可用工具链的终端按当前来源执行 `dsh-assistant upgrade`。需要单独过渡时使用 `dsh-assistant self-update --from-source --repo-url <仓库地址> --ref <分支>`，核对版本后重新预检。0.1.0 缺少该命令，须按安装流程接管。

正常切换会同步主单元、维护门禁、恢复单元和启动覆盖项，保留 env、独立用户 drop-in 和原启用状态。手工修改放在独立 drop-in 中。若受管文件归属不明，先备份并核对差异。恢复失败时保留事务目录，处理冲突后再运行 `upgrade --recover`。回滚恢复已记录的服务配置，CLI 二进制单独维护。
- 空间回收使用 `dsh-assistant gc`（默认只读预览，加 `--apply` 移入可恢复隔离区 `quarantine/`，受保护的活动代、最近可恢复旧代、未决事务与未过期计划不会被清理）。旧全局实例接管前请先运行 `dsh-assistant legacy inventory` 盘点，确认后再执行 `dsh-assistant legacy adopt`。详见[私有运行时设计](design/private-dsh-runtime.md)与[运维 CLI](design/rust-operations-cli.md)。
- 升级默认采用 CLI-first 流程：执行 `dsh-assistant upgrade` 时会先按当前通道（`stable` / `dev` / `local`）比对并更新 CLI（通过 Release 或 `Cargo.toml` 版本号），再由新版 CLI 接管后续准备、切换与验收。也可手动执行 `dsh-assistant self-update [--from-release|--from-source]` 单独更新 CLI。旧的非受管全局升级脚本（`deploy/upgrade.sh` / `deploy/upgrade-lib.mjs`）已退场。源码保留 `deploy/upgrade.sh` 供 CLI 0.2.1 自更新前识别目录，直接调用该文件会退出，不执行升级。

## 跨基座迁移

私有运行时模式在 `runtimes/<runtimeId>/` 按内容标识并存新旧官方 DSH：在线准备阶段完成下载、依赖安装与候选 Profile 隔离预检；停机窗口内完成备份、切换并原子替换 `run/active.json`；随后启动新服务并校验运行代、插件激活门控（`failed` 始终阻断，核心必需插件缺失或未 `loaded` 阻断，无关可选插件 `pending` 记录诊断而不误阻断）与 `doctor` 复验。若启动或验收失败，自动隔离失败候选、恢复旧 Profile 与原服务状态。`stable` / `dev` 通道支持在 IM 管理员聊天中通过 `/upgrade` + `/upgrade confirm` 确认跨基座升级（`local` 本地工作区仅限本机终端执行）。

### 跨存储代际策略

| 兼容分类 | 场景示例 | 允许激活 | 行为说明 |
| --- | --- | --- | --- |
| `bidirectional` | 同存储代际（如 `0.4.x ↔ 0.4.x`） | 是 | 正常前进升级与显式 `--rollback` 回退 |
| `forward_only` | 跨存储代际向前升级（如 `0.3.x → 0.4.x`） | 是 | 允许向前切换；升级后不可直接在线回退到旧代 |
| `incompatible_downgrade` | 跨存储代际降级（如 `0.4.x → 0.3.x`） | 否 | 准备、切换与 IM 确认阶段均拦截，需使用停服离线备份配合 `dsh-assistant restore` 恢复 |

检查 Profile 和实例的 `cordis.patch.yml` 及额外 bundle。移除已停用的通道核心、运维桥和旧通道插件引用，不要整份复制原覆盖文件。若第三方插件的 `engines.dsh` 不兼容目标版本，准备阶段会在停服前拦截并提示。自定义执行主机、Agent 或插件还应核对[上游升级指南](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.1-alpha.1/docs/upgrade-guide)，切换前后重新确认实际执行主机与目录。

### `im_sessions` 手动迁移与离线演练

`deploy/migrate-rc4-snapshot.mjs` 与 `deploy/migrate-im-sessions.mjs` 已从默认升级热路径退场，保留为独立的手动一次性运维工具。升级到 DSH `>= 0.4.0` 时，若实例仍存在旧 v1 `storages/im_sessions.json`，`dsh-assistant upgrade` 会在切换前阻断并给出明确指引：既可在新数据根重新安装，也可停服后先在冷备副本上手工运行迁移脚本（只读检查或输出到快照外目录，不直接改写原快照）：

```bash
# 完整 0.3.0-rc.4 实例快照（含角色、Telegram 话题、投递与定时来源）
node deploy/migrate-rc4-snapshot.mjs /path/to/rc4-snapshot
node deploy/migrate-rc4-snapshot.mjs /path/to/rc4-snapshot --output-dir /path/to/new-changes

# 仅含基础 storages 的精简快照
node deploy/migrate-im-sessions.mjs /path/to/snapshot/storages
node deploy/migrate-im-sessions.mjs /path/to/snapshot/storages --output /path/to/candidate.json
```

演练副本不要连接生产机器人，不允许两个实例消费同一账号。仓库内的离线检查可用 `DSH_SOURCE_DIR=/path/to/deepseek-harness node --test deploy/test/dsh-source.test.js`。

### 0.4.1-alpha.1 升级说明

本版将基线、`dsh-im-bundle`、`dsh-im` 和 `dsh-session-title-llm` 对齐 DSH `0.4.1-alpha.1`，直接依赖同步 IM Core `5.1.1-alpha.1`、Schemastery `3.21.1-alpha.1`，锁文件解析 Cordis `4.3.1-alpha.1`。两代 CLI 的 Node 范围均为 `^24.22.3 || >=26.13.1`。

- **模式与角色。** Web 默认和受管 PTC 配置使用 `ptc`，上游 `standard` 作为 legacy 定义保留，历史会话按宿主规则恢复。角色配置中的 `preset`、`presetLocked` 兼容读取但已退役，不参与新建、切换或接回；部署配置与已有用户角色表不会被批量改写，升级后编辑角色仍可回退到原配置。Web 角色编辑器已移除预设与锁定控件，新建角色不再保存预设字段。旧角色锁定 standard 的实例仍可续聊旧会话，`/new` 按机器人当前配置创建，`/resume` 按原作用域接回旧 ID。
- **IM 预设与新会话。** `/preset` 始终报告当前实际模式，仅当宿主传统模式开关开启且候选超过一个时允许在空闲未开始首轮的会话切换；候选只含 `ptc` 与 `legacyIds` 标记的真实可用预设，排除损坏、别名、隐藏和自定义模式。无参数 `/new`、`/clear` 和显式启用的闲置换新按入口当前配置新建，不再继承旧会话挂载模式；忙碌会话拒绝手动换新，失败保留旧绑定。`sessionIdleTimeoutMs` 默认改为 `0`（不回填实例配置），显式正值（如六小时）才启用原空闲换新策略。
- **提问与审批。** 受管 PTC 的 `tool-ask-user` 使用原生 timed/60 秒；普通问题超时进入 continued 后，原入口卡片按钮与 `/answer` 共用宿主回答路径且只接受一次，失效时明确反馈；缺少可核实卡片键时提示改用原入口命令。审批卡标题仍为“DSH 审批”，保留原因和工具名，文案改为“批准本次请求涉及的全部调用”；审批不接受迟答，普通问题 60 秒设置不影响审批。
- **预检与机器人迁移（Q9.1）。** 升级准备报告 `prepare-report.json` 包含只读 `botPresetMigration` 列表（不写入事务计划 `plan.json`），列出待从 standard 迁到 ptc 的机器人及跳过项；也可运行 `node deploy/profile-preflight.mjs --preset-migration-preview <实例根>`。该列表只读，不改变升级步骤，也不作为升级门禁：预览不可用本身不阻断程序升级，升级结果也不新增迁移字段。程序升级事务提交并确认健康后，迁移机器人配置是另行授权的一次独立操作，升级流程和启动都不自动执行，也不得直接改写 `storages/im_connector.json`。迁移与逆向恢复只走目标 DSH 公开的原生 `ImConnector` 接口（`list`/`get`/`update`）：默认直接在当前进程内挂载原生 `Storage`/`StorageDomain`/`ImConnector`（不注册平台插件、不启动或重连真实机器人、禁读禁写凭据存储），`--connector <模块>` 仅作可选注入钩子；正式写入/恢复前检查 `run/host.pid`，daemon 存活时拒绝并发写。独立迁移先通过原生 `list` 生成含 `beforeUpdatedAt` 的只读预览，授权后正式命令必须用 `--expect <授权预览文件>` 绑定该预览（预检的只读机器人列表不代替授权快照）；先备份原生记录快照（`0600`，不覆盖已有备份），写入前重新核对 botId、身份、原值与变更依据，新增或已被用户修改的机器人跳过；写前把意图记入 `run/bot-preset-migration.json`，写后回读确认，逐项报告写入结果，结果未知不标记 confirmed 并留待核对，部分成功不重复覆盖已确认项；上次中断留下的 `writing`/`unknown`/`reverting`/`revert-unknown` 记录只经原生 `get()` 回读核对并报告，不误认不重放。`--revert` 只撤销仍可证明是本次写入的字段，存在后续修改时保留并报告，不整库覆盖、不自动回滚程序。部分机器人迁移失败不触发程序回滚，程序同代回滚也不会撤销已写入的机器人配置；没有迁移授权时不写机器人配置，新旧机器人和机器人之间可保持不同模式。
- **旧 CLI 与发布布局。** 保留 `deploy/release-profile-inputs.json`、现有公私有补丁数组、两个 `generated/preset-standard.patch.yml` 兼容文件名及其来源声明校验；旧 CLI 自更新先校验源码发布输入，再切换程序，因此新包保持固定路径，缺失生成预设或生成器时准备阶段直接失败而不是跳过检查。

### Profile 调整

新制品在 `upgrade --prepare` 时通过[目标宿主的 Bundle 解析器](../deploy/check-profile-bundles.mjs)核对候选 Profile。启用的 Bundle 被跳过时，不生成可激活计划。检查额外插件的 `engines.dsh`、依赖来源以及补丁。可用独立的版本目录保留旧副本，核对新版本后再准备计划。不要通过关闭兼容性检查来保留插件。

如在 Profile 或实例补丁中手动覆盖了 `im-session-commands.config.passthrough`，将其中原本允许的 `model` 换为 `assistant-model`。保留现有的管理员、准入和其他命令设置，原先未开放此命令的入口无需添加。默认组合已更新，Telegram 菜单与 IM 聊天继续使用 `/model`。这样 Web 的[原生模型选择器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/client/ui-model-selection/src/client/index.ts)与宿主目录可以同时加载。

装配成功只证明宿主能解析清单和补丁。可在隔离目录用目标 CLI 的 `--profile assistant --dump-config` 对照最终行。官方 `alpha.2` 的 `--dump-config-schema` 对 CUA 运行组及五个内建预设会报告 `unrecognized Loader tree carrier`，仅加载官方 Base 与 Web 也可观察到。Schema 输出不完整，需逐项检查新增诊断。

移除旧 Workflow、Ralph 和预设内嵌的相关行。受管 PTC 预设由助手以 `preset-ptc` 按 ID 覆盖一次，沿用上游 persona、PTC 注册器、tool-cua 和插件管理条件，唯一受管差异是 `tool-ask-user` 的 timed/60 秒配置；上游 standard 作为兼容模式保留。`generated/preset-standard.patch.yml` 保留旧文件名作为旧 CLI 的发布兼容路径，文件头声明来源为 `presets/ptc.patch.yml`，内容只覆盖 `preset-ptc`。用户层若覆盖 `config.plugins` 需要重新对照新快照；无 `name` 的陈旧 `preset-cordis` 覆盖行会在预检中阻断，显式带 `name` 的同名自定义预设不按插件列表特征误阻断。标题的 `provider` 和 `model` 改为 `auxiliary-model-session-title.config.model` 下的一对字段。默认 `primary` 沿用对话模型，显式选 `auxiliary` 才使用共享辅助配置。将时间线的 `reportReasoningEffort` 移到 `auxiliary-model-timeline-report.config.reasoningEffort`。翻译如有旧配置，请按[辅助模型指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/docs/upgrade-guide/v0.4.0-alpha.1/auxiliary-models/guide.zh.md)迁移。

受管服务默认设置 `DSH_TELEMETRY_DISABLED=1`，Profile 另行关闭官方 Session Log 上传。助手不默认启用跨会话工具、思考过程翻译、额外连接器或 Codex 子代理。桌面 Profile 单独管理。

下列设置由官方组合提供默认值。只有定制过这些配置时才需处理。

- [Node PTC 与 CUA](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/docs/upgrade-guide/v0.4.0-alpha.2/ptc-remove-execution-mode/guide.zh.md) 统一使用 `scoped-repl`。从 `ptc-runtime.config` 和 `ui-cua.config.standaloneRunCode.runtime` 移除 `executionMode`、`scriptPersistence`、`replScoped`。旧默认值仍可加载，预检会指出不兼容的显式选项。依赖旧执行模式的程序也要复核。
- [上下文压缩](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/docs/upgrade-guide/v0.4.0-alpha.1/compaction-pressure-trigger/guide.zh.md)的触发阈值不再扣除模型输出上限。按模型窗口重新检查 `compaction-basic` 的 `thresholdRatio`、`headroomTokens` 和摘要输出空间。装配检查无法确认模型运行时的压缩效果。

若旧 Profile 曾选用 `@deepseek-ai/dsh-cua-bundle`，请先备份 `package.json` 和 `cordis.patch.yml`，再确认是否继续启用电脑操作。从 RC2 起，[加载 Profile 时会迁移旧选项](archive/dsh-api-contract.md#25-030-rc2-再适配)，配置转储也可能写回原文件。只读演练请使用独立副本。

## 备份与恢复

停止实例和相同数据根的其他操作，在数据根外已存在的目录创建备份：

```sh
dsh-assistant service stop
dsh-assistant backup --output "$HOME/assistant-backup.tar.gz"
dsh-assistant service start
```

归档包含可能带凭据的 DSH 存储、会话、身份与工作区、助手业务记录及 `backup-meta.json`（部署清单与版本来源）；默认不含外部 `env` 与可重建的私有运行时缓存，需要时可分别显式指定 `--include-env` 或 `--offline-bundle`。不归档旧 `channels/`、`devices/`、`im-gateway/`、代码缓存或运行锁。

使用同版本 checkout 和匹配的运行时，在停止且独立的目标环境执行 `dsh-assistant --repo <checkout> restore --input <归档> --home <目标目录>`。恢复 Profile 后先核对实际路径、凭据、定时任务和机器人归属，确认没有另一个实例消费相同账号，再启用服务。卸载时 `dsh-assistant uninstall` 默认仅注销服务，传 `--remove-runtimes` 另行移除私有程序，仅同时传 `--purge --yes` 才删除用户数据。更多细节见[备份与恢复演练](design/rust-operations-cli.md#备份与恢复演练)。

## 受管维护和旧版接管

使用与本仓库同步的 CLI。以下命令以默认数据根为例，自定义实例对每条命令追加同一个 `--home <目录>`。

- 日常升级直接运行 `dsh-assistant upgrade`（或先用 `dsh-assistant upgrade --check` 只读检查更新），完成后用 `dsh-assistant health` 核对服务、插件激活状态与各 IM 通道在线状态。内部兼容参数（`--prepare`、`--plan`、`--maintenance`、`--sync`）仍保留但不作为日常入口。原服务处于运行状态时需要短暂维护窗口。
- 如需在 IM 中执行 `/upgrade` / `/upgrade confirm`，在 `~/.dsh-assistant/profiles/assistant/cordis.patch.yml` 的 `im-session-commands.config` 中显式配置 `allow: admins` 与 `admins`（注意纯数字 ID 须加引号，建议写成 `"<bot>|<senderId>"` 且覆盖所有需要用斜杠命令的机器人，并完整保留 `passthrough` 列表）。
- `channel status` 显示活动代与 repo 指向。确认是受管链接缺失或指向旧制品时用 `upgrade --repair-repo`。外部链接、自管目录和归属不明的缓存需要先人工核实。不要在 repo 中执行 git pull。
- 旧实例运行 `legacy inventory`、`legacy adopt` 只读盘点，核实来源后执行 `legacy adopt --prepare`。同版接管要求可还原的原生助手 file: 包。执行 `upgrade --maintenance --plan <planId>` 时先停稳并在数据根上级目录创建业务备份，另行妥善保管环境文件、旧单元和全局 DSH。首次接管成功后再单独升级目标版本。
- 已停服的实例切换后保持停止。无用户单元时显式传 `--no-systemd` 并确认无其他写入者。systemd 实例首次启动后运行 `upgrade --verify-start` 核实运行代和心跳。离线实例不能据此宣称已完成运行验收。
- 中断后运行 `upgrade --recover`。检查活动代、回执和 `health`。已提交的事务只补齐链接、通道和结果。遇到 `needs_attention` 时保留事务和数据，核实兼容性后再人工恢复。显式回滚使用 `upgrade --rollback`，不覆盖业务数据。
