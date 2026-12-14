import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Prototype budget, not a change to the direct adapters' limits. Leave room
// for base64 expansion and the envelope inside a 256 KiB IPC record.
const maxMedia=128*1024;
const maxItems=10;
const refuse=()=>Object.assign(Error('Unsupported resident media'),{published:'no'});
const kind=(/** @type {any} */ value)=>['img','file','audio','video'].includes(value);
const name=(/** @type {any} */ value)=>typeof value==='string' && value.length>0 &&
  value!=='.' && value!=='..' && !/[\\/:?\u0000-\u001f\u007f]/u.test(value) && Buffer.byteLength(value)<=200;
const mime=(/** @type {any} */ value)=>typeof value==='string' && value.length<=128 &&
  /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu.test(value);

/** Validate before SQLite commit and again on dequeue, including a queue
 * left by an earlier resident. Never persist a WeCom in-memory reference
 * in this trial. Discord locators must agree with the enclosing message.
 * @param {string} bot @param {any} frame */
export function verifyAttachments(bot,frame) {
  if (frame.attachments===undefined) return;
  if (!Array.isArray(frame.attachments) || frame.attachments.length>maxItems) throw refuse();
  for (const item of frame.attachments) {
    const id=item?.id;
    if (typeof id!=='string' || !kind(item.kind) || (item.name!==undefined && !name(item.name)) ||
        (item.mime!==undefined && !mime(item.mime))) throw refuse();
    if (bot.startsWith('telegram:') && /^[A-Za-z0-9_-]{1,1024}$/u.test(id)) continue;
    if (bot.startsWith('discord:') && /^[1-9]\d{0,19}(?:\.[1-9]\d{0,19}){2}$/u.test(id) &&
        id.startsWith(frame.chat?.id+'.'+frame.id+'.')) continue;
    throw refuse();
  }
}

/** @param {any} value @param {number} [budget] */
export function encodeBytes(value,budget=maxMedia) {
  if (!(value instanceof Uint8Array) || !value.byteLength || value.byteLength>budget) throw refuse();
  return Buffer.from(value).toString('base64');
}

/** @param {any} value @param {number} [budget] */
export function decodeBytes(value,budget=maxMedia) {
  if (typeof value!=='string' || !value || value.length>4*Math.ceil(budget/3)) throw refuse();
  const bytes=Buffer.from(value,'base64');
  if (!bytes.length || bytes.length>budget || bytes.toString('base64')!==value) throw refuse();
  return bytes;
}

/** Project only Satori-prepared bytes, filename, type and TG album
 * captions. No file locators, URL fetches or arbitrary upload options.
 * @param {string} bot @param {any} input @param {boolean} decode */
export function transferMedia(bot,input,decode) {
  const {file,album}=input;
  if (album!==undefined && (file!==undefined || !bot.startsWith('telegram:') ||
      !Array.isArray(album) || album.length<2 || album.length>maxItems || input.text)) throw refuse();
  let remaining=maxMedia;
  /** @param {any} item */
  function transfer(item) {
    if (!kind(item?.kind) || !name(item.name) ||
        Object.keys(item).some(k=>!['kind','name','bytes','caption'].includes(k)) ||
        (album && (!['img','video'].includes(item.kind) || item.kind!==album[0].kind)) ||
        (item.caption!==undefined && (!album || typeof item.caption!=='string' || item.caption.length>1024))) throw refuse();
    const bytes=decode ? decodeBytes(item.bytes,remaining) : encodeBytes(item.bytes,remaining);
    remaining-=decode ? bytes.length : item.bytes.byteLength;
    return {kind:item.kind,name:item.name,bytes,...(item.caption ? {caption:item.caption} : {})};
  }
  return album ? {album:album.map(transfer)} : {file:transfer(file)};
}

/** Only the resident chooses the private directory and local path. Keep
 * creation, platform publication and cleanup inside the same drain fence.
 * @param {any} input @param {(prepared:any)=>Promise<any>} publish */
export async function stageMedia(input,publish) {
  const dir=await mkdtemp(join(tmpdir(),'dsh-im-resident-')).catch(()=>{throw refuse();});
  try {
    const files=[];
    for (const {bytes,name,kind,caption} of input.album ?? [input.file]) {
      const path=join(dir,String(files.length));
      await writeFile(path,bytes,{mode:0o600,flag:'wx'}).catch(()=>{throw refuse();});
      files.push({path,name,kind,...(caption ? {caption} : {})});
    }
    return await publish({text:input.text,...(input.quote===undefined ? {} : {quote:input.quote}),
      ...(input.album ? {album:files} : {file:files[0]})});
  } finally {await rm(dir,{recursive:true,force:true}).catch(()=>{});}
}

/** Telegram supplies bytes; Discord returns a streaming Response. Only the
 * bounded body and media type cross the pipe, never headers or signed URLs.
 * @param {any} result */
export async function readMedia(result) {
  if (result===undefined) return;
  let body=result.body,type=result.mime;
  if (result instanceof Response) {
    const length=result.headers.get('content-length');
    if (!result.ok || !body || (length!==null && Number(length)>maxMedia)) {
      await result.body?.cancel().catch(()=>{});
      throw refuse();
    }
    type=result.headers.get('content-type')?.split(';')[0].trim();
    const reader=body.getReader(), bytes=Buffer.alloc(maxMedia);
    let size=0;
    try {
      for (;;) {
        const {done,value}=await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array) || !value.byteLength || value.byteLength>maxMedia-size) throw refuse();
        bytes.set(value,size);
        size+=value.byteLength;
      }
    } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
    body=bytes.subarray(0,size);
  }
  return {bytes:encodeBytes(body),mime:mime(type) ? type : 'application/octet-stream'};
}
