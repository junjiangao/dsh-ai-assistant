import { createGateway } from './gateway.js';
import { createRest,isId } from './rest.js';
const refused=(/** @type {string} */ msg)=>Object.assign(Error(msg),{published:'no'});
/** Discord limits message content to 2000 characters. Do not split a UTF-16 pair.
 * @param {string} text @param {number} [max] */
export function splitText(text,max=2000) {
  const limit=Math.max(2,Math.min(2000,max)),parts=[];
  while(text.length>limit){
    let end=text.lastIndexOf('\n',limit-1)+1;
    if(end<limit/2)end=limit;
    if(/[\uD800-\uDBFF]/u.test(text[end-1]))end--;
    parts.push(text.slice(0,end));text=text.slice(end);
  }
  if(text)parts.push(text);return parts;
}
/** @param {import('@junjiangao/channel-core').Button[][]} buttons */
function components(buttons){
  const flat=buttons.flat();
  if(flat.length>25)throw refused('Discord 每条消息最多支持 25 个按钮');
  const rows=[];
  for(let i=0;i<flat.length;i+=5)rows.push({type:1,components:flat.slice(i,i+5).map(b=>{
    const id='dsh:'+b.data;
    if(id.length>100)throw refused('Discord 按钮 ID 过长');
    return {type:2,style:2,label:splitText(b.label,80)[0],custom_id:id};
  })});
  return rows;
}

/** @param {NonNullable<ReturnType<typeof import('./config.js').configuration>>} config
 * @param {()=>readonly string[]} getOwners
 * @param {{rest?:ReturnType<typeof createRest>,gateway?:ReturnType<typeof createGateway>}} [io]
 * @returns {import('@junjiangao/channel-core').ChannelAdapter} */
export function createDiscordAdapter(config,getOwners,io={}) {
  const {token,applicationId,owners}=config, channels=new Set(config.channels);
  const rest=io.rest??createRest(token), gateway=io.gateway??createGateway({token,applicationId,rest});
  /** @type {Map<string,string>} */ const dmChannels=new Map(), interactions=new Map();
  /** @type {AbortController|undefined} */ let controller;
  /** @type {Promise<void>|undefined} */ let loop;
  let verified=false, connected=false;
  const safeMentions={parse:[],replied_user:false};
  const verify=async()=>{
    if(verified)return;
    if((await rest('GET','/users/@me'))?.id!==applicationId)throw refused('Discord Bot 身份与 Application ID 不一致');
    verified=true;
  };
  // Failures before POST /messages cannot have published that message, even when
  // e.g. creating the DM itself timed out. Preserve the ledger's retry decision.
  /** @param {import('@junjiangao/channel-core').ChatRef} chat */
  async function destination(chat){
    try {return await resolveTarget(chat);}
    catch(error){if(error instanceof Error) Object.assign(error,{published:'no'});throw error;}
  }
  /** @param {import('@junjiangao/channel-core').ChatRef} chat */
  async function resolveTarget({chatId,threadId}){
    if(threadId)throw refused('Discord 线程直接使用该线程的频道 ID');
    if(chatId.startsWith('guild-')){
      const id=chatId.slice(6); if(!channels.has(id))throw refused('Discord 频道不在白名单中');
      await verify();return id;
    }
    if(!isId(chatId)||!getOwners().includes(chatId))throw refused('Discord 私聊目标未授权');
    await verify();let id=dmChannels.get(chatId);
    if(!id){const dm=await rest('POST','/users/@me/channels',{recipient_id:chatId});
      if(!isId(dm?.id))throw refused('Discord 未返回私聊频道');
      id=String(dm.id);dmChannels.set(chatId,id);}
    return id;
  }
  /** @param {import('@junjiangao/channel-core').ChannelHost} host @param {string} name @param {any} msg */
  function dispatch(host,name,msg){
    if(name==='READY'){verified=true;return;}
    if(name==='HEARTBEAT_ACK'){host.reportPoll(Date.now());return;}
    if(host.deviceRequired===true)return; // Discord 事件只证明账号，不证明设备。
    const button=name==='INTERACTION_CREATE';
    if(name!=='MESSAGE_CREATE'&&!button)return;
    if(button&&(msg?.type!==3||msg.application_id!==applicationId||msg.data?.component_type!==2||
       typeof msg.data?.custom_id!=='string'||!msg.data.custom_id.startsWith('dsh:')||typeof msg.token!=='string'))return;
    if(!button&&(![0,19].includes(msg?.type)||msg.webhook_id))return;
    const user=button?(msg.member?.user??msg.user):msg.author;
    if(!isId(user?.id)||user.bot||user.system||!getOwners().includes(user.id)||!isId(msg.id)||!isId(msg.channel_id))return;
    const group=msg.guild_id!=null;
    if(group&&!channels.has(msg.channel_id))return;
    let content=String(msg.content??'').trim();
    if(!button){
      const mention=new RegExp('<@!?'+applicationId+'>','gu');
      if(group&&(!msg.mentions?.some((/** @type {any} */ u)=>u.id===applicationId)||!mention.test(content)))return;
      content=content.replace(mention,'').trim();
    }
    if(!button&&!content)return;
    if(!group)dmChannels.set(user.id,msg.channel_id);
    const event=/** @type {import('@junjiangao/channel-core').InboundEvent} */ ({
      channel:'discord',account:applicationId,rawId:msg.id,nextCursor:msg.id,receivedAt:Date.now(),userId:user.id,
      chatId:group?'guild-'+msg.channel_id:user.id,chatType:group?'group':'private',kind:button?'callback':'message',
      text:button?'':content,...(button?{callback:{id:msg.id,data:msg.data.custom_id.slice(4)}}:{groupMessageId:msg.id})
    });
    // Acknowledge a component on time without claiming its action succeeded. The core
    // still checks receipt, owner, route and the pending request/nonce before acting.
    void host.withLease(async()=>{
      if(button){
        await rest('POST','/interactions/'+msg.id+'/'+encodeURIComponent(msg.token)+'/callback',{type:5,data:{flags:64}},false);
        interactions.set(msg.id,msg.token);
      }
      try {
        const result=await host.ingest(event);
        if(result.status==='failed')host.reportError(Error('Discord 入站处理失败；可重发消息'));
        if(button&&interactions.has(msg.id))await acknowledge(msg.id,result.detail==='gateway-uncertain'?'处理结果待核对，请勿重复执行':result.status==='failed'?'暂时未处理':'请求已处理或已失效');
      } finally {if(button)interactions.delete(msg.id);}
    }).catch(()=>host.reportError(Error('Discord 入站或按钮回应失败')));
  }
  /** @param {string} id @param {string} [text] */
  async function acknowledge(id,text='已处理'){
    const interaction=interactions.get(id);if(!interaction)return;
    interactions.delete(id);
    await rest('PATCH','/webhooks/'+applicationId+'/'+encodeURIComponent(interaction)+'/messages/@original',{content:text,allowed_mentions:safeMentions},false);
  }
  return {
    id:'discord',account:applicationId,connectionId:'discord:'+applicationId,deviceGroups:[...channels].map(id=>'guild-'+id),owners,
    capabilities:{edit:true,buttons:true,typing:true,streaming:false},
    entryDefaults:()=>({streaming:false,selected:{reply:'final',progress:'off'},source:{reply:'部署',progress:'部署'}}),
    showProgress:()=>false,
    // 核心给后续分段添加序号；不预留空间会让一次账本发送变成两次平台请求。
    splitFinal:(text,limit=2000)=>text.length<=Math.min(limit,2000)?[text]:splitText(text,Math.min(limit,1968)),
    ackCallback:acknowledge,
    async start(host){
      if(controller)return;controller=new AbortController();const signal=controller.signal;
      loop=gateway(signal,(name,msg)=>{if(!signal.aborted)dispatch(host,name,msg);},(ready,detail)=>{
        connected=ready;if(ready)host.reportPoll(Date.now());host.reportHealth({ok:ready,state:ready?'connected':'disconnected',detail});
      }).catch(()=>{if(!signal.aborted)host.reportError(Error('Discord Gateway 停止'));});
    },
    pause(){controller?.abort();connected=false;},
    async stop(){controller?.abort();await loop;controller=undefined;loop=undefined;connected=false;interactions.clear();dmChannels.clear();},
    async probe(){return {ok:connected,detail:connected?'Discord Gateway 已就绪':'Discord Gateway 未就绪'};},
    async typing(chat){await rest('POST','/channels/'+await destination(chat)+'/typing');},
    async send(chat,text,opts={}){
      const path='/channels/'+await destination(chat)+'/messages', parts=splitText(text), choices=components(opts.buttons??[]);
      if(!parts.length)throw refused('Discord 不接受空正文');
      let id='';
      for(const [i,content] of parts.entries()) {
        try {
          const sent=await rest('POST',path,{content,allowed_mentions:safeMentions,flags:4,
            ...(i===0&&isId(chat.replyTo)?{message_reference:{message_id:chat.replyTo,fail_if_not_exists:false}}:{}),
            ...(i===parts.length-1&&choices.length?{components:choices}:{})});
          if(!isId(sent?.id))throw Object.assign(Error('Discord 消息回执未确认'),{published:'unknown'});
          id=sent.id;
        }catch(error){
          if(id)throw Object.assign(Error('Discord 长消息部分已送达，请核对'),{published:'unknown'});
          throw error;
        }
      }
      return {messageId:id};
    },
    async edit(chat,id,text,opts={}){
      if(!isId(id))throw refused('Discord 消息 ID 无效');
      await rest('PATCH','/channels/'+await destination(chat)+'/messages/'+id,
        {content:splitText(text)[0],allowed_mentions:safeMentions,flags:4,components:components(opts.buttons??[])});
      return 'ok';
    }
  };
}
