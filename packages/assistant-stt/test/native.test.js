import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply } from '../src/index.js';

const wave = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100', 'hex');
function mount({location = 'host-local', mode = 'auto', allowCloud, ready = true, automatic, index = 1} = {}) {
  const trigger = {key:'bot|m', chat:{key:'bot|chat'}, seq:12, via:'platform', sender:{self:false}, addressed:true, text:'原文',
    content:{type:'message', attrs:{}, children:[{type:'audio', attrs:{}, children:[]}]}};
  const info = {id:'selected', location, preparation:{phase:ready ? 'ready' : 'unprepared'}};
  const calls = [];
  let tool;
  const ctx = {
    inject(names, apply) { assert.ok(names.includes('speechToText')); apply(ctx); },
    get(name) { return ctx[name]; },
    provide(name, service) { ctx[name] = service; },
    effect:callback => callback(),
    tools:{register(value) { tool = value; }},
    assistantNativeIm:{currentTrigger:session => session === 's' ? trigger : undefined},
    im:{media:{async readFile(chat, id, signal, allow) {
      calls.push('read');
      assert.equal(chat, trigger.chat.key);
      assert.equal(id, '#12.' + index);
      assert.ok(signal instanceof AbortSignal);
      assert.equal(allow(trigger), true);
      return {ref:{message:trigger.key,kind:'audio'}, data:Buffer.from(wave)};
    }}},
    speechToText:{
      snapshot:() => ({selection:{providerId:info.id,mode}, providers:[info]}),
      resolve(request) {
        calls.push('resolve');
        assert.equal(request.providerId, info.id);
        assert.deepEqual(request.audio, wave);
        return {provider:{info}};
      },
      async transcribe(spec, signal) {
        calls.push('transcribe');
        assert.equal(spec.provider.info, info);
        assert.ok(signal instanceof AbortSignal);
        return {text:'  原生语音  '};
      }
    }
  };
  apply(ctx, {allowCloud, automatic});
  assert.equal(tool.name, 'assistant_transcribe_voice');
  assert.deepEqual(Object.keys(tool.parameters.properties), ['id']);
  return {calls, ctx, trigger, run:() => tool.execute({id:'#12.1'}, {agent:{session:{id:'s'}}, signal:new AbortController().signal})};
}

test('当前语音编号复用原生媒体和本地识别，不改附件或重新投递', async () => {
  const host = mount();
  assert.deepEqual(await host.run(), {text:'原生语音'});
  assert.deepEqual(host.calls, ['read','resolve','transcribe']);
});

test('未准备的提供方和自动选中的云端不会读取语音或回退', async () => {
  const local = mount({ready:false});
  await assert.rejects(local.run(), /准备语音/u);
  assert.deepEqual(local.calls, []);
  const cloud = mount({location:'cloud', allowCloud:true});
  await assert.rejects(cloud.run(), /显式选择/u);
  assert.deepEqual(cloud.calls, []);
});

test('云端同时需要 IM 明确开启和 DSH 显式选择', async () => {
  const host = mount({location:'cloud',mode:'explicit'});
  await assert.rejects(host.run(), /allowCloud/u);
  assert.deepEqual(host.calls, []);
  const enabled = mount({location:'cloud',mode:'explicit',allowCloud:true});
  assert.deepEqual(await enabled.run(), {text:'原生语音'});
});

test('入站转写默认关闭，启用后按宿主的媒体编号给本次投递副本追加转写', async () => {
  assert.equal(mount().ctx.assistantStt, undefined);
  const {ctx, trigger, calls} = mount({automatic:true,index:3});
  const audio = trigger.content.children[0];
  trigger.content.children = [{type:'img',children:[]},{type:'p',children:[{type:'file',children:[]},audio]}];
  const before = structuredClone(trigger);
  const annotated = await ctx.assistantStt.annotate(trigger);
  assert.deepEqual(trigger, before);
  assert.equal(annotated.content.children[1].children[1], audio);
  assert.match(annotated.content.children[2].attrs.content, /#12\.3.*原生语音/u);
  assert.match(annotated.text, /^原文\n/u);
  assert.deepEqual(calls,['read','resolve','transcribe']);
});

test('转写失败保留附件并说明失败原因，不把诊断或凭据放入外部消息', async () => {
  const {ctx, trigger} = mount({automatic:true});
  ctx.speechToText.transcribe = () => { throw Error('provider debug details'); };
  const result = await ctx.assistantStt.annotate(trigger);
  assert.equal(result.content.children[0], trigger.content.children[0]);
  assert.match(result.text, /转写失败.*保留附件.*DSH 语音转写未成功/u);
  assert.doesNotMatch(result.text, /provider debug/u);
  const cloud = mount({automatic:true,location:'cloud',allowCloud:true});
  assert.match((await cloud.ctx.assistantStt.annotate(cloud.trigger)).text, /显式选择/u);
  assert.deepEqual(cloud.calls, []);
});

test('非指向消息、命令和失去准入的来源不触发自动转写', async () => {
  const {ctx, trigger, calls} = mount({automatic:true});
  for (const patch of [{addressed:false},{command:{name:'help'}},{via:'self'}]) {
    assert.equal(await ctx.assistantStt.annotate({...trigger,...patch}), undefined);
  }
  assert.equal(await ctx.assistantStt.annotate(trigger, () => false), undefined);
  assert.deepEqual(calls,[]);
  assert.equal(await ctx.assistantStt.annotate(trigger, () => calls.length === 0),undefined);
  assert.deepEqual(calls,['read']);
});

test('自动和按需转写只说明已知的原生附件拒收原因，不转发平台诊断',async()=>{
  for (const [skipped,reason] of [
    ['disabled','DSH 已关闭媒体下载'],
    ['too-large','语音超过 DSH 单个附件大小限制'],
    ['unavailable','DSH 附件存储服务不可用'],
    ['platform diagnostic','当前语音附件不可用']
  ]) {
    const {ctx,trigger,run,calls}=mount({automatic:true});
    ctx.im.media.readFile=async()=>({skipped,ref:{message:trigger.key,kind:'audio'}});
    const result=await ctx.assistantStt.annotate(trigger);
    assert.ok(result.text.includes('已保留附件引用。请向发送者说明：'+reason));
    assert.doesNotMatch(result.text,/platform diagnostic/u);
    assert.equal(result.content.children[0],trigger.content.children[0]);
    await assert.rejects(run(),{message:reason});
    assert.deepEqual(calls,[]);
  }
});

test('入站已附平台转写时不重复提交，只有群策略选中的普通语音可继续', async () => {
  const {ctx,trigger,calls} = mount({automatic:true});
  assert.equal(await ctx.assistantStt.annotate({...trigger,referrer:{transcribedAudio:[1]}}),undefined);
  assert.deepEqual(calls,[]);
  const result = await ctx.assistantStt.annotate({...trigger,addressed:false}, () => true,true);
  assert.match(result.text,/原生语音/u);
});

test('明确启用入站转写但未装配语音服务时，仍能说明原因并保留原音频', async () => {
  const {trigger} = mount();
  const ctx = {inject() {},provide(name,value) { this[name]=value; },get() {}};
  apply(ctx,{automatic:true});
  const result = await ctx.assistantStt.annotate(trigger);
  assert.match(result.text,/已保留附件.*未装配 DSH 语音识别服务/u);
  assert.equal(result.content.children[0],trigger.content.children[0]);
});

test('自动转写遵守原生媒体数量上限，显式单件读取不被自动路径滥用', async () => {
  const {ctx,trigger,calls} = mount({automatic:true});
  ctx.im.config = {media:{maxItems:1}};
  trigger.content.children.unshift({type:'img',children:[]});
  const result = await ctx.assistantStt.annotate(trigger);
  assert.match(result.text,/#12\.2 超出 DSH 自动处理附件数量上限/u);
  assert.deepEqual(calls,[]);
});
