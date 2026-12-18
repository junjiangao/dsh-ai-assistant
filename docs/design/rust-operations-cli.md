# Rust 运维 CLI

`dsh-assistant` 是本项目的 Linux 运维入口。参考 Hermes Agent 把升级、服务管理和备份放在同一个 CLI 的做法。
DSH 继续提供模型运行、会话、调度和 Cordis 插件宿主，现有 JavaScript 插件继续使用 DSH 接口。

| 命令 | 当前职责 |
| --- | --- |
| `run --home <dir> [--candidate-txn <id>]` | 统一受管启动入口：核验实例、`run/active.json`（或本次事务授权的候选代）、私有运行时入口与 Profile 后，在 Linux 上 `exec` 移交给同进程官方 DSH（`--profile assistant`）。受管实例拒绝回退到 `PATH` 或冲突的 `DSH_BIN`/`--dsh-bin`，且发现未决切换事务时执行启动门控。 |
| `install`、`doctor` | 准备私有 DSH 运行时（`runtimes/<runtimeId>/`）、固定助手制品（`releases/<artifactId>/`）、部署清单（`deployments/<generationId>/manifest.json`）与 `assistant` Profile，首次成功后原子写入 `run/active.json`；`doctor` 复用同一运行时解析器，核对 `heartbeat.json` 新鲜度、实际运行证据（`runtime` 字段）及单元有效路径。 |
| `upgrade` | 支持 `--dry-run --check-target`（输出含 `source: "private"\|"pnpm"\|"npm"`、`currentGenerationId`、`compatibility`、`crossHost`、`runtimeReuse`、`downtimeRequired` 的 `target-plan` v1）、`--prepare`（在线准备隔离候选与可移动 Profile 并返回 `planId`）、`--maintenance --plan <planId>`（离线联合切换与原子提交 `run/active.json`）、`--recover`（按断点幂等恢复）与 `--rollback [--to-generation <genId>]`（经兼容性核验的显式反向维护事务）。终态原子写入 `$DSH_HOME/run/upgrade-result.json`（含 `needs_attention` 与代际字段）。 |
| `legacy inventory\|adopt [--json]` | 只读盘点共存的全局/桌面/源码 DSH 安装与旧实例状态（`inventory`），或在核对来源与重建旧组合后受控接管为私有运行时（`adopt`）。 |
| `gc [--apply] [--purge-quarantine] [--json]` | 基于清单、未决事务、未过期计划与保留标记计算引用，默认只读预览；`--apply` 移入可恢复隔离目录 `quarantine/<gcId>/`，绝不清理活动代或最近可恢复旧代。 |
| `channel [status\|set <stable\|dev>]` | 查看或切换更新通道（持久化在 `$DSH_HOME/run/channel.json`）；CLI 安装默认 `stable`（拉取 GitHub Release 稳定版压缩包），可切换 `dev` 追踪 `main` 分支。 |
| `pin [<版本>\|--current]` / `unpin` | 锁定或解除当前实例版本锁定；默认不锁定。仅 `pin` 或安装时显式 `--pin` 写入版本锁；`upgrade --to <版本>` 只选择本次目标，不创建、替换或解除版本锁。 |
| `self-update` | 更新 `~/.local/bin/dsh-assistant`（支持 `--from-release` 与 `--from-source`），核对 CLI 协议版本（`CLI_PROTOCOL_VERSION = 2`）并在存在未决维护事务时拒绝替换。 |
| `service status\|start\|stop\|restart\|enable\|disable` | 操作 `dsh-assistant.service` 的 systemd 用户单元。 |
| `health [--home <dir>] [--json]` | 聚合 `systemctl --user show`、`run/heartbeat.json`（含顶层 `runtime` 实际加载证据）、`run/host.pid`、回环监听（`ss -lntpH`）与单元有效 `PATH`；`--json` 附加 `deployment`（分列已提交代、运行进程报告代、下次启动目标、宿主版本、心跳新鲜度、不一致原因、未决事务与旧环境盘点），输出 `healthy` / `degraded` / `down`。 |
| `logs [-f] [-n <N>] [--since <time>] [--priority <lvl>]` | 包装 `journalctl --user -u dsh-assistant.service`（非 `-f` 模式默认 `-n 100 --no-pager`，支持透传额外 journalctl 参数）。 |
| `web` | 启动用户单元，从本次启动日志取得登录地址并调用本机浏览器。 |
| `backup --output <路径> [--offline-bundle] [--include-env]` | Rust 管理人可读的命令入口、运行锁、部署清单/锁摘要元数据（`backup-meta.json`）、归档范围和原子发布，调用 GNU tar 生成 gzip 归档；默认区分用户数据与可重建程序缓存，传 `--offline-bundle` 时另行包含完整离线制品。 |
| `restore --input <归档>` | 校验归档无路径穿越、持有目标 `host.pid` 锁、核对目标环境与匹配运行时，离线还原 `data/` 与 Profile（按需恢复 `0600` 的 `config/env`），跨主机时提示核对绝对路径、工作区与账号归属且不自动启动。 |
| `uninstall [--home <dir>] [--remove-runtimes] [--purge --yes]` | 区分注销服务、移除私有程序（`--remove-runtimes`）与删除用户数据（`--purge --yes`）；未决事务期间拒绝删除恢复材料，默认保留共享工具与桌面安装。 |

安装、升级和诊断会依次查找 `--repo`、`DSH_ASSISTANT_REPO`、当前目录及其上级和数据根下的 `repo`。首次安装可建立该缓存，升级和诊断使用已找到的 checkout。安装来源和选项见[安装指南](../install.md)。
服务管理、Web 和离线备份可独立运行。部署和备份命令的数据根优先取 `--home`，其次是 `ASSISTANT_HOME`，默认是 `~/.dsh-assistant`。

Rust 的 `install` 和 `upgrade` 只接受单个非空 `--home`。实际安装从准备缓存到记录版本都持有实例升级锁，锁内再次核对原生写入者和未决事务。没有本地源码时，`install --help` 只显示简要用法，`install --dry-run` 不下载仓库。直接运行 Shell 脚本没有这段全程互斥。已有交接或升级待处理时，`upgrade --dry-run --check-target` 不给出可执行维护计划，先在本机核对。

## 升级探测

从 `dsh-assistant upgrade` 进入时，Rust 根据宿主机 npm 全局前缀或 pnpm 全局 shim 与依赖清单识别安装（不再支持 DSH 源码构建模式，也不再在 `dsh-releases/` 创建私有 npm DSH 副本）。
pnpm 10 的共享全局项目和 pnpm 11/12 的独立安装代次都通过 shim 与清单里的 bin 入口相互确认。
探测读取 `PNPM_HOME` 以及环境变量或用户配置中的绝对全局目录和 bin 路径。
从 PATH 探测且发现 npm、pnpm 两份全局安装时，需要明确指定 `--dsh-bin`。

`--dry-run` 从包清单读取版本，不启动 DSH、npm、pnpm 或 Corepack。
正式升级先核对 Node.js 版本（对齐 DSH `engines.node`）与 `dsh --version`，使用目标助手自己锁定的 DSH 版本，不依赖 registry 的 alpha、next 或 latest 标签；若本地 DSH 与目标基线不一致，在维护窗口内先按宿主机原包管理器（pnpm 12 或 npm 12，npm 12 自动附带所需 `--allow-scripts`）升级全局 DSH 并严格复核版本与 `dsh-web-app` preset，未通过则直接中止，绝不进入本项目 Profile 更新。传 `--no-upgrade-dsh` 时禁止自动升级 DSH，版本不匹配直接拒绝。

运行中的实例用 `dsh-assistant upgrade --maintenance` 进入维护窗口。受管缓存通过 `--sync [--repo-url <url>] [--ref <ref>]` 或 `--to <tag>` 更新时，先取得实例锁、处理上次未完成的事务，再准备独立的助手候选。预检或下载失败不替换活动代码，也不停服务。切换时先停稳、保存原源码和 Profile／单元快照，再把 `$DSH_HOME/repo` 切换到候选，最后验证新进程、心跳与 doctor。已有自管开发 checkout 不会被同步覆盖，`link:` 仍用于显式的开发安装。

切换失败时离线恢复旧助手源码、Profile（含依赖）和原单元，不恢复或降级宿主 DSH，也不回滚历史会话和通道账本。若当前 DSH 已不兼容旧助手，恢复到文件后保持待处理，不冒然拉起；管理员用原 npm/pnpm 恢复兼容基座后执行 `dsh-assistant upgrade --recover --home <数据根>`。原服务本来停止时保持停止。进程内看门狗只管 daemon 健康。Linux 用户单元安装另提供一次性事务恢复：先更新 CLI 并重新运行安装器渲染用户单元。安装器校验服务 PATH 中选定的 CLI 与本轮控制器都支持启动门控；恢复单元固定使用这份 CLI 的绝对路径。不满足时首次迁移保留旧路径。受管实例写入请求日志后、任何停服和切换前，排队 `dsh-assistant-reconcile.service`。它在独立 cgroup 等待同一把 `flock`（包括尚在执行的子进程），正常结束不重复动作；worker 意外退出才接手未完成的事务。用户管理器启动时，`dsh-assistant-reconcile-boot.service` 只在事务目录非空时排队一次，不启用 linger、不循环重试、不重置 systemd 启动限流。守护未安装的旧实例和 `--no-systemd` 部署继续使用手动 `--recover`。未配置 linger 时，无登录用户管理器就不能保证立即恢复。

**受管候选的中断核对。** 对新建的独立候选，[安装意图](../../src/upgrade_transaction/install_intent.rs)在执行部署脚本前写入 `request.json`，再随停服前检查点写入 `state.json`。两者记录同一 Git 完整提交或已校验的 Release 标签和归档摘要、DSH pin、新旧源码目录身份与原 Profile 清单摘要。提交前中断只允许按匹配的旧快照恢复，包括两次源码改名之间的空窗；不能在空窗内获准启动。已提交的事务只补写版本和结果，不重装；活动指针、目标 DSH 版本、已提交的 `package.json` 摘要等必须一致。证据缺失或冲突则保留现场，不根据退出码修复。摘要仅针对清单，不是整个依赖树的完整性证明；旧事务和自管 checkout 保持原流程。

**Release 装配输入。** [正式打包器](../../deploy/build-release.mjs)从已打好的归档读取[固定文件集](../../deploy/release-profile-inputs.json)，在 `release-manifest.json` 增加 `profileInputs.files`。它覆盖安装、升级和装配脚本、核心及完整 Bundle 的清单和补丁、助手启动和原生 IM 插件声明及入口。Rust 先核对整包 SHA-256，再按编译时固定的清单查验解包文件和声明；把标签、归档摘要、DSH 基线和解包目录身份绑定到本次候选，受管维护请求和检查点保留相同的文件摘要并复核。旧版清单没有此字段时仅沿用原维护校验。该清单不提供额外的发布者签名，也不覆盖外部 DSH、官方 IM 包或全部运行依赖。

内部非继承锁的 [Release 暂存](../../src/upgrade_transaction/release_inputs.rs) 仅对同基座、无版本锁的标准 `file:` 组合生成 `profile-input/package.json`：沿用原核心或完整组合，由正式 `profile-bundles.mjs` 指向本次候选并复核，`preparedProfile` 只记录组合、清单与两层用户补丁摘要。它不拷贝用户补丁、不安装依赖、不启动 DSH，也不产生可切换的宿主入口或升级成功回执。可用 `cargo test --locked --offline --bin dsh-assistant -- release_inputs::` 验证真实归档与清单准备；`cargo test --locked --offline --test cli -- release_inputs_follow` 覆盖 `upgrade --to`，部署脚本和 DSH 版本查询使用本地替身。

[原生交接](native-im-handover.md)的未决标记只记录最近核实的阶段和写入者证据。恢复时，代次同名但租约文件、PID 或本次持有凭据不符，只能报告归属不明。即使完全相符，也不证明全部入口已放行或安装生效。交接审计不代替上述安装意图；当前没有连接常驻监督进程并协调安装、开闸与故障恢复的生产协议。

**单锁安装交接试验（仅离线）**：Linux 上运行 `cargo test --locked --offline --bin dsh-assistant -- native_handover::installed --test-threads=1`，需 Node 24、Git 和 sha256sum。Rust 在临时数据根持同一把升级锁准备两份不同的本地 Git 提交和最小 Profile，通过继承管道接收 Node 监督进程的检查点。监督进程不能提供安装路径或指令；Rust 只在持久化本地意图、核实交接阶段和写租约空缺后切换源码指针与 Profile。入口加载前校验 Node 实际读取的 ESM 源码 SHA；开闸和回执时再核对目录身份、提交、清单、入口及写租约。候选在开闸前未就绪则恢复原目录并以新代次重新认领；首条回执丢失保留原代，换指针后回执丢失则不认领新代，开闸回执丢失保留候选，三者都留下阻断标记，不自动重试。

[内部安装预检](../../src/upgrade_transaction/native_handover/installed.rs)要求候选由同一把非继承锁暂存并绑定安装意图。Git 试验核对记录的活动提交、两边实际 HEAD 与固定 DSH pin；对照 Git 对象检查 `deploy/gen-preset.mjs`、`entry.mjs` 和 `host.mjs`。两个最小 Profile 必须各自匹配源码入口及宿主、声明同一 IM bundle 基线，并保留相同的 `cordis.patch.yml`。清单、配置、入口和宿主摘要在切换时复核。首条检查点还需监督端读回活动入口及隔离候选入口，并核实旧代仍持有独占写租约；不满足时不建立交接记录，不换指针。

**[双归档试验](../../src/upgrade_transaction/native_handover/installed/release.rs)也只供离线验收。** 新旧两包都必须保有本进程校验整包、提取并记录目录身份所得的证据，且归档本身包含 `deploy/resident/{entry,host}.mjs`。只读的 `resident-release.json` 不能替代这些证据。两份完整 `file:` Profile 采用 hoisted 布局，逐包核对已安装的 11 个项目文件与各自归档，并核对官方 IM 的固定版本、清单及补丁在两代一致。常驻进程实际加载的入口和共同宿主分别验 SHA。夹具入口在预热和接管时还会读取已装原生 IM 插件的文件摘要，不执行插件。

[可选回归](../../src/upgrade_transaction/native_handover/resident/tests/release.rs)从 Git HEAD 取受管文件，给两份本地归档加入不同测试入口，通过真实离线 pnpm 装配。将 `DSH_TEST_PNPM` 指向本地 pnpm 可执行文件，`DSH_TEST_PNPM_HOME` 指向专用的可写离线缓存副本（含 `store/` 与 `.cache/`），`DSH_TEST_WORKSPACE` 指向同基座安装生成的 `pnpm-workspace.yaml`，运行 `cargo test --locked --offline --bin dsh-assistant -- native_handover::resident::tests::release --ignored --test-threads=1`。三条用例分别核对切换成功、开闸前恢复、开闸确认丢失后停止交接并保留现场。

现有试验要求活动 `repo` 已是指向保留发行代的绝对符号链接；首次稳定版安装直接创建 `repo` 目录，这种实例不会自动迁移或进入交接。普通安装器和标准归档不提供上述常驻入口，只有离线夹具将本地计划交给锁持有者。正式 `__native-handover` 只能记录交接证据，`upgrade --channel-online` 仍拒绝执行。测试使用宿主、平台及收件回执替身，未证明完整依赖、DSH 全入口停派、全账号覆盖或断电恢复。源码与 Profile 是分步切换，部分完成时只允许保留现场对账，不发布 `upgrade-result.json`。

合入验收还需让标准归档包含可核验的正式宿主入口与运行模块，先处理首次安装的普通目录，再由正式安装器安装、服务启动同一常驻进程。使用真实固定基座的装配和写入者做两代切换与恢复回归；只替换平台与模型端，不替换宿主或手工添加测试入口，也不将实机部署作为先决条件。

对由正常安装器生成、已装好依赖的标准 `file:` Profile，可用 `node deploy/profile-preflight.mjs --measure-managed <实例根> <候选源码目录>` 只读核对。它验证实际装配顺序、准确的 IM Bundle 和已安装插件入口，并为 Profile 清单、两层用户覆盖和选定的装配文件输出摘要，不输出配置正文。拒绝开发链接、非本实例依赖、旧版或与候选不一致的入口。此核对不执行插件，不签发放行授权，不证明完整运行依赖或实际启动的进程；仍须由锁持有者及常驻进程分别核实。

启动门控保存在独立 drop-in，受保护切换未完成时，默认启动任务不能抢跑半安装的 Profile。新版本或恢复后的旧版本只有在升级器显式授权本次开机的启动时才运行。升级期间临时要求停止请用 `dsh-assistant service stop`：维护意图随本次事务持久化，由 worker 与恢复单元共同遵守；裸 `systemctl stop` 无法区分升级器自己的停服，不用于表达新的维护停服意图。不可验证旧基座、恢复失败或受系统限流时保留日志供管理员处理。手动修复后 `dsh-assistant upgrade --recover --home <数据根>`，再按需启动。恢复不自行发送聊天内容，保留原事务的日志关联和本机结果。

升级事务进入最终状态（`committed` / `rolled_back` / `failed`，后台任务遇到版本锁为 `skipped`）时，CLI 原子写入 `$DSH_HOME/run/upgrade-result.json`（权限 `0600`，含 `status`、`finishedAt`、`fromDshVersion`、`toDshVersion`、`summary` 及可选 `logPath`，读取 `DSH_ASSISTANT_UPGRADE_LOG`）。版本锁在预检后出现时，拒绝已确认计划并写入关联的 `skipped` 回执，不切换或停服；本地直接跳过只打印提示，不覆盖最近结果。锁竞争拒绝场景不会覆写正在进行的升级结果。

结果里另记三个应用侧 commit，用来区分"仓库已同步到哪个 commit"与"Profile 里实际生效的是哪个 commit"（DSH 版本相同不代表应用代码升级了）。**三者语义严格分开，没有可靠来源时写 `null`，绝不拿当前 repo HEAD 冒充 Profile 版本**：

| 字段 | 含义 | 何时为 `null` |
|---|---|---|
| `fromAppCommit` | 本进程开始升级（`--sync` 之前）时读到的仓库 HEAD | 当时读不到仓库/没有 HEAD（`git` 不可用、`$DSH_HOME/repo` 还没初始化） |
| `toAppCommit` | 本次目标源码的提交，有已核实的候选时优先使用候选；不代表已激活 | 结束时读不到 |
| `effectiveAppCommit` | Profile 里实际生效的应用 commit | 见下 |

`effectiveAppCommit` 的取值来源：提交 → 经校验的稳定版清单 commit（如有）或本次 `__upgrade-commit` 记下的 Git 完整 SHA；回滚成功 → `checkpoint` 时从上一份 `upgrade-result.json` 取出并写入 journal 的 `previousEffectiveAppCommit`（首次升级没有历史，为 `null`）；回滚失败 → `null`（Profile 内容未知，不能声称已恢复）；`--sync` 失败（未触碰 Profile）→ 上一份结果里的 `effectiveAppCommit`。因此"连续两次失败回滚"或"运维先 `git pull` 再升级失败"都不会把 repo 的新 HEAD 误报成 Profile 的版本。

`effectiveAppCommit` 的**持久化顺序**：提交成功时先原子写入 `upgrade-result.json`（含该字段）并确认成功，**之后**才清理事务目录；写入失败就保留事务目录（唯一恢复依据）并让本次升级显式失败，不吞错、不宣告成功。`--recover`（以及任何后续升级开始前）遇到 `phase == "committed"` 的残留事务时，先从事务记录**幂等补齐**通道状态和结果文件：稳定版保留 tag 和发布包 SHA-256；源码版记录完整 commit；恢复不改动已有版本锁，也不应用旧版事务日志的隐式锁定。落盘成功后再清理事务目录；补齐失败同样保留事务并报错。因此"提交后、写结果前"崩溃不会丢掉已经生效的版本。

后台 worker 在切换前把本次日志路径保存在事务中。`upgrade --recover` 对已提交事务补齐成功，对未提交事务完成恢复后补齐 `rolled_back`；在建立回滚点前中断则写 `failed`，不声称发生过回滚。所有路径均先原子写入并同步结果、再清理事务；如果结果写入失败，已经恢复的事务只补写结果，不再切换 Profile 或重新启动服务。旧日志没有核实旧 DSH 二进制时，回滚结果只说明 Profile 与原服务状态已恢复，不填写未经确认的目标 DSH 版本。

有残留事务目录时，"上一次已确立的生效 commit"**不读** `upgrade-result.json`（那份结果可能还是旧的）：`committed` 事务取它自己的 `appCommit`；其它未完成阶段（`stopping`/`protected`/`restored`）或事务日志损坏一律视为未知（`null`）。本次事务自己的事务目录不算残留。

另有 `coldRebuild`（`{attempted, state, backupPath, reason, moved}` 或 `null`）。`deploy/upgrade.sh` 的预检还会打印 PATH 的 pnpm / npm 路径与"禁止自动切换时可用版本"、根仓库 `packageManager`、Profile 目录里实跑的 pnpm 版本与 Profile 自己声明的 `packageManager`、repo commit。

包管理器只按**大版本**核对，不锁补丁号：仓库 `engines` 声明 `pnpm >= 12` 与 `npm >= 12`（当前最低主版本要求），依赖版本由锁文件锁定并用 `pnpm install --frozen-lockfile` 校验，因此不必在仓库里写死补丁号。只读预检找不到 pnpm 启动器时拒绝，正式执行在 pnpm 主版本 < 12 时中止（pnpm 10 在非交互无 TTY 下会 abort 掉需要重建的 `node_modules`）；检测到 npm 主版本 < 12 时同样告警，且仅当本次安装来源是 npm 时附注它影响本次全局升级。代理（`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` 及小写变体）与 `npm_config_registry` 在预检里按**白名单**展示：URL 只输出协议与主机端口（`http://proxy:8080（已脱敏）`），userinfo、路径、查询参数与片段一律不出现，解析失败只给 `已设置（已隐藏）`；`NO_PROXY` 仅在整份列表都符合主机/IP/CIDR 写法时原样展示；大小写同名变量同时存在且值不同会附加提示。运行期这些变量仍原样透传给 pnpm/npm 子进程。

零写入范围限定**普通 `--dry-run`**：它不建事务、不写 `upgrade-result.json`、不执行包管理器。`--dry-run --check-target`（新版也支持 `--sync --dry-run`）读取目标稳定版 manifest 或在临时 Git 仓库读取指定提交的基线，不替换当前缓存，不执行包管理器。非缓存开发 checkout 按当前提交检查。已有 Git 缓存沿用源码更新，不会因本次预检自动迁移为发布包；受管安装即使使用 dev 通道，也可用 `--to <tag>` 单次选择指定 Release，不改变通道或版本锁。自管 checkout、不匹配的 Release 标签、同时指定 Git `--ref` 时均拒绝该请求，不回退到本地 HEAD 或开发分支。预检返回可序列化的精确目标：已发布 tag + 助手包 SHA-256，或 Git 完整提交；并记录固定的 DSH 版本、服务实际使用的 DSH 版本和已记录的当前生效助手版本。旧安装无可用的生效标识时写为未知，不猜 HEAD。目标元数据不可用时预检不通过，不拿本地旧基线兜底。相同 DSH 版本跳过全局包操作；不同才按目标 pin 安装，不查询 registry 的 alpha/latest。助手 Profile 的 pnpm 操作与此独立。

`file:` 快照在同路径升级时可能整体停在旧内容。受管事务把它当可恢复的写入：先把 `profiles/assistant/node_modules` 整份 rename 进 `<journal>/stale-node-modules`（`__upgrade-cold-rebuild-prepare`，先落 `state=moving`，rename 后落 `moved`；`__upgrade-cold-rebuild-done` 落 `rebuilt`），再 `dsh plugin --profile assistant install`，二次校验仍不一致即失败。rename 跨文件系统（EXDEV）或备份位置已存在时直接报错，**不退化成删除后重装**；本次已尝试过冷重建时拒绝重试。中断在这三个状态点都能用 `upgrade --recover` 从 `previous-profile` 离线恢复（不调 pnpm、不联网），提交或回滚清理事务目录时一并删除 `stale-node-modules`，原实例本来没在运行时恢复后仍保持停机。

### IM 与升级的边界

DSH 的 [im-session-commands](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/experimental/im-session-commands/src/commands.ts) 负责命令准入与重复消息回执。[维护命令](../../packages/assistant-startup/src/upgrade.js)只在 daemon 注册，不交给模型。要启用，须在宿主唯一生效的 `im-session-commands` 配置中保留完整 `passthrough` 列表（含 `upgrade`），设置 `allow: admins` 并在 `admins` 列出用户 ID 或 `botId|用户ID`（建议后者）。**此设置同时限制宿主其他特权命令**；默认 `allow: all` 不足以执行维护。没有原始 IM 命令的 Web 调用、不可写入口或无法确定当前配置时也不执行。助手不保存另一份管理员名单。

1. **只读预检**：`/upgrade` 或 `/upgrade check` 执行 `dsh-assistant upgrade --dry-run --check-target --home <DSH_HOME>`，不传 `--sync`。仅解析唯一的 Rust `target-plan` v1（支持 `source: "private" | "pnpm" | "npm"` 及可选 `currentGenerationId`、`compatibility`、`crossHost`、`runtimeReuse`、`downtimeRequired`）；仅当明确为可执行维护、用户服务运行中、同基座（`crossHost !== true`、`currentDsh === dshPin`、私有运行时 `runtimeReuse !== false`）且非不可逆迁移时，才给出 5 分钟一次性确认码。重做预检、`/upgrade cancel`、过期或进程重启会使旧码失效。跨基座或不可逆迁移只展示计划并提示本机执行 `dsh-assistant upgrade --prepare` 与 `dsh-assistant upgrade --maintenance`。
2. **明确确认停机**：原发起人从同一来源、机器人、聊天、话题和会话发送 `/upgrade run <确认码>`。Telegram 另发带「确认停机升级 / 取消」按钮的原生会话卡：宿主命令的普通文本回复不附带会话归属，因此不在其上挂按钮。只有卡片回执已确认、原消息和卡片仍在、DSH 将点击归于原会话且发起人仍具有当前命令权限和可写绑定时才处理。按钮和文字共用同一计划，任一方式确认或取消后均不能再用；卡片无法核实时保留文字命令。已有未决通知、事务或活跃升级单元，以及用户服务状态无法核实时均不启动。只有 DSH 确认原地址已收到停机提醒且权限仍有效，才原子记录 `run/upgrade-notice.json`，用独立的 `systemd-run --user --collect` 单元执行 `dsh-assistant upgrade --maintenance --sync --no-upgrade-dsh --expect-target <完整计划> --home <DSH_HOME>`（受管私有实例不透传 `DSH_BIN`，避免与统一入口冲突）。不接受聊天提供的参数、脚本、版本或仓库地址。Rust 再校验原生安装、目标身份、当前助手版本和 DSH 基线。提交单元不等于升级成功。
3. **回报**：`/upgrade status` 查询状态。进程重启前后均核对活动单元、未恢复事务及结果的唯一日志关联；只按真实结果区分提交、跳过、失败、已回滚和需要人工介入（`needs_attention`），缺少关联结果时报告未知。待恢复与终态分别向原消息投递一次。重新核验管理员、来源、机器人、会话绑定、原消息和连接状态，不猜最近聊天；入口不可用时暂缓，部分送达或回执未知不重发。主动通知不含原始输出或日志路径。未决通知无法核实时先在本机核查，不覆盖旧记录。

「暂未收到关联结果」只是一次独立提醒，不占用终态回执。独立单元退出后如果只有上次操作的结果，仍保留本次通知；在新的明确维护取代它之前，迟到且匹配的结果仍可回报。缺失提醒发起后至少 10 分钟内不接受新维护；此后仍须重新预检、明确确认并复核活动单元、事务与待报结果。不会自动重跑升级。

终态只保留已关联的 Rust 状态、`effectiveAssistant`（缺少时可取 `effectiveAppCommit`）、`effectiveGenerationId`（如存在）和 `toDshVersion` 的有效值。原会话的 `/upgrade status` 可查看这次操作生效的版本；即使后续本机操作覆盖全局结果，也不把它混同于这次操作。显示的是事务当时的记录，不是主机当前版本探测，未核实的字段不展示。

原生 IM 没有可验证的[新旧进程交接](native-im-handover.md)，插件重载不能替代升级事务。CLI 对 `--channel-online` 在准备候选和停服之前返回非零，`target-plan` 中为 `executable: false`、`reason: "native_im_handover_unsupported"`，不会改走停机操作。旧在线交接事务需用原版本完成。

## 服务健康、日志与生命周期

- **`dsh-assistant health [--home <dir>] [--json]`**：聚合 `systemctl --user show dsh-assistant.service`（`ActiveState`、`SubState`、`MainPID`、`NRestarts`、`ActiveEnterTimestamp`、`Environment`）、`$DSH_HOME/run/heartbeat.json`（PID 与 `MainPID` 比对、心跳年龄 > 90s 判为过期、`inFlight`、`queueDepth`、`lastError`、`adapters` 及顶层 `runtime` 实际加载证据）、`$DSH_HOME/run/host.pid`、回环监听检查（`ss -lntpH`）与单元有效 `PATH` 检查；`--json` 附加 `deployment` 对象（`managed`、`committedGenerationId`、`runningGenerationId`、`nextStartTarget`、`committedDshVersion`、`runningDshVersion`、`heartbeatFreshness`、`mismatches`、`pendingTransaction`、`legacyInventory`）。综合状态为 `healthy` 时退出码 0，`degraded` 或 `down` 退出码 1。
- **`dsh-assistant logs [-f|--follow] [-n|--lines <N>] [--since <time>] [--priority <lvl>] [extra args]`**：封装 `journalctl --user -u dsh-assistant.service`，非跟随模式默认附带 `-n 100 --no-pager`。
- **`dsh-assistant self-update [--from-release|--from-source] [--bin-dir <dir>] [--repo-url <url>] [--ref <ref>] [--home <dir>]`**：默认安装至 `~/.local/bin/dsh-assistant`。更新前检查未决维护事务及目标实例的 `minCliProtocol`（`CLI_PROTOCOL_VERSION = 2`），存在未决事务或协议不兼容时拒绝替换。`--from-release` 查询 GitHub Releases 下载匹配架构的二进制到目标目录临时文件，校验 `--version` 后原子替换（无发布包时提示改用 `--from-source`）；`--from-source` 复用显式或当前本地 checkout，或在独立临时目录同步源码后执行 `cargo install --root <bin-dir 上级> --path <repo> --locked`，不改写在用助手源码。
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
