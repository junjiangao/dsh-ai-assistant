# Web 直接接入原有 Harness 根会话

## 验收标准与基线

旧版 `73c334b` 的 `packages/assistant-startup/client.js:788–795,836–848` 和 `packages/channel-core/src/index.js:904–947` 允许 Web 所有者把同工作区空闲根会话交给现有入口。验收必须能用原会话 ID 继续原历史；仅新建一个 IM 会话、导入摘要、搜索 Web 历史或使用 `/resume` 均不算通过。

固定基座 `dsh-v0.3.0-rc.2`（`3c8592f5417a5cb74e52832ac656260f3a3b58ee`）的 IM 包中，`sessions.ts:242–265,596–605` 的 ensure 会保留已有 ID 或按 key 派生 ID，且拒绝占用已有外部 ID。bind 只认已托管记录。启动恢复和 deliveredTo 也会按代次推导 ID。单在助手侧传一个 Web ID 或覆盖私有存储都不可行。

## 设计和用户边界

- 候选宿主公开 `im.sessions.adoptRoot`，在原生写队列检查前一入口、目标持久记录和归属。初始代保留原 ID；新代使用宿主派生 ID，重启及历史投递查找保留初始代映射。不得在原 ID 已不存在时创建空会话。保留宿主对工具、审批和持久化的所有权。
- 助手只允许宿主 Web 所有者同源提交。先在“消息展示”核对机器人、聊天及话题，再明确选择发送者和角色，填写目标 ID 并确认。明确告知后续 IM 回合会使用该根会话上下文。拒绝工作区、角色、预设、当前入口、准入或运行状态不匹配的请求。助手不枚举 Web 历史，不复制会话，不读写 IM 私有数据库。
- 接入不会把已有内容重投到聊天；Web 自己发起的回合没有有效 IM 输入认领时不得自动发送回复，也不得让原生 IM 工具凭入口记录直接访问聊天。对 Web 已打开的 Agent 和冷启动 Agent 均须取宿主工具限制与 IM 入口限制的交集。
- 固定版本未提供该扩展。助手只在能力实际存在且准入检查可用时开放提交；不自动修改安装、升级基座或更换版本。未部署候选补丁的实例仍只能用原生 IM 会话接续。

验证范围为本地独立源码工作树和测试夹具，不代表生产启用、部署或真实 IM 联调。宿主具备同等公开能力后应改用上游契约并移除候选补丁。

## 本次实现与核验

前提是独立测试宿主提供[候选 API](upstream-candidates/README.md)，并有原生工具 guard、工作区归档状态、助手任务状态、会话投影和沙箱策略。正式 RC 的设置页不展示此操作，接入 POST 返回 405，不影响普通 Web 会话。

1. 在“消息展示”选择已在线、可写、使用助手终稿的实际入口。展开“接入已有 Harness 根会话”，选中发送者、角色和当前会话。页面只读取该入口的可用记录，不列举目标 Web 历史。提交前若切换会话、撤回准入或入口配置过期，需要重选。
2. 输入同一工作区、同角色和人格、已实际开始过回合且预设已固定的普通 Web 根 ID。没有助手角色快照的根只可接入 default。已归档、仍忙、有待处理输入、角色委派或待完成投递、预设不符、权限不是只读或工作区写入时，不应接入。确认原 DSH 权限、审批记忆及历史仍适合该发送者；群聊需单独确认回复对群成员可见。这里不迁移权限，也不建立第二套审批。
3. 宿主写入成功且当前路由与反查均指向原 ID 才报告成功。原入口会话作为历史保留，可由同入口 `/sessions` 查看。助手在宿主写入前持久标记这个根：这不是授权。若保存结果未确认，**不清除隔离、不自动重试**。刷新会话入口并核对该发送者、角色的当前 ID，或在原入口用 `/sessions` 核对；若仍不明确，先停用该入口并核对宿主状态。重置后原 ID、保存失败且已标记的 ID 均不会因 IM 服务或反查记录暂缺而回退到个人记忆或 Web 委派。
4. 候选的 `im_sessions` 使用 v2，接受 v1，写入后不能假定 stock RC 可读。仅可在独立测试数据根试用；不要将试验数据交回原版。不是部署、迁移或回滚方案。

在助手源码树执行：

```sh
node node_modules/typescript/bin/tsc -p tsconfig.json
node --check packages/assistant-startup/client.js
node --test packages/assistant-native-im/test/*.test.js packages/assistant-roles/test/*.test.js packages/assistant-tasks/test/*.test.js packages/assistant-memory/test/*.test.js packages/channel-telegram/test/topics-web.test.js
```

- 基于 PR #28 的独立助手工作树：上述 149 项通过。包含实际设置页模块和按钮回调（无头 React 替身）、同源 Web handler、群确认、过期重选、提交结果未确认、当前 ID、Web 终稿与 IM 工具隔离、重启后的隐私标记及普通 Web 委派不受影响。
- 固定上游源码通过 `git apply --check --index`；独立候选的 4 项原生测试通过，见[补丁说明](upstream-candidates/README.md)。覆盖冷、热根与重开，Web 先打开的工具交集、错误预设拒绝发布，保留原历史、回执和重置前的反查。
- 另用临时跨树夹具把助手路由测试的 sessions 接到候选 ImSessionHost，实测 Web owner POST → `/sessions` → 下一条 IM → 重建宿主后再次 IM，均命中原 ID，脚本模型两次都读到原历史。会话使用原生 AgentLoop、JSONL 和内存存储域；连接器、HTTP、命令转发以及权限与预设投影用替身。不是完整 Profile、真实浏览器或在线平台验收。
