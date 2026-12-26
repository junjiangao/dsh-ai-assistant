import { existsSync,readFileSync,writeFileSync } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { localPackageClosure } from './local-packages.mjs';
import { publicCommandName } from '../packages/assistant-native-im/src/command-names.js';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
export const EXPRESSION_SCHEMA=yaml.DEFAULT_SCHEMA.extend([new yaml.Type('tag:yaml.org,2002:js',{
  kind:'scalar',resolve:()=>true,construct:text=>({__jsExpr:text}),
  predicate:value=>Boolean(value && typeof value==='object' && '__jsExpr' in value),represent:value=>/** @type {any} */(value).__jsExpr
})]);
/** @param {any} value */
const dump=value=>yaml.dump(value,{schema:EXPRESSION_SCHEMA,lineWidth:-1,noRefs:true,quotingType:"'"});
/** Generated slots have one insertion owner; add-on bundles only override stable IDs. @param {{check?:boolean}} [options] */
export function generatePluginBundles({check=false}={}) {
  const catalog=JSON.parse(readFileSync(join(root,'deploy/plugin-catalog.json'),'utf8'));
  const always=new Set(catalog.always);
  const commands=catalog.nativeIm.find((/** @type {any} */ row)=>row.id==='im-session-commands').config.passthrough;
  const slots=catalog.slots.map((/** @type {any} */ row)=>({...row,
    ...(row.id==='channel-telegram' ? {config:{...row.config,passthrough:commands.map(publicCommandName).filter(Boolean)}} : {}),
    ...(always.has(row.id) ? {}:{disabled:true})}));
  const prefix=readFileSync(join(root,'deploy/templates/core-overrides.patch.yml.tmpl'),'utf8').replaceAll('"@@DAEMON_DISABLED@@"',JSON.stringify(catalog.daemonDisabled));
  const notice='# 由 deploy/plugin-bundles.mjs 根据唯一槽位目录生成；修改 deploy/plugin-catalog.json 后重新生成。\n';
  // The host/connector rows already exist in the pinned official layer.
  // Leave its http isolation, tool policy, approval and sandbox settings to DSH.
  const native=catalog.nativeIm.map((/** @type {any} */ {name, ...row})=>({...row,disabled:{__jsExpr:catalog.daemonDisabled}}));
  const outputs=new Map([[join(root,'packages/assistant-core-bundle/cordis.patch.yml'),notice+prefix+'\n# 同一原生 IM Host：仅常驻模式装配。\n'+dump(native)+'\n# 可选槽位保持禁用；未安装包不会被导入。\n'+dump([{insert:slots}])]]);
  const packages=['assistant-roles','assistant-memory','assistant-tasks','assistant-stt','channel-telegram','channel-wecom','channel-discord'];
  /** @param {string[]} ids */
  function activation(ids) {
    return catalog.slots.filter((/** @type {any} */ row)=>ids.includes(row.id)).map((/** @type {any} */ row)=>({id:row.id,disabled:row.disabled ?? false}));
  }
  for(const name of packages) {
    outputs.set(join(root,'packages',name,'cordis.patch.yml'),notice+'# 在 assistant-core-bundle 之后启用，用户 Profile 覆盖最后应用。\n'+dump(activation([name])));
  }
  outputs.set(join(root,'packages/assistant-bundle/cordis.patch.yml'),notice+'# 默认全功能组合；原生 IM、Web、身份、记忆、角色来自 assistant-core-bundle。\n'+dump(activation(catalog.slots.filter((/** @type {any} */ row)=>!always.has(row.id)).map((/** @type {any} */ row)=>row.id))));
  for(const [path,text] of outputs) {
    if(check) {if(!existsSync(path) || readFileSync(path,'utf8')!==text)throw new Error('插件补丁生成文件过期：'+path);}
    else writeFileSync(path,text);
  }
  // Validate the complete recursive source closure even for a pure check.
  localPackageClosure(join(root,'packages/assistant-bundle'));
  return [...outputs.keys()];
}
