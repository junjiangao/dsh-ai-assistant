import { randomUUID, createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { handover } from './native-handover.mjs';
import { connectRustHandoverCheckpoint } from './rust-handover-checkpoint.mjs';

/**
 * @typedef {import('./native-handover.mjs').Supervisor} Supervisor
 * @typedef {import('./native-handover.mjs').Ingress} Ingress
 * @typedef {{incoming:import('node:stream').Readable,outgoing:import('node:stream').Writable,
 *   ingress:Ingress,timeoutMs?:number}} ControlPipe
 * @typedef {{assistant:string,build:string,dsh:string,entrySha256?:string,module:string,prepareModule?:string}} Artifact
 */

// Exclusion is by live object, not by a generation string or a path from
// the peer. A lost checkpoint permanently retires this control capability.
const reserved=new WeakSet(), consumed=new WeakSet();
/** @type {WeakMap<Supervisor,Set<string>>} */
const admitted=new WeakMap();

/** @param {unknown} condition @returns {asserts condition} */
function check(condition) {
  if (!condition) throw Error('resident control unavailable');
}

/** @param {string} file */
function digest(file) {
  check(realpathSync(file)===file && lstatSync(file).isFile());
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const release=/^release:v[0-9][0-9A-Za-z.+-]{0,79}@sha256:([0-9a-f]{64})$/u;

/** The sidecar is a local copy of Rust's measured release identity, not
 * authority to select a build. It must match the inherited offer, the two
 * installed files and the independently measured worker. No manifest path
 * is used to locate an executable. A stock Profile lacks this image.
 * @param {string} root */
export function readResidentRelease(root) {
  const sidecar=join(root,'resident-release.json'), manifest=join(root,'package.json');
  const info=lstatSync(sidecar);
  check(realpathSync(sidecar)===sidecar && info.isFile() && !(info.mode & 0o222) && info.size<=1024 &&
    realpathSync(manifest)===manifest && lstatSync(manifest).isFile());
  const record=JSON.parse(readFileSync(sidecar,'utf8'));
  const {assistant}=record;
  const dsh=JSON.parse(readFileSync(manifest,'utf8')).dependencies?.['@deepseek-ai/dsh-im-bundle'];
  check(typeof assistant==='string' && release.test(assistant) && typeof dsh==='string' && dsh);
  const image={assistant,dsh,build:digest(join(root,'host.mjs')),entrySha256:digest(join(root,'entry.mjs'))};
  check(isDeepStrictEqual(record,{schema:1,...image}));
  return image;
}

/** The measured Git or paired Release layout only. No module, argv, install instructions or
 * access settings from the control stream. The resident has registered
 * exactly one current module; only Rust can promote the probed directory.
 * @param {any} frame @param {string} directory @param {Artifact[]} modules
 * @param {Awaited<ReturnType<Supervisor['owner']>>} owner */
function resolveStage(frame,directory,modules,owner) {
  const home=dirname(directory);
  const run=lstatSync(directory,{bigint:true});
  check(run.isDirectory() && directory===join(home,'run') && realpathSync(directory)===directory);
  const active=join(home,'profiles/assistant/entry.mjs');
  check(modules.length===1 && modules[0].module===active && !modules[0].prepareModule);
  const {assistant,build,dsh,entrySha256}=modules[0];
  const old={assistant,build,dsh,entrySha256};
  const {stage,next}=frame;
  check(owner?.writer && !owner.held && owner.assistant===assistant && owner.dsh===dsh &&
    owner.build===build && owner.entrySha256===entrySha256);
  check(typeof stage==='string' && /^[1-9][0-9]{0,9}-[1-9][0-9]{0,38}$/u.test(stage));
  const commit=/^commit:(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
  check(typeof next?.assistant==='string' && assistant!==next.assistant);
  const previous=release.exec(assistant), staged=release.exec(next.assistant);
  check((previous && staged && previous[1]!==staged[1]) ||
    (commit.test(assistant) && commit.test(next.assistant)));
  const candidate={assistant:next.assistant,build,dsh,entrySha256:next.entrySha256};
  check(isDeepStrictEqual(frame,{
    schema:1,phase:'staged',stage,old,next:candidate,
    run:{dev:String(run.dev),ino:String(run.ino)},writer:{...owner.writer,generation:owner.generation},
  }));
  const ready=join(home,'assistant-releases',stage,'ready/entry.mjs');
  if (previous) {
    check('hostSha256' in owner && owner.hostSha256===build &&
      isDeepStrictEqual(readResidentRelease(dirname(active)),old) &&
      isDeepStrictEqual(readResidentRelease(dirname(ready)),candidate));
  } else {
    for (const entry of [active,ready]) {
      check(!lstatSync(join(dirname(entry),'resident-release.json'),{throwIfNoEntry:false}));
      check(digest(join(dirname(entry),'host.mjs'))===build);
    }
    check(digest(active)===entrySha256 && digest(ready)===candidate.entrySha256);
  }
  return {
    stage,from:{...old,generation:owner.generation},to:{...candidate,generation:randomUUID()},
    artifact:{...candidate,module:active,prepareModule:ready}
  };
}

/** Called by an existing supervisor, never by a CLI option or network
 * listener. Accept one private pipe from the already locked Rust owner.
 * Returning does NOT close the resident, the physical clients or workers.
 * The inherited descriptors are the trust boundary, not an IPC discovery
 * mechanism. The owner additionally checks the kernel lease at each phase.
 * @param {{supervisor:Supervisor,directory:string,modules:Artifact[]}} local
 * @param {ControlPipe} pipe
 */
export async function connectResidentControl({supervisor,directory,modules},{incoming,outgoing,ingress,timeoutMs}) {
  const blocked={status:'blocked'};
  const unknown={status:'reconciliation-required'};
  if (!incoming || !outgoing || consumed.has(incoming) || consumed.has(outgoing)) return blocked;
  consumed.add(incoming);
  consumed.add(outgoing);
  let checkpoint;
  try {checkpoint=connectRustHandoverCheckpoint({incoming,outgoing,timeoutMs});}
  catch {outgoing.end();return blocked;}
  if (!ingress || reserved.has(supervisor) || reserved.has(ingress)) {
    checkpoint.disconnect();
    return blocked;
  }
  reserved.add(supervisor);
  reserved.add(ingress);
  let uncertain=false, registered=false;
  try {
    const state=ingress.snapshot();
    check(state.generation && !state.paused && !state.fenced && state.online && !state.uncertain &&
      state.payloadMode===undefined && ingress.belongsTo(dirname(directory)));
    const frame=await checkpoint.staged();
    const owner=await supervisor.owner();
    check(owner?.generation===state.generation && !incoming.readableEnded && !outgoing.destroyed);
    const {stage,from,to,artifact}=resolveStage(frame,directory,modules,owner);
    const used=admitted.get(supervisor) ?? new Set();
    check(!used.has(stage));
    used.add(stage);
    admitted.set(supervisor,used);
    // No speculative launch until the running owner, the queued transport
    // and both local images agree. Keep the previous module for restoration.
    modules.push(artifact);
    registered=uncertain=true;
    const result=await handover({ingress,supervisor,from,to,checkpoint});
    if (result.status==='reconciliation-required') return result;
    if (!checkpoint.disconnect() || !['activated','restored','retained','blocked'].includes(result.status)) return unknown;
    if (result.status==='activated') {
      const {prepareModule,...active}=artifact;
      modules[0]=active;
    }
    uncertain=false;
    return result;
  } catch {return uncertain ? unknown : blocked;}
  finally {
    checkpoint.disconnect();
    if (uncertain) modules.length=0; // never start another owner from an ambiguous plan
    else {
      if (registered) modules.pop();
      reserved.delete(supervisor);
      reserved.delete(ingress);
    }
  }
}
