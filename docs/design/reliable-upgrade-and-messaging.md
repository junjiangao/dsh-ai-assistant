# 维护升级与消息连续性

原生 DSH IM 随 `assistant` 进程启动和停止。进程看门狗处理运行异常，独立的事务恢复单元处理升级中断；二者都不持有平台连接。

[本机维护升级](../install.md#升级与恢复)先核对候选版本与工具链，停稳服务后保护助手代码、Profile 和用户单元，再更新和检查。DSH 仅在目标 pin 与本地版本不同时更新，助手回滚不降级 DSH。恢复规则与结果字段见[运维 CLI](rust-operations-cli.md)。

同基座维护可以由[DSH IM 管理员](rust-operations-cli.md#im-与升级的边界)在原会话发起。`/upgrade check` 只读预检；`/upgrade run <确认码>` 明确授权短暂停机，启动独立的用户服务单元，切换后向原会话回报。停机期间能否收到新消息取决于平台，不承诺无损。

**在线交接不是维护重连。** [RC.1 Connector](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/im-connector/src/index.ts#L471-L511) 的适配器随当前进程的插件启动和销毁；[原生 IM 的限制](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/experimental/im/README.zh.md#known-limitations-and-deferred-work)包括收件、会话与回执存储由单进程独占。当前没有独立常驻的持久接收端、跨代排空和互斥交接协议，不能让新旧进程并用同一存储；即使基座相同，在线请求也不会自动降为停机维护。未完成的旧在线事务必须先用原版本处理。

[原生消息](../notes/native-im.md)的调度、命令与发送回执由 DSH 管理。收到工作、完成执行和成功投递是不同状态。若出现部分送达或回执未知，先核对原聊天，不自动重新提交模型任务或重发。
