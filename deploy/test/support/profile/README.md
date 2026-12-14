# 隔离启动安装版 DSH 的 assistant Profile

在仓库根目录执行。输入须为本地可信的固定版本；路径和编译器要求见 [候选验收](../../../../docs/design/upstream-candidates/README.md)。不会安装依赖、覆写源仓库、连接已有实例或发布代码。

```sh
node docs/design/upstream-candidates/verify-host.mjs \
  --source "$DSH_SOURCE" --runtime "$DSH_RUNTIME_NODE_MODULES" \
  --dev "$ASSISTANT_NODE_MODULES" --im "$IM_CORE_ROOT" --mime "$MIME_TYPES_ROOT" \
  --profile-start
```

- 原版对照先在独立子进程加载 npm 发布的 RC2 AgentRegistry 和实际 Cordis 依赖，不使用任何候选别名。确认原版无法取得冷停派凭证。它不是完整原版 Profile 的网络启动测试。
- 在已核对的补丁树上运行现有宿主测试后，独立子进程用全新 HOME、TMPDIR 和 DSH_HOME 启动安装版 `@deepseek-ai/dsh@0.3.0-rc.2` 的 `runProfile`，即 CLI 的 Profile 启动函数，不是 `--dump-config`。使用实际五层 Bundle 和本 checkout 复制到临时 Profile 的助手包；逐项核对助手加载路径、28 个插件的活动状态及 5 个平台注册。STT 插件装载不等于启用了语音提供方。
- RC2 Web 新增 `cua.patch.yml`，本夹具只在 Linux 检查其原始默认值，不改写开关。要求 `ui-cua` 禁用，`cua-runtime` 分组本身启动，但没有 `cuaEnabled`；提供方、原生控制、画面与动画子项均未挂载。不能据此推断 macOS 或 Windows 上的启用状态。
- Web 只绑定 127.0.0.1 分配的临时端口，不开浏览器。通过实际 SessionController 和 Schedule Remote 方法验证：准入冻结时不能创建会话或计划；恢复后新建会话、创建远期任务并删除，重新冻结后再次拒绝。不是浏览器操作，也不涉及执行到期任务。
- 同一 AgentRegistry 也控制设置页、默认模型保存和配置编辑。实测冻结时仍可读设置与凭据状态，拒绝更改；解除冻结后，用真实 SettingsController 修改并恢复模拟模型选择，通过 CredentialsController 写入并撤销临时合成值。写入未完成时不允许再次冻结，旧令牌不能解除下一次冻结。
- 本地凭据文件有独立的启动阶段：原生网页登录签名初始化及账簿读操作也调用 `modifyRecord`。因此 Web 设置入口从装配前就停写，LocalCredentialProvider 则在启动完成、无在途写入后，在报告就绪**之前**一次性绑定同一个 AgentRegistry；绑定失败则验收失败。绑定后原生凭据引用和记录增删改同样停写，不按键名豁免。不证明启动内部写入、旧格式迁移、外部文件更改或自定义插件存储已冻结。
- [候选准入门](../../../native-host-admission.mjs) 在 Web 和调度启动前先通过 AgentRegistry 冻结准入，IM/Connector 也以冻结状态启动。装配完成后只允许认领一次，准备种子账号前也必须先通过同一检查再显式放行。每次查询和放行都从当前服务复核持证状态；另一个调用者持有的 Connector 凭证不能当作已开放，也不会被该门释放。它不代替发布物身份校验或进程锁。
- 只是候选装配。上游标准安装**没有**这些补丁。附加 IM 插件按固定源码仅转译宿主端，不验证浏览器资源。关闭 HMR、凭据监听、看门狗、遥测和独立 IM Markdown；Lark SDK 与 `file:` 读取是禁止调用的替身。校验这些替身、网络连接和 fetch 未被调用。除临时合成测试值外，仅允许隔离 Web 启动时本地产生的浏览器授权记录，不导入或打印密钥。

## 加入真实进程换代

将同一条命令再加 `--profile-rust "$PWD/target/debug/dsh-assistant"`，传入在当前源码离线构建的 CLI。它在上述启动验收之外，保留 2 条核心组件测试，另以同一安装版入口和五层 Bundle 执行 2 条隔离换代：

1. 旧代挂载 Web、调度、Connector 和 Assistant 路由，接收第一条消息并生成终稿。原生 Web 与调度写入在启动和收尾冻结时均须拒绝。旧进程正常退出、JSON 后端和 JSONL 读句柄确认关闭后才交接同一存储。
2. 切代时到达的第二条消息暂存于常驻进程。正常路径由新代接管；回退路径让新代适配器留在 CONNECT，不伪造宿主快照，收回未放行的新代后，以新进程重载旧代。两条路径都要以原会话 ID 续聊。第二次模型输入应含第一轮问答；最后另起冷进程，回读两条原生收据、两次有序 JSONL 入队、同一会话两笔已确认的助手终稿回执。测试平台只允许这两次投递。
3. 验证使用真实 Rust 检查点和进程锁、Node 监督器、DSH 服务和助手插件。只有 Telegram 测试接线给实际通道注册额外传入 `externalBuild`，在工作进程内通过真实 `residentBuild` 复核消息和准入；父子 IPC 与终稿接收端仍为夹具。模型是上游 ScriptedModel，未连接平台或真实模型。各代使用相同源码及合成制品身份，不证明不同制品的安装或校验、长期网络连接、完整多账号/媒体交接、所有写入口冻结或生产在线升级可用。
