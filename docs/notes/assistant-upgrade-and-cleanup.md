# DSH Assistant 服务器升级与旧版本清理手册

> [!NOTE]
> 本文为 2026-12-25 的历史维护操作示例（含已收敛的 `--prepare` / `--maintenance --plan` 分步示例）。最新统一安装、升级、卸载与发布规范见 [安装与维护](../install.md) 和 [Rust 运维 CLI](../design/rust-operations-cli.md)。

本文的计划与回执来自同版本维护。升级到 `0.4.0-alpha.2` 请先按[跨基座迁移](../install.md#跨基座迁移)检查数据和额外插件。旧版回执不能证明本次升级允许自动回滚。

适用版本为 `c485202`，示例取自 2026-12-25 的 Linux ARM64 服务器。本文记录从 `d6a7d8d` 升级到 `c485202` 的同基座维护流程。备份、清理与故障处理是操作说明，文末单独列出本次已验证的结果。

> **只想知道 planId 填什么？** 运行 `dsh-assistant upgrade --prepare --no-upgrade-dsh`，找到第一行“已准备计划”，复制后面以 `plan-` 开头的完整字符串。更简单的办法是直接复制本次输出最后一行中从 `dsh-assistant` 开始的整条命令。**下文示例计划已使用，不能再次执行。**

## 1. 确认适用范围

使用部署助手的普通用户登录服务器，在 Bash 中执行。以下命令使用默认数据根 `~/.dsh-assistant`、配置目录 `~/.config/dsh-assistant` 和用户服务 `dsh-assistant.service`。自定义数据根时，所有操作都要指向同一实例，配置和用户单元也要与其一致。

```bash
cd ~
command -v dsh-assistant
dsh-assistant channel status
dsh-assistant health
systemctl --user is-active dsh-assistant.service
systemctl --user is-enabled dsh-assistant.service
ls -l ~/.dsh-assistant/run/active.json
ls -ld ~/.dsh-assistant/repo
readlink -f ~/.dsh-assistant/repo
df -h "$HOME"
```

| 检查结果 | 下一步 |
| --- | --- |
| 存在 `run/active.json`，健康检查通过，服务正在运行 | 按本文流程升级，记录当前部署代、提交、链接目标和服务启用状态 |
| 有 `run/upgrade-transaction` 或提示未决事务 | 暂停升级，先看第 8 节。不要替换负责恢复的 CLI |
| 没有 `active.json`，已经使用原生 IM | 先用 `legacy inventory` 和 `legacy adopt` 只读盘点，确认可接管后再单独安排接管 |
| 使用旧自研通道，缺少原生 IM | 需另行迁移账号、权限和数据，不能直接套用本文的受管升级流程 |
| 服务原本停止 | 记录原状态，升级后按需执行第 6 节的首次启动验收 |

**维护会短暂停服。** 先确认重要任务、待确认投递和审批已处理。`health` 中建议确认 `inFlight=0`、`queueDepth=0`。不要在 `repo` 中执行 `git pull`，不要提前删除或重建软链接。

## 2. 备份旧版本

在同一个终端中执行。备份放在实例数据根之外。`--include-env` 会包含凭据，保管好备份，勿提交到 Git 或发送到聊天。使用该选项前确认配置目录中存在普通文件 `env`。没有该文件时去掉此选项，另行备份实际凭据来源。

```bash
(
  set -eu
  umask 077
  mkdir -p "$HOME/.local/state/dsh-assistant-backups"
  BACKUP=$(mktemp -d "$HOME/.local/state/dsh-assistant-backups/$(date +%Y%m%d-%H%M%S)-XXXXXX")
  echo "备份目录 $BACKUP"
  dsh-assistant backup --output "$BACKUP/assistant.tar.gz" --include-env
  cp -L "$(command -v dsh-assistant)" "$BACKUP/dsh-assistant"
  UNIT_DIR="$HOME/.config/systemd/user"
  for name in dsh-assistant.service dsh-assistant.service.d dsh-assistant-reconcile.service dsh-assistant-reconcile-boot.service; do
    if [ -e "$UNIT_DIR/$name" ]; then
      cp -a "$UNIT_DIR/$name" "$BACKUP/"
    fi
  done
  dsh-assistant channel status > "$BACKUP/channel-status.txt"
  test -s "$BACKUP/assistant.tar.gz"
  ls -lh "$BACKUP"
)
```

出现错误时先处理备份问题。常规归档不含可重建的私有运行时缓存，不能代替整机快照。对一致性要求较高时，安排停写备份或使用存储快照。回滚部署代也不会撤销已经发生的业务写入。

## 3. 更新 CLI，确认通道

CLI 负责升级事务，助手制品负责运行服务。首次引入本版升级功能或 Rust CLI 有变化时，先更新 CLI。仅更新助手代码且当前 CLI 已兼容时，可跳过 CLI 更新。

### 3.1 本次服务器使用 Dev 通道

以下命令需要 Git 和可用的 Rust/Cargo 工具链。它从远端 main 获取执行当时的最新源码。复现历史版本时不要假定 main 仍指向本次提交。

```bash
cd ~
dsh-assistant self-update --from-source \
  --repo-url https://github.com/junjiangao/dsh-ai-assistant.git \
  --ref main
hash -r
command -v dsh-assistant
dsh-assistant channel --help
dsh-assistant upgrade --help
dsh-assistant channel status
```

确认当前终端和 systemd 使用同一份 CLI。新版帮助应支持 `local`、`--prepare`、`--maintenance --plan`。如果更新失败或仍是旧帮助，先排查 PATH 与安装位置。

### 3.2 三种更新来源，按需选择一种

| 来源 | 持久切换命令 | 下次默认获取的内容 |
| --- | --- | --- |
| 稳定版 stable | `dsh-assistant channel set stable` | GitHub Release 发布包 |
| 开发版 dev | `dsh-assistant channel set dev` | 远端 main 分支 |
| 受管源码 source | `dsh-assistant channel set source` | 固定目录 `${ASSISTANT_HOME:-~/.dsh-assistant}/sources`，正式升级前执行 `git pull --ff-only` |

本次服务器已是 `dev` 且未锁定，保持原设置即可。切换通道不会立即升级服务。`channel status` 中“部署来源”描述当前版本，“更新通道”决定下一次默认来源，两者可以不同。

- 使用稳定版时，先核实目标已发布、架构匹配且 DSH 基线合适。CLI 可用 `dsh-assistant self-update --from-release` 更新。不要与源码更新连续执行。
- 使用本地源码时，目录应独立于实例根，不能绑定 `~/.dsh-assistant/repo`。移动源码后需重新绑定。
- 版本已锁定时先确认锁定原因，不要为通过预检直接解除锁定。

## 4. 预检并准备升级，服务继续运行

### 4.1 只读预检

```bash
dsh-assistant upgrade --dry-run --check-target
```

核对目标提交、当前 DSH、目标 DSH、运行时复用与兼容性。本次是 `0.4.0-alpha.1` → `0.4.0-alpha.1`，预期 `runtimeReuse=true`、`compatibility.class=bidirectional`。正在运行的实例还应显示 `unitRunning=true`。

若目标 DSH 不同、兼容性未知，或 stable 指向更早的版本，先停止本次流程，另行评估跨基座迁移、数据写入与恢复方案。不要直接去掉保护参数重试。

### 4.2 准备候选制品

**本次使用下面这一条。** `--no-upgrade-dsh` 限制目标必须使用当前 DSH 版本。

```bash
dsh-assistant upgrade --prepare --no-upgrade-dsh
```

如果要固定 Dev 预检时的提交，改用 `dsh-assistant upgrade --prepare --channel dev --ref 完整提交号 --no-upgrade-dsh`，将“完整提交号”替换为预检输出的完整 Git 提交。两种准备方式选一种即可。

### 4.3 读懂输出，准确找到 planId

以下摘自服务器输出，用户主目录统一写为 `$HOME`。**这是历史记录，不要粘贴到终端运行。**

```text
upgrade: 已准备计划 plan-1798188299-3ee0dac8e5
upgrade: 目标助手    git c485202c39e8a17451e1ca6979af040bd066acba
upgrade: 目标代      gen-dca2d40570792263
upgrade: DSH 运行时  dsh-0.4.0-alpha.1-linux-aarch64-abi147-554d948e49ba5760（复用=true）
upgrade: 兼容性      bidirectional
upgrade: 下一步      dsh-assistant upgrade --maintenance --plan plan-1798188299-3ee0dac8e5 --home "$HOME/.dsh-assistant"
```

**本例第一行里的 `plan-1798188299-3ee0dac8e5` 就是 planId。必须完整保留 `plan-` 前缀、两段字符和中间的连字符。**

| 在输出中找哪一行 | 本例的值 | 用途 | 能填在 `--plan` 后面吗 |
| --- | --- | --- | --- |
| **已准备计划** | **`plan-1798188299-3ee0dac8e5`** | 标识本次已经准备好的切换计划 | **可以，只用这一项** |
| 目标助手 | `git c485202…` | 识别将要部署的代码版本 | 不可以 |
| 目标代 | `gen-dca2d40570792263` | 切换后与活动代和心跳核对 | 不可以 |
| DSH 运行时 | `dsh-0.4.0-alpha.1-linux-aarch64-…` | 识别宿主版本、架构和运行时 | 不可以 |
| 兼容性 | `bidirectional` | 描述本次计划的数据兼容性 | 不可以 |

**没有出现“已准备计划”时不要继续。** 如果提示目标已生效，就无需切换。若准备失败，处理错误后重新准备。计划默认有效期为 24 小时，成功执行后不能复用。通道、绑定目录、版本锁、活动代或相关配置变化后应重新准备。

## 5. 执行维护切换，服务会短暂停止

**推荐方法：直接复制本次输出最后一行中从 `dsh-assistant` 开始到行尾的内容。** 不复制 `upgrade: 下一步`，也不用自己填写编号。终端自动换行时，整条命令仍是一行。

本次历史命令如下，仅用于对照。第一行输出中的编号和这里 `--plan` 后面的编号完全相同。

```text
dsh-assistant upgrade --maintenance --plan plan-1798188299-3ee0dac8e5 --home "$HOME/.dsh-assistant"
```

**如果只复制了第一行的计划编号**，默认数据根用户也可以运行下面的交互命令。看到提示后只粘贴自己这次的完整编号，按回车。自定义数据根请使用 CLI 输出的完整命令。

```bash
read -r -p '请粘贴本次 plan- 开头的完整计划编号：' PLAN_ID
if [[ "$PLAN_ID" =~ ^plan-[0-9]+-[0-9a-f]+$ ]]; then
  dsh-assistant upgrade --maintenance --plan "$PLAN_ID" --home "$HOME/.dsh-assistant"
else
  echo '编号格式不正确，未执行升级。请复制“已准备计划”后面的完整编号。'
fi
```

**以上两种方式只执行一次。** 切换前确认目标与预检一致，已进入维护窗口。正常运行中的服务由 CLI 负责停止、切换 Profile、启动候选、核验心跳并提交活动代，随后更新 repo 和回执。不要同时手动重启服务。

本次成功输出为：

```text
upgrade: 已提交目标代 gen-dca2d40570792263（DSH 0.4.0-alpha.1）（committed）
```

看到 `committed` 后进入验收。若出现 `rolled_back`，说明候选未保留，先检查旧代服务。若出现 `needs_attention` 或执行中断，转到第 8 节，不要先清理文件。

## 6. 升级后验收

```bash
dsh-assistant channel status
dsh-assistant health
dsh-assistant doctor
readlink -f ~/.dsh-assistant/repo
systemctl --user is-active dsh-assistant.service
systemctl --user is-enabled dsh-assistant.service
```

| 验收项 | 通过条件 |
| --- | --- |
| 代码版本 | `channel status` 的当前版本与准备阶段目标提交一致 |
| 部署代 | 准备阶段目标代、已提交代、运行中心跳代三者一致 |
| repo | 状态显示“一致”，`readlink -f` 指向新制品，不能仍指向旧版 |
| 进程 | `healthy`，MainPID、心跳 PID 和 host.pid 一致，心跳新鲜 |
| 服务 | 与升级前期望一致。本例为 `active`、`enabled` |
| 业务 | 在获准的测试聊天中核对真实收发、旧会话接续、模型回复及定时任务投递 |

如果服务原本停止，离线提交后可以显示“待首次启动验证”。确认允许启用该实例且没有重复消费账号后，再运行：

```bash
dsh-assistant service start
dsh-assistant upgrade --verify-start
dsh-assistant health
```

判读提示：

- `candidate` 是进程启动时的模式。结合 `committed`、活动代与运行代是否一致来判断结果。
- 制品目录可能不带 `.git`。以活动代、提交记录和实际链接目标为准。
- Telegram 显示在线只能证明连接器状态。旧环境变量探针显示“网关 200”只表示模型列表接口返回 HTTP 200，不能证明指定模型实际推理成功。

## 7. 清理旧版本

### 7.1 先看占用和可清理对象

```bash
df -h "$HOME"
du -sh ~/.dsh-assistant/{releases,runtimes,deployments,staging,rollback,quarantine} 2>/dev/null
du -sh ~/.dsh-assistant/releases/* ~/.dsh-assistant/runtimes/* 2>/dev/null
dsh-assistant gc
dsh-assistant gc --json
```

`gc` 默认只读。报告中的 `reclaimable` 是可清理对象，`protected` 是保护对象及原因，`reclaimableBytes` 是估算字节数。若已安装 jq，可用以下命令只看重点：

```bash
dsh-assistant gc --json | jq '{reclaimableBytes, reclaimable}'
dsh-assistant gc --json | jq '.protected[] | {category,id,reasons}'
```

当前活动代、上一可恢复代及其引用的制品和运行时、repo 指向的制品、未决事务、运行进程和未过期计划引用的对象会受到保护。对象目录中的 `.keep` 标记也会阻止该对象被回收。保留上一版 `d6a7d8d` 正常。若当前或预期回滚的对象出现在可清理清单中，停止并核对清单和活动指针。

### 7.2 移入隔离区，保留恢复机会

确认升级验收通过、没有未完成事务，且预览清单符合预期后执行：

```bash
dsh-assistant gc --apply
dsh-assistant health
dsh-assistant channel status
du -sh ~/.dsh-assistant/quarantine/* 2>/dev/null
```

`--apply` 会重新计算引用并把可回收对象移动到 `~/.dsh-assistant/quarantine/` 下的批次目录。**这一步通常不会释放磁盘空间。** 发现异常时保留隔离区和日志，先核对引用，避免直接覆盖活动目录。

### 7.3 永久释放空间，单独执行

**不可逆操作。** 先核对所有隔离批次，确认无需恢复。可根据磁盘余量保留几天观察，程序没有自动等待期。以下命令会删除隔离区的**全部历史批次**，没有二次确认。不要把它和 `--apply` 放在同一条命令中。

```bash
dsh-assistant gc --purge-quarantine
```

清理后复核：

```bash
df -h "$HOME"
du -sh ~/.dsh-assistant
dsh-assistant gc
dsh-assistant health
```

实际释放空间以文件系统结果为准。GC 不负责清理独立备份目录、用户会话、工作区、身份或记忆。不要直接删除 `releases`、`runtimes`、`deployments`、`rollback` 或 `repo`。

## 8. 异常处理与回滚

按症状选择操作，不要逐行执行所有恢复命令。

| 现象 | 操作 |
| --- | --- |
| 准备失败或计划过期 | 排除原因，重新执行 `upgrade --prepare --no-upgrade-dsh`，使用新编号 |
| 切换中断、事务未完成 | 使用负责该事务的 CLI 执行 `dsh-assistant upgrade --recover`，随后检查状态 |
| 显示 `needs_attention` | 保留事务目录、日志和数据，先确认兼容性与业务写入，勿强制降级 |
| 已提交，但业务异常 | 核实上一代材料和数据兼容性，在维护窗口执行 `dsh-assistant upgrade --rollback` |
| 活动代正确，受管 repo 缺失或滞后 | 先确认没有未决事务，再执行 `dsh-assistant upgrade --repair-repo`。未知链接或自管目录需人工核实 |
| 服务启动失败 | 查看下方日志，核查用户单元、PATH、运行时和 Profile |

```bash
journalctl --user -u dsh-assistant.service -n 100 --no-pager
dsh-assistant channel status
dsh-assistant health
```

部署回滚不会恢复旧 CLI 或重置业务数据。不要手工编辑 `active.json`、清空升级事务目录或将旧配置直接覆盖到运行中的实例。

## 9. 日常维护速查

以下新选项需要在 v2026.12.25 之后更新 CLI。先用 `dsh-assistant upgrade --help` 和 `dsh-assistant gc --help` 核对支持情况。旧 CLI 继续使用上面的分阶段流程。

### 9.1 交互式维护

```bash
dsh-assistant status
dsh-assistant upgrade --check
```

`status` 汇总通道、最近一次维护事务结果和实时健康。服务未运行或健康降级时返回非零。检查命令只读，按已配置通道解析目标。Dev 比较 Git 提交，Release 比较标签和制品摘要。仅在 Dev 两端可比较、基座一致且差异只涉及根目录 README.md 或 docs 下的 Markdown 时建议跳过部署。local 的未提交内容以准备结果为准。目标声明的最低 CLI 协议高于当前值时，先更新 CLI。旧版未声明协议的制品仍需通过原有检查。

确认需要更新且基座不变时执行以下命令。

```bash
dsh-assistant upgrade --prepare --confirm --no-upgrade-dsh
```

准备后输入小写 `yes` 才会切换，其他输入只保留计划。非交互终端不会切换。等待确认期间不会占用升级锁，切换时重新核验计划。升级后再执行第 6 节验收。

### 9.2 IM 手动维护

管理员从原聊天发送 `/upgrade check`。已是目标版本或仅文档变更时不发停服确认。满足同基座、运行时复用和双向兼容条件时，在五分钟内按提示确认，或发送 `/upgrade cancel` 取消待确认请求。确认码和计划编号是两种不同的标识。

确认后独立维护单元使用 CLI 校验目标、准备并切换。使用 `/upgrade status` 查询结果。事务回执包含计划编号时会在原聊天展示，回滚后以实际生效代为准。收不到回执时先核对本机 `status` 和 `logs/upgrade-<请求编号>.log`，不要重复提交。需要本机维护时按第 4 节处理。更新 CLI 后还需部署新版助手，消息端才能使用新交互。

### 9.3 按历史快照保留

```bash
dsh-assistant gc --keep 3
```

按回滚快照的 savedAt 从新到旧保护三个历史代，不计活动代，上一代可计入这三个。关联的运行时、制品和回滚材料一起保护。没有快照的准备计划不计入此数，原有保护规则仍生效。保留材料不保证满足回滚兼容条件。

确认预览后执行 `dsh-assistant gc --keep 3 --apply`，每次都要带相同的保留参数。隔离区永久删除仍按第 7.3 节单独执行，不能与 `--keep` 共用。

### 9.4 一次准备并切换

已经完成首次升级、CLI 兼容、同基座且确认允许停服时，可以将准备和切换合并。这条路径与第 4、5 节二选一，不需要手填 planId。

```bash
dsh-assistant upgrade --dry-run --check-target
```

确认目标后再执行：

```bash
dsh-assistant upgrade --maintenance --sync --no-upgrade-dsh
dsh-assistant health
dsh-assistant channel status
```

需要同时更新 DSH 时，先单独评估兼容性和恢复条件，再使用分阶段的 `dsh-assistant upgrade --prepare`。本次同基座演练没有验证跨基座升级。

## 10. 本次服务器实测记录

| 项目 | 服务器返回结果 |
| --- | --- |
| 平台 | Linux ARM64，Node ABI 147 |
| 助手提交 | `d6a7d8d` → `c485202c39e8a17451e1ca6979af040bd066acba` |
| 制品来源及通道 | 本地快照 → Git 制品，更新通道保持 dev |
| 已消费的计划编号 | `plan-1798188299-3ee0dac8e5` |
| 新部署代 | `gen-dca2d40570792263` |
| DSH | 复用 `0.4.0-alpha.1`，兼容性 `bidirectional` |
| repo 旧目标 | `releases/local-d6a7d8d92b3f-61b6275bcef3f75f` |
| repo 新目标 | `releases/git-c485202c39e8-1e60a64ed5be4784` |
| 服务与健康 | `committed`、`healthy`、`active`、`enabled`，运行代与提交代一致 |
| 业务证据 | Telegram 连接器在线，网关 HTTP 200，诊断可见会话、记忆及调度文件 |

本次未提供真实 IM 往返、模型推理、定时任务投递、服务器回滚或 GC 删除结果。上述操作需分别验收。
