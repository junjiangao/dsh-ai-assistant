# Rust 运维 CLI

`dsh-assistant` 是本项目的 Linux 运维入口。参考 Hermes Agent 把升级、服务管理和备份放在同一个 CLI 的做法。
DSH 继续提供模型运行、会话、调度和 Cordis 插件宿主，现有 JavaScript 插件继续使用 DSH 接口。

| 命令 | 当前职责 |
| --- | --- |
| `run --home <dir> [--candidate-txn <id>]` | 统一受管启动入口：核验实例、`run/active.json`（或本次事务授权的候选代）、私有运行时入口与 Profile 后，在 Linux 上 `exec` 移交给同进程官方 DSH（`--profile assistant`）。受管实例拒绝回退到 `PATH` 或冲突的 `DSH_BIN`/`--dsh-bin`，且发现未决切换事务时执行启动门控。 |
| `install`、`doctor` | 准备私有 DSH 运行时（`runtimes/<runtimeId>/`）、固定助手制品（`releases/<artifactId>/`）、部署清单（`deployments/<generationId>/manifest.json`）与 `assistant` Profile，首次成功后原子写入 `run/active.json`；`doctor` 复用同一运行时解析器，核对 `heartbeat.json` 新鲜度、实际运行证据（`runtime` 字段）及单元有效路径。 |
| `upgrade [--check\|--rollback\|--recover]` | 默认升级，`--check` 只读。回滚与恢复独立分派，均离线且不更新 CLI。 |
| `gc [--apply] [--purge-quarantine] [--json]` | 基于清单、未决事务、未过期计划与保留标记计算引用，默认只读预览；`--apply` 移入可恢复隔离目录 `quarantine/<gcId>/`，绝不清理活动代或最近可恢复旧代。 |
| `channel [status\|set <stable\|dev\|source>]` | `run/channel.json` 记录下次更新通道，分别跟踪稳定 Release、远端 main 和受管 Git 源码。 |
| `pin [<版本>\|--current]` / `unpin` | 锁定或解除当前实例版本锁定；默认不锁定。仅 `pin` 或安装时显式 `--pin` 写入版本锁。 |
| `self-update` | 更新 `~/.local/bin/dsh-assistant`（支持 `--from-release` 与 `--from-source`），校验 `--version` 后原子替换，在存在未决维护事务时拒绝替换。 |
| `service status\|start\|stop\|restart\|enable\|disable` | 操作 `dsh-assistant.service` 的 systemd 用户单元。 |
| `health [--home <dir>] [--json]` | 聚合 `systemctl --user show`、`run/heartbeat.json`（含顶层 `runtime` 实际加载证据、`plugins` 状态及 `adapters.im` 在线状态）、`run/host.pid`、回环监听（`ss -lntpH`）与单元有效 `PATH`；`--json` 附加 `deployment` 与结构化 `diagnostics`（区分本地 `plugins` 装配故障与外部 `im` 平台连接状态），输出 `healthy` / `degraded` / `down`。 |
| `logs [-f] [-n <N>] [--since <time>] [--priority <lvl>]` | 包装 `journalctl --user -u dsh-assistant.service`（非 `-f` 模式默认 `-n 100 --no-pager`，支持透传额外 journalctl 参数）。 |
| `web` | 启动用户单元，从本次启动日志取得登录地址并调用本机浏览器。 |
| `backup --output <路径> [--offline-bundle] [--include-env]` | Rust 管理人可读的命令入口、运行锁、部署清单/锁摘要元数据（`backup-meta.json`）、归档范围和原子发布，调用 GNU tar 生成 gzip 归档；默认区分用户数据与可重建程序缓存，传 `--offline-bundle` 时另行包含完整离线制品。 |
| `restore --input <归档>` | 校验归档无路径穿越、持有目标 `host.pid` 锁、核对目标环境与匹配运行时，离线还原 `data/` 与 Profile（按需恢复 `0600` 的 `config/env`），跨主机时提示核对绝对路径、工作区与账号归属且不自动启动。 |
| `uninstall [--home <dir>] [--remove-runtimes] [--purge --yes]` | 区分注销服务、移除私有程序（`--remove-runtimes`）与删除用户数据（`--purge --yes`）；未决事务期间拒绝删除恢复材料，默认保留共享工具与桌面安装。 |

安装、CLI 自更新、升级重入、主服务和恢复单元及 IM 维护统一使用 `~/.local/bin/dsh-assistant`。`--bin-dir` 仅供测试或特殊覆盖。`install` 默认使用 stable。临时 CLI 仅在目标不存在时安装自身。
服务管理、Web 和离线备份可独立运行。部署和备份命令的数据根优先取 `--home`，其次是 `ASSISTANT_HOME`，默认是 `~/.dsh-assistant`。

`source` 固定使用 `${ASSISTANT_HOME:-$HOME/.dsh-assistant}/sources`，独立于 `--home`。只允许该目录作为实例内的源码，禁止绑定 `repo` 和 `releases/`。旧 `local` 或未知通道需显式 `channel set source`、`channel set stable` 或 `channel set dev`。制品 `assistant.kind` 保持 `release`、`git`、`local`，IM 的 `cliMethod` 保持 `release`、`source`、`none`。

## 升级探测与私有运行时兼容

受管实例完全运行在私有运行时（`<实例根>/runtimes/<runtimeId>/`）之上。旧版全局升级脚本（`deploy/upgrade.sh` 与 `deploy/upgrade-lib.mjs`）、全局 npm/pnpm 探测（`__upgrade-probe`）以及旧实例接管子命令（`legacy inventory` / `legacy adopt`）已全部移除。缺少 `run/active.json` 的目录执行 `dsh-assistant upgrade` 时会明确拒绝并提示通过 `dsh-assistant install` 初始化私有运行时。

多种 DSH 安装形态的边界：
- **私有运行时（唯一受管运行形态）**：受管实例从 `run/active.json` 解析精确运行时目录与 `bin.dsh` 入口，禁止回退到 `PATH` 或外部 `DSH_BIN` / `--dsh-bin`。
- **DSH 源码目录 / 离线预设生成**：开发构建可通过 `gen-preset.mjs --web-app` / `--runtime-root` / `--dsh-bin` 或 `build-release.mjs` 定位同树 `dsh-web-app` 与 `dsh-base`。
- **桌面 AppImage 包装脚本**：不提供同树 `dsh-web-app`，预设生成命中时会输出明确的可操作提示。

`upgrade --check` 只读显示目标，IM 内部预检另返回 `target-plan` v1。`source` 检查本地 HEAD，正式升级取得实例独占锁后确认工作区干净并执行 `git pull --ff-only`。首次解析固定 Release 标签和 SHA-256 或 Git 完整提交，IM 先核对确认计划。CLI 替换后以 `DSH_ASSISTANT_CLI_REEXECED=1` 原地 exec，复用固定源码，不再拉取。版本仍不同则停止。

正式升级按当前通道（`stable` / `dev` / `source`）在线准备独立候选运行时与可移动 Profile，核对 Node.js（对齐 DSH `engines.node`）与 pnpm >= 12，预检通过后再进入短暂停机窗口：停稳旧进程、保存旧 Profile 快照与备份、切换就位并启动候选、核验运行代心跳与必需插件激活状态（`failed` 始终阻断，必需插件缺失或未 `loaded` 阻断，无关可选插件 `pending` 记录诊断而不误阻断），最后原子提交 `run/active.json`。提交前切换失败回滚，提交后失败由 `upgrade --recover` 收尾。

Linux 用户单元安装另提供一次性事务恢复：受管实例写入请求日志后、任何停服和切换前，排队 `dsh-assistant-reconcile.service`。它在独立 cgroup 等待同一把 `flock`（包括尚在执行的子进程），正常结束不重复动作；worker 意外退出才接手未完成的事务。用户管理器启动时，`dsh-assistant-reconcile-boot.service` 只在事务目录非空时排队一次，不启用 linger、不循环重试、不重置 systemd 启动限流。无 systemd 部署继续使用手动 `dsh-assistant upgrade --recover`。

**Release 装配输入。** [正式打包器](../../deploy/build-release.mjs)从已打好的归档读取[固定文件集](../../deploy/release-profile-inputs.json)，在 `release-manifest.json` 增加 `profileInputs.files`。它覆盖安装与装配脚本（`install.sh`、`gen-preset.mjs`、`profile-bundles.mjs`、`profile-preflight.mjs`、`runtime-utils.mjs`、`local-packages.mjs`）、核心及完整 Bundle 的清单和补丁、助手启动和原生 IM 插件声明及入口（已移除退场的 `upgrade.sh`、`upgrade-lib.mjs` 与手动迁移脚本）。Rust 先核对整包 SHA-256，再按清单查验解包文件和声明。0.4.1-alpha.1 起 `packages/assistant-core-bundle/generated/preset-standard.patch.yml` 与 full 同名产物保留为旧 CLI 的固定路径，文件头声明上游 `presets/ptc.patch.yml`，内容只覆盖 `preset-ptc`；核心补丁数组、full 槽位补丁与 `deploy/release-profile-inputs.json` 不删除、不改名。缺失生成快照或生成器时，构建、Rust 私有运行时校验与准备阶段均直接失败，不跳过预设检查；安装器复用运行时同样执行 `gen-preset.mjs --check --runtime-root`。

对由正常安装器生成、已装好依赖的标准 `file:` Profile，可用 `node deploy/profile-preflight.mjs --measure-managed <实例根> <候选源码目录>` 只读核对。它验证实际装配顺序、准确的 IM Bundle 和已安装插件入口，并为 Profile 清单、两层用户覆盖和选定的装配文件输出摘要，不输出配置正文。

启动门控保存在独立 drop-in，受保护切换未完成时，默认启动任务不能抢跑半安装的 Profile。升级期间临时要求停止请用 `dsh-assistant service stop`。升级事务进入最终状态（`committed` / `rolled_back` / `failed` / `skipped` / `needs_attention`）时，CLI 原子写入 `$DSH_HOME/run/upgrade-result.json`（权限 `0600`），严格区分 `fromAppCommit`、`toAppCommit` 与 `effectiveAppCommit`（没有可靠来源时写 `null`，绝不拿当前 repo HEAD 冒充 Profile 版本），并先原子落盘结果再清理事务目录。

### IM 与升级的边界

DSH 的 [im-session-commands](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/experimental/im-session-commands/src/commands.ts) 负责命令准入与重复消息回执。[维护命令](../../packages/assistant-startup/src/upgrade.js)只在 daemon 注册，不交给模型。要启用，须在宿主唯一生效的 `im-session-commands` 配置中保留完整 `passthrough` 列表（含 `upgrade`），设置 `allow: admins` 并在 `admins` 列出用户 ID 或 `botId|用户ID`（建议后者）。**此设置同时限制宿主其他特权命令**；默认 `allow: all` 不足以执行维护。没有原始 IM 命令的 Web 调用、不可写入口或无法确定当前配置时也不执行。助手不保存另一份管理员名单。

1. **只读预检**：`/upgrade` 或 `/upgrade check` 执行 `dsh-assistant upgrade --dry-run --check-target --home <DSH_HOME>`，不传 `--sync`。仅解析唯一的 Rust `target-plan` v1；只要明确为可执行维护、用户服务运行中且不是 `source` 受管源码工作区，即可发出 5 分钟待确认状态。重做预检、`/upgrade cancel`、过期或进程重启会使旧确认失效。`source` 通道只展示计划并提示本机执行 `dsh-assistant upgrade`。
2. **明确确认停机**：原发起人从同一来源、机器人、聊天、话题和会话发送 `/upgrade confirm`。Telegram 另发带「确认停机升级 / 取消」按钮的原生会话卡：宿主命令的普通文本回复不附带会话归属，因此不在其上挂按钮。只有卡片回执已确认、原消息和卡片仍在、DSH 将点击归于原会话且发起人仍具有当前命令权限和可写绑定时才处理。按钮和文字共用同一计划，任一方式确认或取消后均不能再用；卡片无法核实时保留文字命令。已有未决通知、事务或活跃升级单元，以及用户服务状态无法核实时均不启动。只有 DSH 确认原地址已收到停机提醒且权限仍有效，才原子记录 `run/upgrade-notice.json`，用独立的 `systemd-run --user --collect` 单元执行 `dsh-assistant upgrade --maintenance --sync --expect-target <完整计划> --home <DSH_HOME>`（受管私有实例不透传 `DSH_BIN`，避免与统一入口冲突）。不接受聊天提供的参数、脚本、版本或仓库地址。Rust 再校验原生安装、目标身份、当前助手版本和 DSH 基线。提交单元不等于升级成功。
3. **回报**：`/upgrade status` 查询状态。进程重启前后均核对活动单元、未恢复事务及结果的唯一日志关联；只按真实结果区分提交、跳过、失败、已回滚和需要人工介入（`needs_attention`），缺少关联结果时报告未知。待恢复与终态分别向原消息投递一次。重新核验管理员、来源、机器人、会话绑定、原消息和连接状态，不猜最近聊天；入口不可用时暂缓，部分送达或回执未知不重发。主动通知不含原始输出或日志路径。未决通知无法核实时先在本机核查，不覆盖旧记录。

「暂未收到关联结果」只是一次独立提醒，不占用终态回执。独立单元退出后如果只有上次操作的结果，仍保留本次通知；在新的明确维护取代它之前，迟到且匹配的结果仍可回报。缺失提醒发起后至少 10 分钟内不接受新维护；此后仍须重新预检、明确确认并复核活动单元、事务与待报结果。不会自动重跑升级。

终态只保留已关联的 Rust 状态、`effectiveAssistant`（缺少时可取 `effectiveAppCommit`）、`effectiveGenerationId`（如存在）和 `toDshVersion` 的有效值。原会话的 `/upgrade status` 可查看这次操作生效的版本；即使后续本机操作覆盖全局结果，也不把它混同于这次操作。显示的是事务当时的记录，不是主机当前版本探测，未核实的字段不展示。

## 服务健康、日志与生命周期

- **`dsh-assistant health [--home <dir>] [--json]`**：聚合 `systemctl --user show dsh-assistant.service`（`ActiveState`、`SubState`、`MainPID`、`NRestarts`、`ActiveEnterTimestamp`、`Environment`）、`$DSH_HOME/run/heartbeat.json`（PID 与 `MainPID` 比对、心跳年龄 > 90s 判为过期、`inFlight`、`queueDepth`、`lastError`、`plugins`、`adapters` 及顶层 `runtime` 实际加载证据）、`$DSH_HOME/run/host.pid`、回环监听检查（`ss -lntpH`）与单元有效 `PATH` 检查；`--json` 附加 `deployment` 与顶层结构化 `diagnostics` 对象：
  - `localOk` / `externalOk`（布尔值）与 `localIssues` / `externalIssues`（数组；顶层 `issues` 保持两者合并以向后兼容）；
  - `plugins`: `{ status: "ok"|"degraded"|"failed"|"unknown", failed, requiredNotLoaded, optionalPending }`；
  - `im`: `{ status: "ok"|"degraded", online, unhealthy }`。
  综合状态为 `healthy` 时退出码 0，`degraded` 或 `down` 退出码 1；外部 IM 瞬断会记为 `localOk: true, externalOk: false, status: "degraded"`，无关可选插件 `pending` 仅记入 `diagnostics.plugins.optionalPending` 且不导致健康失败。
- **`dsh-assistant logs [-f|--follow] [-n|--lines <N>] [--since <time>] [--priority <lvl>] [extra args]`**：封装 `journalctl --user -u dsh-assistant.service`，非跟随模式默认附带 `-n 100 --no-pager`。
- `self-update` 在实例锁内复核未决事务。稳定版 Release 仅由 `push.tags: ['v*.*.*']` 触发（已移除每周定时发布与 `workflow_dispatch`），CI 与打包器强校验 `tag == v<Cargo.toml version>` 及编译产物 `--version` 一致。`release-manifest.json` 仍保留 `assistantCliVersion`（`Cargo.toml` 的包版本）以兼容历史包，与 `dshCrossCheck.cliVersion`（DSH 版本）各自独立；旧清单从已校验的源码包读取 CLI 版本。Release CLI 采用 `musl` 静态编译（无 glibc 依赖），下载前核对 Linux 架构（`x86_64` 或 `aarch64`），下载后验证 SHA-256。无可信匹配资产时使用 `cargo build --release --locked`。临时文件必须通过精确版本校验才原子替换。
- `uninstall` 先核对未决事务和停止结果，默认仅注销服务。`--remove-runtimes` 同时删除程序、活动指针和受管 repo 链接。`--purge --yes` 删除数据和配置，拒绝 `/` 或 `$HOME` 本身。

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

归档中的 `config/env` 如存在，先检查其中的凭据和本机路径，再合并到恢复实例的配置文件中。迁移机器时还需核对历史会话记录引用的工作目录。
真实恢复演练还需确认目标实例可读取原会话和调度状态，再按部署安排切换用户服务。

## 私有运行时与联合升级

已按[DSH 私有运行时与助手联合升级](private-dsh-runtime.md)完成 P0～P5 实现（Rust 运行时管理/事务/恢复/GC、部署脚本与可移动 Profile 装配、守护进程运行证据心跳与聊天维护护栏），通过离线回归与 2026-12-18 本机实机部署验证（旧全局 `0.3.0-rc.2` 切换为私有 `0.3.0-rc.4`、`gen-db3f28b4dda051ac`，`health --json` 健康、心跳运行证据匹配、Telegram/WeCom 在线、`PATH=/usr/bin:/bin` 隔离通过）。在线准备把 DSH 和 Profile 依赖移出维护窗口，停机窗口内按助手版本离线联合切换并原子提交 `run/active.json`。单实例停止后模块连接需要重新建立。
