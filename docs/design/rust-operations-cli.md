# Rust 运维 CLI

`dsh-assistant` 是本项目的 Linux 运维入口。参考 Hermes Agent 把升级、服务管理和备份放在同一个 CLI 的做法。
DSH 继续提供模型运行、会话、调度和 Cordis 插件宿主，现有 JavaScript 插件继续使用 DSH 接口。

| 命令 | 当前职责 |
| --- | --- |
| `install`、`doctor` | 调用部署脚本完成安装和诊断，首次安装支持从 GitHub 自举。 |
| `upgrade` | Rust 探测安装来源、管理升级锁和回滚点、停启服务，并在独立前缀准备目标运行时。部署脚本负责 Profile 刷新与运行验收。 |
| `service status\|start\|stop\|restart` | 操作 `dsh-assistant.service` 的 systemd 用户单元。 |
| `web` | 启动用户单元，从本次启动日志取得登录地址并调用本机浏览器。 |
| `backup --output <路径>` | Rust 管理人可读的命令入口、运行锁、归档范围和原子发布，调用 GNU tar 生成 gzip 归档。 |

安装、升级和诊断会依次查找 `--repo`、`DSH_ASSISTANT_REPO`、当前目录及其上级和数据根下的 `repo`。首次安装可建立该缓存，升级和诊断使用已找到的 checkout。安装来源和选项见[安装指南](../install.md)。
服务管理、Web 和离线备份可独立运行。部署和备份命令的数据根优先取 `--home`，其次是 `ASSISTANT_HOME`，默认是 `~/.dsh-assistant`。

## 升级探测

从 `dsh-assistant upgrade` 进入时，Rust 根据 npm 全局前缀、pnpm 全局 shim 与依赖清单、或 DSH 源码 checkout 识别安装。
pnpm 10 的共享全局项目和 pnpm 11 的独立安装代次都通过 shim 与清单里的 bin 入口相互确认。
探测读取 `PNPM_HOME` 以及环境变量或用户配置中的绝对全局目录和 bin 路径。
从 PATH 探测且发现 npm、pnpm 两份全局安装时，需要明确指定 `--dsh-bin`。

`--dry-run` 从包清单读取版本，不启动 DSH、npm、pnpm 或 Corepack。源码校验只读本地 Git，继续检查目标 tag 与 preset。
正式升级核对 `dsh --version`。受管的 npm/pnpm 跨版本升级通过 npm 把目标 DSH 安装在数据根下的独立发布前缀。
直接运行 `deploy/upgrade.sh` 使用原有兼容路径，其 dry-run 仍可能调用 pnpm。

运行中的实例用 `dsh-assistant upgrade --maintenance` 进入维护窗口。目标运行时准备后再停止旧服务，保存 Profile 和用户单元，校验新的启动进程、心跳与 doctor。失败时恢复旧配置并拉起升级前运行的实例。异常中断后可用 `dsh-assistant upgrade --recover --home <数据根>` 恢复。停启前会核对生效单元的文件和数据根是否对应本次事务，发现其他部署占用单元时保留恢复点。回滚点只覆盖本次管理的 Profile 与单元，历史会话和通道账本持续使用原数据根。`link:` 模式的代码仍指向部署 checkout。

## 备份与恢复演练

备份前停止目标实例，并等待同一数据根的 `--once` 或安装操作结束。备份期间 CLI 持有 `run/host.pid`，
与 DSH daemon 的单实例锁互斥。遇到仍存在的 PID 锁时先确认进程状态，再处理残留锁。
归档写到数据根外已存在的目录，文件权限为 0600，同名文件会保留。

`data/` 包含数据根里的身份、记忆、会话、调度、通道状态、工作区和 profile 清单。跳过 `run/`、
`backups/`、`dsh-releases/`、`repo/`、profile 的 `node_modules` 和会话锁。目录树内的符号链接保留原目标。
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
ASSISTANT_CONFIG_DIR="$recovery/config" dsh-assistant --repo /path/to/checkout install --local --home "$recovery/data" --no-systemd
```

原 lockfile 保存在恢复目录中供核对。pnpm 的 `file:` 解析记录是相对于原 profile 的路径，换目录后需根据清单重建。
若原 Profile 使用 `link:` 模式，安装时加 `--link`。归档中的 `config/env` 如存在，先检查其中的凭据和本机路径，再合并到恢复实例的配置文件中。迁移机器时还需核对历史会话记录引用的工作目录。
真实恢复演练还需确认目标实例可读取原会话和调度状态，再按部署安排切换用户服务。

## 后续迁移

进一步把 Profile 依赖准备移出维护窗口，并在真实 systemd 环境验证源代码、npm/pnpm 跨版本切换及失败回滚。单实例停止后模块连接需要重新建立。
