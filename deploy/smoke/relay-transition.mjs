// Installed CLI helper. The only I/O is local HTTP over the gateway's Unix
// socket. No platform requests, user messages, tokens or Profile are needed.
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [step, encoded, waitSeconds, servicePid] = process.argv.slice(1);
const plan = JSON.parse(encoded);
const { socket, generation, fenceId } = plan;
if (!isAbsolute(socket)) throw Error('网关 socket 必须为绝对路径');
function rpc(body) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method: 'POST', path: '/rpc',
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(2500) }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        text += chunk;
        if (text.length > 131072) req.destroy(Error('网关响应过大'));
      }).on('error', reject).on('end', () => {
        try {
          const out = JSON.parse(text);
          if (res.statusCode !== 200 || out.ok !== true) throw Error('网关拒绝操作: ' + body.op);
          resolve(out.value);
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
    req.end(JSON.stringify(body));
  });
}
function routes(state) {
  if (state?.version !== 1 || !Array.isArray(state.channels) || !state.channels.every(x => typeof x.configured === 'boolean')) return;
  const rows = state.channels.filter(x => x.configured);
  if (!rows.length || rows.some(x => x.ready !== true || !x.id || !x.account || typeof x.id !== 'string' || typeof x.account !== 'string')) return;
  const keys = rows.map(x => JSON.stringify([x.id,x.account])).sort();
  return new Set(keys).size === keys.length ? keys : undefined;
}
const acceptsDevice = s => !plan.deviceRequired || s.deviceRequired === true;
const attached = s => acceptsDevice(s) && s.workerReady === true && typeof s.generation === 'string' && !!s.generation && Number.isSafeInteger(s.workerPid) && s.workerPid > 0 && Number.isSafeInteger(s.gatewayPid) && s.gatewayPid > 0 && s.gatewayPid !== s.workerPid;
const matches = s => JSON.stringify(routes(s)) === JSON.stringify(plan.routes) && attached(s)
  && (!Number(servicePid) || s.workerPid === Number(servicePid));
const status = () => rpc({ op:'status' });
async function wait(test, label) {
  const end = Date.now() + Number(waitSeconds) * 1000;
  do {
    const s = await status();
    if (test(s)) return s;
    if (Date.now() >= end) throw Error(label);
    await sleep(200);
  } while (true);
}
try {
  let s = await status();
  if (step === 'snapshot') {
    const readyRoutes = routes(s);
    const refusal = !acceptsDevice(s) ? 'gateway_device_required'
      : !attached(s) || s.workerActive !== true ? 'worker_inactive'
      : !readyRoutes ? 'accounts_not_ready'
      : s.fenced !== false || s.quarantined !== 0 ? 'handover_pending' : null;
    console.log(JSON.stringify(refusal ? { refusal }
      : { socket, deviceRequired:s.deviceRequired===true, generation:s.generation, routes:readyRoutes, fenceId:randomUUID() }));
  } else if (step === 'check-device') {
    // Recovery may run in a new process, against an independently installed gateway.
    if (s.deviceRequired !== true) throw Error('独立入口不支持设备配对，已保留恢复点');
  } else if (step === 'drain') {
    if (!matches(s) || s.generation !== generation || s.workerActive !== true || s.fenced !== false || s.quarantined !== 0)
      throw Error('在用 worker/入口已变化，未停服');
    await rpc({op:'fence', generation, fenceId});
    await wait(x => matches(x) && x.generation === generation && x.fenceId === fenceId && x.fenced === true &&
      x.workerDrained === true && x.inFlight === 0 && x.quarantined === 0, '旧 worker 尚未排空，未停服');
  } else if (step === 'candidate') {
    await wait(x => matches(x) && x.generation !== generation && x.fenceId === fenceId &&
      x.fenced === true && x.quarantined === 0, '候选 worker 未在原网关上取得全部入口');
  } else if (step === 'resume' || step === 'cancel') {
    // Before checkpoint a lost fence response is ambiguous. Compare its ID;
    // never remove another operator's fence. A lost resume response is idempotent.
    if (s.fenced === false) {
      // A preceding resume may already have crossed the durable boundary.
    } else {
      if (s.fenceId !== fenceId) throw Error('网关栅栏已变化，保留恢复点');
      s = await wait(x => x.fenceId === fenceId && (step === 'cancel'
        ? attached(x) && (x.generation === generation || Number(servicePid) > 0 && matches(x))
        : matches(x) && x.quarantined === 0), '等待 worker 重新接手全部入口超时');
      await rpc({op:'resume', generation:s.generation, fenceId});
    }
    if (step === 'resume') {
      // Standby ready does not prove that ledger reconciliation after resume
      // finished. Leave committed/recovered journal for retry if it never does.
      await wait(x => matches(x) && x.fenced === false && x.workerActive === true && x.quarantined === 0,
        '入口已放行但 worker 尚未完成业务恢复，保留事务等待核验');
    }
  } else if (step === 'disarm') {
    if (s.fenced) {
      if (s.fenceId !== fenceId) throw Error('网关栅栏已变化，保留恢复点');
      await rpc({op:'disarm',fenceId});
    }
  } else throw Error('未知交接步骤');
} catch (e) {
  console.error('消息通道升级：' + e.message);
  process.exitCode = 1;
}
