import { createServer, request } from 'node:http';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

const MAX = 4 * 1024 * 1024;
/** JSON control only. Files stay on the private shared disk, never inline media content.
 * @param {import('node:http').IncomingMessage} input */
async function read(input) {
  let size = 0;
  const chunks = [];
  for await (const chunk of input) {
    size += chunk.length;
    if (size > MAX) throw Error('入口控制消息过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** @param {string} path */
export function checkSocketPath(path) {
  if (!isAbsolute(path) || Buffer.byteLength(path) > 103) throw Error('需要绝对路径的私有 Unix socket（最长 103 字节）');
  return path;
}

/** Keep the platform rejection code separate from the gateway error code.
 * Never serialize an adapter's whole error (it may carry request metadata).
 * @param {any} error */
export function gatewayFailure(error) {
  return {ok:false,error:error?.message || '入口请求失败',published:error?.published,code:error?.code,
    telegramCode:Number.isInteger(error?.telegramCode) ? error.telegramCode : undefined,
    retryAfterMs:Number.isFinite(error?.retryAfterMs) ? error.retryAfterMs : undefined};
}

/** @param {any} reply */
export function gatewayValue(reply) {
  if (!reply.ok) throw Object.assign(Error(reply.error || '入口调用失败'),{
    published:reply.published,code:reply.code,telegramCode:reply.telegramCode,retryAfterMs:reply.retryAfterMs
  });
  return reply.value;
}

/** @param {string} path */
export function createGatewayClient(path) {
  checkSocketPath(path);
  /** @param {Record<string,any>} message @returns {Promise<any>} */
  return function rpc(message) {
    return new Promise((resolve, reject) => {
      const req = request({socketPath:path,method:'POST',path:'/rpc',agent:false}, async res => {
        try {
          resolve(gatewayValue(await read(res)));
        } catch (error) { reject(error); }
      });
      req.on('error', error => reject(Object.assign(error,{published:'unknown'})));
      req.setTimeout(90000,()=>req.destroy(Error('入口请求超时；结果未知')));
      req.end(JSON.stringify(message));
    });
  };
}

/** Must be called with the per-instance gateway lock already owned.
 * @param {string} path @param {(req:any)=>Promise<any>} handle */
export async function listenGateway(path,handle) {
  checkSocketPath(path);
  const dir=dirname(path);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const parent=lstatSync(dir);
  if (!parent.isDirectory() || (parent.mode & 0o077)!==0 || parent.uid!==process.getuid?.()) throw Error('Unix socket 所在目录必须私有（0700）且归当前用户');
  try {
    const old=lstatSync(path);
    if(!old.isSocket() || old.uid!==parent.uid) throw Error('Unix socket 位置已被其它文件占用');
    // A different data home may have explicitly selected this same socket.
    let alive=true;
    try { await createGatewayClient(path)({op:'status'}); } catch(error) {
      const code=/** @type {any} */(error).code; if (code==='ECONNREFUSED'||code==='ENOENT') alive=false;
    }
    if(alive)throw Error('Unix socket 已在使用');
    unlinkSync(path);
  } catch(error) {if(/** @type {any} */(error).code!=='ENOENT')throw error;}
  const server=createServer(async(req,res)=>{
    if(req.method!=='POST'||req.url!=='/rpc'){res.writeHead(404).end();return;}
    try {
      const value=await handle(await read(req));
      res.end(JSON.stringify({ok:true,value:value??null}));
    } catch(failure) {
      res.end(JSON.stringify(gatewayFailure(failure)));
    }
  });
  await new Promise((resolve,reject)=>{
    server.once('error',reject);server.listen(path,()=>{server.off('error',reject);resolve(undefined);});
  });
  chmodSync(path,0o600);
  return ()=>new Promise((resolve,reject)=>{server.close(error=>error?reject(error):resolve(undefined));});
}
