import { setTimeout as delay } from 'node:timers/promises';
import { assertOperationActive,currentOperation,inOperation,outsideOperation } from './operation-scope.js';

/** @typedef {'active'|'draining'|'stopping'|'stopped'|'quarantined'} ChannelPhase */
/** @typedef {{id:string,epoch:number,phase:ChannelPhase,leases:number,reason?:string}} ChannelSnapshot */
/** @typedef {{drainTimeoutMs:number,stopTimeoutMs:number,pending:()=>boolean,pause?:()=>void|Promise<void>,seal:(timedOut:boolean,epoch:number)=>void|Promise<void>,stop:()=>Promise<void>,finalize:()=>void|Promise<void>,changed?:(state:ChannelSnapshot)=>void}} LifecycleOptions */
/** @typedef {{epoch:number,token:symbol,phase:ChannelPhase,run:<T>(action:()=>T|Promise<T>,mode?:{continuation?:boolean})=>Promise<T>,stop:()=>Promise<void>,assertValid:()=>void,valid:()=>boolean,snapshot:()=>ChannelSnapshot}} ChannelLifecycle */
/** Process-owned registry survives channel-core and adapter fiber reloads. */
export function createChannelLifecycles() {
  /** @type {Map<string,ChannelLifecycle>} */
  const channels=new Map();
  /** @type {Map<string,number>} */
  const epochs=new Map();
  const sealedSessions=new Set();
  /** @param {string} id @param {LifecycleOptions} options @returns {ChannelLifecycle} */
  function mount(id,options) {
    if(channels.has(id))throw new Error('通道 '+id+' 尚未停止或已隔离，不能争用旧资源');
    for(const value of [options.drainTimeoutMs,options.stopTimeoutMs])if(!Number.isSafeInteger(value) || value<1)throw new Error('通道清理期限须为正整数');
    const epoch=(epochs.get(id) ?? 0)+1;epochs.set(id,epoch);
    const token=Symbol(id);
    /** @type {ChannelPhase} */
    let phase='active';
    let leases=0;
    /** @type {string|undefined} */
    let reason;
    /** @type {Promise<void>|undefined} */
    let shutdown;
    const valid=()=>phase==='active' || phase==='draining';
    const snapshot=()=>({id,epoch,phase,leases,...(reason ? {reason}:{})});
    const changed=()=>options.changed?.(snapshot());
    function assertValid(){if(!valid())throw Object.assign(new Error('通道 '+id+' 执行代次已失效'),{code:'ADAPTER_EPOCH_REVOKED'});}
    /** @template T @param {()=>T|Promise<T>} action @param {{continuation?:boolean}} [mode] @returns {Promise<T>} */
    async function run(action,{continuation=false}={}) {
      assertOperationActive();
      if(phase!=='active' && !(phase==='draining' && (continuation || currentOperation()?.token===token)))throw Object.assign(new Error('通道正在排空或已停用'),{code:'ADAPTER_DRAINING'});
      leases++;
      try {return await inOperation({token,valid},async()=>{assertValid();const result=await action();assertValid();return result;});}
      finally {leases--;}
    }
    function stop() {
      if(shutdown)return shutdown;
      phase='draining';changed();
      shutdown=outsideOperation(async()=>{
        let pauseDone=!options.pause;
        void Promise.resolve().then(()=>options.pause?.()).then(()=>{pauseDone=true;},()=>{pauseDone=true;});
        const deadline=Date.now()+options.drainTimeoutMs;
        while((leases>0 || options.pending() || !pauseDone) && Date.now()<deadline)await delay(Math.min(10,Math.max(1,deadline-Date.now())));
        const timedOut=leases>0 || options.pending() || !pauseDone;
        phase='stopping';reason=timedOut ? 'drain-timeout':undefined;changed();
        try {await options.seal(timedOut,epoch);}
        catch(error){phase='quarantined';reason='seal-failed';changed();throw error;}
        let timer;
        const stopping=Promise.resolve().then(options.stop);
        const bounded=Promise.race([stopping.then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),options.stopTimeoutMs);})]);
        try {
          const clean=await bounded;
          if(!clean){phase='quarantined';reason='stop-timeout';changed();void stopping.catch(()=>{});return;}
          await options.finalize();phase='stopped';changed();
          if(channels.get(id)===handle)channels.delete(id);
        } catch(error){phase='quarantined';reason='stop-failed';changed();throw error;}
        finally {clearTimeout(timer);}
      });
      return shutdown;
    }
    /** @type {ChannelLifecycle} */
    const handle={epoch,token,run,stop,assertValid,valid,snapshot,get phase(){return phase;}};
    channels.set(id,handle);changed();return handle;
  }
  return {mount,
    /** @param {string} id */
    get:id=>channels.get(id),
    snapshots:()=>[...channels.values()].map(row=>row.snapshot()),
    /** Timeout sessions remain readable in Web; IM must start a new session. @param {string} id */
    sealSession:id=>sealedSessions.add(id),
    /** @param {string} id */
    sessionSealed:id=>sealedSessions.has(id)
  };
}
