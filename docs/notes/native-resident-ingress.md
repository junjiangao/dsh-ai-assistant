# 常驻协议入口：离线候选

这是[同基座交接设计](../design/native-im-handover.md)的**平台边界验证**，不是可启用的在线升级。当前 Profile 不注册外部工厂，不启动常驻进程，不应用宿主补丁。不能用它替代跨基座维护或把停机升级称为无损切换。

## 两次确认

1. [常驻入口](../../packages/assistant-native-im/src/resident-ingress.js)按 Connector 来源、机器人及稳定配置修订绑定每条连接。只存放平台已解析、尚未交给 DSH 的普通消息。[本机 SQLite 暂存](../../packages/assistant-native-im/src/resident-buffer.js)使用独占锁、同步提交和私有目录；同一目录上的第二个入口必须先取得锁，才能构造轮询者或 WebSocket。Telegram 等提交后再推进 offset，企微 HTTP 等提交后才回成功，Discord 等提交后才推进可 Resume 的序号。企微 WS 没有同样的收件 ACK，不能保证暂存失败时平台会再投递。
2. 工作代按账号顺序把原始消息 ID、话题、发件人、引用和附件标识传给 [NativeTransport](../../packages/assistant-native-im/src/transport.js) 的原生 `receive`。仅 Promise 成功并不证明 DSH 收到了事件。候选需要[宿主的外部适配器与入站回执接口](../design/upstream-candidates/README.md)，以 `bot + eventId` 查询持久回执；已入历史的消息另核对消息 key、来源、原聊天、话题、发送者与当前准入。按宿主规则忽略的事件只释放暂存，不报告为已执行。没有这些接口的官方 RC 不放行。

暂存保留原始消息文字，不执行命令、不记业务结果或出站意图，也不预取附件。目录权限不能替代磁盘加密。每个账号默认最多 256 条、4 MiB 序列化正文；暂存时间须显式给定，上限是 [RC 最小去重窗口](https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/experimental/im/src/config.ts#L45)一小时。超时清除正文并保留需核对的标识。未能证明入站确认、转交中断、过期、或前一常驻进程的企微临时附件均停止自动转交，不能换账号重放。失效按钮不落盘、不重放，不代替宿主审批。消息发送与资源读取只发给当前代，分段回执和不确定结果原样交还原生发布链。

## 交接顺序与边界

- `pause(old)` 后仍能暂存；`waitAccepted(old)` 等待已派的入站处理。旧代在宿主业务排空期间仍能完成出站。若尚未切换且旧宿主仍可确认，可以恢复旧代。
- `drain(old)` 限制新的发送和附件读取，并等待已有平台操作。宿主本身的命令、Web、工具、审批、调度、会话存储和发布回执**不在这个计数中**。业务协调器必须另证其静止、撤权和存储释放，不能启动第二个读写同一 IM 存储的宿主。
- `resume(next, verifyOpen)` 必须核齐全部账号与在线状态，同步打开并复核宿主后才派单；失败时保持暂停和发送栅栏。旧代释放后若需回退，必须确认候选未生效并以新的代号重新挂载旧制品。归属不明立即 `fence`，不抢回连接、不补发未知结果。

[离线测试](../../packages/assistant-native-im/test/resident-ingress.test.js)使用真实 Satori 和项目协议适配器，模拟 Telegram Bot API、企微加密回调及长连接、Discord Gateway 事件、宿主来源和回执。验证一条轮询连接更换 Satori 适配器后继续收发、暂存满时不确认、重复到达、回执不明、同代恢复、跨代拒绝迟到发送和旧按钮失效。

仍未装配跨进程 IPC、常驻服务、真实凭据生命周期、旧账号迁移和宿主级停派屏障。外部代理没有平台密钥，不能直接复用原 Telegram / Discord 的跨宿主媒体引用密钥；菜单、话题管理、预览、企微被动回复窗口与临时素材仍需跨进程联调。飞书与 QQ 不经过这里。现有测试不能证明真实平台连续性、服务切换时延或零丢失。
