# Discord 机器人接入

需要一个 Discord 应用和它自己的 **Bot Token**。本插件使用 Gateway v10 收事件，REST v10 回消息，不开公网回调、不使用用户账号 token。默认关闭，空 token 不连接 Discord。

1. 在 [Discord Developer Portal](https://discord.com/developers/applications) 创建应用；记下 **Application ID**，在 **Bot** 页生成 Bot Token。把机器人安装到目标服务器，授予 **View Channel、Send Messages**；如需在线程发言，另授 **Send Messages in Threads**。无需 Administrator、读取成员或开启特权 **Message Content Intent**。要用按钮，请保持应用的 **Interactions Endpoint URL** 为空，让组件交互通过 Gateway 投递。
2. 在 Discord 客户端开启开发者模式，复制自己的 **User ID**。若需群聊，复制每个获准的文字频道或线程的 **Channel ID**；仅允许父频道不会自动授权所有线程。
3. 全功能 Profile（`dsh-assistant install --bundle full`）已携带插件。编辑该实例的环境文件（默认 `~/.config/dsh-assistant/env`，权限 600），填入下列变量后重启该实例的服务。纯 Web 的 core 组合默认不加载任何通道。

```dotenv
DISCORD_BOT_TOKEN=<Bot Token，仅保存在实例私有环境文件>
DSH_DISCORD_APPLICATION_ID=<应用 ID>
DSH_DISCORD_OWNER_IDS=<用户 ID,另一用户 ID>
DSH_DISCORD_ALLOWED_CHANNEL_IDS=<频道 ID,线程 ID>
```

留空频道列表即仅接受 owner 的机器人私聊。服务器消息需要 **owner + 明确获准的当前频道／线程 + 正文 @机器人** 三者同时满足；不会因其他人的消息、机器人或 webhook 而触发。owner 为空时无人可用。如 Profile 对 `channel-core.config.owners.discord` 有显式配置，它覆盖环境中的 owner 列表。服务器内的回复对该频道成员可见；私人任务请用 DM。

**验收示例：** 先发私信「你好」，再在指定频道和线程分别发送「@机器人 你好」。三处各有独立会话，回复回到原处。要发 DSH 文本命令，可以输入「@机器人 /sessions」或私信「/sessions」；这不是 Discord 平台的原生斜杠菜单。闲置换会话、收据去重、终稿账本、提问和单次审批复用 channel-core。提问／审批按钮仅对相应 owner 和入口有效。消息禁用自动提及，终稿超过 2000 字符会拆分；模型工作时可显示输入提示，但不发送思考或工具日志作为进度。

**排障：** `--doctor` 可核对 token 对应的 Bot 与 Application ID，不能证明该 Bot 在某个频道有权限；`/status` 可看 Gateway 状态。DM 收不到时检查双方能否私信，群里收不到先核对实际线程 ID、@目标和机器人权限。Gateway 在同一进程断线时优先恢复会话，失效后重新识别；服务停机期间不扫描 Discord 历史补消息。本版目标是单分片的文字机器人，不处理语音、入站附件或原生斜杠命令。文件交付不会上传到 Discord，请在宿主侧领取；不要在共享频道要求交付敏感文件。仅本地假宿主和协议测试；真实互通需在自己的服务器验收。

参考：[Gateway 生命周期与 Intents](https://docs.discord.com/developers/events/gateway)、[Message Content Intent 例外](https://docs.discord.com/developers/events/gateway#message-content-intent)、[消息与 allowed_mentions](https://docs.discord.com/developers/resources/message)、[交互回应](https://docs.discord.com/developers/interactions/receiving-and-responding)。
