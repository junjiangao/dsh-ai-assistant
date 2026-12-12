import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { listenGateway, createGatewayClient } from './gateway-rpc.js';
import { deviceSigningBytes } from './device-proof.js';

/** @typedef {(bytes:Uint8Array)=>Promise<Uint8Array>|Uint8Array} DeviceSigner */

/**
 * Local private socket only. Do not expose registration, trust configuration or
 * revocation through this endpoint. Every read and submit needs its own proof.
 * @param {{home:string, deviceChallenge:(id:string,action:'read'|'submit')=>unknown,
 * submitDevice:(event:any,proof:any)=>unknown, readDevice:(event:any,proof:any)=>unknown,
 * logger:{warn:(message:string)=>void}}} options
 */
export function startDeviceIpc({home,deviceChallenge,submitDevice,readDevice,logger}) {
  let closed = false;
  const pending = listenGateway(join(home,'run','devices','companion.sock'),async message => {
    if (closed) throw Error('设备接口已停止');
    try {
      switch (message.op) {
        case 'challenge': return await deviceChallenge(message.pairingId,message.action);
        case 'submit': return await submitDevice(message.event,message.proof);
        case 'read': return await readDevice(message.event,message.proof);
      }
    } catch { /* Never echo underlying errors to the caller. */ }
    throw Error('设备请求不可用');
  });
  const listening = pending.catch(() => {
    logger.warn('配对设备本机接口不可用；请检查实例运行目录及 socket 状态，未降级为普通聊天授权。');
  });
  async function close() {
    if (closed) return;
    closed = true;
    const stop = await listening;
    if (stop) await stop();
  }
  return Object.assign(close,{ready:pending});
}

/**
 * Device-side only. Confirm the instance and scope separately, do not trust a
 * route, certificate or identity supplied by the service as the expected value.
 * @param {ReturnType<ReturnType<typeof import('./device-proof.js').deviceAdministration>['begin']>} registration
 * @param {{instanceId:string, certificate:string, scope:import('./device-proof.js').DeviceRegistration, sign:DeviceSigner}} expected
 */
export async function signDeviceEnrollment({challenge,event},{instanceId,certificate,scope,sign}) {
  const expected = {...scope,fingerprint:new X509Certificate(certificate).fingerprint256};
  const bytes = deviceSigningBytes(challenge,expected);
  if (challenge.action !== 'pair' || challenge.instanceId !== instanceId || challenge.expiresAt <= Date.now() ||
      !bytes.equals(deviceSigningBytes(challenge,event)))
    throw Error('设备配对请求已过期或与确认的实例、身份不符');
  return Buffer.from(await sign(bytes)).toString('base64url');
}

/**
 * A companion calls this with a device-side hardware key signer. The caller
 * must already know its approved instance and pairing, not learn them from IPC.
 * @param {{socketPath:string, instanceId:string, pairingId:string,
 * sign:DeviceSigner}} options
 */
export function createDeviceClient({socketPath,instanceId,pairingId,sign}) {
  return createCompanion({rpc:createGatewayClient(socketPath),instanceId,pairingId,sign});
}

/** Client-side signing is independent of the private transport.
 * @param {{rpc:(message:Record<string,any>)=>Promise<any>, instanceId:string, pairingId:string,
 * sign:DeviceSigner}} options
 */
export function createCompanion({rpc,instanceId,pairingId,sign}) {
  /** @param {'submit'|'read'} action @param {Parameters<typeof deviceSigningBytes>[1]} event */
  return async function request(action,event) {
    const input = Object.freeze({...event});
    const c = await rpc({op:'challenge',pairingId,action});
    if (!c || !['submit','read'].includes(action) || c.action !== action || c.instanceId !== instanceId ||
        c.pairingId !== pairingId || c.expiresAt <= Date.now())
      throw Error('设备未获准或请求已过期');
    const signature = Buffer.from(await sign(deviceSigningBytes(c,input))).toString('base64url');
    return rpc({op:action,event:input,proof:{pairingId,nonce:c.nonce,signature}});
  };
}
