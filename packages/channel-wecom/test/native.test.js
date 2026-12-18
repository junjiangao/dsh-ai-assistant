import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { encryptMessage } from '../src/crypto.js';
import { createPreviews } from '../src/preview.js';
import { buildWecom } from '../src/platform.js';
import { buildXml } from '../src/xml.js';

const encodingAESKey = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';

function botFixture(appId, previews, options = {}, respond = () => 0) {
  const events = [], states = [], frames = [];
  let socket;
  class FakeSocket extends EventTarget {
    constructor() { super(); socket = this; }
    send(data) {
      const frame = JSON.parse(data);
      frames.push(frame);
      const body = { msgid: 'sent-' + frames.length };
      const errcode = respond(frame,body);
      if (errcode !== undefined) queueMicrotask(() => this.receive({ headers: frame.headers, errcode, body }));
    }
    receive(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
    close() {}
  }
  const client = buildWecom({ appId, secret: JSON.stringify({ botSecret: 'fixture-' + appId }),
    options, previews, emit: async message => events.push(message), status: state => states.push(state) },
  { WebSocketImpl: FakeSocket });
  return {
    client, events, states, frames,
    async connect() {
      await client.start();
      socket.dispatchEvent(new Event('open'));
      await setImmediate();
    },
    message(body, req_id = 'request') { socket.receive({ cmd: 'aibot_msg_callback', headers: { req_id }, body }); }
  };
}

it('each native smart bot subscribes with its own credential and reports only confirmed sends', async t => {
  const a = botFixture('one'), b = botFixture('two');
  t.after(() => Promise.all([a.client.stop(), b.client.stop()]));
  assert.equal(a.client.residentFileUpload,true);
  await Promise.all([a.connect(), b.connect()]);
  assert.deepEqual(a.frames[0].body, { bot_id: 'one', secret: 'fixture-one' });
  assert.deepEqual(b.frames[0].body, { bot_id: 'two', secret: 'fixture-two' });
  assert.deepEqual(a.states, ['online']);
  a.message({ msgid: 'm1', from: { userid: 'alice' }, chattype: 'group', chatid: 'room',
    msgtype: 'text', text: { content: '@one hello' } });
  assert.equal(a.events[0].text, 'hello');
  assert.equal(a.events[0].mentionsSelf, true);
  assert.deepEqual(a.events[0].chat, { id: 'room', type: 'group' });
  assert.equal(b.events.length, 0);
  assert.deepEqual(await a.client.send({ chat: a.events[0].chat }, { text: 'Hi!' }), [{ id: 'sent-2' }]);
  assert.equal(a.frames[1].cmd, 'aibot_send_msg');
  assert.equal(a.frames[1].body.chatid, 'room');
  assert.equal(a.frames[1].body.chat_type, 2);
  b.message({ msgid: 'm2', from: { userid: 'bob' }, msgtype: 'image',
    image: { url: 'https://wework.qpic.cn/media', aeskey: encodingAESKey } });
  const [image] = b.events[0].attachments;
  assert.equal(image.kind, 'img');
  assert.ok(image.id);
  assert.doesNotMatch(JSON.stringify(b.events[0]), /wework|abcdefghijklmnopqrstuvwxyz/);
  assert.equal(await a.client.readResource(image.id), undefined);
});

it('encrypted callback on loopback ACKs only after native intake; application mode needs no UI options', async t => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const events = [], states = [];
  let listener;
  const serverFactory = callback => {
    listener = callback;
    return Object.assign(new EventEmitter(), {
      listen(port, host, done) {
        assert.equal(host, '127.0.0.1');
        assert.equal(port, 8789);
        done();
      },
      address: () => null
    });
  };
  const client = buildWecom({ appId: 'ww-corp:1000002', options: {},
    secret: JSON.stringify({ encodingAESKey, corpSecret: 'secret', token: 'token', port: 8789 }),
    status: state => states.push(state),
    async emit(event) { const gate = gates[events.length]; events.push(event); await gate.promise; }
  }, { serverFactory });
  t.after(() => client.stop());
  await client.start();
  assert.deepEqual(states, ['online']);
  assert.equal(client.residentFileUpload,true);
  function callback(id) {
    const { encrypt, msgSignature } = encryptMessage({ encodingAESKey, receiveId: 'ww-corp',
      message: buildXml({ FromUserName: 'alice', AgentID: '1000002', MsgId: id, MsgType: 'text', Content: 'hello' }) });
    const signature = msgSignature({ token: 'token', timestamp: '100', nonce: 'abc' });
    const request = Object.assign(new EventEmitter(), {
      method: 'POST', url: '/wecom/callback?timestamp=100&nonce=abc&msg_signature=' + signature
    });
    const response = { writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
    listener(request, response);
    request.emit('data', Buffer.from(buildXml({ Encrypt: encrypt })));
    request.emit('end');
    return response;
  }

  const first = callback('m1');
  await setImmediate();
  assert.equal(first.status, undefined);
  assert.equal(events[0].id, 'm1');
  assert.deepEqual(events[0].chat, { id: 'alice', type: 'direct' });
  gates[0].resolve();
  await setImmediate();
  assert.equal(first.status, 200);
  assert.equal(first.body, 'success');
  const second = callback('m2');
  await setImmediate();
  gates[1].reject(new Error('intake unavailable'));
  await setImmediate();
  assert.equal(second.status, 500);
});

it('partial delivery retains known ids without inventing a missing receipt', async () => {
  let count = 0;
  const client = buildWecom({
    appId: 'ww-corp:1000002', secret: JSON.stringify({ encodingAESKey, corpSecret: 'secret', token: 'token' }),
    status() {}, async emit() {}
  }, {
    serverFactory: () => ({}),
    fetchImpl: async url => {
      if (url.includes('/gettoken')) return Response.json({ errcode: 0, access_token: 'token' });
      return Response.json(++count === 1 ? { errcode: 0, msgid: 'first' } : { errcode: 0 });
    }
  });
  await assert.rejects(client.send({ chat: { type: 'direct', id: 'alice' } }, { text: 'a'.repeat(2100) }),
    { published: 'unknown', parts: [{ id: 'first' }] });
  await client.stop();
});

it('本机桥接 JSON 仅在原生接收完成后确认，按原 chat 回传文本与文件，附件按需读取', async t => {
  let listener;
  const accepted = [], sent = [], downloaded = [];
  const gate = Promise.withResolvers();
  const client = buildWecom({
    appId:'local', options:{}, secret:JSON.stringify({bridgeSendUrl:'http://127.0.0.1:9911/out', bridgeKey:'fixture', port:8790}),
    async emit(input) { accepted.push(input); await gate.promise; }, status() {}
  }, {
    serverFactory(callback) {
      listener = callback;
      return Object.assign(new EventEmitter(), {
        listen(port,host,done) { assert.equal(host,'127.0.0.1'); assert.equal(port,8790); done(); },
        address:() => null
      });
    },
    async fetchImpl(url, options) {
      assert.equal(options.headers.authorization,'Bearer fixture');
      if (options.method === 'POST') {
        sent.push(JSON.parse(options.body));
        return Response.json({id:'sent-' + sent.length});
      }
      downloaded.push(url.pathname);
      return new Response('audio bytes', {headers:{'content-type':'audio/wav'}});
    }
  });
  t.after(() => client.stop());
  await client.start();
  assert.equal(client.residentFileUpload,false);
  const req = Object.assign(new EventEmitter(), {
    method:'POST', url:'/bridge/inbound', socket:{remoteAddress:'127.0.0.1'}, headers:{'x-bridge-key':'fixture'}
  });
  const res = {writeHead(status) { this.status = status; }, end(body) { this.body = body; }};
  listener(req,res);
  req.emit('data', Buffer.from(JSON.stringify({id:'m', userId:'owner', chatId:'private', text:'留言',
    attachments:[{kind:'voice', url:'http://127.0.0.1:9911/file', name:'voice.wav', transcript:'你好'}]})));
  req.emit('end');
  await setImmediate();
  assert.equal(res.status, undefined);
  assert.equal(accepted[0].text,'留言\n你好');
  assert.equal(accepted[0].attachments[0].kind,'audio');
  assert.doesNotMatch(JSON.stringify(accepted[0]),/127\.0\.0\.1/u);
  gate.resolve();
  await setImmediate();
  assert.equal(res.status,200);
  assert.deepEqual(JSON.parse(res.body),{ok:true});
  assert.deepEqual(downloaded,[]);
  assert.equal((await client.readResource(accepted[0].attachments[0].id)).mime,'audio/wav');
  assert.deepEqual(downloaded,['/file']);
  assert.deepEqual(await client.send({chat:accepted[0].chat},{text:'已收到',file:{path:'/fixture/output'}}),[{id:'sent-1'},{id:'sent-2'}]);
  assert.deepEqual(sent,[{chatId:'private',kind:'text',text:'已收到'},{chatId:'private',kind:'file',path:'/fixture/output'}]);
});

it('桥接服务成功响应但未提供消息编号时标为送达未知，不生成本地编号', async t => {
  const client = buildWecom({
    appId:'local', options:{mode:'bridge'}, secret:JSON.stringify({bridgeSendUrl:'http://127.0.0.1:9911/out'}),
    async emit() {}, status() {}
  }, {serverFactory:() => ({}), fetchImpl:async () => Response.json({ok:true})});
  t.after(() => client.stop());
  await assert.rejects(client.send({chat:{type:'direct',id:'owner'}},{text:'普通消息'}),
    error=>error.published==='unknown' && error.parts.length===0 && !error.acceptedWithoutId);
});

it('智能机器人流式首帧与终稿只用原始请求，后续分段再经主动消息发送', async t => {
  const previews = createPreviews();
  const bot = botFixture('one', previews, {streaming:'stream'});
  t.after(() => bot.client.stop());
  await bot.connect();
  bot.message({msgid:'m', from:{userid:'alice'}, msgtype:'text', text:{content:'你好'}}, 'request-1');
  const trigger = {key:'wecom:one|m', chat:{bot:'wecom:one',ref:bot.events[0].chat},sender:{id:'alice'}};
  assert.equal(previews.capable(trigger),true);
  await previews.preview({sessionId:'s',turn:2,trigger,activity:{startedAt:Date.now()-2000,segments:[{kind:'text',text:'正文开头'}]},canPublish:() => true});
  bot.message({msgid:'m2', from:{userid:'alice'}, msgtype:'text', text:{content:'下一条'}}, 'request-2');
  const referrer = await previews.finish(trigger,2,'s');
  assert.equal(bot.frames[1].cmd,'aibot_respond_msg');
  assert.equal(bot.frames[1].headers.req_id,'request-1');
  assert.equal(bot.frames[1].body.stream.finish,false);
  assert.equal(bot.frames[1].body.stream.content,'正文开头');
  const sent = await bot.client.send({chat:trigger.chat.ref,referrer},{text:'A'.repeat(4200)});
  assert.deepEqual(sent,[{id:'sent-3',referrer:{}},{id:'sent-4',referrer:{}}]);
  assert.equal(bot.frames[2].body.stream.id,bot.frames[1].body.stream.id);
  assert.equal(bot.frames[2].body.stream.finish,true);
  assert.equal(bot.frames[2].headers.req_id,'request-1');
  assert.equal(bot.frames[2].body.stream.content.length,4096);
  assert.equal(bot.frames[3].cmd,'aibot_send_msg');
  assert.equal(bot.frames[3].body.markdown.content.length,104);
  // The stored receipt, when quoted later, can only send a normal message.
  await bot.client.send({chat:trigger.chat.ref,referrer:sent[0].referrer},{text:'补充说明'});
  assert.equal(bot.frames[4].cmd,'aibot_send_msg');
  await assert.rejects(bot.client.send({chat:trigger.chat.ref,referrer},{text:'重复终稿'}),{published:'no'});
  assert.equal(bot.frames.length,5);
});

async function passiveFixture(t, options, respond, initialChange) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const previews = createPreviews();
  const bot = botFixture('one',previews,{streaming:'stream',...options},respond);
  t.after(() => bot.client.stop());
  await bot.connect();
  bot.message({msgid:'id',from:{userid:'alice'},chattype:'group',chatid:'room',msgtype:'text',text:{content:'@one 你好'}},'original');
  const chat = bot.events[0].chat;
  const trigger = {key:'wecom:one|id',chat:{bot:'wecom:one',ref:chat},sender:{id:'alice'}};
  const preview = (segments,change) => previews.preview({sessionId:'s',turn:1,trigger,activity:{segments},change,canPublish:() => true});
  await preview([],initialChange);
  if (!initialChange) {
    t.mock.timers.tick(2000);
    await setImmediate();
  }
  return {frames:bot.frames,preview,finish:()=>previews.finish(trigger,1,'s'),
    send:referrer=>bot.client.send({chat,referrer},{text:'最终答复'})};
}

it('企微排队、认领与终稿共用原回调和同一条流',async t=>{
  const {frames,preview,finish,send}=await passiveFixture(t,{streaming:'status'},undefined,'queued');
  assert.equal(frames[1].body.stream.content,'排队中…');
  await preview([],'claimed');
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(frames[2].body.stream.content,'正在处理… · 1s');
  await send(await finish());
  assert.equal(frames[3].body.stream.finish,true);
  assert.equal(new Set(frames.slice(1).map(frame=>frame.body.stream.id)).size,1);
});

it('企微关闭进度时 5 秒内首条终稿用原回调 Markdown，过期后只发原群主动消息',async t=>{
  for (const delay of [300,5400]) await t.test(String(delay),async t=>{
    const {frames,finish,send}=await passiveFixture(t,{showThinking:false});
    assert.equal(frames.length,1);
    const referrer=await finish();
    t.mock.timers.tick(delay);
    await send(referrer);
    assert.equal(frames.length,2);
    assert.equal(frames[1].body.markdown.content,'最终答复');
    if (delay<5000) {
      assert.equal(frames[1].cmd,'aibot_respond_msg');
      assert.equal(frames[1].headers.req_id,'original');
    } else {
      assert.equal(frames[1].cmd,'aibot_send_msg');
      assert.equal(frames[1].body.chatid,'room');
      assert.equal(frames[1].body.chat_type,2);
    }
  });
});

it('企微合并预览，在六分钟窗口前收口，长任务终稿只主动投递一次',async t=>{
  const {frames,preview,finish,send}=await passiveFixture(t);
  await preview([{kind:'text',text:'早期正文'}]);
  await preview([{kind:'text',text:'最新正文'}]);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(frames[2].body.stream.content,'最新正文');
  t.mock.timers.tick(344000);
  await setImmediate();
  assert.equal(frames[3].body.stream.finish,true);
  assert.equal(frames[3].body.stream.id,frames[1].body.stream.id);
  assert.match(frames[3].body.stream.content,/仍在进行/u);
  await preview([{kind:'text',text:'再更新'}]);
  await send(await finish());
  assert.equal(frames.length,5);
  assert.equal(frames[4].cmd,'aibot_send_msg');
  assert.equal(frames[4].body.markdown.content,'最终答复');
});

it('企微被动终稿明确拒收才改主动投递，回执未知不重发，限流只允许原投递重试',async t=>{
  for (const code of [40001,undefined,846607]) await t.test(String(code),async t=>{
    let first=true;
    const {frames,finish,send}=await passiveFixture(t,{},frame=>{
      if (first && frame.body.stream?.finish) {first=false;return code;}
      return 0;
    });
    const referrer=await finish();
    if (code===undefined) {
      const pending=send(referrer);
      t.mock.timers.tick(20000);
      await assert.rejects(pending,{published:'unknown',parts:[]});
      await assert.rejects(send(referrer),{published:'no'});
      assert.equal(frames.length,3);
    } else if (code===846607) {
      await assert.rejects(send(referrer),{published:'no',retryAfterMs:2000});
      t.mock.timers.tick(2000);
      await send(referrer);
      assert.equal(frames.length,4);
      assert.equal(frames[3].cmd,'aibot_respond_msg');
      assert.equal(frames[3].body.stream.id,frames[1].body.stream.id);
    } else {
      await send(referrer);
      assert.equal(frames.length,4);
      assert.equal(frames[3].cmd,'aibot_send_msg');
      assert.equal(frames[3].body.chatid,'room');
      assert.equal(frames[3].body.markdown.content,'最终答复');
    }
  });
});

it('智能企微只回 errcode=0 时继续串行发送，不能拿请求号当作终稿回执',async t=>{
  const {frames,finish,send}=await passiveFixture(t,{},(_,body)=>{delete body.msgid;return 0;});
  await assert.rejects(send(await finish()),{published:'unknown',acceptedWithoutId:true,parts:[]});
  assert.equal(frames.length,3);
  assert.equal(frames[2].body.stream.finish,true);

  const bot=botFixture('two',undefined,{},(frame,body)=>{
    if (frame.body.markdown?.content.length===4096) delete body.msgid;
    return 0;
  });
  t.after(()=>bot.client.stop());
  await bot.connect();
  await assert.rejects(bot.client.send({chat:{type:'direct',id:'alice'}},{text:'a'.repeat(4200)}),
    {published:'unknown',acceptedWithoutId:true,parts:[{id:'sent-3'}]});
  assert.deepEqual(bot.frames.slice(1).map(frame=>frame.body.markdown.content.length),[4096,104]);
});

it('企微详细进度仅采用工具名；最终投递前取消会撤销尚未使用的回复柄',async t=>{
  const previews = createPreviews(()=>({reply:'status',steps:'detailed'}));
  const bot = botFixture('one',previews);
  t.after(()=>bot.client.stop());
  await bot.connect();
  bot.message({msgid:'m',from:{userid:'alice'},msgtype:'text',text:{content:'请检查'}});
  const chat=bot.events[0].chat;
  const trigger={key:'wecom:one|m',chat:{bot:'wecom:one',ref:chat},sender:{id:'alice'}};
  await previews.preview({sessionId:'s',turn:1,trigger,canPublish:()=>true,
    activity:{segments:[{kind:'tool',name:'read_file',status:'running',args:{file:'temp.txt'}}]}});
  assert.equal(bot.frames[1].body.stream.content,'正在执行操作…\n● 读取文件 · read_file\n共 1 次操作 · 0s');
  const referrer=await previews.finish(trigger,1,'s');
  await previews.cancel(trigger,1,'s');
  await assert.rejects(bot.client.send({chat,referrer},{text:'最终答复'}),{published:'no'});
  assert.equal(bot.frames.length,2);
});

it('企微默认只发终稿，显式 status 不展示推理或工具参数，取消后停止预览', async t => {
  let policy;
  const previews = createPreviews((_,defaults) => policy ?? defaults);
  const bot = botFixture('one',previews);
  t.after(() => bot.client.stop());
  await bot.connect();
  bot.message({msgid:'m', from:{userid:'alice'}, msgtype:'text', text:{content:'你好'}});
  const trigger = {key:'wecom:one|m', chat:{bot:'wecom:one',ref:bot.events[0].chat},sender:{id:'alice'}};
  let allowed = true;
  const update = {sessionId:'s',turn:2,trigger,activity:{startedAt:Date.now()-2000,segments:[{kind:'reasoning',text:'内部推理'}]},canPublish:() => allowed};
  await previews.preview(update);
  assert.equal(bot.frames.length,1);
  policy = {reply:'status'};
  await previews.preview(update);
  assert.equal(bot.frames[1].body.stream.content,'正在思考… · 2s');
  allowed = false;
  await previews.cancel(trigger,2,'s');
  assert.equal(bot.frames.length,2);
  assert.equal(await previews.finish(trigger,2,'s'),undefined);
});

it('仅企微群回传前导点名顺序及真实群消息 ID，私聊和请求编号不参与轮询', async t => {
  const bot = botFixture('one');
  t.after(() => bot.client.stop());
  await bot.connect();
  const group = {from:{userid:'owner'},chattype:'group',chatid:'room',msgtype:'text'};
  bot.message({...group,msgid:'platform-id',text:{content:'@one @二号 请看 @other 资料'}});
  bot.message({...group,text:{content:'普通提问'}});
  bot.message({from:{userid:'owner'},msgid:'direct',msgtype:'text',text:{content:'你好'}});
  assert.deepEqual(bot.events[0].referrer,{groupRouting:{messageId:'platform-id',mentions:['one','二号']}});
  assert.equal(bot.events[0].mentionsSelf,true);
  assert.deepEqual(bot.events[1].referrer,{groupRouting:{mentions:[]}});
  assert.equal(bot.events[2].referrer,undefined);
});

it('企微状态模式持续更新同一条流，终稿不含工具和思考内容',async t=>{
  const {frames,preview,finish,send}=await passiveFixture(t,{streaming:'status'});
  const segments=[{kind:'text',text:'过程说明'},{kind:'tool',name:'read',status:'running',args:'参数'}];
  await preview(segments);
  t.mock.timers.tick(1600);
  await setImmediate();
  assert.match(frames.at(-1).body.stream.content,/● 读取文件/u);
  segments[1].status='done';
  await preview([...segments,{kind:'reasoning',text:'私有思考'}]);
  t.mock.timers.tick(1600);
  await setImmediate();
  assert.match(frames.at(-1).body.stream.content,/✓ 读取文件/u);
  await send(await finish());
  t.mock.timers.tick(20000);
  await setImmediate();
  const streams=frames.slice(1).map(f=>f.body.stream);
  assert.equal(new Set(streams.map(s=>s.id)).size,1);
  assert.doesNotMatch(JSON.stringify(streams),/过程说明|参数|私有思考/u);
  assert.equal(streams.at(-1).content,'最终答复');
  assert.equal(streams.at(-1).finish,true);
});
