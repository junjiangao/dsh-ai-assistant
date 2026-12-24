import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { apply as nativeIm } from '../../assistant-native-im/src/index.js';
import { apply as telegram } from '../src/native.js';

const {Context,Satori} = createRequire(import.meta.resolve('@junjiangao/assistant-native-im/package.json'))('@deepseek-ai/cordis-plugin-im-core');

async function setup(t) {
  const dshHome=mkdtempSync(join(tmpdir(),'web-topics-'));
  t.after(()=>rmSync(dshHome,{recursive:true,force:true}));
  const bot='telegram:101', source='im-connector:one';
  const connector={id:'one',satoriId:bot,enabled:true};
  const grant={bot,users:['41','42'],writable:true,dispatch:{output:'assistant-final'}};
  const records=new Map(), chats=new Map();
  function add(chatId,thread,chatType='direct') {
    const sessionId='s'+records.size;
    const key=bot+'|'+(thread ? chatId+'#'+thread : chatId);
    const ref=thread ? {id:chatId+'#'+thread,type:'thread',parent:{id:chatId,type:chatType},rootMessageId:thread} : {id:chatId,type:chatType};
    chats.set(key,{key,bot,source,ref,...(thread ? {parent:bot+'|'+chatId} : {})});
    records.set(sessionId,{owner:'assistant-native-im',sessionId,chat:key,
      meta:{bot,source,chatId:ref.id,chatType:ref.type,...(thread ? {parentChatId:chatId,rootMessageId:thread} : {}),senderId:chatId,persona:'private-persona'}});
  }
  add('42');add('42','5');add('41');add('43');add('-17',undefined,'group');
  const state={capability:true,creates:[],probes:0};
  const ok=result=>Response.json({ok:true,result});
  t.mock.method(globalThis,'fetch',async(url,{signal,body})=>{
    switch (String(url).split('/').at(-1)) {
      case 'getMe':
        state.probes++;
        state.beforeCapability?.();
        return ok({id:101,is_bot:true,username:'fixture',has_topics_enabled:state.capability});
      case 'getUpdates':
        return new Promise(resolve=>{
          state.poll=updates=>resolve(ok(updates));
          state.advanced?.resolve();
          signal.addEventListener('abort',()=>resolve(ok([])),{once:true});
        });
      case 'createForumTopic':
        state.creates.push(JSON.parse(body));
        if (state.unknown) throw Error('mock interrupted response');
        if (state.declined) return Response.json({ok:false,error_code:400},{status:400});
        return ok({message_thread_id:90+state.creates.length});
      default:return ok(true);
    }
  });

  let platform,route,command,trigger;
  const ctx={
    im:{sources:new Map([[source,grant]]),outputs:{register(){return ()=>{};}},
      chat:key=>chats.get(key),
      sessions:{get:id=>records.get(id),list:({owner})=>[...records.values()].filter(row=>row.owner===owner)}},
    imConnector:{list:()=>[connector],registerPlatform(spec){platform=spec;return ()=>{};}},
    assistantRuntime:{dshHome},get:key=>ctx[key],provide(key,value){ctx[key]=value;},
    effect:fn=>fn(),logger:{warn:assert.fail},on(){}
  };
  nativeIm(ctx);
  ctx.assistantNativeIm.commandTrigger=()=>trigger;
  ctx.commands={register(spec){command=spec;return ()=>{};}};
  ctx.webServer={protocol:'http:',register(spec){route=spec;return ()=>{};}};
  ctx.inject=(keys,apply)=>apply(ctx);
  telegram(ctx,{passthrough:['topic']});
  assert.equal(route.auth,'required');
  assert.equal(route.kind,'exact');
  assert.equal(route.path,'/assistant-settings/telegram-topics');
  assert.equal(command.name,'topic');
  const satori=new Context();
  await satori.plugin(Satori);
  const connection=new platform.adapter(satori,platform.adapterConfig({appId:'101'},platform.options({}),'101:fixture'));
  await connection.start();
  t.after(()=>connection.dispose());
  async function request(edit,{principal='owner',origin='http://localhost:3080'}={}) {
    const req=Readable.from(edit ? [JSON.stringify(edit)] : []);
    req.method=edit?'POST':'GET';
    req.headers={host:'localhost:3080',origin,'content-type':'application/json'};
    const res={
      writeHead(status,headers){this.status=status;this.headers=headers;},
      end(value){this.body=JSON.parse(value);}
    };
    await route.handler(req,res,{principal:{kind:principal}});
    assert.equal(res.headers['Cache-Control'],'no-store');
    return res;
  }
  async function im(rawInput) {
    trigger={chat:{bot,key:bot+'|42',source,ref:{id:'42',type:'direct'}},key:'message:'+rawInput,
      sender:{id:'42'},command:{name:'topic',rawInput}};
    return (await command.handler({agent:{id:'s0'}})).text;
  }
  let updateId=0;
  async function feed(...messages) {
    state.advanced=Promise.withResolvers();
    state.poll(messages.map(message=>({update_id:++updateId,message:{message_id:updateId,...message}})));
    await state.advanced.promise;
  }
  return {state,connector,grant,request,im,feed};
}

test('Web owner lists current writable private chats once, and rechecks native admission after getMe',async t=>{
  const {state,request,connector,grant}=await setup(t);
  const before=state.probes;
  const {body}=await request();
  assert.equal(state.probes,before+1);
  assert.deepEqual(body.entries.map(row=>row.chatId),['42','41']);
  assert.doesNotMatch(JSON.stringify(body),/private-persona|fixture|im-connector/);
  const edit={id:body.entries[0].id,name:'读书',requestId:randomUUID()};
  assert.equal((await request(undefined,{principal:'guest'})).status,403);
  assert.equal((await request(edit,{origin:'http://localhost:3081'})).status,403);
  assert.equal((await request({...edit,chatId:'42'})).status,400);
  state.capability=false;
  assert.equal((await request()).body.entries[0].hasTopics,false);
  assert.match((await request(edit)).body.message,/BotFather/u);
  state.capability=true;
  state.beforeCapability=()=>{grant.writable=false;};
  assert.equal((await request(edit)).status,409);
  assert.deepEqual((await request()).body.entries,[]);
  grant.writable=true;
  state.beforeCapability=undefined;
  connector.enabled=false;
  assert.equal((await request(edit)).status,409);
  assert.deepEqual(state.creates,[]);
});

test('native Telegram Bot API mock: Web and IM share private records and never repeat an uncertain create',async t=>{
  const {request,state,im}=await setup(t);
  const {id}=(await request()).body.entries[0];
  const edit={id,name:'读书',requestId:randomUUID()};
  assert.equal((await request(edit)).body.confirmed,true);
  assert.equal((await request(edit)).body.confirmed,true);
  assert.deepEqual(state.creates,[{chat_id:42,name:'读书'}]);
  assert.match(await im('list'),/91 · 读书/u);
  assert.match(await im('new 文档'),/92/u);
  const entries=(await request()).body.entries;
  assert.deepEqual(entries[0].topics,[{id:'91',name:'读书'},{id:'92',name:'文档'}]);
  assert.deepEqual(entries[1].topics,[]);
  state.unknown=true;
  const pending={id,name:'跟进',requestId:randomUUID()};
  assert.equal((await request(pending)).body.confirmed,false);
  state.unknown=false;
  assert.match((await request(pending)).body.message,/待核对/u);
  assert.equal(state.creates.length,3);
  state.declined=true;
  const retry={id,name:'例会',requestId:randomUUID()};
  assert.equal((await request(retry)).body.confirmed,false);
  state.declined=false;
  assert.equal((await request(retry)).body.confirmed,true);
});

test('private Telegram service messages update exact topic IDs for admitted users, never infer from ordinary text',async t=>{
  const {request,state,grant,im,feed}=await setup(t);
  const base={chat:{type:'private',id:42},from:{id:42,is_bot:false},message_thread_id:5};
  await feed({...base,forum_topic_created:{name:'参考资料'}});
  assert.match(await im('list'),/5 · 参考资料/u);
  await feed({...base,forum_topic_edited:{name:'归档'}},
    {...base,message_thread_id:6,text:'普通文本'},
    {...base,message_thread_id:7,forum_topic_edited:{icon_custom_emoji_id:'12'}});
  assert.deepEqual((await request()).body.entries[0].topics,[{id:'5',name:'归档'}]);
  grant.writable=false;
  await feed({...base,forum_topic_edited:{name:'不可写时忽略'}});
  grant.writable=true;
  assert.match(await im('list'),/5 · 归档/u);
  const edit={id:(await request()).body.entries[0].id,name:'新建',requestId:randomUUID()};
  await request(edit);
  await feed({...base,message_thread_id:91,forum_topic_edited:{name:'更新名称'}});
  const replay=await request(edit);
  assert.deepEqual(replay.body.topics,[{id:'5',name:'归档'},{id:'91',name:'更新名称'}]);
  assert.equal(state.creates.length,1);
});

test('settings.section → 消息展示：按需加载 Telegram 私聊话题和可选的 Web 根会话接入，提交当前入口而非任意聊天 ID',async t=>{
  const {request,state,im}=await setup(t);
  const requests=[];
  const edits=[];
  let canAdopt=false;
  const fetch=async(url,options={})=>{
    if(url==='/assistant-settings/agent') return Response.json({capabilities:{channels:true},
      roles:[{id:'default'}],workspaces:{default:'/mock'},bindings:[
        {roleId:'default',channel:'telegram',account:'101',chatId:'42',threadId:'5',mode:'fixed'},
        {roleId:'other',channel:'telegram',account:'101',chatId:'41',mode:'default'}
      ]});
    if(url==='/assistant-settings/entries') {
      if (options.method!=='POST') return Response.json({canAdopt,entries:[
        {id:'entry',revision:'revision',bot:'telegram:101',chatId:'42',threadId:'5',controls:[]}
      ]});
      const edit=JSON.parse(options.body);
      edits.push(edit);
      return Response.json(edit.target ? {sessionId:edit.target} : {
        lanes:[{id:'lane',sender:'123',role:'default',previous:'im-original',group:true}]
      });
    }
    assert.equal(url,'/assistant-settings/telegram-topics');
    const edit=options.body && JSON.parse(options.body);
    requests.push(edit);
    const {status,body}=await request(edit);
    return Response.json(body,{status});
  };
  // Exercise the shipped client factory and its callbacks with a tiny, headless
  // DSH slot/React host. No browser, visual CSS assertions or live platform.
  let client,section,hooks,cursor;
  const states=new Map();
  const react={
    createElement:(type,props,...children)=>({type,props:props??{},children:children.flat(Infinity).filter(Boolean)}),
    useId:()=> 'test',
    useEffect(fn){const i=cursor++;if(!hooks[i]){hooks[i]=true;t.after(fn());}},
    useRef(value){return hooks[cursor++]??={current:value};},
    useState(value){const cells=hooks,i=cursor++;if(!(i in cells))cells[i]=typeof value==='function'?value():value;return [cells[i],next=>{cells[i]=next;}];}
  };
  const window={__ModuleLoader__:{load(module){client=module.factory(key=>key==='react'?react:{Button:'button'});}}};
  runInNewContext(readFileSync(new URL('../../assistant-startup/client.js',import.meta.url),'utf8'),
    {window,fetch,AbortController,crypto:{randomUUID}});
  client.apply({slots:{inject:(_,callback)=>callback(),register:(_,component)=>{section=component;}}});
  function render(component,props) {
    if (!states.has(component)) states.set(component,[]);
    hooks=states.get(component);cursor=0;
    return component(props);
  }
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  function find(root,match) {
    if (match(root)) return root;
    for(const child of root.children??[]) {
      const result=find(child,match);
      if(result) return result;
    }
  }
  render(section);await tick();
  const roles=find(render(section),el=>el.props?.role==='tabpanel' && !el.props.hidden).children[0];
  const roleCard=()=>render(roles.type,roles.props);
  find(roleCard(),el=>el.props?.['aria-label']==='编辑 默认角色').props.onClick();
  assert.ok(find(roleCard(),el=>el==='telegram / 101 / 聊天 42 / 话题 5 / 固定角色'));
  find(render(section),el=>el.props?.role==='tab' && el.children.includes('消息展示')).props.onClick();
  const panel=find(render(section),el=>el.props?.role==='tabpanel' && !el.props.hidden);
  const entry=panel.children[0].type;
  const topics=find(render(entry),el=>el.type?.name==='TelegramTopics').type;
  const details=render(topics);
  assert.deepEqual(requests,[]);
  details.props.onToggle({currentTarget:{open:true}});
  await tick();
  const field=label=>find(render(topics),el=>el.props?.label===label).props.control;
  const select=field('选择机器人和私聊');
  const chosen=select.children.find(option=>option.children.includes('telegram:101 / 41')).props.value;
  select.props.onChange({target:{value:chosen}});
  field('话题名称').props.onChange({target:{value:'  讨论  '}});
  const button=find(render(topics),el=>el.type==='button' && el.children.includes('创建话题'));
  assert.equal(button.props.disabled,false);
  button.props.onClick();
  await tick();
  assert.deepEqual(Object.keys(requests[1]).sort(),['id','name','requestId']);
  assert.deepEqual(state.creates,[{chat_id:41,name:'讨论'}]);
  assert.equal(field('话题名称').props.value,'');
  assert.ok(find(render(topics),el=>el==='讨论 · 话题 ID 91'));
  assert.match(await im('list'),/尚无/u);

  const view=()=>find(render(entry),el=>el.type?.name==='AdoptRoot');
  assert.equal(view(),undefined);
  canAdopt=true;
  find(render(entry),el=>el.type==='button' && el.children.includes('重新载入')).props.onClick();
  await tick();
  const adopt=()=>render(view().type,view().props);
  assert.deepEqual(edits,[]);
  adopt().props.onToggle({currentTarget:{open:true}});
  await tick();
  assert.deepEqual(edits,[{id:'entry',revision:'revision'}]);
  const control=label=>find(adopt(),el=>el.props?.label===label).props.control;
  const submit=()=>find(adopt(),el=>el.type==='button' && el.children.includes('接入原会话'));
  control('选择发送者、角色和当前会话').props.onChange({target:{value:'lane'}});
  control('Web 根会话 ID').props.onChange({target:{value:' session-existing '}});
  assert.ok(find(adopt(),el=>typeof el==='string' && el.includes('回复对群内成员可见')));
  assert.equal(submit().props.disabled,true);
  find(adopt(),el=>el.props?.type==='checkbox').props.onChange({target:{checked:true}});
  assert.equal(submit().props.disabled,false);
  submit().props.onClick();
  await tick();
  assert.deepEqual(edits[1],{id:'entry',revision:'revision',lane:'lane',target:'session-existing',confirmed:'group'});
  assert.ok(find(adopt(),el=>typeof el==='string' && el.includes('已接入原会话 session-existing')));
});
