// Only native reply placement and the Assistant's existing one-prompt
// controls. Opaque edit capabilities, platform SDK objects, callback tokens
// and arbitrary action data never cross this boundary.
const refuse=()=>Object.assign(Error('Unsupported resident interaction'),{published:'no'});
const action=/^assistant-answer:([a-f0-9]{12}):(skip|[1-6])$/u;
const decimal=(/** @type {any} */ value)=>typeof value==='string' && /^[1-9]\d{0,19}$/u.test(value);
const telegramId=(/** @type {string} */ chat,/** @type {any} */ value)=>typeof value==='string' &&
  value.startsWith(chat+':') && decimal(value.slice(chat.length+1));

/** Project DSH's Target.referrer into placement, never a transport handle.
 * DSH has already checked that the quoted history row belongs to this chat.
 * @param {string} bot @param {any} chat
 * @param {any} ref @param {any} input */
export function replyFields(bot,chat,ref,input) {
  let topic;
  if (chat?.type==='thread') {
    if (!chat.parent || !['direct','group','topic'].includes(chat.parent.type) || !chat.rootMessageId || !chat.id) throw refuse();
    topic=chat.rootMessageId;
  } else if (!['direct','group','topic'].includes(chat?.type) || typeof chat.id!=='string' || !chat.id) throw refuse();
  const chatId=chat.type==='thread' ? chat.parent.id : chat.id;
  const {quote,buttons}=input;
  const tg=bot.startsWith('telegram:'), discord=bot.startsWith('discord:');
  if (quote!==undefined && (typeof quote!=='string' || !quote.length || quote.length>512 ||
      (tg && !telegramId(chatId,quote)) || (discord && !decimal(quote)))) throw refuse();
  if (ref!==undefined) {
    if (!ref || typeof ref!=='object' || Array.isArray(ref)) throw refuse();
    if (tg || discord) {
      if (Object.keys(ref).some(k=>!['chat','message'].includes(k)) ||
          ref.chat!==chatId || !(tg ? telegramId(chatId,ref.message) : decimal(ref.message))) throw refuse();
    } else if (Object.keys(ref).some(k=>!['transcribedAudio','groupRouting'].includes(k))) throw refuse();
  }
  if (tg && topic!==undefined && !decimal(topic)) throw refuse();
  if (buttons!==undefined && !Array.isArray(buttons)) throw refuse();
  if (buttons?.length) {
    if ((!tg && !discord) || buttons.length>7 || input.album || input.file || !input.text?.trim()) throw refuse();
    const prompt=action.exec(buttons[0]?.id)?.[1];
    if (!prompt || new Set(buttons.map((/** @type {any} */ b)=>b?.id)).size!==buttons.length) throw refuse();
    for (const b of buttons) {
      if (typeof b?.id!=='string' || action.exec(b.id)?.[1]!==prompt || typeof b.label!=='string' ||
          !b.label.trim() || b.label.length>80 || Object.keys(b).some(k=>!['id','label'].includes(k))) throw refuse();
    }
  }
  return {topic,fields:{...(quote===undefined ? {} : {quote}),
    ...(buttons?.length ? {buttons:buttons.map((/** @type {any} */ {id,label})=>({id,label}))} : {})}};
}

/** Live callbacks are strictly transient, not DSH message receipts.
 * @param {string} bot @param {any} frame */
export function buttonFrame(bot,frame) {
  const {eventId,button}=frame;
  const {id,chat,user,message,time,referrer}=button;
  const tg=bot.startsWith('telegram:');
  const parentId=chat?.type==='thread' ? chat.parent?.id : chat?.id;
  if ((!tg && !bot.startsWith('discord:')) || typeof eventId!=='string' || !/^callback:[\w-]{1,128}$/u.test(eventId) ||
      typeof id!=='string' || !action.test(id) || button.data!==undefined || !decimal(user?.id) ||
      !Number.isSafeInteger(time) || !['direct','group','thread'].includes(chat?.type) ||
      typeof chat.id!=='string' || !chat.id || typeof parentId!=='string' || !/^-?[1-9]\d{0,19}$/u.test(parentId) ||
      message?.chat?.id!==chat.id || message.chat.type!==chat.type ||
      !(chat.type==='thread' ? chat.parent && ['direct','group','topic'].includes(chat.parent.type) &&
        typeof chat.rootMessageId==='string' && (!tg || decimal(chat.rootMessageId)) : true) ||
      !(tg ? telegramId(parentId,message.id) : decimal(message.id))) throw refuse();
  if (tg && (referrer?.chat!==parentId || referrer.message!==message.id || referrer.thread!==undefined)) throw refuse();
  return {eventId,button:{id,chat,user:{id:user.id},message:{id:message.id,chat},time,
    ...(tg ? {referrer:{chat:parentId,message:message.id}} : {})}};
}
