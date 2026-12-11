#!/usr/bin/env node
// 阶段性迁移工具：只安装独立入口的代码和单元，不启用、不启停服务、不改既有 worker 的环境。
import { execFileSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const GATEWAY = 'dsh-assistant-im-gateway.service';
const PACKAGES = ['assistant-runtime', 'assistant-ops-bridge', 'channel-core', 'channel-telegram', 'channel-wecom', 'channel-discord'];
const socketKey = 'DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET';

/** systemd 引号及 specifier（如 %h）都必须按字面值写进 unit。
 * @param {string} text
 * @param {boolean} [execArg]
 */
function unitQuote(text, execArg = false) {
  if (/[\x00-\x1f\x7f]/u.test(text)) throw new Error('单元路径含控制字符');
  const escaped = text.replace(/[%\\"]/gu, match => match === '%' ? '%%' : '\\' + match);
  return '"' + (execArg ? escaped.replace(/\$/gu, () => '$$') : escaped) + '"';
}

/** @param {string[]} args */
function parse(args) {
  const paths = new Map();
  let dry = false;
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    if (option === '--dry-run') { dry = true; continue; }
    if (!['--home', '--config-dir', '--unit-dir'].includes(option) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error('未知或缺值参数：' + option);
    }
    paths.set(option, resolve(args[++i]));
  }
  return {
    home: paths.get('--home') ?? resolve(process.env.ASSISTANT_HOME || join(homedir(), '.dsh-assistant')),
    configDir: paths.get('--config-dir') ?? resolve(process.env.ASSISTANT_CONFIG_DIR || join(homedir(), '.config/dsh-assistant')),
    unitDir: paths.get('--unit-dir') ?? resolve(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd/user'),
    dry
  };
}

/** @param {string} path */
function optionalStat(path) {
  try { return lstatSync(path); }
  catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** @param {string} path @param {string} label */
function privateFile(path, label) {
  const stat = optionalStat(path);
  if (!stat?.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error(label + ' 必须是当前用户持有、权限为 0600 的普通文件');
  }
}

/** @param {string} dest */
function stageCode(dest) {
  mkdirSync(join(dest, 'deploy'), { mode: 0o700 });
  cpSync(join(ROOT, 'deploy/im-gateway.mjs'), join(dest, 'deploy/im-gateway.mjs'));
  cpSync(join(ROOT, 'deploy/im-gateway-upgrade-report.mjs'), join(dest, 'deploy/im-gateway-upgrade-report.mjs'));
  // 仓库运行时只有 Node 内建模块和这些本地包；隔离副本无需联网装 npm 依赖。
  const namespace = join(dest, 'node_modules/@junjiangao');
  mkdirSync(namespace, { recursive: true, mode: 0o700 });
  for (const name of PACKAGES) {
    const dir = join(dest, 'packages', name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    cpSync(join(ROOT, 'packages', name, 'package.json'), join(dir, 'package.json'));
    cpSync(join(ROOT, 'packages', name, 'src'), join(dir, 'src'), { recursive: true });
    symlinkSync('../../packages/' + name, join(namespace, name), 'dir');
  }
  execFileSync(process.execPath, ['--check', join(dest, 'deploy/im-gateway.mjs')], { stdio: 'ignore' });
}

/** @param {string[]} args */
function setup(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('node deploy/im-gateway-setup.mjs [--home DIR] [--config-dir DIR] [--unit-dir DIR] [--dry-run]');
    return;
  }
  const options = parse(args);
  const home = realpathSync(options.home);
  if (home === realpathSync(homedir()) || home === '/') throw new Error('请指定已安装的助手数据根');
  if (!existsSync(join(home, 'profiles/assistant/package.json'))) throw new Error('必须先安装助手 Profile');
  const snapshot = join(home, 'im-gateway');
  const socket = join(home, 'run/im-gateway/control.sock');
  if (Buffer.byteLength(socket) > 103) throw new Error('助手路径太长，无法建立私有 Unix socket');
  const envFile = join(options.configDir, 'im-env');
  const config = join(options.configDir, 'im-gateway.json');
  const unitPath = join(options.unitDir, GATEWAY);
  if (options.dry) {
    console.log('安装入口代码：' + snapshot);
    console.log('仅准备单元，绝不启动：' + unitPath);
    console.log(socketKey + '=' + socket);
    return;
  }
  privateFile(envFile, 'im-env');
  privateFile(config, 'im-gateway.json');
  if (optionalStat(snapshot) || optionalStat(unitPath)) throw new Error('已安装独立入口；请在本地维护窗口升级入口代码，不覆盖正在使用的快照');
  if (!existsSync(join(ROOT, 'deploy/im-gateway.mjs'))) throw new Error('当前助手版本缺少共享 IM 入口');
  const replacements = {
    GATEWAY_NODE: unitQuote(process.execPath, true),
    GATEWAY_SCRIPT: unitQuote(join(snapshot, 'deploy/im-gateway.mjs'), true),
    GATEWAY_CONFIG: unitQuote(config, true),
    GATEWAY_HOME: unitQuote(home),
    GATEWAY_DSH_HOME: unitQuote('DSH_HOME=' + home),
    GATEWAY_ASSISTANT_HOME: unitQuote('ASSISTANT_HOME=' + home),
    GATEWAY_SOCKET: unitQuote(socketKey + '=' + socket),
    GATEWAY_ENV_FILE: unitQuote(envFile)
  };
  const unit = readFileSync(join(ROOT, 'deploy/systemd', GATEWAY + '.in'), 'utf8')
    .replace(/@([A-Z_]+)@/gu, (text, key) => replacements[/** @type {keyof typeof replacements} */ (key)] ?? text);
  const staging = mkdtempSync(join(home, '.im-gateway-setup-'));
  let temporaryUnit = '';
  let installed = false;
  try {
    stageCode(staging);
    mkdirSync(options.unitDir, { recursive: true });
    temporaryUnit = mkdtempSync(join(dirname(unitPath), '.im-gateway-unit-'));
    const stagedUnit = join(temporaryUnit, GATEWAY);
    writeFileSync(stagedUnit, unit, { mode: 0o644, flag: 'wx' });
    chmodSync(stagedUnit, 0o644);
    renameSync(staging, snapshot);
    installed = true;
    // 已有同名单元时拒绝覆盖，避免配置/凭据迁移尚未完成就替换入口。
    linkSync(stagedUnit, unitPath);
  } catch (error) {
    if (installed) rmSync(snapshot, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (temporaryUnit) rmSync(temporaryUnit, { recursive: true, force: true });
  }
  console.log('已安装独立入口单元，但没有启用或启动。');
  console.log('业务单元需要使用 ' + socketKey + '=' + socket);
  console.log('停掉旧直连、迁移频道凭据，再按文档启用独立入口。');
}

try { setup(process.argv.slice(2)); }
catch (error) {
  console.error('im-gateway-setup: ' + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
