# 原生 IM 会话与角色入口

[官方 Connector 配置](native-im.md)决定谁可以发消息。角色绑定只在通过 DSH 准入之后选择工作会话，不授予聊天、工具或文件权限。未启用 `dispatch` 的机器人不创建工作会话。

## 配置入口

在 DSH Web「设置 → 个人助手 → Agent 角色」设置角色，在「入口绑定」指定平台、机器人 App ID、聊天和话题。平台名称按 Connector 填写；账号是该平台的 **App ID**，不是发送者 ID、机器人昵称或密钥。聊天、话题 ID 使用平台上报的字符串。可在 `assistant-roles` 插件行的 `config` 中提供部署默认值，例如：

```yaml
agents:
  ops:
    name: 运维
    preset: standard
    presetLocked: true
    cwd: ../role-workspaces/ops
    persona: 先核对当前环境和变更范围。
  review:
    name: 审阅
roleBindings:
  - { channel: telegram, account: '123456789', chatId: '-1001234567890', threadId: '42', roleId: ops, mode: fixed }
  - { channel: wecom, account: 'work-bot', roleId: review, mode: default }
```

同一机器人按「话题 → 聊天 → 机器人」从具体到一般匹配。话题必须同时填写聊天。固定模式不允许手动改选；默认模式可用 `/agent use <角色>` 覆盖，`/agent reset` 清除本人在当前入口的选择，`/agent list` 查看当前角色。Web 单独校验绑定版本、重复项和角色引用；删除被引用角色前先调整绑定。可恢复 Profile 默认绑定。

未显式指定角色目录时沿用 Connector 的 `dispatch.cwd`；角色相对目录以实例的 `workspace` 为基准。不同角色可共享同一目录；需要独立文件空间时应显式指定。人格随会话建立时的快照生效；修改人格不会覆盖既有会话。可将预设策略设为固定（指定 `preset` 并设 `presetLocked: true`）。该角色新建和接回会话时检查预设，不能用 IM 的 `/preset` 或 `/new` 指定其他预设。此设置不是权限或沙箱边界；工具权限和预设行为仍由 DSH 决定。

## 使用和恢复

- 原生 IM 会话按来源、机器人、聊天、话题、发送者和角色分开。切换角色是选用对应工作区的另一条会话，不修改原会话的目录。
- `/queue <消息>` 留到后续回合。终稿引用本回合首条已认领的输入；同一入口的 `/steer <补充>` 加入后，审批和提问引用最新已认领的输入，不会跳到尚未处理的排队消息。审批策略、计划模式和 `[SCHEDULE CHANGE]` 通知不会单独触发回复。
- `/sessions [数量]` 只列当前入口、本人、当前角色、工作区和工具限制匹配的会话。`/resume <序号|会话 ID>` 接回空闲会话；序号引用最近十分钟内的列表。Telegram 私聊话题可用 `/topic restore <完整会话 ID>` 把同一私聊中本人同角色、同工作区的空闲会话迁入当前话题。原地址不能据此改投新话题。
- `/stop` 只停止本会话。`/new [预设]` 与 `/clear` 开新会话，未指定预设时沿用当前生效预设。新旧会话有不同的 DSH ID；旧会话仍可接回，已提交任务继续核对其原始投递地址。
- 在 `assistant-native-im` 的 `config` 设置 `sessionIdleTimeoutMs`，默认 21600000（六小时），0 关闭。下一条普通输入到达时检查原生记录的最后投递时间及最近选中时间；本轮仍在运行、宿主收件箱仍有待处理输入或终稿正在结算时不换新。仅因自动换新失败且原配置仍匹配时保留原会话。
- 这里分开的是工作会话，不是操作系统或平台权限边界。同一群里的其他人仍可看见群消息；宿主 IM 工具可读取其绑定允许的聊天历史。RC.2 没有限制线程的绑定原本允许读取聊天内各线程，见[工具的线程检查](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/packages/experimental/im/src/tools.ts#L344-L363)。Telegram 论坛的 General 按平台标志归入话题 1。Telegram 或 Lark 缺少明确话题时，不猜测 General；对该会话通过宿主工具过滤及执行检查禁用 `im_read`、`im_history`、`im_read_image`、`im_read_file`，包括从 Web 打开的同一托管会话。当前附件仍由原生投递按配置处理；无法据此承诺任意附件都能自动展开。不同信任范围应分开机器人、凭据和工作目录。

## 为什么保留扩展

DSH RC.2 的[默认 dispatcher](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/packages/experimental/im/src/dispatcher.ts)按来源共享会话；[命令插件](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/packages/experimental/im-session-commands/src/commands.ts)的重置遍历聊天的主绑定，未指定线程时停止可能影响多个会话。[路由扩展](../../packages/assistant-native-im/src/routing.js)在 `im/message` 中使用 DSH 的 `sessions.ensure`、`sessions.bind` 和 `event.deliver`。角色选择、快照与入口标识写入托管记录的 `meta`；不另写 IM 历史、模型运行器或投递账本。命令透传期间在宿主的候选范围内只保留一个明确的主绑定，结束后恢复临时隐藏的绑定；发现其他插件持有冲突的主绑定时不接管。停止和重置转给作用域受限的宿主命令，仍经官方命令准入及回执。上游支持相同分区、入口选择和单会话控制时，按[路由测试](../../packages/assistant-native-im/test/routing.test.js)复核后收缩相应扩展。

RC.2 每步[认领收件箱输入](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/packages/core/agent-loop/src/inbox.ts#L201-L207)，但[最近一次触发消息](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/packages/experimental/im/src/sessions.ts#L539-L569)会被下条投递覆盖，且不随进程恢复。助手核对实际认领 ID；若触发消息已变或重启后为空，只在本入口的原生聊天历史中找原消息，并核对 `sessions.deliveredTo` 确认由本代会话受理。历史或回执过期而无法确认、混入其它入口、Web 请求或真实定时任务时，不从最近聊天猜测自动回复地址。

验证范围为固定版源码核对及离线模拟宿主；不代表已连接真实机器人、运行生产实例或完成历史迁移。
