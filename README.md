# dsh-ai-assistant

把 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 放在自己的 Linux 工作环境里。从聊天发起工作，在 Web 查看同一个 DSH 会话，处理审批，查看任务和产物。

这里只有一个 `assistant` Profile。DSH 负责机器人准入、会话、模型与工具、工作区、沙箱、审批和调度。助手提供额外的平台协议、角色与任务、记忆、可选终稿投递和本机运维。

| 安装组合 | daemon 可用能力 |
| --- | --- |
| `core` | DSH Web 和原生 IM（飞书 / Lark、QQ），角色、身份、记忆、模型回退 |
| `full`（默认） | 以上功能，加 Telegram Bot API、企业微信、Discord、后台委派与可配置的语音转写 |

**无需接入机器人就能使用 Web。** 接入时先限定聊天和发送者。不同机器人、聊天、话题和发送者进入各自的 DSH 托管会话；角色和工作区也是会话范围的一部分。权限与审批在 DSH 中管理，助手不再提供设备配对。用 `/permission` 查看当前会话权限，切换范围见[原生 IM 配置](docs/notes/native-im.md)。

## 从当前源码开始

本分支锁定[预发布版 DSH 0.4.1-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.1-alpha.1)（`@deepseek-ai/dsh@0.4.1-alpha.1`）。适用于新的独立实例，已有部署请先阅读[切换说明](docs/install.md#从旧版切换)。源码说明不代表最新稳定包已经包含这些变化。

在本仓库根目录，以运行服务的普通用户执行。准备好 Node.js `^24.22.3 || >=26.13.1`、pnpm 12+、Rust 1.74+ 及 systemd 用户会话（无需预先安装全局 DSH，安装器会在实例目录内自动准备私有 DSH 运行时）：

```sh
export PATH="$HOME/.local/bin:$PATH"
cargo install --root "$HOME/.local" --path . --locked
# 也可直接下载 Release 预编译二进制，或：
# cargo install --git https://github.com/junjiangao/dsh-ai-assistant.git --root "$HOME/.local" --locked
dsh-assistant --repo "$PWD" install --channel source
dsh-assistant doctor
dsh-assistant service start
dsh-assistant web
```

Web 默认监听 `127.0.0.1:18080`，登录链接含凭据。先在 DSH 配好模型与工作区，再按[原生 IM 配置](docs/notes/native-im.md)添加机器人。需要限制访问时，推荐用本机配置首次创建，**不要先用会放行所有发送者和聊天的 Web 手工凭据表单创建**。

## 用法

- 发送普通消息开始工作。`/status` 查看会话，`/help` 查看宿主命令。要让机器人回复，需启用调度、选择可用模型并允许向聊天写入。
- `/agent list` 查看角色，`/agent use <角色>` 在同一工作区内切换。不同工作区可从 Web 新建角色会话，或启用委派后通过 `/task start <角色> <说明>` 交办。
- `/task list`、`/task status <编号>` 查看任务。执行完成、产物验收和消息送达是不同状态。`/task retry <编号>` 仅在明确未送达时补发，不重新执行。
- 持久偏好使用本地 Markdown 记忆；[Hindsight](docs/notes/hindsight-memory.md) 是可选项。语音保留原附件，可启用 [DSH 入站转写](docs/notes/native-im.md#语音转写)。
- `dsh-assistant health` 查看服务、插件激活状态与 IM 通道在线状态（区分本地 `plugins` 装配故障与外部 `im` 连接状态），`dsh-assistant logs -f` 跟踪日志，`dsh-assistant channel [status|set <stable|dev|source>]` 查看或切换更新通道。升级直接运行 `dsh-assistant upgrade`（见[升级与恢复](docs/install.md#升级与恢复)），会先按通道校验并更新 CLI（稳定版 Release 仅由与 `Cargo.toml` 对应的 SemVer tag 触发发布），再执行在线准备、停服切换与验收；配置好 DSH IM 管理员后，也可在聊天中发送 `/upgrade` 与 `/upgrade confirm` 触发 `stable`/`dev` 通道维护（含群话题），期间会短暂断线，不支持无损热切换。

[安装、备份与恢复](docs/install.md) · [原生架构](docs/design/native-im-architecture.md) · [重构验收](docs/design/native-im-parity.md) · [扩展平台](docs/notes/channel-extension-contract.md) · [开发约定](AGENTS.md) · [待办](docs/design/backlog.md)

## 许可证

[MIT](LICENSE) © 2026 junjiangao

派生 preset 的上游版权与许可见 [THIRD_PARTY_NOTICES.md](packages/assistant-bundle/THIRD_PARTY_NOTICES.md)。
