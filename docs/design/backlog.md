# Backlog（滚动清单）

此清单记录尚未完成的能力验证与候选工作。实现限制及权威未验证项见 [`docs/notes/implementation-notes.md`](../notes/implementation-notes.md)。完成代码变更后运行 `pnpm verify`。

## 待做

### 真实第三方 MCP server

通过 DSH 插件机制配置需要凭据的 MCP server，验证工具发现、断线恢复与单工具失败隔离。当前项目不捆绑 MCP server。

### Telegram 真实环境验收

验证群组话题角色、命令菜单、typing 状态，以及 `/compact` 和 `/goal` 在真实 DSH 会话中的结果。

### 完整恢复演练

在隔离测试实例中验证备份恢复，包括依赖重新安装后会话、profile 与调度状态可用。

### 定时推送与语音转写真机验收

在部署环境验证 `schedule` 的 `new`/`new_once` 目标经 `/notify here` 推送到话题，
以及真实 Telegram 语音消息经过本地 whisper 或 OpenAI 兼容服务转写后的内容质量与超时行为。

### 企业微信通道真机验收

在企业微信后台配置回调 URL（经本机反代/隧道）、验证 GET 校验与加密 POST；检查频控退避、媒体上传大小限制、
「微信插件」在个人微信里的收发，以及没有 inline keyboard 时"回复请求短号 + 序号"（如 `A1-1 1`）审批的真实可用性。

### Web 控制台验收

在真实浏览器里验证控制台（127.0.0.1 + SSH 端口转发）的会话操作、审批/提问交互与 SSE 重连，
并确认与 Telegram 通道并存时同一会话的请求只由一侧认领。

## 候选能力

- 支持更多消息通道（飞书、Slack、Discord 等），并为每种通道明确定义授权和路由规则。

## 当前不计划

- 对外监听端口，或把 Web 控制台暴露到非 loopback 地址（远程访问一律 SSH 端口转发）。
- 自行维护"禁用表现层"的 row 名单（Web 控制台保留上游实现，只钉 loopback）。
- 未经 owner 授权的群组成员访问。
- 自动修改主机安全策略或提供整机隔离。
