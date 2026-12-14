import { parseProxyUrl } from '@junjiangao/assistant-runtime/proxy';
import { bridgeOptions } from './bridge.js';
import { decodeEncodingKey } from './crypto.js';

/**
 * One Connector bot = one isolated transport. Do not read process-wide
 * credentials or copy secret fields into the Web-visible options.
 * @param {string} appId
 * @param {string} secret
 * @param {{mode?:'wecom'|'bot'|'bridge',port?:number,path?:string,msgFormat?:'text'|'markdown',timeoutMs?:number,botName?:string,streaming?:'off'|'status'|'stream',showThinking?:boolean}} [options]
 */
export function resolveWecomConfig(appId, secret, options = {}) {
  let credentials;
  try { credentials = JSON.parse(secret); }
  catch { throw new Error('企业微信凭据必须是 JSON 对象'); }
  /** @param {string} key */
  const required = key => {
    const value = credentials?.[key];
    if (typeof value !== 'string' || !value.trim()) throw new Error('企业微信凭据缺少 ' + key);
    return value.trim();
  };
  // Manual AddBotDialog supplies only appId and secret, with options: {}.
  const mode = options.mode ?? (credentials?.bridgeSendUrl ? 'bridge' : appId.includes(':') ? 'wecom' : 'bot');
  const http = mode === 'wecom';
  const bridge = mode === 'bridge' ? bridgeOptions(required('bridgeSendUrl'),credentials?.bridgeKey) : undefined;
  const [corpId, agent, ...rest] = appId.split(':');
  if (!appId || (http && (!corpId || rest.length || !/^[1-9]\d*$/u.test(agent) || !Number.isSafeInteger(Number(agent))))) {
    throw new Error('企业微信自建应用的 App ID 必须为 企业ID:应用编号');
  }
  const encodingAESKey = http ? required('encodingAESKey') : '';
  if (http) decodeEncodingKey(encodingAESKey);
  const port = options.port ?? credentials?.port ?? 8787;
  if ((http || bridge) && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('企业微信回调端口无效');
  const path = options.path ?? (bridge ? '/bridge/inbound' : '/wecom/callback');
  if ((http || bridge) && (!path.startsWith('/') || /[?#\s]/u.test(path))) throw new Error('企业微信回调路径无效');
  return {
    streaming:options.streaming ?? 'off', showThinking:options.showThinking ?? true,
    mode, path, bridge, host: '127.0.0.1', port: Number(port),
    msgFormat: options.msgFormat ?? 'text', timeoutMs: options.timeoutMs ?? 20000,
    maxTextBytes: http ? 2048 : 4096,
    apiBase: 'https://qyapi.weixin.qq.com', proxy: parseProxyUrl(credentials?.proxy),
    corpId: http ? corpId : '', agentId: http ? Number(agent) : undefined,
    encodingAESKey, corpSecret: http ? required('corpSecret') : '', token: http ? required('token') : '',
    bot: { id: appId, name: options.botName || (typeof credentials?.botName === 'string' ? credentials.botName : undefined), url: 'wss://openws.work.weixin.qq.com',
      secret: mode === 'bot' ? required('botSecret') : '' }
  };
}

/** @typedef {ReturnType<typeof resolveWecomConfig>} WecomConfig */
