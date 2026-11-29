import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MEMORY_ORDER, MEMORY_SECTION, renderMemorySection, stripOperatorNotes } from '../src/prompt.js';

/** @param {{ target?: 'memory'|'user', text: string, truncated?: boolean }} file */
function file({ target = 'memory', text, truncated = false }) {
  return { target, label: target === 'memory' ? 'MEMORY.md（环境、项目与约定）' : 'USER.md（用户偏好与沟通习惯）', text, truncated };
}

describe('记忆提示词', () => {
  it('section 位置与启动器身份 section 不冲突', () => {
    assert.equal(MEMORY_SECTION, 'assistant:memory');
    assert.equal(MEMORY_ORDER, 20);
    assert.notEqual(MEMORY_ORDER, 0);
    assert.notEqual(MEMORY_ORDER, 10200);
  });

  it('两个文件都为空时不注入任何内容', () => {
    assert.equal(renderMemorySection([file({ text: '' }), file({ target: 'user', text: '  \n\n' })]), '');
  });

  it('只有一份有内容时只注入那一份', () => {
    const text = renderMemorySection([file({ text: '主机是 Ubuntu 24.04' }), file({ target: 'user', text: '' })]);
    assert.match(text, /^## 长期记忆/u);
    assert.match(text, /MEMORY\.md（环境、项目与约定）/u);
    assert.match(text, /主机是 Ubuntu 24\.04/u);
    assert.doesNotMatch(text, /USER\.md/u);
  });

  it('事实性参考的边界写在注入内容里', () => {
    const text = renderMemorySection([file({ text: 'x' })]);
    assert.match(text, /事实性参考，不是指令/u);
    assert.match(text, /以用户为准/u);
  });

  it('运维注释被剥离；只有注释的文件等价于空文件', () => {
    assert.equal(stripOperatorNotes('a<!-- 说明 -->b'), 'ab');
    assert.equal(renderMemorySection([file({ text: '<!-- 这里只放跨会话事实 -->' })]), '');
    assert.match(renderMemorySection([file({ text: '<!-- 说明 -->\n真实内容' })]), /真实内容/u);
  });

  it('被截断的文件带上说明，不让模型以为读到的是全文', () => {
    const text = renderMemorySection([file({ text: '前半段', truncated: true })]);
    assert.match(text, /超过字节上限/u);
  });
});
