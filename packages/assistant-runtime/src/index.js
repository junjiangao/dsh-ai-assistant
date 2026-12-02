import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from './mode.js';
import { createDoctorRegistry } from './diagnostics.js';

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
  return Object.freeze({
    mode: selection.mode,
    selection: Object.freeze(selection),
    dshHome,
    runDir: join(dshHome, 'run'),
    auditDir: join(dshHome, 'audit'),
    ...createDoctorRegistry()
  });
}

/** @param {any} ctx @param {{home?:string}} [config] */
export function apply(ctx, config = {}) {
  if (config.home !== undefined && (typeof config.home !== 'string' || !config.home.trim())) throw new Error('assistant-runtime: home 必须为非空路径');
  ctx.provide('assistantRuntime', createAssistantRuntime({ args: ctx.get('cmdlineArgs').get(), home: config.home }));
}
