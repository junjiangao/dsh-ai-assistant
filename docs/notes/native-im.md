# 在 DSH 中接入机器人

安装 [`assistant` Profile](../install.md) 后，打开 DSH Web 的「机器人」。飞书 / Lark、QQ 使用 DSH 自带平台；Telegram Bot API、企业微信、Discord 需要 `full`。一个机器人只能由一个实例接收消息。

## 先选谁可以使用

DSH 的 `access.users` 限发送者，`access.chats` 限聊天。两项同时生效，**空数组表示这一项不限制**。ID 按平台原值写成字符串，不填昵称、用户名、`*` 或自拼的账号前缀。`writable` 决定会话能否向聊天发布，和工具能否写工作区无关。

Assistant 通过[原生托管路由](native-im-routing.md)隔离机器人、发送者、聊天、话题、角色与工作区。会话隔离不等于操作系统或文件权限隔离；不同信任范围仍应分开配置机器人，需隔离主机文件和凭据时分别部署。工具权限和审批由 DSH 处理，Assistant 只把可归属的提问与审批送回原聊天。

- **扫码**：平台支持时，在 DSH 添加机器人时选仅允许扫码者，核对平台报告的账号、可写范围和调度设置。
- **手工输入凭据**：当前版本的 [Web 表单](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.2/packages/experimental/client-ui-im-connector/src/client/AddBotDialog.tsx#L161-L166) 会提交 `users: []`、`chats: []`、`writable: true`。即使尚未启用调度，也不等于限制了接收范围。需要限制时用下方首次创建方式，勿先建一个开放的机器人。

## 在本机首次创建受限机器人

先在 DSH 配好模型、预设和工作区。在一次计划内的服务启动前按以下三步操作。默认数据根为 `~/.dsh-assistant`。

**1.** 创建 `$DSH_HOME/im-provision.json`（仅实例用户可读写）。以下示例限定 Telegram 的一个私聊，替换所有示例 ID、供应商、模型和已存在的绝对工作目录。保存的文件本身不含密钥。

```json
[
  {
    "platform": "telegram",
    "appId": "123456789",
    "label": "我的工作助理",
    "secretEnv": "DSH_IM_SECRET_BOT",
    "options": {},
    "access": {
      "users": ["987654321"],
      "chats": ["987654321"],
      "writable": true,
      "dispatch": {
        "agentPreset": "ptc",
        "provider": "<已配置的供应商 ID>",
        "model": "<模型 ID>",
        "cwd": "/home/example/project",
        "output": "assistant-final",
        "delivery": "followup",
        "prompt": "请用最终正文回答发起聊天，宿主会回送终稿。不要使用 IM 发送工具重复发送正文。"
      }
    }
  }
]
```

**2.** 在 `~/.config/dsh-assistant/env`（`0600`）中临时添加 `DSH_IM_SECRET_BOT=<机器人密钥>`，不要把密钥放进 JSON、命令行或代码库。每个机器人用独立变量，名称需符合 `^DSH_IM_SECRET_[A-Z0-9_]+$`。在 systemd 的环境文件中，含双引号的 JSON 密钥可用外层单引号包住。

**3.** 执行 `dsh-assistant service start`，若已在运行则在合适时机用 `restart`。检查「机器人」中的账号、访问范围和连接状态。核对成功后，**移除已创建的 JSON 条目和对应的临时密钥变量**。文件清空后将其移走，下次启动不再注入临时变量。之后 DSH 从自身凭据库读取。

[初始化插件](../../packages/assistant-native-im/src/provision.js)只通过 `imConnector.create` 创建不存在的 `platform + appId`。每项都需显式提供两份列表和布尔值 `writable`。两份列表均为空时，DSH 不限制发送者或聊天。可在该项顶层设置 `"enabled": false`，先登记，核对后再启用。`label`、`options` 和 `dispatch` 可省略；无 `dispatch` 时不自动启动处理会话。重复启动不会用 JSON 覆盖已存在的机器人（包括已禁用的账号）；保留初始化文件和密钥可能在下次启动时重建已删除的机器人。创建完成不代表平台已连通。

## 平台字段

| `platform` | `appId` 和密钥变量的值 | `users` / `chats` |
| --- | --- | --- |
| `telegram` | Bot ID（数字部分）与完整 Bot API token。支持 `options.transport`（`auto` / `mtproto` / `bot-api`，默认 `auto`）：`DSH_TELEGRAM_API_ID`（正 int32）与 `DSH_TELEGRAM_API_HASH`（32 位十六进制）均设有效值且未配置 `options.proxy` 时走上游 MTProto 适配器（`transport: "bot-api"` 可强制走 Bot API）；凭据不完整、非法或配置了 `options.proxy` 时静默回退到现有 Bot API 插件（`options.markdown` 默认开启）。MTProto 模式下论坛群 General 话题键与 Bot API 不同，且暂不提供 Bot API 实时草稿预览/`👀` 回执与私聊话题名称自动观测 | `from.id` / `chat.id`，群 ID 保留负号。论坛话题不是新的聊天 ID |
| `discord` | Application ID 与原始 Bot token，不带 `Bot ` 前缀 | `author.id` / `channel_id`。子线程有自己的 channel ID |
| `wecom` 智能机器人 | Bot ID 与 JSON 字符串 `{"botSecret":"…"}`。长连接模式，可在密钥 JSON 加 `botName` 识别群聊提及 | `from.userid` / `chatid`，私聊无 `chatid` 时用 `userid` |
| `wecom` 自建应用 | `企业ID:应用编号` 与 JSON 字符串 `{"corpSecret":"…","token":"…","encodingAESKey":"…"}` | `FromUserName` / 私聊的 `FromUserName`。仅支持私聊 |
| `wecom` 本机桥接 | JSON 密钥含 `bridgeSendUrl` 与 `bridgeKey`，转发地址只接本机，默认接收路径 `/bridge/inbound` | 桥接提供的稳定用户和聊天 ID |
| `lark`、`qq` | DSH 官方连接器的应用 ID 与密钥。飞书用 `options.platform: "feishu"`，国际版用 `"lark"` | 以官方适配器返回的发送者 ID 和聊天 ID 为准 |

企业微信按应用 ID 区分模式。自建应用只监听 `127.0.0.1:8787/wecom/callback`；对外使用 HTTPS 反向代理。多个应用分别设置不同的 `options.port`，也可在密钥 JSON 中写 `port`（显式选项优先）。`options.path` 设置回调路径，`msgFormat` 默认为 `text`，`timeoutMs` 默认为 `20000`。代理如含凭据，只能放在企业微信的密钥 JSON 中。企微机器人未导入 DSH 的临时加密媒体引用仅在对应连接期间有效。Telegram 和 Discord 的稳定媒体引用可在同一机器人凭据下重启后重解，仍受平台保留期、宿主来源和附件约束。

**企微智能机器人回执。** [固定版官方 SDK 的主动与被动发送](https://github.com/WecomTeam/aibot-node-sdk/blob/80615b987ef69c6028ad764924609247c0725955/src/client.ts#L346-L357)都返回通用回执帧。[收到成功 ACK](https://github.com/WecomTeam/aibot-node-sdk/blob/80615b987ef69c6028ad764924609247c0725955/src/ws.ts#L552-L575)表示该请求已受理，不能拿 `req_id` 当作消息编号。智能机器人主动消息、被动终稿和主动发送的媒体若只返回 `errcode: 0`，后续分段仍按顺序发送；缺少 `body.msgid` 的部分不记为送达，整次发布显示待核对或部分送达。先到原聊天核对，不自动重发。自建应用和桥接按各自接口的消息编号确认。

## 回复与会话

- 原生 Web 配置默认 `output: "none"`，由模型调用 `im_reply`、`im_send` 或 `im_send_file` 发送；没有单独的终稿开关。若仅在 Web 看到答复，先核对调度、可写范围与实际发送工具调用。
- 示例中的 `assistant-final` 是可选的[终稿输出器](../../packages/assistant-native-im/src/index.js)。只处理本轮实际认领、仍有可写绑定的原聊天。混合输入、单独的 Web 回合及无法确定来源的输出不额外转发。原生发送工具确认成功时不重复转发；明确未送达时可回传终稿（不会替发送文件工具重发附件）。部分送达或回执未知只发简短核对提示，不补发原文。
- 聊天中的会话选择和延续使用 DSH 托管会话；`/sessions`、`/resume`、`/new` 和 `/stop` 只作用于当前入口范围。常用命令包括 `/model`、`/think`、`/task`、`/display`、`/input`、`/retry`、`/notify`。命令可用性受[宿主命令配置](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.2/packages/experimental/im-session-commands/src/config.ts)约束。全局通知目标与维护命令要求明确配置 DSH 原生管理员，不把已准入等同管理员。
- Web 使用原生 `/model` 选择器。IM 的 `/model` 和按钮续选经宿主内部名称 `assistant-model` 执行，只有原入口可操作。自定义宿主命令列表时按[Profile 调整](../install.md#profile-调整)更新 `passthrough`，公开菜单仍写 `model`。
- Telegram 的 `/model`、`/think` 和 `/sessions [数量]` 保留文字回复，另发当前会话的选择卡，每页最多 8 项。仅原发起人可在原话题内使用；翻页不延长 5 分钟有效期。切换会话或重启后重新查询。选中会话时按完整 ID 接回，不依赖后续列表的序号；没有卡片时仍可用 `/model <模型>`、`/think <档位>` 或 `/resume <会话 ID>`。
- 原入口用 `/answer <编号> <选项>` 或 `/skip <编号|all>` 回应，Telegram、Discord 可发原生按钮。确认针对原账号、原话题、原发起人和本次请求；送达未知不能当成同意。服务重启后普通审批卡不恢复授权。审批卡标题为 `DSH 审批`，保留原生原因和工具名，批准按钮/选项表示“批准本次请求涉及的全部调用”；审批不接受迟到答复，也不受普通提问 60 秒配置影响。普通 timed 提问超时进入 continued 后，原卡片按钮与 `/answer` 共用宿主回答路径且只接受一次；已结算、取消或失效时给出明确反馈，缺少可核实卡片键时请回原入口使用 `/answer`。
- 不带编号的 `/skip` 及 `/skip all` 仅处理 DSH 在同一聊天中先于该命令记录的请求。旧命令重投或缺少序号时请显式指定编号。此检查只证明 DSH 的入库顺序，不等同于平台在离线期间的发送顺序。提问卡撤回后才到的发送回执不能重新创建答复入口。
- `/status` 查看当前入口的机器人连接状态和当前会话待处理投递数。在线不代表已经送达或已读。后台任务结果另用 `/task status <任务编号>` 查看。
- `/delivery status` 查看助手终稿。Telegram 长终稿由宿主逐段发布。用 `/delivery retry <核对码>` 续发未尝试或明确未发出的分段，已确认的分段会跳过。
- 企业微信明确受理却未返回消息编号时，仍需人工核对。只有桥接服务响应成功或请求超时时，送达情况未知。部分送达或结果未知的分段不会自动重发。确认该段完整收到后，可用 `/delivery resolve <核对码> <段号> received` 标记已收。将 `received` 换成 `discard` 会放弃整笔终稿剩余的补发。两种操作都不会发出文件或终稿。
- 助手终稿最多接收 16 份文件声明，单个附件上限为 10 MiB。声明时根据原会话的工作区授权固定本机或远程执行主机。补发时须由原会话在同一主机重新取得授权，读取的文件内容须与首次发送一致。
- 升级前未记录主机的旧附件、同一路径匹配多台主机、授权失效或文件发生变化时，先核对工作区，再重新声明文件。不会切到另一台主机读同名文件，也不会自动重发已确认的正文或送达未知的附件。
- `/permission` 查询当前会话的 DSH 权限预设和可选名称，`/permission <预设>` 切换当前会话权限预设；已准入且可写的入口可直接切换，只读入口仅允许查询，同时遵守宿主 `im-session-commands` 的 `allow` / `admins` / `passthrough` 策略（如需进一步收紧，可在 `im-session-commands` 中配置 `allow: admins` 与 `admins` 列表）。也可在 Web 中管理。
- 切换立即影响当前会话的沙箱和审批策略。DSH 的 `danger-full-access` 会关闭审批。以原生命令返回的名称为准，不支持旧版 `temp`、`confirm` 和 `fullaccess` 别名。
- 在「设置 → 个人助手 → 消息展示」可以按当前原生聊天/话题修改展示、使用量和输入方式；此处不修改准入、凭据或模型权限。
- DSH 0.4.1-alpha.1 默认 Web 与新建配置使用 `ptc`，旧 `standard` 作为兼容模式按宿主规则恢复。升级不自动修改已有机器人的 `dispatch.agentPreset`；如经单独授权在程序升级提交并健康后迁移，直接运行 `node deploy/migrate-bot-presets.mjs <实例根>` 先通过原生 `ImConnector` 生成含 `beforeUpdatedAt` 的只读预览，授权后用 `--apply --expect <授权预览文件>` 执行（默认内置原生入口，`--connector` 仅作可选注入，停服后运行；不直接改写存储、不读写凭据、不覆盖期间被用户修改的机器人；中断留下的 `writing`/未知记录只回读核对，不误认不重放）。迁移与程序回滚分离，旧会话续聊、新 `/new` 和调度目标分别核对。
- Telegram 直连机器人默认在普通消息进入 DSH 收件箱后贴 👀，并提示正在输入。完成或取消后撤销表情。机器人选项 `reaction: false` 可关闭表情，当前话题用 `/display typing off` 关闭输入提示。回合中的插话不重复提示。👀 只表示受理，不代表用户已读或任务完成。
- 企微智能机器人默认只发终稿。用 `/display reply status` 和 `/display progress on` 在当前聊天开启排队、处理和工具进度，或将机器人选项 `streaming` 设为 `status`（状态）或 `stream`（含正文预览）。排队提示与后续回复共用原始被动回复窗口。临时预览不跨重启，终稿由 DSH 原生发布确认。
- 两端启用预览后，普通回合等待 2 秒再显示，排队提示和首次工具操作可提前显示。进度在同一条预览内更新。思考期间约每 5 秒刷新耗时，工具运行期间约每 10 秒刷新。工具状态用 ●、✓、✗ 分别表示运行、完成、失败，单次操作失败不代表整个任务失败。
- `/display steps standard` 默认显示最近 3 组操作，相邻同名同状态的操作合并计数。`compact` 只显示一行，`detailed` 显示最近 5 组并附工具名。进度不展示推理原文、工具参数或返回内容。`reply stream` 允许用工具前的简短公开说明作标题，`reply status` 只显示状态。进度不会拼入终稿。用 `/display progress off` 隐藏进度，或用 `/display reply final` 关闭整条预览。
- 在 Web 中按 `/status` 返回的会话信息接续工作。查看同一个会话不等于把之后的 Web 消息发到聊天。角色不能改变已打开会话的工作目录。

## 定时任务切换会话与升级恢复

- 在 IM 创建的任务保留原聊天、话题和发起人。普通 `/new`、闲置换新和 `/resume` 不改写调度目标。任务执行完成后优先使用原绑定，或在相同来源、机器人、发送者、聊天、角色和工作目录下选取唯一可写的替代绑定。切换到其他话题不会带走原话题的通知。
- 启动、连接恢复和入口绑定完成时，助手核对 `assistant/schedule-origins.json`。旧来源只有在当前聊天表、角色、工作目录及原作用域都可验证时才转换。原创建会话 ID 继续用于核对调度历史。旧话题无法确认时不会发送到父聊天。此转换不替代[升级前的 IM 存储核对](../install.md#04-停机演练)。
- 原生重置或普通归档时，符合条件的活动目标可移到独立执行会话。若服务中断错过了重置，启动时会检查同一路由是否已换代。已经删除或归档的执行会话需要在自动化页面核对，助手不会凭目录猜测工作区或重建已丢失的上下文。
- 在 PTC 中创建或发布时，助手优先使用原生 `tools/result` 的结构化结果关联回合、任务来源和发布状态；缺少结构化结果时才参考 `tool/ptc-dispatch-start`/`tool/ptc-dispatch` 的尝试信息。仅能证明成功创建且执行中未主动发布的结果会自动回传，部分或未知结果留待核对，不重放任务。
- 升级后旧 `standard` 调度继续按原执行目标和历史核验；从新 PTC 会话新建的任务使用 PTC，是否使用 PTC 取决于创建时的会话上下文，不自动改写历史任务目标。
- 在原入口发送 `/task list` 查看待核对数量及原因。先看自动化投递记录和执行会话，再检查入口绑定、写权限及机器人连接。只有尚未开始发送的结果会在恢复后补投。发送结果不明或部分送达时，请先核对聊天记录，避免重复执行或重复发送。

## 语音转写

`full` 中的 `assistant_transcribe_voice({id: "#12.1"})` 按需读取 **当前回合已认领的 IM 语音附件**。用实际的附件标签，不传任意路径。默认只按需转写；给 `assistant-stt` 行设置 `config.automatic: true` 后可在已准入且选中入站时附上转写，失败保留原附件并说明原因。

DSH 的 `maxInputBytes` 也限制包含转写和触发消息的整份投递。自动转写先去掉可省略的重复文本；仍放不下时不截断转写作为指令，而是保留原消息与附件引用，可写入口会收到超限说明。`/queue`、`/steer` 和带附件的 `/plan` 在命令回复中说明。不会因提示送达未知而再次提交语音。

需另行装配 DSH 的 `@deepseek-ai/dsh-experimental-voice-input-bundle` 和可用的 `speechToText` 提供方。本地提供方优先；云端转写需在 DSH 中显式选定云提供方，并设置 `assistant-stt` 行的 `config.allowCloud: true`。标准 PCM16 单声道 16 kHz WAV 可直接使用；Ogg、AMR 等需在服务的 `PATH` 中提供 `ffmpeg`。可显式注册 HTTP 或本机命令为 DSH 语音提供方，不自动回退。官方 voice input bundle 的默认 auto 顺序可先选到云提供方；需要本机转写时显式选择对应本机 provider。
