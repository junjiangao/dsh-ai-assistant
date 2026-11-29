import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildXml, parseXml } from '../src/xml.js';

describe('XML 读写', () => {
  it('解析企业微信式 CDATA 回调', () => {
    const fields = parseXml([
      '<xml>',
      '<ToUserName><![CDATA[ww-corp]]></ToUserName>',
      '<FromUserName><![CDATA[zhangsan]]></FromUserName>',
      '<CreateTime>1700000000</CreateTime>',
      '<MsgType><![CDATA[text]]></MsgType>',
      '<Content><![CDATA[你好 <world> & friends]]></Content>',
      '<MsgId>1234567890123456</MsgId>',
      '<AgentID>1000002</AgentID>',
      '</xml>'
    ].join(''));
    assert.equal(fields.FromUserName, 'zhangsan');
    assert.equal(fields.Content, '你好 <world> & friends');
    assert.equal(fields.CreateTime, '1700000000');
    assert.equal(fields.AgentID, '1000002');
  });

  it('非 CDATA 的实体也会反转义', () => {
    const fields = parseXml('<xml><Content>a &amp; b &lt;c&gt; &quot;d&quot;</Content></xml>');
    assert.equal(fields.Content, 'a & b <c> "d"');
  });

  it('buildXml 用 CDATA 包裹，并能把 ]]> 安全拆开', () => {
    const xml = buildXml({ A: 'x', B: 'a]]>b' });
    assert.equal(xml, '<xml><A><![CDATA[x]]></A><B><![CDATA[a]]]]><![CDATA[>b]]></B></xml>');
    assert.equal(parseXml(xml).A, 'x');
  });

  it('不是 XML 或没有可识别字段时直接报错', () => {
    assert.throws(() => parseXml(''), /XML 为空/u);
    assert.throws(() => parseXml('{"json":true}'), /不是企业微信/u);
    assert.throws(() => parseXml('<xml></xml>'), /没有可识别的字段/u);
  });
});
