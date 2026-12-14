import { createHash } from 'node:crypto';
import { basename, extname, isAbsolute, relative, sep } from 'node:path';
import { h } from '@deepseek-ai/cordis-plugin-im-core';

const MAX_BYTES=10*1024*1024; // Same default bound as DSH rc.1 IM send.
const MAX_FILES=16;
/** @type {Map<string, ['img'|'audio'|'video',string]>} */
const types=new Map([
  ['.png',['img','image/png']],['.jpeg',['img','image/jpeg']],['.jpg',['img','image/jpeg']],
  ['.webp',['img','image/webp']],['.gif',['img','image/gif']],['.ogg',['audio','audio/ogg']],
  ['.wav',['audio','audio/wav']],['.mp3',['audio','audio/mpeg']],['.mp4',['video','video/mp4']],
  ['.webm',['video','video/webm']]
]);

/** @param {unknown} path @returns {path is string} */
const isPath=path=>typeof path==='string' && path.length>0 && path.length<=4096 && !path.includes('\0');

/** @param {string} root @param {string} path */
function within(root,path) {
  const rel=relative(root,path);
  return isAbsolute(root) && isAbsolute(path) && rel!=='' && rel!=='..' &&
    !rel.startsWith('..'+sep) && !isAbsolute(rel);
}

/** Only consume the first-party DSH deliverables/presented event in the
 * owner turn. Do not extract paths from assistant prose or tool arguments.
 * @param {any} data @param {Set<string>} files */
export function collectPresented(data,files) {
  if(typeof data?.callId!=='string' || !data.callId || !Array.isArray(data.files)) return;
  for (const file of data.files.slice(0,MAX_FILES)) {
    if (files.size>=MAX_FILES) return;
    if(isPath(file?.path) && isAbsolute(file.path)) files.add(file.path);
  }
}

/** Resolve through DSH's own WorkspaceFiles service, with the original
 * session's file scope; do not use the Dot's local filesystem or the
 * successor session's cwd to guess an execution host. Retry only the same
 * verified bytes from the original declaration.
 * @param {any} ctx @param {string} sessionId @param {{path:string,digest?:string}} artifact */
export async function preparePresented(ctx,sessionId,artifact) {
  const workspace=ctx.get?.('workspaceFiles');
  if(!workspace || !isPath(artifact.path)) return;
  const signal=AbortSignal.timeout(15_000);
  const scope=await workspace.scopeOf(sessionId,signal);
  if(!scope || scope.sessionId!==sessionId || !isPath(scope.workspaceRoot) ||
    !within(scope.workspaceRoot,artifact.path)) return;
  const before=await workspace.stat(scope,artifact.path,signal);
  if(!isPath(before?.absolutePath) || !within(scope.workspaceRoot,before.absolutePath) ||
    typeof before.version!=='string' || !Number.isSafeInteger(before.bytes) || before.bytes<0) return;
  if(before.bytes>MAX_BYTES) return {reason:'oversize'};
  const bytes=Buffer.alloc(before.bytes);
  const window=1024*1024;
  for(let offset=0;offset===0 || offset<before.bytes;offset+=window) {
    const length=Math.min(window,before.bytes-offset);
    const file=await workspace.readBytes(scope,artifact.path,{range:{offset,length:Math.max(1,length)}},signal);
    if(file?.absolutePath!==before.absolutePath || file.version!==before.version || file.bytes!==before.bytes ||
      file.offset!==offset || file.eof!==(offset+length===before.bytes) ||
      !(file.data instanceof Uint8Array) || file.data.length!==length) return {reason:'inconsistent'};
    bytes.set(file.data,offset);
  }
  const digest=createHash('sha256').update(bytes).digest('hex');
  if(artifact.digest && artifact.digest!==digest) return {reason:'changed'};
  const name=basename(before.absolutePath);
  const [tag,mime]=types.get(extname(name).toLowerCase()) ?? /** @type {const} */ (['file','application/octet-stream']);
  const src='data:'+mime+';base64,'+bytes.toString('base64');
  return {digest, content:h('message',h(tag,tag==='img' ? {src,alt:name} : {src,name}))};
}
