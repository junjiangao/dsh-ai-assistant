# DSH 升级流程收尾

2026-11-30 更新。[Rust 运维 CLI](rust-operations-cli.md) 已接管三路安装来源探测。升级执行阶段沿用 Shell 和 Node.js。

## 已完成

- 对齐 PID 状态断言和停机诊断，合并重复的源码 dry-run、tag 冲突和陈旧 PID 锁用例。
- P1-4：有无 systemd 都使用同一套 PID 锁分类。只有缺失或有效 PID 已退出可以放行。
- P1-5：核对生效单元的完整 `--profile assistant` 启动参数，按 `EnvironmentFile` 覆盖读取 `PATH`，缺失或不可执行的 node 无法通过验收。
- P1-6：从 bundle 的真实路径定位依赖，并用顶层符号链接和虚拟 store 内的同级依赖复现 pnpm 布局。
- P2-2：CLI dry-run 读盘识别 npm、pnpm 10/11 和源码安装，跳过包管理器、Corepack 与 DSH 可执行文件。

## 待做

- 把升级停机门禁、包更新、profile 刷新与启动验收迁入 Rust。
- 在目标 Linux 实例上按实际安装来源执行 `dsh-assistant upgrade --dry-run` 和 `dsh-assistant upgrade --maintenance`，
  验证真实 `systemctl --user` 停启、心跳与 doctor。
- 验证恢复实例可以读取历史会话、profile 和调度状态。
