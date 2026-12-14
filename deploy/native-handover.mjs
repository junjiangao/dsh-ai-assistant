import { closeSync, existsSync, openSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readBaseline } from './upgrade-lib.mjs';
import { fsyncDir, writeJsonAtomicSync } from '../packages/assistant-runtime/src/state-files.js';

/** The gate belongs to the supervisor, NOT to an IM command handler. DSH
 * supplies the observations (Connector, IM, agents), not the exclusive host
 * barrier below. Deliberately no default implementation or executable CLI.
 * @typedef {ReturnType<typeof import('../packages/assistant-native-im/src/resident-ingress.js').createResidentIngress>} Ingress
 * @typedef {{owner:Deployment|null,held:boolean|null,connectorHeld:boolean|null,paused:boolean,generation:string|null,drained:boolean,
 *   uncertain:number,online:boolean,fenced:boolean,writer:WriterProof|null,entrySha256?:string,probeSha256?:string}} CheckpointProof
 * @typedef {{schema:1,phase:string,old:Deployment,next:Deployment,restore:Deployment,proof?:CheckpointProof}} CheckpointRecord
 * @typedef {{write:(record:CheckpointRecord)=>Promise<void>}} Checkpoint
 * @typedef {{generation:string,assistant:string,dsh:string,build:string}} Deployment
 * @typedef {{pid:number,dev:string,ino:string,nonce:string}} WriterProof
 * @typedef {Deployment & {ctx:any,held:boolean,connectorHeld:boolean,barrier:boolean,revision:(id:string)=>string,rosterComparison?:(id:string)=>string|undefined,writer?:WriterProof|null,entrySha256?:string}} Owner
 * @typedef {{
 *   owner:()=>Owner|null|Promise<Owner|null>,
 *   prepare:(target:Deployment)=>Promise<Deployment & {isolated:boolean,ready:boolean,barrier:boolean,connectorHeld:boolean,externalTransport:boolean,eventReceipts:boolean,entrySha256?:string}>,
 *   fence:(generation:string)=>Promise<boolean>,
 *   waitIdle?:(generation:string,timeoutMs:number)=>Promise<boolean>,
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
function inventory({ctx,revision,barrier,held,connectorHeld,rosterComparison},link,requireOnline=false) {
  const connector = ctx.imConnector;
  const bots = connector.list().filter((/** @type {any} */ b)=>b.enabled);
  const state = ctx.im.status();
  const count = link.accounts.length;
  requireProof(barrier === true && typeof held === 'boolean' && connectorHeld === held &&
    typeof ctx.im.getReceivedEvent === 'function' &&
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
    if (rosterComparison !== undefined) {
      const digest=rosterComparison(row.id);
      requireProof(typeof digest==='string' && /^[0-9a-f]{64}$/u.test(digest));
      return {bot,source,version,digest};
    }
    // In-process fixture only: no control channel to minimize.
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
 * @param {()=>Promise<boolean>} observe @param {number} ms */
async function waitIdle(observe,ms) {
  let timer;
  try {
    const observed = Promise.resolve().then(observe);
    const deadline = new Promise(resolve=>{timer=setTimeout(()=>resolve(false),ms);});
    return await Promise.race([observed,deadline]);
  } finally {clearTimeout(timer);}
}

/** One attempt in an ALREADY LOCKED Rust transaction. The caller must
 * supply a settled supervisor operation, not a timeout racing a live writer.
 * null means positively no owner; unavailable ownership must throw.
 * When supplied, the checkpoint belongs to the process holding the Rust
 * UpgradeLock. A local journal path is only for the offline coordinator
 * fixture. Never fall back to the local writer if the lock owner disconnects.
 * @param {{ingress:Ingress,supervisor?:Supervisor,journal?:string,checkpoint?:Checkpoint,
 *   from:Deployment,to:Deployment,idleTimeoutMs?:number}} input */
export async function handover({ingress,supervisor:host,journal,checkpoint,from,to,idleTimeoutMs=30000}) {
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
  if ((typeof journal === 'string') === (typeof checkpoint?.write === 'function')) return blocked;
  const file = journal && join(journal,'native-handover.json');
  if (file && existsSync(file)) return blocked;
  const restore = Object.freeze({...old,generation:randomUUID()});
  /** @type {string|undefined} */
  let probeSha256;
  /** @param {string} phase @returns {CheckpointRecord} */
  const record = phase => ({schema:1,phase,old,next,restore});
  /** @param {string} phase @param {Owner|null} [owner] */
  async function mark(phase,owner) {
    const value=record(phase);
    if (checkpoint) {
      if (phase !== 'reconciliation-required') {
        requireProof(owner !== undefined);
        const {paused,generation,drained,uncertain,online,fenced}=ingress.snapshot();
        value.proof={owner:owner===null?null:onlyIdentity(owner),held:owner?.held??null,connectorHeld:owner?.connectorHeld??null,
          paused,generation,drained,uncertain,online,fenced,writer:owner?.writer??null,
          ...(owner?.entrySha256?{entrySha256:owner.entrySha256}:{}),
          ...(phase==='pausing' && probeSha256?{probeSha256}:{})};
      }
      await checkpoint.write(value);
    } else if (file) {
      if (phase==='pausing') closeSync(openSync(file,'wx',0o600));
      writeJsonAtomicSync(file,value);
    }
  }
  /** @param {string} status @param {Owner} owner */
  async function finish(status,owner) {
    if (checkpoint) {
      await mark(status,owner);
      return;
    }
    requireProof(file && journal);
    // Offline fixture audit is a handover checkpoint, not an upgrade-result
    // or an instruction to replay anything.
    writeJsonAtomicSync(join(journal,'..','native-handover-last.json'),record(status));
    unlinkSync(file);
    fsyncDir(journal);
    try {rmdirSync(journal);fsyncDir(join(journal,'..'));} catch { /* Rust owns a nonempty journal. */ }
  }
  /** @type {ReturnType<typeof inventory>} */
  let initial;
  let submitted=false;
  try {
    const live = await host.owner(), state = ingress.snapshot();
    requireProof(live && same(live,old) && live.held === false && !state.paused &&
      state.payloadMode === undefined && state.generation === old.generation);
    initial = inventory(live,state);
    // A private, disposable candidate probe; no production context, chat,
    // accounts, credential references or store are passed here.
    const proof = await host.prepare(next);
    requireProof(proof?.ready === true && proof.isolated === true && proof.barrier === true &&
      proof.connectorHeld === true && proof.externalTransport === true && proof.eventReceipts === true && same(proof,next));
    probeSha256=proof.entrySha256;
    const current = await host.owner(), link = ingress.snapshot();
    requireProof(current && same(current,old) && current.held === false && !link.paused &&
      link.generation === old.generation && isDeepStrictEqual(initial,inventory(current,link)));
    submitted=true;
    await mark('pausing',current);
  } catch {
    // The owner may already have fsynced its first marker. No transport
    // operation has run, so leave the old owner live but never infer no-op
    // from a missing acknowledgement or retry with another controller.
    return submitted ? {status:'reconciliation-required',fenced:false,checkpoint:false} : blocked;
  }

  /** Check authoritatively observed ownership against the current transport
   * state. A real supervisor may return a detached IPC snapshot, not a
   * live object that updates when another worker reports Satori status.
   * @param {Deployment} target @param {boolean} held @param {string|null} generation */
  async function check(target,held,generation=old.generation) {
    const live = await /** @type {Supervisor} */ (host).owner();
    const state = ingress.snapshot();
    requireProof(live && same(live,target) && live.held === held && state.paused &&
      state.generation === generation && isDeepStrictEqual(initial,inventory(live,state)));
    return live;
  }

  // Issuing open() (not asking for a status acknowledgement) is the last
  // point after which safe automatic rollback cannot be proved.
  let exposed = false;
  /** @param {Deployment} target @param {string} status @param {string|null} fromGeneration */
  async function resume(target,status,fromGeneration=old.generation) {
    const supervisor = /** @type {Supervisor} */ (host);
    const held = (await supervisor.owner())?.held;
    requireProof(typeof held === 'boolean');
    const live = await check(target,held,fromGeneration);
    if (target !== old) requireProof(held && quiet(live) && ingress.snapshot().drained);
    await mark('resuming-'+status,live);
    await ingress.resumeVerified(target.generation,async()=>{
      // Re-read in the worker after the physical adapter notifications;
      // status observed before this callback can be stale across IPC.
      const beforeOpen = await supervisor.owner();
      const mounted = ingress.snapshot();
      requireProof(beforeOpen && same(beforeOpen,target) && beforeOpen.held === held &&
        mounted.generation === target.generation && !mounted.paused && mounted.fenced &&
        isDeepStrictEqual(initial,inventory(beforeOpen,mounted,true)) &&
        (target === old || quiet(beforeOpen)));
      if (held) {
        // If the checkpoint ACK is lost it is not safe to assume it was
        // never committed and re-enter the candidate release path.
        exposed = true;
        await mark('opening-'+status,beforeOpen);
        const opening=await supervisor.owner(), openingLink=ingress.snapshot();
        requireProof(opening && same(opening,target) && opening.held === true &&
          openingLink.generation === target.generation && !openingLink.paused && openingLink.fenced &&
          isDeepStrictEqual(initial,inventory(opening,openingLink,true)));
        requireProof(await supervisor.open(target.generation) === true);
      }
      const opened = await supervisor.owner();
      const state = ingress.snapshot();
      requireProof(opened && same(opened,target) && opened.held === false &&
        state.generation === target.generation && !state.paused && state.fenced &&
        isDeepStrictEqual(initial,inventory(opened,state,true)));
      exposed = true;
      return true;
    });
    const active = await supervisor.owner(), link = ingress.snapshot();
    requireProof(active && same(active,target) && active.held === false &&
      link.generation === target.generation && !link.paused && !link.fenced && isDeepStrictEqual(initial,inventory(active,link)));
    if (target !== old) ingress.detach(old.generation);
    await finish(status,active);
    return {status,generation:active.generation,assistant:active.assistant};
  }

  let released = false, pendingTransfer = false;
  try {
    ingress.pause(old.generation);
    await ingress.waitAccepted(old.generation);
    await mark('fencing',await check(old,false));
    pendingTransfer = true;
    const fenced = await host.fence(old.generation);
    pendingTransfer = false;
    requireProof(fenced === true);
    const before = (await check(old,true)).ctx.agents.list();
    requireProof(await waitIdle(async()=>host.waitIdle
      ? await host.waitIdle(old.generation,idleTimeoutMs)
      : await Promise.all(before.map((/** @type {any} */ agent)=>agent.whenIdle())).then(()=>true),idleTimeoutMs) === true);
    const receipt = await host.settle(old.generation);
    requireProof(receipt?.settled === true && receipt.generation === old.generation && quiet(await check(old,true)));
    await ingress.drain(old.generation);
    const settledOwner=await check(old,true);
    requireProof(ingress.snapshot().drained && quiet(settledOwner));
    await mark('releasing',settledOwner);
    pendingTransfer = true;
    const stopped = await host.release(old.generation);
    pendingTransfer = false;
    requireProof(stopped === true && await host.owner() === null);
    released = true;
    await mark('claiming',null);
    pendingTransfer = true;
    const claimed = await host.claim(next);
    pendingTransfer = false;
    requireProof(claimed === true);
    return await resume(next,'activated');
  } catch {
    try {
      const state = ingress.snapshot();
      requireProof(!pendingTransfer && !exposed && state.paused && state.online && state.uncertain === 0 &&
        (state.generation === old.generation || (released && state.generation === next.generation)));
      if (!released) return await resume(old,'retained');
      // A worker can have reported some adapters online and still be held.
      // After definitive release of this candidate, restore the old
      // artifact under a fresh generation. Never do this after open().
      const candidate = await host.owner();
      requireProof(state.fenced && state.drained);
      if (candidate !== null) {
        requireProof(same(candidate,next) && candidate.held === true && quiet(candidate));
        await mark('releasing-candidate',candidate);
        requireProof(await host.release(next.generation) === true);
      }
      requireProof(await host.owner() === null && ingress.snapshot().drained);
      ingress.detach(next.generation);
      const priorTransport = ingress.snapshot().generation;
      requireProof(priorTransport === old.generation || priorTransport === null);
      await mark('restoring',null);
      requireProof(await host.claim(restore) === true);
      return await resume(restore,'restored',priorTransport);
    } catch {
      // Neither hand over twice nor replay a possibly delivered message.
      let fenced = false, saved = false;
      try {
        const owner = ingress.snapshot().generation;
        if (owner) ingress.fence(owner);
        const link = ingress.snapshot();
        fenced = link.paused && link.fenced;
      } catch { /* the owner remains unknown */ }
      try {await mark('reconciliation-required');saved=true;} catch { /* keep the prior durable checkpoint */ }
      return {status:'reconciliation-required',fenced,checkpoint:saved};
    }
  }
}
