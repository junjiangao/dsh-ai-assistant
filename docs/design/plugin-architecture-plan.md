# 插件化架构演进设计与实施计划

> **历史设计，非当前使用说明。** 下文保留当时的接口、命令和决策背景。当前版本以[原生 DSH 架构](upstream-alignment.md)和[安装指南](../install.md)为准。

> 状态：**M1a–M4b 全部完成；阶段 PR #7–#13 已于 2026-12-03 依次合入 main**｜设计基线：`e23407d`｜实施起点：`5e70e4f`｜宿主基线：DSH `0.2.3-alpha.3`

本文档基于 DeepSeek Harness（DSH，`@deepseek-ai/cordis` + `dsh-base` + `dsh-web-app`）的插件组合机制，重新审视 `dsh-ai-assistant` 现有代码结构，给出从「单体通道核心 + 硬编码组合补丁」向「细粒度单包即插件 + 显式扩展点 + 双组合（纯 Web / 全功能）自由拼装 + 通道热卸载/热重载」演进的目标架构与分阶段实施计划（M1a → M4b）。

---

## 1. 背景与现状诊断

### 1.1 DeepSeek Harness 的四层抽象

在 DSH `0.2.3-alpha.3` 中，插件化由四个不同层次协作完成（不可混为一谈）：

1. **Package（npm 包）**：物理代码分发单元，包含 `exports`、`files` 与本地/外部依赖。
2. **Cordis Loader Row（行实例）**：`cordis.patch.yml` 中注册的一条插件配置，受 `disabled: !!js` 门控；被禁用的行不会执行 `init`/`apply`。
3. **Service（DI 服务）**：插件通过 `ctx.provide` 暴露的运行期服务，扩展通过 `ctx.inject` 按需依赖。
4. **Profile Bundle Layer（组合层）**：DSH `plugin-manager`（`bundleManifest`/`reconcile`）仅将声明了 `dsh.bundle.patch` 的直接依赖纳入 `dsh.profile.bundles`，`app-boot` 按 `profile.bundles` 显式顺序加载，**不会递归把普通 npm 依赖当作 Profile layer 激活**。

因此，要支持“通过 `dsh plugin add` 自由装卸独立通道或能力”，包本身必须交付符合宿主契约的 bundle 元数据与补丁，而不是仅作为普通库包安装。

### 1.2 当前项目的结构性失衡（基线 `e23407d`）

当前仓库已完成多项独立化基础（`channel-telegram` 与 `channel-wecom` 已是独立包、模型回退已是独立导出、角色/工作区策略 A、后台任务、`schedule-routes` 调度投递解耦与受管冷重建升级事务均已落地），但仍存在以下结构性耦合：

| 维度 | 现状实据 | 架构影响 |
| --- | --- | --- |
| **1. `channel-core` 承载过多正交领域** | `packages/channel-core/src/` 同时包含守护锁/心跳/看门狗、IM 传输治理、提问审批、多角色路由与 Web 设置、后台任务、`schedule-routes` 定时投递路由、STT 语音转写、命令路由器与 `/upgrade` 宿主机运维桥接。 | 角色与记忆作用域无法脱离 `channel-core` 独立用于纯 Web 助理；`assistant-memory` 被迫反向查 `channelCore.memoryScope`。 |
| **2. 启动器反向硬依赖具体通道** | `packages/assistant-startup/package.json` 直接依赖 `channel-core`、`channel-telegram`、`channel-wecom`；`assistant-startup/src/index.js` 在 `--doctor` 中硬编码动态 `import` 各通道包做探测。 | 每新增一个通道都必须修改启动器与依赖清单，无法由通道自行提供诊断探针。 |
| **3. 通道包缺少宿主激活契约与双重白名单** | `channel-telegram` 与 `channel-wecom` 仅作为普通库包由 `assistant-bundle/cordis.patch.yml` 静态声明，无 `dsh.bundle.patch` 元数据；`owners` 白名单在 `channel-core.config.owners` 与 `DSH_WECOM_*` 两处重复维护。 | 通道无法通过 `dsh plugin add` 独立装卸；白名单多处维护容易漂移。 |
| **4. IM 命令与回调系统封闭** | `packages/channel-core/src/commands.js` 采用静态 `REGISTRY` + 集中分支；按钮回调前缀硬编码在核心模块内部。 | 外部能力无法以受控方式注册 IM 命令或交互回调。 |
| **5. 门控表达式重复与配置权威分散** | `packages/assistant-bundle/cordis.patch.yml` 中相同的 `disabled: !!js` 表达式重复多处；Profile 级设置与实例业务台账的读写边界缺乏统一契约表。 | 新增插件行易漏配 `--once`/`--doctor` 门控；改配置时容易混淆热生效与需重启边界。 |
| **6. 通道核心耦合 Linux 宿主机运维** | `packages/channel-core/src/upgrade.js` 直接通过 `execFile`/`systemd-run` 调用宿主机 `dsh-assistant` CLI。 | 平台无关的消息治理核心与 Linux systemd 运维桥接耦合。 |

---

## 2. 设计原则、信任模型与边界约束

1. **单职责、单包即插件**：核心服务只提供抽象注册表与生命周期协调，不 `import` 具体扩展实现；每个独立可装卸的能力/通道包同时交付代码导出与最小 `cordis.patch.yml` + `dsh.bundle.patch` 元数据。
2. **依赖倒置与兼容演进**：
   - 新增扩展注册接口（`registerDoctorCheck`、`registerCommand`、`registerCallback`、`registerInboundTransform`、`registerOutboundRouteResolver` 等）统一返回带**所有权 token** 的幂等注销函数 `() => void`。
   - 既有 `registerAdapter` 保持返回 `ChannelHost` 的兼容签名，并显式补充注销协议（如 `host.unregister()` 或独立 `unregisterAdapter(id, token)`），避免破坏现有适配器调用方。
3. **复用 DSH 宿主基座**：继续由 DSH 承载模型、会话、工具、调度、权限、Web 控制台与设置框架，不重写宿主能力。
4. **进程内插件与宿主机 CLI 的控制面边界**：
   - **DSH 进程内（ESM 插件）**：负责身份、记忆、角色、任务与调度路由、IM 通道、命令交互与 Web 设置；服务端运行时依赖限于 Node.js 内建模块与本仓库包。
   - **宿主机层（Rust `dsh-assistant` CLI）**：负责安装、systemd、事务升级/冷重建/离线回滚、健康聚合、日志、备份恢复、卸载。
   - **交互契约**：通过「**受限 `argv` 子进程控制（`execFile`/`systemd-run`）+ 版本化文件状态契约（`host.pid`、`heartbeat.json`、`upgrade-notice.json`、`upgrade-result.json`）**」协作；不另造请求文件 watcher 或自定义 IPC。
5. **信任模型（明确安全边界）**：
   - 进程内加载的 ESM 扩展属于**可信代码**；npm 包边界、Cordis DI 隔离、owner 白名单与 DSH 工具/工作区权限均**不是代码沙箱**，也不构成整机隔离。
   - 不可信第三方插件的进程级沙箱隔离明确列为非目标。
6. **业务状态与升级回滚兼容（红线）**：
   - Rust 升级事务的 `checkpoint`/`rollback` 仅备份恢复 Profile 目录（含 Profile 内设置文件）与 systemd unit，**不回滚 `$DSH_HOME/channels/*` 等实例业务台账**。
   - 因此 M1–M3 拆包期间**严禁顺带变更既有业务文件路径与 JSON schema**（纯移动模块、保持读写格式兼容）；任何未来 schema 演进必须另立向后兼容读写窗口与失败恢复规则。
   - 保留既有升级事务契约：`appCommit` 三字段（未知或回滚失败一律 `null`）、先落盘 `upgrade-result.json` 再清理 journal、提交后脚本非零退出不覆写 `rolled_back`、普通 `--dry-run` 零写入。

---

## 3. 目标分层架构

### 3.1 包依赖与运行时注册分层图

下图严格区分**静态包依赖（实线）**与**运行时注册/可选注入（虚线）**：

```mermaid
flowchart TB
    subgraph Host["DSH 宿主基座（dsh-base + dsh-web-app）"]
        Cordis["Cordis DI / Events / Commands / Tools / Settings / Schedule"]
    end

    subgraph Core["第一层：极简助理内核（Core）"]
        Runtime["assistant-runtime<br/>mode 解析 / doctor 注册表 / 生命周期协调<br/>（M3 迁入 PID 锁 / 心跳 / 看门狗 / 审计 / 原子 JSON）"]
        Startup["assistant-startup<br/>SOUL & SYSTEM / --once / --doctor 聚合 / 模型回退"]
    end

    subgraph Caps["第二层：可插拔能力插件（Capabilities）"]
        Roles["assistant-roles<br/>多角色 / 人格 / 工作区策略 A / Web 设置<br/>中性会话作用域服务"]
        Memory["assistant-memory<br/>长期记忆工具 + Prompt"]
        Tasks["assistant-tasks<br/>后台子任务 (/task) + schedule-routes 定时投递路由"]
        STT["assistant-stt<br/>语音转写入站转换器"]
        Ops["assistant-ops-bridge<br/>/upgrade 命令 + 确认回调 + 重启回报"]
    end

    subgraph Channels["第三层：瘦身通道内核 + 独立通道插件（Channels）"]
        ChCore["channel-core（纯传输治理）<br/>路由 / 收据 / 投递账本 / 限速 / 提问审批 / 扩展注册表"]
        TG["channel-telegram<br/>独立适配器 + doctor row"]
        WeCom["channel-wecom<br/>独立适配器 + doctor row"]
        Other["channel-feishu / slack / ...<br/>后续扩展通道"]
    end

    subgraph Bundles["第四层：薄组合层（Profile Bundles）"]
        CoreBundle["assistant-core-bundle<br/>纯 Web + 身份 + 记忆 + 角色 + 模型回退"]
        FullBundle["assistant-bundle<br/>默认全功能组合（向后兼容）"]
    end

    Startup --> Runtime
    ChCore --> Runtime
    Roles --> Runtime
    Tasks --> Roles
    Memory -.->|"optional inject (中性作用域)"| Roles
    Roles -.->|"registerCommand (/agent)"| ChCore
    Tasks -.->|"registerCommand (/task) / registerOutboundRouteResolver"| ChCore
    STT -.->|"registerInboundTransform"| ChCore
    STT -.->|"registerDoctorCheck"| Runtime
    Ops -.->|"registerCommand (/upgrade) + registerCallback"| ChCore
    TG & WeCom & Other -.->|"registerAdapter"| ChCore
    TG & WeCom & Other -.->|"doctor row -> registerDoctorCheck"| Runtime
    CoreBundle --> Core & Roles & Memory
    FullBundle --> CoreBundle & ChCore & Tasks & STT & Ops & TG & WeCom
```

### 3.2 目标包职责与单包交付矩阵

| 包名 | 层级 | 核心职责 | 静态依赖 | 独立装卸契约（M4） |
| --- | --- | --- | --- | --- |
| `@junjiangao/assistant-runtime` | Core | 唯一 mode owner（`daemon`/`once`/`doctor`）、`registerDoctorCheck` 注册表、有序停服与热卸载屏障；M3 承接 PID 锁、心跳、看门狗、审计日志与 `writeJsonAtomicSync`。 | 无内部包依赖 | 随 `assistant-core-bundle` 提供 |
| `@junjiangao/assistant-startup` | Core | `SOUL.md`/`SYSTEM.md` 装配、`--once` 执行器、`--doctor` 聚合输出、独立导出的模型回退插件。 | `assistant-runtime` | 随 `assistant-core-bundle` 提供 |
| `@junjiangao/assistant-roles` | Capabilities | 角色配置（`assistant-agent-settings.json`）、人格、默认共享默认工作区（策略 A）、Web 设置页、**中性会话作用域服务**、可选 `/agent` 命令。 | `assistant-runtime`（可选注入 `channelCore`） | 直带最小 `cordis.patch.yml` + `dsh.bundle.patch` |
| `@junjiangao/assistant-memory` | Capabilities | 长期记忆读写工具与动态提示词注入。 | 无强内部依赖（可选注入 `assistantRoles`、`assistantRuntime`） | 直带最小 `cordis.patch.yml` + `dsh.bundle.patch` |
| `@junjiangao/assistant-tasks` | Capabilities | 后台子任务编排（`/task`）+ **`schedule-routes` 定时任务投递路由**（`schedule_create` 捕获、唯一性对账/分页截断保护、归档前迁移、`stopActivity` 差异、三级出站解析、owner 撤销、不占日常 `inFlight`）。 | `assistant-roles`、`assistant-runtime`（可选注入 `channelCore`） | 直带最小 `cordis.patch.yml` + `dsh.bundle.patch` |
| `@junjiangao/assistant-stt` | Capabilities | 语音附件转写（HTTP / 本地命令），通过入站转换钩子与 doctor 探针接入。 | `assistant-runtime`（可选注入 `channelCore`） | 直带最小 `cordis.patch.yml` + `dsh.bundle.patch` |
| `@junjiangao/assistant-ops-bridge` | Capabilities | IM `/upgrade [check\|run\|status]` 命令、确认回调、受限 `argv` 调 `systemd-run`/`dsh-assistant` 与重启后回报。 | `assistant-runtime`、`channel-core` | 直带最小 `cordis.patch.yml` + `dsh.bundle.patch` |
| `@junjiangao/channel-core` | Channels | 纯消息收发治理：会话路由、收据去重、投递账本（`(routeKey, sessionId, turn)` 隔离）、流式与终稿结算、限速、代理、提问审批桥、基础会话命令、统一扩展注册表与通道热卸载协调。 | `assistant-runtime` | 直带最小 `cordis.patch.yml` + `dsh.bundle.patch` |
| `@junjiangao/channel-telegram` | Channels | Telegram Bot API 传输、归一化、渲染、内联按钮、自带 `owners` 与独立 `doctor` 子导出/row。 | `channel-core`、`assistant-runtime` | 直带最小 `cordis.patch.yml` + `dsh.bundle.patch`（含独立 doctor row） |
| `@junjiangao/channel-wecom` | Channels | 企业微信（`simulated`/`wecom`/`bot`/`bridge`）单/多实例传输、`msgFormat` 开关、自带 `owners` 与独立 `doctor` 子导出/row。 | `channel-core`、`assistant-runtime` | 直带最小 `cordis.patch.yml` + `dsh.bundle.patch`（含独立 doctor row） |
| `@junjiangao/assistant-core-bundle` | Bundles | 纯 Web 极简组合：回环 Web 控制台 + `runtime` + `startup`（身份/回退）+ `memory` + `roles`。 | 组合 Core + 基础 Capabilities | 独立 Profile 入口 bundle |
| `@junjiangao/assistant-bundle` | Bundles | 默认全功能组合（保持现有安装/升级体验向后兼容）。 | 组合 `assistant-core-bundle` + `channel-core` + 通道与能力包 | 默认 Profile 入口 bundle |

**单包即插件的稳定 Row ID、去重与层编排约定（M4）**：
- 每个可独立装卸的包在 `package.json` 中声明 `dsh.bundle.patch`（指向包内 `cordis.patch.yml`）、完整 `files` 清单与显式 `exports`（包含主入口与 `./doctor` 轻量探针子导出）。
- 所有 row id 采用全局唯一命名空间（如 `assistant:channel-telegram`、`assistant:channel-telegram:doctor`、`assistant:stt`、`assistant:ops-bridge`）。
- **唯一插入源与冲突显式失败**（对齐宿主 `applyPatches` 语义：DSH 对 `insert` 执行数组 `push`，不会因 ID 相同自动删除重复插入项）：基础组合为全部可选 row 提供唯一的禁用槽位 `insert` 定义，单包与完整组合只交付激活覆盖；生成器按包与 row 身份校验唯一插入，后续层不得重复 `insert`；若检测到相同包或 row 身份存在版本/定义冲突，必须直接失败报错，绝不静默择一。
- **依赖层显式有序激活**：npm 本地依赖递归安装不等于 Profile 层递归激活。在纯 Web（`assistant-core-bundle`）基础上单独 `dsh plugin add` 通道包（如 `channel-telegram`）时，安装与编排流程必须保证其依赖的 `channel-core` bundle 层按 `dsh-base → dsh-web-app → assistant-core-bundle → [channel-core] → [按需能力/通道包或 assistant-bundle] → 实例补丁` 顺序唯一激活；“全功能包 + 再次 `add` 同能力”与反向移除均按上述唯一插入源规则收敛。
- **旧实例 Row ID 覆盖兼容**：对现有已部署实例中按旧 row id 书写的实例级 `cordis.patch.yml` 覆盖项，在 M4 引入新 `assistant:*` 命名空间时必须保留旧 ID 兼容入口或提供显式迁移映射与升级前预检，避免旧实例补丁因 target 不存在被静默跳过。

---

## 4. 核心扩展点与生命周期契约

### 4.1 `assistantRuntime`（`M1a` 前置：模式、诊断注册表与生命周期底座）

```js
/**
 * @typedef {object} DoctorCheckResult
 * @property {boolean} ok
 * @property {string} detail
 * @property {'error'|'warn'|'info'} [severity]
 * @property {boolean} [skipped]          // 未启用或未配置时显式标明，不与失败混淆
 */

/**
 * @typedef {object} DoctorCheckSpec
 * @property {string} id                  // 全局唯一；重复注册抛错
 * @property {string} label
 * @property {number} [timeoutMs]         // 单探针超时上限，默认 10000ms
 * @property {boolean} [network]          // 是否访问外部网络（便于区分非守护诊断与纯离线检查）
 * @property {(signal: AbortSignal, timeoutMs: number) => Promise<DoctorCheckResult> | DoctorCheckResult} run // 可忽略参数；超时后取消信号供合作式清理
 */

/**
 * @typedef {object} AssistantRuntimeService
 * @property {'daemon'|'once'|'doctor'|'help'} mode // help 为启动即退出的控制路径
 * @property {{mode: string, task?: string, errors: string[]}} selection
 * @property {string} dshHome
 * @property {string} runDir
 * @property {string} auditDir
 * @property {(spec: DoctorCheckSpec) => () => void} registerDoctorCheck
 * @property {(options?: { offlineOnly?: boolean, timeouts?: Record<string, number> }) => Promise<Array<{ id: string, label: string } & DoctorCheckResult>>} runDoctorChecks
 */
```

- **解决 `--doctor` 禁用行不可达问题（关键）**：
  - 在 `--doctor` 模式下，`channel-core` 与各通道的守护态 adapter row 依然保持 `disabled`（不建长连接、不占端口、不抢 PID 锁）。
  - 每个通道包额外导出**不依赖 `channel-core`** 的轻量 `./doctor` 插件（M1a 在全功能 bundle 注册为独立 doctor row，M4a 迁入包内 `cordis.patch.yml`；仅在 doctor 模式启用，只注入 `assistantRuntime`）。
  - 引导顺序严格固定：**`assistantRuntime` 提供服务 → 各独立 doctor row 向 `assistantRuntime` 注册探针 → Cordis loader 收敛 → `assistant-startup` 的 `--doctor` 入口调用 `runDoctorChecks()` 聚合输出并决定退出码**（任何 `severity === 'error' && !ok` 返回非零；超时按单探针失败处理，不拖死其余探针；未安装/未启用与探测失败清晰区分）。
  - 彻底消除 `assistant-startup` 对具体通道包的依赖和硬编码动态 `import`，也避免 `assistant-startup` 与 `assistant-runtime` 互相等服务。

### 4.2 `assistantRoles` 中性会话作用域契约（`M3a`，无通道依赖）

为保证不挂载 `channel-core` 的纯 Web 助理也能完整使用角色与长期记忆隔离，会话作用域服务由 `assistant-roles` 唯一解释并提供读/写与恢复接口（不归属 `channel-core`）：

- **可选注入机制**：`assistant-roles` 与 `assistant-tasks` 主服务**不把 `channelCore` 声明为必需注入**，IM 桥接代码隔离在独立的可选注入子作用域中；`assistant-memory` 直接可选注入 `assistantRoles.resolveSessionScope(sessionId)`，在缺失 `assistantRoles` 时仍可正常处理未绑定角色的全局会话。
- 明确五类会话的持久映射与降级规则：
  1. **普通 Web 会话**：未绑定角色 → 使用默认全局记忆作用域。
  2. **显式角色 Web 会话**：按会话绑定持久化角色 ID → 使用该角色作用域与默认工作区（策略 A：具名角色默认共享默认工作区 `Assistant`，不退化为每角色强制独立目录）。
  3. **IM 会话**：按 `(channel, account, owner, routeKey, role)` 隔离，由 `channel-core` 经 `assistantRoles` 公开绑定接口写入/查询。
  4. **委派后台任务**：按 `(role, taskId)` 隔离并继承发起方约束。
  5. **独立调度会话**：`assistant-tasks` 仅持久化既有关联信息（不改变 `schedule-routes.json` schema、不复制 `persona`/`memoryScope` 为第二权威），启动与恢复时通过 `assistantRoles` 恢复 `persona` 与 `memoryScope`，`preset`/`cwd` 沿用现有调度路由继承规则。
- **安全降级红线**：“未配置角色”才回退全局记忆；“已配置角色但作用域元数据损坏或 `assistantRoles` 暂不可用”必须显式报错/拒写，绝不静默退回全局记忆造成跨角色串写。

### 4.3 `channelCore` 扩展点与不可绕过的安全契约（`M1b`）

#### 1) 动态命令注册：`registerCommand(spec)`

```js
/**
 * @typedef {object} ChannelCommandSpec
 * @property {string} name                   // 小写命令名（不含前导 /）；重复注册抛出明确错误
 * @property {string} [input]                // 用法提示，例如 '[check|run|status]'
 * @property {string} description            // 简短描述，驱动 /help 与适配器菜单
 * @property {'any'|'entry'|'notify'|'owner'} [permission] // 默认 'any'
 * @property {boolean} [hidden]
 * @property {(ctx: ChannelCommandContext) => Promise<void | string>} handler
 */
```

- **权限口径（不可绕过）**：`'any'` 仅表示「**已通过入口 owner 门禁的授权用户**」，绝非未授权用户；`/upgrade` 等宿主机敏感命令保留独立的管理权限谓词。
- **菜单同步**：注册或反注册时自动刷新命令查找表，并在适配器支持既有 `setCommandMenu` 能力时增量同步菜单（兼容现有 `ChannelAdapter` 协议，不虚构未定义的 `syncCommands`）。
- 全部命令统一走核心审计（`audit.record('command', ...)`）。

#### 2) 按钮回调注册：`registerCallback(prefix, handler)`

- 系统保留前缀（`q:` 提问、`a:` / `ap:` 审批）禁止外部插件抢占；前缀冲突或重叠在注册时直接抛错。
- 所有回调处理器必须验证 `routeKey`、操作者 `actor`（重验 owner 权限）、`nonce`/TTL 过期与一次性认领语义，并统一管理平台 ack 与审计。

#### 3) 入站预处理管线：`registerInboundTransform(spec)`

- 严格在「收据去重 → owner 白名单校验 → 附件下载」**之后**、提交 `sessionController.prompt` **之前**按 `order` 执行。
- **不可篡改字段**：转换器只允许加工正文/附件转写结果（如 `assistant-stt` 注入转写文本，失败降级为「附件 + 说明」），**核心层在转换后强制冻结/校验 `channel`、`account`、`userId`、`chatId`、`threadId`、`rawId`、`requestId`**，防止授权后被篡改身份或破坏幂等。

#### 4) 适配器 `owners` 策略与宿主事件约束

- **`owners` 合并规则（绝不做并集扩权）**：
  - 严格区分 `channel-core.config.owners[adapter.id]` 的「**键缺失**」与「**显式 `[]`**」：键缺失时可采纳适配器自身声明的 `owners`；显式配置为 `[]` 时仍**拒绝所有入站**。
  - 传输层自身的 `allowedUsers` 与核心策略保持双重生效，不降低现有门禁。
  - 生效后的统一 owner 策略供入站、按钮回调、主动通知、后台任务与调度出站共用，按 `(adapter.id, account)` 隔离；owner 被撤销后，既有旧绑定、在途任务与调度出站必须立即按新白名单拒绝投递。
- **宿主事件契约**：带 carrier 的 DSH 事件必须使用 `ctx.on(name, fn, { global: true })`；IM 提问与审批必须 `{ global: true, prepend: true }`，仅认领已绑定会话，未认领时调用 `next()` 交还宿主。
- **调度出站解析扩展点（三态契约）**：`channel-core` 暴露 `registerOutboundRouteResolver`（供 `M3b` 的 `assistant-tasks` 接入 `schedule-routes`）与只读消息绑定查询接口（避免反向静态依赖）：
  - 解析器必须返回明确三态之一：**`{ status: 'resolved', route }`**（命中目标路由）、**`{ status: 'not-applicable' }`**（非本解析器负责，继续下一级）、**`{ status: 'denied', reason }`**（明确拒投，例如 owner 已撤销，**立即终止后续 fallback**，绝不因返回 `undefined` 滑落到原会话/历史绑定/默认 notify）。
  - 三级出站解析优先级固定为：① 活跃 `schedule-routes` 绑定 → ② 会话既有 IM 路由 → ③ 默认通知路由（`notify`）；provider 抛错时按保守拒投/记录错误告警处理，卸载后仅保留 ②→③ 兜底。
  - `source.kind / source === 'schedule'` 的基础 `unattended` 分类与 `(routeKey, sessionId, turn)` 投递隔离保留在 `channel-core` 公共事件治理中，即使 resolver 未安装或已卸载，调度回合也绝不占用日常用户对话的 `inFlight`。

### 4.4 生命周期协调与 M4 通道热卸载/热重载协议（M4 必选目标）

本机 Cordis `Fiber._unload` 对同一 fiber 下的多个 disposer 使用 `Promise.all` 并发执行，因此**不能依赖多个 `ctx.effect` 逆序串行来保证停服或卸载安全**。必须建立显式协调协议：

1. **带所有权 Token 的注册与注销**：
   - `registerAdapter` 保留返回 `ChannelHost` 兼容层，并在 `ChannelHost` 上提供幂等的 `unregister()`；所有 `register*` 内部绑定唯一 `registrationToken`，旧 disposer 绝不会误删重新注册后的同名 `adapter.id` 或命令。
2. **单通道热卸载 / 热重载协议（M4 必选验收，不停止进程级 watchdog）**：
   - **Phase 1（`draining`：停收新流量、保留在途 lease）**：将目标 `adapter/epoch` 标记为 `draining`，立即拒绝新入站与新注册请求，但**已受理在途请求持有的执行 lease 仍保持有效**，确保正常排空不丢失权限与上下文。
   - **Phase 2（在途排空屏障 Drain Barrier 与超时封口）**：等待该通道当前在途 lease 与未结算终稿投递完成（带可配置上限超时，如 `15s`）。若排空超时，对旧 `(sessionId, turn)` 与 `epoch` 写入归属/`tombstone` 封口：晚到的宿主事件不得在新 `epoch` 创建新 delivery，旧异步返回不得改写新记录；对已发出但平台响应未知的请求标记为结果未知，不因超时自动重发。
   - **Phase 3（独立超时 `adapter.stop()` 与最终撤销）**：为 `adapter.stop()` 设置独立超时上限；确认底层轮询/长连接/本地回调监听停止后，**最终撤销**该通道的 adapter 与交互票据、提问及审批，并刷新命令菜单。command / transform 属于独立能力 fiber，doctor 属于独立诊断 row，由各自 disposer 撤销；停用单个通道不删除其他通道仍需使用的共享能力。若 `adapter.stop()` 超时且无法确认底层资源已释放，该 `adapter.id` 进入**隔离态（quarantined）**，禁止新 `epoch` 争用同一端口/长连接，其余通道与 Web 控制台照常运行。
   - **热重载**：确认旧实例干净退出后，同 `adapter.id` 重新加载（修改配置、启停 Cordis 行、动态挂载新通道）分配新的 `registrationToken` 与递增 `epoch`，防止旧短号冲突与旧回调串入。
3. **整进程有序停服协议（与现有 `channel-core` 对齐）**：
   - `assistantRuntime` 通过单一协调入口串行执行：**先同步停止进程级 watchdog（防止正常慢收尾触发 `SIGKILL`）→ 停新入站/排空/调用各 `adapter.stop()` 并完成必要落盘 → 停止 heartbeat → 最后释放 `host.pid` 锁**。
4. **明确技术边界与宿主 HMR 前置**：
   - 热卸载/热重载针对的是 **Cordis 行启停、配置变更重载与动态新增未加载插件包**。
   - 本机 DSH `plugin-manager` 仅在宿主 `hmr` 服务存在时触发运行期 `reconcileProfile`（无 HMR 时仅校验 entries）；因此 M4b 必须明确验证宿主 HMR 前置条件，验收以运行期 row/fiber、服务与 adapter 注册状态为准，不能把 `dsh plugin add` 命令退出码 0 等同于运行期已激活。
   - 受 Node.js ESM 模块图无法原地卸载已缓存模块文件的限制，**升级已加载包的代码版本**仍走受管重启（`dsh-assistant upgrade --maintenance`）。

---

## 5. 配置、启动模式门控与状态兼容治理

### 5.1 配置与状态权威矩阵

| 类别 | 权威位置 | 权限 / 回滚范围 | 生效方式 | 典型项 |
| --- | --- | --- | --- | --- |
| **凭据与宿主机网络边界** | `${ASSISTANT_CONFIG_DIR:-~/.config/dsh-assistant}/env` | `0600`；由 systemd `EnvironmentFile` 注入；**不回滚**；不进 Web 返回；预检代理/registry 仅白名单脱敏展示 | **需重启** | `DEEPSEEK_API_KEY`、`TELEGRAM_BOT_TOKEN`、`DSH_WECOM_*` 密钥与回调端口、`DSH_ASSISTANT_WEB_PORT`、代理与 registry |
| **Profile 结构与组合** | `$DSH_HOME/profiles/assistant/package.json` & `cordis.patch.yml` | 由 `dsh plugin` / `deploy/install.sh` 管理；**随升级 checkpoint 回滚** | **需重启**（M4 通道行启停支持热重载） | 启用 Bundle/单包插件列表、模型 provider 覆盖 |
| **Profile 内助理设置** | `$DSH_HOME/profiles/assistant/assistant-agent-settings.json`、`assistant-wecom-replies.json` | 随 Profile 快照备份与回滚；Web 设置 API 带 revision 乐观锁 | **保存后更新内存**（如 `msgFormat` 下一条消息生效、角色配置实时生效） | 角色定义/绑定偏好、企微流式与 `msgFormat` 覆盖 |
| **实例运行与业务台账** | `$DSH_HOME/channels/*.json`、`inbox/`、`storages/` | 持久化业务数据；**不随升级 checkpoint 回滚**（禁止在拆包中破坏 schema） | **运行期原子写** | 会话路由、收据、投递账本、`role-sessions.json`、`schedule-routes.json`、后台任务台账 |
| **进程与升级运维状态** | `$DSH_HOME/run/host.pid`、`heartbeat.json`、`upgrade-notice.json`、`upgrade-result.json`、`run/upgrade-transaction` | Rust CLI 与进程内插件共享契约（journal 为 Rust 私有） | **实时文件契约** | PID 锁、心跳与健康聚合、重启回报、升级结果与 `appCommit` |

> 说明：一进程多企业微信实例共享同一 `DSH_HOME`（按 `DSH_WECOM_<NAME>_*` 前缀与 `adapter.id` 区分）；多套独立助理实例使用各自的 `DSH_HOME`、`ASSISTANT_CONFIG_DIR` 与 systemd 单元。

### 5.2 启动模式门控治理

- `cordis.patch.yml` 中的 `disabled: !!js` 求值时机早于服务注入，**只能读取全局对象（`process.argv` / `process.env`）**，不得访问 `assistantRuntime` 等 DI 服务。
- 必须继续兼容直接命令行调用 `dsh --profile assistant --once` / `--doctor` / `-o` / `-h`，并保持一次性模式下 Web 启动行与依赖行成组门控。
- M1a 已引入统一环境变量 `DSH_ASSISTANT_MODE=daemon|once|doctor`（明确优先级：`argv` 显式标志 > `DSH_ASSISTANT_MODE` > 默认 `daemon`）；M4a 再通过 `deploy/gen-preset.mjs` 或构建期模板复用减少手工重复的 `!!js` 表达式，而不是在运行时绕过静态门控。

### 5.3 状态与升级兼容门禁

- **M1–M3 零格式迁移原则**：移动模块不更改现有 JSON 路径、字段名与语义；既有旧字段不可直接删除，遇到未知 schema 版本保守报错拒绝。
- **跨文件写诚实性**：单文件使用 `writeJsonAtomicSync` 不等于多文件事务原子性；涉及多文件联动的启动对账（如 `schedule-routes.json` 与 `storages/schedule.json`）必须保持幂等可重放。
- **升级事务契约不可破坏**：保持 `fromAppCommit` / `toAppCommit` / `effectiveAppCommit`（未知或回滚失败为 `null`）、先写 `upgrade-result.json` 再清理 journal、提交后脚本非零退出写 `failed` 且保留 `effectiveAppCommit`、`--recover` 对残留 `committed` journal 先补齐结果再清理。

---

## 6. 分阶段实施计划（M1a → M4b）

每个子阶段独立可评审、独立可回退；按用户要求逐阶段提交 PR，后续依赖阶段基于前一阶段分支继续。状态“已完成”表示实现与本阶段验证完成，不表示所有 PR 已合入主线。M1b 见 [PR #7](https://github.com/junjiangao/dsh-ai-assistant/pull/7)。

验证默认按影响范围运行定向测试与类型/语法检查，全量 `pnpm verify` / `cargo test --locked` 仅在明确授权范围时执行。

### 实施进度（2026-12-03）

| 阶段 | 状态 | 结果或后续工作 |
| --- | --- | --- |
| M1a | 已完成 | 中立运行时、模式解析、诊断注册表和独立通道探针；启动器零通道包依赖 |
| M1b | 已完成 | 命令、回调票据、入站转换、三态出站解析及只读绑定查询；统一 owner 策略与适配器注销原语 |
| M2a | 已完成 | 独立运维桥注册命令与确认票据，保留升级状态文件及重启回报 |
| M2b | 已完成 | 独立 STT 转换、无核心依赖的诊断与可选状态提供者 |
| M3a | 已完成 | 运行时统一守护与并发停服屏障；纯 Web 角色、工作区、人格及中性记忆作用域 |
| M3b | 已完成 | 独立后台委派、调度捕获/对账/归档迁移与三态出站解析；支持纯 Web |
| M4a | 已完成 | 单包激活补丁、双组合、唯一可选槽位与递归依赖闭包 |
| M4b | 已完成 | 有界 drain、独立 stop 超时、代次/票据隔离与持久封口；真实 Harness HMR 验收通过 |

M1a 为解除真实模块依赖，提前迁移了中性工作区函数、代理函数、原子 JSON 写入与只读 PID/心跳读取到 `assistant-runtime`。`channel-core` 保留原导出兼容层；角色会话业务、`JsonStore` 类、锁与心跳写入、看门狗及审计生命周期仍留待 M3a，既有业务文件路径与 schema 不变。默认全功能 bundle 显式依赖 runtime，兼容现有安装器的同级依赖扫描；递归闭包和独立包自动激活仍属 M4a。

验证记录见 [实现说明](../notes/implementation-notes.md)。

### M1a：建立最小 `assistant-runtime` + 解除 `doctor` 硬依赖

**状态：已完成。**
- **范围**：
  1. 新增 `packages/assistant-runtime/`（唯一 mode 解析、`registerDoctorCheck` / `runDoctorChecks` 注册表、带所有权 token 的基础清理工具）。
  2. `channel-telegram`、`channel-wecom` 导出不依赖 `channel-core` 的 `./doctor` 轻量探针，在 `assistant-bundle/cordis.patch.yml` 注册独立 doctor row（仅 `--doctor` 启用）。
  3. `assistant-startup` 改为仅依赖 `assistant-runtime`，`--doctor` 聚合调用 `runDoctorChecks()`，移除 `assistant-startup/package.json` 对 `channel-telegram` 与 `channel-wecom` 的直接依赖。
- **数据变化**：无。
- **验收**：`assistant-startup` 零通道包依赖；单测覆盖 doctor id 冲突、超时、跳过/失败退出码、卸载清理；`pnpm check:preset` 与相关包测试通过。

### M1b：开放 `channel-core` 扩展点与不可绕过的安全契约

**状态：已完成。** 接口、权限口径与生命周期边界见 消息通道扩展契约。
- **范围**：
  1. 在 `channel-core` 新增 `registerCommand`、`registerCallback`、`registerInboundTransform`、`registerOutboundRouteResolver`，均返回带所有权 token 的幂等注销函数。
  2. `registerAdapter` 保留返回 `ChannelHost` 兼容层，补充 `host.unregister()`；支持适配器声明 `owners`（严格区分键缺失与显式 `[]`，不做并集扩权）。
  3. 命令菜单适配既有 `setCommandMenu`；强制冻结入站转换后的身份与幂等字段；保护 `q:`/`a:` 系统回调前缀。
- **数据变化**：无。
- **验收**：单测覆盖命令注册/反注册/冲突/`any` 权限门禁、回调前缀保护、转换器不可篡改身份字段、`owners` 显式空拒绝、同 `adapter.id` 注销再注册。

### M2a：剥离 `assistant-ops-bridge`

**状态：已完成。** `manager.js` 保留原升级事务文件契约，插件通过命令、分组回调票据及适配器就绪订阅接入；核心不再依赖升级管理器。
- **范围**：将 `packages/channel-core/src/upgrade.js` 迁移为 `packages/assistant-ops-bridge/`，通过 `registerCommand({ name: 'upgrade', ... })`、`registerCallback('im-upgrade:', ...)` 与启动回报钩子接入，保留受限 `argv` 子进程调用与 `upgrade-notice.json`/`upgrade-result.json` 文件契约。
- **数据变化**：无。
- **验收**：`channel-core` 零 `systemd-run` 引用；禁用 `assistant-ops-bridge` 后其余通道与单测照常通过；`/upgrade check|status|run` 回归通过。

### M2b：剥离 `assistant-stt`

**状态：已完成。** 核心仅保留通用附件转写字段的组装；独立插件通过转换注册表接入，doctor 可在没有通道核心时加载。M2a 见 [PR #8](https://github.com/junjiangao/dsh-ai-assistant/pull/8)。
- **范围**：将 `packages/channel-core/src/stt.js` 迁移为 `packages/assistant-stt/`，通过 `registerInboundTransform` 与 `assistantRuntime.registerDoctorCheck` 接入。
- **数据变化**：无。
- **验收**：`channel-core` 零 STT 代码；禁用 `assistant-stt` 后语音附件按原约定透传不报错；转写与失败降级回归通过。

### M3a：守护底座迁入 `assistant-runtime` + 抽离中性 `assistant-roles`

**状态：已完成。** 角色 Web 页可直接创建绑定角色工作区的原生会话，已有角色/任务绑定在服务缺失时拒绝退回全局记忆。M2b 见 [PR #9](https://github.com/junjiangao/dsh-ai-assistant/pull/9)。
- **范围**：
  1. 将 `lock.js`、`heartbeat.js`、`watchdog*.js`、`audit.js`、`json-store.js` 迁入 `assistant-runtime`，建立单一协调停服链（先同步停 watchdog → 停通道与落盘 → 停 heartbeat → 放 PID 锁）。
  2. 抽离 `packages/assistant-roles/`（角色配置、人格、策略 A 默认共享默认工作区、Web 设置页、中性 `resolveSessionScope` 读写服务、可选 `/agent` 命令）。
  3. `assistant-memory` 改为直接可选注入 `assistantRoles`（解除对 `channelCore` 依赖）。
- **数据变化**：保持 `assistant-agent-settings.json`、`role-sessions.json`、`host.pid`、`heartbeat.json` 路径与 schema 零变化。
- **验收**：不挂 `channel-core` 的纯 Web 场景下，角色、策略 A、记忆作用域与看门狗独立运行；缺失 `roles` 时未绑定会话仍可用，“已绑定角色但作用域不可用”不退回全局记忆；整进程停服顺序回归通过。

### M3b：抽离 `assistant-tasks`（统一承接后台任务 + `schedule-routes`）

**状态：已完成。** M3a 见 [PR #10](https://github.com/junjiangao/dsh-ai-assistant/pull/10)。通道核心仅通过通用会话策略处理委派会话的过滤和提问路由。新增可再生的 `session-scopes.json` 保存已观察的作用域，既有业务文件格式不变。
- **范围**：
  1. 抽离 `packages/assistant-tasks/`，统一承接后台子任务编排（`/task`）与 `schedule-routes`（定时任务路由捕获、唯一性对账/分页截断保护、归档前迁移、`stopActivity` 差异、三级出站解析、owner 撤销与不占日常 `inFlight`）；主服务不把 `channelCore` 声明为必需注入。
  2. 通过 `channelCore.registerOutboundRouteResolver`（三态：`resolved`/`not-applicable`/`denied`）与 `registerCommand({ name: 'task', ... })` 接入通道层；通过 `assistantRoles` 恢复 `persona`/`memoryScope`。
- **数据变化**：保持 `schedule-routes.json` 与任务台账路径与 schema 零变化。
- **验收**：`channel-core` 回归纯消息收发治理；`schedule-routes` 全部既有单测（含分页截断、`adoptRoute`、空白名单拒绝与 `denied` 终止 fallback、`(routeKey, sessionId, turn)` 投递隔离）迁移通过；新增「纯 Web + 单独安装 `assistant-tasks`（无 `channel-core`）」及「resolver 停用后调度 `unattended` 分类不变」验收。

### M4a：单包即插件 + 双组合 Bundle + 递归依赖闭包

**状态：已完成。** M3b 见 [PR #11](https://github.com/junjiangao/dsh-ai-assistant/pull/11)。

**按宿主源码落实的装配方式**：DSH 只选择显式 bundle 层，不递归激活 npm 依赖。因此基础组合从唯一的生成目录插入稳定可选槽位，未安装包永远 disabled；独立能力包交付最小启用补丁，通道同时启用既有的唯一核心槽位。基础组合没有任何通道包依赖。全功能组合依赖基础组合并启用全部能力，安装器显式把基础层排在全功能层之前。这样独立包与完整组合可同时选择而不重复 insert，旧实例按 ID 覆盖仍生效。新第三方插件使用自己的唯一 ID 并复用基础核心槽位。手工安装能力前先选中基础组合，详见安装指南。
- **范围**：
  1. 为所有独立能力/通道包补充最小 `cordis.patch.yml`、`dsh.bundle.patch` 元数据、稳定 row id（唯一插入源，去重与冲突报错）与完整 `files`/`exports`，并补齐旧实例 row 覆盖兼容/迁移预检。
  2. 拆分 `packages/assistant-core-bundle/`（纯 Web 极简组合）；保留 `packages/assistant-bundle/` 为默认向后兼容全功能组合。
  3. **部署工具递归闭包改造**：升级 `deploy/install.sh --link`、`deploy/upgrade-lib.mjs`（`freshness`）与 `deploy/gen-preset.mjs`，统一递归解析本地 `file:`/`link:` 依赖闭包（带防环与去重），并保证独立 `add` 通道包时依赖的 `channel-core` 层有序唯一激活；生产仍保持 `file:` + 受管冷重建，不以可变仓库 `link:` 替代回滚。
- **数据变化**：无业务数据变化；Profile `package.json` 与既有实例补丁兼容平滑升级。
- **验收**：递归闭包单测覆盖多层嵌套、环检测、缺失/损坏源清单拒绝与离线回滚；覆盖全功能包与单包组合去重、旧实例 row 覆盖兼容、拆包前备份恢复；空白环境分别完成「纯 Web 极简安装」与「完整 IM 安装」；既有实例平滑升级与失败离线回滚验收通过。

### M4b：通道热卸载/热重载协议落地与端到端验收
- **范围**：
  1. 在 `channel-core` 与 `assistant-runtime` 完整落地第 4.4 节通道热卸载/热重载协议（`draining` 保留在途 lease → 带超时上限的排空屏障与 `tombstone` 封口 → 独立超时 `adapter.stop()` 与超时隔离态 `quarantined` → 最终撤销注册资源 → 同 `adapter.id` 重装新 token / 新 epoch）。
  2. 补齐 `channel-telegram`、`channel-wecom` 的注销与重装清理路径，明确宿主 HMR 前置校验；更新 `README.md` 与 `docs/install.md` 的独立插件拼装与接入指南。
- **验收**：自动化分别覆盖「同 `adapter.id` 卸载再注册」「初始化失败清理」「drain 超时封口（晚到事件不建新 delivery、响应未知不自动重发）」「延迟 `stop()` 超时进入 `quarantined` 隔离态且不影响其余通道/Web」；实机按运行期 row/fiber、服务与 adapter 注册状态验收热启停单通道（不以 `plugin add` 退出码 0 替代运行期激活）。
- **落地结果（2026-12-03）**：runtime 持有跨 fiber 的通道代次和隔离占位；核心提供 `host.withLease()` / `host.lifecycle()` / `adapterLifecycles()`。默认排空 15 秒、停止 5 秒，均可配置。超时会话写入 ledger 的可选 `tombstone:{epoch,at}`，状态为 `aborted`；平台响应未确认的 segment 标为 `unknown`，不自动重发。新 IM 输入创建新会话，Web 保留旧记录。TG 中断轮询/HTTP，企微协调消费者、WebSocket 与监听器；旧队列不阻塞新代次。停止超时或清理失败进入隔离，必须受管重启后恢复该 ID。
- **已验证**：正常排空、迟到终稿/转换、旧回调、新代次、停止超时、初始化失败和监听器启停竞态均有回归；在真实 DSH `0.2.3-alpha.3` 中使用本地平台端点验证原生插件行启停、TG 配置重载、轮询/socket 释放、其他通道/Web/原 watchdog 持续运行。真实平台与 systemd 托管升级回滚仍按部署环境验收，不属于本地模拟通过的结论。

---

## 7. 风险控制与非目标

### 7.1 关键风险与缓解

- **嵌套依赖闭包遗漏**：在 M4a 前统一将 `install.sh --link`、`upgrade-lib.mjs freshness` 与 `gen-preset.mjs` 升级为递归解析本地依赖闭包，避免拆包后新内部包漏装或漏检。
- **业务状态与回滚不一致**：M1–M3 坚守零 schema 迁移，确保旧版本 Profile 回滚后仍可无缝读取 `channels/*` 业务文件。
- **DSH 升级漂移与自有 Row 冲突**：将校验拆分为两类——`pnpm check:preset` 严格核对「上游覆盖 row 与 `dsh-web-app` 基线树的匹配」，同时对「自有 `insert` row」强制执行命名空间、导出路径与全局唯一插入源校验。
- **热卸载竞态与旧回调串入**：通过 `draining` 保留在途 lease + 排空超时 `tombstone` 封口 + 独立 `stop()` 超时隔离态 + 所有权 `registrationToken` + 递增 `epoch`，彻底隔离旧实例清理与新实例状态。

### 7.2 明确非目标

- 不引入新的服务端运行时第三方 npm 依赖（继续坚持 Node.js 内建模块 + 仓库内部包）。
- 不放松 Web 控制台仅监听 loopback 的安全边界。
- 不重写 DSH 宿主的会话存储、模型路由或调度引擎，只在其扩展点上做薄封装。
- 不发明进程内第三方代码沙箱，不承诺整机隔离。
- 不承诺 Node.js ESM 模块原地代码热替换（代码版本升级统一走 `dsh-assistant upgrade --maintenance` 受管重启）。
