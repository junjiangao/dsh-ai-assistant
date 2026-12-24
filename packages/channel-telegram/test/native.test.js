import assert from 'node:assert/strict';
import { test } from 'node:test';
import { format } from 'node:util';
import { buildTelegram } from '../src/platform.js';
import { normalizeUpdate } from '../src/normalize.js';

const config = {appId:'101',secret:'101:fixture',status(){},emit:async()=>{}};
const update = {update_id:90,message:{
  from:{id:42,username:'user'},chat:{id:-200,type:'supergroup',is_forum:true},message_id:17,
  message_thread_id:9,text:'/status@AssistantBot',date:1800000000
}};

test('Telegram only ACKs after durable DSH intake and retains the same topic and command on retry', async () => {
  const offsets = [], events = [];
  const polled = Promise.withResolvers();
  const transport = {
    async getMe(){return {id:101,is_bot:true,username:'AssistantBot'};},
    async getUpdates({offset,signal}) {
      offsets.push(offset);
      if (offsets.length <= 2) return [update];
      polled.resolve();
      return new Promise(resolve=>signal.addEventListener('abort',()=>resolve([]),{once:true}));
    },
    stop(){}
  };
  const bot = buildTelegram({...config, async emit(message) {
    events.push(message);
    if (events.length === 1) throw Error('journal temporarily unavailable');
  }}, {transport,sleep:async()=>{}});
  await bot.start();
  try {
    await polled.promise;
    assert.deepEqual(offsets,[0,0,91]);
    assert.deepEqual(events[0],events[1]);
    assert.equal(events[0].eventId,'-200:17');
    assert.equal(events[0].id,'-200:17');
    assert.equal(events[0].chat.rootMessageId,'9');
    assert.equal(events[0].text,'/status');
    assert.equal(events[0].mentionsSelf,true);
  } finally { await bot.stop(); }
});

test('Telegram direct messages and General keep native reply references and lazy voice resources', async () => {
  const self = {id:'101',username:'assistantbot'};
  const event = normalizeUpdate({message:{
    ...update.message,text:'',message_thread_id:undefined,voice:{file_id:'note',mime_type:'audio/ogg'},
    reply_to_message:{message_id:16,from:{id:101},text:'问题'}
  }},self);
  assert.equal(event.chat.rootMessageId,'1');
  assert.equal(event.quote.id,'-200:16');
  assert.equal(event.attachments[0].kind,'audio');
  assert.equal(event.mentionsSelf,true);
  const direct = normalizeUpdate({message:{...update.message,message_thread_id:undefined,chat:{type:'private',id:42}}},self);
  assert.equal(direct.chat.type,'direct');
  assert.equal(direct.mentionsSelf,true);
  const calls=[];
  const transport = {
    async downloadFile({fileId}){calls.push(fileId);return {bytes:Buffer.from('voice')};},
    async sendMedia(kind, args){calls.push({kind,...args});return {message_id:23};}
  };
  const bot = buildTelegram(config,{transport});
  assert.equal((await bot.readResource('note')).body.toString(),'voice');
  const result = await bot.send({chat:event.chat,referrer:event.referrer},
    {text:'结果',quote:event.id,file:{kind:'file',path:'staged.pdf',name:'report.pdf'}});
  assert.deepEqual(result,[{id:'-200:23'}]);
  assert.equal(calls[1].threadId,undefined);
  assert.equal(calls[1].replyTo,'17');
  assert.equal(calls[1].kind,'document');
});

test('Telegram returns confirmed physical parts and does not re-send an unconfirmed final', async () => {
  const calls=[];
  const bot = buildTelegram(config,{transport:{async sendMessage(input){
    calls.push(input);
    return calls.length === 1 ? {message_id:71} : {};
  }}});
  await assert.rejects(bot.send({chat:{id:'-200#9',type:'thread',parent:{id:'-200',type:'group'},rootMessageId:'9'}},{text:'内容'.repeat(3000),quote:'-200:17'}),
    error=>error.published==='unknown' && error.parts[0].id==='-200:71');
  assert.equal(calls.length,2);
  assert.equal(calls[0].threadId,9);
  assert.equal(calls[1].replyTo,undefined);
});

test('Telegram keeps identical message numbers from different chats distinct in DSH history, receipts and replies',async()=>{
  const self={id:'101',username:'assistantbot'};
  const first=normalizeUpdate(update,self);
  const second=normalizeUpdate({message:{...update.message,chat:{id:-300,type:'group'}}},self);
  assert.notEqual(first.id,second.id);
  const calls=[];
  const bot=buildTelegram(config,{transport:{async sendMessage(input){
    calls.push([input.chatId,input.replyTo]);
    return {message_id:18};
  }}});
  const a=await bot.send({chat:first.chat},{text:'A',quote:first.id});
  const b=await bot.send({chat:second.chat},{text:'B',quote:second.id});
  assert.deepEqual([a[0].id,b[0].id],['-200:18','-300:18']);
  await assert.rejects(bot.send({chat:second.chat},{text:'A',quote:first.id}),error=>error.published==='no');
  assert.deepEqual(calls,[[-200,'17'],[-300,'17']]);
});

test('Telegram keeps every chunk and file in the quoted topic when DSH supplies only the referrer',async()=>{
  const event=normalizeUpdate(update,{id:'101',username:'assistantbot'});
  const calls=[];
  const bot=buildTelegram(config,{transport:{
    async sendMessage(input){calls.push(input);return {message_id:30+calls.length};},
    async sendMedia(kind,input){calls.push(input);return {message_id:30+calls.length};}
  }});
  const target={chat:event.chat,referrer:event.referrer};
  await bot.send(target,{text:'x'.repeat(4100),quote:event.id});
  await bot.send(target,{file:{kind:'file',path:'report.txt'},quote:event.id});
  assert.deepEqual(calls.map(input=>input.threadId),[9,9,9]);
  assert.deepEqual(calls.map(input=>input.replyTo),['17',undefined,'17']);
});

test('Telegram start() retries transient getMe network errors with backoff and logs sanitized reason', async () => {
  const waits = [], warnings = [], states = [];
  let attempts = 0;
  const proxy = 'http://alice:proxyPass99@127.0.0.1:7890';
  const token = '101:SecretBotTokenXYZ';
  const transport = {
    async getMe() {
      attempts++;
      if (attempts <= 2) {
        throw Object.assign(
          new Error(`socket hang up via ${proxy} for /bot${token}/getMe`),
          { code: 'ECONNRESET', published: 'no', kind: 'retryable' }
        );
      }
      return { id: 101, is_bot: true, username: 'AssistantBot' };
    },
    async getUpdates({ signal }) {
      return new Promise(resolve => signal.addEventListener('abort', () => resolve([]), { once: true }));
    },
    stop() {}
  };
  const bot = buildTelegram({
    appId: '101',
    secret: token,
    options: { proxy },
    emit: async () => {},
    status: state => states.push(state),
    logger: { warn: (...args) => warnings.push(format(...args)) }
  }, {
    transport,
    sleep: async (ms) => { waits.push(ms); },
    startRetries: 4,
    startBackoffMs: 250
  });
  await bot.start();
  try {
    assert.equal(attempts, 3);
    assert.deepEqual(waits, [250, 500]);
    assert.deepEqual(states, ['online']);
    assert.equal(warnings.length, 2);
    for (const line of warnings) {
      assert.match(line, /ECONNRESET/u);
      assert.ok(!line.includes(token));
      assert.ok(!line.includes('SecretBotTokenXYZ'));
      assert.ok(!line.includes('proxyPass99'));
      assert.ok(!line.includes('alice:proxyPass99'));
    }
  } finally {
    await bot.stop();
  }
});

test('Telegram start() fails immediately on 401/403/409 or identity mismatch without retrying', async () => {
  for (const code of [401, 403, 409]) {
    let attempts = 0, sleeps = 0;
    const bot = buildTelegram(config, {
      transport: {
        async getMe() {
          attempts++;
          throw Object.assign(new Error(`Telegram getMe 失败（${code}）`), { telegramCode: code, published: 'no' });
        },
        stop() {}
      },
      sleep: async () => { sleeps++; }
    });
    await assert.rejects(() => bot.start(), error => error.telegramCode === code);
    assert.equal(attempts, 1);
    assert.equal(sleeps, 0);
  }

  let mismatchAttempts = 0, mismatchSleeps = 0;
  const mismatchBot = buildTelegram(config, {
    transport: {
      async getMe() {
        mismatchAttempts++;
        return { id: 999, is_bot: true, username: 'WrongBot' };
      },
      stop() {}
    },
    sleep: async () => { mismatchSleeps++; }
  });
  await assert.rejects(() => mismatchBot.start(), /机器人身份不符/u);
  assert.equal(mismatchAttempts, 1);
  assert.equal(mismatchSleeps, 0);
});

test('Telegram stop() immediately interrupts start() during backoff sleep', async () => {
  const sleeping = Promise.withResolvers();
  let attempts = 0;
  const bot = buildTelegram(config, {
    transport: {
      async getMe() {
        attempts++;
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', published: 'no', kind: 'retryable' });
      },
      stop() {}
    },
    sleep: (_ms, signal) => new Promise((_resolve, reject) => {
      sleeping.resolve();
      signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
    }),
    startRetries: 5,
    startBackoffMs: 30_000
  });
  const starting = bot.start();
  await sleeping.promise;
  await bot.stop();
  await starting;
  assert.equal(attempts, 1);
});

test('Telegram send() logs sanitized diagnostic reason without token or proxy credentials', async () => {
  const warnings = [];
  const proxy = 'http://user1:topSecret77@127.0.0.1:7890';
  const token = '101:AnotherSecretToken99';
  const basic = Buffer.from('user1:topSecret77').toString('base64');
  const bot = buildTelegram({
    appId: '101',
    secret: token,
    options: { proxy },
    emit: async () => {},
    status() {},
    logger: { warn: (...args) => warnings.push(format(...args)) }
  }, {
    transport: {
      async sendMessage() {
        throw Object.assign(
          new Error(`POST ${proxy} Authorization Basic ${basic} /bot${token}/sendMessage failed`),
          { code: 'ECONNRESET', published: 'no', kind: 'retryable' }
        );
      }
    }
  });
  await assert.rejects(
    () => bot.send({ chat: { id: '-200', type: 'group' } }, { text: 'hello' }),
    error => error.published === 'no' && error.kind === 'retryable'
  );
  assert.equal(warnings.length, 1);
  const line = warnings[0];
  assert.match(line, /ECONNRESET/u);
  assert.match(line, /published=no/u);
  assert.match(line, /kind=retryable/u);
  assert.ok(!line.includes(token));
  assert.ok(!line.includes('AnotherSecretToken99'));
  assert.ok(!line.includes('topSecret77'));
  assert.ok(!line.includes(basic));
});
