import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isBuiltin, registerHooks } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { serialize, deserialize } from 'node:v8';
import { connectResidentControl, readResidentRelease } from './native-control.mjs';
import { fsyncDir } from '../packages/assistant-runtime/src/state-files.js';

/** Cooperative writer exclusion for the offline handover candidate. A trusted
 * bootstrap must open ALL host storage only in this process, behind this gate,
 * start held, and positively close its stores. Not a lock on arbitrary DSH
 * processes, a sandbox for untrusted code, or a verifier of release artifacts.
 * @typedef {{assistant:string,dsh:string,build:string,entrySha256?:string}} Artifact
 * @typedef {Artifact & {generation:string}} Target
 * @typedef {import('node:child_process').ChildProcess} Child
 */
function unknown() {return Error('native writer proof unavailable');}
/** @param {unknown} ok @returns {asserts ok} */
function check(ok) {if (!ok) throw unknown();}

/** FD 4 is an inherited private control pipe. The normal Node IPC slot is
 * reserved exclusively for the resident transport. One call at a time. No
 * logs, message bodies, credentials or worker exceptions in control replies.
 * @param {import('node:stream').Duplex} stream */
function control(stream) {
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  const reader=lines[Symbol.asyncIterator]();
  stream.on('error',()=>lines.close());
  return {
    /** @param {any} value */
    send(value) {
      const message=serialize(value).toString('base64');
      check(message.length<=1024*1024);
      return new Promise((resolve,reject)=>stream.write(message+'\n',e=>e?reject(unknown()):resolve(true)));
    },
    async read() {
      const line=await reader.next();
      check(!line.done && line.value.length<=1024*1024);
      return deserialize(Buffer.from(line.value,'base64'));
    }
  };
}

/** A held session/IM gate does not, by itself, prevent an operator
 * from editing the Connector roster. Read both instead of mirroring one.
 * @param {any} host @param {boolean} held */
function hostGates(host,held) {
  check(host.barrier===true && typeof held==='boolean' && host.held===held && host.connectorHeld===held);
}

/** Sort object keys, not arrays. Preserve undefined as distinct from a missing
 * property or null. Only data from the native account/source config is expected.
 * @param {any} value @returns {any} */
function comparisonValue(value,depth=0) {
  check(depth<=32);
  if (value==null || ['string','number','boolean'].includes(typeof value)) return value;
  if (Array.isArray(value)) return value.map(item=>comparisonValue(item,depth+1));
  check(typeof value==='object' && [Object.prototype,null].includes(Object.getPrototypeOf(value)));
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,comparisonValue(value[key],depth+1)]));
}

/** Only the observations used by native-handover. Never marshal an entire
 * service context, agent, inbox, or connector (which can include credentials).
 * @param {any} host @param {string} rosterKey */
function snapshot(host,rosterKey) {
  const {im,imConnector,agents}=host.ctx;
  check(typeof im.getReceivedEvent==='function');
  const held=host.held;
  hostGates(host,held);
  const {sources,bots,pendingMessages,pendingDeliveries}=im.status();
  const view={
    held,connectorHeld:held,barrier:true,status:{
      sources:sources.map((/** @type {any} */ {id,bot,dispatch})=>({id,bot,dispatch:Boolean(dispatch)})),
      bots:bots.map((/** @type {any} */ {id,platform,status})=>({id,platform,status})),pendingMessages,pendingDeliveries,
    },
    connectors:imConnector.list().filter((/** @type {any} */ b)=>b.enabled).map(
      (/** @type {any} */ {id,satoriId,platform,externalTransport,access,options})=>{
        const {kind,status}=imConnector.state(id);
        const source=sources.find((/** @type {any} */ s)=>s.id==='im-connector:'+id && s.bot===satoriId);
        const comparison=createHmac('sha256',rosterKey).update(serialize(comparisonValue({source,access,options}))).digest('hex');
        return {row:{id,satoriId,platform,externalTransport,enabled:true},
          run:{kind,status},revision:host.revision(id),comparison};
      }),
    agents:agents.list().map((/** @type {any} */ {status,inbox})=>({status,
      inbox:{nextTurn:{length:inbox.nextTurn.length},nextStep:{length:inbox.nextStep.length}}}))
  };
  hostGates(host,held);
  return view;
}

/** @param {any} host @param {number} ms */
async function idle(host,ms) {
  let timer;
  try {
    const done=Promise.all(host.ctx.agents.list().map((/** @type {any} */ a)=>a.whenIdle())).then(()=>true);
    return await Promise.race([done,new Promise(resolve=>{timer=setTimeout(()=>resolve(false),ms);})]);
  } finally {clearTimeout(timer);}
}

/** Acquire before importing even the bootstrap. Keep the transaction alive
 * until process exit, not just until the host close hook resolves. */
async function worker() {
  const socket=new Socket({fd:4,readable:true,writable:true});
  const channel=control(socket);
  const {mode,module,generation,measure,release,rosterKey}=await channel.read();
  check(mode==='prepare' || mode==='claim');
  check(typeof rosterKey==='string' && /^[0-9a-f]{64}$/u.test(rosterKey));
  const directory=process.cwd();
  const lock=new DatabaseSync(join(directory,'native-writer.sqlite'));
  lock.exec('BEGIN EXCLUSIVE');
  // Hold the lease while finalizers or other open handles delay exit, and
  // let the real process exit code reach the parent (no forced success).
  process.once('exit',()=>{if (!lock.isTransaction) process.exitCode=1;});
  /** @param {object} receipt */
  async function finish(receipt) {
    await channel.send(receipt);
    socket.end();
    if (process.connected) process.disconnect?.();
  }
  // Git measures only the bootstrap. The optional Release candidate
  // is narrower: exactly two measured ESM modules plus Node builtins.
  // A third module needs its own loading evidence, not a manifest claim.
  // This checks cooperative trusted images, not a sandbox for code.
  const entry=pathToFileURL(realpathSync(module)).href;
  const common=new URL('./host.mjs',entry).href;
  if (release) {
    check(module===join(dirname(module),'entry.mjs') && measure);
    const image=readResidentRelease(dirname(module));
    check(image.entrySha256===measure && image.assistant===release.assistant && image.build===release.build &&
      image.dsh===release.dsh);
  }
  /** @type {string|undefined} */
  let entrySha256;
  /** @type {string|undefined} */
  let hostSha256;
  const hooks=measure && registerHooks({
    resolve(specifier,context,nextResolve) {
      const resolved=nextResolve(specifier,context);
      if (release) check(resolved.url===entry || resolved.url===common || isBuiltin(resolved.url));
      return resolved;
    },
    load(url,context,nextLoad) {
      const loaded=nextLoad(url,context);
      if (url===entry || (release && url===common)) {
        check(loaded.format==='module' && loaded.source!=null);
        const source=loaded.source;
        const bytes=typeof source==='string'?source:ArrayBuffer.isView(source)?
          new Uint8Array(source.buffer,source.byteOffset,source.byteLength):new Uint8Array(source);
        const hash=createHash('sha256').update(bytes).digest('hex');
        if (url===entry) {check(hash===measure);entrySha256=hash;}
        else {check(hash===release.build);hostSha256=hash;}
      }
      return loaded;
    },
  });
  const {boot}=await import(entry).finally(()=>{if (hooks && !release) hooks.deregister();});
  check((!measure || entrySha256) && (!release || hostSha256));
  const host=await boot({mode,directory,generation});
  hostGates(host,true);
  const identity=()=>({assistant:host.assistant,dsh:host.dsh,build:host.build,generation,
    ...(measure?{entrySha256}:{}),...(release?{hostSha256}:{})});
  if (mode==='prepare') {
    check(host.externalTransport===true && typeof host.ctx.im.getReceivedEvent==='function' &&
      await host.probe()===true);
    hostGates(host,true);
    check(await host.close()===true);
    return finish({...identity(),isolated:true,ready:true,barrier:true,connectorHeld:true,
      externalTransport:true,eventReceipts:true});
  }
  let opened=false, settled=false;
  await channel.send({...identity(),...snapshot(host,rosterKey)});
  for (;;) {
    const {op,ms}=await channel.read();
    check(process.connected && lock.isTransaction);
    hostGates(host,host.held);
    let result=true;
    if (op==='open') {
      hostGates(host,true);
      check(await host.open()===true);
      hostGates(host,false);
      opened=true; settled=false;
    } else if (op==='fence') {
      check(host.held===false);
      result=await host.fence();
      check(typeof result==='boolean' && host.held===result);
    } else if (op==='waitIdle') {
      check(host.held===true);
      result=await idle(host,ms);
    } else if (op==='settle') {
      check(host.held===true);
      result=await host.settle();
      check(typeof result==='boolean' && host.held===true);
      settled=result;
    } else if (op==='release') {
      // A never-opened standby can be withdrawn before a normal drain.
      check(host.held===true && (settled || (!opened && await host.settle()===true)));
      const {status,agents}=snapshot(host,rosterKey);
      check(status.pendingMessages===0 && status.pendingDeliveries===0 &&
        agents.every((/** @type {any} */ a)=>a.status==='idle' &&
          a.inbox.nextTurn.length===0 && a.inbox.nextStep.length===0));
      hostGates(host,true);
      check(await host.close()===true && lock.isTransaction);
      return finish({...identity(),released:true});
    } else check(op==='owner');
    await channel.send({...identity(),...snapshot(host,rosterKey),result});
  }
}

if (process.argv[1]===import.meta.filename) {
  worker().catch(()=>process.exit(1));
}

/** @param {string} directory @param {'claim'|'prepare'} mode @param {string} module
 * @param {Target} target @param {number} timeoutMs @param {string} rosterKey */
function launch(directory,mode,module,target,timeoutMs,rosterKey) {
  const child=spawn(process.execPath,[import.meta.filename],{
    cwd:directory,env:{HOME:directory,TMPDIR:directory},
    stdio:['ignore','ignore','ignore',mode==='claim'?'ipc':'ignore','pipe']
  });
  const stopped=new Promise(resolve=>{
    child.on('error',()=>resolve(false));
    child.once('exit',(code,signal)=>resolve(code===0 && !signal));
  });
  const channel=control(/** @type {import('node:stream').Duplex} */ (child.stdio[4]));
  /** @param {string} op @param {number} [ms] */
  async function call(op,ms=0) {
    let timer;
    async function exchange() {
      const {generation,assistant,dsh,build}=target;
      const release=target.entrySha256 && assistant.startsWith('release:')?{assistant,dsh,build}:undefined;
      await channel.send(op==='boot'?{module,mode,generation,measure:target.entrySha256,release,rosterKey}:{op,ms});
      const value=await channel.read();
      check(value.generation===generation && value.assistant===assistant &&
        value.dsh===dsh && value.build===build && value.entrySha256===target.entrySha256 && value.hostSha256===release?.build);
      if (mode==='prepare' || op==='release') check(await stopped===true);
      else check(child.exitCode===null && child.signalCode===null && child.connected);
      return value;
    }
    try {
      return await Promise.race([exchange(),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(unknown()),timeoutMs+ms);
      })]);
    } finally {clearTimeout(timer);}
  }
  async function dispose() {
    if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
    await stopped;
  }
  return {child,call,dispose,target};
}

/** @param {string} file */
function inode(file) {
  const {dev,ino}=statSync(file,{bigint:true});
  return {dev:String(dev),ino:String(ino)};
}

/** Positive independent readback: an unlocked file is not a live lease;
 * arbitrary I/O failures are never evidence of either ownership or release.
 * @param {string} file */
function locked(file) {
  const db=new DatabaseSync(file);
  try {
    db.exec('BEGIN EXCLUSIVE; ROLLBACK');
    return false;
  } catch (e) {
    if (/** @type {any} */(e).errcode===5) return true; // SQLITE_BUSY
    throw e;
  } finally {db.close();}
}

/** The caller owns the transaction lock. Artifacts come only from its trusted
 * local allowlist. boot({mode,directory,generation}) returns native context,
 * revision(id), identity, barrier/held and independent native connectorHeld
 * getters, and positive probe (isolated)
 * or fence/settle/open (live) and close hooks. No fallback to direct login.
 * @param {{directory:string,artifacts:(Artifact & {module:string,prepareModule?:string})[],
 *   bind?:(generation:string,child:Child)=>void,timeoutMs?:number}} options */
export function createNativeSupervisor({directory,artifacts,bind,timeoutMs=30000}) {
  directory=realpathSync(directory);
  check(Number.isSafeInteger(timeoutMs) && timeoutMs>0 && timeoutMs<=300000);
  const modules=structuredClone(artifacts);
  // Compare across worker generations in this supervisor only. Never persist
  // this key or send config, source prompts, access lists or options back.
  const rosterKey=randomBytes(32).toString('hex');
  const file=join(directory,'native-writer.sqlite'), marker=join(directory,'native-writer.json');
  const seen=new Set();
  /** @type {(ReturnType<typeof launch> & {nonce:string,record:string,dev:string,ino:string})|undefined} */
  let live;
  let failed=false, closed=false, held=false, activated=false, settled=false;
  let tail=Promise.resolve();
  /** @template T @param {()=>Promise<T>} work */
  function serial(work) {
    const result=tail.then(()=>{check(!failed && !closed);return work();});
    tail=result.then(()=>{},()=>{});
    return result;
  }
  /** @param {Target} input */
  function artifact({generation,assistant,dsh,build},preparing=false) {
    check(/^[A-Za-z0-9_-]{1,80}$/u.test(generation) && !seen.has(generation));
    const found=modules.filter(m=>m.assistant===assistant && m.dsh===dsh && m.build===build);
    check(found.length===1 && isAbsolute(found[0].module));
    const {entrySha256,prepareModule}=found[0];
    check(entrySha256===undefined || /^[0-9a-f]{64}$/u.test(entrySha256));
    check(prepareModule===undefined || (entrySha256 && isAbsolute(prepareModule)));
    return {module:preparing && prepareModule?prepareModule:found[0].module,
      target:{generation,assistant,dsh,build,...(entrySha256?{entrySha256}:{})}};
  }
  function vacant() {
    check(!existsSync(marker) && !locked(file) && !existsSync(marker));
    return null;
  }
  /** @param {NonNullable<typeof live>} entry @param {boolean} held */
  function verify(entry,held) {
    const {dev,ino}=inode(file);
    check(dev===entry.dev && ino===entry.ino && readFileSync(marker,'utf8')===entry.record && locked(file)===held);
  }
  /** @param {string} generation @param {string} op @param {number} [ms] */
  async function invoke(generation,op,ms=0) {
    const entry=live;
    check(entry && entry.target.generation===generation);
    // Local sequencing errors must not terminate a running host. The child
    // independently verifies its real barrier and settlement at each edge.
    if (op==='open' || op==='settle' || op==='waitIdle') check(held);
    if (op==='fence') check(!held);
    if (op==='release') check(held && (!activated || settled));
    try {
      // The resident channel and control channel are distinct. A healthy
      // control pipe must not let an already disconnected standby open.
      check(entry.child.connected && entry.child.exitCode===null && entry.child.signalCode===null);
      if (op!=='boot') verify(entry,true);
      const view=await entry.call(op,ms);
      verify(entry,op!=='release');
      if (op==='boot') {held=true;activated=false;settled=false;}
      if (op==='open') {held=false;activated=true;settled=false;}
      if (op==='fence') held=view.result;
      if (op==='settle') settled=view.result;
      if (op!=='release') check(view.held===held && view.connectorHeld===held);
      return view;
    } catch {failed=true;throw unknown();}
  }
  const supervisor={
    /** @param {Target} input */
    prepare:input=>serial(async()=>{
      const {module,target}=artifact(input,true);
      const tmp=mkdtempSync(join(tmpdir(),'native-candidate-'));
      const probe=launch(tmp,'prepare',module,target,timeoutMs,rosterKey);
      try {return await probe.call('boot');}
      finally {await probe.dispose();rmSync(tmp,{recursive:true,force:true});}
    }),
    /** @param {Target} input */
    claim:input=>serial(async()=>{
      check(!live);
      const {module,target}=artifact(input);
      vacant();
      const {generation}=target, nonce=randomUUID();
      const record=JSON.stringify({schema:1,generation,nonce});
      writeFileSync(marker,record,{flag:'wx',mode:0o600,flush:true});
      fsyncDir(directory);
      try {
        seen.add(generation);
        const id=inode(file);
        live={...launch(directory,'claim',module,target,timeoutMs,rosterKey),nonce,record,...id};
        bind?.(generation,live.child);
        check((await invoke(generation,'boot')).held===true);
        return true;
      } catch {failed=true;throw unknown();}
    }),
    owner:()=>serial(async()=>{
      if (!live) return vacant();
      const {target,child,nonce,dev,ino}=live;
      const view=await invoke(target.generation,'owner');
      const byId=(/** @type {string} */ id)=>view.connectors.find((/** @type {any} */ c)=>c.row.id===id);
      check(child.pid);
      return {...target,...(view.hostSha256?{hostSha256:view.hostSha256}:{}),
        writer:{pid:child.pid,dev,ino,nonce},barrier:view.barrier,held:view.held,connectorHeld:view.connectorHeld,
        revision:(/** @type {string} */ id)=>byId(id)?.revision,
        rosterComparison:(/** @type {string} */ id)=>byId(id)?.comparison,
        ctx:{imConnector:{list:()=>view.connectors.map((/** @type {any} */ c)=>c.row),
          state:(/** @type {string} */ id)=>byId(id)?.run},
        // Presence is verified in the child; actual receipt reads belong to
        // the resident worker's native adapter, not this immutable snapshot.
        im:{status:()=>view.status,getReceivedEvent(){throw unknown();}},agents:{list:()=>view.agents}}};
    }),
    /** @param {string} generation */
    fence:generation=>serial(async()=>(await invoke(generation,'fence')).result),
    /** @param {string} generation @param {number} ms */
    waitIdle:(generation,ms)=>serial(async()=>{
      check(Number.isSafeInteger(ms) && ms>0 && ms<=300000);
      return (await invoke(generation,'waitIdle',ms)).result;
    }),
    /** @param {string} generation */
    settle:generation=>serial(async()=>({generation,settled:(await invoke(generation,'settle')).result})),
    /** @param {string} generation */
    open:generation=>serial(async()=>(await invoke(generation,'open')).result),
    /** @param {string} generation */
    release:generation=>serial(async()=>{
      check((await invoke(generation,'release')).released===true);
      unlinkSync(marker);
      fsyncDir(directory);
      live=undefined;
      return true;
    }),
    // Explicit offline teardown only. Never convert an interrupted worker
    // into a transferable lease or erase its durable reconciliation marker.
    async close() {
      closed=true;
      await tail;
      if (live) await live.dispose();
    }
  };
  // The resident supplies the already-open supervisor and its private
  // allowlist; the inherited control pipe cannot name a module or a home.
  return Object.assign(supervisor,{
    /** @param {import('./native-control.mjs').ControlPipe} pipe */
    async control(pipe) {
      return connectResidentControl({supervisor,modules,directory},pipe);
    },
  });
}
