import { readFileSync,realpathSync } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** @typedef {{name:string,source:string,manifest:Record<string,any>,dependencies:string[]}} LocalPackage */
/** Strict source graph: all manifests are checked before a caller may mutate an install. @param {string} directory */
export function localPackageClosure(directory) {
  /** @type {Map<string,LocalPackage>} */
  const packages=new Map();
  /** @type {Map<string,string>} */
  const names=new Map();
  const visiting=new Set();
  /** @type {LocalPackage[]} */
  const order=[];
  /** @param {string} dir @param {string} [expected] */
  function visit(dir,expected) {
    let source,manifest;
    try {source=realpathSync(dir);}
    catch(error){throw new Error('本地依赖源目录不存在：checkout 不完整：'+dir,{cause:error});}
    let content;
    try {content=readFileSync(join(source,'package.json'),'utf8');}
    catch(error){throw new Error(dir+' 里没有可用的 package.json',{cause:error});}
    try {manifest=JSON.parse(content);}
    catch(error){throw new Error('本地依赖源清单不是合法 JSON：'+dir,{cause:error});}
    if(!manifest || Array.isArray(manifest) || typeof manifest!=='object' || typeof manifest.name!=='string' || !manifest.name || expected && manifest.name!==expected)throw new Error('本地依赖源清单包名不匹配：'+dir);
    const name=manifest.name;
    if(names.has(name) && names.get(name)!==source)throw new Error('同名本地依赖指向不同源目录：'+name);
    if(visiting.has(source))throw new Error('本地依赖出现循环：'+[...visiting,source].join(' → '));
    if(packages.has(source))return name;
    const dependencies=manifest.dependencies ?? {};
    if(!dependencies || typeof dependencies!=='object' || Array.isArray(dependencies))throw new Error('本地依赖清单 dependencies 格式错误：'+source);
    const row={name,source,manifest,dependencies:/** @type {string[]} */([])};
    names.set(name,source);visiting.add(source);
    for(const [child,spec] of Object.entries(dependencies)) {
      if(typeof spec!=='string')throw new Error('依赖版本必须为字符串：'+name+' → '+child);
      if(!/^(file|link):/u.test(spec))continue;
      if(!spec.replace(/^(file|link):/u,''))throw new Error('本地依赖路径为空：'+child);
      row.dependencies.push(visit(resolve(source,spec.replace(/^(file|link):/u,'')),child));
    }
    visiting.delete(source);packages.set(source,row);order.push(row);return name;
  }
  const root=visit(directory);
  return {root,packages:order};
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const directory=process.argv[2];if(!directory)throw new Error('用法：node deploy/local-packages.mjs <包目录>');
    for(const row of localPackageClosure(directory).packages)process.stdout.write(row.name+'\t'+row.source+'\n');
  } catch(error) {process.stderr.write(String(error)+'\n');process.exitCode=1;}
}
