# Rust 运维 CLI

`dsh-assistant` 是本项目的 Linux 运维入口。参考 Hermes Agent 把升级、服务管理和备份放在同一个 CLI 的做法。
DSH 继续提供模型运行、会话、调度和 Cordis 插件宿主，现有 JavaScript 插件继续使用 DSH 接口。

| 命令 | 当前职责 |
| --- | --- |
| `install`、`upgrade`、`doctor` | 传递参数、环境和退出码给已有部署脚本，保留安装基线、升级门禁和渠道诊断。 |
| `service status\|start\|stop\|restart` | 操作 `dsh-assistant.service` 的 systemd 用户单元。 |
| `backup --output <路径>` | Rust 管理人可读的命令入口、运行锁、归档范围和原子发布，调用 GNU tar 生成 gzip 归档。 |

安装、升级和诊断需要可读的项目 checkout。CLI 从 `--repo`、`DSH_ASSISTANT_REPO` 或当前目录向上定位。
服务管理和离线备份可独立运行。数据根优先取 `--home`，其次是 `ASSISTANT_HOME`，默认是 `~/.dsh-assistant`。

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

下一阶段由 Rust 接管升级来源探测、停机门禁和执行顺序。先把 npm、pnpm 和源码布局的探测改为只读文件操作，
再移植执行阶段，并用现有三路升级回归核对行为。DSH 需要的 Node.js 启动与插件接口保留在宿主侧。
