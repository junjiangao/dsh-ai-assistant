# Agent 角色与后台任务

## 参考实现

| 上游 | 核对的实现 | 本项目采用的方式 |
| --- | --- | --- |
| [DS Bot](https://github.com/Fei-Craft/DS-Bot/tree/5a9dc8d3dc9e2dc22679a97e7028476ace62640c) | [后台任务代码](https://github.com/Fei-Craft/DS-Bot/blob/5a9dc8d3dc9e2dc22679a97e7028476ace62640c/ds-bot/src/host/bot-tasks.js) 把任务放入独立 DSH Session，使用稳定 ID 和发起会话范围提供 `task_read`。 [任务操作手册](https://github.com/Fei-Craft/DS-Bot/blob/5a9dc8d3dc9e2dc22679a97e7028476ace62640c/ds-bot/src/host/skills/ds-bot-manual/references/tasks.md) 说明了跟进和停止操作。 | 复用角色绑定、任务台账和 DSH spawn 子代理，增加角色职责、原会话回读与任务期限。 |
| [DSH Bot · Model Router](https://github.com/Alice-Marx/dsh-model-router#capabilities-at-a-glance) | 公开文档展示了进度、结果、取消和重试记录，以及每个 Bot 的模型、角色、目录与权限。 | `/task status` 同时展示执行与投递状态。结果不确定时留在台账中供操作者核对。 |
| [DS Bot 的群任务板](https://github.com/Fei-Craft/DS-Bot/blob/5a9dc8d3dc9e2dc22679a97e7028476ace62640c/docs/plans/2026-11-12-group-task-board.md) | 任务归属到群和成员，状态由操作显式更新，支持阻塞和验收。 | 本轮针对一个 owner 会话分派和汇总。跨成员协作后续评估 DSH 自带 Agent Team。 |

## 部署配置

在本地 profile 的 `cordis.patch.yml` 中覆盖 `channel-core` 的配置。DSH 按行替换整个 `config`，需要保留实例原有的白名单和其它配置。示例中的 owner 及目录按部署替换。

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

- `assistant_delegate` 写入台账、返回任务 ID。同一工具调用的重投返回原 ID。后台任务使用分派时记录的角色配置。
- 在原 IM 会话内询问「汇总任务 <ID> 和 <ID>」，模型可通过 `assistant_task_results` 一次读取最多五项。批量读取会截取长结果，单项读取返回台账保存的完整内容。工具核对原会话、owner、通道、账号、聊天和话题。回读只访问台账，模型可据状态区分完成、失败和仍在运行的任务。
- 明确指定不同工作目录的任务可并行，同一个目录串行。继承父会话目录的任务按串行处理。任务从调度启动起默认限时 30 分钟，`taskTimeoutMs` 接受 0 到 86400000 的毫秒整数，0 表示不限时。到时请求 DSH 停止，结束状态以 DSH 的结算为依据。
- 结果分别写入执行状态和投递状态。服务重启后，已排队且仍获授权的任务可继续执行。重启前执行未结算的记录标为 `unknown`，需要核对原会话和工作区。已开始发送而结果不确定的记录保留为「投递待核对」，可通过 `/task status` 或原会话回读取回结果。
- 结果沿用原任务聊天主动通知。主会话在用户继续交互时回读和汇总，避免为每个子任务结果自动发起模型调用。
