import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { installImDeliveryStatus } from '../src/delivery-status.js';
import { installLateQuestionDelivery } from '../src/late-question-delivery.js';

function home(t) {
  const dir=mkdtempSync(join(tmpdir(),'assistant-late-question-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function host(dir) {
  const handlers=new Map(),sent=[];
  const session={id:'im-a'},agent={session,inbox:{nextStep:[],nextTurn:[]}};
  const record={sessionId:session.id,owner:'assistant-native-im',output:'assistant-final'};
  const origin={key:'bot|10',sender:{id:'user'},chat:{key:'bot|chat#topic',source:'src',bot:'bot',ref:{id:'topic',type:'thread'},parent:'bot|chat'},
    text:'original private message'};
  const route={sessionId:session.id,origin,callId:'call',expires:Date.now()+60_000,questions:['private label']};
  const message={id:'reply',source:{kind:'user-question-reply',callId:route.callId,outcome:'answered'},content:['private answer']};
  const im={sessions:{get:()=>record,trigger:()=>undefined},sources:{get:()=>({dispatch:{output:'assistant-final'}})},
    history:{get:key=>key===origin.key ? origin : undefined},
    async send(chat,text,options) {sent.push({chat,text,options});return {status:'confirmed'};}};
  const ctx={im,assistantStartup:{config:{dshHome:dir}},logger:{warn(){}},
    on(name,handler,options) {assert.equal(options.global,true); handlers.set(name,handler);} };
  let allowed=true;
  const grant=(id,trigger)=>allowed && id===session.id && trigger.sender.id===origin.sender.id && trigger.chat.key===origin.chat.key;
  const answer=installLateQuestionDelivery(ctx,grant,installImDeliveryStatus(ctx,grant));
  const event=(type,data)=>handlers.get('session/event')(session,{type,data});
  const toolsResult=(exec,result)=>handlers.get('tools/result')(exec,result);
  const start=()=>event('turn/start',{turn:8});
  const claim=m=>handlers.get('agent/inbox/claimed')({agent,turn:8,message:m});
  const commit=()=>event('user/message',message);
  async function finish() {
    event('assistant/message',{turn:8,message:{content:[{type:'reasoning',text:'private draft'},{type:'text',text:'已完成'}]}});
    event('turn/end',{turn:8,reason:{kind:'completed'}});
    await setImmediate();
  }
  return {agent,route,message,answer,event,toolsResult,start,claim,commit,finish,sent,record,revoke:()=>{allowed=false;}};
}

test('同步 steer 在 answer 返回前已认领，提交并完成后经原生终稿回执只发送一次',async t=>{
  const f=host(home(t));
  assert.equal(f.answer(f.agent,f.route,()=>{f.start();f.claim(f.message);return true;}),true);
  f.commit();
  f.event('user/message',{source:{kind:'runtime-context'}});
  await f.finish();await f.finish();
  assert.equal(f.sent.length,1);
  const [{chat,text,options}]=f.sent;
  assert.equal(chat,'bot|chat#topic');
  assert.equal(text,'已完成');
  assert.equal(options.quote,'bot|10');
  assert.equal(options.session,'im-a');
  assert.match(options.operationId,/^assistant-final:[a-f0-9]{64}:0$/u);
});

test('迟到答复排队后重启，仅保留原投递证明，无需猜测最后一条聊天',async t=>{
  const dir=home(t),f=host(dir);
  f.answer(f.agent,f.route,()=>{f.agent.inbox.nextTurn.push(f.message);return true;});
  const saved=readFileSync(join(dir,'run','native-im-late-answers.json'),'utf8');
  assert.doesNotMatch(saved,/private|questions|content/u);
  const g=host(dir);
  g.start();g.claim(g.message);g.commit();await g.finish();
  assert.equal(g.sent.length,1);
  assert.equal(g.sent[0].chat,'bot|chat#topic');
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'run','native-im-late-answers.json'),'utf8')),[]);
});

test('无提交凭据、已有 Web 答案、混合回合、已主动发送及授权撤销均不代发',async t=>{
  for(const mode of ['no-id','existing','web','mixed','native','nested-result','ptc-event','withdrawn','no-commit','not-accepted','disabled']) {
    const f=host(home(t));
    if(mode==='existing')f.agent.inbox.nextStep.push(f.message);
    f.answer(f.agent,f.route,()=>{
      if(!['existing','no-id'].includes(mode)) f.agent.inbox.nextStep.push(f.message);
      return mode!=='not-accepted';
    });
    f.start();
    f.claim(mode==='web' ? {...f.message,id:'different-answer'} : f.message);
    if(mode!=='no-commit')f.commit();
    if(mode==='mixed')f.claim({id:'web',source:{kind:'user'}});
    if(mode==='native')f.event('tool/call',{turn:8,name:'im_send_file'});
    if(mode==='nested-result')f.toolsResult({name:'im_send',callId:'outer:ptc:1',agent:{session:f.agent.session}},{isError:false,value:{status:'confirmed'}});
    if(mode==='ptc-event')f.event('tool/ptc-dispatch-start',{name:'im_send',subCallId:'outer:ptc:1'});
    if(mode==='withdrawn')f.revoke();
    if(mode==='disabled')f.record.output='none';
    await f.finish();
    assert.equal(f.sent.length,0,mode);
  }
});

test('workspace/session-deleted 清理迟到答复持久化凭据，支持单条/批量删除与幂等',t=>{
  const dir=home(t);
  const file=join(dir,'run','native-im-late-answers.json');
  const handlers=new Map(),disposers=[];
  const origin={key:'bot|10',sender:{id:'user'},chat:{key:'bot|chat#topic',source:'src',bot:'bot',ref:{id:'topic',type:'thread'},parent:'bot|chat'}};
  const ctx={
    assistantStartup:{config:{dshHome:dir}},
    logger:{warn(){}},
    effect(factory){const off=factory();if(off)disposers.push(off);},
    on(name,handler,options){
      assert.equal(options?.global,true);
      handlers.set(name,handler);
      return ()=>handlers.delete(name);
    }
  };
  const answer=installLateQuestionDelivery(ctx,()=>true,/** @type {any} */ (async()=>'confirmed'));
  for(const [sessionId,callId,msgId] of [['im-a','call-1','msg-a'],['im-b','call-2','msg-b'],['im-c','call-3','msg-c']]) {
    const agent={session:{id:sessionId},inbox:{nextStep:[],nextTurn:[]}};
    const route={sessionId,callId,origin,expires:Date.now()+60_000};
    assert.equal(answer(agent,route,()=>{
      agent.inbox.nextTurn.push({id:msgId,source:{kind:'user-question-reply',outcome:'answered',callId}});
      return true;
    }),true);
  }
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).map(r=>r.sessionId),['im-a','im-b','im-c']);

  // 单条删除
  handlers.get('workspace/session-deleted')({sessionIds:['im-a']});
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).map(r=>r.sessionId),['im-b','im-c']);

  // 批量删除 + 幂等重放
  handlers.get('workspace/session-deleted')({sessionIds:['im-b','unknown']});
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).map(r=>r.sessionId),['im-c']);
  handlers.get('workspace/session-deleted')({sessionIds:['im-a','im-b']});
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).map(r=>r.sessionId),['im-c']);

  // ctx.effect 清理注销监听
  disposers.forEach(off=>off());
  assert.equal(handlers.has('workspace/session-deleted'),false);
});
