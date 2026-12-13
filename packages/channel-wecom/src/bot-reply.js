import { randomUUID } from 'node:crypto';
import { splitTextByBytes } from './render.js';

const STREAM_BYTES = 20480;
const INITIAL_WINDOW_MS = 5000;
const STREAM_WINDOW_MS = 360000;
const UPDATE_MS = 1000;

/** @param {unknown} error */
function unconfirmed(error) {
  const failure = /** @type {{code?:string,published?:string}|undefined} */ (error);
  return failure?.published === 'unknown' || failure?.code === 'WECOM_ACK_UNKNOWN';
}

/** @typedef {import('@junjiangao/channel-core').NativeReply} NativeReply */
/** @typedef {{firstMs?:number, windowMs?:number, updateMs?:number, closeBeforeMs?:number}} Timing */

/**
 * A passive reply retains the original request even when other messages from
 * the same chat arrive. Progress and terminal frames share one write queue.
 * @param {{ mode:NativeReply['mode'],showThinking?:boolean,receivedAt:number,queued:boolean,maxBytes:number,active:()=>boolean,
 * respond:(body:object,limit?:number)=>Promise<string>,proactive:(text:string)=>Promise<string>,timing?:Timing }} options
 * @returns {NativeReply}
 */
export function createBotReply({ mode, showThinking = true, receivedAt, queued, maxBytes, active, respond, proactive, timing = {} }) {
  const id = randomUUID();
  const firstDeadline = receivedAt + (timing.firstMs ?? INITIAL_WINDOW_MS);
  const interval = timing.updateMs ?? UPDATE_MS;
  const window = timing.windowMs ?? STREAM_WINDOW_MS;
  /** @type {NodeJS.Timeout|undefined} */
  let refresh;
  /** @type {NodeJS.Timeout|undefined} */
  let deadline;
  /** @type {Promise<unknown>} */
  let chain = Promise.resolve();
  /** @type {'new'|'opening'|'open'|'uncertain'|'closed'|'expired'} */
  let state = 'new';
  let last = '';
  let latest = '';
  let endAt = 0;
  let lastSentAt = 0;
  let updating = false;
  let finalizing = false;
  /** @type {Promise<{messageId:string}>|undefined} */
  let result;

  /** @param {string} text @param {boolean} finish @param {number} [limit] */
  function frame(text, finish, limit) {
    return respond({ msgtype: 'stream', stream: { id, content: splitTextByBytes(text, Math.min(STREAM_BYTES, maxBytes))[0] ?? '', finish } }, limit);
  }

  /** @param {string} text */
  function startFrame(text) {
    const openedAt = Date.now();
    if (state !== 'new' || !active() || openedAt >= firstDeadline) return;
    state = 'opening';
    endAt = openedAt + window;
    lastSentAt = openedAt;
    chain = frame(text, false, firstDeadline - openedAt).then(() => {
      last = text;
      lastSentAt = Date.now();
      state = 'open';
    }, (error) => { state = unconfirmed(error) ? 'uncertain' : 'expired'; });
    deadline = setTimeout(() => {
      void seal(showThinking ? '处理仍在进行，结果将在完成后发送。' : undefined).catch(() => undefined);
    }, Math.max(1, window - (timing.closeBeforeMs ?? 15000))).unref();
  }

  if (mode !== 'off' && showThinking) startFrame(queued ? '排队中…' : '正在处理…');

  /** @param {string} [text] */
  async function seal(text) {
    clearTimeout(refresh);
    refresh = undefined;
    clearTimeout(deadline);
    const sending = chain.then(async () => {
      if (state !== 'open') return false;
      state = 'closed';
      if (!active() || Date.now() >= endAt) return false;
      await frame(text ?? last, true);
      return true;
    });
    chain = sending.catch(() => undefined);
    return await sending;
  }

  function updateLater() {
    if (finalizing || updating || refresh !== undefined || latest === last) return;
    const delay = Math.max(1, lastSentAt + interval - Date.now());
    refresh = setTimeout(() => {
      refresh = undefined;
      updating = true;
      let attempted = latest;
      const next = chain.then(async () => {
        if (finalizing || state !== 'open' || !active() || latest === last || Date.now() >= endAt) return;
        const text = latest;
        attempted = text;
        lastSentAt = Date.now();
        try {
          await frame(text, false);
          last = text;
        } catch (error) {
          if (unconfirmed(error)) state = 'uncertain';
        }
      });
      chain = next.catch(() => undefined).finally(() => {
        updating = false;
        if (latest !== attempted && state === 'open') updateLater();
      });
    }, delay).unref();
  }

  return {
    mode,
    update(text, stage) {
      if (mode === 'off' || finalizing || state === 'closed' || state === 'expired') return;
      if (showThinking) {
        // 企业微信同一 stream 的更新是整段替换：有正文就只展示正文；
        // 阶段提示只能独占尚无正文（或显式 status 模式）的临时帧。
        latest = mode === 'stream' && text.trim() ? text : stage || '正在生成回复…';
      } else {
        if (mode !== 'stream' || (!text.trim() && state === 'new')) return;
        // 先前送出的公开文字后来被识别为工具步骤时也要撤下，不能在等终稿时留下旧旁白。
        latest = text.trim() ? text : '…';
        if (state === 'new') {
          startFrame(text);
          return;
        }
      }
      updateLater();
    },
    finish(text) {
      result ??= (async () => {
        finalizing = true;
        clearTimeout(refresh);
        clearTimeout(deadline);
        // 关闭流式时所有分段都要走 aibot_send_msg 的同一条串行队列：首段若改走被动回复
        // （aibot_respond_msg），就会与后续分段分属两条通道，出现"后一段先到、前一段不显示"。
        if (mode === 'off') return { messageId: await proactive(text) };
        await chain;
        if (state === 'open' && active() && Date.now() < endAt) {
          try {
            const messageId = await frame(text, true);
            state = 'closed';
            return { messageId };
          } catch (error) {
            if (unconfirmed(error)) throw error;
            // Close the preview before sending the actual result by another route.
            await seal(showThinking ? '此处的流式回复已结束。' : undefined).catch(() => undefined);
          }
        }
        // 被动回复只在 5 秒窗口内有效：过了 firstDeadline 还拿原 req_id 发，
        // 平台不会显示这条消息，只能改走 aibot_send_msg。
        if (state === 'new' && active()) {
          // 只把**剩余**窗口交给被动回复：出队时若已过期，bot-transport 会按窗口拒绝，
          // 回退到下面的 proactive，而不是拿一个过期的 req_id 静默丢消息。
          const remaining = firstDeadline - Date.now();
          if (remaining > 0) {
            try {
              return { messageId: await respond({ msgtype: 'markdown', markdown: { content: text } }, remaining) };
            } catch (error) {
              if (unconfirmed(error)) throw error;
            }
          }
        }
        return { messageId: await proactive(text) };
      })();
      return result;
    },
    async cancel(text) {
      if (finalizing) return;
      finalizing = true;
      await seal(text).catch(() => undefined);
    }
  };
}
