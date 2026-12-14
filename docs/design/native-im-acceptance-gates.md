# 原生 IM 验收：从 Profile 到原会话回执

按重构前的[用户场景][scenarios]和[交接条件][transfer]判定。以下是四组**离线验收条件**，不是通过记录。用临时目录、合成账号、脚本模型和本地平台替身；没有覆盖的分支记为未测，不要求接入真实机器人。宿主补丁与官方原版分别记账。

## 1. 启动助手后切换话题

同一机器人在话题 A 发起工作，在 B 再发一项，重启后回到 A 追问。核对运行中的助手路由、所选工作区、各自的会话 ID 和历史；A 的提问只由原会话认领。另从 Web 接续同一项工作，检查回复去向，不能只查会话列表。

[配置检查](../../deploy/test/support/assistant-profile-layout.mjs)只组合配置。在 `e3f48d2`，[宿主试验](../../deploy/test/support/native-profile-host.mjs)加载原生子集，用脚本模型和 JSONL 验证历史，并禁止平台发送；[切代试验](../../deploy/test/support/native-profile.mjs)直接挂接测试端点。它们不能单独证明上述行为。

## 2. 暂存后，宿主过滤消息或回执丢失

对同一来源分别记录四个结果：平台确认前[暂存落盘](../../packages/assistant-native-im/src/resident-buffer.js)、[宿主收件](../../packages/assistant-native-im/src/resident-ingress.js)、原会话执行、原账号与话题收到终稿。正常路径要能串起事件、消息、会话与投递回执。分段只送达一部分时，不能把任务重跑一遍。

[对照用例](../../deploy/test/native-handover.test.js)：只有事件记录而无消息键，可清暂存但不能计为已执行；未能确认宿主收件，保留未知记录并停派，不自动重放。一次成功的模型请求不证明送达。

## 3. 混合账号中只有一个未就绪

用[官方账号样本](../../deploy/test/native-official-inventory.test.js)混合已启用的本地适配器，逐个核对 Connector、来源规则、运行时机器人、常驻端点和修订。飞书的 Connector 为 `lark`、ID 为 `lark:<appId>`，运行时平台可为 `feishu`；不能只按平台名计数。

[切换判定](../../deploy/native-handover.mjs)：待机时允许连接中，开放前必须逐个确认在线。准备期间启用了新账号、缺一个端点或不能转交该账号所需的消息类型时，不能宣称全量接管。注册成功、直连收发、常驻进程交接分别记录。

## 4. 在开放前后分别中断交接

同一 DSH 构建下，核对实际加载的新旧助手产物，而非两个版本标签。排空已接请求和发送、释放旧写者后才由新代领取。候选仍停派且能证明已撤权时，验证旧产物以新代次恢复；从提交 `opening-*` 检查点开始，若确认丢失，保留现场待核对，不能自动再启旧代。

[组合试验](../../deploy/test/native-handover-combined.test.js)需指定本次构建的 `DSH_NATIVE_HANDOVER_TEST_RUST`，跳过不算通过。[交接状态](../../src/upgrade_transaction/native_handover.rs)的 `activated` 不等于[安装事务](../../src/upgrade_transaction.rs)的 `committed`。另验安装目标、恢复后的实际版本和原聊天的升级通知，不能拿停机维护替代在线交接。

每次记录：源码与构建标识、Profile 和补丁、覆盖的平台及消息类型、用例与结果、替身和跳过项。只保留脱敏关联信息。当前能力边界见[交接说明](native-im-handover.md)和[功能对照](native-im-parity.md)。

[scenarios]: https://github.com/junjiangao/dsh-ai-assistant/blob/73c334bdb18c5f09e157be083b0d9d4a0afe5d8a/docs/design/upstream-alignment.md#L27-L40
[transfer]: https://github.com/junjiangao/dsh-ai-assistant/blob/73c334bdb18c5f09e157be083b0d9d4a0afe5d8a/docs/design/reliable-upgrade-and-messaging.md#L19-L25
