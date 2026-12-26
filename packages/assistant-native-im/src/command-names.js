// Web 打开 IM 会话时也读取宿主目录。DSH 的 Web 客户端独占 /model，
// IM 使用内部注册名，入口、帮助和平台菜单仍使用公开名称。
const model = 'assistant-model';

/** @param {string} name */
export function registryCommandName(name) {
  return name === 'model' ? model : name;
}

/** @param {string} name */
export function publicCommandName(name) {
  if (name === model) return 'model';
  if (!name.startsWith('assistant-')) return name;
}
