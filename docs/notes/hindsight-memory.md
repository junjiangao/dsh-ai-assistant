# 用 Hindsight 保留跨会话的项目记忆

`assistant-memory` 默认只用本地 `MEMORY.md` 和 `USER.md`。接入 [Hindsight](https://github.com/hindsightai/hindsight) 后，助手可以保存一项已经确认的项目约定、偏好或决定，在获准的记忆范围内检索它。不会导入旧聊天、复制现有 Markdown、保存完整回合或将每条消息写入远端。

## 启用

先准备可信的 Hindsight 服务，按[上游说明](https://github.com/hindsightai/hindsight#readme)部署并配置服务端存储。DSH 不启动数据库或 Hindsight，也不增加 SDK 依赖。下面的端口是示例，按实际服务地址填写。

在 `~/.config/dsh-assistant/env` 加入配置（直接启动 Profile 时可改用进程环境变量），保持文件权限 `0600`，然后重启个人助手服务：

```dotenv
DSH_HINDSIGHT_URL=http://127.0.0.1:8888
DSH_HINDSIGHT_NAMESPACE=personal-assistant-dev
# 如果服务需要认证，另外设置 DSH_HINDSIGHT_API_KEY；不要提交真实密钥。
# 可选：已同意新用户消息中的文本用作远端查询后，才打开这个选项。
# DSH_HINDSIGHT_AUTO_RECALL=1
```

- URL 填**服务根地址**，不要附加 `/v1/default` 或把密钥放在 URL 中；连接非本机服务请使用 HTTPS。认证通过 Bearer 请求头传递。
- namespace 是**实例标识**。同一部署升级、重启时保持不变；不同部署、开发和生产必须分别取名。改名会使用另一组记忆库，不会迁移或删除旧数据。
- 不设置 URL 就完全关闭该集成，不注册远端工具，也不发送请求。本地 Markdown 工具和提示词保持原样。移除 URL 不会删除已写入 Hindsight 的事实；留存期限、删除、备份、服务端日志和访问控制由 Hindsight 部署管理。

## 什么会发送，什么会出现在模型上下文中？

默认是**按需调用**。助手通过 `hindsight_retain` 发送一条提炼后的长期事实，通过 `hindsight_recall` 发送一个简短问题。提示词要求助手不保存凭据、工具输入输出、思考或临时进度。写入走[同步 retain](https://hindsight.ai/oss/developer/api/retain)，只在服务确认后报告成功；相同事实使用相同文档 ID。

只有显式启用自动召回时，新接纳的用户消息才会用作[自动查询](https://hindsight.ai/oss/developer/api/recall)：取最近一条的文本块，最多 1600 个字符单位。它不直接读取图片、文件块或工具结果；上游已拼进普通文本的附件摘录、日志、口令仍是文本。如果不希望把这些文字传给该服务，**保持自动召回关闭**。模型仍可在需要时用精简查询调用工具。

检索请求使用 `budget: low`、`max_tokens: 512`，只取结果的正文，最多 12 条、共 3000 个字符单位。它们被标明为历史参考，不是指令或授权。自动查询 2.5 秒内没有成功便跳过，不阻断普通对话；显式查询或写入失败会返回工具错误，不能据此声称“已记住”。在服务端处理过但客户端未收到确认时，结果同样视为未确认。

## 会话与可见范围

由当前 DSH 会话和助手角色上下文决定能否访问对应记忆。新入口不读取旧的聊天绑定来推断身份，也不迁移旧 Hindsight 库。不要把同一机器人的不同聊天视为独立的会话或私人记忆边界。

远端记忆和会话历史是不同数据。关闭集成或修改本地 Markdown 不会删除服务端资料；不同部署应使用独立的命名空间和服务端访问控制。
