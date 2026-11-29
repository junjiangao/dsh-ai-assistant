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
 * 把 core 给的按钮翻成可回复的编号列表。
 * @param {string} text
 * @param {import('@junjiangao/channel-core').Button[][] | undefined} buttons
 * @returns {Rendered}
 */
export function renderOutgoing(text, buttons) {
  /** @type {{ label: string, data: string }[]} */
  const options = [];
  for (const row of buttons ?? []) {
    for (const button of row) {
      if (typeof button?.label !== 'string' || typeof button?.data !== 'string') continue;
      options.push({ label: button.label, data: button.data });
    }
  }
  if (options.length === 0) return { text, options };
  const lines = options.length === 1
    ? ['1. ' + options[0].label]
    : options.map((option, index) => String(index + 1) + '. ' + option.label);
  return {
    text: [text.trimEnd(), DIVIDER, lines.join('\n'), '（回复序号即可）'].filter((part) => part !== '').join('\n'),
    options
  };
}

/**
 * 用户回的序号 → 按钮 data。只接受纯数字（允许全角数字），其余一律当普通文本。
 * @param {{ label: string, data: string }[]} options
 * @param {string} text
 * @returns {string | undefined}
 */
export function choiceFrom(options, text) {
  if (options.length === 0) return undefined;
  const normalized = String(text)
    .trim()
    .replaceAll(/[\uFF10-\uFF19]/gu, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xFEE0));
  if (!/^\d{1,2}$/u.test(normalized)) return undefined;
  const index = Number(normalized) - 1;
  return options[index]?.data;
}

/**
 * 按 UTF-8 字节切分长文本，优先在空行、其次在换行、最后在字符边界硬切。
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string[]}
 */
export function splitTextByBytes(text, maxBytes) {
  const limit = Math.max(64, maxBytes);
  const source = String(text ?? '');
  if (Buffer.byteLength(source, 'utf8') <= limit) return source === '' ? [] : [source];
  /** @type {string[]} */
  const chunks = [];
  let rest = source;
  while (Buffer.byteLength(rest, 'utf8') > limit) {
    const cut = cutPoint(rest, limit);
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
 * @returns {number}
 */
function cutPoint(text, limit) {
  const index = indexAtBytes(text, limit);
  if (index >= text.length) return text.length;
  const floor = Math.max(1, Math.floor(index / 4));
  const paragraph = text.lastIndexOf('\n\n', index);
  if (paragraph >= floor) return paragraph + 2;
  const line = text.lastIndexOf('\n', index);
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
