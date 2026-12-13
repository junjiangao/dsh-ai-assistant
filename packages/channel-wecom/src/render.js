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
