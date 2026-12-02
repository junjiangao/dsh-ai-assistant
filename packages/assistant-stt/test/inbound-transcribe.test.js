import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createSttTransform } from '../src/index.js';
import { createChannelExtensions } from '../../channel-core/src/extensions.js';
import { AuditLog } from '../../channel-core/src/audit.js';
import { resolveCoreConfig } from '../../channel-core/src/config.js';
import { Heartbeat } from '../../channel-core/src/heartbeat.js';
import { createInbound } from '../../channel-core/src/inbound.js';
import { RuntimeState } from '../../channel-core/src/runtime.js';
import { ChannelStores } from '../../channel-core/src/stores.js';

/**
 * 直接装配入站管线：会话控制器与命令面都是桩，只观察"提交给模型的内容"。
 * @param {{ transcribe?: (input: { path: string, kind: string }) => Promise<{ text?: string, error?: string }>, owners?: Record<string, string[]> }} [options]
 */
function harness({ transcribe, owners = { telegram: ['7'] } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'inbound-stt-'));
  const clock = { now: () => 1000 };
  const config = resolveCoreConfig({ home: dir, owners });
  const stores = new ChannelStores({ dir: join(dir, 'channels', 'telegram'), channel: 'telegram', clock });
  /** @type {any[]} */
  const prompts = [];
  const audit = new AuditLog({ dir: join(dir, 'audit') });
  const extensions=createChannelExtensions({reservedCommands:[],changed(){},now:clock.now});
  if(transcribe)extensions.registerInboundTransform({id:'stt',transform:createSttTransform({transcribe,audit,logger:{warn(){}}})});
  const inbound = createInbound({
    config,
    clock,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    audit,
    state: new RuntimeState({ clock }),
    heartbeat: new Heartbeat({ path: join(dir, 'run', 'heartbeat.json'), clock }),
    storeFor: () => stores,
    sessionController: {
      create: async () => ({ sessionId: 'session-1' }),
      prompt: async (/** @type {any} */ request) => {
        prompts.push(request);
        return { accepted: true };
      }
    },
    questions: { tryAnswer: async () => ({ handled: false }) },
    commands: { parse: () => undefined, handle: async () => ({ handled: false }) },
    transformInbound:extensions.transformInbound
  });
  return { inbound, prompts, dir, auditDir: join(dir, 'audit') };
}

/** @param {{ kind?: 'voice'|'audio'|'photo', path?: string }} [options] */
function voiceEvent({ kind = 'voice', path = '/tmp/inbox/voice.ogg' } = {}) {
  return {
    channel: 'telegram',
    account: 'default',
    rawId: 'v-1',
    userId: '7',
    chatId: '42',
    kind: 'message',
    text: '',
    attachments: [{ kind, fileId: 'file-1', name: 'voice.ogg', size: 12, path }],
    nextCursor: 2,
    receivedAt: 1
  };
}

/** 提交给模型的正文 */
function submitted(prompts) {
  return prompts.at(-1)?.content.map((/** @type {any} */ block) => block.text).join('\n') ?? '';
}

describe('入站语音转写', () => {
  it('转写结果作为用户消息正文的一部分提交，附件路径保留', async () => {
    const h = harness({ transcribe: async () => ({ text: '帮我看看这个方案' }) });
    const result = await h.inbound.ingest(voiceEvent(), {
      prepareAttachments: async (/** @type {any} */ event) => {
        event.attachments[0].path = '/tmp/inbox/2026-01-01/voice.ogg';
      }
    });
    assert.equal(result.status, 'accepted');
    const text = submitted(h.prompts);
    assert.match(text, /\[语音转写\] 帮我看看这个方案/u);
    assert.match(text, /（附件：voice\.ogg → \/tmp\/inbox\/2026-01-01\/voice\.ogg）/u);
  });

  it('转写失败优雅降级：保留音频附件并附说明，入站照常受理', async () => {
    const h = harness({ transcribe: async () => ({ error: 'STT 接口 HTTP 401' }) });
    const result = await h.inbound.ingest(voiceEvent());
    assert.equal(result.status, 'accepted');
    const text = submitted(h.prompts);
    assert.match(text, /语音转写失败：STT 接口 HTTP 401/u);
    assert.match(text, /音频文件已保留/u);
    assert.match(text, /voice\.ogg/u);
  });

  it('转写器抛异常也不影响受理', async () => {
    const h = harness({ transcribe: async () => { throw new Error('boom'); } });
    const result = await h.inbound.ingest(voiceEvent());
    assert.equal(result.status, 'accepted');
    assert.match(submitted(h.prompts), /语音转写失败：boom/u);
  });

  it('没启用 STT 时与以前一样：只有附件说明', async () => {
    const h = harness();
    await h.inbound.ingest(voiceEvent());
    const text = submitted(h.prompts);
    assert.doesNotMatch(text, /语音转写/u);
    assert.match(text, /（附件：voice\.ogg → \/tmp\/inbox\/voice\.ogg）/u);
  });

  it('audio 也转写；图片不转写', async () => {
    const kinds = [];
    const h = harness({
      transcribe: async (/** @type {{ kind: string }} */ input) => {
        kinds.push(input.kind);
        return { text: '音频内容' };
      }
    });
    await h.inbound.ingest(voiceEvent({ kind: 'audio', path: '/tmp/a.mp3' }));
    await h.inbound.ingest({ ...voiceEvent({ kind: 'photo', path: '/tmp/p.jpg' }), rawId: 'p-1' });
    assert.deepEqual(kinds, ['audio']);
  });

  it('非白名单用户的消息不会触发转写（附件下载与转写都在授权之后）', async () => {
    let calls = 0;
    const h = harness({ transcribe: async () => { calls += 1; return { text: '不该发生' }; } });
    const result = await h.inbound.ingest({ ...voiceEvent(), userId: '999' });
    assert.equal(result.status, 'denied');
    assert.equal(calls, 0);
    assert.equal(h.prompts.length, 0);
  });
});
