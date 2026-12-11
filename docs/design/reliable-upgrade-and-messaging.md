# 升级可用性与消息通道演进

## 目标与验收顺序

| 阶段 | 交付 | 验收 |
| --- | --- | --- |
| 1. 维护升级事务 | Rust 管理升级锁、目标确认、回滚点、停启与提交。下载助手候选时旧服务继续运行；停服后才激活候选。切换复用同一数据根和机器人身份。 | 分别模拟准备失败、停机失败、安装失败、启动失败、doctor 失败和升级进程被中断。验证旧实例可恢复，回滚失败时保留现场和可重试入口。 |
| 2. 企业微信媒体 | 智能机器人长连接接收图片、视频、文件和混合消息中的图片，并用分片上传发送 DSH 交付物。 | 加密文件与分片协议用固定输入回归。在真实企业微信验证私聊、群聊回复窗口、文件上限、授权及掉线恢复。 |
| 3. Telegram 对话 | Markdown 终稿和富文本表格，私聊原生流式草稿，群话题使用单消息编辑。支持输入状态与话题角色。 | 覆盖原生富文本降级、UTF-16 偏移、代码块跨分段、草稿失败降级、长回复结算及 General 与其他话题路由。最后在真实 Bot 和论坛群验收。 |
| 4. 部署验证 | 在真实 Linux 用户服务中跑同版本升级、跨版本升级和回滚，核对历史会话、Profile、收件箱、游标和调度。 | 记录停机时间、重连和重复投递情况，再确认目标部署可用。 |

## 升级事务

参考 Hermes，维护升级先准备候选，再进入停机窗口。稳定版以 GitHub Release tag 和发布包摘要标识；源码版用提交短 hash 展示，用完整 SHA 核验。DSH 是宿主机上由 npm / pnpm 管理的单一安装，不在助手版本目录中备份或自动降级。只在停机维护中、目标 pin 不同时才原位更新 DSH；pin 一致时跳过 DSH 包操作。

切换前保留原助手代码、Profile 和本项目生成的用户单元配置。失败时恢复旧助手文件。只有当前宿主 DSH 仍满足旧助手所需版本，且原本运行的服务重新通过就绪检查时，才报告恢复成功。否则保留恢复现场，使用宿主原包管理器恢复兼容版本后再执行 `dsh-assistant upgrade --recover`。会话、凭据、收件箱和投递账本不回滚。

聊天里的现有 `/upgrade` 仍是**维护升级**，会短暂断开 WebSocket 和轮询。独立升级进程不等于独立消息入口。真正在线的策略另行实现：由唯一常驻入口接收并持久化消息，新助手候选不能独立轮询、注册 Telegram 菜单或处理线上副作用；验证候选就绪后才交接。基座不兼容时引导使用本地维护，不把在线请求悄悄降级为停机操作。

## 消息语义

- 企业微信文件在白名单和收据检查之后下载，校验下载域名及大小，用消息携带的密钥解密。使用短期素材 ID 发送文件，上传完成确认前不发送聊天消息。群聊回复仍受平台被动回复窗口约束。
- 新发 Telegram Markdown 终稿优先使用 `sendRichMessage`，包括表格。接口不支持时回退到 `sendMessage` + 实体；改写已有群聊草稿用 `editMessageText` + 实体。实体路径将表格降级为列表。私聊原生草稿 ID 与持久终稿 ID 独立。Telegram 默认 `auto`：私聊优先用原生草稿 `sendMessageDraft`，群聊用 `editMessageText` 编辑同一条消息，原生草稿不可用时自动退化；显式 `edit` 一律编辑，`off` 只发终稿（`off` 且入口显式要流式时仍会尝试一次原生草稿）。回合开始时读取提示开关，思考/工具阶段只用于临时状态预览，不与回答拼接，不降级为普通聊天消息；持久终稿取非工具调用步骤的公开文本；`typing`（正在输入）与提示开关解耦，用户回合开始时打一次并在回合中按 `typingIntervalMs` 续期。
- Telegram 停止时取消尚未返回的长轮询和退避等待，当前正在处理的入站仍走收据提交；其余入站由下次轮询从已提交游标继续。
- 默认 Profile 仅在配置真实 token 时启动 Telegram。企业微信单实例由 `DSH_WECOM_MODE` 启用。显式实例名单中的每个适配器使用实例级模式、路由、收件箱和白名单。[多实例配置](../install.md#42-企业微信多实例)
- 「设置 → 个人助手 → 消息通道」向宿主所有者展示已连接通道的状态、Bot 展示默认值和各聊天或 Topic 的有效配置。配置更新校验所有者、同源与修订值。入口设置及绑定权限见[消息通道命令与设置](im-command-and-settings-plan.md)。
- Telegram 话题规则使用现有 `chatId` 与 `threadId` 配置，可新增 `role` 指向当前 Profile 的 Agent 角色。用户在当前话题显式选择的角色优先，原有 `preset` 与 `cwd` 配置继续可用。

## 参考

- [Hermes 更新命令](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/getting-started/updating.md)
- [Hermes Telegram 通道](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/messaging/telegram.md)
- [Telegram Bot API](https://core.telegram.org/bots/api)
- [企业微信智能机器人官方 Node SDK](https://github.com/WecomTeam/aibot-node-sdk/tree/80615b987ef69c6028ad764924609247c0725955)
