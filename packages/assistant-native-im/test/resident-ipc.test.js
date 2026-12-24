import { fork } from 'node:child_process';
import { EventEmitter,once } from 'node:events';
import { createInterface } from 'node:readline';
import { existsSync,mkdtempSync,readFileSync,rmSync,statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createResidentIngress } from '../src/resident-ingress.js';
import { bindResidentChild } from '../src/resident-ipc.js';
import { buildTelegram } from '../../channel-telegram/src/platform.js';
import { buildDiscord } from '../../channel-discord/src/platform.js';
import { buildWecom } from '../../channel-wecom/src/platform.js';

async function fixture(t,payloadMode='text-only',directory=mkdtempSync(join(tmpdir(),'resident-process-')),platform) {
  const accounts=['telegram:1','telegram:2','wecom:3','discord:4',
    ...(payloadMode==='bounded-media' ? ['wecom:5','discord:6','wecom:7'] : [])].map((bot,i)=>
    ({source:'im-connector:'+i,bot,revision:'test-'+i}));
  const ingress=createResidentIngress({directory,accounts,retentionMs:60000,payloadMode});
  const children=[], hooks=[], calls=[], sends=[];
  const f={ingress,calls,sends,directory};
  t.after(async()=>{
    for (const {child} of children) {
      if (child.exitCode===null && child.signalCode===null) {
        child.kill();
        await once(child,'exit');
      }
    }
    await ingress.close();
    rmSync(directory,{recursive:true,force:true});
  });
  for (const [i,account] of accounts.entries()) await ingress.start(account,link=>{
    hooks.push(link);
    const client=platform?.(i,link);
    if (client) return client;
    return {
      async start(){calls.push(['start',i]);link.status('online');},
      async stop(){calls.push(['stop',i]);},
      residentFileUpload:i===2 || i===4, // account 7 models a bridge
      async readResource(id) {return f.read?.(i,id);},
      async send(target,input) {
        sends.push([i,target.chat.id,target.chat.rootMessageId,input.text]);
        return f.override ? await f.override(i,input) : [{id:'confirmed'}];
      }
    };
  });
  f.emit=(i,id,fields={})=>hooks[i].emit({id,eventId:'event:'+id,chat:{id:'chat#topic',type:'thread',parent:{id:'chat',type:'group'},rootMessageId:'topic'},
    sender:{id:'one'},text:'example',...fields});
  f.worker=async generation=>{
    const path=payloadMode==='text-only' ? './fixtures/resident-worker.mjs' : './fixtures/resident-media-worker.mjs';
    const child=fork(fileURLToPath(new URL(path,import.meta.url)),
      [generation,...accounts.map(a=>JSON.stringify(a))],{stdio:['pipe','pipe','inherit','ipc'],env:{},execArgv:[]});
    children.push({child});
    const messages=[];
    createInterface({input:child.stdout}).on('line',line=>messages.push(JSON.parse(line)));
    const processPort=bindResidentChild(ingress,generation,child,3000);
    const member={child,messages,processPort};
    let sequence=0;
    member.send=async(cmd,arg)=>{
      const id=++sequence;
      child.stdin.write(JSON.stringify([id,cmd,arg])+'\n');
      let reply;
      await t.waitFor(()=>{
        reply=messages.find(m=>['response','error'].includes(m[0])&&m[1]===id);
        assert.ok(reply);
      });
      return reply.slice(2);
    };
    await t.waitFor(()=>assert.deepEqual(messages[0],['mounted',child.pid]));
    return member;
  };
  return f;
}

test('different OS workers reuse the same resident account sessions; held frames follow only the new generation',
  {timeout:12000},async t=>{
    const f=await fixture(t);
    const old=await f.worker('old'), next=await f.worker('new');
    assert.notEqual(old.child.pid,next.child.pid);
    assert.equal((await next.send('send',{text:'standby'}))[0],'no');
    await f.ingress.resumeVerified('old',()=>true);
    await f.emit(0,'first');
    await t.waitFor(()=>assert.deepEqual(old.messages.find(m=>m[0]==='received'),['received','telegram:1','first','topic']));
    assert.deepEqual(await old.send('send',{text:'confirmed'}),[[{id:'confirmed'}]]);
    assert.equal((await old.send('send',{text:'unsupported',file:{path:'/not-read'}}))[0],'no');
    await assert.rejects(f.emit(0,'media',{attachments:[{id:'x',kind:'file'}]}),{published:'no'});
    f.ingress.pause('old');
    await f.ingress.waitAccepted('old');
    for (let i=0;i<4;i++) await f.emit(i,'held-'+i);
    await f.ingress.drain('old');
    await old.send('close');
    const supervisor=Promise.withResolvers();
    const verifying=Promise.withResolvers();
    const switching=f.ingress.resumeVerified('new',()=>{
      assert.equal(f.ingress.snapshot().fenced,true);
      verifying.resolve();
      return supervisor.promise;
    });
    await verifying.promise;
    assert.equal((await next.send('send',{text:'before host readback'}))[0],'no');
    assert.equal(next.messages.some(m=>m[0]==='received'),false);
    supervisor.resolve(true);
    await switching;
    f.ingress.detach('old');
    await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
    assert.deepEqual(next.messages.filter(m=>m[0]==='received').map(m=>m.slice(1,3)).sort(),
      [['discord:4','held-3'],['telegram:1','held-0'],['telegram:2','held-1'],['wecom:3','held-2']]);
    assert.equal((await old.send('send',{text:'late'}))[0],'no');
    assert.deepEqual(f.sends,[[0,'chat#topic','topic','confirmed']]);
    assert.deepEqual(f.calls,[['start',0],['start',1],['start',2],['start',3]]);
  });

test('lost native intake receipt fences the dead worker, keeps the staged frame and refuses automatic transfer',
  {timeout:12000},async t=>{
    const f=await fixture(t);
    const old=await f.worker('old');
    await f.ingress.resumeVerified('old',()=>true);
    await old.send('hold');
    await f.emit(0,'uncertain');
    await t.waitFor(()=>assert.ok(old.messages.some(m=>m[0]==='received')));
    const exit=once(old.child,'exit');
    old.child.stdin.write('[9,"exit"]\n');
    await exit;
    await t.waitFor(()=>assert.equal(f.ingress.snapshot().uncertain,1));
    const next=await f.worker('new');
    assert.throws(()=>f.ingress.resume('new'),{published:'no'});
    assert.equal(f.ingress.snapshot().paused,true);
    assert.equal(f.ingress.snapshot().fenced,true);
    assert.equal(next.messages.some(m=>m[0]==='received'),false);
  });

test('published parts survive an incomplete response, and an in-flight platform send is not repeated after child exit',
  {timeout:12000},async t=>{
    const f=await fixture(t);
    const old=await f.worker('old');
    await f.ingress.resumeVerified('old',()=>true);
    f.override=()=>{throw Object.assign(Error('platform-specific secret details'),{published:'unknown',parts:[{id:'first-part'}]});};
    assert.deepEqual(await old.send('send',{text:'partial'}),['unknown',[{id:'first-part'}]]);
    const finished=Promise.withResolvers();
    f.override=()=>finished.promise;
    old.child.stdin.write('[99,"send",{"text":"already issued"}]\n');
    await t.waitFor(()=>assert.equal(f.sends.length,2));
    const exit=once(old.child,'exit');
    old.child.kill();
    await exit;
    assert.equal(f.ingress.snapshot().fenced,true);
    assert.equal(f.ingress.snapshot().inflight,1);
    finished.resolve([{id:'late-confirmation'}]);
    await t.waitFor(()=>assert.equal(f.ingress.snapshot().inflight,0));
    assert.equal(f.sends.length,2);
    assert.equal(f.ingress.snapshot().online,false);
    const next=await f.worker('new');
    assert.throws(()=>f.ingress.resume('new'),{published:'no'});
    assert.equal(next.messages.some(m=>m[0]==='received'),false);
  });

test('two accounts per platform publish prepared bytes over IPC; partial physical receipts are never replayed',
  {timeout:16000},async t=>{
    const f=await fixture(t,'bounded-media'),worker=await f.worker('media');
    await f.ingress.resumeVerified('media',()=>true);
    const staged=[];
    f.override=(index,input)=>{
      const files=input.album ?? [input.file];
      for (const file of files) {
        staged.push([index,file.path,file.name,readFileSync(file.path).toString(),statSync(file.path).mode&0o777]);
      }
      return files.map((_,n)=>({id:index+':'+n}));
    };
    for (let index=0;index<6;index++) {
      const name='附件'+index+'.txt';
      assert.deepEqual(await worker.send('file',{index,name}),[[index+':0']]);
      const [account,path,sent,body,mode]=staged[index];
      assert.deepEqual([account,sent,body,mode],[index,name,name,0o600]);
      assert.equal(existsSync(path),false);
    }
    assert.deepEqual(f.sends.map(v=>v.slice(0,3)),[0,1,2,3,4,5].map(i=>[i,i<2?'42#7':'42',i<2?'7':undefined]));
    const album={index:0,album:['a.png','b.png']};
    assert.deepEqual(await worker.send('file',album),[['0:0','0:1']]);
    assert.deepEqual(staged.slice(-2).map(v=>v[3]),album.album);
    f.override=()=>[{id:'only-one'}];
    assert.deepEqual(await worker.send('file',album),['unknown',['only-one']]);
    f.override=()=>{throw Object.assign(Error('unconfirmed'),{published:'no',parts:[{id:'first'}]});};
    assert.deepEqual(await worker.send('file',{index:5,name:'report.txt'}),['unknown',['first']]);
    f.override=()=>[];
    assert.deepEqual((await worker.send('file',{index:4,name:'pending.txt'}))[0],'unknown');
    assert.equal(f.sends.length,10);
  });

test('sealed Telegram and Discord media survive a worker change on one resident; no side reads on standby or other accounts',
  {timeout:16000},async t=>{
    const f=await fixture(t,'bounded-media');
    const old=await f.worker('first'),next=await f.worker('second');
    const reads=[];
    f.read=(index,id)=>{
      reads.push([index,id]);
      if (index===3) return new Response('discord',{headers:{'content-type':'audio/wav; charset=binary'}});
      return {body:Buffer.from('telegram'),mime:'image/png'};
    };
    await f.ingress.resumeVerified('first',()=>true);
    await f.emit(0,'42:8',{chat:{id:'42',type:'direct'},attachments:[{id:'tg_abcd',kind:'img',name:'one.png'}]});
    await f.emit(3,'11',{chat:{id:'42',type:'group'},attachments:[{id:'42.11.15',kind:'audio'}]});
    await t.waitFor(()=>assert.equal(f.ingress.snapshot().pending,0));
    assert.equal(f.ingress.snapshot().uncertain,0);
    const getHandle=bot=>{
      const url=old.messages.find(m=>m[0]==='received' && m[1]===bot)[3];
      assert.match(url,/\/assistant-assets\/r1\.[A-Za-z0-9_-]+$/u);
      return url.split('/').at(-1);
    };
    const tg={index:0,handle:getHandle('telegram:1')},dc={index:3,handle:getHandle('discord:4')};
    assert.equal((await next.send('read',tg))[0],'no');
    assert.equal((await old.send('read',{...tg,index:1}))[0],'no');
    assert.equal((await old.send('read',{...dc,index:5}))[0],'no');
    assert.deepEqual(reads,[]);
    assert.deepEqual(await old.send('read',tg),[200,'image/png','telegram']);
    f.ingress.pause('first');
    await f.ingress.drain('first');
    assert.equal((await old.send('read',tg))[0],'no');
    await old.send('close');
    await f.ingress.resumeVerified('second',()=>true);
    f.ingress.detach('first');
    assert.deepEqual(await next.send('read',tg),[200,'image/png','telegram']);
    assert.deepEqual(await next.send('read',dc),[200,'audio/wav','discord']);
    assert.deepEqual(reads,[[0,'tg_abcd'],[0,'tg_abcd'],[3,'42.11.15']]);
    f.read=()=>new Response(Buffer.alloc(128*1024+1));
    assert.equal((await next.send('read',dc))[0],'no');
    f.read=()=>undefined;
    assert.equal((await next.send('read',tg))[0],404);
    f.ingress.pause('second');
    await f.ingress.drain('second');
    await next.send('close');
    await f.ingress.close();
    const reopened=await fixture(t,'bounded-media',f.directory);
    const replacement=await reopened.worker('restarted');
    await reopened.ingress.resumeVerified('restarted',()=>true);
    reopened.read=()=>reads.push('unexpected');
    assert.equal((await replacement.send('read',tg))[0],'no');
    assert.equal(reads.length,3);
    await reopened.ingress.close();
  });

test('media limits and ephemeral capabilities are denied before publication or intake acknowledgment',
  {timeout:16000},async t=>{
    const f=await fixture(t,'bounded-media'),worker=await f.worker('bounded');
    await f.ingress.resumeVerified('bounded',()=>true);
    const no={published:'no'};
    await assert.rejects(f.emit(2,'temporary',{attachments:[{id:'ephemeral',kind:'audio'}]}),no);
    assert.equal(await f.emit(3,'action',{button:{chat:{id:'42'},message:{id:'1'}}}),false);
    assert.equal(f.ingress.snapshot().pending,0);
    assert.equal(f.ingress.snapshot().uncertain,0);
    assert.equal((await worker.send('file',{index:1,name:'large.txt',size:128*1024+1}))[0],'no');
    assert.equal((await worker.send('file',{index:6,name:'bridge.txt'}))[0],'no');
    assert.equal((await worker.send('card',{index:0,name:'attachment.txt'}))[0],'no');
    for (const fields of [
      {index:0,input:{text:'answer',quote:'42:8'}},
      {index:1,input:{text:'preview',preview:true}},
      {index:2,input:{text:'preview'},target:{referrer:{wecomEdit:'transient'}}},
      {index:3,input:{text:'action',buttons:[{id:'choice',label:'选择'}]}},
      {index:4,input:{text:'report',file:{path:'report.txt'}}}
    ]) assert.equal((await worker.send('raw',fields))[0],'no');
    assert.equal(f.sends.length,0);
    assert.deepEqual(await worker.send('file',{index:4,name:'boundary.txt',size:128*1024}),[['confirmed']]);
    assert.equal(f.sends.length,1);
  });

test('opt-in live worker carries only this prompt’s Telegram and Discord controls, and WeCom text answers',
  {timeout:16000},async t=>{
    const telegram=[],acks=[],discord=[],wecom=[];
    let update,dispatch;
    const f=await fixture(t,'bounded-interactions',undefined,(i,link)=>{
      if (i===0) return buildTelegram({...link,appId:'1',secret:'fixture',options:{markdown:false}},{
        sleep:async()=>{},transport:{
          async getMe(){return {id:1,is_bot:true,username:'FixtureBot'};},
          async getUpdates({signal}) {
            return new Promise(resolve=>{
              update=value=>resolve([value]);
              signal.addEventListener('abort',()=>resolve([]),{once:true});
            });
          },
          async sendMessage(input){telegram.push(input);return {message_id:100+telegram.length};},
          async answerCallbackQuery(input){acks.push(input);},
          stop(){}
        }
      });
      if (i===3) return buildDiscord({...link,appId:'4',secret:'fixture'},{
        async gateway(_,receive,report){dispatch=receive;report(true);},
        async rest(method,path,body){
          if (method==='GET') return {id:'4'};
          discord.push({path,body});return {id:String(700+discord.length)};
        }
      });
      if (i===2) return buildWecom({...link,appId:'3',secret:JSON.stringify({
        bridgeSendUrl:'http://127.0.0.1:9911/out',bridgeKey:'fixture'
      })},{
        serverFactory:()=>Object.assign(new EventEmitter(),{listen(_port,_host,done){done();},address:()=>null}),
        async fetchImpl(_url,opts){wecom.push(JSON.parse(opts.body));return Response.json({id:'wc-1'});}
      });
    });
    const old=await f.worker('live'), next=await f.worker('replacement');
    await f.ingress.resumeVerified('live',()=>true);
    const tgChat={id:-42,type:'supergroup',is_forum:true};
    update({update_id:1,message:{chat:tgChat,message_id:5,message_thread_id:7,from:{id:17},text:'/run@FixtureBot'}});
    await dispatch('MESSAGE_CREATE',{type:0,id:'45',author:{id:'17'},channel_id:'42',content:'问题'});
    const wc={chat:{id:'alice',type:'direct'},sender:{id:'alice'}};
    await f.emit(2,'wc-in',wc);
    await t.waitFor(()=>assert.equal(old.messages.filter(m=>m[0]==='received').length,3));
    const ask=async(cmd,index,origin)=>{
      const [session]=await old.send(cmd,{index,origin});
      await t.waitFor(()=>assert.ok(old.messages.some(m=>m[0]==='announced' && m[1]===session),
        JSON.stringify(old.messages)));
      return session;
    };
    const tg=await ask('approval',0,'-42:5');
    assert.deepEqual([telegram[0].chatId,telegram[0].threadId,telegram[0].replyTo],[-42,7,'5']);
    const click=(id,card)=>update({update_id:id,callback_query:{id:String(id),from:{id:17},
      message:{chat:tgChat,message_id:101+card,message_thread_id:7,from:{id:1}},
      data:telegram[card].keyboard.inline_keyboard[0][0].callback_data}});
    click(2,0);
    await t.waitFor(()=>assert.equal(acks.length,1));
    assert.equal(acks[0].text,undefined);
    const dc=await ask('question',3,'45');
    assert.equal(discord[0].body.message_reference.message_id,'45');
    const choose=(id,card)=>dispatch('INTERACTION_CREATE',{type:3,id,application_id:'4',channel_id:'42',
      message:{id:String(701+card)},user:{id:'17'},token:'fixture',
      data:{component_type:2,custom_id:discord[card].body.components[0].components[1].custom_id}});
    await choose('900',0);
    await choose('900',0);
    assert.equal(discord[1].body.type,6);
    const text=await ask('question',2,'wc-in');
    assert.equal(wecom[0].chatId,'alice');
    const code=/\/answer ([a-f0-9]{12})/u.exec(wecom[0].text)[1];
    await f.emit(2,'wc-answer',{...wc,text:'/answer '+code+' 1'});
    await t.waitFor(()=>assert.equal(old.messages.filter(m=>m[0]==='settled').length,3));
    assert.deepEqual(Object.fromEntries(old.messages.filter(m=>m[0]==='settled').map(m=>m.slice(1))),{
      [tg]:'allowed-once',[dc]:{answers:[{id:'format',selected:['表格']}]},[text]:{answers:[{id:'format',selected:['文字']}]}
    });
    await ask('approval',0,'-42:5');
    await ask('question',3,'45');
    f.ingress.pause('live');
    await f.ingress.waitAccepted('live');
    await f.ingress.drain('live');
    await old.send('close');
    await f.ingress.resumeVerified('replacement',()=>true);
    click(3,1);
    await choose('901',2);
    await t.waitFor(()=>assert.equal(acks.length,2));
    assert.match(acks[1].text,/失效/u);
    assert.equal(discord.at(-1).body.type,4);
    assert.equal(discord.at(-1).body.data.flags,64);
    assert.equal(f.ingress.snapshot().pending,0);
    assert.equal(f.ingress.snapshot().uncertain,0);
    assert.equal(next.messages.some(m=>m[0]==='button'),false);
    assert.equal(old.messages.filter(m=>m[0]==='button').length,2);
  });

test('opt-in interactions retain quoted attachment placement but not transient previews or mixed cards',
  {timeout:10000},async t=>{
    const f=await fixture(t,'bounded-interactions'),worker=await f.worker('bounded');
    await f.ingress.resumeVerified('bounded',()=>true);
    const inputs=[];
    f.override=async(_,input)=>{inputs.push(input);return [{id:'42:20'}];};
    for (const args of [
      {index:0,input:{text:'尚在输出'},target:{referrer:{telegramEdit:'transient'}}},
      {index:2,input:{text:'尚在输出'},target:{referrer:{wecomEdit:'transient'}}},
      {index:1,input:{text:'preview',preview:true}},
      {index:0,input:{text:'旧话题',quote:'42:5'},target:{referrer:{chat:'42',message:'42:5',thread:'9'}}}
    ]) assert.equal((await worker.send('raw',args))[0],'no');
    assert.equal((await worker.send('card',{index:0,name:'attachment.txt'}))[0],'no');
    assert.deepEqual(f.sends,[]);
    assert.deepEqual(await worker.send('file',{index:0,name:'report.txt',quote:'42:5',
      target:{chat:{id:'42#7',type:'thread',parent:{id:'42',type:'direct'},rootMessageId:'7'},referrer:{chat:'42',message:'42:5'}}}),[['42:20']]);
    assert.equal(inputs[0].quote,'42:5');
    assert.equal(f.sends[0][2],'7');
    assert.equal(existsSync(inputs[0].file.path),false);
  });

test('a card receipt spanning a pause cannot re-arm the old controls, even on same-worker recovery',
  {timeout:10000},async t=>{
    const f=await fixture(t,'bounded-interactions'),worker=await f.worker('active');
    await f.ingress.resumeVerified('active',()=>true);
    const started=Promise.withResolvers(),finish=Promise.withResolvers();
    f.override=async()=>{started.resolve();await finish.promise;return [{id:'42:20'}];};
    const id='assistant-answer:ab12345678cd:1';
    const args={index:0,input:{text:'选项',buttons:[{id,label:'一'}]}};
    const first=worker.send('raw',args);
    await started.promise;
    f.ingress.pause('active');
    await f.ingress.waitAccepted('active');
    await f.ingress.resumeVerified('active',()=>true);
    finish.resolve();
    assert.deepEqual(await first,[true]);
    const chat={id:'42#7',type:'thread',parent:{id:'42',type:'direct'},rootMessageId:'7'};
    const click=message=>f.emit(0,'action',{eventId:'callback:100',button:{
      id,chat,time:Date.now(),user:{id:'17'},message:{chat,id:message},referrer:{chat:'42',message}
    }});
    assert.equal(await click('42:20'),false);
    f.override=async()=>[{id:'42:21'}];
    assert.deepEqual(await worker.send('raw',args),[true]);
    assert.equal(await click('42:21'),true);
    assert.equal(await click('42:21'),false);
    await t.waitFor(()=>assert.deepEqual(worker.messages.filter(m=>m[0]==='button'),[['button','telegram:1','42:21','17']]));
    assert.equal(f.ingress.snapshot().pending,0);
  });
