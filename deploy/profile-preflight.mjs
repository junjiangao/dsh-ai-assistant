import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
import { EXPRESSION_SCHEMA } from './plugin-bundles.mjs';
import { isInside, readBaseline, resolvePackageDir } from './upgrade-lib.mjs';

const root = resolve(import.meta.dirname, '..');
// DSH 0.3：只校验直接参与 Profile 组合的声明；不执行 !!js、不改写用户补丁或会话。
const oldHosts = [
  'environment', 'environment-local', 'environment-ssh', 'environment-ssh-config',
  'tool-environment', 'client-ui-environment'
];
const retiredRows = new Set([...oldHosts, 'rewind', 'channel-core', 'assistant-ops-bridge']);
const retiredPackages = new Set([...oldHosts, 'fs-env', 'client-ui-rewind']
  .map(id => '@deepseek-ai/dsh-' + id));
retiredPackages.add('@junjiangao/channel-core');
retiredPackages.add('@junjiangao/assistant-ops-bridge');
const catalog = JSON.parse(readFileSync(join(root, 'deploy/plugin-catalog.json'), 'utf8'));

/** The official IM layer is a Profile dependency, not part of the global CLI.
 * @param {string} dir @param {string} baseline */
export function checkNativeBundle(dir, baseline) {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (manifest.name !== '@deepseek-ai/dsh-im-bundle' || manifest.version !== baseline ||
      manifest.dsh?.bundle?.patch !== './cordis.patch.yml') {
    throw Error('原生 IM Bundle 与 DSH 基线不匹配（需要 ' + baseline + '）');
  }
  const patch = yaml.load(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), {schema:EXPRESSION_SCHEMA});
  if (!Array.isArray(patch)) throw Error('原生 IM Bundle 缺少组合声明');
  const rows = patch.flatMap(row => row.insert ?? []);
  for (const entry of catalog.nativeIm) {
    const found = rows.filter(row => row.id === entry.id);
    if (found.length !== 1 || found[0].name !== entry.name) throw Error('原生 IM 插件行不匹配：' + entry.id);
  }
}

const IM='@deepseek-ai/dsh-im-bundle';
const CORE='@junjiangao/assistant-core-bundle', FULL='@junjiangao/assistant-bundle';
const NATIVE='@junjiangao/assistant-native-im';

/** Read the managed file: Profile's installed bytes, not a claimed name or
 * version. No boot, no evaluation of !!js and no authority to switch a
 * running service. The measured set is only the selected IM composition,
 * Assistant entry and user layer, not the whole execution dependency graph.
 * @param {string} home @param {string} repo */
export function measureManagedProfile(home,repo) {
  repo=realpathSync(repo);
  home=realpathSync(home);
  const profile=join(home,'profiles/assistant'), modules=join(profile,'node_modules');
  if(realpathSync(profile)!==profile || realpathSync(modules)!==modules) throw Error('预检只接受本实例内的受管 Profile');
  /** @param {string} dir @param {string} path */
  function bytes(dir,path) {
    const file=join(dir,path), stat=lstatSync(file);
    if(!stat.isFile() || stat.size>4*1024*1024 || realpathSync(file)!==file) throw Error('无法确认受管 Profile 文件');
    return readFileSync(file);
  }
  /** @param {Buffer} content */
  const digest=content=>createHash('sha256').update(content).digest('hex');
  /** @param {string|undefined} path */
  function installed(path) {
    if(!path) throw Error('受管 Profile 尚未安装所需的包');
    const dir=realpathSync(path);
    if(dir===modules || !isInside(modules,dir)) throw Error('受管包不在此 Profile 的依赖目录');
    return dir;
  }
  const baseline=readBaseline(join(repo,'deploy/gen-preset.mjs'));
  const manifestBytes=bytes(profile,'package.json'), manifest=JSON.parse(manifestBytes.toString('utf8'));
  const full=manifest.dependencies?.[FULL]!==undefined;
  const expected=['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app',IM,CORE,...(full?[FULL]:[])];
  const bundles=manifest.dsh?.profile?.bundles;
  if(!Array.isArray(bundles) || expected.length!==bundles.length || expected.some((name,i)=>name!==bundles[i]) ||
      manifest.dependencies?.[IM]!==baseline) throw Error('受管 Profile 与固定组合或 IM 基线不符');
  /** @param {string} name @param {string} target @param {string[]} paths */
  function matched(name,target,paths) {
    const source=join(repo,'packages',name.split('/')[1]);
    return Object.fromEntries(paths.map(path=>{
      const actual=bytes(target,path);
      if(!actual.equals(bytes(source,path))) throw Error('已安装文件与候选源码不符：'+name+'/'+path);
      return [name+'/'+path,digest(actual)];
    }));
  }
  /** @param {string} name @param {string[]} paths */
  function managed(name,paths) {
    const spec=manifest.dependencies?.[name];
    const source=join(repo,'packages',name.split('/')[1]);
    if(typeof spec!=='string' || !spec.startsWith('file:') || realpathSync(resolve(profile,spec.slice(5)))!==source) {
      throw Error('受管 Profile 未指向此版本的 file: 快照：'+name);
    }
    const target=installed(join(modules,name));
    return {target,proof:matched(name,target,paths)};
  }
  const core=managed(CORE,['package.json','cordis.patch.yml','generated/preset-standard.patch.yml']);
  const fullPackage=full?managed(FULL,['package.json','cordis.patch.yml']):null;
  const native=installed(resolvePackageDir(core.target,NATIVE));
  const nativeFiles=matched(NATIVE,native,['package.json','src/index.js','src/transport.js']);
  const im=installed(join(modules,IM));
  const imManifest=bytes(im,'package.json'), imPatch=bytes(im,'cordis.patch.yml');
  checkNativeBundle(im,baseline);
  /** @param {string} dir */
  function userPatch(dir) {
    try { return digest(bytes(dir,'cordis.patch.yml')); }
    catch(error) {
      if(/** @type {NodeJS.ErrnoException} */(error).code==='ENOENT') return null;
      throw error;
    }
  }
  const profilePatchSha256=userPatch(profile), instancePatchSha256=userPatch(home);
  checkProfileRows(profile,home);
  return {schema:1,dsh:baseline,flavor:full?'full':'core',profileManifestSha256:digest(manifestBytes),
    profilePatchSha256,instancePatchSha256,files:{...core.proof,...fullPackage?.proof,...nativeFiles,
      [IM+'/package.json']:digest(imManifest),[IM+'/cordis.patch.yml']:digest(imPatch)}};
}

/** @param {string} field */
function migrationError(field) {
  throw new Error('发现 DSH 旧版声明 ' + field + '，可能失效或被忽略；请先手动迁移（见 docs/install.md#跨基座迁移）');
}

/** @param {string} profile @param {string} [home] */
export function checkProfileRows(profile, home) {
  const manifest = join(profile, 'package.json');
  if (existsSync(manifest)) {
    let bundles;
    try { bundles = JSON.parse(readFileSync(manifest, 'utf8')).dsh?.profile?.bundles; }
    catch { throw new Error('无法读取或解析 Profile package.json'); }
    if (Array.isArray(bundles)) {
      for (const name of bundles) if (retiredPackages.has(name)) migrationError('dsh.profile.bundles: ' + name);
    }
  }
  const owned = new Set([...catalog.slots, ...catalog.nativeIm].map((/** @type {any} */ row) => row.id));
  // 只筛显式旧声明，不模拟整个 Cordis 装配。简单同 ID 覆盖的 config 取后层值。
  const entries = new Map();
  /** @param {any[]} list @param {boolean} profileLayer */
  function visit(list, profileLayer) {
    for (const row of list) {
      if (Array.isArray(row.insert)) {
        if (profileLayer) for (const child of row.insert) {
          if (owned.has(child.id)) throw new Error('Profile 重复插入保留行 ' + child.id + '；保留原配置，改成按 id 覆盖后再安装');
        }
        visit(row.insert, profileLayer);
        continue;
      }
      const key = row.id ?? Symbol();
      entries.set(key, { ...entries.get(key), ...row });
    }
  }
  // 上游 profile-boot：用户 Profile 之后还要叠加同一实例的顶层补丁。
  for (const dir of home ? [profile, home] : [profile]) {
    const file = join(dir, 'cordis.patch.yml');
    if (!existsSync(file)) continue;
    let rows;
    try { rows = yaml.load(readFileSync(file, 'utf8'), { schema: EXPRESSION_SCHEMA }); }
    catch { throw new Error('无法读取或解析 ' + file + '，请检查文件权限和 YAML 格式'); }
    if (rows == null) continue;
    if (!Array.isArray(rows)) throw new Error('Profile 补丁必须为行数组');
    visit(rows, dir === profile);
  }
  /** @param {any} row */
  function checkRow({ id, name, config, disabled, group }) {
    if (disabled === true) return;
    if (group && Array.isArray(config)) {
      config.forEach(checkRow);
      return;
    }
    if (retiredPackages.has(name) || (!name && retiredRows.has(id))) migrationError(name || id);
    if ((name === '@deepseek-ai/dsh-agent-loop' || (!name && id === 'agent-loop'))
        && config && Object.hasOwn(config, 'agents')) migrationError('agent-loop.config.agents');
  }
  for (const row of entries.values()) checkRow(row);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (!process.argv[2]) throw new Error('需要 Profile 目录');
    if (process.argv[2] === '--native-installed') {
      checkNativeBundle(join(process.argv[3], 'node_modules/@deepseek-ai/dsh-im-bundle'), process.argv[4]);
    } else if (process.argv[2] === '--measure-managed') {
      if(process.argv.length!==5) throw Error('需要 --measure-managed <实例根> <候选源码目录>');
      console.log(JSON.stringify(measureManagedProfile(process.argv[3],process.argv[4])));
    } else {
      checkProfileRows(resolve(process.argv[2]), process.argv[3]);
    }
  } catch (error) {
    process.stderr.write(String(error) + '\n');
    process.exitCode = 1;
  }
}
