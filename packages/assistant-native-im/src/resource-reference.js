import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

/**
 * An adapter may reopen stable platform media IDs after a connector restart.
 * Seal the ID in the DSH internal route; no raw platform locator in the IM
 * record, lookup table, or model input. No cross-bot or expired references.
 * This is not a substitute for DSH IM admission or attachment policy.
 * @param {string} secret @param {string} identity @param {()=>number} [now]
 */
export function resourceReferences(secret, identity, now = Date.now) {
  const key=createHmac('sha256',secret).update('dsh-native-media:1:'+identity).digest();
  const aad=Buffer.from(identity);
  const max=7*86_400_000;
  return {
    /** @param {string} id */
    seal(id) {
      if (!id || Buffer.byteLength(id)>1024 || /[\u0000-\u001f]/u.test(id)) return;
      const iv=randomBytes(12);
      const cipher=createCipheriv('aes-256-gcm',key,iv);
      cipher.setAAD(aad);
      const body=Buffer.concat([cipher.update(JSON.stringify([now()+max,id]),'utf8'),cipher.final()]);
      return 'r1.'+Buffer.concat([iv,cipher.getAuthTag(),body]).toString('base64url');
    },
    /** @param {string} label */
    open(label) {
      if (typeof label!=='string' || label.length>1580 || !/^r1\.[A-Za-z0-9_-]+$/u.test(label)) return;
      try {
        const decoded=Buffer.from(label.slice(3),'base64url');
        if(decoded.length<=28)return;
        const dec=createDecipheriv('aes-256-gcm',key,decoded.subarray(0,12));
        dec.setAAD(aad);
        dec.setAuthTag(decoded.subarray(12,28));
        const [until,id]=JSON.parse(Buffer.concat([dec.update(decoded.subarray(28)),dec.final()]).toString('utf8'));
        if(Number.isSafeInteger(until) && until>now() && typeof id==='string' && id.length>0)return id;
      } catch { return; }
    }
  };
}
