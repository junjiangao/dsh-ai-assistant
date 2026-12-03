import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AuditLog } from './audit.js';
import { Heartbeat } from './heartbeat.js';
import { PidLock } from './lock.js';
import { resolveWatchdogConfig,startWatchdog } from './watchdog.js';
import { systemClock } from './util.js';

/**
 * @param {{dshHome:string,config?:Record<string,any>,env?:NodeJS.ProcessEnv,own?:(dispose:()=>Promise<void>)=>void,logger:{info:(text:string)=>void,warn:(text:string)=>void,error:(text:string)=>void}}} options
 */
export function createSupervisor({dshHome,config={},env=process.env,own,logger}) {
  const runDir=join(dshHome,'run'),auditDir=join(dshHome,'audit');
  const watchdogConfig=resolveWatchdogConfig(env,config.watchdog ?? {});
  const interval=config.heartbeatIntervalMs ?? 30000;
  if(!Number.isSafeInteger(interval) || interval<1000)throw new Error('heartbeatIntervalMs 必须为 >=1000 的整数');
  const lock=new PidLock({path:join(runDir,'host.pid')});
  const heartbeat=new Heartbeat({path:join(runDir,'heartbeat.json'),intervalMs:interval,clock:systemClock});
  const audit=new AuditLog({dir:auditDir,logger});
  /** @type {ReturnType<typeof startWatchdog>|undefined} */
  let watchdog;
  /** @type {()=>void} */
  let stopHeartbeat=()=>{};
  let stopping=false,pauses=0;
  /** @type {Promise<void>|undefined} */
  let shutdown;
  /** @type {Map<string,{id:string,order:number,stop:()=>void|Promise<void>,pending?:Promise<void>}>} */
  const participants=new Map();
  try {
    const acquired=lock.acquire();
    if(acquired.stolenFrom!==undefined)logger.warn('接管已退出进程 '+acquired.stolenFrom+' 的 pid 锁');
    own?.(dispose);
    if(watchdogConfig.enabled)watchdog=startWatchdog({config:watchdogConfig,logger});
    // 看门狗覆盖取锁后的首批目录及心跳写盘，构造失败也在本层完整释放。
    for(const dir of [auditDir,join(dshHome,'workspace')])mkdirSync(dir,{recursive:true,mode:0o700});
    stopHeartbeat=heartbeat.start();
  } catch(error) {watchdog?.stop();stopHeartbeat();lock.release();throw error;}

  /** @param {{stop:()=>void|Promise<void>,pending?:Promise<void>}} owned */
  function stopOnce(owned) {
    return owned.pending ??= Promise.resolve().then(()=>owned.stop());
  }
  function dispose() {
    if(shutdown)return shutdown;
    stopping=true;watchdog?.stop();watchdog=undefined;
    shutdown=(async()=>{
      const failures=[];
      try {
        for(const owned of [...participants.values()].sort((a,b)=>a.order-b.order)) {
          try{await stopOnce(owned);}catch(error){failures.push(error);}
        }
      } finally {stopHeartbeat();lock.release();participants.clear();}
      if(failures.length)throw new AggregateError(failures,'运行时参与者停服失败');
    })();
    return shutdown;
  }
  return {
    heartbeat,audit,lock,watchdogConfig,
    get watchdog(){return watchdog;},
    /**
     * 清理由宿主和参与者共同持有同一个 Promise；不依赖 Cordis disposer 顺序。
     * @param {{id:string,order?:number,stop:()=>void|Promise<void>}} spec
     */
    registerParticipant(spec) {
      if(stopping || !spec.id || typeof spec.stop!=='function')throw new Error('运行时不接受新的停服参与者');
      if(participants.has(spec.id))throw new Error('停服参与者重复：'+spec.id);
      const owned={...spec,order:spec.order ?? 100,pending:/** @type {Promise<void>|undefined} */(undefined)};
      participants.set(spec.id,owned);
      return async ()=>{
        if(participants.get(spec.id)!==owned)return;
        // 控制面独立卸载也可能慢收尾：短暂暂停，完成后恢复纯 Web 守护。
        // 单个适配器注销不走此入口，因此不会停止进程级看门狗。
        pauses++;watchdog?.stop();watchdog=undefined;
        try {
          await stopOnce(owned);
          if(participants.get(spec.id)===owned)participants.delete(spec.id);
        } finally {
          pauses--;
          if(!stopping && pauses===0 && watchdogConfig.enabled)watchdog=startWatchdog({config:watchdogConfig,logger});
        }
      };
    },
    dispose
  };
}
