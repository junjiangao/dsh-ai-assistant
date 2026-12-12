/** @typedef {import('./stores.js').LedgerEntry} LedgerEntry */

/**
 * Attachment retries are distinct from Telegram's final-message retries.
 * Only a user-facing partial delivery on the currently bound route can be selected.
 * @param {LedgerEntry[]} entries
 * @param {string} sessionId
 * @param {string} routeKey
 * @param {string} actor
 */
export function latestPartialAttachments(entries, sessionId, routeKey, actor) {
  return entries.findLast((entry) => entry.sessionId === sessionId && entry.routeKey === routeKey &&
    entry.kind === 'user' && entry.state === 'aborted' && !entry.tombstone &&
    entry.abandonReason === 'attachment-incomplete' && entry.segments?.[1]?.ownerId === actor);
}

/** @param {LedgerEntry} entry */
export function describePartialAttachments(entry) {
  const parts = (entry.segments ?? []).slice(1);
  const retryable = parts.some((part) => part.status === 'pending' && part.sha256 && part.path);
  return [
    '回合 ' + (entry.turn ?? '最新') + ' · 正文已送达',
    ...parts.map((part, index) => '附件 ' + (index + 1) + ' · ' + (
      part.status === 'sent' ? '已送达' :
      part.status === 'pending' ? (part.sha256 && part.path ? '未送达，可补发' : '未送达，不能自动补发') :
        '回执待核对')),
    ...(retryable ? ['/delivery retry 只补发明确未送达且能校验的附件，不重发正文。'] : []),
    ...(parts.some((part) => part.status === 'unknown' || part.status === 'sending') ?
      ['回执未知的附件不会重发，请在原聊天核对。'] : [])
  ].join('\n');
}
