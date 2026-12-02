/**
 * 启动参数解析（设计文档 §9.6）。
 *
 * 运行时唯一解析模式，并跳过由 DSH Web 启动器处理的端口参数；这里自己解析，不引入 commander，
 * 也不依赖 dsh-cmdline 的解析器（它在 help/错误路径上会自行 exit，反而不利于单测）。
 *
 * @typedef {{ mode: 'daemon'|'once'|'doctor'|'help', task?: string, errors: string[] }} ParsedArgs
 */

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {ParsedArgs}
 */
export function parseArgs(argv, env = {}) {
  /** @type {ParsedArgs} */
  const result = { mode: 'daemon', errors: [] };
  const tasks = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    const inlinePort = argument.startsWith('--port=');
    if (argument === '--port' || inlinePort) {
      const value = inlinePort ? argument.slice('--port='.length) : argv[index + 1];
      if (!/^\d+$/u.test(value ?? '')) result.errors.push('--port 需要数字端口');
      else if (!inlinePort) index += 1;
      continue;
    }
    if (argument === '--help' || argument === '-h') {
      setMode(result, 'help');
      continue;
    }
    if (argument === '--doctor') {
      setMode(result, 'doctor');
      continue;
    }
    if (argument === '--once' || argument === '-o') {
      setMode(result, 'once');
      const value = argv[index + 1];
      if (value !== undefined && !value.startsWith('-')) {
        tasks.push(value);
        index += 1;
      }
      continue;
    }
    if (argument.startsWith('--once=')) {
      setMode(result, 'once');
      tasks.push(argument.slice('--once='.length));
      continue;
    }
    if (argument.startsWith('-')) {
      result.errors.push(`未知选项：${argument}`);
      continue;
    }
    tasks.push(argument);
  }
  // 显式参数优先；只有未指定模式时才读取环境变量。
  if (!argv.some((arg) => arg === '--doctor' || arg === '--help' || arg === '-h' || arg === '--once' || arg === '-o' || arg.startsWith('--once='))) {
    const selected = env.DSH_ASSISTANT_MODE?.trim();
    if (selected && selected !== 'daemon') {
      if (selected === 'once' || selected === 'doctor') result.mode = selected;
      else result.errors.push('DSH_ASSISTANT_MODE 必须为 daemon、once 或 doctor');
    }
  }
  if (tasks.length > 0) {
    const task = tasks.join(' ').trim();
    if (result.mode === 'once') {
      if (task === '') result.errors.push('--once 需要一个非空任务，例如：--once "报一下时间"');
      else result.task = task;
    } else if (result.mode === 'daemon') {
      result.errors.push(`daemon 模式不接受任务参数（收到 ${JSON.stringify(task)}）；一次性的问题请用 --once`);
    } else {
      result.errors.push(`${result.mode} 模式不接受任务参数（收到 ${JSON.stringify(task)}）`);
    }
  }
  if (result.mode === 'once' && result.task === undefined && !result.errors.some((error) => error.includes('--once'))) {
    result.errors.push('--once 需要一个非空任务，例如：--once "报一下时间"');
  }
  return result;
}

/**
 * @param {ParsedArgs} result
 * @param {'daemon'|'once'|'doctor'|'help'} mode
 * @returns {void}
 */
function setMode(result, mode) {
  if (result.mode !== 'daemon' && result.mode !== mode) {
    result.errors.push(`--once、--doctor、--help 互斥（先选了 --${result.mode}，又选了 --${mode}）`);
    return;
  }
  result.mode = mode;
}

