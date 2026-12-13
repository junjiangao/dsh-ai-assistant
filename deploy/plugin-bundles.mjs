import { existsSync,readFileSync,writeFileSync } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { localPackageClosure } from './local-packages.mjs';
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
  const slots=catalog.slots.map((/** @type {any} */ row)=>({...row,...(always.has(row.id) ? {}:{disabled:true})}));
  const prefix=readFileSync(join(root,'deploy/templates/core-overrides.patch.yml.tmpl'),'utf8').replaceAll('"@@DAEMON_DISABLED@@"',JSON.stringify(catalog.daemonDisabled));
  const notice='# 由 deploy/plugin-bundles.mjs 根据唯一槽位目录生成；修改 deploy/plugin-catalog.json 后重新生成。\n';
  const outputs=new Map([[join(root,'packages/assistant-core-bundle/cordis.patch.yml'),notice+prefix+'\n# 可选槽位保持禁用；未安装包不会被导入。\n'+dump([{insert:slots}])]]);
  const packages=['assistant-roles','assistant-memory','assistant-tasks','assistant-stt','assistant-ops-bridge','channel-core','channel-telegram','channel-wecom','channel-discord'];
  /** @param {string[]} ids */
  function activation(ids) {
    return catalog.slots.filter((/** @type {any} */ row)=>ids.includes(row.id)).map((/** @type {any} */ row)=>({id:row.id,disabled:row.disabled ?? false}));
  }
  for(const name of packages) {
    const ids=[name,...(name.startsWith('channel-') || name==='assistant-ops-bridge' ? ['channel-core']:[])];
    if(['channel-telegram','channel-wecom','channel-discord'].includes(name))ids.push(name+'-doctor');
    outputs.set(join(root,'packages',name,'cordis.patch.yml'),notice+'# 在 assistant-core-bundle 之后启用，用户 Profile 覆盖最后应用。\n'+dump(activation(ids)));
  }
  outputs.set(join(root,'packages/assistant-bundle/cordis.patch.yml'),notice+'# 默认全功能组合；基础 Web/身份/记忆/角色来自 assistant-core-bundle。\n'+dump(activation(catalog.slots.filter((/** @type {any} */ row)=>!always.has(row.id)).map((/** @type {any} */ row)=>row.id))));
  // Separate layer after the pinned official im-bundle. Do not import optional upstream
  // packages into the existing core/full profiles, or reinsert their platform adapters.
  const daemonOnly = {__jsExpr:catalog.daemonDisabled};
  const mode = {__jsExpr:"process.env.DSH_PERMISSION_MODE === 'read-only' ? 'read-only' : 'workspace-write'"};
  outputs.set(join(root,'packages/assistant-native-im/cordis.patch.yml'),notice+
    '# 仅供独立的 assistant-native Profile，在官方 dsh-im-bundle 之后应用。\n'+dump([
      {id:'assistant-memory', disabled:true},
      {id:'assistant-roles', disabled:true},
      {id:'permission',config:{presets:{
        'read-only':{sandbox:'read-only', approval:'ask'},
        'workspace-write':{sandbox:'workspace-write', approval:'ask'}
      },defaultPreset:mode}},
      {id:'sandbox-policy',config:{mode}},
      {id:'approval',config:{policy:'ask'}},
      ...catalog.nativeIm.map((/** @type {any} */ row)=>({disabled:daemonOnly,...row})),
      {insert:[
        {id:'assistant-native-access',name:'@junjiangao/assistant-native-im/access',disabled:daemonOnly},
        {id:'assistant-native-im',name:'@junjiangao/assistant-native-im',disabled:daemonOnly}
      ]}
    ]));
  for(const [path,text] of outputs) {
    if(check) {if(!existsSync(path) || readFileSync(path,'utf8')!==text)throw new Error('插件补丁生成文件过期：'+path);}
    else writeFileSync(path,text);
  }
  // Validate the complete recursive source closure even for a pure check.
  localPackageClosure(join(root,'packages/assistant-bundle'));
  return [...outputs.keys()];
}
