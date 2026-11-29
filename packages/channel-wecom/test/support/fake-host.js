import { join } from 'node:path';

/**
 * adapter/插件测试用的最小假宿主（对齐 channel-core 的 ChannelHost 契约）。
 * @param {{ failIngest?: number }} [options]
 */
export function createFakeHost({ failIngest = 0 } = {}) {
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
      ingested.push(event);
      if (typeof event.nextCursor === 'number') cursor = event.nextCursor;
      if (failures > 0) {
        failures -= 1;
        return { status: 'failed', error: new Error('boom') };
      }
      return { status: 'accepted' };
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
