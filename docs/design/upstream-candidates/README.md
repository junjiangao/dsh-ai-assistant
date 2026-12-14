# DSH 原生能力候选补丁

这些是对 [DeepSeek Harness `dsh-v0.3.0-rc.2`](https://github.com/deepseek-ai/deepseek-harness/tree/3c8592f5417a5cb74e52832ac656260f3a3b58ee) 的源码候选（部分依赖前序补丁），不是 Assistant 插件，也不会被安装器、Profile 或升级器自动应用。Assistant 仍固定使用官方 RC；不把候选源码、替身回归或版本号相同视为宿主已提供对应能力。[上游许可](DSH-LICENSE)。

前十份候选补丁的 `bb6cdc3-` 前缀标识首次制作它们的上游提交，并非当前运行版本。此次在 RC2 的 Git 对象上重新逐份检查并应用；组合验证器只接受固定的 RC2 源码和依赖，拒绝用旧版结果代替。

## Connector 外部协议适配器接口

[`bb6cdc3-connector-external.patch`](bb6cdc3-connector-external.patch) 保存最小宿主侧接入点：本机插件显式注册一个外部代理适配器，通过 `ImConnector.createExternal()` 建立由外部传输维护的 Connector bot。Connector 自身仍拥有 native source、启停、Satori 身份和配置；外部适配器只接收 bot、校验后的 options 和生命周期 signal，**不读取或保存平台密钥**。缺少外部工厂、工厂无法确认远端，或代理未挂载准确的 Satori bot 时不会回退到直连。挂载成功并不证明连接在线：需分别检查 Satori 状态、外部 readiness、账号修订版本和宿主排空能力。读写权限发生改变时，外部适配器重新挂载；移除仅撤掉 DSH 对应入口，常驻进程自身的账号注册和凭据轮换仍需单独接管。

现有平台和 bot 不自动迁移。候选用 Connector 存储 v2 读取历史 v1，写入可能留下 v2 记录，**不得**在同一非测试数据根上试用，也不能回滚到无此能力的 stock RC。该候选不含旧 bot 原 ID/原 source 迁移，不含 IPC、常驻服务及凭据迁移，不为使用中的 Telegram、企微或 Discord 声明连续连接。

在独立、干净的上游测试 checkout 确认补丁适用（只检查，不修改）：

```sh
test "$(git -C "$DSH_SOURCE" rev-parse HEAD)" = 3c8592f5417a5cb74e52832ac656260f3a3b58ee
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

默认 AgentLoop 的 `tryHoldAgentAdmission` 只在无活跃回合、维护、Agent 创建或待处理队列时停止新的写入。用实际 DSH AgentLoop、原生 IM、Satori 替身和本地存储验证：停派不取消正在处理的回合，恢复前不运行下一条，拒绝过期持有凭证；单独这个补丁没有覆盖 Web 与调度器在进入 AgentLoop 之前的写入。该补丁不等于全宿主屏障，不管理进程、存储锁、配置变更或凭据。

## 调度、Web 与终稿的停写边界

- [调度准入](bb6cdc3-schedule-admission.patch)：前四个补丁组合下，冷启动时即使已持有 Agent 准入锁，原生 `ScheduleRuntime.resolveTarget(new)` 仍会先持久化 `pendingDelivery.targetSessionId`，到创建 Agent 才被拒绝。这个顺序可在原生 ScheduleService 加内存存储后端上复现。现在从创建、编辑、立即运行的首次异步准备开始保护，覆盖写入队列、目标预留、会话刷新、最终回执和异步变更通知。定时唤醒在锁内只等待释放；不扫到期任务、不写预留、不轮询。释放后重查准入并按原规则扫描，已关闭的旧实例不再唤醒。管理写、手动运行与来源提交得到 `SOURCE_TASK_RECEIVER_UNAVAILABLE`，不排队重放；只读查看不受限。冷启动用例在加载 ScheduleService **之前**先持锁，不证明 stock RC 自带该启动顺序。
- [Web 会话写入](bb6cdc3-web-write-admission.patch)：按 SessionController 的 `create/selectModel/rename/fork/prompt/updateQueue/cancel` 入口先占用准入，覆盖异步准备和独立保存默认模型。另保护 `follow(activate:true)` 冷激活、`skills.list` 触发目录恢复时的会话变更，保留被动订阅和事件读取。直接调用真实 Remote 方法，未启动浏览器或网络服务。
- [原生 IM 输出收尾](bb6cdc3-handover-output-quiescence.patch)：收件、投递待办都为零仍可能在异步渲染终稿。先从外部停止新输入和 Agent 工作，再用 `trySealHeldImWork(token)` 核对原生入站、会话恢复、渲染、流、发送及存储写入；无法证明已收尾则不切代，不取消在途流。成功封闭后拒绝新的核心发送，释放才恢复。这个检查本身不冻结物理连接。

这三个补丁都依赖前面的准入补丁。还不能据此认定已停止全部写入：独立设置页、文件上传、绕过 Connector 写入凭据和配置的路径，以及其他插件写入口都需要另行确认。脚本不启用在线升级，不授权迁移生产数据。

## Connector 配置冻结

[`bb6cdc3-connector-freeze.patch`](bb6cdc3-connector-freeze.patch) 把已进入 Connector 的开户、增删、编辑、启停、换密和随配置触发的重启视为同一类写入。有进行中或排队写入时不能取冻结凭证；冻结期请求当场失败，解冻后不会补跑。候选可用 `startHeldForHandover` 使冻结早于正常配置入口，再认领和读回原生凭证。读取、平台注册/卸载和按已保存账号挂载入口是独立生命周期；不能因此推断底层凭据设施或随平台存活的物理连接也已停写。仅离线监督夹具启用该设置。

## Web 设置与本地凭据停写

[`bb6cdc3-settings-admission.patch`](bb6cdc3-settings-admission.patch) 把 Web 设置、默认模型、凭据管理和配置编辑器的写入纳入现有 AgentRegistry 准入。进入异步准备的写请求先完成；冻结期间拒绝新写入，不在解冻后补跑。安装版夹具允许启动认证及迁移先完成，再绑定本地凭据服务，避免把生成临时浏览器凭据一并阻断。不声明覆盖其他凭据后端、绕过控制器的文件写入或全部插件入口。

## 宿主停派持证读回

[第十一份补丁](3c8592f-host-admission-readback.patch) 给 AgentRegistry 和 ImService 增加只读校验。无参数查看停派状态，指定凭证时只认可当前持有人。IM 在 Loader 完成装配前不能报告可释放；查询不启动派发，不唤醒待办，旧凭证不能打开下一次停派。

[准入门](../../../deploy/native-host-admission.mjs) 仅在隔离的候选 Profile 使用。Web 和调度入口尚未提供时先持有 Agent 准入；原生 IM 和 Connector 必须已冷停派，启动后只认领一次，不能先开放再补锁。再次放行前同步复核三方凭证、IM 装配与当前实例。凭据写入必须成功绑定同一 AgentRegistry。该门不校验发布包、物理账号及进程锁，不提供全部插件写入口或存储关闭证明，也没有接入默认安装或升级命令。

## 可复现的组合核验

[verify-host.mjs](verify-host.mjs) 要求本地 Git checkout 的 HEAD 恰为上述固定提交。只读已提交的 Git 对象，忽略工作区中的未提交改动，在临时目录依次应用 `connector-external → im-ingress-receipt → im-adopt-root → handover-admission → schedule-admission → web-write-admission → handover-output-quiescence → connector-freeze → settings-admission → lark-resident → host-admission-readback`。检查每个补丁、前十份的历史 Git tree `76d51282c39a49e450bcf3a26eca241616003b86`、最终差异与十一份的 Git tree `44011fd65207653c5ffc180c3c8fe26022aeb012`，退出时清理临时目录。不要把源码组合校验当成已安装二进制的身份验证。第十份 [Lark 驻留候选](bb6cdc3-lark-resident.patch) 只固定实验源码，不改变默认注册；[Lark 离线验收](../../../deploy/test/support/verify-lark-resident.mjs) 另跑，不计入下述 28 项。

在 Assistant 根目录、Linux + Git + Node 24.24.0 下验证。第一条仅检查源码组合；第二条还需要本地已有的依赖，不下载、不安装：

```sh
proof=docs/design/upstream-candidates/verify-host.mjs
node "$proof" --source "$DSH_SOURCE" --apply-only
node "$proof" --source "$DSH_SOURCE" \
  --runtime "$DSH_RUNTIME/node_modules" --dev "$PWD/node_modules" \
  --im "$IM_DEPS/node_modules/@deepseek-ai/cordis-plugin-im-core" \
  --mime "$TYPE_DEPS/node_modules/@types/mime-types"
```

- `--runtime` 是已展开的官方 DSH 0.3.0-rc.2 运行依赖目录（含 Cordis 4.2.0）；`--dev` 使用 Assistant 锁定的 TypeScript 5.9.3 与 @types/node 24.19.2。另两个目录是 IM core 5.0.1 和 @types/mime-types 3.0.1 包根目录，均已在运行依赖中时可省略。核对关键包版本，不代表逐文件核实所有传递依赖。请保留当前平台的文件锁原生依赖：例如 Linux x64 需要 `@deepseek-ai/node-addon-system-linux-x64@0.1.2`，省略可选依赖时可能到打开 JSONL 才失败。
- 编译这次涉及的宿主源码和测试依赖；由 TypeScript 处理原生装饰器、常量枚举和导入，测试引用同一份编译输出。固定用例共 **28 项**：原 Web 根接管 4、Agent 准入 2、IM 停派、持证读回和终稿 4、调度 6、Web 写入口 5、[外部 Connector 到原生收件](combined-host.mjs) 1、原生 Connector 冻结 3、Web 设置和本地凭据准入 3。`combined-host.mjs` 只被复制到临时 Connector 测试目录；真实 ImService 在停派内保留可回读的事件，过滤帧不进入历史，恢复只派发被接纳的消息。
- 用到真实 AgentRegistry、默认 AgentLoop、JSONL 临时会话、ScheduleService、SessionController、ImConnector、ImService 与 Satori。模型、平台适配器和凭据使用本地替身；存储域使用内存后端，调度测试替代 Web 创建桥，Web 测试替代传输、模型默认值保存及文件系统操作。未连接生产模型、平台、账号或数据目录，不是完整宿主构建、全量上游套件或部署验收。


安装版验收追加 [`--profile-start`](../../../deploy/test/support/profile/README.md)，需要完整的官方 RC2 CLI、Web 和内置 CUA 依赖；只检查 Linux 上的默认门控，不操作桌面。单独运行核心组件用例不要求完整 CLI。追加 `--qq-resident` 时，还须在 Assistant 工作区装好本地包链接，例如 `@junjiangao/assistant-runtime`；`--dev` 只提供编译器及类型声明，不替代工作区依赖。

进一步的进程验收可在同一命令追加 `--profile-rust "$PWD/target/debug/dsh-assistant"`（先在本 checkout 离线编译 Rust CLI）。它额外运行 2 条 Loader 核心组件换代回归：真实 native IM、Connector、Satori、AgentLoop、JSON 存储和 JSONL 会话；平台端点和模型为替身。核验正常接管与放行前回退、相同会话 ID 的重开、投递和回执持久化。该组合**不挂载 Web、Scheduler 或全量官方 Profile 插件**。可另用 [assistant-profile-layout.mjs](../../../deploy/test/support/assistant-profile-layout.mjs) 和官方 `--dump-config` 核对完整配置，不把配置组合成功当成完整启动成功。
