/** @typedef {{type:'bold'|'italic'|'strikethrough'|'code'|'pre'|'text_link'|'blockquote'|'spoiler',offset:number,length:number,language?:string,url?:string}} Entity */

const fencePattern = /^\x60\x60\x60([a-zA-Z0-9_+.-]{0,32})[ \t]*\r?\n([\s\S]*?)^\x60\x60\x60[ \t]*(?=\r?$)/gmu;
const inlinePattern = /\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\|\|([^|\n]+)\|\|/gu;
const hasInlinePattern = new RegExp(inlinePattern.source, 'u');

/** @param {string} line @returns {string[] | null} */
function splitTableRow(line) {
  if (!line.includes('|')) return null;
  let body = line.trim();
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1);
  /** @type {string[]} */
  const cells = [];
  let current = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\' && body[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/** @param {string} line @param {number} columns */
function isTableSeparator(line, columns) {
  const cells = splitTableRow(line);
  return cells !== null && cells.length === columns && columns >= 2
    && cells.every((cell) => /^:?-+:?$/u.test(cell));
}

/** @param {string} source @returns {{text:string,entities:Entity[]}} */
export function renderMarkdown(source) {
  let text = '';
  /** @type {Entity[]} */
  const entities = [];
  /**
   * 当前 inline 上下文里"只保留文字、不叠加实体"的类型。
   * Bot API 不允许 code 被其它实体包含，链接也不能塞进引用块，因此这些嵌套按外层上下文局部降级。
   * @type {Set<Entity['type']> | undefined}
   */
  let degradedTypes;
  /** @param {Entity['type'][]} types @param {() => void} run */
  function withDegraded(types, run) {
    const restore = degradedTypes;
    degradedTypes = new Set([...(restore ?? []), ...types]);
    try { run(); } finally { degradedTypes = restore; }
  }
  /** @param {Entity['type']} type @param {string} value @param {{language?:string,url?:string}} [options] */
  function append(type, value, options = {}) {
    if (value.length > 0 && degradedTypes?.has(type) !== true) entities.push({ type, offset: text.length, length: value.length, ...options });
    text += value;
  }
  /** @param {string} line */
  function inline(line) {
    let cursor = 0;
    for (const match of line.matchAll(inlinePattern)) {
      text += line.slice(cursor, match.index);
      if (match[1] !== undefined) append('code', match[1]);
      else if (match[2] !== undefined || match[3] !== undefined) append('bold', match[2] ?? match[3] ?? '');
      else if (match[4] !== undefined) append('strikethrough', match[4]);
      else if (match[5] !== undefined) append('italic', match[5]);
      else if (match[6] !== undefined && match[7] !== undefined && URL.canParse(match[7])) append('text_link', match[6], { url: match[7] });
      else if (match[8] !== undefined) {
        // spoiler 内部可以带行内样式：先递归渲染内容，再让 spoiler 覆盖整段，
        // 否则 **文字** 会连星号一起显示成明文。
        // 行内代码不参与：code 不能被其它实体包含，只保留文字与外层 spoiler。
        const start = text.length;
        withDegraded(['code'], () => inline(match[8]));
        if (text.length > start) entities.push({ type: 'spoiler', offset: start, length: text.length - start });
      }
      else text += match[0];
      cursor = match.index + match[0].length;
    }
    text += line.slice(cursor);
  }
  /** @param {string} cell @param {boolean} boldPlain */
  function appendCell(cell, boldPlain) {
    if (!cell) return;
    if (boldPlain && !hasInlinePattern.test(cell)) append('bold', cell);
    else inline(cell);
  }
  /** @param {string[]} headers @param {string[][]} rows */
  function renderTable(headers, rows) {
    for (let r = 0; r < rows.length; r += 1) {
      if (r > 0) text += '\n';
      const row = rows[r];
      const first = row[0] ?? '';
      text += '• ';
      appendCell(first, true);
      if (headers.length === 2) {
        const second = row[1] ?? '';
        if (second) {
          text += '：';
          inline(second);
        }
        continue;
      }
      for (let c = 1; c < headers.length; c += 1) {
        const cell = row[c] ?? '';
        if (!cell) continue;
        text += '\n  ';
        const header = headers[c] ?? '';
        if (header) {
          appendCell(header, true);
          text += '：';
        }
        inline(cell);
      }
    }
  }
  /** @param {string} value */
  function prose(value) {
    const lines = value.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (i > 0) text += '\n';
      const line = lines[i];
      if (/^\s*>/u.test(line)) {
        // 连续 > 行合并成**一个** blockquote 实体：Telegram 把每个实体当独立引用块，
        // 逐行发会被渲染成一串碎块。
        let end = i;
        while (end < lines.length && /^\s*>/u.test(lines[end])) end += 1;
        const start = text.length;
        // 引用内保留粗体/斜体/删除线/spoiler；行内代码与链接降级为纯文本
        // —— code 不能被其它实体包含，text_link 也不能嵌进引用块。
        withDegraded(['code', 'text_link'], () => {
          for (let row = i; row < end; row += 1) {
            if (row > i) text += '\n';
            inline(lines[row].replace(/^\s*>\s?/u, ''));
          }
        });
        // 纯空白引用（只有 ">"）没有可读内容，不产生实体，避免零长度实体。
        const length = text.length - start;
        if (length > 0 && text.slice(start).trim() !== '') entities.push({ type: 'blockquote', offset: start, length });
        i = end - 1;
        continue;
      }
      const headers = splitTableRow(line);
      if (headers !== null && headers.length >= 2 && i + 2 < lines.length && isTableSeparator(lines[i + 1], headers.length)) {
        /** @type {string[][]} */
        const rows = [];
        let j = i + 2;
        for (; j < lines.length; j += 1) {
          if (lines[j].trim() === '' || !lines[j].includes('|')) break;
          const row = splitTableRow(lines[j]);
          if (row === null) break;
          rows.push(row);
        }
        if (rows.length > 0) {
          renderTable(headers, rows);
          i = j - 1;
          continue;
        }
      }
      const heading = /^#{1,6} +(.+)$/u.exec(line)?.[1];
      if (heading !== undefined) { append('bold', heading); continue; }
      inline(line);
    }
  }
  let cursor = 0;
  for (const match of source.matchAll(fencePattern)) {
    prose(source.slice(cursor, match.index));
    append('pre', match[2] ?? '', match[1] ? { language: match[1] } : {});
    cursor = match.index + match[0].length;
  }
  prose(source.slice(cursor));
  return text.trim() === '' ? { text: source, entities: [] } : { text, entities };
}

/**
 * 行内受保护片段（`||spoiler||` 与行内代码）：分段时不能从中间切开，
 * 否则 spoiler 会被明文化、代码会丢掉定界符。
 * @param {string} value
 * @returns {Array<{start:number,end:number}>}
 */
function inlineSpans(value) {
  /** @type {Array<{start:number,end:number}>} */
  const spans = [];
  for (const match of value.matchAll(/\|\|([^|\n]+)\|\||\x60([^\x60\n]+)\x60/gu)) {
    spans.push({ start: /** @type {number} */ (match.index), end: /** @type {number} */ (match.index) + match[0].length });
  }
  return spans;
}

/** 位置 start 落在一条引用行中间时，续段需要补的 ">" 前缀。 @param {string} value @param {number} start */
function quoteContinuationAt(value, start) {
  if (start <= 0) return '';
  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  if (start === lineStart) return '';
  return /^\s*>/u.test(value.slice(lineStart, start)) ? '> ' : '';
}

/** 覆盖 offset 的行内代码片段（`...`），没有则返回 null。 @param {string} text @param {number} offset */
function codeSpanAround(text, offset) {
  for (const match of text.matchAll(/\x60[^\x60\n]+\x60/gu)) {
    const start = /** @type {number} */ (match.index);
    const end = start + match[0].length;
    if (start < offset && offset < end) return { start, end };
  }
  return null;
}

/**
 * 把超长内容切成若干块，每块都不超过 budget：优先在空格处切，绝不切坏代理对，
 * 也尽量不切进内嵌的行内代码（snap 返回合法的更早切点）。
 * @param {string} inner @param {number} budget @param {(text: string, cut: number) => number} snap
 * @returns {string[]}
 */
function splitToBudget(inner, budget, snap) {
  /** @type {string[]} */
  const pieces = [];
  let rest = inner;
  while (rest.length > budget) {
    let cut = rest.lastIndexOf(' ', budget);
    // 太靠前的空格不划算（会切出一小段），直接按上限切。
    if (cut < budget / 2) cut = budget;
    const snapped = snap(rest, cut);
    if (snapped > 0 && snapped < cut) cut = snapped;
    if (rest.charCodeAt(cut - 1) >= 0xd800 && rest.charCodeAt(cut - 1) <= 0xdbff) cut -= 1;
    if (cut <= 0) cut = budget;
    pieces.push(rest.slice(0, cut));
    // 空格留在下一段开头：切块只加定界符，不改动可见文字。
    rest = rest.slice(cut);
  }
  if (rest !== '') pieces.push(rest);
  return pieces;
}

/**
 * 超长行内代码重切：每段自带一对反引号。
 * @param {string} inner 代码内容
 * @param {number} limit 该片段允许的总宽度（含外层包装）
 * @param {number} quote 续段前缀宽度（引用行 "> " = 2）
 * @returns {string}
 */
function wrapCode(inner, limit, quote) {
  const budget = Math.max(1, limit - quote - 2);
  if (inner.length <= budget) return '`' + inner + '`';
  return splitToBudget(inner, budget, () => 0).map((piece) => '`' + piece + '`').join('');
}

/**
 * 把文本里每段行内代码交给 map 重写，其余字符原样保留（不会误判代码里的字面 ||）。
 * @param {string} value @param {(inner: string) => string} map
 * @returns {string}
 */
function replaceCodeSpans(value, map) {
  return value.replace(/\x60([^\x60\n]+)\x60/gu, (_whole, inner) => map(inner));
}

/**
 * 长 spoiler 切成若干自成一体的 `||片段||`：分段点一旦落进 spoiler 里，被隐藏的内容
 * 就会以明文发出。预算 = limit - 定界符(4) - 续段前缀 "> "(2)；内含的超长行内代码先按
 * "再扣一层外层定界符"的预算切好，切点也避开代码片段。
 * @param {string} inner @param {number} limit @param {number} quote
 * @returns {string}
 */
function wrapSpoiler(inner, limit, quote) {
  // 代码嵌在 spoiler 里时，外层还要占 4 个字符（||...||），所以可用宽度减 4。
  const prepared = replaceCodeSpans(inner, (code) => wrapCode(code, limit - 4, quote));
  const budget = Math.max(1, limit - quote - 4);
  if (prepared.length <= budget) return '||' + prepared + '||';
  const pieces = splitToBudget(prepared, budget, (text, cut) => codeSpanAround(text, cut)?.start ?? 0);
  return pieces.map((piece) => '||' + piece + '||').join('');
}

/**
 * 预切超长行内片段。单遍扫描、与 renderMarkdown 的 inlinePattern 同一词法优先级：
 * 先认行内代码，再认 spoiler。行内代码里的字面 ||（例如 if(a || b)）因此永远不会被
 * 当成 spoiler 扫描，避免丢字符并残留反引号。
 * @param {string} value @param {number} limit
 */
function wrapLongSpans(value, limit) {
  let output = '';
  let cursor = 0;
  for (const match of value.matchAll(/\x60([^\x60\n]+)\x60|\|\|([^|\n]+)\|\|/gu)) {
    const start = /** @type {number} */ (match.index);
    output += value.slice(cursor, start);
    const quote = quoteContinuationAt(value, start) === '' ? 0 : 2;
    if (match[1] !== undefined) output += wrapCode(match[1], limit, quote);
    else output += wrapSpoiler(match[2] ?? '', limit, quote);
    cursor = start + match[0].length;
  }
  return output + value.slice(cursor);
}

/**
 * 正文分段：不切断引用行与行内受保护片段，引用续段补 ">" 前缀。
 * @param {string} value @param {number} limit
 * @returns {string[]}
 */
function prosePortions(value, limit) {
  const spans = inlineSpans(value);
  /** @type {string[]} */
  const parts = [];
  for (let start = 0; start < value.length;) {
    // 续段要补前缀，先把它从可用宽度里扣掉，保证每段都不超过 limit。
    const prefix = quoteContinuationAt(value, start);
    const room = Math.max(1, limit - prefix.length);
    let end = Math.min(start + room, value.length);
    if (end < value.length) {
      const line = value.lastIndexOf('\n', end - 1);
      if (line >= start + room / 2) end = line + 1;
      // 预切之后每个受保护片段都能单独装进一段，把切点挪到片段之前即可；
      // 兜底仍以"绝不超出 room"为硬约束——超限会在 clampText 处静默丢内容。
      const blocked = spans.find((span) => span.start < end && end < span.end);
      if (blocked !== undefined && blocked.start > start) end = blocked.start;
      if (end > start + room) end = start + room;
      if (end <= start) end = Math.min(start + room, value.length);
      const codePoint = value.charCodeAt(end - 1);
      if (codePoint >= 0xd800 && codePoint <= 0xdbff) end -= 1;
    }
    const chunk = value.slice(start, end);
    parts.push(prefix === '' || /^\s*>/u.test(chunk) ? chunk : prefix + chunk);
    start = end;
  }
  return parts;
}

/** @param {string} value @param {number} limit */
function portions(value, limit) {
  const parts = [];
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + limit, value.length);
    if (end < value.length) {
      const line = value.lastIndexOf('\n', end - 1);
      if (line >= start + limit / 2) end = line + 1;
      const code = value.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    parts.push(value.slice(start, end));
    start = end;
  }
  return parts;
}

/**
 * 每条终稿都能独立解析围栏，且 UTF-16 代理对完整。
 * @param {string} source @param {number} limit
 */
export function splitMarkdown(source, limit) {
  if (source.length <= limit) return [source];
  /** @type {string[]} */
  const blocks = [];
  let cursor = 0;
  for (const match of source.matchAll(fencePattern)) {
    blocks.push(...prosePortions(wrapLongSpans(source.slice(cursor, match.index), limit), limit));
    if (match[0].length <= limit) blocks.push(match[0]);
    else {
      const opener = '\x60\x60\x60' + (match[1] ?? '') + '\n';
      const closer = '\n\x60\x60\x60';
      blocks.push(...portions(match[2] ?? '', limit - opener.length - closer.length)
        .map((part) => opener + part.replace(/\n$/u, '') + closer));
    }
    cursor = match.index + match[0].length;
  }
  blocks.push(...prosePortions(wrapLongSpans(source.slice(cursor), limit), limit));
  /** @type {string[]} */
  const output = [];
  for (const block of blocks) {
    const last = output.at(-1);
    if (last !== undefined && last.length + block.length <= limit) output[output.length - 1] = last + block;
    else if (block.trim() !== '') output.push(block);
  }
  return output.length === 0 ? [source.slice(0, limit)] : output;
}
