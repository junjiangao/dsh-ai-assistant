import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createGateway} from '../src/gateway.js';
import {setImmediate as tick} from 'node:timers/promises';
async function eventually(check) {
  for (let i = 0; i < 20 && !check(); i++) await tick();
  assert.ok(check());
}

function harness(){
  const peers=[], dispatch=[],reports=[],discovery=[];const ctrl=new AbortController();
  const run=createGateway({token:'synthetic',applicationId:'101',random:()=>0.9,
    rest:async(method,path)=>{discovery.push([method,path]);return {url:'wss://gateway.discord.gg',session_start_limit:{remaining:100}};},
    socket:url=>{const sent=[];const peer={url,readyState:1,send:x=>sent.push(JSON.parse(x)),sent,close(){this.readyState=3;},
      event(frame){this.onmessage({data:JSON.stringify(frame)});}};peers.push(peer);return peer;},
    sleep:async()=>{}});
  const done=run(ctrl.signal,(type,data)=>dispatch.push([type,data]),(ready,state)=>reports.push([ready,state]));
  return {ctrl,peers,dispatch,reports,discovery,done};
}

test('Gateway: Identify → READY → heartbeat → reconnect/Resume with the last dispatch sequence', async()=>{
  const h=harness();try {
    await eventually(()=>h.peers.length===1);const p=h.peers[0];
    assert.equal(p.url,'wss://gateway.discord.gg/?v=10&encoding=json');
    p.event({op:10,d:{heartbeat_interval:45000}});
    assert.equal(p.sent[0].op,2);assert.equal(p.sent[0].d.intents,512|4096);
    p.event({op:0,t:'READY',s:2,d:{session_id:'s1',resume_gateway_url:'wss://gateway-us-east1-b.discord.gg',user:{id:'101'}}});
    p.event({op:0,t:'MESSAGE_CREATE',s:3,d:{id:'777'}});p.event({op:1});p.event({op:11});
    assert.deepEqual(p.sent.at(-1),{op:1,d:3});
    p.event({op:7});await eventually(()=>h.peers.length===2);
    const q=h.peers[1];assert.match(q.url,/gateway-us-east1-b\.discord\.gg/);
    q.event({op:10,d:{heartbeat_interval:45000}});
    assert.deepEqual(q.sent,[{op:6,d:{token:'synthetic',session_id:'s1',seq:3}}]);
    q.event({op:0,t:'RESUMED',s:4,d:{}});assert.equal(h.reports.at(-1)[0],true);
    assert.deepEqual(h.discovery,[['GET','/gateway/bot']]);
    assert.ok(h.dispatch.some(([type,data])=>type==='MESSAGE_CREATE'&&data.id==='777'));
  } finally {h.ctrl.abort();await h.done;}
});
test('Bot 身份不符不接受 READY，不无限 Identify，更不会把下一账号的消息送入旧会话',async()=>{
  const h=harness();await eventually(()=>h.peers.length===1);
  h.peers[0].event({op:10,d:{heartbeat_interval:45000}});
  h.peers[0].event({op:0,t:'READY',s:1,d:{user:{id:'102'}}});
  await h.done;assert.equal(h.peers.length,1);assert.deepEqual(h.dispatch,[]);assert.equal(h.reports.at(-1)[0],false);
});

test('Gateway resumes before an unacknowledged IM Host delivery',async()=>{
  const peers = [], controller = new AbortController();
  const gateway = createGateway({token:'fixture',applicationId:'101',
    rest:async()=>({url:'wss://gateway.discord.gg'}),sleep:async()=>{},random:()=>0.8,
    socket:()=>{
      const peer={sent:[],readyState:1,close(){this.readyState=3;},send(data){this.sent.push(JSON.parse(data));},
        incoming(frame){this.onmessage({data:JSON.stringify(frame)});}};
      peers.push(peer);
      return peer;
    }});
  const done = gateway(controller.signal,async type=>{
    if (type==='MESSAGE_CREATE') throw Error('IM Host unavailable');
  },()=>{});
  try {
    await eventually(()=>peers.length===1);
    const hello={op:10,d:{heartbeat_interval:45000}};
    peers[0].incoming(hello);
    peers[0].incoming({op:0,s:11,t:'READY',d:{user:{id:'101'},session_id:'session',resume_gateway_url:'wss://gateway.discord.gg'}});
    peers[0].incoming({op:0,s:12,t:'MESSAGE_CREATE',d:{id:'32'}});
    await eventually(()=>peers.length===2);
    peers[1].incoming(hello);
    assert.equal(peers[1].sent[0].op,6);
    assert.equal(peers[1].sent[0].d.seq,11);
  } finally { controller.abort();await done; }
});
