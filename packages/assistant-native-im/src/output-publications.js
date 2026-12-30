import { IM_PUBLICATION_TOOLS, publicationStatus, structuredToolResult } from '@junjiangao/assistant-runtime/tool-observation';

const toolNames = IM_PUBLICATION_TOOLS;
const unknownNotice = '本轮消息工具有一笔发送未确认。请先核对原聊天；完整答复可在同一会话的 Web 中查看，未自动补发。';
const failedFileNotice = '本轮消息工具未发出附件；这里仅补发文字答复，可在同一会话的 Web 中核对文件。';
const failedNotice = '本轮消息工具有明确未送达的消息；已发送的内容不会重复发布，请在同一会话的 Web 中核对。';

/**
 * Native IM tools return a structured canonical value. tools/result covers
 * direct and PTC nested calls; the durable session events only fill missing
 * attempt/turn information, and a persisted preview never proves success.
 */
export function observePublications() {
  /** @type {Map<string,{file:boolean,status:string}>} */
  const calls = new Map();
  let untracked = false;
  /** @param {unknown} callId @param {boolean} file */
  function attempt(callId, file) {
    if (typeof callId !== 'string' || !callId || calls.size >= 128) {
      untracked = true;
      return undefined;
    }
    const existing = calls.get(callId);
    if (existing) return existing;
    const call = { file, status: 'pending' };
    calls.set(callId, call);
    return call;
  }
  return {
    /** @param {string} type @param {any} data */
    observe(type, data) {
      if (type === 'tool/call' && toolNames.has(data.name)) {
        attempt(data.callId, data.name === 'im_send_file');
      }
      if (type === 'tool/ptc-dispatch-start' && toolNames.has(data.name)) {
        attempt(data.subCallId, data.name === 'im_send_file');
      }
      if (type === 'tool/ptc-dispatch' && toolNames.has(data.name)) {
        const call = attempt(data.subCallId, data.name === 'im_send_file');
        // Durable dispatch content may be a preview or locator; only mark an
        // attempt without a structured tools/result as unknown.
        if (call && call.status === 'pending') call.status = 'unknown';
      }
      if (type === 'tool/result') {
        const { source, content, isError } = data.message ?? {};
        const callId = source?.callId;
        const call = typeof callId === 'string' ? calls.get(callId) : undefined;
        if (!call || !['pending','unknown'].includes(call.status)) return;
        if (isError) {
          call.status = 'uncertain';
          return;
        }
        const value = structuredToolResult({ content });
        if (!value) {
          call.status = 'unknown';
          return;
        }
        const next = publicationStatus({}, value);
        call.status = next === 'unknown' ? 'unknown' : next;
      }
    },
    /** Native tools/result: preferred for direct and nested calls.
     * @param {any} exec @param {any} result */
    observeResult(exec, result) {
      if (!toolNames.has(exec?.name)) return;
      const callId = exec.callId;
      let call = typeof callId === 'string' ? calls.get(callId) : undefined;
      if (!call) call = attempt(callId, exec.name === 'im_send_file');
      if (!call || !['pending','unknown'].includes(call.status)) return;
      call.status = publicationStatus(result, structuredToolResult(result));
    },
    attempted: () => untracked || calls.size > 0,
    attemptedFile: () => untracked || [...calls.values()].some(call => call.file),
    outcome() {
      const entries = [...calls.values()];
      if (untracked || entries.some(call => ['pending','unknown','uncertain','partial'].includes(call.status))) {
        return { send: 'notice', notice: unknownNotice };
      }
      if (entries.some(call => call.status === 'confirmed')) {
        if (entries.some(call => call.status === 'failed')) return { send: 'notice', notice: failedNotice };
        return { send: 'suppress' };
      }
      if (entries.some(call => call.file)) return { send: 'final', notice: failedFileNotice };
      return { send: 'final' };
    }
  };
}
