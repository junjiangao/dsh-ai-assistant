import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

const MAX_FRAME=8192;
const unknown=()=>new Error('Rust handover checkpoint was not acknowledged');

/**
 * An inherited stdio pipe to the fixed CLI for the instance. No invocation
 * by the production online path yet. Rust owns the lock and the on-disk
 * transition. A lost ACK terminally poisons this adapter: never resend a
 * phase, dial a replacement owner, or switch to a Node file writer.
 *
 * @param {{binary:string,home:string,timeoutMs?:number}} params
 */
export function openRustHandoverCheckpoint({binary,home,timeoutMs=10000}) {
  if (!isAbsolute(binary) || !isAbsolute(home) || !Number.isSafeInteger(timeoutMs) ||
      timeoutMs<1 || timeoutMs>120000) throw new Error('Invalid Rust handover checkpoint configuration');
  const child=spawn(binary,['__native-handover','--home',home],{stdio:['pipe','pipe','ignore'],shell:false});
  let resolvedExit=(/** @type {boolean} */ _clean)=>{};
  const exit=new Promise(resolve=>{resolvedExit=resolve;});
  const pipe=connectRustHandoverCheckpoint({incoming:child.stdout,outgoing:child.stdin,timeoutMs});
  let childFailed=false;
  child.once('error',()=>{
    childFailed=true;
    pipe.disconnect();
    if (!child.pid) resolvedExit(false);
  });
  child.once('close',(code,signal)=>{
    const complete=pipe.disconnect();
    resolvedExit(!childFailed && code===0 && signal===null && complete);
  });
  return {
    write:pipe.write,
    async close() {
      child.stdin.end();
      let timer;
      try {
        const expired=new Promise(resolve=>{timer=setTimeout(()=>resolve(false),timeoutMs);});
        if (await Promise.race([exit,expired])!==true) throw unknown();
      } finally {clearTimeout(timer);}
    }
  };
}

/**
 * Bind inherited private streams to an already locked Rust owner. No
 * process launch, second lock, path or install instruction in this API.
 * @param {{incoming:import('node:stream').Readable,outgoing:import('node:stream').Writable,timeoutMs?:number}} params
 */
export function connectRustHandoverCheckpoint({incoming,outgoing,timeoutMs=10000}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>120000) throw unknown();
  let closed=false, failed=false, started=false, buffer='';
  /** @type {{phase:string,staged:boolean,timer:NodeJS.Timeout,resolve:(value:any)=>void,reject:(error:Error)=>void}|undefined} */
  let pending;

  // Rejecting an outstanding write clears pending. Keep the failure latched
  // so a later EOF or zero exit status cannot turn that rejection into success.
  function disconnect() {
    if (closed) return !failed;
    closed=true;
    if (pending || buffer) failed=true;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(unknown());
      pending=undefined;
    }
    outgoing.end();
    return !failed;
  }
  function poison() {
    failed=true;
    disconnect();
  }

  outgoing.on('error',poison);
  incoming.on('error',poison);
  incoming.setEncoding('utf8');
  incoming.on('data',(/** @type {string} */ text)=>{
    if (closed) return;
    buffer+=text;
    if (Buffer.byteLength(buffer)>MAX_FRAME) return poison();
    const boundary=buffer.indexOf('\n');
    if (boundary<0) return;
    if (!pending || boundary!==buffer.length-1) return poison();
    let reply;
    try {reply=JSON.parse(buffer.slice(0,boundary));}
    catch {return poison();}
    buffer='';
    if (reply?.phase!==pending.phase || (!pending.staged &&
        (reply.ok!==true || Object.keys(reply).length!==2))) return poison();
    const completed=pending;
    pending=undefined;
    clearTimeout(completed.timer);
    completed.resolve(completed.staged ? reply : undefined);
  });
  incoming.once('end',disconnect);
  incoming.once('close',()=>{if (!closed) poison();});

  // The same decoder owns the whole exchange. A staged offer may be
  // consumed only as the first frame and never substitutes for an ACK.
  /** @param {string} phase @param {string} [data] */
  function receive(phase,data) {
    if (closed || pending || (started && data===undefined)) throw unknown();
    started=true;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(poison,timeoutMs).unref();
      pending={phase,staged:data===undefined,resolve,reject,timer};
      if (data!==undefined) outgoing.write(data,error=>{if(error)poison();});
    });
  }
  return {
    async staged() {return receive('staged');},
    /** @param {{phase:string,schema:1}} record */
    async write(record) {
      if (record?.schema!==1 || !/^[a-z-]+$/u.test(record.phase)) throw unknown();
      const data=JSON.stringify(record)+'\n';
      if (Buffer.byteLength(data)>MAX_FRAME) throw unknown();
      await receive(record.phase,data);
    },
    disconnect
  };
}
