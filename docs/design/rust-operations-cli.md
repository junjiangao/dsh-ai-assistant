# Rust 运维 CLI

`dsh-assistant` 是本项目的 Linux 运维入口。参考 Hermes Agent 把升级、服务管理和备份放在同一个 CLI 的做法。
DSH 继续提供模型运行、会话、调度和 Cordis 插件宿主，现有 JavaScript 插件继续使用 DSH 接口。

| 命令 | 当前职责 |
| --- | --- |
| `install`、`doctor` | 调用现有部署脚本完成安装和诊断。 |
| `upgrade` | Rust 探测安装来源。部署脚本核对 systemd 与 preset 并执行升级。 |
| `service status\|start\|stop\|restart` | 操作 `dsh-assistant.service` 的 systemd 用户单元。 |
| `backup --output <路径>` | Rust 管理人可读的命令入口、运行锁、归档范围和原子发布，调用 GNU tar 生成 gzip 归档。 |

安装、升级和诊断需要可读的项目 checkout。CLI 从 `--repo`、`DSH_ASSISTANT_REPO` 或当前目录向上定位。
服务管理和离线备份可独立运行。数据根优先取 `--home`，其次是 `ASSISTANT_HOME`，默认是 `~/.dsh-assistant`。

## 升级探测

从 `dsh-assistant upgrade` 进入时，Rust 根据 npm 全局前缀、pnpm 全局 shim 与依赖清单、或 DSH 源码 checkout 识别安装。
pnpm 10 的共享全局项目和 pnpm 11 的独立安装代次都通过 shim 与清单里的 bin 入口相互确认。
探测读取 `PNPM_HOME` 以及环境变量或用户配置中的绝对全局目录和 bin 路径。
从 PATH 探测且发现 npm、pnpm 两份全局安装时，需要明确指定 `--dsh-bin`。

`--dry-run` 从包清单读取版本，不启动 DSH、npm、pnpm 或 Corepack。源码校验只读本地 Git，继续检查目标 tag 与 preset。
正式升级核对 `dsh --version`；即将更新 pnpm 全局包时，还核对当前 pnpm 返回的 bin 与全局根和磁盘探测一致。
直接运行 `deploy/upgrade.sh` 会走原有兼容路径，其 dry-run 仍可能调用 pnpm。

## 备份与恢复演练

备份前停止目标实例，并等待同一数据根的 `--once` 或安装操作结束。备份期间 CLI 持有 `run/host.pid`，
与 DSH daemon 的单实例锁互斥。遇到仍存在的 PID 锁时先确认进程状态，再处理残留锁。
归档写到数据根外已存在的目录，文件权限为 0600，同名文件会保留。

`data/` 包含数据根里的身份、记忆、会话、调度、通道状态、工作区和 profile 清单。跳过 `run/`、
`backups/`、`dsh-releases/`、profile 的 `node_modules` 和会话锁。目录树内的符号链接保留原目标。
传入 `--include-env` 时，另外把 `$ASSISTANT_CONFIG_DIR/env` 保存为 `config/env`，默认配置目录是 `~/.config/dsh-assistant`。
归档可能包含会话内容和 DSH 凭据，按敏感文件保存。

在同版本 DSH 和相应项目 checkout 中，将自己生成的归档解到一个新目录：

```sh
recovery="$(mktemp -d)"
tar -xzf ./assistant-backup.tar.gz -C "$recovery"
profile_lock="$recovery/data/profiles/assistant/pnpm-lock.yaml"
if [ -f "$profile_lock" ]; then
  mv "$profile_lock" "$recovery/original-profile-pnpm-lock.yaml"
fi
mkdir -p "$recovery/config"
ASSISTANT_CONFIG_DIR="$recovery/config" dsh-assistant install --home "$recovery/data" --no-systemd
```

原 lockfile 保存在恢复目录中供核对。pnpm 的 `file:` 解析记录是相对于原 profile 的路径，换目录后需根据清单重建。
若原 profile 使用 `link:` 模式，安装时加 `--link`。迁移机器时核对 env 中的本机路径和凭据，以及历史会话记录引用的工作目录。
真实恢复演练还需确认目标实例可读取原会话和调度状态，再按部署安排切换用户服务。

## 后续迁移

下一阶段由 Rust 接管停机门禁、包更新、profile 刷新和启动后验收。保留现有三路升级回归，逐一核对执行顺序与失败处理。
