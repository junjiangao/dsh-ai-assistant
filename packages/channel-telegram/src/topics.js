import { existsSync, readFileSync } from 'node:fs';
import { writeJsonAtomicSync } from '@junjiangao/channel-core';

/** @param {string} path @param {any} transport */
export function createTopicManager(path, transport) {
  /** @type {Record<string,{chatId:string,id:string,name:string,owner:string}>} */
  let entries = {};
  if (existsSync(path)) {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (data.version !== 1 || !data.entries || typeof data.entries !== 'object') throw new Error('Telegram 话题状态格式无效');
    entries = data.entries;
  }
  return {
    list: () => Object.values(entries),
    /** @param {import('@junjiangao/channel-core').InboundEvent} event */
    observe(event) {
      const name = event.telegram?.topicName;
      if (!event.threadId || !name) return;
      const key = JSON.stringify(['observed', event.chatId, event.threadId]);
      entries = { ...entries, [key]: { chatId: event.chatId, owner: event.userId, id: event.threadId, name: name.slice(0, 80) } };
      writeJsonAtomicSync(path, { version: 1, entries });
    },
    /** @param {import('@junjiangao/channel-core').InboundEvent} event */
    async command(event) {
      const match = /^\/topic(?:@[\w]+)?(?:\s+([\s\S]*))?$/iu.exec(event.text.trim());
      if (!match) return undefined;
      if (event.chatType !== 'private') return '群话题请在 Telegram 群管理界面创建，再在个人助手设置中绑定角色。';
      const args = (match[1] ?? 'status').trim();
      if (args.startsWith('restore ')) return undefined;
      if (args === 'list') {
        const owned = Object.values(entries).filter((row) => row.chatId === event.chatId && row.owner === event.userId);
        return owned.map((row) => `${row.id} · ${row.name}`).join('\n') || '尚无已创建的话题。用 /topic new <名称> 创建。';
      }
      if (args === 'status' || args === '') {
        const me = await transport.getMe();
        return '当前话题 · ' + (event.threadId ?? '私聊主入口') + '\n私聊话题能力 · ' +
          (me.has_topics_enabled ? '已启用' : '请在 BotFather 的 Threads Settings 启用') + '\n/topic new <名称> · /topic list';
      }
      const name = /^new\s+(.{1,80})$/u.exec(args)?.[1];
      if (!name || /[\r\n]/u.test(name)) return '用法 · /topic new <名称>、/topic list 或 /topic status。';
      const me = await transport.getMe();
      if (!me.has_topics_enabled || typeof transport.createForumTopic !== 'function') return '请先在 BotFather 的 Threads Settings 启用私聊话题。';
      const key = JSON.stringify([event.chatId, event.rawId]);
      const old = entries[key];
      if (old) return old.id === 'pending' ? '话题创建结果待核对，请先检查 Telegram 话题列表。' : '已创建话题 · ' + old.name + ' · ' + old.id;
      entries = { ...entries, [key]: { chatId: event.chatId, owner: event.userId, id: 'pending', name } };
      writeJsonAtomicSync(path, { version: 1, entries });
      let topic;
      try { topic = await transport.createForumTopic({ chatId: Number(event.chatId), name }); }
      catch (error) {
        if (/** @type {any} */ (error)?.telegramCode !== undefined) {
          delete entries[key];
          writeJsonAtomicSync(path, { version: 1, entries });
        }
        return '创建未确认，请检查 Telegram 话题列表后再试。';
      }
      entries = { ...entries, [key]: { chatId: event.chatId, owner: event.userId, id: String(topic.message_thread_id), name } };
      writeJsonAtomicSync(path, { version: 1, entries });
      return '已创建话题 · ' + name + ' · ' + topic.message_thread_id + '\n进入话题后用 /agent 选择角色，或在个人助手的消息通道页绑定。';
    }
  };
}
