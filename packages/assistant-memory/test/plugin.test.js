import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { apply, inject, name as pluginName, VERSION } from '../src/index.js';
import { MEMORY_ORDER, MEMORY_SECTION } from '../src/prompt.js';
import { TARGET_FILES } from '../src/store.js';
import { createMemoryHost } from './support/fake.js';

/** @param {{ limitBytes?: number }} [config] */
function start(config = {}) {
  const host = createMemoryHost();
  apply(host.ctx, { home: host.base, ...config });
  const service = /** @type {any} */ (host.services.get('assistantMemory'));
  return { host, service };
}

describe('assistant-memory 插件', () => {
  it('插件形态：稳定名字与两个硬依赖', () => {
    assert.equal(pluginName, 'assistant-memory');
    assert.deepEqual(inject, ['tools', 'systemPrompt']);
    assert.equal(VERSION, '0.1.0');
  });

  it('提供 assistantMemory 服务：目录、文件路径、上限与状态', () => {
    const { host, service } = start({ limitBytes: 4096 });
    assert.equal(service.dir, join(host.base, 'memory'));
    assert.equal(service.limitBytes, 4096);
    assert.equal(service.files.memory, join(host.base, 'memory', TARGET_FILES.memory));
    assert.equal(service.files.user, join(host.base, 'memory', TARGET_FILES.user));
    assert.deepEqual(service.status().files.map((file) => file.limit_bytes), [4096, 4096]);
    assert.deepEqual(service.read('user').content, '');
  });

  it('注册一个动态内容 section：名字、order 与 interpolate 都按约定', () => {
    const { host } = start();
    assert.equal(host.sections.length, 1);
    const section = host.sections[0];
    assert.equal(section.name, MEMORY_SECTION);
    assert.equal(section.order, MEMORY_ORDER);
    assert.equal(section.interpolate, false);
    assert.equal(typeof section.text, 'function');
  });

  it('注册 memory_read 与 memory_update 两个工具，schema 与输出契约齐全', () => {
    const { host } = start();
    assert.deepEqual(host.tools.map((tool) => tool.name), ['memory_read', 'memory_update']);
    for (const tool of host.tools) {
      assert.equal(tool.parameters.type, 'object');
      assert.equal(typeof tool.description, 'string');
      assert.equal(typeof tool.output.render, 'function');
      assert.equal(tool.output.schema.type, 'object');
      assert.equal(typeof tool.execute, 'function');
    }
    const update = host.tool('memory_update');
    assert.deepEqual(update.parameters.properties.target.enum, ['memory', 'user']);
    assert.deepEqual(update.parameters.properties.mode.enum, ['append', 'replace']);
    assert.deepEqual(update.parameters.required, ['target', 'mode', 'content']);
    // 沉淀准则与禁写密钥必须写在模型看得到的描述里。
    assert.match(update.description, /Never write secrets/u);
    assert.match(update.description, /durable/u);
  });

  it('空记忆不注入；memory_update 之后同一进程的下一步就能看到新内容', () => {
    const { host } = start();
    assert.equal(host.sectionText(MEMORY_SECTION), '');
    const update = host.tool('memory_update');
    const result = update.execute({ target: 'memory', mode: 'append', content: '仓库在 /work/Repos/github/dsh-ai-assistant' });
    assert.equal(result.target, 'memory');
    assert.equal(result.files[0].bytes > 0, true);
    const text = host.sectionText(MEMORY_SECTION);
    assert.match(text, /仓库在 \/work\/Repos\/github\/dsh-ai-assistant/u);
    assert.equal(readFileSync(join(host.base, 'memory', TARGET_FILES.memory), 'utf8'), '仓库在 /work/Repos/github/dsh-ai-assistant\n');
  });

  it('memory_read 默认读两份；指定 target 只读一份，工具输出能被 render 序列化', () => {
    const { host } = start();
    host.tool('memory_update').execute({ target: 'user', mode: 'append', content: '喜欢先给结论' });
    const read = host.tool('memory_read');
    const all = read.execute({});
    assert.deepEqual(all.files.map((/** @type {any} */ file) => file.target), ['memory', 'user']);
    assert.match(all.files[1].content, /喜欢先给结论/u);
    const content = read.output.render({}, all);
    assert.equal(content.length, 1);
    assert.match(JSON.parse(content[0].text)[1].content, /喜欢先给结论/u);
    assert.deepEqual(read.execute({ target: 'memory' }).files.map((/** @type {any} */ file) => file.target), ['memory']);
  });

  it('工具参数非法时抛错，而不是静默写坏文件', () => {
    const { host } = start();
    const read = host.tool('memory_read');
    const update = host.tool('memory_update');
    assert.throws(() => read.execute({ target: 'both' }), /memory、user 或 all/u);
    assert.throws(() => update.execute({ target: 'all', mode: 'append', content: 'x' }), /memory 或 user/u);
    assert.throws(() => update.execute({ target: 'memory', mode: 'merge', content: 'x' }), /append 或 replace/u);
    assert.throws(() => update.execute({ target: 'memory', mode: 'append' }), /content 必须是字符串/u);
    assert.throws(() => update.execute({ target: 'memory', mode: 'append', content: '   ' }), /非空 content/u);
  });

  it('超过上限的写入被拒绝，并告诉模型先读再精简', () => {
    const { host } = start({ limitBytes: 64 });
    const update = host.tool('memory_update');
    update.execute({ target: 'memory', mode: 'append', content: 'ok' });
    assert.throws(
      () => update.execute({ target: 'memory', mode: 'append', content: 'y'.repeat(80) }),
      /超过上限 64 字节/u
    );
    assert.equal(readFileSync(join(host.base, 'memory', TARGET_FILES.memory), 'utf8'), 'ok\n');
  });

  it('写入留痕：日志带文件名与新体积', () => {
    const { host } = start();
    host.tool('memory_update').execute({ target: 'memory', mode: 'append', content: '短事实' });
    assert.ok(host.logs.some((line) => line.includes('记忆已写入') && line.includes('MEMORY.md')), host.logs.join('\n'));
  });

  it('卸载时 section 与工具都被释放', () => {
    const { host } = start();
    assert.equal(host.sections.length, 1);
    assert.equal(host.tools.length, 2);
    host.disposeAll();
    assert.equal(host.sections.length, 0);
    assert.equal(host.tools.length, 0);
  });
});

it('单条纠正和忘记带来源、范围和版本核对，不误报远端删除', () => {
  const { host } = start();
  const read = host.tool('memory_read');
  const write = host.tool('memory_update');
  const request = { target: 'memory', mode: 'replace' };
  write.execute({ ...request, content: '第一条\n\n第二条\n第三条' });
  const before = read.execute({ target: 'memory' }).files[0];
  assert.equal(before.source, 'Markdown/MEMORY.md');
  assert.equal(before.scope, '个人库');
  assert.ok(Number.isFinite(Date.parse(before.updated_at)));
  assert.deepEqual(before.entries, [1, 3, 4]);
  assert.throws(() => write.execute({ ...request, entry: 3, content: '' }), /revision/u);
  assert.throws(() => write.execute({ ...request, revision: before.revision, entry: 2, content: '' }), /条目不存在/u);
  const corrected = write.execute({ ...request, revision: before.revision, entry: 3, content: '新第二条' });
  assert.equal(corrected.files[0].operation, 'corrected');
  assert.match(host.sectionText(MEMORY_SECTION), /第一条\n\n新第二条\n第三条/u);
  assert.throws(() => write.execute({ ...request, entry: 3, revision: before.revision, content: '' }), /版本或范围已变化/u);
  const forgotten = write.execute({ ...request, entry: 3, revision: corrected.files[0].revision, content: '' });
  assert.equal(forgotten.files[0].operation, 'forgotten');
  const response = write.output.render({}, forgotten)[0].text;
  assert.match(response, /未删除 Hindsight/u);
  assert.doesNotMatch(response, /第二条/u);
  assert.equal(read.execute({ target: 'memory' }).files[0].content, '第一条\n\n第三条\n');
});
