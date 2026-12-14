import { closeSync, existsSync, openSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readBaseline } from './upgrade-lib.mjs';
import { fsyncDir, writeJsonAtomicSync } from '../packages/assistant-runtime/src/state-files.js';

/** The gate belongs to the supervisor, NOT to an IM command handler. rc.1
 * supplies the observations (Connector, IM, agents), not the exclusive host
 * barrier below. Deliberately no default implementation or executable CLI.
 * @typedef {ReturnType<typeof import('../packages/assistant-native-im/src/resident-ingress.js').createResidentIngress>} Ingress
 * @typedef {{generation:string,assistant:string,dsh:string,build:string}} Deployment
 * @typedef {Deployment & {ctx:any,held:boolean,barrier:boolean,revision:(id:string)=>string}} Owner
 * @typedef {{
 *   owner:()=>Owner|null,
 *   prepare:(target:Deployment)=>Promise<Deployment & {isolated:boolean,ready:boolean,barrier:boolean,externalTransport:boolean,eventReceipts:boolean}>,
 *   fence:(generation:string)=>Promise<boolean>,
 *   settle:(generation:string)=>Promise<{generation:string,settled:boolean}>,
 *   release:(generation:string)=>Promise<boolean>,
 *   claim:(target:Deployment)=>Promise<boolean>,
 *   open:(generation:string)=>boolean|Promise<boolean>
 * }} Supervisor
 */

const identity = /^(?:commit:(?:[0-9a-f]{40}|[0-9a-f]{64})|release:v[0-9][0-9A-Za-z.+-]{0,79}@sha256:[0-9a-f]{64})$/u;

/** @param {unknown} condition @returns {asserts condition} */
function requireProof(condition) {
  if (!condition) throw new Error('native handover proof unavailable');
}

/** @param {Deployment|null} live @param {Deployment} expected */
function same(live,expected) {
  return live?.generation === expected.generation && live.assistant === expected.assistant && live.dsh === expected.dsh &&
    live.build === expected.build;
}

/** Compare the *entire* enabled Connector inventory, live resolved sources
 * and transport revisions. Changing only access does not restart an adapter.
 * Compare in memory; never persist account settings or admission policy.
 * @param {Owner} owner @param {ReturnType<Ingress['snapshot']>} link */
function inventory({ctx,revision,barrier,held},link,requireOnline=false) {
  const connector = ctx.imConnector;
  const bots = connector.list().filter((/** @type {any} */ b)=>b.enabled);
  const state = ctx.im.status();
  const count = link.accounts.length;
  requireProof(barrier === true && typeof ctx.im.getReceivedEvent === 'function' &&
    link.online && link.uncertain === 0 && count && bots.length === count &&
    state.sources.length === count && state.bots.length === count);
  return link.accounts.map(({bot,source,revision:version})=>{
    const row = bots.find((/** @type {any} */ b)=>b.satoriId === bot && 'im-connector:'+b.id === source);
    const rule = state.sources.find((/** @type {any} */ s)=>s.id === source && s.bot === bot);
    const mounted = state.bots.find((/** @type {any} */ b)=>b.id === bot);
    const run = row && connector.state(row.id);
    // im-core 5.0.1: a standby can still be CONNECT (2). It must report
    // ONLINE (1) after the resident generation's status notification.
    requireProof(row?.externalTransport === true && rule?.dispatch && run?.kind === 'running' &&
      run.status === mounted?.status && (run.status === 1 || (held && !requireOnline && run.status === 2)) &&
      row.platform === mounted.platform && bot.startsWith(row.platform+':') && revision(row.id) === version);
    return structuredClone({bot,source,version,rule,access:row.access,options:row.options});
  });
}

/** whenIdle includes maintenance (public status alone doesn't). A positive
 * host-wide fence and settlement are still required before storage release.
 * @param {Owner} owner */
function quiet(owner) {
  const {pendingMessages,pendingDeliveries} = owner.ctx.im.status();
  return pendingMessages === 0 && pendingDeliveries === 0 &&
    owner.ctx.agents.list().every((/** @type {any} */ a)=>a.status === 'idle' &&
      a.inbox.nextTurn.length === 0 && a.inbox.nextStep.length === 0);
}

/** Only race observation. Never cancel a turn, transfer ownership, or
 * restart an agent because a timer elapsed.
 * @param {any[]} agents @param {number} ms */
async function waitIdle(agents,ms) {
  let timer;
  try {
    const observed = Promise.all(agents.map(a=>a.whenIdle())).then(()=>true);
    const deadline = new Promise(resolve=>{timer=setTimeout(()=>resolve(false),ms);});
    return await Promise.race([observed,deadline]);
  } finally {clearTimeout(timer);}
}

/** One attempt in an ALREADY LOCKED Rust transaction. The caller must
 * supply a settled supervisor operation, not a timeout racing a live writer.
 * null means positively no owner; unavailable ownership must throw.
 * @param {{ingress:Ingress,supervisor?:Supervisor,journal:string,from:Deployment,to:Deployment,idleTimeoutMs?:number}} input */
export async function handover({ingress,supervisor:host,journal,from,to,idleTimeoutMs=30000}) {
  const blocked = {status:'blocked'};
  if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs<1 || idleTimeoutMs>300000) return blocked;
  if (!host || !['owner','prepare','fence','settle','release','claim','open'].every(k=>
    typeof /** @type {any} */(host)[k] === 'function')) return blocked;
  /** @param {Deployment} value */
  const onlyIdentity = ({generation,assistant,dsh,build})=>Object.freeze({generation,assistant,dsh,build});
  const old = onlyIdentity(from), next = onlyIdentity(to);
  if (![old.generation,next.generation].every(id=>typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/u.test(id)) ||
      next.generation === old.generation || !/^[0-9a-f]{64}$/u.test(old.build) || old.build !== next.build ||
      !identity.test(old.assistant) || !identity.test(next.assistant) || old.assistant === next.assistant ||
      old.dsh !== next.dsh || old.dsh !== readBaseline(join(import.meta.dirname,'gen-preset.mjs'))) return blocked;
  const file = join(journal,'native-handover.json');
  if (existsSync(file)) return blocked;
  const restore = Object.freeze({...old,generation:randomUUID()});
  /** @param {string} phase */
  const record = phase => ({schema:1,phase,old,next,restore});
  /** @param {string} phase */
  const mark = phase => writeJsonAtomicSync(file,record(phase));
  /** @param {string} status */
  function finish(status) {
    // The audit is a transport handover checkpoint, NOT an upgrade-result
    // or an instruction to replay anything. Never remove other Rust state.
    writeJsonAtomicSync(join(journal,'..','native-handover-last.json'),record(status));
    unlinkSync(file);
    fsyncDir(journal);
    try {rmdirSync(journal);fsyncDir(join(journal,'..'));} catch { /* Rust owns a nonempty journal. */ }
  }
  /** @type {ReturnType<typeof inventory>} */
  let initial;
  try {
    const live = host.owner(), state = ingress.snapshot();
    requireProof(live && same(live,old) && live.held === false && !state.paused &&
      state.payloadMode !== 'text-only' && state.generation === old.generation);
    initial = inventory(live,state);
    // A private, disposable candidate probe; no production context, chat,
    // accounts, credential references or store are passed here.
    const proof = await host.prepare(next);
    requireProof(proof?.ready === true && proof.isolated === true && proof.barrier === true &&
      proof.externalTransport === true && proof.eventReceipts === true && same(proof,next));
    const current = host.owner(), link = ingress.snapshot();
    requireProof(current && same(current,old) && current.held === false && !link.paused &&
      link.generation === old.generation && isDeepStrictEqual(initial,inventory(current,link)));
    closeSync(openSync(file,'wx',0o600)); // never overwrite an interrupted operation
    mark('pausing');
  } catch { return blocked; }

  /** @param {Deployment} target @param {boolean} held */
  function check(target,held) {
    const live = /** @type {Supervisor} */ (host).owner();
    const state = ingress.snapshot();
    requireProof(live && same(live,target) && live.held === held && state.paused &&
      state.generation === old.generation && isDeepStrictEqual(initial,inventory(live,state)));
    return live;
  }

  // resume() is the linearization point. Once the next owner was exposed,
  // even an ambiguous open() cannot authorize restarting the previous worker.
  let exposed = false;
  /** @param {Deployment} target @param {string} status */
  async function resume(target,status) {
    const supervisor = /** @type {Supervisor} */ (host);
    const held = supervisor.owner()?.held;
    requireProof(typeof held === 'boolean');
    const live = check(target,held);
    if (target !== old) requireProof(held && quiet(live) && ingress.snapshot().drained);
    mark('resuming-'+status);
    await ingress.resumeVerified(target.generation,async()=>{
      // ALL adapter acknowledgements are established,
      // but no held frame can have been forwarded yet.
      exposed = true;
      const mounted = ingress.snapshot();
      requireProof(mounted.generation === target.generation && !mounted.paused && mounted.fenced &&
        isDeepStrictEqual(initial,inventory(live,mounted,true)));
      if (held) requireProof(await supervisor.open(target.generation) === true);
      const opened = supervisor.owner();
      return !!opened && same(opened,target) && opened.held === false;
    });
    exposed = true;
    const active = supervisor.owner(), link = ingress.snapshot();
    requireProof(active && same(active,target) && active.held === false &&
      link.generation === target.generation && !link.paused && !link.fenced && isDeepStrictEqual(initial,inventory(active,link)));
    if (target !== old) ingress.detach(old.generation);
    finish(status);
    return {status,generation:active.generation,assistant:active.assistant};
  }

  let released = false, pendingTransfer = false;
  try {
    ingress.pause(old.generation);
    await ingress.waitAccepted(old.generation);
    check(old,false);
    mark('fencing');
    pendingTransfer = true;
    const fenced = await host.fence(old.generation);
    pendingTransfer = false;
    requireProof(fenced === true);
    const before = check(old,true).ctx.agents.list();
    requireProof(await waitIdle(before,idleTimeoutMs));
    const receipt = await host.settle(old.generation);
    requireProof(receipt?.settled === true && receipt.generation === old.generation && quiet(check(old,true)));
    await ingress.drain(old.generation);
    requireProof(ingress.snapshot().drained && quiet(check(old,true)));
    mark('releasing');
    pendingTransfer = true;
    const stopped = await host.release(old.generation);
    pendingTransfer = false;
    requireProof(stopped === true && host.owner() === null);
    released = true;
    mark('claiming');
    pendingTransfer = true;
    const claimed = await host.claim(next);
    pendingTransfer = false;
    requireProof(claimed === true);
    return await resume(next,'activated');
  } catch {
    try {
      const state = ingress.snapshot();
      requireProof(!pendingTransfer && !exposed && state.paused && state.generation === old.generation &&
        state.online && state.uncertain === 0);
      if (!released) return await resume(old,'retained');
      // The failed candidate must never have escaped its start barrier.
      const candidate = host.owner();
      if (candidate !== null) {
        requireProof(same(candidate,next) && candidate.held === true && quiet(candidate));
        requireProof(await host.release(next.generation) === true);
      }
      requireProof(host.owner() === null && ingress.snapshot().drained);
      ingress.detach(next.generation);
      mark('restoring');
      requireProof(await host.claim(restore) === true);
      return await resume(restore,'restored');
    } catch {
      // Neither hand over twice nor replay a possibly delivered message.
      let fenced = false, checkpoint = false;
      try {
        const owner = ingress.snapshot().generation;
        if (owner) ingress.fence(owner);
        const link = ingress.snapshot();
        fenced = link.paused && link.fenced;
      } catch { /* the owner remains unknown */ }
      try {mark('reconciliation-required');checkpoint=true;} catch { /* keep the prior durable checkpoint */ }
      return {status:'reconciliation-required',fenced,checkpoint};
    }
  }
}
