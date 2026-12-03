import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createChannelExtensions } from '../src/extensions.js';
import { authorizedAdapter } from '../src/authorized-adapter.js';

function registry() {
  let now = 100;
  const value = createChannelExtensions({reservedCommands:['help'],changed(){},now:()=>now});
  return {...value,advance:ms=>{now+=ms;}};
}

describe('扩展注册所有权', () => {
  it('传输授权包装兼容 frozen class 适配器及其私有状态',async () => {
    class Adapter {
      #id='class-adapter';
      get id(){return this.#id;}
      async send(){return {messageId:this.#id};}
      splitFinal(text){return [this.#id+text];}
    }
    const adapter=Object.freeze(new Adapter());
    let allowed=true;
    const wrapped=authorizedAdapter(adapter,()=>allowed);
    assert.equal(wrapped.id,'class-adapter');
    assert.deepEqual(await wrapped.send({},'text'),{messageId:'class-adapter'});
    assert.deepEqual(wrapped.splitFinal('text'),['class-adaptertext']);
    allowed=false;await assert.rejects(()=>wrapped.send({},'text'),/不再被授权/u);
  });
  it('命令保留名、冲突、注销幂等和后继注册', () => {
    const r=registry(),spec={name:'sample',description:'示例命令',handler(){}};
    assert.throws(()=>r.registerCommand({...spec,name:'help'}),/内置/u);
    assert.throws(()=>r.registerCommand({...spec,name:'start'}),/内置/u);
    const remove=r.registerCommand(spec);
    assert.throws(()=>r.registerCommand(spec),/重复/u);
    remove();r.registerCommand({...spec,description:'新实例'});remove();
    assert.equal(r.command('sample').description,'新实例');
    r.dispose();assert.throws(()=>r.registerCommand({...spec,name:'late'}),/停止/u);
  });

  it('回调保留系统前缀，票据绑定入口、操作者、TTL 和一次性认领', () => {
    const r=registry();
    for(const prefix of ['q:','a:','ap:','im-select:'])assert.throws(()=>r.registerCallback(prefix,()=>{}),/系统/u);
    r.registerCallback('sample:',()=>{});
    assert.throws(()=>r.registerCallback('sample:',()=>{}),/冲突/u);
    const create=()=>r.createCallback({prefix:'sample:',routeKey:'entry',actor:'7',payload:{value:1},ttlMs:10});
    const data=create();
    assert.ok(Buffer.byteLength(data)<=64);
    assert.equal(r.claimCallback(data,'other-entry','7',()=>true).status,'denied');
    assert.equal(r.claimCallback(data,'entry','8',()=>true).status,'denied');
    assert.equal(r.claimCallback(data,'entry','7',()=>false).status,'denied');
    const claim=r.claimCallback(data,'entry','7',()=>true);
    assert.equal(claim.status,'claimed');assert.ok(Object.isFrozen(claim.payload));
    assert.equal(r.claimCallback(data,'entry','7',()=>true).status,'expired');
    const expired=create();r.advance(11);
    assert.equal(r.claimCallback(expired,'entry','7',()=>true).status,'expired');
  });

  it('注销回调会撤销旧票据，旧 disposer 不影响同前缀的新注册', () => {
    const r=registry();
    const remove=r.registerCallback('sample:',()=>{});
    const old=r.createCallback({prefix:'sample:',routeKey:'entry',actor:'7'});
    remove();r.registerCallback('sample:',()=>{});remove();
    assert.equal(r.claimCallback(old,'entry','7',()=>true).status,'expired');
    const current=r.createCallback({prefix:'sample:',routeKey:'entry',actor:'7'});
    assert.equal(r.claimCallback(current,'entry','7',()=>true).status,'claimed');
  });

  it('同组确认和取消只允许执行一个选择',()=>{
    const r=registry();r.registerCallback('sample:',()=>{});
    const run=r.createCallback({prefix:'sample:',routeKey:'entry',actor:'7',group:'decision',payload:{action:'run'}});
    const cancel=r.createCallback({prefix:'sample:',routeKey:'entry',actor:'7',group:'decision',payload:{action:'cancel'}});
    assert.equal(r.claimCallback(cancel,'entry','7',()=>true).status,'claimed');
    assert.equal(r.claimCallback(run,'entry','7',()=>true).status,'expired');
  });

  it('出站解析三态有序执行，明确拒投或异常终止后续解析', () => {
    const r=registry(),ctx={sessionId:'session',source:'schedule',scheduleIds:['task']};
    let later=0;
    const remove=r.registerOutboundRouteResolver({id:'first',order:0,resolve:context=>{
      assert.ok(Object.isFrozen(context.scheduleIds));return {status:'denied',reason:'暂停投递'};
    }});
    r.registerOutboundRouteResolver({id:'last',order:1,resolve:()=>{later++;return {status:'not-applicable'};}});
    assert.equal(r.resolveOutbound(ctx).status,'denied');assert.equal(later,0);
    remove();assert.equal(r.resolveOutbound(ctx).status,'not-applicable');assert.equal(later,1);
    r.registerOutboundRouteResolver({id:'offline',order:-1,resolve(){throw new Error('依赖暂不可用');}});
    assert.match(r.resolveOutbound(ctx).reason,/依赖暂不可用/u);assert.equal(later,1);
  });

  it('转换按 order 执行，输入与身份上下文只读，附件只加工转写字段', async () => {
    const r=registry(),event={channel:'telegram',account:'default',userId:'7',chatId:'42',rawId:'1',kind:'message',text:'原文',nextCursor:2,receivedAt:100,attachments:[{kind:'voice',path:'/workspace/voice.ogg'}]};
    r.registerInboundTransform({id:'later',order:2,transform:input=>({text:input.text+'后'})});
    r.registerInboundTransform({id:'first',order:1,transform:(input,context)=>{
      assert.ok(Object.isFrozen(input));assert.ok(Object.isFrozen(context.event));
      assert.ok(Object.isFrozen(input.attachments));assert.ok(Object.isFrozen(input.attachments[0]));
      assert.equal(context.requestId,'telegram:1');
      return {text:input.text+'先',transcripts:[{index:0,text:'语音文本'}]};
    }});
    await r.transformInbound(event,{requestId:'telegram:1'});
    assert.equal(event.text,'原文先后');assert.equal(event.userId,'7');
    assert.deepEqual(event.attachments,[{kind:'voice',path:'/workspace/voice.ogg',transcript:'语音文本'}]);
  });
});
