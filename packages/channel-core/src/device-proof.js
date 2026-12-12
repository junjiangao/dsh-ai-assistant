import { randomBytes, randomUUID, verify, X509Certificate } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomicSync } from './json-store.js';

/** @typedef {{channel:string, account:string, userId:string, chatId:string, threadId?:string}} DeviceScope */
/** @typedef {DeviceScope & {connectionId:string,chatType:'private'|'group'}} DeviceRegistration */
/** @typedef {'submit'|'read'|'pair'} DeviceAction */
/** @typedef {{instanceId:string, pairingId:string, action:DeviceAction, nonce:string, expiresAt:number}} DeviceChallenge */
/** @typedef {{pairingId:string,nonce:string,signature:string}} DeviceProof */
/** @typedef {{id:string, instanceId:string, scope:DeviceRegistration, pem:string, challenge:DeviceChallenge, approvedAt?:number}} RecordRow */

const uid = () => randomBytes(32).toString('base64url');
/** @param {unknown} id @returns {id is string} */
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(id);
/** @param {unknown} value @returns {value is string} */
const field = value => typeof value === 'string' && !!value.trim() && value.length <= 256;
/** @param {DeviceScope} s @param {Partial<DeviceScope>} route */
function matches(s, route) {
  return route?.channel === s.channel && route.account === s.account && route.chatId === s.chatId &&
    route.threadId === s.threadId && (route.userId === undefined || route.userId === s.userId);
}
/** @param {DeviceScope} scope */
function scopeOf({channel,account,userId,chatId,threadId}) {
  if (![channel,account,userId,chatId].every(field) || (threadId !== undefined && !field(threadId)))
    throw Error('设备配对必须指定完整的账号和会话');
  return {channel,account,userId,chatId,...(threadId === undefined ? {} : {threadId})};
}

/**
 * P-256/SHA-256 signatures use DER encoding. Only these fields are supported by the companion protocol.
 * The client signs the event it intends to submit, never a payload suggested by the server.
 * @param {DeviceChallenge} challenge
 * @param {DeviceScope & {text?:string,callbackData?:string,cursor?:string|null,fingerprint?:string,connectionId?:string,chatType?:string}} event
 */
export function deviceSigningBytes(challenge, event) {
  const {instanceId,pairingId,action,nonce,expiresAt} = challenge;
  const {channel,account,userId,chatId,threadId} = scopeOf(event);
  const payload = action === 'submit' ? (Object.hasOwn(event,'callbackData') ? 'callbackData' : 'text') :
    action === 'read' ? 'cursor' : 'fingerprint';
  const value = event[payload];
  const registration = action === 'pair' ? ['connectionId','chatType'] : [];
  if ((payload === 'cursor' ? value != null && typeof value !== 'string' : typeof value !== 'string' || !value) ||
      Object.keys(event).some(k => !['channel','account','userId','chatId','threadId',...registration,payload].includes(k)))
    throw Error('不支持的设备请求');
  return Buffer.from(JSON.stringify(['dsh-device-v1',instanceId,pairingId,action,nonce,expiresAt,
    channel,account,userId,chatId,threadId ?? null,...(action === 'pair' ? [event.connectionId,event.chatType] : []),payload,value ?? null]));
}

/**
 * A dedicated, operator-pinned direct issuer is required. Its sole purpose is to
 * certify hardware-bound device keys AFTER checking vendor/device attestation.
 * The OS public roots, Web login keys, and client-supplied issuers are never used.
 * This component does not perform vendor-specific hardware attestation itself.
 * @param {string} dir @param {string} pem
 */
function credential(dir, pem) {
  const issuer = new X509Certificate(privateFile(dir,'hardware-issuer.pem'));
  const cert = new X509Certificate(pem);
  const now = Date.now();
  if (!issuer.ca || cert.ca || !cert.checkIssued(issuer) || !cert.verify(issuer.publicKey) ||
      !cert.keyUsage?.includes('1.3.6.1.5.5.7.3.2') || cert.publicKey.asymmetricKeyType !== 'ec' ||
      cert.publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
      ![issuer,cert].every(c => c.validFromDate.getTime() <= now && now < c.validToDate.getTime()))
    throw Error('未能验证设备凭据或专用签发方');
  return cert;
}

/** @param {string} home */
const directory = home => join(home,'devices');
/** @param {string} dir */
function checkDirectory(dir) {
  const folder = lstatSync(dir);
  if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o077))
    throw Error('设备登记目录必须由当前用户独占');
}
/** @param {string} dir @param {string} name */
function privateFile(dir,name) {
  const path = join(dir,name);
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.uid !== process.getuid?.() || (entry.mode & 0o077))
    throw Error('设备登记文件必须由当前用户独占');
  return readFileSync(path,'utf8');
}
/** @param {string} dir @param {string} id */
function recordPath(dir,id) {
  if (!validId(id)) throw Error('设备配对编号无效');
  return join(dir, id + '.json');
}
/** @param {string} dir @param {string} id @returns {RecordRow} */
function record(dir,id) {
  checkDirectory(dir);
  if (!validId(id)) throw Error('设备配对编号无效');
  const row = JSON.parse(privateFile(dir,id+'.json'));
  if (row.id !== id || !field(row.instanceId) || row.instanceId !== privateFile(dir,'instance-id').trim())
    throw Error('配对不属于当前实例');
  return row;
}

/**
 * Administrative methods for the local CLI only. Never register these on a
 * channel, remote or device RPC. Each pairing has its own immutable identity;
 * revocation takes precedence, including over a concurrent approval.
 * @param {{home:string}} options
 */
export function deviceAdministration({home}) {
  const dir = directory(home);
  mkdirSync(dir,{recursive:true,mode:0o700});
  checkDirectory(dir);
  return {
    /** Pin one dedicated attestation issuer out of band on a new installation.
     * @param {string} issuerPem */
    initialize(issuerPem) {
      const issuer=new X509Certificate(issuerPem);
      if (!issuer.ca) throw Error('需要独立的设备证明签发机构证书');
      const instanceId=randomUUID();
      writeFileSync(join(dir,'hardware-issuer.pem'),issuer.toString(),{mode:0o600,flag:'wx'});
      writeFileSync(join(dir,'instance-id'),instanceId,{mode:0o600,flag:'wx'});
      return {instanceId,issuerFingerprint:issuer.fingerprint256};
    },
    /** @param {DeviceRegistration} route @param {string} certificate */
    begin(route,certificate) {
      const cert = credential(dir,certificate);
      if (!field(route.connectionId)) throw Error('请明确指定应用或机器人连接身份');
      /** @type {DeviceRegistration} */
      const scope = {...scopeOf(route),connectionId:route.connectionId,chatType:route.chatType === 'private' ? 'private' : 'group'};
      const id = uid();
      const instanceId = privateFile(dir,'instance-id').trim();
      if (!field(instanceId)) throw Error('请先初始化设备实例');
      /** @type {DeviceChallenge} */
      const challenge = {instanceId,pairingId:id,action:'pair',nonce:uid(),expiresAt:Date.now()+300000};
      writeJsonAtomicSync(recordPath(dir,id),{id,scope,instanceId,pem:cert.toString(),challenge});
      return {challenge,event:{...scope,fingerprint:cert.fingerprint256}};
    },
    /** Approve only after the operator has compared the route and certificate fingerprint.
     * @param {string} id @param {string} signature */
    approve(id,signature) {
      const row = record(dir,id);
      const cert = credential(dir,row.pem);
      if (row.approvedAt || retired(dir,id) || row.challenge.expiresAt <= Date.now() ||
          !verify('sha256', deviceSigningBytes(row.challenge,{...row.scope,fingerprint:cert.fingerprint256}),
            cert.publicKey,Buffer.from(signature,'base64url'))) throw Error('设备配对未完成');
      const epoch = Date.now();
      writeJsonAtomicSync(recordPath(dir,id),{...row,approvedAt:epoch});
      return {id,epoch,...row.scope};
    },
    /** @param {string} id */
    revoke(id) {
      record(dir,id);
      writeJsonAtomicSync(join(dir,id+'.revoked'),{revokedAt:Date.now()});
    },
    list() {
      return readdirSync(dir).filter(file => file.endsWith('.json') && validId(file.slice(0,-5))).map(file => {
        const row = record(dir,file.slice(0,-5));
        const status = retired(dir,row.id) ? 'revoked' : !row.approvedAt ?
          (row.challenge.expiresAt <= Date.now() ? 'expired' : 'pending') : 'approved';
        return {id:row.id, ...row.scope, fingerprint:new X509Certificate(row.pem).fingerprint256,status};
      });
    }
  };
}
/** Missing marker is the only non-revoked state. @param {string} dir @param {string} id */
function retired(dir,id) {
  return lstatSync(join(dir,id+'.revoked'),{throwIfNoEntry:false}) !== undefined;
}

/**
 * Worker-local nonce state is intentionally lost on restart/handoff. Accept
 * only independently enrolled, currently valid credentials, never an event flag.
 * @param {{home:string,instanceId?:string}} options
 */
export function createDeviceProofStore({home,instanceId}) {
  const dir = directory(home);
  /** @type {Map<string,DeviceChallenge>} */
  const pending = new Map();
  /** @param {string} id */
  function current(id) {
    try {
      const row = record(dir,id);
      if (!row.approvedAt || !field(row.scope.connectionId) || !['group','private'].includes(row.scope.chatType) || retired(dir,id) || (instanceId !== undefined && row.instanceId !== instanceId)) return;
      return {scope:row.scope,instanceId:row.instanceId,epoch:row.approvedAt,cert:credential(dir,row.pem)};
    } catch { return; } // Missing, corrupt, inaccessible or no longer trusted.
  }
  return {
    /** Revalidate a durable binding for internal routing, never a new submission.
     * @param {string} id */
    lookup(id) {
      const row = current(id);
      if (row) return Object.freeze({id,epoch:row.epoch,...row.scope});
    },
    /** @param {string} id @param {string} action */
    challenge(id,action) {
      if (action !== 'submit' && action !== 'read') return;
      const row = current(id);
      if (!row) return;
      const now = Date.now();
      for (const [nonce,item] of pending) if (item.expiresAt <= now) pending.delete(nonce);
      if (pending.size >= 512) return;
      const item = Object.freeze({instanceId:row.instanceId,pairingId:id,action,nonce:uid(),expiresAt:now+60000});
      pending.set(item.nonce,item);
      return item;
    },
    /** @param {DeviceScope & {text?:string,callbackData?:string,cursor?:string|null}} event @param {DeviceProof} proof @param {string} [action] */
    verify(event,proof,action='submit') {
      const challenge = pending.get(proof?.nonce);
      if (!challenge || challenge.action !== action || challenge.pairingId !== proof.pairingId) return;
      pending.delete(challenge.nonce);
      const row = current(proof.pairingId);
      if (!row || challenge.expiresAt <= Date.now() || challenge.instanceId !== row.instanceId ||
          event?.userId !== row.scope.userId || !matches(row.scope,event)) return;
      try {
        if (!verify('sha256',deviceSigningBytes(challenge,event),row.cert.publicKey,Buffer.from(proof.signature,'base64url'))) return;
        return Object.freeze({id:challenge.pairingId,epoch:row.epoch,nonce:challenge.nonce,...row.scope});
      } catch { return; }
    },
    /** @param {{id:string,epoch:number,chatType?:string}} binding @param {Partial<DeviceScope> & {connectionId:string}} route */
    active(binding,route) {
      const row = current(binding?.id);
      return !!row && row.epoch === binding.epoch && row.scope.connectionId === route.connectionId &&
        (binding.chatType === undefined || row.scope.chatType === binding.chatType) && matches(row.scope,route);
    }
  };
}
