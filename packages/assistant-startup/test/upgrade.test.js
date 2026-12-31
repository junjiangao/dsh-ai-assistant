import { homedir as userHome } from 'node:os';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMaintenance, maintenancePlan, registerUpgradeCommand } from '../src/upgrade.js';

const baseline = '0.3.0-rc.4';
const plan = {
  schema:1,target:{kind:'release',tag:'v2026.12.07.1',sha256:'b'.repeat(64)},
  dshPin:baseline,currentDsh:baseline,activeAssistant:'commit:'+'a'.repeat(40),
  mode:'maintenance',executable:true,reason:null,source:'private',unitRunning:true,
  currentGenerationId:'gen-old'
};
const line = value => 'upgrade: target-plan '+JSON.stringify(value)+'\n';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'maintenance '));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = name => join(dir,'run',name);
  const history = new Map(), calls = [], sent = [];
  const env = {PATH:'/tools:/usr/bin',PNPM_HOME:'/pnpm',DSH_BIN:'/tools/dsh',OTHER:'not needed'};
  const policy = {allow:'admins',admins:['bot|operator','second'],passthrough:['upgrade']};
  const f = {dir,file,calls,sent,policy,history,env,session:'lane',sender:'operator',thread:'topic',
    enabled:true,online:true,receipt:'confirmed',units:'',clock:12345678,plan:{...plan}};
  const services = {
    loader:{entries:()=>[{options:{name:'@deepseek-ai/dsh-im-session-commands'},fiber:{state:2,effectiveConfig:policy}}]},
    assistantNativeIm:{afterCommandReply:(id,fn)=>{f.after=fn;return true;},commandTrigger:id=>id===f.session ? f.message : undefined,
      canNotify:(_id,trigger)=>f.enabled && !f.readOnly && (trigger.chat.ref.type!=='thread' || (trigger.chat.ref.parent?.id==='chat' && trigger.chat.ref.rootMessageId==='root:'+trigger.chat.ref.id)),
      actionCard:(text,buttons)=>({text,buttons})},
    imConnector:{list:()=>[{id:'entry',satoriId:'bot',enabled:f.enabled,platform:f.platform}],state:()=>({kind:'running',status:f.online?1:0})},
    im:{history,sessions:{forChat:()=>[{sessionId:'lane'},{sessionId:'other'}]},
      async send(chat,text,options){
        sent.push({chat,text,options});
        f.onSend?.();
        if (!text.buttons) return {status:f.receipt};
        const message={key:'bot|card-'+sent.length,chat:f.message.chat,via:'self',sender:{self:true}};
        history.set(message.key,message);
        f.click=index=>({id:text.buttons[index].id,session:options.session,bot:{id:'bot'},chat:message.chat,
          user:{id:'operator'},message});
        return {status:f.receipt,message:f.noStoredCard ? undefined : message};
      }}
  };
  const ctx = {get:name=>services[name],logger:{warn(){}}};
  const runner = async (file,args)=>{
    calls.push({file,args});
    if (file===userHome()+'/.local/bin/dsh-assistant') return {ok:true,stdout:'upgrade: service internals\n'+line(f.plan)};
    if (file==='systemctl' && args.includes('list-units')) return {ok:!f.noManager,stdout:f.units};
    if (file==='systemctl' && args.includes('is-active')) return {ok:true,stdout:'active'};
    if (file==='systemd-run' && args.includes('--version')) return {ok:true,stdout:''};
    if (file==='systemd-run' && args.includes('--collect')) {
      f.started = {notice:readFileSync(f.file('upgrade-notice.json'),'utf8'),warnings:sent.length,args};
      return {ok:!f.noSpawn,stdout:''};
    }
    throw new Error('unexpected program');
  };
  f.start = ()=>{f.manager?.dispose();f.manager=createMaintenance(ctx,dir,{env,runner,now:()=>f.clock});};
  f.start();
  f.command = async input=>{
    const rawInput = input ? ' '+input : '';
    const chat={key:'bot|chat'+(f.thread ? '|thread:'+f.thread : ''),
      ref:{id:f.thread ?? 'chat',...(f.thread ? {type:'thread',parent:{id:'chat',type:'group'},rootMessageId:'root:'+f.thread} : {type:'direct'})},
      source:'im-connector:entry',bot:'bot',...(f.thread ? {parent:'bot|chat',rootMessage:'bot|root:'+f.thread} : {})};
    const message = {key:'bot|'+history.size,chat,sender:{id:f.sender},addressed:true,command:{name:'upgrade',rawInput}};
    f.message=message;
    history.set(message.key,message);
    const result=await f.manager.handler({agent:{id:f.session},rawInput,signal:new AbortController().signal});
    const after = f.after;
    f.after = undefined;
    if (after) {
      if (f.holdReply) f.release=after;
      else await after(f.replyStatus??'confirmed');
    }
    return result.text;
  };
  f.check = async ()=>{
    const text = await f.command('check');
    assert.match(text,/短暂断开.*5 分钟/u);
    assert.doesNotMatch(text,/internals/u);
    assert.match(text,/\/upgrade confirm/u);
    return 'confirm';
  };
  f.run = async ()=>{await f.check(); return f.command('confirm');};
  f.complete = (status,logPath)=>{
    const {id} = JSON.parse(f.started.notice);
    writeFileSync(file('upgrade-result.json'),JSON.stringify({
      status,summary:'local details',logPath:logPath ?? join(dir,'logs','upgrade-'+id+'.log')
    }));
  };
  return f;
}

test('only a unique, executable Rust maintenance plan is accepted',()=>{
  assert.deepEqual(maintenancePlan(line(plan)),plan);
  const git = {...plan,target:{kind:'git',commit:'a'.repeat(40)},activeAssistant:null};
  assert.deepEqual(maintenancePlan(line(git)),git);
  assert.equal(maintenancePlan(line(plan)+line(git)),undefined);
  for (const value of [{...plan,mode:'channel-online'},{...plan,executable:false},{...plan,schema:2},
    {...plan,source:'npm'},{...plan,source:'pnpm'},
    {...plan,target:{kind:'release',tag:'v1'}},{...plan,activeAssistant:undefined}]) {
    assert.equal(maintenancePlan(line(value)),undefined);
  }
});

test('同一条预检消息重投不再发卡，也不会替换原计划',async t=>{
  const f=fixture(t);
  f.platform='telegram';
  await f.check();
  const replay=await f.manager.handler({agent:{id:f.session},rawInput:' check',signal:new AbortController().signal});
  assert.match(replay.text,/已处理/u);
  assert.equal(f.sent.length,1);
  assert.match(await f.command('cancel'),/已取消/u);
});

test('缺少 Rust 工具链只给出诊断，无可确认计划',async t=>{
  const f=fixture(t);
  f.platform='telegram';
  Object.assign(f.plan,{executable:false,reason:'rust_toolchain_unavailable'});
  assert.match(await f.command(''),/Cargo.*服务未停止/u);
  assert.equal(f.sent.length,0);
  assert.match(await f.command('confirm'),/没有待确认/u);
  Object.assign(f.plan,{executable:true,reason:null,cliMethod:'source',cliVersion:'0.2.3'});
  assert.match(await f.command(''),/源码更新 CLI 至 0\.2\.3/u);
  assert.equal(f.sent.length,1);
});

test('registry handler requires a current DSH IM command, not a Web command or ambient user',async t=>{
  const f=fixture(t);
  let command,dispose;
  registerUpgradeCommand({get:()=>undefined,logger:{warn(){}},on(){},inject:(_,cb)=>cb({commands:{register:c=>{command=c;}}}),
    effect:factory=>{dispose=factory();}},f.dir);
  assert.equal(command.name,'upgrade');
  assert.equal(command.recordInput,false);
  assert.equal((await command.handler({rawInput:' check'})).kind,'error');
  dispose();
  f.policy.allow='all';
  assert.match(await f.command('check'),/仅限/u);
  assert.equal(f.calls.length,0);
});

test('preflight is read-only, cross-DSH is allowed for IM confirmation, offline service stays local',async t=>{
  const f=fixture(t);
  f.plan.dshPin='0.3.1';
  assert.match(await f.command(''),/\/upgrade confirm/u);
  assert.deepEqual(f.calls,[{file:userHome()+'/.local/bin/dsh-assistant',args:['upgrade','--dry-run','--check-target','--home',f.dir]}]);
  f.plan.dshPin=baseline;
  f.plan.currentDsh='0.3.0-rc.1';
  assert.match(await f.command('check'),/\/upgrade confirm/u);
  f.plan.currentDsh=baseline;
  f.plan.unitRunning=false;
  assert.doesNotMatch(await f.command('check'),/upgrade confirm/u);
  assert.equal(f.started,undefined);
  assert.equal(existsSync(f.file('upgrade-notice.json')),false);
});

test('confirmation binds sender, original session and topic; replacement, expiry and cancellation invalidate it',async t=>{
  const f=fixture(t);
  await f.check();
  f.sender='second';
  assert.match(await f.command('confirm'),/没有待确认/u);
  f.sender='operator'; f.thread='another';
  assert.match(await f.command('confirm'),/没有待确认/u);
  f.thread='topic'; f.session='other';
  assert.match(await f.command('confirm'),/没有待确认/u);
  f.session='lane';
  await f.check();
  f.clock+=300_000;
  assert.match(await f.command('confirm'),/过期/u);
  await f.check();
  assert.match(await f.command('cancel'),/已取消/u);
  assert.match(await f.command('confirm'),/没有待确认/u);
  assert.equal(f.started,undefined);
  assert.equal(f.sent.length,0);
});

test('do not launch if transient service, recovery, explicit warning or admin recheck is unresolved',async t=>{
  const f=fixture(t);
  f.noManager=true;
  assert.match(await f.run(),/无法核实/u);
  f.noManager=false; f.units='dsh-assistant-upgrade-test.service';
  assert.match(await f.run(),/已有/u);
  f.units='';
  mkdirSync(f.file('upgrade-transaction'),{recursive:true});
  assert.match(await f.run(),/已有/u);
  rmSync(f.file('upgrade-transaction'),{recursive:true});
  f.receipt='uncertain';
  assert.match(await f.run(),/未确认/u);
  f.receipt='confirmed'; f.onSend=()=>{f.policy.admins=[];};
  assert.match(await f.run(),/授权已变化/u);
  assert.equal(f.started,undefined);
  assert.equal(existsSync(f.file('upgrade-notice.json')),false);
});

test('same-baseline maintenance uses one fixed CLI plan, confirms warning before launch and resumes exact result upon restart',async t=>{
  const f=fixture(t);
  await f.check();
  assert.match(await f.command('confirm'),/已提交/u);
  const {notice,warnings,args}=f.started, {id,origin}=JSON.parse(notice);
  assert.equal(warnings,1);
  assert.match(f.sent[0].text,/短暂断开/u);
  assert.equal(origin.trigger.key,f.message.key);
  assert.doesNotMatch(notice,/not needed/u);
  assert.equal(args[1],'--unit=dsh-assistant-upgrade-'+id);
  assert.ok(args.includes('--setenv=DSH_ASSISTANT_UPGRADE_LOG='+join(f.dir,'logs','upgrade-'+id+'.log')));
  assert.ok(args.includes('--setenv=PNPM_HOME=/pnpm'));
  assert.ok(!args.some(arg=>arg.startsWith('--setenv=DSH_BIN=')));
  assert.ok(!args.some(arg=>arg.includes('not needed')));
  assert.deepEqual(args.slice(args.indexOf('upgrade'),args.indexOf('--expect-target')+1),
    ['upgrade','--maintenance','--sync','--expect-target']);
  assert.deepEqual(JSON.parse(args[args.indexOf('--expect-target')+1]),plan);
  assert.deepEqual(args.slice(-2),['--home',f.dir]);
  assert.match(await f.command('confirm'),/没有待确认/u);
  f.units='dsh-assistant-upgrade-'+id+'.service';
  assert.match(await f.command('status'),/正在运行/u);
  f.start();
  await f.manager.report();
  f.units=''; f.complete('committed'); f.online=false;
  await f.manager.report();
  f.online=true; f.enabled=false;
  await f.manager.report();
  f.enabled=true; f.policy.allow='all';
  await f.manager.report();
  assert.equal(f.sent.length,1);
  f.policy.allow='admins'; f.thread='elsewhere';
  assert.match(await f.command('status'),/没有关联/u);
  await f.manager.report();
  assert.equal(f.sent.length,2);
  assert.deepEqual(f.sent[1],{chat:'bot|chat|thread:topic',text:'维护升级已提交。',options:{session:'lane',
    quote:origin.trigger.key,operationId:'assistant-upgrade:'+id+':final'}});
  f.start();
  await f.manager.report();
  assert.equal(f.sent.length,2);
});

test('unfinished journal takes precedence; one pending notification then an actual rollback, never a guessed success',async t=>{
  const f=fixture(t);
  await f.run();
  f.complete('committed','old');
  mkdirSync(f.file('upgrade-transaction'));
  f.start();
  await f.manager.report();
  await f.manager.report();
  assert.equal(f.sent.length,2);
  assert.match(f.sent[1].text,/待恢复/u);
  rmSync(f.file('upgrade-transaction'),{recursive:true});
  f.complete('rolled_back');
  f.start();
  await f.manager.report();
  assert.equal(f.sent.length,3);
  assert.match(f.sent[2].text,/已回滚/u);
  assert.doesNotMatch(f.sent[2].text,/local details|logs/u);
  assert.notEqual(f.sent[1].options.operationId,f.sent[2].options.operationId);
});

test('unknown launch or mismatched result never falls back to earlier success or retries an uncertain send',async t=>{
  const f=fixture(t);
  f.noSpawn=true;
  assert.match(await f.run(),/未确认/u);
  f.complete('committed','previous');
  f.receipt='uncertain';
  await f.manager.report();
  assert.match(f.sent[1].text,/无法确认版本/u);
  f.start(); await f.manager.report();
  assert.equal(f.sent.length,2);
  assert.equal(f.calls.filter(c=>c.args.includes('--collect')).length,1);
});

test('terminal skipped and failed reports without restart remain distinct; never quote a newer trigger',async t=>{
  for (const [status,pattern] of [['skipped',/已跳过/u],['failed',/维护失败/u]]) {
    const f=fixture(t);
    await f.run(); f.complete(status);
    const message=f.message;
    f.history.delete(message.key);
    await f.manager.report();
    assert.equal(f.sent.length,1);
    f.history.set(message.key,message);
    await f.manager.report();
    assert.match(f.sent[1].text,pattern);
    assert.doesNotMatch(f.sent[1].text,/已回滚|local details/u);
  }
});

test('说明先确认，迟到、部分送达和未知结果均不能激活旧计划',async t=>{
  for (const status of ['failed','partial','uncertain',undefined]) {
    const f=fixture(t);
    f.platform='telegram'; f.holdReply=true;
    await f.check();
    assert.equal(f.sent.length,0);
    assert.match(await f.command('confirm'),/没有待确认/u);
    await f.release(status);
    assert.match(await f.command('confirm'),/没有待确认/u);
    assert.equal(f.sent.length,0);
  }
  const f=fixture(t);
  f.platform='telegram'; f.holdReply=true;
  await f.command('');
  const late=f.release;
  await f.check();
  await late('confirmed');
  assert.equal(f.sent.length,0);
  await f.release('confirmed');
  assert.equal(f.sent.length,1);
});

test('维护单元只转发需要的工具链目录',async t=>{
  const f=fixture(t);
  Object.assign(f.env,{CARGO_HOME:'/custom/cargo',RUSTUP_HOME:'/custom/rustup'});
  await f.run();
  assert.ok(f.started.args.includes('--setenv=CARGO_HOME=/custom/cargo'));
  assert.ok(f.started.args.includes('--setenv=RUSTUP_HOME=/custom/rustup'));
  assert.ok(!f.started.args.some(a=>a.includes('OTHER=')));
});

test('native Telegram card uses the checked plan, own message and original session, shares one-use state with text',async t=>{
  const f=fixture(t);
  f.platform='telegram';
  const code=await f.check();
  const card=f.sent[0];
  assert.equal(card.options.session,'lane');
  assert.equal(card.options.quote,f.message.key);
  assert.equal(card.options.thread,undefined);
  assert.equal(card.options.operationId,'assistant-upgrade:controls:'+f.message.key);
  assert.equal(card.text.text,'确认本次停机升级？');
  assert.deepEqual(card.text.buttons.map(b=>b.label),['确认停机升级','取消']);
  assert.ok(!JSON.stringify(card.text).includes(code));
  const click=f.click(0);
  await f.manager.button(click);
  await f.manager.button(click);
  assert.match(await f.command('confirm'),/没有待确认/u);
  assert.equal(f.calls.filter(c=>c.args.includes('--collect')).length,1);
  assert.equal(JSON.parse(f.started.notice).origin.trigger.key,card.options.quote);
  const launch=f.started.args;
  assert.deepEqual(JSON.parse(launch[launch.indexOf('--expect-target')+1]),plan);
});

test('a Telegram confirmation card cannot settle after authority, attribution, session or destination changes',async t=>{
  const f=fixture(t);
  f.platform='telegram';
  await f.check();
  const click=f.click(0);
  for (const change of [
    {session:undefined},{session:'other'},{user:{id:'second'}},
    {message:{...click.message,key:'other-card'}},{chat:{...click.chat,key:'bot|chat|thread:other',ref:{id:'other',type:'thread'}}},
    {chat:{...click.chat,source:'im-connector:other'}},{bot:{id:'other'}}
  ]) await f.manager.button({...click,...change});
  f.policy.passthrough=[];
  await f.manager.button(click);
  f.policy.passthrough=['upgrade'];
  f.readOnly=true;
  await f.manager.button(click);
  f.readOnly=false;
  f.policy.allow='all';
  await f.manager.button(click);
  f.policy.allow='admins';
  f.history.set(click.message.key,{...click.message,key:'another-canonical-key'});
  await f.manager.button(click);
  f.history.delete(click.message.key);
  await f.manager.button(click);
  assert.equal(f.started,undefined);
  assert.equal(f.calls.length,1);
});

test('a partial or unattributed card leaves the original text confirmation available',async t=>{
  for (const settings of [{noStoredCard:true},{receipt:'partial'}]) {
    const f=fixture(t);
    Object.assign(f,{platform:'telegram'},settings);
    await f.check();
    const click=f.click(0);
    await f.manager.button(click);
    assert.equal(f.started,undefined);
    f.receipt='confirmed';
    assert.match(await f.command('confirm'),/已提交/u);
    await f.manager.button(click);
    assert.equal(f.calls.filter(c=>c.args.includes('--collect')).length,1);
  }
});

test('Telegram cancel, replaced plans and expired buttons cannot start maintenance',async t=>{
  const f=fixture(t);
  f.platform='telegram';
  f.readOnly=true;
  await f.command('check');
  assert.equal(f.sent.length,0);
  f.readOnly=false;
  f.plan.target={kind:'local',commit:'a'.repeat(40)};
  await f.command('check');
  assert.equal(f.sent.length,0);
  f.plan.target=plan.target;
  f.plan.dshPin=baseline;
  await f.check();
  const old=f.click(0);
  await f.check();
  await f.manager.button(old);
  await f.manager.button(f.click(1));
  assert.match(f.sent.at(-1).text,/已取消/u);
  assert.match(await f.command('confirm'),/没有待确认/u);
  await f.check();
  f.clock+=300_000;
  await f.manager.button(f.click(0));
  assert.match(f.sent.at(-1).text,/过期/u);
  assert.equal(f.started,undefined);
});

test('a missing result is an advisory, not the final receipt; a later exact result still reaches the original chat',async t=>{
  const f=fixture(t);
  await f.run();
  const {id,origin}=JSON.parse(f.started.notice);
  f.complete('committed','previous');
  f.receipt='uncertain';
  await f.manager.report();
  assert.equal(f.sent.at(-1).options.operationId,'assistant-upgrade:'+id+':missing');
  f.start();
  await f.manager.report();
  assert.equal(f.sent.length,2);
  assert.match(await f.run(),/已有待处理/u);
  f.clock+=600_000;
  f.complete('rolled_back');
  assert.match(await f.run(),/已有待处理/u);
  f.receipt='confirmed';
  f.thread='alternate';
  await f.manager.report();
  const final=f.sent.at(-1);
  assert.equal(final.options.quote,origin.trigger.key);
  assert.equal(final.options.thread,undefined);
  assert.equal(final.options.operationId,'assistant-upgrade:'+id+':final');
  assert.match(final.text,/已回滚/u);
  f.start(); await f.manager.report();
  assert.equal(f.sent.length,3);
  assert.equal(f.calls.filter(c=>c.args.includes('--collect')).length,1);
});

test('a replacement after the grace period still needs a new confirmation and cannot race a late result',async t=>{
  const f=fixture(t);
  await f.run(); await f.manager.report();
  f.clock+=600_000;
  f.onSend=()=>f.complete('skipped');
  assert.match(await f.run(),/未执行升级/u);
  assert.equal(f.calls.filter(c=>c.args.includes('--collect')).length,1);
  f.onSend=undefined;
  await f.manager.report();
  assert.match(f.sent.at(-1).text,/跳过/u);

  const g=fixture(t);
  await g.run(); await g.manager.report();
  g.clock+=600_000;
  g.start();
  await g.manager.report();
  assert.equal(g.calls.filter(c=>c.args.includes('--collect')).length,1);
  assert.match(await g.run(),/已提交/u);
  assert.equal(g.calls.filter(c=>c.args.includes('--collect')).length,2);
});

test('the original chat can read the effective version after another local result has replaced the global file',async t=>{
  const f=fixture(t);
  await f.run();
  const {id}=JSON.parse(f.started.notice);
  const logPath=join(f.dir,'logs','upgrade-'+id+'.log');
  const facts={status:'rolled_back',phase:'validating',logPath,toDshVersion:baseline,
    effectiveAssistant:'release:v2026.12.01.1@sha256:'+'f'.repeat(64),
    toAppCommit:'1'.repeat(40),summary:'local details',effectiveDshBin:'/local/cli'};
  writeFileSync(f.file('upgrade-result.json'),JSON.stringify(facts));
  await f.manager.report();
  const text=f.sent.at(-1).text;
  assert.match(text,/已回滚.*候选验收.*v2026\.12\.01\.1 SHA-256 f{12}。/u);
  assert.ok(text.includes('本次记录的 DSH：'+baseline+'。'));
  assert.doesNotMatch(text,/local|1{12}|2026\.12\.07/u);
  assert.doesNotMatch(readFileSync(f.file('upgrade-notice.json'),'utf8'),/local|1{12}|2026\.12\.07/u);
  f.complete('committed','other-request');
  f.start();
  assert.ok((await f.command('status')).includes(text));
  f.thread='alternate';
  assert.match(await f.command('status'),/没有关联/u);
  assert.equal(f.sent.length,2);
});

test('status uses the verified commit, never the intended or checked-out one; no rollback guess on failed activation',async t=>{
  for (const status of ['committed','failed']) {
    const f=fixture(t);
    await f.run();
    const {id}=JSON.parse(f.started.notice);
    writeFileSync(f.file('upgrade-result.json'),JSON.stringify({status,
      logPath:join(f.dir,'logs','upgrade-'+id+'.log'),
      effectiveAppCommit:status==='committed' ? 'e'.repeat(40) : null,
      fromAppCommit:'a'.repeat(40),toAppCommit:'b'.repeat(40)}));
    await f.manager.report();
    const text=f.sent.at(-1).text;
    assert.doesNotMatch(text,/a{12}|b{12}|已回滚/u);
    if (status==='committed') assert.match(text,/生效助手：e{12}。/u);
    else assert.doesNotMatch(text,/生效助手/u);
  }
});

test('an online handover cannot be requested as implicit maintenance or recover through the chat handler',async t=>{
  const f=fixture(t);
  assert.match(await f.command('online'),/不支持在线热切换/);
  assert.equal(f.calls.length,0);
  f.plan={schema:1,mode:'channel-online',executable:false,reason:'native_im_handover_unsupported'};
  assert.match(await f.command('check'),/未执行升级/);
  f.plan={...plan};
  const journal=f.file('upgrade-transaction');
  mkdirSync(journal,{recursive:true});
  writeFileSync(join(journal,'checkpoint.json'),JSON.stringify({schema:1,phase:'maintenance'}));
  assert.match(await f.run(),/已有待处理升级/);
  assert.equal(f.started,undefined);
  assert.equal(f.calls.some(c=>c.file==='systemd-run'),false);
  assert.equal(existsSync(f.file('upgrade-notice.json')),false);
});

test('A11: private runtime same-host plan confirms without forwarding DSH_BIN, cross-host directs to local CLI, and needs_attention/unknown receipt never replays',async t=>{
  const f=fixture(t);
  f.platform='telegram';
  f.plan={
    ...plan,
    source:'private',
    currentGenerationId:'gen-0123456789abcdef',
    compatibility:'bidirectional',
    crossHost:false,
    runtimeReuse:true,
    downtimeRequired:true
  };
  assert.deepEqual(maintenancePlan(line(f.plan)),f.plan);

  // Cross-host and compatibility flags no longer block IM confirmation.
  f.plan.crossHost=true;
  const crossText=await f.command('check');
  assert.match(crossText,/gen-0123456789abcdef/u);
  assert.match(crossText,/\/upgrade confirm/u);

  f.plan.crossHost=false;
  f.plan.compatibility='irreversible';
  assert.match(await f.command('check'),/\/upgrade confirm/u);

  f.plan.compatibility={class:'forward_only',allowsActivation:true};
  assert.deepEqual(maintenancePlan(line(f.plan)),{...f.plan,compatibility:{class:'forward_only'}});
  assert.match(await f.command('check'),/\/upgrade confirm/u);

  assert.equal(maintenancePlan(line({...f.plan,compatibility:{class:'incompatible_downgrade',allowsActivation:false}})),undefined);
  assert.equal(maintenancePlan(line({...f.plan,compatibility:{class:'forward_only',allowsActivation:false}})),undefined);

  f.plan.compatibility='bidirectional';
  f.plan.runtimeReuse=false;
  assert.match(await f.command('check'),/\/upgrade confirm/u);

  // Private plan succeeds and drops DSH_BIN forwarding.
  f.plan.runtimeReuse=true;
  await f.run();
  assert.ok(f.started);
  assert.equal(f.started.args.some(arg=>arg.startsWith('--setenv=DSH_BIN=')),false,'managed private instance must not forward DSH_BIN');

  // needs_attention with effectiveGenerationId and unknown delivery receipt never auto-replays.
  const {id}=JSON.parse(f.started.notice);
  writeFileSync(f.file('upgrade-result.json'),JSON.stringify({
    status:'needs_attention',
    effectiveGenerationId:'gen-0123456789abcdef',
    toDshVersion:baseline,
    logPath:join(f.dir,'logs','upgrade-'+id+'.log')
  }));
  f.receipt='unknown';
  const before=f.sent.length;
  await f.manager.report();
  assert.equal(f.sent.length,before+1);
  assert.match(f.sent.at(-1).text,/需要人工介入.*本次生效代：gen-0123456789abcdef。/u);
  // Subsequent report must NOT replay the unknown receipt.
  f.receipt='confirmed';
  await f.manager.report();
  assert.equal(f.sent.length,before+1,'unknown delivery receipt must never auto-replay');
  assert.match(await f.command('status'),/上次结果未确认送达，不自动重发/u);
});

test('本地源码只允许本机维护，不发送聊天确认卡',async t=>{
  const f=fixture(t);
  f.platform='telegram';
  f.plan={...plan,target:{kind:'local',commit:'a'.repeat(40)}};
  assert.match(await f.command('check'),/本地工作区.*须本机维护/u);
  assert.equal(f.sent.length,0);
  assert.equal(f.started,undefined);
});

test('已是目标版本或仅文档变更时不发出停服确认', async t=>{
  const f=fixture(t);
  for (const change of ['current','docs']) {
    f.plan={...plan,source:'private',change,target:{kind:'git',commit:'a'.repeat(40)},
      runtimeReuse:true,currentGenerationId:'gen-a',compatibility:{class:'bidirectional'}};
    const text=await f.command('check');
    assert.match(text,change==='current' ? /已是目标版本/u : /仅 Markdown 文档/u);
    assert.doesNotMatch(text,/upgrade run/u);
  }
  assert.equal(f.sent.length,0);
});

test('原聊天展示维护计划、维护前提交与实际生效提交',async t=>{
  const f=fixture(t);
  await f.run();
  const {id}=JSON.parse(f.started.notice);
  writeFileSync(f.file('upgrade-result.json'),JSON.stringify({status:'committed',
    planId:'plan-123-0123456789',previousEffectiveCommit:'a'.repeat(40),effectiveAppCommit:'b'.repeat(40),
    logPath:join(f.dir,'logs','upgrade-'+id+'.log')}));
  assert.match(await f.command('status'),/plan-123-0123456789.*a{12}.*b{12}/u);
});

test('独立维护单元在建立事务前失败时，原聊天读取同一请求的失败回执',async t=>{
  const f=fixture(t);
  await f.run();
  const {id}=JSON.parse(f.started.notice);
  writeFileSync(join(f.dir,'logs','upgrade-'+id+'.result.json'),JSON.stringify({
    status:'failed',phase:'preflight',logPath:join(f.dir,'logs','upgrade-'+id+'.log')
  }));
  assert.match(await f.command('status'),/未取得切换结果/u);
});

test('群话题（thread）中保留 ref.parent 与 ref.rootMessageId，可正常完成 /upgrade check 与 confirm',async t=>{
  const f=fixture(t);
  f.platform='telegram';
  f.thread='9';
  const text=await f.command('check');
  assert.match(text,/\/upgrade confirm/u);
  assert.match(await f.command('confirm'),/已提交维护单元/u);
  const {origin}=JSON.parse(f.started.notice);
  assert.equal(origin.trigger.chat.ref.parent?.id,'chat');
  assert.equal(origin.trigger.chat.ref.rootMessageId,'root:9');
});
