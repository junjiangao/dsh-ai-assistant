const toolNames = new Set(['im_send','im_reply','im_send_file']);
const statuses = new Set(['confirmed','failed','uncertain','partial']);

const unknownNotice = '本轮消息工具有一笔发送未确认。请先核对原聊天；完整答复可在同一会话的 Web 中查看，未自动补发。';
const failedFileNotice = '本轮消息工具未发出附件；这里仅补发文字答复，可在同一会话的 Web 中核对文件。';
const failedNotice = '本轮消息工具有明确未送达的消息；已发送的内容不会重复发布，请在同一会话的 Web 中核对。';

/**
 * Native rc.1 IM tools render the structured send result as a single JSON text
 * block and DSH links it to the original tool/call by ToolResultMessage.source.callId.
 * Do not treat tool invocation, generic errors, truncated render or prose as a
 * confirmed send or confirmed no-send.
 */
export function observePublications() {
  /** @type {Map<string,{file:boolean,status:string}>} */
  const calls = new Map();
  let untracked = false;
  return {
    /** @param {string} type @param {any} data */
    observe(type,data) {
      if (type === 'tool/call' && toolNames.has(data.name)) {
        if (typeof data.callId !== 'string' || !data.callId || calls.has(data.callId) || calls.size >= 128) {
          untracked = true;
        } else calls.set(data.callId,{file:data.name==='im_send_file',status:'pending'});
      }
      if (type === 'tool/result') {
        const {source,content,isError}=data.message ?? {};
        const call=calls.get(source?.callId);
        if (!call || call.status!=='pending' || isError || !Array.isArray(content) || content.length!==1 ||
          content[0]?.type!=='text' || typeof content[0].text!=='string' || content[0].text.length>32_768) return;
        try {
          const result=JSON.parse(content[0].text);
          if(statuses.has(result?.status)) call.status=result.status;
        } catch { /* unknown: no structured native receipt */ }
      }
    },
    attempted:()=>untracked || calls.size>0,
    attemptedFile:()=>untracked || [...calls.values()].some(call=>call.file),
    outcome() {
      const entries=[...calls.values()];
      if (untracked || entries.some(call=>['pending','uncertain','partial'].includes(call.status))) {
        return {send:'notice', notice:unknownNotice};
      }
      if (entries.some(call=>call.status==='confirmed')) {
        if (entries.some(call=>call.status==='failed')) return {send:'notice',notice:failedNotice};
        return {send:'suppress'};
      }
      if (entries.some(call=>call.file)) return {send:'final',notice:failedFileNotice};
      return {send:'final'};
    }
  };
}
