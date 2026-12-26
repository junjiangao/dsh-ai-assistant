import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

// doctor 只需要这些变量。不要把获取到的整份环境、文件内容或命令 stderr 交给终端。
const keys = new Set(['PATH', 'DSH_HOME', 'ASSISTANT_HOME', 'DSH_BIN', 'DSH_ASSISTANT_BIN', 'PNPM_HOME', 'HOME', 'XDG_DATA_HOME']);
const unit = 'dsh-assistant.service';
const service = 'org.freedesktop.systemd1';
const object = '/org/freedesktop/systemd1/unit/dsh_2dassistant_2eservice';

/** @param {string} program @param {string[]} args */
function query(program, args) {
  const result = spawnSync(program, args, {
    encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat', LC_ALL: 'C' }
  });
  if (result.status !== 0) throw new Error('manager unavailable');
  return result.stdout;
}

/** @param {string} property @param {string} [dbusObject] @param {string} [interfaceName] */
function property(property, dbusObject = object, interfaceName = 'Service') {
  const output = query('busctl', ['--user', '--json=short', 'get-property', service,
    dbusObject, service + '.' + interfaceName, property]);
  return JSON.parse(output).data;
}

/** @param {string[]} entries */
function selected(entries) {
  /** @type {Map<string, string>} */
  const picked = new Map();
  for (const entry of entries) {
    const i = entry.indexOf('=');
    if (i > 0 && keys.has(entry.slice(0, i))) picked.set(entry.slice(0, i), entry.slice(i + 1));
  }
  return picked;
}

/** @param {string} source */
function readAssignments(source) {
  // EnvironmentFile 不是 shell：无变量/命令展开，单引号与双引号都可跨行。
  // 对暂不支持的格式保守返回未知，绝不回退到登录终端的 PATH。
  /** @type {Map<string, string>} */
  const picked = new Map();
  if (source.includes('\0') || source.startsWith('\ufeff') || source.includes('\ufffd')) {
    throw new Error('unsupported encoding');
  }
  let i = 0;
  source = source.replace(/\r\n/gu, '\n') + '\n';
  while (i < source.length) {
    while (source[i] === ' ' || source[i] === '\t') i++;
    if (source[i] === '\n' || source[i] === '#' || source[i] === ';') {
      i = source.indexOf('\n', i) + 1;
      continue;
    }
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*/u.exec(source.slice(i));
    if (!assignment) throw new Error('unsupported environment assignment');
    i += assignment[0].length;
    const quote = source[i] === '"' || source[i] === "'" ? source[i++] : '';
    let value = '';
    let last = 0;
    while (i < source.length && (quote ? source[i] !== quote : source[i] !== '\n')) {
      const char = source[i++];
      if (char === '\\' && quote !== "'" &&
          (quote === '' || ['"', '\\', '$', '\x60', '\n'].includes(source[i]))) {
        if (source[i] !== '\n') { value += source[i]; last = value.length; }
        i++;
      } else {
        value += char;
        if (!/[ \t\r]/u.test(char)) last = value.length;
      }
    }
    if (quote) {
      if (source[i++] !== quote) throw new Error('unclosed environment quote');
      while (source[i] === ' ' || source[i] === '\t') i++;
      if (source[i] !== '\n') throw new Error('unsupported quoted assignment suffix');
    }
    i++;
    if (keys.has(assignment[1])) picked.set(assignment[1], quote ? value : value.slice(0, last));
  }
  return picked;
}

/** @param {string} filename */
function executable(filename) {
  try {
    accessSync(filename, constants.X_OK);
    return statSync(filename).isFile() ? filename : '';
  } catch { return ''; }
}

/** @param {string} filename */
function canonical(filename) {
  try { return realpathSync(filename); } catch { return resolve(filename); }
}

/** @param {string} name @param {string} path */
function findTool(name, path) {
  if (name.includes('/')) return isAbsolute(name) ? executable(name) : null;
  for (const dir of path.split(':')) {
    if (!isAbsolute(dir)) return null; // 该项可能依赖真实工作目录；不跳过后声称命中。
    const found = executable(join(dir, name));
    if (found) return found;
  }
  return '';
}

/** @param {string} stage @param {Map<string, string>} env @param {string} [directDsh] @param {boolean} [managedInstance] */
function check(stage, env, directDsh, managedInstance = false) {
  const path = env.get('PATH');
  if (!path) {
    warn(stage, 'PATH 缺失或为空，无法确认工具链；未使用终端 PATH');
    return null;
  }
  const cli = env.get('DSH_ASSISTANT_BIN')?.trim();
  const dsh = directDsh || env.get('DSH_BIN') || 'dsh';
  const results = { node: findTool('node', path), pnpm: findTool('pnpm', path),
    dsh: managedInstance && !directDsh ? '' : findTool(dsh, path),
    'dsh-assistant': findTool(cli || 'dsh-assistant', path),
    npm: findTool('npm', path) };
  // 兼容旧单元：服务 PATH 中完全找不到 pnpm 时回退到 PNPM_HOME/XDG 默认位置。
  if (results.pnpm === '') {
    const userHome = env.get('HOME');
    const data = env.get('XDG_DATA_HOME') || (userHome && join(userHome, '.local', 'share'));
    const pnpmHome = env.get('PNPM_HOME') || (data && join(data, 'pnpm'));
    if (pnpmHome && isAbsolute(pnpmHome)) {
      const fallback = executable(join(pnpmHome, 'bin', 'pnpm')) || executable(join(pnpmHome, 'pnpm'));
      if (fallback) {
        warn(stage, 'PATH 缺少 pnpm，当前升级器会使用 PNPM_HOME/XDG 默认位置：' + JSON.stringify(fallback));
        results.pnpm = fallback;
      }
    }
  }
  // npm 安装的全局入口通常解引用至 lib/node_modules；pnpm / 自定义包装器不作此断言。
  const npmRequired = !managedInstance && results.dsh && canonical(results.dsh).includes('/lib/node_modules/@deepseek-ai/dsh/');
  const missing = [];
  for (const [name, executablePath] of Object.entries(results)) {
    const required = ['node', 'pnpm'].includes(name) ||
      (name === 'dsh' && !managedInstance) ||
      (name === 'dsh-assistant' && (Boolean(cli) || managedInstance)) ||
      (name === 'npm' && npmRequired);
    if (executablePath) console.log('  ' + stage + ' ' + name + '：' + JSON.stringify(executablePath));
    else if (executablePath === null) {
      warn(stage, name + ' 依赖相对路径，无法确认');
    } else if (required) missing.push(name);
    else if (name === 'dsh' && managedInstance) console.log('  ' + stage + ' dsh：由私有运行时 active.json 托管（不使用全局 PATH）');
    else if (name === 'dsh-assistant') warn(stage, '缺少 dsh-assistant，通道升级不可用');
    else console.log('  ' + stage + ' npm：未找到（仅 npm 安装的 DSH 需要）');
  }
  if (missing.length) {
    console.error('❌ ' + stage + '：缺少或不可执行 ' + missing.join('、') + '；请检查服务工具链与 PATH');
    process.exitCode = 1;
  }
  return results;
}

/** @param {string} stage @param {string} reason */
function warn(stage, reason) { console.log('⚠️ ' + stage + '：' + reason); }

/** @param {string[]} names */
function show(names) {
  return new Map(query('systemctl', ['--user', 'show', unit, ...names.flatMap(key => ['-p', key])])
    .trimEnd().split('\n').filter(line => line.includes('=')).map(line => {
      const i = line.indexOf('=');
      return [line.slice(0, i), line.slice(i + 1)];
    }));
}

/** @param {string} home @param {Map<string, string>} env */
function binding(home, env) {
  const roots = [env.get('DSH_HOME'), env.get('ASSISTANT_HOME')].filter(Boolean);
  if (roots.some(root => canonical(String(root)) !== canonical(home))) return 'other';
  return roots.length ? 'target' : 'unknown';
}

/** @param {string} home */
function inspect(home) {
  const managedInstance = Boolean(home) && existsSync(join(home, 'run', 'active.json'));
  const current = '运行中单元工具链';
  const next = '下次启动单元工具链';
  let state;
  try { state = show(['LoadState', 'MainPID', 'ActiveState', 'NeedDaemonReload', 'PAMName', 'RootDirectory', 'RootImage']); }
  catch { warn(next, '无法联系 systemd 用户管理器；无法核对当前或下次启动环境'); return; }
  if (state.get('LoadState') !== 'loaded') { warn(next, '未加载 dsh-assistant.service'); return; }
  if (state.get('NeedDaemonReload') === 'yes') warn(next, '磁盘单元有未加载改动；以下只检查管理器已加载配置');

  let runtimePath;
  const pid = state.get('MainPID');
  if (pid && /^[1-9]\d*$/u.test(pid)) {
    try {
      const started = statSync('/proc/' + pid).ino;
      const runningEnv = selected(readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0'));
      const currentPid = show(['MainPID']).get('MainPID');
      if (pid !== currentPid || started !== statSync('/proc/' + pid).ino) throw new Error('process changed');
      const bound = binding(home, runningEnv);
      if (bound === 'target') {
        runtimePath = runningEnv.get('PATH');
        // installed unit 的 dsh 经 ExecStart 绝对路径启动，未必在 PATH 内。只将进程声明
        // 或 cmdline 中实际可辨识的入口作为证据，不把新加载的 unit 设置当作当前进程配置。
        const argv = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
        const direct = argv.slice(0, 2).find(arg => isAbsolute(arg) && /\/dsh(?:\.(?:mjs|cjs|js))?$/u.test(arg));
        check(current + '（进程启动环境）', runningEnv, direct, managedInstance);
      } else warn(current, bound === 'other' ? 'MainPID 指向其他数据根，跳过' : '无法确认 MainPID 属于此数据根');
    } catch { warn(current, '无法读取 MainPID 启动环境，或进程已切换'); }
  } else warn(current, state.get('ActiveState') === 'inactive' ? '单元未运行，无可核对的 MainPID' : '没有稳定的 MainPID，运行环境未知');

  try {
    if (['PAMName', 'RootDirectory', 'RootImage'].some(key => state.get(key))) throw new Error('nonstandard execution context');
    const unitEnv = selected(property('Environment'));
    /** @type {[string, boolean][]} */
    const files = property('EnvironmentFiles');
    for (const [file, optional] of files) {
      if (!isAbsolute(file) || /[*?[\]]/u.test(file)) throw new Error('unsupported environment file path');
      try {
        for (const [key, value] of readAssignments(readFileSync(file, 'utf8'))) unitEnv.set(key, value);
      } catch (error) {
        if (!optional || !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
    /** @type {string[]} */
    const unsets = property('UnsetEnvironment');
    /** @type {Set<string>} */
    const unsetNames = new Set(unsets.filter((/** @type {string} */ value) => !value.includes('=')));
    // 用户 manager 会继承自己的环境。只在已加载单元没有提供所需值时读取 manager。
    const managerEnv = [...keys].some(key => !unitEnv.has(key) && !unsetNames.has(key))
      ? selected(property('Environment', '/org/freedesktop/systemd1', 'Manager')) : new Map();
    const effective = new Map([...managerEnv, ...unitEnv]);
    for (const key of keys) {
      if (unsetNames.has(key) || (effective.has(key) && unsets.includes(key + '=' + effective.get(key)))) effective.delete(key);
    }
    const bound = binding(home, effective);
    if (bound !== 'target') { warn(next, bound === 'other' ? '指向其他数据根，跳过' : '已加载配置无法确认此数据根'); return; }
    const exec = property('ExecStart');
    // ExecStart 包装器可能另行修改环境；托管入口 `dsh-assistant run --home ...` 为标准入口。
    const direct = exec.length === 1 ? exec[0][0] : '';
    const execArgv = exec.length === 1 && Array.isArray(exec[0][1]) ? exec[0][1] : [];
    const directDsh = /\/dsh(?:\.(?:mjs|cjs|js))?$/u.test(direct) ? direct : '';
    const isManagedRun = Boolean(direct) && execArgv[1] === 'run' && (execArgv[2] === '--home' || String(execArgv[2] ?? '').startsWith('--home='));
    if (direct && !directDsh && !isManagedRun) { warn(next, '自定义 ExecStart，以下仅检查服务配置环境，不推断包装器内部环境'); }
    if (runtimePath !== undefined && runtimePath !== effective.get('PATH')) {
      warn(next, 'PATH 不同于当前 MainPID；应依据下次启动的检查结果排障');
    }
    check(next, effective, directDsh, managedInstance || isManagedRun);
  } catch { warn(next, '无法可靠读取已加载环境或 EnvironmentFile；未使用终端 PATH 猜测'); }
}

const home=process.argv[2];
try {
  const {versionReport}=await import('./doctor-version.mjs');
  console.log(versionReport(home));
} catch { warn('版本','无法读取版本信息'); }
inspect(home);
