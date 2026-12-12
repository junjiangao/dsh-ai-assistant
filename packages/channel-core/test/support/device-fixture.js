// Unit-only direct issuer and device credentials. This does not attest real hardware.
import { execFileSync } from 'node:child_process';
import { sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deviceAdministration, deviceSigningBytes } from '../../src/device-proof.js';

/** Create one approved mock credential using a test-only CA in a disposable test home. */
export function pairedDevice(home,route) {
  const dir = join(home,'devices');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const ca = join(dir,'hardware-issuer.pem');
  const openssl = (...args) => execFileSync('openssl',args,{stdio:['ignore','pipe','pipe'],cwd:dir});
  if (!existsSync(ca)) {
    const issuer=openssl('req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1',
      '-subj','/CN=Test-only dedicated issuer','-addext','basicConstraints=critical,CA:TRUE',
      '-addext','keyUsage=critical,keyCertSign,cRLSign','-keyout','fixture-ca.key');
    deviceAdministration({home}).initialize(issuer.toString());
  }
  const temp=mkdtempSync(join(dir,'credential-'));
  try {
    const csr=join(temp,'leaf.csr'), key=join(temp,'leaf.key'), ext=join(temp,'leaf.ext');
    writeFileSync(ext,'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n');
    openssl('req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-subj','/CN=Test device','-keyout',key,'-out',csr);
    const pem=openssl('x509','-req','-in',csr,'-CA',ca,'-CAkey','fixture-ca.key','-days','1','-extfile',ext).toString();
    const privateKey=readFileSync(key);
    const admin=deviceAdministration({home});
    const {challenge,event}=admin.begin({connectionId:'test-connection',chatType:'private',...route},pem);
    const signBytes = bytes => sign('sha256',bytes,privateKey);
    const signProof = (c,input) => ({pairingId:c.pairingId,nonce:c.nonce,
      signature:signBytes(deviceSigningBytes(c,input)).toString('base64url')});
    const binding=admin.approve(challenge.pairingId,signProof(challenge,event).signature);
    return {...binding,certificate:pem,instanceId:challenge.instanceId,sign:signProof,signBytes,revoke:()=>admin.revoke(binding.id)};
  } finally { rmSync(temp,{recursive:true,force:true}); }
}
