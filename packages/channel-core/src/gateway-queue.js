import { createHash,randomUUID } from 'node:crypto';
import { existsSync,readFileSync } from 'node:fs';
import { writeJsonAtomicSync } from './json-store.js';
import { isAlive } from './lock.js';

/** One writer (gateway process). 'sent' survives both worker and gateway restarts:
 * death after the host saw input cannot safely be converted into an automatic retry.
 * @typedef {{id:string,event:any,phase:'queued'|'sent'|'uncertain'}} Row
 * @typedef {{version:1,owner:null|{generation:string,pid:number,lease:string},fence?:{id:string,generation:string,lease:string,sealed?:boolean}|null,rows:Row[],cursors:Record<string,number|string>}} Journal */
/** @param {string} path */
export function openGatewayQueue(path) {
  /** @type {Journal} */
  let state=existsSync(path)?JSON.parse(readFileSync(path,'utf8')):{version:1,owner:null,rows:[],cursors:{}};
  if(state.version!==1 || !Array.isArray(state.rows) || !state.cursors)throw Error('消息入口日志不可读，请检查后再启动');
  /** @param {Journal} next */
  const commit=next=>{writeJsonAtomicSync(path,next);state=next;};
  /** @type {Map<string,Set<(result:any)=>void>>} */ const waiting=new Map();
  /** @param {string} id @param {string} status */
  function finish(id,status){for(const done of waiting.get(id)??[])done(status==='uncertain'?{status:'denied',detail:'gateway-uncertain'}:{status});waiting.delete(id);}
  return {
    get state(){return state;},
    /** @param {string} generation @param {number} pid */
    claim(generation,pid) {
      if(typeof generation!=='string'||!generation.trim()||!Number.isSafeInteger(pid)||pid<1||!isAlive(pid))throw Error('需要有效的工作进程与代次');
      if(state.owner?.generation===generation && state.owner.pid===pid)return false;
      if(state.owner && isAlive(state.owner.pid))throw Error('已有活动的工作进程；先排空并释放');
      const orphaned=state.rows.filter(r=>r.phase==='sent');
      commit({...state,owner:{generation,pid,lease:randomUUID()},rows:state.rows.map(r=>r.phase==='sent'?{...r,phase:'uncertain'}:r)});
      for(const row of orphaned)finish(row.id,'uncertain');
      return true;
    },
    /** @param {{id:string,generation:string,lease:string,sealed?:boolean}|null} fence */
    fence(fence){commit({...state,fence});},
    release(){if(state.rows.some(r=>r.phase==='sent'))throw Error('存在尚未结算的入站消息');commit({...state,owner:null});},
    /** @param {any} event */
    ingest(event) {
      const id=createHash('sha256').update(JSON.stringify([event.channel,event.account,event.rawId])).digest('hex');
      const found=state.rows.find(r=>r.id===id);
      if(found?.phase==='uncertain')return Promise.resolve({status:'denied',detail:'gateway-uncertain'});
      if(!found){
        if(state.rows.length>=5000)throw Error('入口持久收件箱已满，不能确认接收');
        commit({...state,rows:[...state.rows,{id,event,phase:'queued'}]});
      }
      // Preserve upstream adapter semantics (e.g. consume a WeCom choice only
      // after the worker really accepted it, never just because the gateway staged it).
      return new Promise(resolve=>{
        const set=waiting.get(id)??new Set();set.add(resolve);waiting.set(id,set);
      });
    },
    next(){
      if(state.rows.some(r=>r.phase==='sent'))return null;
      const row=state.rows.find(r=>r.phase==='queued');if(!row)return null;
      commit({...state,rows:state.rows.map(r=>r===row?{...r,phase:'sent'}:r)});
      const event=structuredClone(row.event);
      // The owner keeps platform media handles (WeCom handles can include an AES key).
      for(const [i,a] of (event.attachments??[]).entries())if(a.fileId)a.fileId='gateway-media:'+i;
      return {id:row.id,event};
    },
    /** @param {string} id @param {string} status @param {boolean} retry */
    settle(id,status,retry) {
      const row=state.rows.find(r=>r.id===id && r.phase==='sent');
      if(!row)throw Error('该入站消息未发给当前工作进程');
      if(!['accepted','denied','duplicate','command','answered','failed'].includes(status))throw Error('未识别的入站结果');
      if(status==='failed')commit({...state,rows:state.rows.map(r=>r===row?{...r,phase:retry?'queued':'uncertain'}:r)});
      else commit({...state,rows:state.rows.filter(r=>r!==row)});
      if(status!=='failed'||!retry)finish(id,status==='failed'?'uncertain':status);
    },
    /** @param {string} key @param {number|string} next */
    advance(key,next){commit({...state,cursors:{...state.cursors,[key]:next}});},
    stop(){for(const id of waiting.keys())finish(id,'failed');}
  };
}
