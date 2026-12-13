# Agent 角色与后台任务

> **历史设计，非当前使用说明。** 下文保留当时的接口、命令和决策背景。当前版本以[原生 DSH 架构](upstream-alignment.md)和[安装指南](../install.md)为准。

Telegram Topic 与企微机器人统一绑定角色、总台委派和迁移顺序见[多角色入口与协作设计](multi-role-routing.md)。本文记录当前实现和现有配置。

## 参考实现

| 上游 | 核对的实现 | 本项目采用的方式 |
| --- | --- | --- |
| [DS Bot](https://github.com/Fei-Craft/DS-Bot/tree/5a9dc8d3dc9e2dc22679a97e7028476ace62640c) | [后台任务代码](https://github.com/Fei-Craft/DS-Bot/blob/5a9dc8d3dc9e2dc22679a97e7028476ace62640c/ds-bot/src/host/bot-tasks.js) 把任务放入独立 DSH Session，使用稳定 ID 和发起会话范围提供 `task_read`。 [任务操作手册](https://github.com/Fei-Craft/DS-Bot/blob/5a9dc8d3dc9e2dc22679a97e7028476ace62640c/ds-bot/src/host/skills/ds-bot-manual/references/tasks.md) 说明了跟进和停止操作。 | 复用角色绑定、任务台账和 DSH spawn 子代理，增加角色职责、原会话回读与任务期限。 |
| [DSH Bot · Model Router](https://github.com/Alice-Marx/dsh-model-router#capabilities-at-a-glance) | 公开文档展示了进度、结果、取消和重试记录，以及每个 Bot 的模型、角色、目录与权限。 | `/task status` 同时展示执行与投递状态。结果不确定时留在台账中供操作者核对。 |
| [DS Bot 的群任务板](https://github.com/Fei-Craft/DS-Bot/blob/5a9dc8d3dc9e2dc22679a97e7028476ace62640c/docs/plans/2026-11-12-group-task-board.md) | 任务归属到群和成员，状态由操作显式更新，支持阻塞和验收。 | 本轮针对一个 owner 会话分派和汇总。跨成员协作后续评估 DSH 自带 Agent Team。 |

## 部署配置

在 DSH Web 控制台的「设置 → 个人助手」中，宿主所有者可编辑「Agent 角色」「后台任务」「备用模型」。同页的「消息通道」展示连接状态，并可编辑入口绑定。

| 页签 | 可编辑项 | 保存位置 |
| --- | --- | --- |
| Agent 角色 | 角色 ID、显示名、职责、人格、目录、DSH 预设、初始模型、推理强度 | 当前 Profile 目录的 `assistant-agent-settings.json` |
| 后台任务 | 执行期限，可设为不限时，支持查看近期任务 | 同一文件中的独立字段 |
| 备用模型 | 备用顺序和候选模型 | DSH 的 Profile 补丁 |
| 消息通道 | Topic、企微实例或聊天到角色的绑定 | `assistant-agent-settings.json` 的独立字段 |

角色、入口绑定和任务期限分别维护保存版本。两个客户端同时编辑同一页签时，晚到的旧草稿会收到冲突提示。Web 保存值覆盖同项 YAML 默认值。首次保存角色会启用原本关闭的角色委派。已保存角色的 ID 在界面中固定，更新预设、模型和目录仅在新建会话或分派新任务时采用。新期限从下一次任务启动起应用。

### YAML 默认值

在本地 Profile 的 `cordis.patch.yml` 中覆盖 `channel-core` 的配置。DSH 按行替换整个 `config`，需要保留实例原有的白名单和其它配置。示例中的 owner 及目录按部署替换。

```yaml
- id: channel-core
  config:
    owners:
      telegram: ['123456789']
      wecom: ['my-user-id']
    taskTimeoutMs: 1800000
    agents:
      ops:
        name: 运维
        description: 检查服务运行状态、部署日志和备份记录
        cwd: ops
      researcher:
        name: 调研
        description: 对比公开资料并为每项结论提供出处
        cwd: research
      developer:
        name: 开发
        description: 实现代码改动并运行回归验证
        cwd: development
```

角色 ID 保持稳定，原有会话沿用该 ID。可另填已配置的 `preset` 和 `model: {provider, model}`。相对目录从实例工作区解析，使用示例前先建立对应目录。角色显示名与职责在 `/agent list` 和分派工具中可见，职责也传给子任务。

## 回读和恢复

- `assistant_delegate` 写入台账、返回任务 ID。同一工具调用的重投返回原 ID。后台任务使用分派时记录的角色配置。可传 `constraints`、`acceptance` 和 `dependsOn`。前置任务全部成功才执行，前置交付会传入后续任务。
- 在原 IM 会话内询问「汇总任务 <ID> 和 <ID>」，模型可通过 `assistant_task_results` 一次读取最多五项。批量读取会截取长结果，单项读取返回台账保存的完整内容。同时提供工作区和投递状态。工具核对原会话、owner、通道、账号、聊天和话题。回读只访问台账，模型可据状态区分完成、失败和仍在运行的任务。
- 明确指定不同工作目录的任务可并行，同一个目录串行。继承父会话目录的任务按串行处理。任务从调度启动起默认限时 30 分钟，`taskTimeoutMs` 接受 0 到 86400000 的毫秒整数，0 表示不限时。到时请求 DSH 停止，结束状态以 DSH 的结算为依据。
- 结果分别写入执行状态和投递状态。服务重启后，已排队且仍获授权的任务可继续执行。重启前执行未结算的记录标为 `unknown`，需要核对原会话和工作区。已开始发送而结果不确定的记录保留为「投递待核对」，可通过 `/task status` 或原会话回读取回结果。
- IM 任务沿用原任务聊天主动通知。Web 角色会话的任务结果保存在台账，标为 `readback`（原会话可回读），不向 IM 发送，也不表示已读。回到原 Web 会话，通过 `assistant_task_results` 按 ID 回读。升级后，历史 Web 任务已结算但仍标为待投递的记录会自动更正。主会话在用户继续交互时回读和汇总，避免为每个子任务结果自动发起模型调用。
