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
- Node.js `^24.22.3 || >=26.13.1`、pnpm 12+。私有运行时模式下**无需另装全局 DSH**；助手 CLI 会在实例数据根内安装精确版本的官方 `@deepseek-ai/dsh`，与桌面 AppImage 及全局 npm/pnpm 隔离。旧全局实例可通过 `dsh-assistant legacy inventory` 盘点并按需接管。
- 通过 fnm、nvm 等管理 Node 时，先在安装终端选择对应版本，确保 `node`、`pnpm` 和 CLI 在持久有效的目录。自定义 `PNPM_HOME` 用绝对路径。用户服务不会加载交互式 shell 初始化脚本。
- 仅在编译 CLI 时需要 Rust / Cargo 1.74+。源码基线见 [`deploy/gen-preset.mjs`](../deploy/gen-preset.mjs)。
- 新发布的预览包可能还未满足 pnpm 的 [`minimumReleaseAge`](https://pnpm.io/settings#minimumreleaseage)。遇到此提示请核对包名、版本与锁文件，等到满足时间要求后再安装。无需修改全局策略。

## 从源码安装

在当前仓库根目录运行。当前源码锁定 [DSH 0.4.0-alpha.2](https://github.com/deepseek-ai/deepseek-harness/tree/22f5e5ba5fe4990824a6d5101e75d752763d9ac0)，仍是预发布版。不要用会移动的 `latest` 或 `next` 代替精确版本。安装器会在 `<实例根>/runtimes/<runtimeId>/` 安装精确版本的官方 DSH，核对同一安装树的 `dsh-web-app`、`dsh-base`，在 Profile 内单独安装同版本的 `dsh-im-bundle`，并把用户单元配置为通过 `dsh-assistant run --home <实例根>` 启动（受管实例禁止回退到 `PATH`）。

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

local 包含工作区未提交修改，按快照部署。修改源码后执行 `dsh-assistant upgrade --dry-run --check-target`，再用 `upgrade --prepare` 和 `upgrade --maintenance --plan <planId>`。聊天仅可预检本地来源。切换通道或重新绑定目录后需重新准备。CLI 自身仍需单独更新。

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
- 运行中心跳的 `runtime.webListening` 按宿主 [`webServer.port`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.2/packages/host/webserver/src/index.ts) 采样。未挂载时为 `null`，尚未绑定时为 `false`，绑定端口后为 `true`。实际登录和页面加载需另行核对。
- 先在 DSH 配置模型、工作区和原生权限。只使用 Web 时无需添加机器人。接入 Telegram、企业微信、Discord、飞书 / Lark、QQ 时，按[原生 IM 配置](notes/native-im.md)决定准入、回复与语音策略。
- `doctor` 核对基座、目录、心跳、运行中进程与下次启动单元的工具搜索路径；不登录机器人、不验证端到端收发。工具缺失时分别检查运行进程和单元 PATH。systemd 的环境文件不展开 `$HOME`、`$PATH`；如需覆盖，写完整绝对路径列表。
- `doctor` 与 `health --json` 分列已提交代（`run/active.json`）、运行进程通过 `heartbeat.json` 报告的实际加载证据（代、运行时入口与版本、IM Bundle、助手包摘要及插件状态）、下次启动目标及不一致原因。安装文件相同只能证明磁盘内容一致，运行健康需同时核对新心跳与进程 PID。维护未结束时不沿用旧的版本记录。
- 默认模型按 DSH 当前提供方和原生凭据状态检查。未配置 API 密钥会报错，无法读取状态或需要账号登录时给出提示。已配置不代表模型调用成功。诊断不再通过旧环境变量访问网关。DSH 默认模型与机器人、角色和当前会话实际选择的模型可能不同。
- `--once` 和 `--doctor` 不启动 Web、IM 或定时调度。常驻进程随心跳记录已启用机器人的平台与连接状态。Doctor 只展示来自当前存活锁持有者且未过期的快照。重连、账号冲突和启动失败会提示，旧版本无快照时请查看 DSH Web。连接状态不能证明消息已送达。

## 升级与恢复

已使用受管运行时的实例，参见[服务器升级与旧版本清理手册](notes/assistant-upgrade-and-cleanup.md)，了解如何识别计划编号、执行维护切换、验收服务和清理旧版本。

DSH 原生 IM 和助手共用进程，当前没有可保障收件连续性的跨进程交接协议。**请安排停机窗口。** 原聊天的 DSH 管理员可用 `/upgrade check` 检查同基座维护计划、`/upgrade run <确认码>` 显式确认、`/upgrade cancel` 撤回未确认计划，或 `/upgrade status` 核对状态。跨基座或不可逆迁移请求仅在聊天展示计划并提示本机维护；未明确配置 DSH 原生命令管理员时只提示本机操作。`upgrade --channel-online` 在下载、加锁或停服前拒绝，不自动改走维护模式。服务重启期间可能无法接收新消息。

受管安装在 checkout 外执行两阶段维护（在线准备 + 离线联合切换）：

```sh
dsh-assistant channel status
dsh-assistant upgrade --dry-run --check-target
# 1. 在线准备候选运行时与可移动 Profile（不影响正在运行的服务），返回 planId
dsh-assistant upgrade --prepare
# 2. 确认目标、兼容性结论与维护窗口后执行离线联合切换
dsh-assistant upgrade --maintenance --plan <planId>
```

私有运行时实例的 `--prepare` 默认按已配置的通道取源码。dev 在临时目录拉取 Git 提交，stable 使用发布包。预检与准备之间分支可能更新，需要固定目标时，把预检输出的完整 `target.commit` 传给准备命令。

```sh
dsh-assistant upgrade --dry-run --sync --channel dev
dsh-assistant upgrade --prepare --channel dev --ref <完整提交> --json
```

准备后核对 `assistant.kind`、`assistant.commit`、`targetGenerationId` 和 `runtimeId`。准备阶段不会更新 `channel status`，切换成功后再核对生效提交。私有实例从活动代清单校验 DSH，不需要指定全局 `--dsh-bin`。要使用本地源码时，显式执行 `dsh-assistant --repo <checkout> upgrade --prepare`，不要同时传远端选项。

`--to <tag>` 只选本次受管升级目标。仅显式 `pin` 或安装时的 `--pin` 锁定版本，按需用 `unpin` 解除。

- 终态查看 CLI、日志和 `$DSH_HOME/run/upgrade-result.json`（含 `committed` / `skipped` / `rolled_back` / `failed` / `needs_attention` 及代际信息）。由聊天确认的维护会向原账号、聊天和话题汇报可核对的状态，未知送达回执绝不自动重发；直接在本机发起的操作不会主动发到聊天。
- 事务中断时，保留事务目录和日志。受管实例可由独立恢复单元接手；处理好基座或系统问题后用 `dsh-assistant upgrade --recover` 幂等恢复未完成的维护事务。显式降版请使用 `dsh-assistant upgrade --rollback [--to-generation <genId>]`。
- 空间回收使用 `dsh-assistant gc`（默认只读预览，加 `--apply` 移入可恢复隔离区 `quarantine/`，受保护的活动代、最近可恢复旧代、未决事务与未过期计划不会被清理）。旧全局实例接管前请先运行 `dsh-assistant legacy inventory` 盘点，确认后再执行 `dsh-assistant legacy adopt`。详见[私有运行时设计](design/private-dsh-runtime.md)与[运维 CLI](design/rust-operations-cli.md)。
- CLI 升级与服务升级分开。用同版本源码重新编译 CLI 或在已确认目标发行版时使用 `dsh-assistant self-update --from-release`（存在未决事务或协议不兼容时拒绝替换）。

## 跨基座迁移

从 0.2 或 0.3 系列到 `0.4.0-alpha.2` 属于跨基座变更，不能由聊天确认升级。请先完成旧版未决事务，备份后从本机安排维护。私有运行时模式在 `runtimes/<runtimeId>/` 按内容标识并存新旧官方 DSH，在线准备阶段完成下载与隔离预检，停机窗口内只做离线切换并原子替换 `run/active.json`。数据兼容性按方向分类（`bidirectional` / `reversible` / `irreversible` / `unknown`）；新版接触真实数据前记录可能写入，未知或不可逆迁移禁止自动降级并停在可诊断状态（`needs_attention`）。

检查 Profile 和实例的 `cordis.patch.yml` 及额外 bundle。移除已停用的通道核心、运维桥和旧通道插件引用，不要整份复制原覆盖文件。预检不是任意自定义插件的兼容性证明。自定义执行主机、Agent 或插件还应核对[上游升级指南](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-alpha.2/docs/upgrade-guide)，切换前后重新确认实际执行主机与目录。

### 0.4 停机演练

从 `0.4.0-alpha.1` 到 `0.4.0-alpha.2` 也要按跨版本检查。已是 `im_sessions` v2 的实例跳过 v1 转换。旧附件回执没有执行主机，保留投递状态，补发前需在原工作区重新声明文件。新版附件会记录本机或执行主机 ID，旧程序无法据此限制读取位置。不要将两版投递记录标成可双向读写。

1. 记录旧运行时、Profile 和数据目录。先停机，备份整个实例及外部配置文件，确认能在隔离目录还原。演练副本不要连接生产机器人，不允许两个实例消费同一账号。下面的命令只处理 JSON 存储快照，SQLite 或自定义后端需单独验证。
2. 先运行 `node deploy/migrate-im-sessions.mjs /path/to/snapshot/storages`。工作区 v2 和计划任务 v1、v2 由 DSH 兼容读取，工作区启动时可能重写。工具只报告这些版本，不替上游改写。没有 `im_sessions` 或已经是 v2 时不会生成新文件。
3. 对旧 IM v1，只有能与聊天表核对的单一可写、非话题助手记录可以生成候选文件。运行 `node deploy/migrate-im-sessions.mjs /path/to/snapshot/storages --output /path/to/candidate.json`。确认统计后，只在另一份演练副本中将候选文件放到 `storages/im_sessions.json`。旧话题、多重绑定、投递和重置记录、结果不明的回执需逐项核对。保留旧版及快照，禁止只改版本号、丢弃回执或将话题改投父聊天。
4. 用新版本在隔离副本核对会话列表、角色、工作区、计划任务、记忆可见性、机器人准入与未决通知，再用旧运行时和未改写的整份快照演练恢复。旧版不能直接打开新版写过的数据。仓库内的离线检查可用 `DSH_SOURCE_DIR=/path/to/deepseek-harness node --test deploy/test/dsh-source.test.js`，需要同版本已构建的 DSH 仓库和开发依赖。
5. 只有实际完成维护评审后，才可在本机使用 `dsh-assistant upgrade --prepare --compatibility-evidence /path/to/evidence.json`。JSON 顶层的 `fromDsh`、`toDsh` 必须精确匹配源和目标版本，`evidence` 数组记录无凭据的验证依据。按 [REQUIRED_DATA_DOMAINS](../src/private_runtime/model.rs) 将各域分类直接写作顶层字段。缺项或未知会阻断跨版激活。只有全部域均为 `bidirectional` 才允许接触数据后自动回滚。证据文件是维护者的本地声明，命令不会替你执行数据转换或验证声明的真实性。

#### RC4 话题与投递记录

完整的 `0.3.0-rc.4` JSON 快照可用[专用检查工具](../deploy/migrate-rc4-snapshot.mjs)核对。它针对有角色记录的单一可写绑定、私聊及有明确消息证据的 Telegram 话题。需要保留消息、受理记录、回执、角色、调度、命令偏好与记忆目录的原相对路径。原工作区的路径解析也应保持一致。

```bash
node deploy/migrate-rc4-snapshot.mjs /path/to/rc4-snapshot
node deploy/migrate-rc4-snapshot.mjs /path/to/rc4-snapshot --output-dir /path/to/new-changes
```

第一条只核对并报告数量，第二条在快照外新建私有目录，**只包含发生变化的文件**。把这些文件按相对路径覆盖到另一份完整副本，用新宿主重开核对。命令失败时不要使用输出目录。工具不停止服务、不切换版本。正式操作须停服后从最新冷备重新生成并复核，切勿把在线盘点时的候选文件直接用于切换。

- 仅转换可以从旧聊天、平台消息、发送者、角色、工作区和旧摘要共同确认的入口。保留会话 ID、选择顺序、原消息键和已受理投递键。群话题按父聊天和根消息分开，不能回落到父群。
- 终稿与定时来源按原会话和原触发消息重新绑定。原生回执、事件摘要及待人工核对的定时结果保持原样。未知送达保持未知，不能自动重放。缺失记录、未受理投递、未完成重置、无法归属的回执或冲突的记忆目录需另行核对。
- 对照新旧副本的会话日志、投递去重标记、可见记忆、任务目标和准入范围。旧版恢复要取回同一时点的整份旧实例、外部配置和匹配 CLI。不要将旧宿主指向新版已写入的目录。

### Profile 调整

新制品在 `upgrade --prepare` 时通过[目标宿主的 Bundle 解析器](../deploy/check-profile-bundles.mjs)核对候选 Profile。启用的 Bundle 被跳过时，不生成可激活计划。检查额外插件的 `engines.dsh`、依赖来源以及补丁。可用独立的版本目录保留旧副本，核对新版本后再准备计划。不要通过关闭兼容性检查来保留插件。

如在 Profile 或实例补丁中手动覆盖了 `im-session-commands.config.passthrough`，将其中原本允许的 `model` 换为 `assistant-model`。保留现有的管理员、准入和其他命令设置，原先未开放此命令的入口无需添加。默认组合已更新，Telegram 菜单与 IM 聊天继续使用 `/model`。这样 Web 的[原生模型选择器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.2/packages/client/ui-model-selection/src/client/index.ts)与宿主目录可以同时加载。

装配成功只证明宿主能解析清单和补丁。可在隔离目录用目标 CLI 的 `--profile assistant --dump-config` 对照最终行。官方 `alpha.2` 的 `--dump-config-schema` 对 CUA 运行组及五个内建预设会报告 `unrecognized Loader tree carrier`，仅加载官方 Base 与 Web 也可观察到。Schema 输出不完整，需逐项检查新增诊断。

移除旧 Workflow、Ralph 和预设内嵌的相关行。标准预设由助手按 ID 覆盖一次，用户层若覆盖 `config.plugins` 需要重新对照新快照。标题的 `provider` 和 `model` 改为 `auxiliary-model-session-title.config.model` 下的一对字段。默认 `primary` 沿用对话模型，显式选 `auxiliary` 才使用共享辅助配置。将时间线的 `reportReasoningEffort` 移到 `auxiliary-model-timeline-report.config.reasoningEffort`。翻译如有旧配置，请按[辅助模型指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.2/docs/upgrade-guide/v0.4.0-alpha.1/auxiliary-models/guide.zh.md)迁移。

受管服务默认设置 `DSH_TELEMETRY_DISABLED=1`，Profile 另行关闭官方 Session Log 上传。助手不默认启用跨会话工具、思考过程翻译、额外连接器或 Codex 子代理。桌面 Profile 单独管理。

下列设置由官方组合提供默认值。只有定制过这些配置时才需处理。

- [Node PTC 与 CUA](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.2/docs/upgrade-guide/v0.4.0-alpha.2/ptc-remove-execution-mode/guide.zh.md) 统一使用 `scoped-repl`。从 `ptc-runtime.config` 和 `ui-cua.config.standaloneRunCode.runtime` 移除 `executionMode`、`scriptPersistence`、`replScoped`。旧默认值仍可加载，预检会指出不兼容的显式选项。依赖旧执行模式的程序也要复核。
- [上下文压缩](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.2/docs/upgrade-guide/v0.4.0-alpha.1/compaction-pressure-trigger/guide.zh.md)的触发阈值不再扣除模型输出上限。按模型窗口重新检查 `compaction-basic` 的 `thresholdRatio`、`headroomTokens` 和摘要输出空间。装配检查无法确认模型运行时的压缩效果。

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

- 日常维护先用 `dsh-assistant status` 查看部署和健康，再用 `dsh-assistant upgrade --check` 比较版本。同基座可执行 `dsh-assistant upgrade --prepare --confirm --no-upgrade-dsh`，输入 `yes` 后停服切换。受管实例可用 `upgrade --maintenance --sync` 一次准备并切换，也可分开执行 `upgrade --prepare` 和 `upgrade --maintenance --plan <planId>`。原服务处于运行状态时需要停机窗口。
- `channel status` 显示活动代与 repo 指向。确认是受管链接缺失或指向旧制品时用 `upgrade --repair-repo`。外部链接、自管目录和归属不明的缓存需要先人工核实。不要在 repo 中执行 git pull。
- 旧实例运行 `legacy inventory`、`legacy adopt` 只读盘点，核实来源后执行 `legacy adopt --prepare`。同版接管要求可还原的原生助手 file: 包。执行 `upgrade --maintenance --plan <planId>` 时先停稳并在数据根上级目录创建业务备份，另行妥善保管环境文件、旧单元和全局 DSH。首次接管成功后再单独升级目标版本。
- 已停服的实例切换后保持停止。无用户单元时显式传 `--no-systemd` 并确认无其他写入者。systemd 实例首次启动后运行 `upgrade --verify-start` 核实运行代和心跳。离线实例不能据此宣称已完成运行验收。
- 中断后运行 `upgrade --recover`。检查活动代、回执和 `health`。已提交的事务只补齐链接、通道和结果。遇到 `needs_attention` 时保留事务和数据，核实兼容性后再人工恢复。显式回滚使用 `upgrade --rollback`，不覆盖业务数据。
