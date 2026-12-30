# Rust 运维 CLI

`dsh-assistant` 是本项目的 Linux 运维入口。参考 Hermes Agent 把升级、服务管理和备份放在同一个 CLI 的做法。
DSH 继续提供模型运行、会话、调度和 Cordis 插件宿主，现有 JavaScript 插件继续使用 DSH 接口。

| 命令 | 当前职责 |
| --- | --- |
| `run --home <dir> [--candidate-txn <id>]` | 统一受管启动入口：核验实例、`run/active.json`（或本次事务授权的候选代）、私有运行时入口与 Profile 后，在 Linux 上 `exec` 移交给同进程官方 DSH（`--profile assistant`）。受管实例拒绝回退到 `PATH` 或冲突的 `DSH_BIN`/`--dsh-bin`，且发现未决切换事务时执行启动门控。 |
| `install`、`doctor` | 准备私有 DSH 运行时（`runtimes/<runtimeId>/`）、固定助手制品（`releases/<artifactId>/`）、部署清单（`deployments/<generationId>/manifest.json`）与 `assistant` Profile，首次成功后原子写入 `run/active.json`；`doctor` 复用同一运行时解析器，核对 `heartbeat.json` 新鲜度、实际运行证据（`runtime` 字段）及单元有效路径。 |
| `upgrade` | 一键维护升级入口（CLI-first：先按当前通道对比 Release 或 `Cargo.toml` 版本并自动更新重入 CLI，再在线准备候选运行时与可移动 Profile、校验跨存储代际兼容性、停服备份并原子提交 `run/active.json`，校验运行证据与必需插件激活状态；失败自动回滚 Profile 与原服务状态）。支持 `--check` / `--dry-run --check-target`、`--recover`（按断点幂等恢复）与 `--rollback [--to-generation <genId>]`；原 `--prepare`、`--maintenance`、`--plan`、`--sync` 收敛为隐藏的内部兼容参数。检测到旧 v1 `im_sessions.json` 时阻断并提示手动迁移或重装。终态原子写入 `$DSH_HOME/run/upgrade-result.json`。 |
| `legacy inventory\|adopt [--json]` | 只读盘点共存的全局/桌面/源码 DSH 安装与旧实例状态（`inventory`），或在核对来源与重建旧组合后受控接管为私有运行时（`adopt`）。 |
| `gc [--apply] [--purge-quarantine] [--json]` | 基于清单、未决事务、未过期计划与保留标记计算引用，默认只读预览；`--apply` 移入可恢复隔离目录 `quarantine/<gcId>/`，绝不清理活动代或最近可恢复旧代。 |
| `channel [status\|set <stable\|dev\|local>]` | 查看或切换更新通道（持久化在 `$DSH_HOME/run/channel.json`）；支持 `stable`（GitHub Release 稳定版压缩包）、`dev`（追踪远端 `main` 分支）与 `local`（绑定独立本地源码工作区，`channel set local [/绝对路径/源码目录]`）。 |
| `pin [<版本>\|--current]` / `unpin` | 锁定或解除当前实例版本锁定；默认不锁定。仅 `pin` 或安装时显式 `--pin` 写入版本锁；`upgrade --to <版本>` 只选择本次目标，不创建、替换或解除版本锁。 |
| `self-update` | 更新 `~/.local/bin/dsh-assistant`（支持 `--from-release` 与 `--from-source`），校验 `--version` 后原子替换，在存在未决维护事务时拒绝替换。 |
| `service status\|start\|stop\|restart\|enable\|disable` | 操作 `dsh-assistant.service` 的 systemd 用户单元。 |
| `health [--home <dir>] [--json]` | 聚合 `systemctl --user show`、`run/heartbeat.json`（含顶层 `runtime` 实际加载证据、`plugins` 状态及 `adapters.im` 在线状态）、`run/host.pid`、回环监听（`ss -lntpH`）与单元有效 `PATH`；`--json` 附加 `deployment` 与结构化 `diagnostics`（区分本地 `plugins` 装配故障与外部 `im` 平台连接状态），输出 `healthy` / `degraded` / `down`。 |
| `logs [-f] [-n <N>] [--since <time>] [--priority <lvl>]` | 包装 `journalctl --user -u dsh-assistant.service`（非 `-f` 模式默认 `-n 100 --no-pager`，支持透传额外 journalctl 参数）。 |
| `web` | 启动用户单元，从本次启动日志取得登录地址并调用本机浏览器。 |
| `backup --output <路径> [--offline-bundle] [--include-env]` | Rust 管理人可读的命令入口、运行锁、部署清单/锁摘要元数据（`backup-meta.json`）、归档范围和原子发布，调用 GNU tar 生成 gzip 归档；默认区分用户数据与可重建程序缓存，传 `--offline-bundle` 时另行包含完整离线制品。 |
| `restore --input <归档>` | 校验归档无路径穿越、持有目标 `host.pid` 锁、核对目标环境与匹配运行时，离线还原 `data/` 与 Profile（按需恢复 `0600` 的 `config/env`），跨主机时提示核对绝对路径、工作区与账号归属且不自动启动。 |
| `uninstall [--home <dir>] [--remove-runtimes] [--purge --yes]` | 区分注销服务、移除私有程序（`--remove-runtimes`）与删除用户数据（`--purge --yes`）；未决事务期间拒绝删除恢复材料，默认保留共享工具与桌面安装。 |

安装、升级和诊断会依次查找 `--repo`、`DSH_ASSISTANT_REPO`、当前目录及其上级和数据根下的 `repo`。首次安装可建立该缓存，升级和诊断使用已找到的 checkout。安装来源和选项见[安装指南](../install.md)。
服务管理、Web 和离线备份可独立运行。部署和备份命令的数据根优先取 `--home`，其次是 `ASSISTANT_HOME`，默认是 `~/.dsh-assistant`。

Rust 的 `install` 和 `upgrade` 只接受单个非空 `--home`。实际安装从准备缓存到记录版本都持有实例升级锁，锁内再次核对原生写入者和未决事务。没有本地源码时，`install --help` 只显示简要用法，`install --dry-run` 不下载仓库。直接运行 Shell 脚本没有这段全程互斥。已有交接或升级待处理时，`upgrade --dry-run --check-target` 不给出可执行维护计划，先在本机核对。

## 升级探测与私有运行时兼容

受管实例完全运行在私有运行时（`<实例根>/runtimes/<runtimeId>/`）之上，旧版全局升级脚本（`deploy/upgrade.sh` 与 `deploy/upgrade-lib.mjs`）已彻底退场。未受管旧全局实例执行 `dsh-assistant upgrade` 时会明确拒绝并引导先通过 `dsh-assistant legacy inventory` 盘点，再执行 `dsh-assistant legacy adopt --prepare` 接管或重新安装。

多种 DSH 安装形态的兼容边界：
- **私有运行时（默认）**：受管实例从 `run/active.json` 解析精确运行时目录与 `bin.dsh` 入口，禁止回退到 `PATH`。
- **npm / pnpm 全局安装**：仅用于 `legacy inventory` / `legacy adopt` 及离线 `gen-preset.mjs`（支持 pnpm 10/11/12 shim 与 npm 全局符号链接同树解析）。
- **DSH 源码目录**：开发验证可通过 `DSH_SOURCE_DIR` 或 `--dsh-bin` 定位同树 `dsh-web-app` 与 `dsh-base`。
- **桌面 AppImage 包装脚本**：不提供同树 `dsh-web-app`，预检或预设生成命中时会输出明确的可操作提示。

`--dry-run --check-target`（或 `--check`）仅做只读预检，不建事务、不写 `upgrade-result.json`、不执行包管理器，返回可序列化的 `target-plan` v1：包含目标来源（Release 标签 + SHA-256 或 Git 完整提交）、当前与目标 DSH 版本、跨存储代际兼容性（`bidirectional` / `forward_only` / `incompatible_downgrade` 及 `allowsActivation`）、是否跨基座与停机要求。跨存储代际降级（如 `0.4.x → 0.3.x`，`allowsActivation: false`）在计划、准备、切换与 IM 确认阶段均会被拦截，须通过停服离线备份配合 `dsh-assistant restore` 恢复。

正式升级按当前通道（`stable` / `dev` / `local`）在线准备独立候选运行时与可移动 Profile，核对 Node.js（对齐 DSH `engines.node`）与 pnpm >= 12，预检通过后再进入短暂停机窗口：停稳旧进程、保存旧 Profile 快照与备份、切换就位并启动候选、核验运行代心跳与必需插件激活状态（`failed` 始终阻断，必需插件缺失或未 `loaded` 阻断，无关可选插件 `pending` 记录诊断而不误阻断），最后原子提交 `run/active.json`。任一步失败自动离线回滚旧 Profile 并恢复原服务状态。

升级前检测到旧 v1 `storages/im_sessions.json` 且目标 DSH `>= 0.4.0` 时，默认升级热路径不再自动执行迁移脚本，而是阻断切换并提示使用独立手动工具（`node deploy/migrate-rc4-snapshot.mjs` / `node deploy/migrate-im-sessions.mjs`）或在新数据根重新安装。

### 机器人预设迁移（Q9.1，权限分离）

机器人 `dispatch.agentPreset` 从 `standard` 到 `ptc` 的迁移严格与程序升级事务分离。升级预检（Rust `upgrade --prepare` 的 `prepare-report.json` 与 `node deploy/profile-preflight.mjs --preset-migration-preview <实例根>`）只读列出受影响的机器人与跳过项；该列表不写入事务计划 `plan.json`、不是升级门禁，预览不可用本身不阻断程序升级，不新增升级步骤或持久化迁移审查字段。程序升级未提交、未健康验收或未获单独授权时，不写入任何机器人配置。

获得单独授权后，直接运行 `node deploy/migrate-bot-presets.mjs <实例根> --apply --expect <授权预览文件> [--runtime-root <目录>] [--backup <文件>] [--only <botId>]`。默认直接在当前进程内挂载目标 DSH 原生 `Storage`/`StorageDomain`/`ImConnector`（不注册平台插件、不启动或重连真实机器人、禁读禁写凭据存储、不直接读写 `storages/im_connector.json`），`--connector <模块>` 仅作可选注入钩子（供测试或 daemon 内部维护入口使用）。正式写入/恢复前会检查 `run/host.pid`：daemon 存活时拒绝并发写，须先停服或在单进程维护入口注入。独立迁移先通过原生 `list` 生成含 `beforeUpdatedAt` 的只读预览，正式命令必须用 `--expect` 绑定授权预览（不能省略）。脚本先通过原生 `list` 生成不含密钥的快照备份（`0600`，不覆盖已有备份），逐机器人重新核对 botId、身份、原值与 `updatedAt`，跳过期间被用户修改或在授权预览之外新增的记录，写前记录意图，写入后回读并更新 `run/bot-preset-migration.json` 记录（`from`/`to`、`beforeUpdatedAt`/`afterUpdatedAt`、`confirmed`），不覆盖成功项。上次中断留下的 `writing`/`unknown`/`reverting`/`revert-unknown` 记录只经原生 `get()` 回读核对并报告，不误认 `confirmed`、不自动重放。程序同代回滚只恢复程序、不撤销原生机器人写入；迁移结果与程序升级结果分别报告。部分迁移失败不触发程序回滚。需要逆向恢复时，`--revert --expect <授权预览文件>` 只恢复可证明仍是本次写入的 `dispatch.agentPreset`（当前值为 `ptc` 且 `updatedAt` 仍匹配，未确认、中断待核对或已撤销记录不适用）；存在后续用户修改时保留并报告，不整库覆盖。该记录同时供 IM 路由识别可证明的单字段迁移差异：旧 standard 会话保持原绑定，`/new` 按机器人当前配置新建，不放宽其他来源、工作区或权限校验。

Linux 用户单元安装另提供一次性事务恢复：受管实例写入请求日志后、任何停服和切换前，排队 `dsh-assistant-reconcile.service`。它在独立 cgroup 等待同一把 `flock`（包括尚在执行的子进程），正常结束不重复动作；worker 意外退出才接手未完成的事务。用户管理器启动时，`dsh-assistant-reconcile-boot.service` 只在事务目录非空时排队一次，不启用 linger、不循环重试、不重置 systemd 启动限流。无 systemd 部署继续使用手动 `dsh-assistant upgrade --recover`。

**Release 装配输入。** [正式打包器](../../deploy/build-release.mjs)从已打好的归档读取[固定文件集](../../deploy/release-profile-inputs.json)，在 `release-manifest.json` 增加 `profileInputs.files`。它覆盖安装与装配脚本（`install.sh`、`gen-preset.mjs`、`profile-bundles.mjs`、`profile-preflight.mjs`、`runtime-utils.mjs`、`local-packages.mjs`）、核心及完整 Bundle 的清单和补丁、助手启动和原生 IM 插件声明及入口（已移除退场的 `upgrade.sh`、`upgrade-lib.mjs` 与手动迁移脚本）。Rust 先核对整包 SHA-256，再按清单查验解包文件和声明。0.4.1-alpha.1 起 `packages/assistant-core-bundle/generated/preset-standard.patch.yml` 与 full 同名产物保留为旧 CLI 的固定路径，文件头声明上游 `presets/ptc.patch.yml`，内容只覆盖 `preset-ptc`；核心补丁数组、full 槽位补丁与 `deploy/release-profile-inputs.json` 不删除、不改名。缺失生成快照或生成器时，构建、Rust 私有运行时校验与准备阶段均直接失败，不跳过预设检查；安装器复用运行时同样执行 `gen-preset.mjs --check --runtime-root`。

对由正常安装器生成、已装好依赖的标准 `file:` Profile，可用 `node deploy/profile-preflight.mjs --measure-managed <实例根> <候选源码目录>` 只读核对。它验证实际装配顺序、准确的 IM Bundle 和已安装插件入口，并为 Profile 清单、两层用户覆盖和选定的装配文件输出摘要，不输出配置正文。

启动门控保存在独立 drop-in，受保护切换未完成时，默认启动任务不能抢跑半安装的 Profile。升级期间临时要求停止请用 `dsh-assistant service stop`。升级事务进入最终状态（`committed` / `rolled_back` / `failed` / `skipped` / `needs_attention`）时，CLI 原子写入 `$DSH_HOME/run/upgrade-result.json`（权限 `0600`），严格区分 `fromAppCommit`、`toAppCommit` 与 `effectiveAppCommit`（没有可靠来源时写 `null`，绝不拿当前 repo HEAD 冒充 Profile 版本），并先原子落盘结果再清理事务目录。

### IM 与升级的边界

DSH 的 [im-session-commands](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im-session-commands/src/commands.ts) 负责命令准入与重复消息回执。[维护命令](../../packages/assistant-startup/src/upgrade.js)只在 daemon 注册，不交给模型。要启用，须在宿主唯一生效的 `im-session-commands` 配置中保留完整 `passthrough` 列表（含 `upgrade`），设置 `allow: admins` 并在 `admins` 列出用户 ID 或 `botId|用户ID`（建议后者）。**此设置同时限制宿主其他特权命令**；默认 `allow: all` 不足以执行维护。没有原始 IM 命令的 Web 调用、不可写入口或无法确定当前配置时也不执行。助手不保存另一份管理员名单。

1. **只读预检**：`/upgrade` 或 `/upgrade check` 执行 `dsh-assistant upgrade --dry-run --check-target --home <DSH_HOME>`，不传 `--sync`。仅解析唯一的 Rust `target-plan` v1（含 `compatibility`：`bidirectional` / `forward_only` 放行，`incompatible_downgrade` 或 `allowsActivation: false` 拒绝）；只要明确为可执行维护、用户服务运行中且不是 `local` 本地未提交工作区，即可发出 5 分钟待确认状态（允许跨 DSH 基座向前升级）。重做预检、`/upgrade cancel`、过期或进程重启会使旧确认失效。`local` 通道只展示计划并提示本机执行 `dsh-assistant upgrade`。
2. **明确确认停机**：原发起人从同一来源、机器人、聊天、话题和会话发送 `/upgrade confirm`。Telegram 另发带「确认停机升级 / 取消」按钮的原生会话卡：宿主命令的普通文本回复不附带会话归属，因此不在其上挂按钮。只有卡片回执已确认、原消息和卡片仍在、DSH 将点击归于原会话且发起人仍具有当前命令权限和可写绑定时才处理。按钮和文字共用同一计划，任一方式确认或取消后均不能再用；卡片无法核实时保留文字命令。已有未决通知、事务或活跃升级单元，以及用户服务状态无法核实时均不启动。只有 DSH 确认原地址已收到停机提醒且权限仍有效，才原子记录 `run/upgrade-notice.json`，用独立的 `systemd-run --user --collect` 单元执行 `dsh-assistant upgrade --maintenance --sync --expect-target <完整计划> --home <DSH_HOME>`（受管私有实例不透传 `DSH_BIN`，避免与统一入口冲突）。不接受聊天提供的参数、脚本、版本或仓库地址。Rust 再校验原生安装、目标身份、当前助手版本和 DSH 基线。提交单元不等于升级成功。
3. **回报**：`/upgrade status` 查询状态。进程重启前后均核对活动单元、未恢复事务及结果的唯一日志关联；只按真实结果区分提交、跳过、失败、已回滚和需要人工介入（`needs_attention`），缺少关联结果时报告未知。待恢复与终态分别向原消息投递一次。重新核验管理员、来源、机器人、会话绑定、原消息和连接状态，不猜最近聊天；入口不可用时暂缓，部分送达或回执未知不重发。主动通知不含原始输出或日志路径。未决通知无法核实时先在本机核查，不覆盖旧记录。

「暂未收到关联结果」只是一次独立提醒，不占用终态回执。独立单元退出后如果只有上次操作的结果，仍保留本次通知；在新的明确维护取代它之前，迟到且匹配的结果仍可回报。缺失提醒发起后至少 10 分钟内不接受新维护；此后仍须重新预检、明确确认并复核活动单元、事务与待报结果。不会自动重跑升级。

终态只保留已关联的 Rust 状态、`effectiveAssistant`（缺少时可取 `effectiveAppCommit`）、`effectiveGenerationId`（如存在）和 `toDshVersion` 的有效值。原会话的 `/upgrade status` 可查看这次操作生效的版本；即使后续本机操作覆盖全局结果，也不把它混同于这次操作。显示的是事务当时的记录，不是主机当前版本探测，未核实的字段不展示。

原生 IM 当前没有无损在线交接，插件重载不能替代升级事务。CLI 对 `--channel-online` 在准备候选和停服之前返回非零，`target-plan` 中为 `executable: false`、`reason: "native_im_handover_unsupported"`，不会改走停机操作。

## 服务健康、日志与生命周期

- **`dsh-assistant health [--home <dir>] [--json]`**：聚合 `systemctl --user show dsh-assistant.service`（`ActiveState`、`SubState`、`MainPID`、`NRestarts`、`ActiveEnterTimestamp`、`Environment`）、`$DSH_HOME/run/heartbeat.json`（PID 与 `MainPID` 比对、心跳年龄 > 90s 判为过期、`inFlight`、`queueDepth`、`lastError`、`plugins`、`adapters` 及顶层 `runtime` 实际加载证据）、`$DSH_HOME/run/host.pid`、回环监听检查（`ss -lntpH`）与单元有效 `PATH` 检查；`--json` 附加 `deployment` 与顶层结构化 `diagnostics` 对象：
  - `localOk` / `externalOk`（布尔值）与 `localIssues` / `externalIssues`（数组；顶层 `issues` 保持两者合并以向后兼容）；
  - `plugins`: `{ status: "ok"|"degraded"|"failed"|"unknown", failed, requiredNotLoaded, optionalPending }`；
  - `im`: `{ status: "ok"|"degraded", online, unhealthy }`。
  综合状态为 `healthy` 时退出码 0，`degraded` 或 `down` 退出码 1；外部 IM 瞬断会记为 `localOk: true, externalOk: false, status: "degraded"`，无关可选插件 `pending` 仅记入 `diagnostics.plugins.optionalPending` 且不导致健康失败。
- **`dsh-assistant logs [-f|--follow] [-n|--lines <N>] [--since <time>] [--priority <lvl>] [extra args]`**：封装 `journalctl --user -u dsh-assistant.service`，非跟随模式默认附带 `-n 100 --no-pager`。
- **`dsh-assistant self-update [--from-release|--from-source] [--bin-dir <dir>] [--repo-url <url>] [--ref <ref>] [--home <dir>]`**：默认安装至 `~/.local/bin/dsh-assistant`。更新前检查未决维护事务，存在未决事务时拒绝替换。正常 `upgrade` 会按当前通道（`stable` 走 Release、`dev`/`local` 读取目标 `Cargo.toml` 版本号）自动先升级 CLI 再执行服务升级。`--from-release` 查询 GitHub Releases 下载匹配架构的二进制到目标目录临时文件，校验 `--version` 后原子替换（无发布包时提示改用 `--from-source`）；`--from-source` 复用显式或当前本地 checkout，或在独立临时目录同步源码后执行 `cargo install --root <bin-dir 上级> --path <repo> --locked`，不改写在用助手源码。
- **`dsh-assistant uninstall [--home <dir>] [--remove-runtimes] [--purge --yes]`**：停止并禁用用户单元、删除 `~/.config/systemd/user/dsh-assistant.service` 并刷新 `systemd --user`；存在未决维护事务时拒绝删除恢复材料。默认保留 `~/.dsh-assistant` 与 `~/.config/dsh-assistant`；传 `--remove-runtimes` 移除私有运行时/制品/部署目录而保留用户数据；仅同时传入 `--purge` 与 `--yes` 时才会删除数据与配置目录。

## 备份与恢复演练

备份前停止目标实例，并等待同一数据根的 `--once` 或安装操作结束。备份期间 CLI 持有 `run/host.pid`，
与 DSH daemon 的单实例锁互斥。遇到仍存在的 PID 锁时先确认进程状态，再处理残留锁。
归档写到数据根外已存在的目录，文件权限为 0600，同名文件会保留。

`data/` 包含数据根里的身份、记忆、会话、调度、DSH 原生存储、助手任务、工作区和 Profile 清单，并在归档内附带 `backup-meta.json`（记录当前部署清单、锁摘要与恢复所需版本来源）。默认跳过 `devices/`、`channels/`、`im-gateway/`、`run/`、`backups/`、`runtimes/`、`releases/`、`staging/`、`quarantine/`、`dsh-releases/`、`assistant-releases/`、`repo/`、profile 的 `node_modules` 和会话锁；需要离线灾备时可显式传 `--offline-bundle` 包含完整制品。目录树内的符号链接保留原目标。
传入 `--include-env` 时，另外把 `$ASSISTANT_CONFIG_DIR/env` 保存为 `config/env`，默认配置目录是 `~/.config/dsh-assistant`。
归档可能包含会话内容和 DSH 凭据，按敏感文件保存。

可直接使用 `dsh-assistant restore` 完成自动化恢复：

```sh
dsh-assistant restore --input ./assistant-backup.tar.gz --home /path/to/target
# 如需一并恢复归档内的 config/env（权限 0600，已有文件需加 --force）：
dsh-assistant restore --input ./assistant-backup.tar.gz --home /path/to/target --include-env
```

`restore` 会校验归档存在且不包含路径穿越条目（`..` 或前导 `/`），对目标数据根获取 `host.pid` 锁，解包 `data/`，移开旧 `profiles/assistant/pnpm-lock.yaml`，并调用 `deploy/install.sh --local --home <target>` 重建 Profile 依赖（可选 `--no-systemd`、`--link`）。

若需手动在同版本 DSH 和相应项目 checkout 中做离线恢复演练，也可将归档解到一个新目录：

```sh
recovery="$(mktemp -d)"
tar -xzf ./assistant-backup.tar.gz -C "$recovery"
profile_lock="$recovery/data/profiles/assistant/pnpm-lock.yaml"
if [ -f "$profile_lock" ]; then
  mv "$profile_lock" "$recovery/original-profile-pnpm-lock.yaml"
fi
mkdir -p "$recovery/config"
ASSISTANT_CONFIG_DIR="$recovery/config" dsh-assistant --repo /path/to/checkout install --local --home "$recovery/data" --no-systemd
```

原 lockfile 保存在恢复目录中供核对。pnpm 的 `file:` 解析记录是相对于原 profile 的路径，换目录后需根据清单重建。
若原 Profile 使用 `link:` 模式，安装时加 `--link`。归档中的 `config/env` 如存在，先检查其中的凭据和本机路径，再合并到恢复实例的配置文件中。迁移机器时还需核对历史会话记录引用的工作目录。
真实恢复演练还需确认目标实例可读取原会话和调度状态，再按部署安排切换用户服务。

## 私有运行时与联合升级

已按[DSH 私有运行时与助手联合升级](private-dsh-runtime.md)完成 P0～P5 实现（Rust 运行时管理/事务/恢复/GC、部署脚本与可移动 Profile 装配、守护进程运行证据心跳与聊天维护护栏），通过离线回归与 2026-12-18 本机实机部署验证（旧全局 `0.3.0-rc.2` 切换为私有 `0.3.0-rc.4`、`gen-db3f28b4dda051ac`，`health --json` 健康、心跳运行证据匹配、Telegram/WeCom 在线、`PATH=/usr/bin:/bin` 隔离通过）。在线准备把 DSH 和 Profile 依赖移出维护窗口，停机窗口内按助手版本离线联合切换并原子提交 `run/active.json`。单实例停止后模块连接需要重新建立。
