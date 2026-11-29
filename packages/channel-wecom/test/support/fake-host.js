import { join } from 'node:path';

/**
 * adapter/插件测试用的最小假宿主（对齐 channel-core 的 ChannelHost 契约）。
 * @param {{ failIngest?: number, ingestStatus?: 'accepted'|'denied'|'answered'|'duplicate'|'command', throwIngest?: boolean, onIngest?: (event: any) => Promise<void> | void }} [options]
 */
export function createFakeHost({ failIngest = 0, ingestStatus = 'accepted', throwIngest = false, onIngest } = {}) {
  /** @type {any[]} */
  const ingested = [];
  /** @type {any[]} */
  const saved = [];
  /** @type {any[]} */
  const errors = [];
  /** @type {any[]} */
  const health = [];
  /** @type {number[]} */
  const polls = [];
  let failures = failIngest;
  let status = ingestStatus;
  let shouldThrow = throwIngest;
  /** @type {((event: any) => Promise<void> | void) | undefined} */
  let ingestHook = onIngest;
  let cursor = 0;

  return {
    ingested,
    saved,
    errors,
    health,
    polls,
    cursor: { get: () => cursor },
    async advanceCursor(/** @type {number} */ next) {
      cursor = next;
      return { advanced: true };
    },
    /**
     * @param {any} event
     * @param {{ prepareAttachments?: (event: any) => Promise<void> }} [options]
     */
    async ingest(event, options = {}) {
      await options.prepareAttachments?.(event);
      // 在"core 处理中"调用外部回调：用来精确复现"ingest 期间被 edit() 刷新"的场景。
      if (ingestHook !== undefined) await ingestHook(event);
      ingested.push(event);
      if (typeof event.nextCursor === 'number') cursor = event.nextCursor;
      if (shouldThrow) throw new Error('ingest exploded');
      if (failures > 0) {
        failures -= 1;
        return { status: 'failed', error: new Error('boom') };
      }
      return { status };
    },
    /** @param {'accepted'|'denied'|'answered'|'duplicate'|'command'} value */
    setIngestStatus(value) {
      status = value;
    },
    /** @param {boolean} value */
    setThrowIngest(value) {
      shouldThrow = value;
    },
    /** @param {((event: any) => Promise<void> | void) | undefined} value */
    setIngestHook(value) {
      ingestHook = value;
    },
    /** @param {any} ts */
    reportPoll(ts) {
      polls.push(ts);
    },
    /** @param {any} error */
    reportError(error) {
      errors.push(error);
    },
    /** @param {any} detail */
    reportHealth(detail) {
      health.push(detail);
    },
    /**
     * @param {{ name?: string, bytes: Uint8Array }} input
     * @returns {Promise<string>}
     */
    async saveAttachment({ name, bytes }) {
      saved.push({ name, bytes });
      return join('/tmp/inbox', name ?? 'attachment');
    },
    inboxDir: '/tmp/inbox',
    stats: () => ({ inFlight: 0, queueDepth: 0 }),
    log: { info: () => {}, warn: () => {} }
  };
}

/** @param {number} [ms] */
export async function sleep(ms = 20) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
