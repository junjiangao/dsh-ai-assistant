# DSH 升级流程收尾

> **历史设计，非当前使用说明。** 下文保留当时的接口、命令和决策背景。当前版本以[原生 DSH 架构](upstream-alignment.md)和[安装指南](../install.md)为准。

2026-12-01 更新。[Rust 运维 CLI](rust-operations-cli.md) 管理三路安装来源探测、升级锁、运行时隔离准备、用户服务停启与回滚。

## 已完成

- 对齐 PID 状态断言和停机诊断，合并重复的源码 dry-run、tag 冲突和陈旧 PID 锁用例。
- P1-4：有无 systemd 都使用同一套 PID 锁分类。只有缺失或有效 PID 已退出可以放行。
- P1-5：核对生效单元的完整 `--profile assistant` 启动参数，按 `EnvironmentFile` 覆盖读取 `PATH`，缺失或不可执行的 node 无法通过验收。
- P1-6：从 bundle 的真实路径定位依赖，并用顶层符号链接和虚拟 store 内的同级依赖复现 pnpm 布局。
- P2-2：CLI dry-run 读盘识别 npm、pnpm 10/11 和源码安装，跳过包管理器、Corepack 与 DSH 可执行文件。
- 安装和启动失败后的回滚保存旧 Profile 与用户单元。受管实例的 npm/pnpm 跨版本升级准备独立运行时。

## 待做

- 将目标 Profile 依赖刷新移到维护窗口外。当前 Profile 安装、部分预检和新实例健康验收仍复用 Shell/Node.js。
- 在目标 Linux 实例上按实际安装来源执行 `dsh-assistant upgrade --dry-run` 和 `dsh-assistant upgrade --maintenance`，
  验证真实 `systemctl --user` 停启、心跳与 doctor。
- 验证恢复实例可以读取历史会话、profile 和调度状态。
