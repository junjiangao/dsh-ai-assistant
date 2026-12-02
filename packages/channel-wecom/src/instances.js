import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/state-files';
import { DEFAULT_INSTANCE, INSTANCES_ENV, WECOM_MODES, envForInstance, instanceEnvPrefix, resolveInstanceNames, resolveWecomConfig } from './config.js';

/** @typedef {ReturnType<typeof resolveWecomConfig>} Config */
/** @typedef {{instance:string, mode:string, modeSource:string, replySource?:string, formatSource?:string, config?:Config, issue?:string, notes:string[]}} Instance */

/** @param {Record<string,unknown>} raw @param {NodeJS.ProcessEnv} env @returns {Instance[]} */
export function resolveInstances(raw, env) {
  const names = resolveInstanceNames(env);
  const explicit = (env[INSTANCES_ENV] ?? '').trim() !== '';
  const declared = typeof raw.instance === 'string' ? raw.instance : '';
  if (declared && !names.includes(declared)) throw new Error('channel-wecom: patch 实例名与环境变量中的实例名不一致');
  const rows = names.map((instance) => {
    const prefix = instanceEnvPrefix(instance);
    const key = prefix + 'MODE';
    const scoped = envForInstance(env, instance, explicit);
    const options = instance === DEFAULT_INSTANCE
      ? { ...raw, instance } : { home: raw.home, instance };
    const fromProfile = !explicit && instance === DEFAULT_INSTANCE && typeof raw.mode === 'string' && raw.mode.trim() !== '';
    const source = explicit || (instance !== DEFAULT_INSTANCE && env[key] !== undefined) ? key : 'DSH_WECOM_MODE';
    const mode = (fromProfile ? String(raw.mode) : explicit ? env[key] ?? '' : scoped.DSH_WECOM_MODE ?? '').trim();
    /** @type {Instance} */
    const row = { instance, mode: WECOM_MODES.includes(mode) ? mode : '', modeSource: fromProfile ? 'Profile' : source, notes: [] };
    if (instance === 'telegram') { row.issue = '实例名 telegram 已由 Telegram 通道使用'; return row; }
    if (explicit && env[key] === undefined) {
      const previous = instance === DEFAULT_INSTANCE && typeof raw.mode === 'string' && raw.mode.trim()
        ? raw.mode.trim() : (env.DSH_WECOM_MODE ?? '').trim();
      row.issue = '缺少 ' + key + (WECOM_MODES.includes(previous) ? '，旧配置候选值为 ' + previous : '');
      return row;
    }
    if (!mode) return row;
    try {
      row.config = resolveWecomConfig({ ...options, mode }, scoped);
      row.replySource = (explicit || instance !== DEFAULT_INSTANCE) && env[prefix + 'STREAMING']?.trim()
        ? prefix + 'STREAMING' : env.DSH_WECOM_STREAMING?.trim() ? 'DSH_WECOM_STREAMING' : '默认';
      // 出站消息格式的来源与展示设置同口径：Profile 补丁优先（仅默认实例），其次实例级前缀，再全局，最后内置默认。
      const fromProfileFormat = !explicit && instance === DEFAULT_INSTANCE
        && typeof raw.msgFormat === 'string' && raw.msgFormat.trim() !== '';
      row.formatSource = fromProfileFormat ? 'Profile'
        : (explicit || instance !== DEFAULT_INSTANCE) && env[prefix + 'MSG_FORMAT']?.trim()
          ? prefix + 'MSG_FORMAT' : env.DSH_WECOM_MSG_FORMAT?.trim() ? 'DSH_WECOM_MSG_FORMAT' : '默认';
      if (explicit) {
        const fields = {
          bot: ['BOT_ID', 'BOT_SECRET'], wecom: ['CORP_ID', 'CORP_SECRET', 'AGENT_ID', 'TOKEN', 'ENCODING_AES_KEY'],
          bridge: ['BRIDGE_URL', 'BRIDGE_KEY'], simulated: []
        }[row.config.mode || 'simulated'];
        const inherited = [...fields, 'ALLOWED_USERS'].filter((name) => env[prefix + name] === undefined && env['DSH_WECOM_' + name]?.trim());
        if (inherited.length) row.notes.push('使用共享配置字段 ' + inherited.join('、'));
      }
    } catch (error) {
      if (!explicit) throw error;
      row.issue = error instanceof Error ? error.message : '配置校验失败';
    }
    return row;
  });
  for (const [i, left] of rows.entries()) {
    for (const right of rows.slice(i + 1)) {
      const a = left.config;
      const b = right.config;
      let conflict;
      if (instanceEnvPrefix(left.instance) === instanceEnvPrefix(right.instance)) conflict = '环境变量前缀冲突';
      else if (a?.mode === 'bot' && b?.mode === 'bot' && botIdentity(a) === botIdentity(b)) conflict = '智能机器人身份重复';
      else if (isListening(a) && isListening(b) && a.port !== 0 && a.port === b.port && overlaps(a.host, b.host)) conflict = '回调监听端口冲突';
      if (conflict !== undefined) {
        left.issue = conflict + '（' + right.instance + '）';
        right.issue = conflict + '（' + left.instance + '）';
      }
    }
  }
  return rows;
}

/** @param {Config | undefined} config @returns {config is Config} */
function isListening(config) {
  return config?.mode === 'wecom' || config?.mode === 'bridge';
}

/** @param {string} left @param {string} right */
function overlaps(left, right) {
  const hosts = [left.toLowerCase(), right.toLowerCase()].map((host) => host === 'localhost' ? '127.0.0.1' : host);
  return hosts[0] === hosts[1] || hosts.some((host) => host === '::' || host === '0.0.0.0');
}

/** @param {Config} config */
function botIdentity(config) {
  const url = new URL(config.bot.url);
  return JSON.stringify([url.host, url.pathname, config.bot.id]);
}

/** @param {Config} config @param {boolean} record */
export function verifyInstanceIdentity(config, record) {
  const url = config.mode === 'bridge' ? new URL(config.bridge.sendUrl) : undefined;
  const identity = config.mode === 'bot' ? botIdentity(config) : config.mode === 'wecom'
    ? [config.corpId, config.agentId, config.apiBase] : url === undefined ? config.simulateDir : [url.origin, url.pathname];
  const digest = createHash('sha256').update(JSON.stringify([config.mode, config.account, identity])).digest('hex');
  const path = join(config.dshHome, 'channels', config.instance, 'wecom-identity.json');
  let previous;
  try {
    previous = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw new Error('无法读取已记录的企微实例身份');
    if (record) writeJsonAtomicSync(path, { digest });
    return;
  }
  if (previous?.digest !== digest) throw new Error('企微实例的传输模式或上游身份已改变，请使用新的实例名');
}
