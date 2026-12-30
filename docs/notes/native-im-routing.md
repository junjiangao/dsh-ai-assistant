# 原生 IM 会话与角色入口

[官方 Connector 配置](native-im.md)决定谁可以发消息。角色绑定只在通过 DSH 准入之后选择工作会话，不授予聊天、工具或文件权限。未启用 `dispatch` 的机器人不创建工作会话。

## 配置入口

在 DSH Web「设置 → 个人助手 → Agent 角色」设置角色，在「入口绑定」指定平台、机器人 App ID、聊天和话题。平台名称按 Connector 填写；账号是该平台的 **App ID**，不是发送者 ID、机器人昵称或密钥。聊天、话题 ID 使用平台上报的字符串。可在 `assistant-roles` 插件行的 `config` 中提供部署默认值，例如：

```yaml
agents:
  ops:
    name: 运维
    cwd: ../role-workspaces/ops
    persona: 先核对当前环境和变更范围。
  review:
    name: 审阅
roleBindings:
  - { channel: telegram, account: '123456789', chatId: '-1001234567890', threadId: '42', roleId: ops, mode: fixed }
  - { channel: wecom, account: 'work-bot', roleId: review, mode: default }
```

同一机器人按「话题 → 聊天 → 机器人」从具体到一般匹配。话题必须同时填写聊天。固定模式不允许手动改选；默认模式可用 `/agent use <角色>` 覆盖，`/agent reset` 清除本人在当前入口的选择，`/agent list` 查看当前角色。Web 单独校验绑定版本、重复项和角色引用；删除被引用角色前先调整绑定。可恢复 Profile 默认绑定。

未显式指定角色目录时沿用 Connector 的 `dispatch.cwd`；角色相对目录以实例的 `workspace` 为基准。不同角色可共享同一目录；需要独立文件空间时应显式指定。人格随会话建立时的快照生效；修改人格不会覆盖既有会话。角色不再选择或锁定会话模式：旧配置中的 `preset`、`presetLocked` 仍可读但不参与新建、切换或接回判断。模式由入口 `dispatch.agentPreset`、DSH 默认值、会话实际挂载和宿主 `/preset` 决定；宿主对已开始会话的 `agent-preset/locked` 保护保留。模式与角色都不是权限或沙箱边界；工具权限仍由 DSH 决定。旧角色配置带锁或指定 old standard 时，升级后仍按 DSH 规则新建、切换和接回。

## 使用和恢复

- 原生 IM 会话按来源、机器人、聊天、话题、发送者和角色分开。切换角色是选用对应工作区的另一条会话，不修改原会话的目录。
- `/queue <消息>` 留到后续回合。终稿引用本回合首条已认领的输入；同一入口的 `/steer <补充>` 加入后，审批和提问引用最新已认领的输入，不会跳到尚未处理的排队消息。审批策略、计划模式和 `[SCHEDULE CHANGE]` 通知不会单独触发回复。
- `/sessions [数量]` 只列当前入口、本人、当前角色、工作区和工具限制匹配的会话。`/resume <序号|会话 ID>` 接回空闲会话；序号引用最近十分钟内的列表。Telegram 私聊话题可用 `/topic restore <完整会话 ID>` 把同一私聊中本人同角色、同工作区的空闲会话迁入当前话题。原地址不能据此改投新话题。
- `/stop` 只停止本会话。`/new [预设]` 与 `/clear` 开新会话：未指定预设时按入口当前配置新建（不继承旧会话实际挂载模式），显式预设只允许宿主提供且满足传统模式开关的 `ptc` 与 legacy 预设。忙碌会话拒绝手动换新；新建失败保留旧绑定，不为同一次 `/new` 留下两个新会话。新旧会话有不同的 DSH ID；旧会话仍可接回，已提交任务继续核对其原始投递地址。
- `/preset` 始终报告当前实际模式。传统模式未开启或只有一个可用预设时只查询、不切换；显式输入隐藏、损坏、别名或自定义模式均被拒绝。切换只作用于空闲且未开始首轮的当前会话，受宿主 `agent-preset/locked` 约束，不改机器人默认配置、其他会话或既有定时任务。
- 旧 `standard` 会话在机器人配置迁到 `ptc` 后继续可读；仅带一次性迁移记录的 single-field standard→ptc 差异保留旧绑定，普通消息不强制换新。没有迁移记录的用户主动修改按正常配置变化处理。
- 在 `assistant-native-im` 的 `config` 设置 `sessionIdleTimeoutMs`，默认 0（关闭，长期复用有效会话）。显式设置正值（例如 21600000 六小时）才启用；升级不回填已有实例配置。下一条普通输入到达时检查原生记录的最后投递时间及最近选中时间；本轮仍在运行、宿主收件箱仍有待处理输入或终稿正在结算时不换新。仅因自动换新失败且原配置仍匹配时保留原会话。
- 同一群里的其他人仍可看见群消息。不同信任范围应分开机器人、凭据和工作目录。

## 聊天与话题

DSH 0.4 将话题表示为独立聊天。`record.chat` 保存默认聊天键，`chat.parent` 和 `chat.rootMessage` 描述父聊天及根消息。Telegram 的角色规则仍填写父聊天 ID 和平台话题 ID。不要把内部聊天键当作平台话题 ID。

[路由扩展](../../packages/assistant-native-im/src/routing.js)在 `im/message` 内选择会话，使用 `sessions.ensure`、`sessions.setChat` 和 `event.deliver`。命令执行时只让选中的会话参与宿主分发，结束后恢复临时解除的聊天关联。工具及输出还需通过 `im/resolve-chat` 核对。延迟通知须重新核对来源、发送者和原聊天，不能仅凭最近会话推测目的地。升级旧数据前先阅读[停机演练](../install.md#04-停机演练)。
