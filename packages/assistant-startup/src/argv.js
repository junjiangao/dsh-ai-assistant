// 兼容既有导入路径；模式解析由 assistant-runtime 唯一实现。
export { parseArgs } from '@junjiangao/assistant-runtime/mode';

const HELP = `用法：dsh --profile assistant [选项] [任务]

选项：
  --port <端口>         设置 Web 控制台端口，可用 DSH_ASSISTANT_WEB_PORT 覆盖
  --once, -o <任务>   跑一个回合、把结果打印到 stdout 后退出（不挂 Telegram、不挂 schedule、不取 pid 锁）
  --doctor            打印一页诊断后退出
  --help, -h          这条说明

DSH_ASSISTANT_MODE 可设置 daemon / once / doctor；显式模式参数优先。
无参数时以 daemon 模式常驻：挂 Telegram 通道与定时任务，由 systemd 守护。
`;

/** @returns {string} */
export function helpText() { return HELP; }
