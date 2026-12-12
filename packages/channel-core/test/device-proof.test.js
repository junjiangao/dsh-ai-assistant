import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDeviceProofStore,deviceAdministration } from '../src/device-proof.js';
import { pairedDevice } from './support/device-fixture.js';
import { createCompanion, createDeviceClient, signDeviceEnrollment, startDeviceIpc } from '../src/device-ipc.js';

const route={channel:'wecom',account:'org/app',userId:'member',chatId:'member'};
const activeRoute={...route,connectionId:'test-connection'};
function setup(t) {
  const home=mkdtempSync(join(tmpdir(),'device-test-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return {home,device:pairedDevice(home,route),store:createDeviceProofStore({home})};
}

test('approved device signs a message; a read uses its own fresh challenge', t=>{
  const {device,store}=setup(t);
  const request={...route,text:'整理项目进度'};
  const proof=device.sign(store.challenge(device.id,'submit'),request);
  const binding=store.verify(request,proof);
  assert.equal(binding.id,device.id);
  assert.equal(binding.nonce,proof.nonce);
  assert.equal(store.active(binding,activeRoute),true);
  assert.equal(store.verify(request,proof),undefined);
  const read={...route,cursor:'page-2'};
  assert.equal(store.verify(read,device.sign(store.challenge(device.id,'read'),read),'read').id,device.id);
});

test('device revocation survives restart; another enrollment under the same account is independent',t=>{
  const {home,device,store}=setup(t);
  const second=pairedDevice(home,route);
  const restarted=createDeviceProofStore({home});
  assert.equal(restarted.active(device,activeRoute),true);
  assert.equal(restarted.active(second,activeRoute),true);
  device.revoke();
  assert.equal(store.active(device,activeRoute),false);
  assert.equal(restarted.challenge(device.id,'read'),undefined);
  assert.equal(createDeviceProofStore({home}).active(device,activeRoute),false);
  assert.equal(store.active(second,activeRoute),true);
  assert.deepEqual(deviceAdministration({home}).list().map(row=>row.status).sort(),['approved','revoked']);
});

test('local CLI approves the exact independently reviewed scope; lookup observes revocation immediately',async t=>{
  const {home,device,store}=setup(t);
  const script=join(import.meta.dirname,'../src/device-admin.js');
  const cli=(args,input='')=>JSON.parse(execFileSync(process.execPath,[script,...args],{
    env:{...process.env,DSH_HOME:home},input,encoding:'utf8'
  }));
  const scope={...route,chatId:'group',threadId:'topic',chatType:'group',connectionId:'test-connection'};
  const certPath=join(home,'public.pem'), scopePath=join(home,'scope.json');
  writeFileSync(certPath,device.certificate);
  writeFileSync(scopePath,JSON.stringify(scope));
  const registration=cli(['begin',certPath,scopePath]);
  const id=registration.challenge.pairingId;
  assert.equal(store.lookup(id),undefined);
  assert.equal(cli(['list']).find(r=>r.id===id).status,'pending');
  const signature=await signDeviceEnrollment(registration,{
    instanceId:device.instanceId,certificate:device.certificate,scope,sign:device.signBytes
  });
  const binding=cli(['approve',id],signature);
  assert.deepEqual(store.lookup(id),binding);
  assert.equal(store.active(binding,scope),true);
  const button={...route,chatId:'group',threadId:'topic',callbackData:'confirm:order-1'};
  assert.equal(store.verify(button,device.sign(store.challenge(id,'submit'),button)).id,id);
  cli(['revoke',id]);
  assert.equal(store.lookup(id),undefined);
  assert.equal(store.active(binding,scope),false);
});

test('private companion IPC: submit and read with separate proofs',async t=>{
  const {home,device,store}=setup(t);
  const items=[];
  const close=startDeviceIpc({
    home,deviceChallenge:store.challenge,
    submitDevice(event,proof) {
      const binding=store.verify(event,proof);
      assert.equal(binding.id,device.id);
      items.push({id:'one',text:'完成'});
      return {accepted:true};
    },
    readDevice(event,proof) {
      assert.equal(store.verify(event,proof,'read').id,device.id);
      return {items,cursor:null};
    },
    logger:{warn(){}}
  });
  t.after(close);
  try { await close.ready; }
  catch (error) {
    if (error.code==='EPERM'||error.code==='EACCES') return t.skip('Unix socket 不可用：'+error.code);
    throw error;
  }
  const client=createDeviceClient({
    socketPath:join(home,'run','devices','companion.sock'),
    instanceId:device.instanceId,pairingId:device.id,sign:device.signBytes
  });
  assert.deepEqual(await client('submit',{...route,text:'整理项目进度'}),{accepted:true});
  assert.deepEqual(await client('read',route),{items:[{id:'one',text:'完成'}],cursor:null});
});

test('companion requests a separate challenge before each action (in-process transport)',async t=>{
  const {device,store}=setup(t);
  const operations=[];
  const client=createCompanion({
    instanceId:device.instanceId,pairingId:device.id,sign:device.signBytes,
    async rpc({op,pairingId,action,event,proof}) {
      operations.push(op);
      if (op==='challenge') return store.challenge(pairingId,action);
      return store.verify(event,proof,op);
    }
  });
  const receipt=await client('submit',{...route,text:'/permission'});
  const read=await client('read',{...route,cursor:null});
  assert.equal(receipt.id,device.id);
  assert.equal(read.id,device.id);
  assert.notEqual(receipt.nonce,read.nonce);
  assert.deepEqual(operations,['challenge','submit','challenge','read']);
});
