# 安装与部署指南

本文档说明 `dsh-assistant` CLI 与 `deploy/install.sh` 的职责关系，以及在空白 Linux 主机上的权限边界与完整安装步骤。

---

## 1. CLI 与 `deploy/install.sh` 的关系

`dsh-assistant`（Rust CLI）与 `deploy/install.sh` 属于**上层统一入口与底层安装执行器**的关系，默认安装路径均指向同一份本地缓存（`~/.dsh-assistant/repo`）：

| 组件 | 定位 | 主要职责 |
|---|---|---|
| `dsh-assistant`（Rust CLI，`src/`） | 统一运维与生命周期入口 | 定位仓库（`--repo` → `DSH_ASSISTANT_REPO` → 当前目录 → `$DSH_HOME/repo`）；首次安装无本地 checkout 时从 GitHub 克隆到 `$DSH_HOME/repo`，再调用其中的 `deploy/install.sh`；另负责跨版本升级事务与回滚（`upgrade`）、归档备份与恢复（`backup` / `restore`）、服务快捷操作（`service`）与 Web 快捷入口（`web`）。 |
| `deploy/install.sh` | 底层 Profile 与单元安装脚本 | 同步/更新 `$DSH_HOME/repo` 本地缓存（`--local` / `--link` 时使用本地 checkout）、校验 `@deepseek-ai/dsh` 基线版本、初始化数据与配置目录权限、写入不覆盖已有内容的模板文件、安装 `@junjiangao/assistant-bundle` 快照、生成 preset 并渲染 `systemd --user` 服务单元。 |

调用关系：

- 运行 `dsh-assistant install` 时，CLI 定位或拉取仓库后，将参数透传给 `deploy/install.sh` 完成实际安装；
- 在没有 Rust 工具链的主机上，可直接克隆仓库并运行 `./deploy/install.sh` 完成同样的部署；
- 执行 `dsh-assistant upgrade` 时，始终以对应 checkout 自身为准（内部传递 `--local`），不会在升级途中切换远端代码。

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
- **Node.js 运行时**：Node.js 22+（支持 Node 22–26）与 `pnpm`
- **DSH 基线版本**：`@deepseek-ai/dsh@0.2.3-alpha.3`
- **Rust / Cargo（可选）**：Rust >= 1.74，仅构建或安装 `dsh-assistant` CLI 时需要

---

## 3. 空白机器标准安装流程

### 方式 A：使用 `dsh-assistant` CLI（推荐，无需预先手动克隆）

1. **安装 DSH 基线版本**：

   ```sh
   pnpm add -g @deepseek-ai/dsh@0.2.3-alpha.3
   ```

2. **安装 `dsh-assistant` CLI**（可直接从 GitHub 安装，或在本地源码目录执行 `cargo install --path . --locked`）：

   ```sh
   cargo install --git https://github.com/junjiangao/dsh-ai-assistant.git --locked
   ```

3. **执行安装**：

   ```sh
   dsh-assistant install
   ```

   该命令会自动将仓库同步至 `~/.dsh-assistant/repo`，随后执行其中的 `deploy/install.sh` 完成目录初始化、bundle 快照安装、preset 生成和 `systemd --user` 单元注册。

### 方式 B：不使用 Rust CLI，直接运行 `deploy/install.sh`

1. **安装 DSH 基线版本**：

   ```sh
   pnpm add -g @deepseek-ai/dsh@0.2.3-alpha.3
   ```

2. **克隆仓库并安装**：

   ```sh
   git clone --depth 1 https://github.com/junjiangao/dsh-ai-assistant.git
   cd dsh-ai-assistant
   ./deploy/install.sh
   ```

   > 若希望直接基于当前克隆目录安装而不维护 `~/.dsh-assistant/repo` 缓存，可执行 `./deploy/install.sh --local`。

### 常用安装选项速查

| 选项 | 说明 |
|---|---|
| `--local` | 使用当前项目 checkout，不联网拉取远端仓库 |
| `--offline` | 不联网，仅复用已有的 `$DSH_HOME/repo` 本地缓存 |
| `--link` | 使用当前 checkout 的工作区包以 `link:` 协议挂载（用于本地开发调试） |
| `--repo-url <url>` | 指定仓库地址（也可通过 `DSH_ASSISTANT_REPO_URL` 设置） |
| `--ref <branch-or-tag>` | 指定分支或标签（也可通过 `DSH_ASSISTANT_REPO_REF` 设置） |
| `--home <dir>` | 指定数据根（默认 `~/.dsh-assistant`，也可通过 `ASSISTANT_HOME` 设置） |
| `--no-systemd` | 跳过 `systemd --user` 单元写入与启用（适用于无 systemd 环境） |
| `--dry-run` | 打印将执行的安装计划，不修改磁盘文件 |

---

## 4. 配置运行凭据与模型

1. 编辑 `~/.config/dsh-assistant/env`，并确认权限保持为 `0600`：

   ```sh
   chmod 600 ~/.config/dsh-assistant/env
   ```

   - 配置至少一个消息通道：
     - **Telegram**：设置 `TELEGRAM_BOT_TOKEN` 与 `TELEGRAM_ALLOWED_USERS`；
     - **企业微信智能机器人**：设置 `DSH_WECOM_MODE=bot`、`DSH_WECOM_BOT_ID`、`DSH_WECOM_BOT_SECRET` 与 `DSH_WECOM_ALLOWED_USERS`。
   - 设置 Web 控制台访问令牌 `DSH_WEB_AUTH_TOKEN`（用于回环地址访问鉴权）。

2. 按需通过 DSH 配置模型供应商（或启动后在仅监听 `127.0.0.1` 的 Web 控制台中完成模型与备用模型配置）。

---

## 5. 启动与验收

1. **运行环境与配置自检**：

   ```sh
   dsh-assistant doctor
   # 未使用 CLI 时可运行：
   # ~/.dsh-assistant/repo/deploy/bin/doctor.sh
   ```

2. **启动并设为开机自启**：

   ```sh
   dsh-assistant service start
   dsh-assistant service status
   ```

   或直接使用 `systemd --user`：

   ```sh
   systemctl --user enable --now dsh-assistant.service
   systemctl --user status dsh-assistant.service
   ```

3. **查看运行日志与访问 Web 控制台**：

   ```sh
   journalctl --user -u dsh-assistant.service -f
   ```

   Web 控制台默认绑定 `127.0.0.1:18080`；在远程主机部署时，可通过 SSH 端口转发访问：

   ```sh
   ssh -N -L 18080:127.0.0.1:18080 <remote-host>
   ```

---

## 6. 常见问题与排错

- **DSH 版本不匹配**：`deploy/install.sh` 会校验 `dsh --version` 是否与 `deploy/gen-preset.mjs` 中的基线版本一致。执行 `pnpm add -g @deepseek-ai/dsh@0.2.3-alpha.3` 后重新运行安装即可。
- **无 `systemd --user` 会话**：在容器或未启用用户级 systemd 的环境下，安装时添加 `--no-systemd`，改由前台运行 `dsh --profile assistant` 或自行托管进程。
- **登出终端后服务停止**：确认已执行 `loginctl enable-linger "$USER"`。
- **误删 `~/.dsh-assistant/repo` 缓存**：服务单元的 `ExecStartPre` 依赖该目录中的脚本；重新执行 `dsh-assistant install` 即可自动恢复缓存。
