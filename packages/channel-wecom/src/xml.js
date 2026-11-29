/**
 * 极简 XML 读写（设计文档 §8.2）。
 *
 * 企业微信回调是**扁平**的 \`<xml><Key><![CDATA[value]]></Key>…</xml>\`，没有属性、没有嵌套业务字段。
 * 因此这里只实现"一层键值 + CDATA"的子集，而不是引一个 XML 解析器：
 * 没有实体展开（**天然免疫 billion laughs**）、没有 DTD、没有外部实体解析。
 */

/**
 * 解析一层 XML 成普通对象。
 * @param {string} text
 * @returns {Record<string, string>}
 * @throws 不是 \`<xml>…</xml>\` 形状
 */
export function parseXml(text) {
  const source = String(text ?? '').trim();
  if (source === '') throw new Error('channel-wecom: XML 为空');
  if (!/^<xml[\s>]/u.test(source) && !/^<\?xml/u.test(source)) {
    throw new Error('channel-wecom: 不是企业微信的 <xml> 回调');
  }
  // 先剥掉最外层的 <xml>：否则"第一个字段"会匹配到整个文档，里面的键一个都扫不到。
  const root = /<xml(?:\s[^>]*)?>([\s\S]*)<\/xml>\s*$/u.exec(source);
  const body = (root?.[1] ?? source.replace(/^<\?xml[^?]*\?>/u, '')).trim();
  /** @type {Record<string, string>} */
  const fields = {};
  const pattern = /<([A-Za-z_][\w.-]*)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gu;
  let match;
  while ((match = pattern.exec(body)) !== null) {
    const key = match[1];
    if (key === undefined) continue;
    if (key === 'xml') continue;
    fields[key] = decodeValue(match[2] ?? '');
  }
  if (Object.keys(fields).length === 0) throw new Error('channel-wecom: XML 里没有可识别的字段');
  return fields;
}

/**
 * 去掉 CDATA 或反转义实体。
 * @param {string} raw
 * @returns {string}
 */
function decodeValue(raw) {
  const text = raw.trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/u.exec(text);
  if (cdata !== null) {
    // buildXml 会把值里的 "]]>" 拆成 "]]]]><![CDATA[>"，这里拼回去。
    return (cdata[1] ?? '').replaceAll(']]]]><![CDATA[>', ']]>');
  }

  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

/**
 * 拼一层 XML；值统一放 CDATA（企业微信接受这种写法，且不用关心转义）。
 * @param {Record<string, string | number>} fields
 * @returns {string}
 */
export function buildXml(fields) {
  const body = Object.entries(fields)
    .map(([key, value]) => '<' + key + '><![CDATA[' + String(value).replaceAll(']]>', ']]]]><![CDATA[>') + ']]></' + key + '>')
    .join('');
  return '<xml>' + body + '</xml>';
}
