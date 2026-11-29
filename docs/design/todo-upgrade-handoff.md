# DSH 升级流程收尾 TODO（交接清单）

记录时间：2026-11-29  
当前进度：`deploy/upgrade.sh` 与 `deploy/upgrade-lib.mjs` 三路升级（pnpm 全局 / npm 全局 / 官方源码）主体实现已完成，经历 3 轮 `reviewer` 静态审查，第 4 轮（`batch-upgrade-4`）代码已落地但尚未跑完最后 2 条测试断言与最终签核。

## 下次续做清单

### 1. 修复 `batch-upgrade-4` 最后 2 条测试断言并跑通 `pnpm verify`
当前 `bash -n deploy/*.sh deploy/bin/*.sh` 与 `git diff --check` 已通过，仅剩 2 处测试断言需对齐：
- `deploy/test/upgrade-lib.test.js`：`pidState()` 返回对象包含 `code: ''` 字段，与旧断言 `{ state: 'running', pid }` 的 `deepStrictEqual` 不匹配。
- `deploy/test/upgrade-script.test.js`（约第 714 行）：`pid 锁内容不是纯数字` 用例断言正则 `/不是纯数字 pid|无法判定/u`，与 `upgrade.sh` 实际报错文案（`pid 锁状态 error`）不一致。

### 2. 精简过度设计的单元测试
- 按「**只覆盖现实使用场景和真实可达故障，不为理论极端情况堆砌无意义测试**」原则，审查并精简 `deploy/test/` 中过于琐碎的模拟用例，保持测试集简洁、好维护。

### 3. 送 `reviewer` 做 `batch-upgrade-4` 最终静态签核（只读，不重跑测试）
重点确认上一轮遗留的 4 点已闭合：
- `P1-4`：`pidState()` 严格错误分类（仅 `ENOENT` 或纯数字合法 PID 的 `ESRCH` 判 `gone`）+ 有无 systemd 双分支复查 `run/host.pid` 锁。
- `P1-5`：`unit-match` 校验 `ExecStart` 的 `argv[]`（含 `--profile assistant`）及 `EnvironmentFile` 中的 `PATH` 覆盖。
- `P1-6`：`resolvePackageDir()` 先对已安装 bundle 自身做 `realpathSync` 再向上查找，覆盖真实 pnpm 虚拟 store 布局。
- `P2-2`：`--dry-run` 真正零写入（不触发 npm 初始化缓存目录）。

### 4. 真机验收（可选，部署到目标服务器时执行）
- 在目标 Linux 主机上按实际 DSH 安装方式跑一遍 `./deploy/upgrade.sh --dry-run` → `--maintenance`，验证真实 `systemctl --user` 停启、心跳验收与 `doctor.sh`。
