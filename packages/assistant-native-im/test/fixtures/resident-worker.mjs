import { createInterface } from 'node:readline';
import { residentBuild } from '../../src/resident-ingress.js';
import { residentWorkerPort } from '../../src/resident-ipc.js';

const [generation,...serialized]=process.argv.slice(2), accounts=serialized.map(JSON.parse);
const receipts=new Map(), history=new Map(), links=[], heldIntake=new Map();
const line=message=>process.stdout.write(JSON.stringify(message)+'\n');
const ctx={
  get:name=>ctx[name],
  imConnector:{list:()=>accounts.map(a=>({id:a.source.slice(13),enabled:true,externalTransport:true,satoriId:a.bot}))},
  im:{sources:new Map(accounts.map(a=>[a.source,{bot:a.bot,dispatch:{cwd:'/fixture'}}])),getReceivedEvent:(bot,id)=>receipts.get(bot+'|'+id),history}
};
const port=residentWorkerPort(process,generation,accounts,3000);
let ready=true, hold=false;
for (const account of accounts) {
  const build=residentBuild(port,generation,()=>ready);
  const transport=build({ctx,...account,
    status:value=>line(['status',account.bot,value]),
    async emit(frame) {
      line(['received',account.bot,frame.id,frame.chat.rootMessageId]);
      if (hold) await new Promise(resolve=>heldIntake.set(frame.id,resolve));
      const key=account.bot+'|'+frame.id;
      history.set(key,{via:'platform',key,sender:{...frame.sender,self:false},
        chat:{source:account.source,key:account.bot+'|'+frame.chat.id,bot:account.bot,ref:frame.chat}});
      receipts.set(account.bot+'|'+(frame.eventId??frame.id),{receivedAt:Date.now(),message:key});
    }
  });
  await transport.start();
  links.push(transport);
}
line(['mounted',process.pid]);
for await (const raw of createInterface({input:process.stdin})) {
  const [id,cmd,arg]=JSON.parse(raw);
  try {
    if (cmd==='hold') hold=true;
    if (cmd==='unhold') for (const complete of heldIntake.values()) complete();
    if (cmd==='exit') {process.exit(0);}
    if (cmd==='ready') ready=arg;
    if (cmd==='close') for (const link of links) await link.stop();
    const value=cmd==='send' ? await links[0].send({chat:{id:'chat#topic',type:'thread',parent:{id:'chat',type:'group'},rootMessageId:'topic'}},arg) : true;
    line(['response',id,value]);
  } catch (error) {line(['error',id,error.published,error.parts]);}
}
