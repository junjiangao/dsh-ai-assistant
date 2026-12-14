import { assertOperationActive } from '@junjiangao/assistant-runtime/operation-scope';

const MANAGED = ['default', 'all_private_chats', 'all_group_chats'];
const GLOBAL = [...MANAGED, 'all_chat_administrators'];
const CHAT = ['chat', 'chat_administrators', 'chat_member'];

/** @typedef {{scope: {type: string, chat_id?: number, user_id?: number}, languageCode?: string}} MenuTarget */

/** Read only exact scope/language pairs; never guess a chat, member or locale.
 * @param {unknown} value
 * @returns {MenuTarget[]}
 */
export function menuCleanupTargets(value) {
  if (value === undefined || value === '') return [];
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { throw new Error('commandMenuCleanup: 需要 JSON 数组'); }
  }
  if (!Array.isArray(value) || value.length > 32) throw new Error('commandMenuCleanup: 最多 32 个明确的菜单范围');
  return value.map((entry) => {
    if (!entry || ![...GLOBAL, ...CHAT].includes(entry.type)) throw new Error('commandMenuCleanup: 未知菜单范围');
    const {type, language_code: lang} = entry;
    const keys = ['type', 'language_code'];
    /** @type {MenuTarget['scope']} */
    const scope = {type};
    if (CHAT.includes(type)) { keys.push('chat_id'); scope.chat_id = menuId(entry.chat_id, 'chat_id'); }
    if (type === 'chat_member') { keys.push('user_id'); scope.user_id = menuId(entry.user_id, 'user_id'); }
    if (Object.keys(entry).some(key => !keys.includes(key))) throw new Error('commandMenuCleanup: 范围字段不匹配');
    if (lang !== undefined && (typeof lang !== 'string' || !/^[a-z]{2}$/u.test(lang))) throw new Error('commandMenuCleanup: language_code 须为小写双字母语言代码，不分语言时省略');
    // Blank-language global menus are reconciled separately, never delete the live fallback.
    if (MANAGED.includes(type) && lang === undefined) throw new Error('commandMenuCleanup: 此无语言菜单由助手直接维护，无需清理');
    return {scope, ...(lang === undefined ? {} : {languageCode: lang})};
  });
}

/** @param {unknown} value @param {string} key */
function menuId(value, key) {
  if (!['number','string'].includes(typeof value) || !/^-?[1-9]\d*$/u.test(String(value)) || !Number.isSafeInteger(Number(value)) || (key === 'user_id' && Number(value) <= 0)) throw new Error('commandMenuCleanup: 需要有效的 '+key);
  return Number(value);
}

/** Core serializes registry changes. Cache only acknowledged writes for this adapter lifetime.
 * @param {any} transport @param {MenuTarget[]} cleanup
 */
export function createCommandMenuPublisher(transport, cleanup) {
  /** @type {Map<string,string>} */
  const published = new Map();
  const obsolete = new Map([{scope:{type:'all_chat_administrators'}}, ...cleanup].map(target => [JSON.stringify(target),target]));
  /** @param {Array<{name:string,description:string}>} commands */
  return async (commands) => {
    if (typeof transport.setMyCommands !== 'function' || typeof transport.deleteMyCommands !== 'function') throw new Error('channel-telegram: 传输不支持命令菜单同步');
    const menu = commandMenu(commands);
    const groupMenu = menu.filter(item => item.command !== 'topic');
    for (const type of MANAGED) {
      const desired = type === 'all_group_chats' ? groupMenu : menu;
      const signature = JSON.stringify(desired);
      if (published.get(type) === signature) continue;
      assertOperationActive();
      if (desired.length) await transport.setMyCommands({scope:{type}, commands:desired});
      else await transport.deleteMyCommands({scope:{type}});
      published.set(type, signature);
    }
    // Only remove overrides after the current fallback has actually been installed.
    const errors = [];
    for (const [key,target] of obsolete) {
      if (published.has(key)) continue;
      assertOperationActive();
      try {
        await transport.deleteMyCommands(target);
        published.set(key, 'cleared');
      } catch (err) {
        if (Number.isFinite(/** @type {any} */ (err)?.retryAfterMs)) throw err;
        errors.push(String(err));
      }
    }
    if (errors.length) throw new Error('channel-telegram: 旧命令菜单清理失败：' + errors.join('；'));
    return menu.length;
  };
}

/**
 * 把通道的命令注册表翻成 Bot API 的 `setMyCommands` 形状。
 *
 * 命令名与描述是**对外可见**的（客户端 `/` 菜单），所以非法值直接抛错，
 * 让启动时的注册失败可见，而不是被 Telegram 静默拒绝。
 * @param {Array<{ name: string, description: string }>} commands
 * @returns {Array<{ command: string, description: string }>}
 */
export function commandMenu(commands) {
  /** @type {Set<string>} */
  const seen = new Set();
  return commands.map(({ name, description }) => {
    const command = name.toLowerCase();
    if (!/^[a-z0-9_]{1,32}$/u.test(command)) throw new TypeError(`Telegram 命令名不合法：${JSON.stringify(name)}`);
    if (typeof description !== 'string' || description.trim().length < 3 || description.length > 256) {
      throw new TypeError(`Telegram 命令描述必须是 3–256 字符：${JSON.stringify(name)}`);
    }
    if (seen.has(command)) throw new TypeError(`Telegram 命令重复：${command}`);
    seen.add(command);
    return { command, description: description.trim() };
  });
}

/** The menu is public. Advertise only IM's built-ins and recognized public
 * passthrough names from the generated profile, not session data or Web tools.
 * @param {string[]} passthrough */
export function menuCommands(passthrough) {
  /** @type {Record<string,string>} */
  const descriptions = {
    help:'查看当前会话可用命令',status:'查看会话状态',stop:'停止当前任务',new:'开启新会话',clear:'清理当前会话',
    compact:'压缩上下文',agent:'查看或选择角色',task:'管理角色任务',upgrade:'查看升级状态',
    topic:'管理私聊话题',display:'设置当前入口的回复显示',usage:'查看会话用量',delivery:'查看消息送达状态',
    model:'查看或切换模型',think:'设置思考级别',whoami:'查看当前身份与工作区',team_mode:'查看或设置智能团队',
    resume:'接回已有会话',sessions:'查看已有会话',skip:'跳过当前提问',answer:'回答当前提问',
    permission:'查看或切换当前会话权限预设',
    preset:'查看或选择预设',input:'设置繁忙时的输入方式',queue:'排队到下一回合',steer:'补充当前回合的指示',
    retry:'重试上一条输入',notify:'设置通知位置',plan:'查看计划',goal:'查看目标'
  };
  return [...new Set(['help','status','stop','new','clear',...passthrough])]
    .filter(name=>Object.hasOwn(descriptions,name)).map(name=>({name,description:descriptions[name]}));
}
