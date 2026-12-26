import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readBaseline } from './runtime-utils.mjs';
import { writeJsonAtomicSync } from '../packages/assistant-runtime/src/state-files.js';
const IM='@deepseek-ai/dsh-im-bundle';
const CORE='@junjiangao/assistant-core-bundle',FULL='@junjiangao/assistant-bundle';
const included=['assistant-roles','assistant-memory','assistant-tasks','assistant-stt','channel-telegram','channel-wecom','channel-discord'];
/** Keep one insertion layer, preserve unrelated bundles and the user's final row overrides.
 * @param {any} manifest
 * @param {{flavor:'core'|'full',repo:string,protocol:'file'|'link',imVersion?:string}} options */
export function normalizeProfileBundles(manifest,{flavor,repo,protocol,imVersion}) {
  if(!manifest || typeof manifest!=='object' || Array.isArray(manifest))throw new Error('Profile 清单格式错误');
  if(!['core','full'].includes(flavor) || !['file','link'].includes(protocol))throw new Error('Bundle 类型或协议无效');
  const previous=manifest.dsh?.profile?.bundles ?? [];
  if(!Array.isArray(previous) || previous.some(name=>typeof name!=='string'))throw new Error('Profile bundles 格式错误');
  const provided=new Set((flavor==='full' ? included:['assistant-roles','assistant-memory']).map(name=>'@junjiangao/'+name));
  const pinnedRoot=resolve(repo);
  const dependencies={...manifest.dependencies,[CORE]:protocol+':'+resolve(pinnedRoot,'packages/assistant-core-bundle')};
  // This optional official bundle is not part of the global DSH installation.
  dependencies[IM]=imVersion || readBaseline(resolve(pinnedRoot,'deploy/gen-preset.mjs'));
  if(flavor==='core')delete dependencies[FULL];
  else dependencies[FULL]=protocol+':'+resolve(pinnedRoot,'packages/assistant-bundle');
  const base=['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app',IM,CORE,...(flavor==='full' ? [FULL]:[])];
  const extras=previous.filter(name=>!base.includes(name) && name!==FULL && !provided.has(name));
  return {...manifest,dependencies,dsh:{...manifest.dsh,profile:{...manifest.dsh?.profile,bundles:[...base,...new Set(extras)]}}};
}

/** List user-added extra bundles preserved alongside the managed assistant composition.
 * @param {any} manifest
 * @param {'core'|'full'} [flavor]
 * @returns {string[]} */
export function listExtraPlugins(manifest, flavor) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return [];
  const effectiveFlavor = flavor ?? (manifest.dependencies?.[FULL] !== undefined ? 'full' : 'core');
  const provided = new Set((effectiveFlavor === 'full' ? included : ['assistant-roles', 'assistant-memory']).map(name => '@junjiangao/' + name));
  const base = new Set(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', IM, CORE, ...(effectiveFlavor === 'full' ? [FULL] : [])]);
  const previous = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : [];
  return [...new Set(previous.filter((/** @type {any} */ name) => typeof name === 'string' && !base.has(name) && name !== FULL && !provided.has(name)))].sort();
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const {values}=parseArgs({options:{manifest:{type:'string'},bundle:{type:'string'},repo:{type:'string'},protocol:{type:'string'},'im-version':{type:'string'}}});
    if(!values.manifest || !values.repo || !['core','full'].includes(values.bundle ?? '') || !['file','link'].includes(values.protocol ?? ''))throw new Error('需要 --manifest --bundle core|full --repo --protocol file|link');
    const manifest=normalizeProfileBundles(JSON.parse(readFileSync(values.manifest,'utf8')),{
      flavor:/** @type {'core'|'full'} */(values.bundle),
      repo:values.repo,
      protocol:/** @type {'file'|'link'} */(values.protocol),
      ...(values['im-version'] ? {imVersion:values['im-version']} : {})
    });
    writeJsonAtomicSync(values.manifest,manifest);
  } catch(error){process.stderr.write(String(error)+'\n');process.exitCode=1;}
}
