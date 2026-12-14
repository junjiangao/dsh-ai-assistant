# DSH 原生能力候选补丁

这些是对 [DeepSeek Harness `dsh-v0.3.0-rc.1`](https://github.com/deepseek-ai/deepseek-harness/tree/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87) 的独立源码候选，不是 Assistant 插件，也不会被安装器、Profile 或升级器自动应用。Assistant 仍固定使用官方 RC；不把候选源码、替身回归或版本号相同视为宿主已提供对应能力。[上游许可](DSH-LICENSE)。

## Connector 外部协议适配器接口

[`bb6cdc3-connector-external.patch`](bb6cdc3-connector-external.patch) 保存最小宿主侧接入点：本机插件显式注册一个外部代理适配器，通过 `ImConnector.createExternal()` 建立由外部传输维护的 Connector bot。Connector 自身仍拥有 native source、启停、Satori 身份和配置；外部适配器只接收 bot、校验后的 options 和生命周期 signal，**不读取或保存平台密钥**。缺少外部工厂、工厂无法确认远端，或代理未挂载准确的 Satori bot 时不会回退到直连。挂载成功并不证明连接在线：需分别检查 Satori 状态、外部 readiness、账号修订版本和宿主排空能力。读写权限发生改变时，外部适配器重新挂载；移除仅撤掉 DSH 对应入口，常驻进程自身的账号注册和凭据轮换仍需单独接管。

现有平台和 bot 不自动迁移。候选用 Connector 存储 v2 读取历史 v1，写入可能留下 v2 记录，**不得**在同一非测试数据根上试用，也不能回滚到无此能力的 stock RC。该候选不含旧 bot 原 ID/原 source 迁移，不含 IPC、常驻服务及凭据迁移，不为使用中的 Telegram、企微或 Discord 声明连续连接。

在独立、干净的上游测试 checkout 确认补丁适用（只检查，不修改）：

```sh
test "$(git -C "$DSH_SOURCE" rev-parse HEAD)" = bb6cdc38265d7e445b9ae6e18ff025cc918a9b87
git -C "$DSH_SOURCE" apply --check --index "$ASSISTANT_SOURCE/docs/design/upstream-candidates/bb6cdc3-connector-external.patch"
```

补丁带有原生 Connector 回归。离线 smoke 使用真实 Connector 存储和 Satori 装配、平台与凭据替身，覆盖直连保留、外部代理启停与重开、不读取平台密钥且不回退。未启动正式 DSH Profile、真实平台、生产存储或 systemd。

## 原生普通入站回执

[`bb6cdc3-im-ingress-receipt.patch`](bb6cdc3-im-ingress-receipt.patch) 增加 `ctx.im.getReceivedEvent(bot,eventId)`。只有 native IM 已写入持久收件去重记录、且仍在保留窗口，才返回接收时间和可选历史消息 key。按策略忽略而未入历史的正常帧也有回执，因此不必停住所有账号；但回执不代表已调度、已执行或已送达。没有扩展时，连续接收候选不能用空回执或仅靠历史猜测。只覆盖普通消息（非按钮），不增加公网接口或模型工具。实际 ImService 与离线 Satori 替身已验证正常消息、正常过滤和不同 bot/event 的查询区别。

## 普通 Web 根会话接管

[`bb6cdc3-im-adopt-root.patch`](bb6cdc3-im-adopt-root.patch) 在宿主增加 `ImSessions.adoptRoot()` 和 `wasAdopted()`。宿主核对持久根的 ID、工作区、已挂载 preset、原入口修订与写权限；用户已有的 JSONL 会话不复制。接入后日期、会话 ID 和宿主历史仍来自原会话，IM 代次与原生回执由宿主处理。Web 先恢复原会话时仍施加接管入口的工具范围；不匹配则拒绝恢复，不静默降级。助手侧用户授权、选中入口和普通 Web 回合的投递隔离仍是单独的验收项。

在相同固定 checkout，可用 `git -C "$DSH_SOURCE" apply --check --index "$ASSISTANT_SOURCE/docs/design/upstream-candidates/bb6cdc3-im-adopt-root.patch"` 验证补丁。补丁自带离线测试 `node --experimental-transform-types --test packages/experimental/im/tests/adopt-root.test.mjs`，要求上游工作区依赖已编译。已用固定宿主代码与脚本模型验证原 ID、回执、重开、重置、授权和 Web 工具范围。此补丁也使用有版本的存储：只供独立测试数据根，不是生产迁移或回退指引。

## 交接停派与 Agent 准入

[`bb6cdc3-handover-admission.patch`](bb6cdc3-handover-admission.patch) 与前三个补丁同属固定 RC 的候选。原生 IM 支持隔离候选使用 `startHeldForHandover` 在组合启动后继续停派；现有运行代可通过 `holdDispatchForHandover` 停止下一条派发和恢复，`waitHeldDispatch` 只等已经进入的处理结束，`releaseHeldDispatch` 只接受当前持有凭证。停派期间普通入站仍可持久写入；它不代表已调度，按钮和交互不排队重放。

默认 AgentLoop 的 `tryHoldAgentAdmission` 只在无活跃回合、维护、Agent 创建或待处理队列时停止新的写入。用实际 DSH AgentLoop、原生 IM、Satori 替身和本地存储验证：停派不取消正在处理的回合，恢复前不运行下一条，拒绝过期持有凭证；没有对真实 Web 请求、调度器副作用、平台控制或生产数据做验收。该补丁不等于全宿主屏障，不管理进程、存储锁、配置变更或凭据。

在独立且已编译的 DSH 工作区运行：

```sh
node --experimental-transform-types --test packages/experimental/im/tests/{agent-admission,im-dispatch}-handover.test.mjs
```
