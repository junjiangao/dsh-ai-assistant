---
name: herdr-dev
description: 在已获所有者授权的前提下，从常驻助理服务中通过本机 herdr CLI 查看与指挥正在运行的编码代理（如 architect、worker 等）。触发于用户要求查看开发代理状态、读取终端输出、继续向运行中的代理下发开发指令或跟踪后台代理完成情况的场景。
---

# Herdr 远程开发代理控制

## 适用前提

- 本助理以 `systemd --user` 常驻服务运行（无 `HERDR_ENV=1`），在 `identity/SYSTEM.md` 已明确授权的前提下，可通过本机 `~/.config/herdr/herdr.sock` 与正在运行的 Herdr 终端代理通信。
- 无需伪造 `HERDR_ENV=1`，也不要将服务迁移进 Herdr pane。

## 核心原则

1. **禁止按“当前焦点”盲操作**：任何读取或下发指令前，必须先执行 `herdr agent list` 核对在线代理及其名称、`pane_id`、`cwd` 与当前状态，所有命令均须显式指定目标名或 `pane_id`。
2. **只读优先**：仅查看状态或输出时，不得向代理发送输入。

## 标准命令

- **列出在线代理与状态**：
  ```sh
  herdr agent list
  ```
- **查看指定代理详情**：
  ```sh
  herdr agent get <target>
  ```
- **读取代理输出**：
  - 代理处于 `working` 状态时读取当前可见屏：
    ```sh
    herdr agent read <target> --source visible --lines 40
    ```
  - 代理处于 `idle` 状态时读取完整最近输出：
    ```sh
    herdr agent read <target> --source recent-unwrapped --lines 100
    ```
- **向指定代理下发继续指令**：
  ```sh
  herdr agent prompt <target> "<清晰的任务目标、文件范围与验收要求>"
  ```

## 长任务异步回推

开发代理修改代码并运行测试通常需要数分钟，避免在主会话中直接同步阻塞等待超时：

1. 先用 `herdr agent prompt <target> "..."` 下发指令，并立即简明回复用户“已向 `<target>` 下发指令”；
2. 如用户需要完成后通知，通过 `assistant_delegate` 启动后台任务执行：
   ```sh
   herdr agent wait <target> --timeout 600000 >/dev/null && herdr agent read <target> --source recent-unwrapped --lines 100
   ```
   待完成后由后台任务将结果汇总回推到当前聊天。

## 分级确认与脱敏

- **可直接执行**：`agent list`、`agent get`、`agent read`、`agent wait`；以及用户明确要求向已命名开发代理下发的常规编码、排查、测试类 `agent prompt`。
- **必须先在聊天中二次确认**：涉及 `git push`、强制覆盖或删除分支/文件、改写历史、重启本机系统服务、关闭/新建 pane，或使用 `herdr agent send-keys` 发送原始按键。
- **结果脱敏**：回读代理输出并汇报到聊天通道时，必须过滤任何凭据、token、密钥或无关本机敏感信息，仅汇报结论、改动文件清单、验证结果与阻塞点。
