import { setTimeout as delay } from 'node:timers/promises';

// GuildMessages + DirectMessages. DMs and messages explicitly mentioning the bot
// expose message.content without requesting the privileged Message Content intent.
const INTENTS = (1 << 9) | (1 << 12);
const fatal = new Set([4004,4010,4011,4012,4013,4014]);
/** @param {string} address */
function gatewayUrl(address) {
  const u = new URL(address);
  if (u.protocol !== 'wss:' || !/(^|\.)discord\.gg$/iu.test(u.hostname) || u.port || u.username || u.password) throw Error('Discord Gateway 地址无效');
  u.searchParams.set('v','10'); u.searchParams.set('encoding','json'); return u.toString();
}

/**
 * Single-shard Gateway v10 JSON. No offline message history or privileged intents.
 * @param {{token:string,applicationId:string,rest:ReturnType<typeof import('./rest.js').createRest>,socket?:(url:string)=>WebSocket,
 * sleep?:(ms:number,signal:AbortSignal)=>Promise<unknown>,now?:()=>number,random?:()=>number}} options
 */
export function createGateway({token,applicationId,rest,socket=url=>new WebSocket(url),sleep=(ms,signal)=>delay(ms,undefined,{signal}),now=Date.now,random=Math.random}) {
  let session='', resumeUrl='', lastIdentify=-Infinity;
  /** @type {number|null} */ let seq=null;
  const reset=()=>{session='';resumeUrl='';seq=null;};
  /** @param {AbortSignal} signal @param {(type:string, data:any)=>unknown} dispatch @param {(ready:boolean,detail:string)=>void} report */
  return async function run(signal,dispatch,report) {
    let failures=0;
    while(!signal.aborted) {
      const resume=Boolean(session && resumeUrl && seq!==null);
      let retryAfter=0;
      try {
        let url=resumeUrl;
        if (!resume) {
          const info=await rest('GET','/gateway/bot',undefined,true,signal);
          if (info?.session_start_limit?.remaining===0) {
            report(false,'等待 Discord 重新允许 Identify');
            await sleep(Math.max(5000,Number(info.session_start_limit.reset_after)||60000),signal); continue;
          }
          url=info?.url;
          const wait=5000-(now()-lastIdentify); if(wait>0) await sleep(wait,signal);
        }
        if(signal.aborted) break;
        const ws=socket(gatewayUrl(url));
        // Heartbeats use the last received frame. Resume from the last one
        // acknowledged by IM Host, not a message still awaiting durable intake.
        let received=seq, intake=Promise.resolve(), failed=false;
        const close=await new Promise((/** @type {(code:number)=>void} */ resolve)=>{
          /** @type {NodeJS.Timeout|undefined} */ let heartbeat;
          let ack=true, ended=false, hello=false;
          const finish=(/** @type {number} */ code)=>{
            if(ended)return; ended=true;clearTimeout(heartbeat);clearTimeout(handshake);
            signal.removeEventListener('abort',abort);
            ws.onclose=null; ws.onmessage=null; // Keep onerror until the underlying socket closes.
            try {if(ws.readyState<2) ws.close(4000,'reconnect');} catch {}
            resolve(code);
          };
          const abort=()=>finish(1000);
          const handshake=setTimeout(()=>finish(4000),30000);
          const send=(/** @type {number} */ op,/** @type {unknown} */ d)=>ws.send(JSON.stringify({op,d}));
          signal.addEventListener('abort',abort,{once:true});
          ws.onerror=()=>finish(4000); ws.onclose=e=>finish(e.code);
          ws.onmessage=e=>{
            try {
              const f=JSON.parse(String(e.data));
              if (typeof f.s==='number') received=f.s;
              switch(f.op) {
              case 10: {
                if(hello) return finish(4000); hello=true;
                const ms=f.d?.heartbeat_interval;
                if(!Number.isFinite(ms)||ms<=0) return finish(4000);
                const beat=()=>{if(!ack)return finish(4000);ack=false;
                  try {send(1,received);} catch {return finish(4000);}
                  heartbeat=setTimeout(beat,ms);};
                heartbeat=setTimeout(beat,Math.floor(random()*ms));
                if(resume) send(6,{token,session_id:session,seq});
                else {lastIdentify=now();send(2,{token,intents:INTENTS,properties:{os:process.platform,browser:'dsh-assistant',device:'dsh-assistant'}});}
                break;
              }
              case 11: ack=true;dispatch('HEARTBEAT_ACK',null);break;
              case 1: send(1,received); break;
              case 7: finish(4000); break;
              case 9: if(!f.d){failed=true;reset();}finish(4000); break;
              case 0:
                if(f.t==='READY') {
                  if(f.d?.user?.id!==applicationId) return finish(4004);
                  session=f.d.session_id;resumeUrl=f.d.resume_gateway_url;
                }
                if(f.t==='READY'||f.t==='RESUMED'){clearTimeout(handshake);failures=0;report(true,'Gateway 已就绪');}
                intake=intake.then(async()=>{
                  if(failed || signal.aborted)return;
                  await dispatch(f.t,f.d);
                  if(typeof f.s==='number')seq=f.s;
                }).catch(()=>{failed=true;finish(4000);});
                break;
              }
            } catch {finish(4000);}
          };
          if(signal.aborted)abort();
        });
        await intake;
        if(signal.aborted)break;
        if(fatal.has(close)){report(false,'Gateway 停止：Discord 关闭码 '+close+'，检查机器人身份、Intents 与分片配置');return;}
        if([4003,4005,4007,4009].includes(close))reset();
        report(false,'Gateway 断开 ('+close+')，正在重连');
      } catch (error) {
        if(signal.aborted)break;
        const status=/** @type {any} */ (error)?.status;
        retryAfter=Number(/** @type {any} */ (error)?.retryAfterMs)||0;
        if(status===401||status===403){report(false,'Discord 凭据被拒绝，Gateway 已停止');return;}
        report(false,'Gateway 暂不可用，正在重连');
      }
      try {await sleep(Math.max(retryAfter,Math.min(30000,1000*2**Math.min(failures++,5)))+Math.floor(random()*1000),signal);} catch {if(!signal.aborted)throw Error('Gateway 重连等待失败');}
    }
  };
}
