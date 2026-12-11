#!/usr/bin/env node
// Stable platform owner; opt-in, never starts DSH, the scheduler, or the Web UI.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createGatewayOwner } from '../packages/channel-core/src/gateway-owner.js';
import { startGatewayUpgradeReporting } from './im-gateway-upgrade-report.mjs';
import { checkSocketPath } from '../packages/channel-core/src/gateway-rpc.js';
import { resolveCoreConfig } from '../packages/channel-core/src/config.js';
import { resolveTelegramConfig,apply as telegram } from '../packages/channel-telegram/src/index.js';
import { resolveInstances } from '../packages/channel-wecom/src/instances.js';
import { apply as wecom } from '../packages/channel-wecom/src/index.js';
import { configuration } from '../packages/channel-discord/src/config.js';
import { apply as discord } from '../packages/channel-discord/src/index.js';

const mounts={telegram,wecom,discord};
/** @typedef {keyof typeof mounts} Kind */
/** Uses the same config resolvers as the existing plugins. Never read a second profile
 * or eval Cordis YAML; the operator supplies resolved plain plugin configuration.
 * @param {Record<string,any>} raw @param {NodeJS.ProcessEnv} env */
export function gatewayPlan(raw,env) {
  if(!raw || typeof raw!=='object' || Array.isArray(raw))throw Error('入口配置应为 JSON 对象');
  const home=resolve(env.DSH_HOME || join(homedir(),'.dsh-assistant'));
  const socketPath=checkSocketPath(env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET || join(home,'run','im-gateway','control.sock'));
  const specified=raw.channels;
  if(specified!==undefined && (!Array.isArray(specified) || specified.some(id=>!Object.hasOwn(mounts,id))||new Set(specified).size!==specified.length))throw Error('channels 应由不重复的 telegram/wecom/discord 组成');
  const core=resolveCoreConfig(raw['channel-core']??{},env);
  if(core.dshHome!==home)throw Error('通道和工作进程必须共用 DSH_HOME');
  /** @type {Kind[]} */ const kinds=[];
  /** @type {{id:string,account:string}[]} */ const channels=[];
  for(const k of /** @type {Kind[]} */(Object.keys(mounts))){
    const options=raw['channel-'+k]??{};
    if(typeof options!=='object'||Array.isArray(options))throw Error('通道配置应为 JSON 对象');
    if(options.home && resolve(options.home)!==home)throw Error('通道和工作进程必须共用 DSH_HOME');
    const before=channels.length;
    if(k==='telegram'){
      const config=resolveTelegramConfig(options,env);
      if(config.transport==='http' || options.transport==='simulated')channels.push({id:'telegram',account:config.account});
    }else if(k==='wecom'){
      for(const row of resolveInstances(options,env)){
        if(row.issue)throw Error(row.instance+'：'+row.issue);
        if(row.config)channels.push({id:row.instance,account:row.config.account});
      }
    }else{
      const config=configuration(env);if(config)channels.push({id:'discord',account:config.applicationId});
    }
    if(channels.length>before){
      if(specified && !specified.includes(k))throw Error(k+' 有启用的实例，但未包含在 channels 内；请核对全部已迁移通道');
      kinds.push(k);
    }
    else if(specified?.includes(k))throw Error(k+' 已被选中，但该通道没有可用的实例配置');
  }
  if(!channels.length || new Set(channels.map(c=>c.id)).size!==channels.length)throw Error('缺少启用的消息通道，或多个通道使用了相同实例名');
  return {home,socketPath,kinds,channels,owners:core.owners};
}

/** @param {string[]} args */
async function run(args) {
  let check=false,file;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--check')check=true;
    else if(args[i]==='--config' && args[i+1])file=args[++i];
    else throw Error('用法：node deploy/im-gateway.mjs [--check] [--config FILE]');
  }
  const raw=file?JSON.parse(readFileSync(file,'utf8')):{};
  const plan=gatewayPlan(raw,process.env);
  if(check){console.log(JSON.stringify({version:1,socketPath:plan.socketPath,channels:plan.channels}));return;}
  const owner=await createGatewayOwner({...plan,expected:plan.channels});
  try {
    for(const kind of plan.kinds)mounts[kind](owner.ctx,raw['channel-'+kind]??{});
    if((await owner.rpc({op:'list'})).length!==plan.channels.length)throw Error('并非所有配置的通道都成功注册');
  } catch(error){await owner.close();throw error;}
  const stopReporting = startGatewayUpgradeReporting({
    home: plan.home, readyChannels: owner.readyChannels, logger: console,
    async sendDirect(route, text) {
      // 新 notice 必须保存确切实例；旧记录没有账号时不猜接收人。
      if (!route.account) throw Error('历史升级通知没有原通道账号，无法安全补发');
      return await owner.sendDirect({ ...route, account: route.account }, text);
    }
  });
  const stop=()=>{stopReporting();void owner.close().catch(()=>{process.exitCode=1;});};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  run(process.argv.slice(2)).catch(error=>{console.error('消息入口：'+error.message);process.exitCode=1;});
}
