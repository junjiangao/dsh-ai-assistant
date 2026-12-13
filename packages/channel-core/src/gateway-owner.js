import { createDeviceDelivery } from './device-gate.js';
import { requireDevice } from './device-mode.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { PidLock,isAlive } from './lock.js';
import { channelOffset } from './stores.js';
import { openGatewayQueue } from './gateway-queue.js';
import { listenGateway } from './gateway-rpc.js';
import { createOwnerPolicy } from './owner-policy.js';
import { storeAttachment } from './attachment-store.js';

// Do not expose adapter.transport, arbitrary functions, secrets, or lifecycle mutation.
const methods=['send','edit','typing','probe','ackCallback','react','admit','command','setCommandMenu',
  'sendDocument','sendAlbum','preview','splitFinal','openReply','prepareAttachments'];
const refused=(/** @type {string} */ message,code='GATEWAY_UNAVAILABLE')=>Object.assign(Error(message),{published:'no',code});

/** Existing plugins run once against a ChannelHost with no DSH session/agents/scheduler.
 * @param {{home:string,socketPath:string,owners?:Record<string,readonly string[]>,expected:{id:string,account:string}[],listen?:typeof listenGateway,logger?:Pick<Console,'info'|'warn'|'error'>}} options */
export async function createGatewayOwner({home,socketPath,owners={},expected,listen=listenGateway,logger=console}) {
  const dir=join(home,'run','im-gateway');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const lock=new PidLock({path:join(dir,'owner.pid')});
  lock.acquire();
  try {
    const deviceRequired=requireDevice(home);
    const queue=openGatewayQueue(join(dir,'journal.json'));
    const policy=createOwnerPolicy(owners);
    /** @type {Map<string,{adapter:any,host:any,account:string,ready:boolean}>} */ const adapters=new Map();
    /** @type {Map<string,{channel:string,reply:any}>} */ const native=new Map();
    /** @type {Set<()=>unknown>} */ const disposers=new Set();
    const deviceDelivery = deviceRequired ? createDeviceDelivery({home,adapterFor:id=>adapters.get(id)?.adapter,authorized:policy.authorized}) : undefined;
    let closing=false,ready=false,active=false,drained=false,outbound=0;
    const status=()=>({version:1,deviceRequired,generation:queue.state.owner?.generation??null,workerPid:queue.state.owner?.pid??null,
      workerReady:ready && !!queue.state.owner && isAlive(queue.state.owner.pid),workerActive:active && !queue.state.fence && !!queue.state.owner && isAlive(queue.state.owner.pid),workerDrained:drained,fenced:!!queue.state.fence,fenceId:queue.state.fence?.id??null,
      channels:expected.map(({id,account})=>({id,account,configured:true,ready:adapters.get(id)?.ready===true})),
      inFlight:outbound+queue.state.rows.filter(r=>r.phase==='sent').length,
      pending:queue.state.rows.filter(r=>r.phase==='queued').length,quarantined:queue.state.rows.filter(r=>r.phase==='uncertain').length,
      gatewayPid:process.pid});
    /** @param {any} adapter */
    function registerAdapter(adapter) {
      const id=adapter.id, account=adapter.account??'default';
      if(!expected.some(e=>e.id===id && e.account===account)||adapters.has(id))throw Error('未预期或重复的消息实例：'+id);
      const entry=policy.register(id,account,adapter.owners);
      const slot={adapter,account,ready:false,host:/** @type {any} */(null)};
      const key=JSON.stringify([id,account]),inboxDir=join(home,'workspace','inbox');
      /** @type {import('./protocol.js').ChannelHost} */
      const host={inboxDir,deviceRequired,
        withLease:async action=>{if(closing)throw Error('入口正在停止');return await action();},
        lifecycle:()=>({id,epoch:1,phase:closing?'stopping':'active',leases:0}),
        async ingest(event){
          if(deviceRequired)return {status:'denied',detail:'device-required'};
          if(closing)return {status:'failed'};
          if(event.channel!==id||event.account!==account||!event.rawId||!policy.authorized(event,event.userId))return {status:'denied'};
          return await queue.ingest(event);
        },
        cursor:{get:()=>{
          if(Object.hasOwn(queue.state.cursors,key))return queue.state.cursors[key];
          try{return channelOffset(JSON.parse(readFileSync(join(home,'channels',id,'offset.json'),'utf8')),account);}
          catch(e){if(/** @type {any} */(e).code==='ENOENT')return null;throw e;}
        }},
        advanceCursor:async next=>{queue.advance(key,next);return {advanced:true};},
        reportPoll:()=>{},reportError:()=>logger.warn(id+': 消息通道报告异常'),
        reportHealth:detail=>{
          // WeCom HTTP is ready only after server.listen; TG only after getUpdates;
          // an unrelated getMe/credentials probe alone doesn't prove live ownership.
          if(detail.ok===false || detail.ok===true && detail.state)slot.ready=detail.ok===true;
        },
        saveAttachment:async input=>{
          if(deviceRequired)throw refused('不能接收平台附件');
          return storeAttachment(inboxDir,Date.now(),input);
        },
        stats:()=>({inFlight:status().inFlight,queueDepth:status().pending}),log:logger,
        updateOwners:async list=>entry.update(list),
        unregister:async()=>{if(adapters.get(id)!==slot)return;adapters.delete(id);entry.dispose();await adapter.stop();}
      };
      slot.host=host;adapters.set(id,slot);return host;
    }
    const core={deviceRequired,config:{owners:policy.owners},registerAdapter};
    const ctx={logger,get:(/** @type {string} */ name)=>name==='channelCore'?core:name==='channelGatewayOwner'?true:undefined,
      effect:(/** @type {()=>()=>unknown} */ start)=>{disposers.add(start());}};
    /** @param {any} req */
    async function rpc(req) {
      const {op,generation}=req;
      if(op==='status')return status();
      if(op==='list')return Array.from(adapters,([id,{account,adapter}])=>({id,account,connectionId:adapter.connectionId,deviceChats:adapter.deviceChats,deviceGroups:adapter.deviceGroups,owners:policy.owners[id],
        capabilities:adapter.capabilities??{},methods:methods.filter(fn=>typeof adapter[fn]==='function'),
        entryDefaults:adapter.entryDefaults?.(),showProgress:adapter.showProgress?.()}));
      if(op==='disarm'){
        const fence=queue.state.fence;
        if(!fence)return status(); // Retrying an already-completed operator stop.
        if(fence.id!==req.fenceId || (queue.state.owner && isAlive(queue.state.owner.pid))
          || status().inFlight || native.size)throw refused('栅栏不匹配或工作进程仍在使用入口');
        // An explicit operator stop is not a request to claim/start a worker or consume its queue.
        queue.fence(null);ready=false;active=false;drained=false;return status();
      }
      if(op==='claim'){
        if(deviceRequired && req.deviceRequired!==true)throw refused('工作进程不支持设备准入');
        if(outbound>0 && queue.state.owner?.generation!==generation)throw refused('原代次的出站尚未结束');
        if(queue.claim(generation,req.pid)){
          ready=false;active=false;drained=false;
          // Previous worker died mid-turn: close its existing passive progress windows only.
          // Do not publish or reissue a terminal answer on its behalf.
          const abandoned=[...native.values()];native.clear();
          await Promise.allSettled(abandoned.map(({reply})=>reply.cancel('')));
        }
        return status();
      }
      const holder=queue.state.owner;
      if(!generation || !holder || holder.generation!==generation)throw refused('工作代次已失效','GATEWAY_GENERATION');
      if(op==='ready'){if(expected.some(e=>!adapters.has(e.id)))throw refused('仍有配置的实例未注册');ready=true;return status();}
      const fence=queue.state.fence;
      if(op==='active'){
        if(!ready||fence)throw refused('尚未就绪或交接仍在冻结','GATEWAY_FENCED');
        active=true;return status();
      }
      if(op==='fence'){
        if(fence && (req.fenceId!==fence.id||fence.lease!==holder.lease))throw refused('已被另一交接事务冻结');
        if(!fence){queue.fence({generation,lease:holder.lease,id:req.fenceId||randomUUID()});drained=false;}
        return status();
      }
      if(op==='resume' || op==='drained'){
        if(!fence || fence.id!==req.fenceId)throw refused('交接凭据已失效');
        if(op==='drained'){if(status().inFlight || native.size)throw refused('消息或回复仍在处理中');queue.fence({...fence,sealed:true});drained=true;}
        else{queue.fence(null);drained=false;}
        return status();
      }
      if(op==='release'){if(outbound||native.size)throw refused('出站仍在处理中');queue.release();ready=false;active=false;drained=false;return status();}
      if(op==='next'){
        if(!ready)throw refused('工作进程需要重新握手就绪','GATEWAY_NOT_READY');
        return fence?{fenced:true,fenceId:fence.id}:active?queue.next():null;
      }
      if(op==='settle'){queue.settle(req.id,req.status,req.retry===true);return;}
      if(op!=='call')throw refused('未知的入口操作');
      const {channel,method,args=[]}=req;
      if(deviceRequired && method!=='probe')throw refused('设备模式禁止平台业务调用');
      const slot=adapters.get(channel);
      if(!slot || !Array.isArray(args))throw refused('消息实例或参数无效');
      if(fence && (fence.lease!==holder.lease || fence.sealed) && method!=='probe' && method!=='splitFinal')throw refused('新代次尚未激活','GATEWAY_FENCED');
      const {adapter,host}=slot;
      outbound++;
      try {
        if(method==='nativeOpen'){
          const reply=await adapter.openReply?.(...args);if(!reply)return null;
          const id=randomUUID();native.set(id,{reply,channel});return {id,mode:reply.mode};
        }
        if(['nativeUpdate','nativeFinish','nativeCancel'].includes(method)){
          const [id,...params]=args, entry=native.get(id);
          if(!entry||entry.channel!==channel)throw refused('企业微信临时回复已失效');
          const fn=method==='nativeUpdate'?'update':method==='nativeFinish'?'finish':'cancel';
          try{return await entry.reply[fn](...params);}finally{if(fn!=='update')native.delete(id);}
        }
        if(!methods.includes(method)||method==='openReply'||typeof adapter[method]!=='function')throw refused('该通道不支持这个操作');
        if(method==='prepareAttachments'){
          const input=args[0];
          const pending=queue.state.rows.find(r=>r.phase==='sent' && r.event.channel===channel &&
            r.event.account===slot.account && r.event.rawId===input?.rawId);
          if(!pending||!policy.authorized(pending.event,pending.event.userId))throw refused('媒体不属于当前受理消息');
          const copy=structuredClone(pending.event);
          await adapter.prepareAttachments(host,copy);
          return (copy.attachments??[]).map((/** @type {any} */ {fileId,...rest},/** @type {number} */ i)=>({...rest,...(fileId?{fileId:'gateway-media:'+i}:{})}));
        }
        return await adapter[method](...args);
      } finally {outbound--;}
    }
    const stopSocket=await listen(socketPath,rpc);
    /** Terminal upgrade notices only, local to the trusted request journal reader;
     * never exported as a worker RPC or exposed to a new candidate.
     * @param {{channel:string,account:string,chatId:string,threadId?:string}} route @param {string} text */
    async function sendDirect(route,text){
      const slot=adapters.get(route.channel);
      if(!slot?.ready || slot.account!==route.account || !route.chatId || !policy.owners[route.channel]?.length)
        throw refused('升级结果的原消息实例不可用');
      if(deviceDelivery)return deviceDelivery.deposit(route,text);
      return await slot.adapter.send({chatId:route.chatId,...(route.threadId?{threadId:route.threadId}:{})},text,{proactive:true});
    }
    return {ctx,rpc,sendDirect,readyChannels:()=>status().channels.filter(row=>row.ready).map(row=>row.id),async close(){
      if(closing)return;closing=true;queue.stop();
      try{await stopSocket();await Promise.allSettled([...disposers].reverse().map(async dispose=>await dispose()));
        await Promise.allSettled([...adapters.values()].map(slot=>slot.host.unregister()));}
      finally{lock.release();}
    }};
  } catch(error){lock.release();throw error;}
}
