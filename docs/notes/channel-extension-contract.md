# 添加 DSH IM 平台

本仓库只有一个消息入口。优先使用 [DSH IM Connector](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-alpha.2/packages/experimental/im-connector) 已提供的平台。缺少协议时参考 [Telegram](../../packages/channel-telegram/src/native.js)、[企业微信](../../packages/channel-wecom/src/native.js)和 [Discord](../../packages/channel-discord/src/native.js)。

1. 在 daemon 的插件行注入 `imConnector`，通过 [`registerNativePlatform`](../../packages/assistant-native-im/src/transport.js) 声明平台名、非敏感选项和构造函数。由 DSH 管理账号、密钥、生命周期与准入。不要在模块加载时启动连接或读另一套账号配置。
2. 实现平台连接和释放，按原协议上报消息 ID、发送者、聊天、话题、引用和附件。保持 ID 稳定，明确区分聊天与话题；信息缺失时不猜测替代目标。
3. 按宿主传入的目标发送，保留真实平台分段回执。区分明确拒绝、部分成功和结果未知，不自行补发。平台不直接调用模型、审批、命令或会话控制器。
4. 在[插件目录](../../deploy/plugin-catalog.json)注册新行，同步包清单、生成补丁和安装闭包。新增正常收发、注销和回执的离线定向检查，不连接真实机器人。

话题使用独立的 `ChatRef`，保留 `parent` 与 `rootMessageId`。发送与回执必须使用同一目标，无法确定话题时停止投递。

账号字段与输出方式见[配置指南](native-im.md)。
