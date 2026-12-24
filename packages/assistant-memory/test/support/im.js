// One rc.1 hosted session, its claimed message, and retained IM history.
// No platform, network or second store.
export function attachIm(host) {
  const routes=new Map(), history=[], delivered=new Map();
  const inboxId=(id,key)=>id+'|'+key;
  const matches=(record,row)=>record.meta.senderId===row.sender.id && record.meta.source===row.chat.source &&
    record.meta.bot===row.chat.bot && record.meta.chatId===row.chat.ref.id && record.chat===row.chat.key;
  host.services.set('im',{
    sessions:{of:id=>routes.get(id)?.record,deliveredTo:(_key,id)=>delivered.get(id)},
    history:{before:(chat,seq,n)=>history.filter(row=>row.chat.key===chat && row.seq<seq).slice(-n)}
  });
  host.services.set('assistantNativeIm',{currentTrigger:id=>routes.get(id)?.message,matches,inboxId});
  function bind(id,{sender='u1',chat='one',type='direct',thread,role='dev',source='account',bot='bot',
    cwd='/project',text='当前输入',seq=10}={}) {
    const chatKey=thread ? bot+'|'+chat+'|thread:'+thread : bot+'|'+chat;
    const message={key:bot+'|'+id+':'+seq,seq,via:'platform',text,sender:{id:sender,self:false},
      chat:{key:chatKey,source,bot,ref:{id:chat,type:thread ? 'thread' : type},
        ...(thread ? {parent:bot+'|'+chat,rootMessage:bot+'|root:'+thread} : {})}};
    const record={composition:{cwd},owner:'assistant-native-im',sessionId:id,key:'session:'+id,chat:message.chat.key,
      meta:{roleId:role,senderId:sender,chatId:chat,chatType:type,bot,source},
      };
    const relay={role:'user',source:{kind:'im',form:'relay'},id:inboxId(id,message.key),
      content:[{type:'text',text:'DSH 消息头、引用和转写'}]};
    const route={message,record,relay};
    routes.set(id,route);
    return route;
  }
  return {bind,routes,history,delivered,inboxId};
}
