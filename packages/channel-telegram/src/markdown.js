/** @typedef {{type:'bold'|'italic'|'strikethrough'|'code'|'pre'|'text_link',offset:number,length:number,language?:string,url?:string}} Entity */

const fencePattern = /^\x60\x60\x60([a-zA-Z0-9_+.-]{0,32})[ \t]*\r?\n([\s\S]*?)^\x60\x60\x60[ \t]*(?=\r?$)/gmu;
const inlinePattern = /\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gu;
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
  /** @param {Entity['type']} type @param {string} value @param {{language?:string,url?:string}} [options] */
  function append(type, value, options = {}) {
    if (value.length > 0) entities.push({ type, offset: text.length, length: value.length, ...options });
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
    blocks.push(...portions(source.slice(cursor, match.index), limit));
    if (match[0].length <= limit) blocks.push(match[0]);
    else {
      const opener = '\x60\x60\x60' + (match[1] ?? '') + '\n';
      const closer = '\n\x60\x60\x60';
      blocks.push(...portions(match[2] ?? '', limit - opener.length - closer.length)
        .map((part) => opener + part.replace(/\n$/u, '') + closer));
    }
    cursor = match.index + match[0].length;
  }
  blocks.push(...portions(source.slice(cursor), limit));
  /** @type {string[]} */
  const output = [];
  for (const block of blocks) {
    const last = output.at(-1);
    if (last !== undefined && last.length + block.length <= limit) output[output.length - 1] = last + block;
    else if (block.trim() !== '') output.push(block);
  }
  return output.length === 0 ? [source.slice(0, limit)] : output;
}
