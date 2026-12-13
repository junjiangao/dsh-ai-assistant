# 飞书、Lark 或 QQ：独立的原生 IM 入口

`assistant-native` 是可选的 DSH Profile。它用一个专用机器人接收一名指定用户在一个私聊中的消息，在指定工作区执行，审批与提问留在同一会话的 Web 页面。它不接管 Telegram、企业微信或 Discord，也不改变 `assistant` 的[设备配对要求](device-companion.md)。

## 配置并启动

使用与本份源码匹配的 DSH `0.3.0-rc.1`、全新空数据根和空闲的 Web 端口。不要与其他进程共用机器人。工作目录须为已存在的绝对路径，不能包含数据根。现有实例的凭据、会话、索引和收件箱都不需要复制。

将以下示例保存到仓库外的 `$HOME/native-im.json`，用实际值替换示例。所有字段都是字符串。模型和供应商 ID 应与该 DSH 实例的模型配置一致。

```json
{
  "platform": "feishu",
  "appId": "cli_example",
  "user": "ou_example",
  "chat": "oc_example",
  "cwd": "/work/project",
  "provider": "your-provider",
  "model": "your-model"
}
```

`platform` 可选 `feishu`、`lark` 或 `qq`。填写平台应用的原始 `appId`，以及适配器返回的 `sender.id` 和 `chat.id`，不是昵称或 DSH 会话 ID。飞书和 Lark 私聊通常分别为 `ou_…`、`oc_…`；QQ 私聊通常为用户 openid 和 `user:<openid>`。

在源码根目录生成独立 Profile 并安装依赖。使用独立进程环境，不要加载常规助手的环境文件：

```sh
native_home="$HOME/.dsh-assistant-native"
node deploy/native-im.mjs --home "$native_home" --config "$HOME/native-im.json"
DSH_HOME="$native_home" dsh plugin --profile assistant-native install
```

首次启动时，仅向下面的进程提供环境变量 `DSH_NATIVE_IM_SECRET`（机器人密钥）。不要写入 JSON、仓库或命令行参数。Connector 保存成功后，后续启动使用 DSH 凭据库。模型凭据另由 DSH 管理。

```sh
DSH_HOME="$native_home" DSH_ASSISTANT_WEB_PORT=18081 dsh --profile assistant-native
```

## 使用与停用

- 私聊发起工作，用 `/status` 查看会话 ID。在该实例的 Web 中按工作区和会话 ID 接续，处理提问与审批。用 `/new` 开新会话。普通 IM 身份不是设备签名。
- 对 IM 发起的工作，终稿只走原生输出，智能体的 IM 工具仅供读取。Web 发起的回合不自动转发到 IM。送达不明时先核对原聊天和 Web 中的结果，不重跑工作补通知。
- 停用时停止该独立进程，保留数据根。下次只需用同一数据根启动，不再执行生成命令。原 `assistant` 实例无需回迁、重装或切换凭据。确认旧入口已停止后才能让其他进程接管同一机器人。

此入口使用 DSH 实验性 [IM Bundle](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/im-bundle/cordis.patch.yml)。以上为本版配置与实现范围，不代表已用真实机器人验证，也不表示完整移植了 `assistant` 的命令、记忆或在线升级能力。
