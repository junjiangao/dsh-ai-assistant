import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { h } from '@deepseek-ai/cordis-plugin-im-core';

const MAX_BYTES=10*1024*1024;
const MAX_FILES=16;
/** @type {Map<string, ['img'|'audio'|'video',string]>} */
const types=new Map([
  ['.png',['img','image/png']],['.jpeg',['img','image/jpeg']],['.jpg',['img','image/jpeg']],
  ['.webp',['img','image/webp']],['.gif',['img','image/gif']],['.ogg',['audio','audio/ogg']],
  ['.wav',['audio','audio/wav']],['.mp3',['audio','audio/mpeg']],['.mp4',['video','video/mp4']],
  ['.webm',['video','video/webm']]
]);

/** @param {unknown} value @returns {value is string} */
const validString=value=>typeof value==='string' && value.length>0 && value.length<=4096 && !value.includes('\0');

/** 本机用 null 明确标记。旧回执未记录主机，不能按当前工作区推断。
 * @typedef {{path:string,hostId?:string|null,digest?:string}} Artifact
 * @typedef {Map<string,Promise<Artifact>>} PresentedFiles */

/** @param {string} path */
function pathApi(path) {
  if (posix.isAbsolute(path)) return posix;
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/u.test(path)) return win32;
}

/** @param {string} root @param {string} path */
function within(root,path) {
  const api=pathApi(root);
  if (!api || api!==pathApi(path)) return false;
  const rel=api.relative(root,path);
  return rel!=='' && rel!=='..' && !rel.startsWith('..'+api.sep) && !api.isAbsolute(rel);
}

/** @param {any} scope @param {string} sessionId @param {string} path */
function hostsFor(scope,sessionId,path) {
  /** @type {Set<string|null>} */
  const ids=new Set();
  if (scope?.sessionId!==sessionId || !Array.isArray(scope.roots)) return ids;
  for (const binding of scope.roots) {
    if (!validString(binding?.rootDir) || !within(binding.rootDir,path)) continue;
    const {host}=binding;
    if (host?.kind==='local') ids.add(null);
    if (host?.kind==='exec-host' && validString(host.id)) ids.add(host.id);
  }
  return ids;
}

/** present 事件只给路径。在声明时向原会话取授权范围，先固定主机再排队发送正文。
 * @param {any} ctx @param {string} sessionId @param {any} data @param {PresentedFiles} files */
export function collectPresented(ctx,sessionId,data,files) {
  if(typeof data?.callId!=='string' || !data.callId || !Array.isArray(data.files)) return;
  let scope;
  for (const file of data.files) {
    if (files.size>=MAX_FILES) return;
    const path=file?.path;
    if(!validString(path) || !pathApi(path) || files.has(path)) continue;
    scope??=(async()=>ctx.get?.('workspaceFiles')?.scopeOf(sessionId,AbortSignal.timeout(15_000)))();
    files.set(path,scope.then(value=>{
      const hosts=hostsFor(value,sessionId,path);
      return hosts.size===1 ? {path,hostId:[...hosts][0]} : {path};
    }).catch(()=>({path})));
  }
}

/** Resolve through DSH's own WorkspaceFiles service, with the original
 * session's file scope; do not use the Dot's local filesystem or the
 * successor session's cwd to guess an execution host. Retry only the same
 * verified bytes from the original declaration.
 * @param {any} ctx @param {string} sessionId @param {Artifact} artifact */
export async function preparePresented(ctx,sessionId,artifact) {
  const workspace=ctx.get?.('workspaceFiles');
  if(!workspace || !validString(artifact.path)) return;
  const {path,hostId}=artifact;
  if(hostId!==null && !validString(hostId)) return {reason:'host'};
  const location=hostId===null ? {path} : {path,hostId};
  const signal=AbortSignal.timeout(15_000);
  const scope=await workspace.scopeOf(sessionId,signal);
  if(!hostsFor(scope,sessionId,path).has(hostId)) return {reason:'host'};
  const before=await workspace.stat(scope,location,signal);
  if(!validString(before?.absolutePath) || !hostsFor(scope,sessionId,before.absolutePath).has(hostId) ||
    typeof before.version!=='string' || !Number.isSafeInteger(before.bytes) || before.bytes<0) return;
  if(before.bytes>MAX_BYTES) return {reason:'oversize'};
  // 目标宿主 WorkspaceFiles.readFileBytes 统一处理本地读取与远端分块，
  // 超过上限、读中变化分别以 workspace-file/too-large 与 /changed 拒绝。
  if(typeof workspace.readFileBytes!=='function') return {reason:'unavailable'};
  let file;
  try { file=await workspace.readFileBytes(scope,location,MAX_BYTES,signal); }
  catch(error) {
    const code=/** @type {any} */ (error)?.code;
    if(code==='workspace-file/too-large') return {reason:'oversize'};
    if(code==='workspace-file/changed') return {reason:'inconsistent'};
    return {reason:'unavailable'};
  }
  if(!validString(file?.absolutePath) || !hostsFor(scope,sessionId,file.absolutePath).has(hostId) ||
    file.version!==before.version || !(file.data instanceof Uint8Array) ||
    file.data.length!==before.bytes) return {reason:'inconsistent'};
  // 本地分支不复查读后 stat；读完再核对版本与实际大小，变化则不发。
  let after;
  try { after=await workspace.stat(scope,location,signal); } catch { return {reason:'inconsistent'}; }
  if(after?.absolutePath!==file.absolutePath || after.version!==file.version || after.bytes!==file.data.length)
    return {reason:'inconsistent'};
  const bytes=Buffer.from(file.data);
  const digest=createHash('sha256').update(bytes).digest('hex');
  if(artifact.digest && artifact.digest!==digest) return {reason:'changed'};
  const name=pathApi(file.absolutePath)?.basename(file.absolutePath);
  if(!name) return;
  const [tag,mime]=types.get(posix.extname(name).toLowerCase()) ?? /** @type {const} */ (['file','application/octet-stream']);
  const src='data:'+mime+';base64,'+bytes.toString('base64');
  return {digest, content:h('message',h(tag,tag==='img' ? {src,alt:name} : {src,name}))};
}
