import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** @typedef {import('./protocol.js').ChannelAdapter} Adapter */
/** @typedef {import('./protocol.js').ChannelHost} Host */
/** @typedef {(request:Record<string,any>)=>Promise<any>} Rpc */
/** @typedef {{id:string,account:string,connectionId?:string,deviceChats?:string[],deviceGroups?:string[],owners?:string[],methods:string[],capabilities?:Adapter['capabilities'],entryDefaults?:import('./entry-settings.js').EntryDefaults,showProgress?:boolean}} Description */

/** The transport owner explicitly mounts the real plugins. An incorrectly configured worker
 * must never start a second poller, HTTP listener or websocket as a fallback.
 * @param {any} ctx @param {NodeJS.ProcessEnv} [env] */
export function skipDirectTransport(ctx, env=process.env) {
  return (env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET !== undefined || env.DSH_ASSISTANT_WORKER_GENERATION !== undefined) &&
    ctx.get('channelGatewayOwner') !== true;
}

/** @param {NodeJS.ProcessEnv} env */
export function gatewayWorkerConfig(env) {
  if (env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET === undefined && env.DSH_ASSISTANT_WORKER_GENERATION === undefined) return;
  const socket = env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET;
  if (!socket || !isAbsolute(socket)) throw Error('独立 IM 入口缺少绝对 socket 路径；不会回退到直连');
  const generation = env.DSH_ASSISTANT_WORKER_GENERATION ?? randomUUID();
  if (!generation.trim()) throw Error('工作进程代号不能为空');
  return {socket, generation};
}

// Only async operations may be blindly forwarded. Lifecycle, input admission policy and
// synchronous descriptor reads are deliberately kept on their respective sides.
const remoteMethods = ['send','edit','probe','admit','command','typing','preview','ackCallback',
  'react','sendDocument','sendAlbum','setCommandMenu','splitFinal'];

/** @param {Description} spec @param {(method:string,args:any[])=>Promise<any>} call */
function proxyAdapter(spec,call) {
  if (!spec || !spec.id || !spec.account || !Array.isArray(spec.methods) ||
      !['send','edit','probe'].every(method=>spec.methods.includes(method))) throw Error('网关适配器契约不完整');
  /** @type {Record<string,any>} */
  const adapter = {id:spec.id,account:spec.account,connectionId:spec.connectionId,deviceChats:spec.deviceChats,deviceGroups:spec.deviceGroups,owners:spec.owners,capabilities:spec.capabilities,
    start:async()=>{},stop:async()=>{}};
  if(spec.entryDefaults) adapter.entryDefaults=()=>spec.entryDefaults;
  if(typeof spec.showProgress==='boolean')adapter.showProgress=()=>spec.showProgress;
  for(const method of remoteMethods) if(spec.methods.includes(method)) {
    adapter[method]=async(/** @type {any[]} */ ...args)=> {
      const result=await call(method,args);
      // JSON has no undefined; a null platform command means "not handled".
      return method==='command' && result==null ? undefined : result;
    };
  }
  if(spec.methods.includes('openReply')) {
    adapter.openReply=async(/** @type {any[]} */ ...args)=>{
      const reply=await call('nativeOpen',args);if(!reply)return;
      // WeCom progress updates must not overtake finish/cancel on separate RPCs.
      let updates=Promise.resolve();
      return {mode:reply.mode,
        update:(/** @type {string} */ text,/** @type {string} */ stage)=>{
          updates=updates.then(()=>call('nativeUpdate',[reply.id,text,stage])).catch(()=>{});
        },
        finish:async(/** @type {string} */ text)=>{await updates;return await call('nativeFinish',[reply.id,text]);},
        cancel:async(/** @type {string} */ text)=>{await updates;await call('nativeCancel',[reply.id,text]);}};
    };
  }
  return /** @type {Adapter} */(adapter);
}

/** Only instantiated in the active daemon. The detached candidate never creates a core,
 * asks for the adapter inventory or acquires a dispatch generation.
 * @param {{rpc:Rpc,generation:string,deviceRequired?:boolean,registerAdapter:(adapter:Adapter,defer?:(activate:()=>void)=>void)=>Host,isReady?:(id:string)=>boolean,
 * isIdle?:()=>boolean,onFence?:(fenced:boolean)=>void,onBlocked?:(error:unknown)=>void,report:(error:unknown)=>void,readyTimeoutMs?:number,drainTimeoutMs?:number,idleMs?:number}} options */
export function createGatewayWorker({rpc,generation,deviceRequired=false,registerAdapter,isReady=()=>true,isIdle=()=>false,onFence=()=>{},report,onBlocked=report,readyTimeoutMs=15000,drainTimeoutMs=15000,idleMs=125}) {
  /** @type {Map<string,{host:Host,spec:Description}>} */
  const channels=new Map();
  let state='idle',closing=false,claimed=false;
  /** @type {Promise<void>|undefined} */ let started;
  /** @type {Promise<void>|undefined} */ let loop;
  /** @type {Promise<void>|undefined} */ let stopped;
  let fenced=false;
  /** @type {Array<()=>void>} */ const activatePending=[];
  const idle=new AbortController();
  /** @param {string} op @param {Record<string,any>} [extra] */
  const request=(op,extra={})=>rpc({...extra,op,generation});
  /** @param {string} channel @param {string} method @param {any[]} args */
  const call=(channel,method,args)=>request('call',{channel,method,args});

  async function waitReady(){
    const deadline=Date.now()+readyTimeoutMs;
    while(!closing && [...channels.keys()].some(id=>!isReady(id))){
      if(Date.now()>=deadline)throw Error('通道对账未完成，不能派发新入站');
      await delay(20);
    }
  }
  async function announceActive(){
    if(closing)return;
    await request('active');
    if(!closing){fenced=false;state='active';onFence(false);}
  }
  async function consume() {
    // While a successor is fenced, observe status without selecting a row. On resume it
    // must finish the core startup/recovery sequence *before* taking its first envelope.
    while(!closing && activatePending.length) {
      const status=await request('status');
      if(status.generation!==generation || status.workerReady!==true)throw Error('候选工作代次已失效');
      if(!status.fenced){
        for(const activate of activatePending.splice(0))activate();
        await waitReady();
        await announceActive();
      }else await delay(idleMs,undefined,{signal:idle.signal}).catch(()=>{});
    }
    while(!closing){
      const row=await request('next');
      if(row?.fenced || fenced){
        const now=row?.fenced===true;
        if(now!==fenced){fenced=now;state=now?'fenced':'active';onFence(now);}
        if(now && row.fenceId && isIdle()){
          // A cancelled/replaced fence or still-running gateway reply may refuse the
          // acknowledgement. Re-observe next; never change ownership from this signal.
          await request('drained',{fenceId:row.fenceId}).catch(()=>{});
        }
      }
      if(!row || row.fenced){await delay(idleMs,undefined,{signal:idle.signal}).catch(()=>{});continue;}
      const binding=channels.get(row.event.channel);
      if(!binding)throw Error('入口清单已更改，请本地维护后重启');
      let status='failed';
      try {
        const result=await binding.host.ingest(row.event,{
          prepareAttachments:async event=>{
            if(!event.attachments?.length)return;
            if(!binding.spec.methods.includes('prepareAttachments'))throw Error('网关未提供该入口的附件准备能力');
            const attachments=await call(row.event.channel,'prepareAttachments',[event]);
            if(!Array.isArray(attachments))throw Error('网关附件准备未确认');
            event.attachments=attachments;
          }
        });
        status=result.status;
        if(status==='failed')report(Error('入站执行未确认，网关将隔离此条，不重放'));
      } catch(error){report(error);}
      // A throw, failed receipt or lost settle reply is never proof that a tool didn't run.
      await request('settle',{id:row.id,status});
    }
  }

  function start(){
    return started ??= (async()=>{
      if(closing)throw Error('工作进程已停止');
      state='starting';
      // Systemd ordering means the gateway process exists, not that its Unix listener
      // and each configured plugin are already mounted. Retry only read-only discovery.
      // Never retry a claim, outbound call or previously selected envelope implicitly.
      const deadline=Date.now()+readyTimeoutMs;
      /** @type {Description[]} */ let inventory=[];
      for(;;){
        if(closing)return;
        let catalog;
        try {
          catalog=await request('status');
          inventory=await request('list');
        } catch(error) {
          if(!['ECONNREFUSED','ENOENT'].includes(/** @type {any} */(error).code))throw error;
        }
        if(catalog && catalog.version!==1)throw Error('IM 网关协议版本不兼容');
        if(catalog && (catalog.deviceRequired===true)!==deviceRequired)throw Error('独立入口与工作进程设备模式不一致，请在本机停稳后一起升级。');
        const expected=catalog?.channels;
        if(Array.isArray(expected) && expected.length && Array.isArray(inventory) && inventory.length===expected.length &&
          expected.every(entry=>inventory.some(item=>item.id===entry.id && item.account===entry.account)))break;
        if(Date.now()>=deadline)throw Error('等待完整网关入口清单超时，请本地检查服务');
        await delay(idleMs,undefined,{signal:idle.signal}).catch(()=>{});
      }
      await request('claim',{pid:process.pid,...(deviceRequired?{deviceRequired:true}:{})});claimed=true;
      const topology=await request('status');
      fenced=topology?.fenced===true;onFence(fenced);
      if(!Array.isArray(inventory)||!inventory.length)throw Error('入口没有可注册的通道');
      for(const spec of inventory) {
        if(closing)break;
        if(channels.has(spec.id))throw Error('入口适配器 ID 重复');
        const adapter=proxyAdapter(spec,(method,args)=>call(spec.id,method,args));
        channels.set(spec.id,{host:registerAdapter(adapter,fenced ? activate=>activatePending.push(activate) : undefined),spec});
      }
      // Unfenced: ready only after core recovery. Inherited fence: ready means all slots
      // mounted but inactive; consume() runs their recovery only after explicit resume.
      if(!fenced)await waitReady();
      if(closing)return;
      await request('ready');
      if(closing)return;
      if(fenced)state='standby';
      else await announceActive();
      if(!closing)loop=consume().catch(error=>{if(!closing){state='blocked';onFence(true);onBlocked(error);}});
    })().catch(error=>{state='blocked';throw error;});
  }

  /** Seal intake, finish the outstanding envelope, and use the core's actual per-adapter
   * lifecycle (including pending deliveries and agent turns) before surrendering a lease.
   * If any operation is ambiguous, leave the lease fenced for operator/watchdog recovery. */
  function stop(){
    return stopped ??= (async()=>{
      closing=true;idle.abort();
      const timeout=new AbortController();
      let drained;
      try{
        drained=await Promise.race([
          (async()=>{await started?.catch(()=>{});await loop;return true;})(),
          delay(drainTimeoutMs,false,{signal:timeout.signal})
        ]);
      } finally {timeout.abort();}
      if(!drained){state='blocked';throw Error('等待在途派发超时；不会释放网关所有权');}
      state='draining';
      await Promise.all([...channels.values()].map(row=>row.host.unregister()));
      const uncertain=[...channels.values()].some(({host})=>{
        const s=host.lifecycle();return s.phase!=='stopped' || s.reason!==undefined || s.leases!==0;
      });
      if(uncertain){state='blocked';throw Error('工作进程排空未确认；不会释放网关所有权');}
      if(claimed)await request('release');
      state='stopped';
    })().catch(error=>{state='blocked';throw error;});
  }
  return {start,stop,status:()=>({state,generation,channels:[...channels.keys()]})};
}
