import { createChannelLifecycles } from './channel-lifecycle.js';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from './mode.js';
import { createDoctorRegistry } from './diagnostics.js';
import { createSupervisor } from './supervisor.js';
import { legacyPluginConfig } from './legacy-config.js';

/** @typedef {import('./diagnostics.js').DoctorReport} DoctorReport */
/** @typedef {import('./diagnostics.js').DoctorCheckSpec} DoctorCheckSpec */
/** @typedef {import('./diagnostics.js').DoctorCheckResult} DoctorCheckResult */
export { createDoctorRegistry } from './diagnostics.js';
export const name = 'assistant-runtime';
export const inject = ['cmdlineArgs'];

/** @param {{args?:string[], env?:NodeJS.ProcessEnv, home?:string}} [options] */
export function createAssistantRuntime({ args = [], env = process.env, home } = {}) {
  const selection = parseArgs(args, env);
  Object.freeze(selection.errors);
  const dshHome = resolve(home ?? env.DSH_HOME ?? join(homedir(), '.dsh-assistant'));
  /** @type {ReturnType<typeof createSupervisor>|undefined} */
  let daemon;
  return Object.freeze({
    mode: selection.mode,
    selection: Object.freeze(selection),
    dshHome,
    channels:createChannelLifecycles(),
    runDir: join(dshHome, 'run'),
    auditDir: join(dshHome, 'audit'),
    get daemon(){return daemon;},
    /** @param {Omit<Parameters<typeof createSupervisor>[0],'dshHome'|'env'>} options */
    ensureDaemon(options) {
      if(selection.mode!=='daemon' || selection.errors.length)throw new Error('当前模式不能启动守护服务');
      return daemon ??= createSupervisor({...options,dshHome,env});
    },
    ...createDoctorRegistry()
  });
}

/** @param {any} ctx @param {Record<string,any>} [config] */
export function apply(ctx, config = {}) {
  const legacy=legacyPluginConfig(ctx,'channel-core','@junjiangao/channel-core');
  const combined={...legacy,...config};
  if (combined.home !== undefined && (typeof combined.home !== 'string' || !combined.home.trim())) throw new Error('assistant-runtime: home 必须为非空路径');
  const runtime=createAssistantRuntime({args:ctx.get('cmdlineArgs')?.get?.() ?? [],home:combined.home});
  ctx.provide('assistantRuntime',runtime);
  if(runtime.mode==='daemon' && !runtime.selection.errors.length) {
    try {
      runtime.ensureDaemon({config:combined,logger:ctx.logger,own:dispose=>{ctx.effect(()=>dispose,'assistant-runtime: supervisor');}});
    } catch(error) {ctx.get('appExit')?.(1);throw error;}
  }
}
