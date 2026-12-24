import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { apply } from '../../src/index.js';

export const settled=()=>setImmediate();
export const text=value=>({type:'text',text:value});

export function setup(t,{im=true,connector}={}) {
  const dshHome=mkdtempSync(join(tmpdir(),'dsh-tasks-'));
  const events={},commands={},tools={},starts=[],sent=[],statuses=[];
  const sessionId='im-parent',trigger={key:'bot|123',chat:{key:'bot|x|topic',source:'bot-source',ref:{id:'x',type:'thread'},
    parent:'bot|x',rootMessage:'bot|root',bot:'bot'},sender:{id:'owner'},command:{name:'task'}};
  const native={currentTrigger:id=>id===sessionId ? trigger : undefined,
    canNotify:(id,message)=>id===sessionId && message?.chat.source==='bot-source'};
  const parent={id:sessionId,session:{id:sessionId,header:{cwd:dshHome}}};
  const dispatcher={sessionId,chat:trigger.chat.key,composition:{cwd:dshHome}};
  const services={
    assistantRuntime:{mode:'daemon',dshHome,daemon:{registerParticipant(){}}},
    assistantRoles:{routing:{enabled:true,roles:new Map([['qa',{id:'qa',preset:'standard',cwd:dshHome}]])},
      workspaces:{get:id=>id.startsWith('web') ? {cwd:dshHome} : undefined,prepare:role=>role.cwd},
      settings:{read:()=>({taskTimeoutMs:0}),onRolesChanged:()=>()=>{}}},
    commands:{register(spec){commands[spec.name]=spec;}},
    tools:{register(spec){tools[spec.name]=spec;}},
    sessionController:{resolveAgent:id=>({agent:{id}})},
    subagents:{resolveMaxDepth:()=>3,startActivation(spec){
      starts.push(spec);
      return {result:Promise.resolve({stopReason:'completed',output:[{type:'reasoning',text:'secret'},text('done')]}),async dispose(){}};
    }}
  };
  if(connector)services.imConnector=connector;
  if(im)Object.assign(services,{assistantNativeIm:native,im:{
    sessions:{get:id=>id===sessionId ? dispatcher : undefined,of:id=>id===sessionId ? dispatcher : undefined,
      forChat:()=>[dispatcher],agent:()=>parent,trigger:()=>trigger},
    history:{get:()=>trigger},
    async send(chat,content,options){sent.push({chat,content,options});return {status:statuses.shift() ?? 'confirmed'};}
  }});
  const ctx={
    get:key=>services[key],provide(key,value){services[key]=value;},logger:{warn(){}},
    effect:factory=>factory(),inject(names,fn){if(names.every(key=>services[key]))fn(ctx);},
    on(name,fn){
      const previous=events[name];
      events[name]=previous ? (...args)=>{previous(...args);return fn(...args);} : fn;
    }
  };
  apply(ctx);
  const tasks=services.assistantTasks;
  t.after(async()=>{await tasks.stop();rmSync(dshHome,{recursive:true,force:true});});
  const run=(rawInput,message=trigger)=>events['im/message']({message},async()=>
    (await commands.task.handler({agent:parent,rawInput,commandId:'cmd-'+rawInput})).text);
  return {starts,sent,tools,tasks,statuses,events,commands,parent,trigger,native,services,ctx,run};
}
