import { renderMarkdown } from './markdown.js';

/** @param {unknown} error @param {number[]} codes */
function refused(error,codes) {
  const failure = /** @type {any} */ (error);
  return failure?.published === 'no' && codes.includes(failure.telegramCode);
}

/** Only a confirmed Bot API refusal permits a downgrade. Timeouts, malformed
 * responses and 5xx keep their uncertain receipt and never trigger a second send.
 * @param {ReturnType<typeof import('./transport.js').createHttpTransport>} api
 * @param {{chatId:number,threadId?:number,replyTo?:string,keyboard?:any}} route
 * @param {string} text @param {boolean} markdown @param {number|undefined} messageId */
export async function publishText(api,route,text,markdown,messageId) {
  if (markdown && (messageId ? api.editRichMessage : api.sendRichMessage)) {
    try {
      return messageId ? await api.editRichMessage({...route,messageId,markdown:text})
        : await api.sendRichMessage({...route,markdown:text});
    } catch (error) {
      if (!refused(error,[400,404])) throw error;
    }
  }
  /** @param {{text:string,entities?:any[]}} content */
  const publish = content => messageId ? api.editMessageText({...route,messageId,...content}) : api.sendMessage({...route,...content});
  const formatted = markdown ? renderMarkdown(text) : undefined;
  if (formatted?.entities.length) {
    try {return await publish(formatted);}
    catch (error) {if (!refused(error,[400])) throw error;}
  }
  return publish({text});
}
