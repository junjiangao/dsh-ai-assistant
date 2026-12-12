// In-process stand-in for the Unix socket transport in CLI integration tests.
// No bind/connect calls; the Rust orchestration, JSON protocol and Git staging
// run unmodified. Production receives no injection hooks or fake readiness flags.
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { readFileSync, existsSync, appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const original=http.request;
http.request=(options, cb)=>{
  if(!options.socketPath) return original(options,cb);
  const dir=dirname(options.socketPath), file=name=>join(dir,name);
  const req=new EventEmitter();
  req.end=encoded=>{
    const {op,generation,fenceId}=JSON.parse(encoded);
    let fence=existsSync(file('fence'))?readFileSync(file('fence'),'utf8'):null;
    const pid=Number(readFileSync(file('service'),'utf8')), gen='worker-'+pid;
    const channels=['telegram:tg','wecom:wx1','wecom-b:wx2','discord:app'].map(key=>{
      const [id,account]=key.split(':');
      return {id,account,configured:true,ready:id!=='wecom-b'||!existsSync(file('missing'))};
    });
    let ok=true;
    if(op==='resume' && existsSync(file('temporarily-unavailable')))ok=false;
    else if(op==='fence' && generation===gen && !fence)fence=fenceId;
    else if(op==='resume' && generation===gen && fence===fenceId)fence=null;
    else if(op==='disarm' && !pid && fence===fenceId)fence=null;
    else if(op!=='status')ok=false;
    if(op!=='status') {
      writeFileSync(file('fence'),fence??'');
      appendFileSync(file('events'),op+' '+gen+'\n');
      if(op==='fence' && existsSync(file('old-worker-restarted')))writeFileSync(file('service'),'444');
    }
    const value={version:1,gatewayPid:9999,channels,
      ...(existsSync(file('strict-owner'))?{deviceRequired:true}:{}),generation:pid?gen:null,workerPid:pid,
      workerReady:!!pid && !(pid===222 && existsSync(file('candidate-not-ready'))),
      workerActive:!!pid&&!fence && !existsSync(file('standby')) && !(pid===222&&existsSync(file('recovering-ledger'))),workerDrained:!!fence,fenceId:fence,fenced:!!fence,inFlight:0,quarantined:0};
    const res=Readable.from([JSON.stringify({ok,value})]);
    res.statusCode=200; cb(res);
  };
  return req;
};
syncBuiltinESMExports();
