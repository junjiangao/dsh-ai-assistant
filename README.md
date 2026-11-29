# dsh-ai-assistant

基于 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 构建的个人 AI 助理部署方案。

在完整保留 DSH 会话、工具、预设与本机 Web 控制台的基础上，提供多 IM 通道接入、跨会话长期记忆、定时任务主动推送、语音转写以及单服务常驻运行能力。

## 核心能力

| 能力 | 说明 |
|---|---|
| **多通道接入** | 内置 **Telegram**（Bot API 长轮询，支持群组话题与流式回复）及可选的 **企业微信 / 微信** 通道，统一受 owner 白名单与投递治理约束。 |
| **本机 Web 控制台** | daemon 模式下同步提供 DSH Web UI，仅绑定回环地址，远程维护通过 SSH 端口转发访问；IM 与 Web 会话审批自动隔离分流。 |
| **跨会话长期记忆** | 维护长期事实与用户偏好两类记忆文档，按需注入对话上下文并提供受控读写工具。 |
| **定时推送与指令** | 支持将独立定时任务的产出推送至指定聊天，提供 `/status`、`/usage`、`/retry`、`/notify` 等快捷命令。 |
| **语音消息转写** | 可选接入兼容的外部转写接口或本地命令，自动转写语音内容并保留原始附件。 |
| **常驻与自愈** | 单一 systemd 用户服务托管，内置进程健康监测与异常自动恢复机制。 |

## 环境要求

- **操作系统**：Linux（常驻运行需可用的 `systemd --user` 会话）
- **运行时**：Node.js >= 22.18、pnpm 10
- **DSH 基线**：`@deepseek-ai/dsh@0.2.3-alpha.3`（安装脚本会校验本机 DSH 版本与项目基线一致）
- **网络**：启用真实 IM 通道时需具备对应平台的连通性

## 快速开始

### 1. 安装依赖与 Profile

```sh
pnpm add -g @deepseek-ai/dsh@0.2.3-alpha.3
pnpm install
./deploy/install.sh
```

> 本地开发可使用 `./deploy/install.sh --link` 挂载工作区本地包。更新代码后重新执行安装脚本并重启服务即可生效。

### 2. 配置环境变量

参照 [deploy/templates/env.example](deploy/templates/env.example) 创建并编辑环境文件，务必限制文件权限为 `600`，切勿将凭据提交至仓库。

### 3. 自检并启动服务

```sh
./deploy/bin/doctor.sh
systemctl --user restart dsh-assistant.service
```

### 4. 访问 Web 控制台

Web 控制台仅监听本机回环地址，禁止直接对外暴露。远程访问请通过 SSH 端口转发：

```sh
ssh -N -L <local-port>:127.0.0.1:<web-port> <remote-host>
```

> 一次性执行（`--once`）与诊断模式（`--doctor`）不启动 Web 服务。

## 配置概览

完整配置项与说明见 [deploy/templates/env.example](deploy/templates/env.example)。

| 配置类别 | 常用变量 | 说明 |
|---|---|---|
| **模型与权限** | `DEEPSEEK_API_KEY`、`DSH_PERMISSION_MODE` | 模型凭据（留空可复用 DSH 凭据库）与 DSH 文件写入策略（默认工作区受限模式） |
| **Web 控制台** | `DSH_ASSISTANT_WEB_PORT` | 本机回环监听端口 |
| **Telegram 通道** | `TELEGRAM_BOT_TOKEN`、`TELEGRAM_OWNER_ID` | Bot 凭据与 owner 授权白名单 |
| **企业微信 / 微信** | `DSH_WECOM_MODE`、`DSH_WECOM_ALLOWED_USERS` | 默认关闭；启用时须配置运行模式、授权白名单及对应凭据，入站回调仅监听回环地址 |
| **定时推送** | `DSH_ASSISTANT_NOTIFY_ROUTE` | 独立定时任务的默认 IM 推送路由（可由 `/notify` 覆盖） |
| **语音转写（STT）** | `DSH_ASSISTANT_STT_URL` / `DSH_ASSISTANT_STT_CMD` | 可选；二选一，留空则仅保留音频附件 |

## 使用说明

### 常用聊天命令

- `/status`：查看服务运行状态与通道健康概况
- `/usage`：查看当前会话用量统计
- `/retry`：重试最近一次失败或中断的请求
- `/notify here | off | auto | status`：管理定时任务结果的 IM 推送目标

### 权限与安全模型

- **最小权限与审批**：默认遵循 DSH 工作区写入限制与显式审批策略，不在主机层提供额外系统隔离。所有聊天入口严格校验 owner 白名单，未授权用户无法触发助理能力或下载附件；审批请求仅单次有效，超时、取消或重启后自动失效。
- **网络收敛**：Web 控制台与可选回调入口默认仅监听 `127.0.0.1`，公网接入由部署者自行通过反向代理或加密隧道控制边界。
- **MCP 插件**：遵循 DSH 原生插件机制，本仓库不捆绑第三方 MCP Server。

### 运维与诊断

- 运行 `./deploy/bin/doctor.sh` 检查运行环境、通道配置、记忆容量与服务健康状态。
- 通过 `systemctl --user status dsh-assistant.service` 或 `journalctl --user -u dsh-assistant.service` 查看服务状态与日志。
- 版本升级用 `./deploy/upgrade.sh`：先 `--dry-run` 只读预检并打印计划，确认后加 `--maintenance` 执行；源码模式再加 `--dsh-source <官方仓库目录>`，其它开关见 `--help`。三种失败结果含义不同——预检失败不会碰正在运行的进程，安装阶段失败则保持停机等修好重跑，拉起后的自检失败会返回非零并保留现场（不做重启循环）。

## 仓库结构

```text
packages/
  channel-core/       # 通道无关的会话路由、投递治理、审批与健康监测
  channel-telegram/   # Telegram 适配器
  channel-wecom/      # 企业微信 / 微信适配器（可选）
  assistant-startup/  # 启动器、身份装配与诊断入口
  assistant-memory/   # 长期记忆管理与读写工具
  assistant-bundle/   # DSH bundle 与 preset 快照
deploy/               # 安装脚本、preset 生成器、诊断脚本与 systemd 模板
docs/                 # 架构设计与接口文档
```

## 开发与验证

```sh
pnpm install
pnpm verify          # 类型检查 + 单元测试 + preset 快照校验
pnpm test            # 仅运行单元测试
pnpm typecheck       # TypeScript 类型检查
pnpm check:preset    # 核对 preset 快照
```

> 自动化测试基于本地模拟宿主运行；真实通道、模型调用与 systemd 托管场景需在目标环境中单独验收。

## 许可证

[MIT](LICENSE) © 2026 junjiangao

派生 preset 的上游版权与许可见 [packages/assistant-bundle/THIRD_PARTY_NOTICES.md](packages/assistant-bundle/THIRD_PARTY_NOTICES.md)。
