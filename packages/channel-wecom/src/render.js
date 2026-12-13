/**
 * 出站渲染（设计文档 §8.3）。
 *
 * 企业微信/微信没有 inline keyboard，也没有"编辑消息"的能力，因此：
 * - 按钮翻成**编号列表**，用户回一个数字就是那次点击（由适配器还原成 callback）；
 * - 文本按字节切开（企业微信单条 2048 字节，中文 3 字节），优先在空行/换行处断开。
 */

/** 编号列表的分隔线：一眼能看出"下面是选项，不是正文"。 */
const DIVIDER = '──────────';

/**
 * @typedef {object} Rendered
 * @property {string} text 追加了编号列表的正文
 * @property {{ label: string, data: string }[]} options 按序号排列的按钮
 */

/**
 * 每类请求用不同的前缀，用户一眼能分辨这是审批还是提问。
 *
 * 没有键盘的通道只能靠文本绑定：审批是 core 的 `ap:<nonce>:<y|n>`，
 * 提问是 `v1|...`（见 channel-core 的 approvals.js / callback.js），据此选 A / Q。
 * @param {import('@junjiangao/channel-core').Button[][] | undefined} buttons
 * @returns {'A'|'Q'}
 */
export function requestPrefixFor(buttons) {
  for (const row of buttons ?? []) {
    for (const button of row) {
      if (typeof button?.data === 'string' && button.data.startsWith('ap:')) return 'A';
    }
  }
  return 'Q';
}

/**
 * 把 core 给的按钮翻成**带请求短号**的可回复列表（reviewer #3）。
 *
 * 渲染成这样：
 * ```
 * 要发布吗？
 * ──────────
 * A1 · 1. 批准一次
 * A1 · 2. 拒绝
 * （回复「A1 1」选择（编号只在这条请求内有效））
 * ```
 * 为什么不只回 `1`：并发两条审批时"1"属于谁无法判定，误批准一次不可撤销。
 * @param {string} text
 * @param {import('@junjiangao/channel-core').Button[][] | undefined} buttons
 * @param {{ code?: string }} [options] 请求短号；调用方应在**发送成功后**才登记它
 * @returns {Rendered & { code?: string }}
 */
export function renderOutgoing(text, buttons, options = {}) {
  /** @type {{ label: string, data: string }[]} */
  const optionList = [];
  for (const row of buttons ?? []) {
    for (const button of row) {
      if (typeof button?.label !== 'string' || typeof button?.data !== 'string') continue;
      optionList.push({ label: button.label, data: button.data });
    }
  }
  if (optionList.length === 0) return { text, options: optionList };
  const code = options.code;
  const lines = optionList.map((option, index) => (code === undefined
    ? String(index + 1) + '. ' + option.label
    : code + ' · ' + String(index + 1) + '. ' + option.label));
  const hint = code === undefined
    ? '回复序号即可'
    : '回复「' + code + ' 1」' + (optionList.length === 1 ? '' : '到「' + code + ' ' + String(optionList.length) + '」') + '选择；编号只在这条请求内有效';
  return {
    text: [text.trimEnd(), DIVIDER, lines.join('\n'), '（' + hint + '）'].filter((part) => part !== '').join('\n'),
    options: optionList,
    ...(code === undefined ? {} : { code })
  };
}

/**
 * 解析"请求短号 + 选项序号"的回复。
 *
 * 只接受 `<code> <index>` 两段（大小写不敏感、允许全角数字与多余空格）；
 * 单纯的 `1` / `2` **不再**匹配任何审批 —— 那正是并发误批准的来源。
 * 短号形状是 `<A|Q><epoch>-<seq>`（如 `A1-1`、`Q2-3`；epoch 由持久计数器保证跨重启单调递增，
 * 所以旧短号在新进程里不可能被分配出来）。也兼容不带 epoch 的历史形状 `A1`（仅同进程内有效）。
 * @param {string} text
 * @returns {{ code: string, index: number } | undefined}
 */
export function parseChoiceReply(text) {
  // 全角数字/字母与全角空格都按半角处理：手机上很容易打出全角。
  const normalized = String(text ?? '')
    .replaceAll(/[\uFF01-\uFF5E]/gu, (char) => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
    .replaceAll('\u3000', ' ')
    .trim();
  const match = /^([A-Za-z]{1,2}\d{1,9}(?:-\d{1,9})?)\s+(\d{1,2})$/u.exec(normalized);
  if (match === null) return undefined;
  return { code: /** @type {string} */ (match[1]).toUpperCase(), index: Number(match[2]) };
}

/**
 * 按 UTF-8 字节切分长文本，优先在空行、其次在换行、最后在字符边界硬切。
 * @param {string} text
 * @param {number} maxBytes
 * @param {number} [maxChars] 核心的单段字符预算（UTF-16 单位），独立于平台的字节限制。
 * @returns {string[]}
 */
export function splitTextByBytes(text, maxBytes, maxChars = Infinity) {
  const limit = Math.max(32, maxBytes);
  const chars = Math.max(2, maxChars);
  const source = String(text ?? '');
  if (source.length <= chars && Buffer.byteLength(source, 'utf8') <= limit) return source === '' ? [] : [source];
  /** @type {string[]} */
  const chunks = [];
  let rest = source;
  while (rest.length > chars || Buffer.byteLength(rest, 'utf8') > limit) {
    const cut = cutPoint(rest, limit, chars);
    const head = rest.slice(0, cut).trimEnd();
    if (head !== '') chunks.push(head);
    rest = rest.slice(cut).trimStart();
  }
  if (rest !== '') chunks.push(rest);
  return chunks;
}

/**
 * 找一个不超过 limit 字节的切点：先试空行、再试单行，最后在字符边界硬切。
 * @param {string} text
 * @param {number} limit
 * @param {number} chars
 * @returns {number}
 */
function cutPoint(text, limit, chars) {
  let index = Math.min(chars, indexAtBytes(text, limit));
  if (index >= text.length) return text.length;
  if (/[\uD800-\uDBFF]/u.test(text[index - 1])) index -= 1;
  const floor = Math.max(1, Math.floor(index / 4));
  const paragraph = text.lastIndexOf('\n\n', index - 2);
  if (paragraph >= floor) return paragraph + 2;
  const line = text.lastIndexOf('\n', index - 1);
  if (line >= floor) return line + 1;
  return Math.max(1, index);
}

/**
 * 不超过 limit 字节的最大字符前缀长度（按 UTF-8 计算，代理对算 4 字节）。
 * @param {string} text
 * @param {number} limit
 * @returns {number}
 */
function indexAtBytes(text, limit) {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    // 低位代理（尾部半个代理对）不单独计字节：它跟着前面那个 4 字节的高位代理走，
    // 否则切点会算到代理对中间，切出半个 emoji。
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code >= 0xd800 && code <= 0xdbff ? 4 : code >= 0xdc00 && code <= 0xdfff ? 0 : 3;
    if (bytes + size > limit) return index;
    bytes += size;
  }
  return text.length;
}

/** @param {string} text @returns {number} */
function byteLengthOf(text) {
  return Buffer.byteLength(text, 'utf8');
}
