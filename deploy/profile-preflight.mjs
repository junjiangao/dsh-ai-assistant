import { existsSync,readFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
import { EXPRESSION_SCHEMA } from './plugin-bundles.mjs';
const root=resolve(import.meta.dirname,'..');
/** Existing overrides retain their IDs. Duplicate insertions must be resolved before migration. @param {string} profile */
export function checkProfileRows(profile) {
  const file=join(profile,'cordis.patch.yml');if(!existsSync(file))return;
  const catalog=JSON.parse(readFileSync(join(root,'deploy/plugin-catalog.json'),'utf8'));
  const owned=new Set(catalog.slots.map((/** @type {any} */ row)=>row.id));
  const rows=yaml.load(readFileSync(file,'utf8'),{schema:EXPRESSION_SCHEMA});
  if(rows===undefined || rows===null)return;
  if(!Array.isArray(rows))throw new Error('Profile 补丁必须为行数组');
  /** @param {any[]} list */
  function visit(list) {
    for(const row of list) {
      if(row.insert)for(const child of row.insert) {
        if(owned.has(child.id))throw new Error('Profile 重复插入保留行 '+child.id+'；保留原配置，改成按 id 覆盖后再安装');
      }
      if(Array.isArray(row.insert))visit(row.insert);
      if(row.group && Array.isArray(row.config))visit(row.config);
    }
  }
  visit(rows);
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {if(!process.argv[2])throw new Error('需要 Profile 目录');checkProfileRows(resolve(process.argv[2]));}
  catch(error){process.stderr.write(String(error)+'\n');process.exitCode=1;}
}
