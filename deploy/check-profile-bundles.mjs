import {copyFileSync,existsSync,mkdtempSync,readFileSync,rmSync,symlinkSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {checkProfileRows,ProfileMigrationError} from './profile-preflight.mjs';

/** 用目标 DSH 自己的解析器检查组合。宿主可能成功退出却跳过不兼容的 Bundle。
 * loadProfileDirectory 可迁移旧清单，故仅向它提供一次性清单和同一棵依赖树。
 * @param {string} entry @param {string} version @param {string} profile @param {string} scratch
 * @param {string} [home] 只读检查实例顶层补丁，目标宿主始终使用隔离目录。 */
export async function checkProfileBundles(entry,version,profile,scratch,home) {
  checkProfileRows(profile,home);
  const boot=createRequire(entry).resolve('@deepseek-ai/dsh-app-boot');
  const {loadProfileDirectory,getDshRuntimeVersion,PROFILE_COMPATIBILITY_FILENAME,PROFILE_PATCH_FILENAME}=
    await import(pathToFileURL(boot).href);
  if (getDshRuntimeVersion()!==version) throw Error('目标 DSH 与装配器版本不一致');
  const dir=mkdtempSync(join(scratch,'bundle-check-'));
  try {
    const manifest=join(profile,'package.json');
    const requested=JSON.parse(readFileSync(manifest,'utf8')).dsh?.profile?.bundles;
    if (!Array.isArray(requested) || !requested.length || requested.some(name=>typeof name!=='string'))
      throw Error('Profile 未声明有效的 Bundle 列表');
    copyFileSync(manifest,join(dir,'package.json'));
    for (const file of [PROFILE_PATCH_FILENAME,PROFILE_COMPATIBILITY_FILENAME]) {
      if (existsSync(join(profile,file))) copyFileSync(join(profile,file),join(dir,file));
    }
    symlinkSync(join(profile,'node_modules'),join(dir,'node_modules'),'dir');
    const {layers,skippedBundles}=loadProfileDirectory('dsh',dir,entry);
    // 解析错误可能含 Profile 的配置值。只回报缺失的包名。
    const loaded=layers.map((/** @type {{packageName:string}} */ layer)=>layer.packageName);
    const missing=requested.filter(name=>!loaded.includes(name));
    if (skippedBundles.length || missing.length) {
      const names=missing.filter(name=>/^(@[\w.-]+\/)?[\w.-]+$/u.test(name));
      throw Error('目标 DSH 跳过了 Profile Bundle '+names.join('、')+'，请核对安装来源、版本要求和补丁');
    }
    if (JSON.stringify(loaded)!==JSON.stringify(requested)) throw Error('目标 DSH 的 Bundle 顺序与候选清单不一致');
    return loaded;
  } finally {
    rmSync(dir,{force:true,recursive:true});
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [entry,version,profile,scratch,home]=process.argv.slice(2);
  try {
    await checkProfileBundles(entry,version,profile,scratch,home);
  } catch (error) {
    console.error(error instanceof ProfileMigrationError || (error instanceof Error && error.message.startsWith('目标 DSH '))
      ? error.message : '无法解析候选 Profile，请核对目标宿主、已安装的 Bundle 和用户补丁');
    process.exitCode=1;
  }
}
