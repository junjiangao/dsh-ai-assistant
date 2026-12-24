import { DatabaseSync } from 'node:sqlite';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

// Minimal host stand-in: real SQLite writes and process lifetime, NOT a
// running DSH store. No real account, model, scheduler or network.
export async function boot({directory,generation,mode}) {
  const isolated=mode==='prepare';
  assert.equal(process.env.HOME,directory);
  assert.equal(process.env.TMPDIR,directory);
  assert.equal(process.env.PATH,undefined);
  assert.equal(process.connected===true,!isolated);
  assert.equal(existsSync(join(directory,'native-writer.json')),!isolated);
  const db=new DatabaseSync(join(directory,'fixture.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS calls(generation TEXT,action TEXT,pid INTEGER)');
  if (isolated) assert.equal(db.prepare('SELECT count(*) AS n FROM calls').get().n,0);
  const record=action=>db.prepare('INSERT INTO calls VALUES (?,?,?)').run(generation,action,process.pid);
  record(mode);
  let held=true, connectorHeld=generation!=='unfrozen-at-boot';
  const bot='telegram:1', source='im-connector:0';
  const ctx={
    imConnector:{
      list:()=>[{id:'0',enabled:true,satoriId:bot,platform:'telegram',externalTransport:true,
        access:{users:['user']},options:{}}],
      state:()=>({kind:'running',status:1})
    },
    im:{
      status:()=>({pendingMessages:0,pendingDeliveries:0,
        bots:[{id:bot,platform:'telegram',status:1}],sources:[{id:source,bot,dispatch:{cwd:'/fixture'}}]}),
      getReceivedEvent:()=>undefined
    },
    agents:{list:()=>[{status:'idle',inbox:{nextTurn:[],nextStep:[]},
      async whenIdle() {
        record('whenIdle');
        if (generation==='busy') await new Promise(()=>{});
      }}]}
  };
  return {
    assistant:'commit:'+'a'.repeat(40),dsh:'0.4.0-alpha.1',build:'c'.repeat(64),
    ctx,revision:id=>id==='0'?'revision-0':undefined,
    get held(){return held;},get connectorHeld(){return connectorHeld;},barrier:true,externalTransport:true,
    async probe(){
      record('probe');
      if(generation==='unfrozen-after-probe') connectorHeld=false;
      return isolated && held && generation!=='unavailable';
    },
    async fence(){held=true;connectorHeld=generation!=='inconsistent-fence';record('fence');return true;},
    async settle(){record('settle');return held && generation!=='busy';},
    async open(){held=false;connectorHeld=false;record('open');return generation!=='lost-open';},
    async close(){
      record('close');
      db.close();
      if (generation==='lost-close') return false;
      if (generation==='late-failure') process.once('beforeExit',()=>{process.exitCode=1;});
      process.once('exit',()=>writeFileSync(join(directory,'exited-'+generation),String(process.pid)));
      return true;
    }
  };
}
