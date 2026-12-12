import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseCommand } from '../src/commands.js';
import { inboundEvent, startCore } from './support/core.js';
import { eventually, settle } from './support/wait.js';

/**
 * 建立"chat → 会话"的绑定，并让该回合正常结束（命令面要求没有在途回合）。
 * @param {Awaited<ReturnType<typeof startCore>>} core
 * @returns {Promise<string>}
 */
async function bindAndFinish(core) {
  await core.host.ingest(inboundEvent({ rawId: `bind-${Date.now()}`, text: '建立会话' }));
  const sessionId = /** @type {string} */ (core.fake.prompts.at(-1).sessionId);
  core.fake.appendSessionEvent(sessionId, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
  await eventually(() => core.core.inFlightCount() === 0, { label: 'turn finished' });
  return sessionId;
}

/**
 * 保证每个用例都释放锁、心跳与定时器。
 * @param {(core: Awaited<ReturnType<typeof startCore>>) => Promise<void>} body
 * @returns {Promise<void>}
 */
async function withCore(body) {
  const core = await startCore();
  try {
    await body(core);
  } finally {
    await core.fake.dispose();
  }
}

describe('命令面', () => {
  it('parse 只认已实现的命令，其余交回模型', () => {
    assert.deepEqual(parseCommand('/status'), { name: 'status', args: '' });
    assert.deepEqual(parseCommand('  /new standard  '), { name: 'new', args: 'standard' });
    assert.equal(parseCommand('/unknown'), undefined);
    assert.equal(parseCommand('普通消息 /status'), undefined);
    assert.equal(parseCommand(''), undefined);
  });

  it('/help 列出全部命令', async () => {
    await withCore(async (core) => {
      await core.host.ingest(inboundEvent({ rawId: 'h-1', text: '/help' }));
      const text = core.adapter.lastText();
      for (const command of ['/status', '/new', '/preset', '/stop', '/skip', '/help']) {
        assert.ok(text.includes(command), `help 缺少 ${command}`);
      }
    });
  });

  it('/new 新建会话并改写路由', async () => {
    await withCore(async (core) => {
      const oldSession = await bindAndFinish(core);
      const result = await core.host.ingest(inboundEvent({ rawId: 'n-1', text: '/new' }));
      assert.equal(result.status, 'command');
      assert.equal(core.fake.creates.length, 2);
      const routes = JSON.parse(readFileSync(join(core.fake.home, 'channels', 'telegram', 'routes.json'), 'utf8'));
      const bound = routes.routes['telegram:default:42:'].sessionId;
      assert.notEqual(bound, oldSession);
      assert.match(core.adapter.lastText(), new RegExp(bound, 'u'));
    });
  });

  it('/new <预设> 把预设传给会话创建', async () => {
    await withCore(async (core) => {
      await bindAndFinish(core);
      await core.host.ingest(inboundEvent({ rawId: 'n-2', text: '/new minimal' }));
      assert.equal(core.fake.creates.at(-1)?.agentPreset, 'minimal');
    });
  });

  it('/new 遇到不存在的预设时明确报错且不改路由', async () => {
    await withCore(async (core) => {
      const sessionId = await bindAndFinish(core);
      const missing = new Error('Unknown agent preset');
      /** @type {any} */ (missing).code = 'agent-preset/not-found';
      core.fake.failNextCreate(missing);
      await core.host.ingest(inboundEvent({ rawId: 'n-3', text: '/new nope' }));
      assert.match(core.adapter.lastText(), /没有这个预设：nope/u);
      const routes = JSON.parse(readFileSync(join(core.fake.home, 'channels', 'telegram', 'routes.json'), 'utf8'));
      assert.equal(routes.routes['telegram:default:42:'].sessionId, sessionId);
    });
  });

  it('/preset 在首轮前切换成功', async () => {
    await withCore(async (core) => {
      const sessionId = await bindAndFinish(core);
      await core.host.ingest(inboundEvent({ rawId: 'p-1', text: '/preset ptc' }));
      assert.deepEqual(core.fake.presetSelections, [{ sessionId, preset: 'ptc' }]);
      assert.match(core.adapter.lastText(), /已切换到预设 ptc/u);
    });
  });

  it('/preset 在首轮之后给出 /new 的替代路径', async () => {
    await withCore(async (core) => {
      await bindAndFinish(core);
      core.fake.setPresetOutcome('locked');
      await core.host.ingest(inboundEvent({ rawId: 'p-2', text: '/preset ptc' }));
      assert.match(core.adapter.lastText(), /不能再换预设/u);
      assert.match(core.adapter.lastText(), /\/new ptc/u);
    });
  });

  it('/preset 遇到不存在的预设时明确报错', async () => {
    await withCore(async (core) => {
      await bindAndFinish(core);
      core.fake.setPresetOutcome('not-found');
      await core.host.ingest(inboundEvent({ rawId: 'p-3', text: '/preset nope' }));
      assert.match(core.adapter.lastText(), /没有这个预设：nope/u);
    });
  });

  it('/stop 请求中断并清除在途标记', async () => {
    await withCore(async (core) => {
      const sessionId = await bindAndFinish(core);
      await core.host.ingest(inboundEvent({ rawId: 's-1', text: '/stop' }));
      assert.deepEqual(core.fake.cancels, [{ sessionId }]);
      assert.equal(core.core.inFlightCount(), 0);
      assert.match(core.adapter.lastText(), /已请求中断/u);
    });
  });

  it('/status 在有 schedule 服务时报告任务数', async () => {
    await withCore(async (core) => {
      core.fake.services.set('schedule', { list: async () => ({ items: [{ id: 'a' }, { id: 'b' }] }) });
      const status = await core.core.status();
      assert.equal(status.定时任务, '2');
    });
  });

  it('命令回执不进入模型上下文，且被审计', async () => {
    await withCore(async (core) => {
      await bindAndFinish(core);
      const promptsBefore = core.fake.prompts.length;
      await core.host.ingest(inboundEvent({ rawId: 'audit-1', text: '/help' }));
      assert.equal(core.fake.prompts.length, promptsBefore);
      const audit = readFileSync(join(core.fake.home, 'audit', `${new Date().toISOString().slice(0, 10)}.jsonl`), 'utf8');
      assert.match(audit, /"kind":"command".*"name":"help"/u);
    });
  });

  it('群里的 /命令@BotName 与普通命令等价', () => {
    assert.deepEqual(parseCommand('/new@example_bot standard'), { name: 'new', args: 'standard' });
    assert.deepEqual(parseCommand('/status@example_bot'), { name: 'status', args: '' });
    assert.equal(parseCommand('/new@'), undefined);
    assert.equal(parseCommand('/a@b.c'), undefined);
  });

  it('/help 覆盖全部注册命令', async () => {
    await withCore(async (core) => {
      await core.host.ingest(inboundEvent({ rawId: 'h-2', text: '/help' }));
      const text = core.adapter.lastText();
      for (const command of ['/whoami', '/sessions', '/resume', '/model', '/compact', '/goal']) {
        assert.ok(text.includes(command), `help 缺少 ${command}`);
      }
    });
  });

  it('/whoami 报告聊天、话题、用户与会话', async () => {
    await withCore(async (core) => {
      await core.host.ingest(inboundEvent({
        rawId: 'w-0',
        text: '建立话题会话',
        chatId: '-100123',
        threadId: '12',
        chatType: 'supergroup',
        isForum: true
      }));
      const sessionId = /** @type {string} */ (core.fake.prompts.at(-1)?.sessionId);
      core.fake.appendSessionEvent(sessionId, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
      await eventually(() => core.core.inFlightCount() === 0, { label: 'turn finished' });
      await core.host.ingest(inboundEvent({
        rawId: 'w-1',
        text: '/whoami',
        chatId: '-100123',
        threadId: '12',
        chatType: 'supergroup',
        isForum: true
      }));
      const text = core.adapter.lastText();
      assert.match(text, /聊天：-100123（supergroup，forum）/u);
      assert.match(text, /话题：12/u);
      assert.match(text, /用户：7/u);
      assert.match(text, /会话：/u);
      assert.ok(text.includes(sessionId), 'whoami 应带上当前会话 id');
    });
  });

  it('/sessions 列出会话并标记当前', async () => {
    await withCore(async (core) => {
      const first = await bindAndFinish(core);
      await core.host.ingest(inboundEvent({ rawId: 'sn-1', text: '/new' }));
      const second = /** @type {string} */ (core.fake.prompts.at(-1)?.sessionId ?? '');
      await core.host.ingest(inboundEvent({ rawId: 'sn-2', text: '/sessions' }));
      const text = core.adapter.lastText();
      assert.ok(text.includes(first), '应列出旧会话');
      assert.ok(second === '' || text.includes(second));
      assert.match(text, /当前/u);
    });
  });

  it('/resume 把路由接回指定会话', async () => {
    await withCore(async (core) => {
      const first = await bindAndFinish(core);
      await core.host.ingest(inboundEvent({ rawId: 'r-1', text: '/new' }));
      await core.host.ingest(inboundEvent({ rawId: 'r-2', text: `/resume ${first}` }));
      assert.match(core.adapter.lastText(), new RegExp(`已接回会话 ${first}`, 'u'));
      await core.host.ingest(inboundEvent({ rawId: 'r-3', text: '继续' }));
      assert.equal(core.fake.prompts.at(-1)?.sessionId, first);
    });
  });

  it('/model 展示当前与可用模型，带参数时切换并记录', async () => {
    await withCore(async (core) => {
      const sessionId = await bindAndFinish(core);
      await core.host.ingest(inboundEvent({ rawId: 'm-1', text: '/model' }));
      assert.match(core.adapter.lastText(), /部署默认：provider-a\/model-a/u);
      assert.match(core.adapter.lastText(), /可用模型：/u);

      await core.host.ingest(inboundEvent({ rawId: 'm-2', text: '/model provider-a/model-b high' }));
      assert.deepEqual(core.fake.modelSelections, [{ sessionId, provider: 'provider-a', model: 'model-b', reasoningEffort: 'high' }]);
      assert.match(core.adapter.lastText(), /已切换当前会话模型 · provider-a\/model-b · high/u);

      await core.host.ingest(inboundEvent({ rawId: 'm-3', text: '/model provider-a/missing' }));
      assert.match(core.adapter.lastText(), /模型不可用/u);

      await core.host.ingest(inboundEvent({ rawId: 'm-4', text: '/model provider-a/vendor/model-b' }));
      assert.deepEqual(core.fake.modelSelections.at(-1), { sessionId, provider: 'provider-a', model: 'vendor/model-b' });
    });
  });

  it('/model 在模型目录服务缺位时优雅降级，后挂载即可恢复', async () => {
    await withCore(async (core) => {
      await bindAndFinish(core);
      const modelController = core.fake.modelController;
      // 组合里没有 modelController（或尚未挂载）时，无参与带参数两个入口都不崩。
      core.fake.services.delete('modelController');
      await core.host.ingest(inboundEvent({ rawId: 'm-9', text: '/model' }));
      assert.match(core.adapter.lastText(), /当前组合不支持模型目录。/u);
      await core.host.ingest(inboundEvent({ rawId: 'm-10', text: '/model provider-a/model-b' }));
      assert.match(core.adapter.lastText(), /模型不可用，发送 \/model 查看列表。/u);
      // 服务后挂载：惰性 getter 让下一次 /model 立即读到目录。
      core.fake.ctx.provide('modelController', modelController);
      await core.host.ingest(inboundEvent({ rawId: 'm-11', text: '/model' }));
      assert.match(core.adapter.lastText(), /部署默认：provider-a\/model-a/u);
    });
  });

  it('/compact 与 /goal 转发给 DSH 命令服务', async () => {
    await withCore(async (core) => {
      const sessionId = await bindAndFinish(core);
      /** @type {Array<{ agentId: string, line: string }>} */
      const calls = [];
      core.fake.services.set('commands', {
        find: () => ({ name: 'compact' }),
        execute: async (/** @type {any} */ agent, /** @type {string} */ line) => {
          calls.push({ agentId: agent.id, line });
          return { commandId: 'c1', result: { kind: 'success', text: 'Compacted 3 history items.' } };
        }
      });
      await core.host.ingest(inboundEvent({ rawId: 'c-1', text: '/compact' }));
      assert.deepEqual(calls, [{ agentId: sessionId, line: '/compact' }]);
      assert.match(core.adapter.lastText(), /Compacted 3 history items/u);

      await core.host.ingest(inboundEvent({ rawId: 'c-2', text: '/goal 排查磁盘占用' }));
      assert.deepEqual(calls.at(-1), { agentId: sessionId, line: '/goal 排查磁盘占用' });
    });
  });

  it('/compact 在预设未启用该命令时明确说明', async () => {
    await withCore(async (core) => {
      await bindAndFinish(core);
      core.fake.services.set('commands', { find: () => undefined, execute: async () => undefined });
      await core.host.ingest(inboundEvent({ rawId: 'c-3', text: '/compact' }));
      assert.match(core.adapter.lastText(), /当前会话没有 \/compact/u);
    });
  });

  it('命令处理器抛错只回一条错误消息，不把事件判成投递失败', async () => {
    await withCore(async (core) => {
      await bindAndFinish(core);
      core.fake.services.set('commands', {
        find: () => ({ name: 'compact' }),
        execute: async () => {
          throw new Error('boom');
        }
      });
      const result = await core.host.ingest(inboundEvent({ rawId: 'c-4', text: '/compact' }));
      assert.equal(result.status, 'command');
      assert.match(core.adapter.lastText(), /执行失败：boom/u);
    });
  });

  it('/preset 不带参数时列出可用预设', async () => {
    await withCore(async (core) => {
      await bindAndFinish(core);
      await core.host.ingest(inboundEvent({ rawId: 'p-4', text: '/preset' }));
      const text = core.adapter.lastText();
      assert.match(text, /standard（默认）/u);
      assert.match(text, /minimal/u);
    });
  });

  it('botCommands 与 /help 同源', async () => {
    await withCore(async (core) => {
      const list = core.core.botCommands();
      assert.ok(list.some((command) => command.name === 'new'));
      for (const command of list) {
        assert.ok(command.description.length >= 3, `${command.name} 的描述太短`);
      }
    });
  });

  it('/new 不带参数时沿用当前路由的预设', async () => {
    await withCore(async (core) => {
      await bindAndFinish(core);
      await core.host.ingest(inboundEvent({ rawId: 'n-4', text: '/new minimal' }));
      await core.host.ingest(inboundEvent({ rawId: 'n-5', text: '/new' }));
      assert.equal(core.fake.creates.at(-1)?.agentPreset, 'minimal');
    });
  });
});
describe('用量 / 重试 / 通知命令', () => {
  it('/usage 汇总模型、回合、步骤与 token 用量（含缓存）', async () => {
    await withCore(async (core) => {
      const sessionId = await bindAndFinish(core);
      await core.host.ingest(inboundEvent({ rawId: 'u-model', text: '/model provider-a/model-b' }));
      const session = /** @type {any} */ (core.fake.sessions.get(sessionId));
      session.events.push(
        { type: 'turn/start', seq: 0, data: { turn: 0 } },
        { type: 'step/start', seq: 1, data: { turn: 0, step: 0 } },
        {
          type: 'assistant/message',
          seq: 2,
          data: {
            turn: 0,
            step: 0,
            message: { content: [{ type: 'text', text: '你好' }] },
            usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 800, cacheWriteTokens: 40 }
          }
        },
        {
          type: 'assistant/message',
          seq: 3,
          data: { turn: 0, step: 1, message: { content: [{ type: 'text', text: '再说一句' }] }, usage: { inputTokens: 60, outputTokens: 10 } }
        }
      );
      const result = await core.host.ingest(inboundEvent({ rawId: 'u-1', text: '/usage' }));
      assert.equal(result.status, 'command');
      const text = core.adapter.lastText();
      assert.match(text, /模型：provider-a\/model-b/u);
      assert.match(text, /回合：1；步骤：1/u);
      assert.match(text, /输入：180 tokens（缓存读取 800、缓存写入 40）/u);
      assert.match(text, /输出：40 tokens/u);
      assert.match(text, /共 2 次模型调用/u);
    });
  });

  it('/usage 在没有会话、没有用量时给出人话', async () => {
    await withCore(async (core) => {
      await core.host.ingest(inboundEvent({ rawId: 'u-none', text: '/usage' }));
      assert.match(core.adapter.lastText(), /还没有会话/u);
      await bindAndFinish(core);
      await core.host.ingest(inboundEvent({ rawId: 'u-empty', text: '/usage' }));
      assert.match(core.adapter.lastText(), /还没有模型调用的用量记录/u);
      assert.match(core.adapter.lastText(), /模型：未选择/u);
    });
  });

  it('/delivery retry 只续发已拒收的旧终稿，不把当前生成中的回合当成重启中断', async () => {
    await withCore(async ({ host, fake, core, adapter }) => {
      await host.ingest(inboundEvent({ text: '先总结第一份文件' }));
      const { sessionId } = fake.prompts[0];
      const ledger = () => fake.readJson(join(fake.home, 'channels', 'telegram', 'ledger.json')).entries;
      const finish = (turn, text) => {
        fake.appendSessionEvent(sessionId, { type: 'assistant/message', data: {
          turn, step: 0, message: { content: [{ type: 'text', text }] }
        } });
        fake.appendSessionEvent(sessionId, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
      };
      fake.appendSessionEvent(sessionId, { type: 'turn/start', data: { turn: 1 } });
      adapter.failNextSend(Object.assign(new Error('平台明确未发布'), { published: 'no' }));
      finish(1, '第一份的结论');
      await eventually(() => core.inFlightCount() === 0);
      assert.equal(ledger()[0].segments[0].status, 'pending');

      await host.ingest(inboundEvent({ text: '再总结第二份文件' }));
      fake.appendSessionEvent(sessionId, { type: 'turn/start', data: { turn: 2 } });
      await eventually(() => ledger()[1]?.state === 'open');
      assert.equal((await host.ingest(inboundEvent({ text: '/delivery retry' }))).status, 'command');
      assert.deepEqual(ledger().map(entry => entry.state), ['final', 'open']);
      finish(2, '第二份的结论');
      await eventually(() => core.inFlightCount() === 0);
      assert.deepEqual(ledger().map(entry => entry.state), ['final', 'final']);
      assert.deepEqual(adapter.outbox.filter(row => row.text.endsWith('的结论')).map(row => row.text),
        ['第一份的结论', '第二份的结论']);
      assert.equal(fake.prompts.length, 2);
    });
  });

  it('Telegram 只允许原绑定用户核对 unknown，重启后显式续发剩余段', async () => {
    const owners = { telegram: ['7', '8'] };
    const { host, fake, core, adapter } = await startCore({ owners, config: { rate: { burst: 16 } } });
    const event = (text, changes = {}) => inboundEvent({ threadId: '10', text, ...changes });
    const ledger = () => fake.readJson(join(fake.home, 'channels', 'telegram', 'ledger.json')).entries[0];
    try {
      const { sessionId } = await host.ingest(event('生成两段总结'));
      adapter.adapter.splitFinal = () => ['总结上半段', '总结下半段'];
      adapter.failNextSend(Object.assign(Error('未收到回执'), { published: 'unknown' }));
      fake.appendSessionEvent(sessionId, { type: 'turn/start', data: { turn: 1 } });
      fake.appendSessionEvent(sessionId, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      await eventually(() => core.inFlightCount() === 0);
      await host.ingest(event('/delivery retry'));
      const [confirm] = adapter.lastText().match(/\/delivery resolve \w+ 1 received/u);
      await host.ingest(event(confirm, { userId: '8' }));
      await host.ingest(event(confirm, { threadId: '11' }));
      await host.ingest(event(confirm, { chatId: '43' }));
      assert.equal((await host.ingest(event(confirm, { account: 'other' }))).status, 'denied');
      await host.ingest(event(confirm.replace('1 received', '2 discard')));
      await host.ingest(event('/new'));
      await host.ingest(event(confirm));
      assert.match(adapter.lastText(), /未找到匹配/u);
      await host.ingest(event('/resume ' + sessionId));
      assert.deepEqual(ledger().segments.map(s => s.status), ['unknown', 'pending']);
      await host.ingest(event(confirm));
      assert.equal(ledger().segments[0].confirmedByOwner, true);
      assert.equal(ledger().segments[0].messageId, undefined);
      assert.ok(!adapter.outbox.some(row => row.text.includes('总结')));
      assert.equal(fake.prompts.length, 1);
    } finally {
      await fake.dispose();
    }
    const restarted = await startCore({ owners, config: { home: fake.home } });
    try {
      await settle();
      assert.equal(ledger().state, 'open');
      assert.ok(!restarted.adapter.outbox.some(row => row.text.includes('总结')));
      await restarted.host.ingest(event('/delivery retry'));
      await restarted.host.ingest(event('/delivery retry'));
      assert.equal(ledger().state, 'final');
      const sent = restarted.adapter.outbox.filter(row => row.text.includes('总结'));
      assert.deepEqual(sent.map(row => [row.threadId, row.text]), [['10', '（2/2）\n总结下半段']]);
      assert.deepEqual(ledger().segments.map(s => s.status), ['sent', 'sent']);
      assert.deepEqual(ledger().messageIds, [sent[0].messageId]);
      assert.equal(restarted.fake.prompts.length, 0);
    } finally {
      await restarted.fake.dispose();
    }
  });

  it('/retry 重放最后一条人类消息；运行中与无历史时都有明确提示', async () => {
    await withCore(async (core) => {
      const sessionId = await bindAndFinish(core);
      core.fake.appendSessionEvent(sessionId, {
        type: 'user/message',
        data: { role: 'user', content: [{ type: 'text', text: '帮我总结一下' }], source: { kind: 'user' } }
      });
      // 调度注入的消息不是"用户说的话"，不该被重放。它是完整的一轮（宿主的调度投递总会跑一个回合），
      // 所以这里连 turn 一起收尾，否则残留的调度标记会被后一个回合的 turn/end 读到。
      core.fake.appendSessionEvent(sessionId, {
        type: 'user/message',
        data: { role: 'user', content: [{ type: 'text', text: '[SCHEDULE REMINDER] 喝水' }], source: { kind: 'schedule' } }
      });
      core.fake.appendSessionEvent(sessionId, { type: 'turn/start', data: { turn: 1 } });
      core.fake.appendSessionEvent(sessionId, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      await new Promise((resolve) => setTimeout(resolve, 0));

      await core.host.ingest(inboundEvent({ rawId: 'r-0', text: '这一轮还在跑' }));
      await core.host.ingest(inboundEvent({ rawId: 'r-1', text: '/retry' }));
      assert.match(core.adapter.lastText(), /当前回合仍在运行/u);
      // 用新的回合号收尾：同一 (session, turn) 的第二份终稿会被账本判成重复，不会清在途标记。
      core.fake.appendSessionEvent(sessionId, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
      await eventually(() => core.core.inFlightCount() === 0);

      const before = core.fake.prompts.length;
      await core.host.ingest(inboundEvent({ rawId: 'r-2', text: '/retry' }));
      assert.match(core.adapter.lastText(), /已重放上一条消息/u);
      assert.equal(core.fake.prompts.length, before + 1);
      assert.deepEqual(core.fake.prompts.at(-1)?.content, [{ type: 'text', text: '帮我总结一下' }]);
    });
  });

  it('/retry 的 requestId 由入站事件派生：不同进程/重投同一事件得到完全相同的 id', async () => {
    /** @param {string} rawId */
    const runRetry = async (rawId) => {
      const core = await startCore();
      try {
        const sessionId = await bindAndFinish(core);
        core.fake.appendSessionEvent(sessionId, {
          type: 'user/message',
          data: { role: 'user', content: [{ type: 'text', text: '再总结一次' }], source: { kind: 'user' } }
        });
        await core.host.ingest(inboundEvent({ rawId, text: '/retry' }));
        assert.match(core.adapter.lastText(), /已重放上一条消息/u);
        return /** @type {any} */ (core.fake.prompts.at(-1)).requestId;
      } finally {
        await core.fake.dispose();
      }
    };

    const first = await runRetry('retry-event-1');
    const second = await runRetry('retry-event-1');
    assert.equal(first, 'retry:["telegram","default","retry-event-1"]');
    assert.equal(second, first, '同一事件（含崩溃后重投）必须命中同一个 requestId 幂等键');
    const other = await runRetry('retry-event-2');
    assert.notEqual(other, first, '不同事件要能各自重放');
    // 形式固定 ⇒ 不含时间戳/随机数，这正是"重投命中幂等"的前提。
    assert.deepEqual(JSON.parse(first.slice('retry:'.length)), ['telegram', 'default', 'retry-event-1']);
  });

  it('/retry 在空会话里友好提示', async () => {
    await withCore(async (core) => {
      await bindAndFinish(core);
      await core.host.ingest(inboundEvent({ rawId: 'r-empty', text: '/retry' }));
      assert.match(core.adapter.lastText(), /还没有可以重放的消息/u);
    });
  });

  it('/notify status / here / off 管理默认通知路由并原子落盘', async () => {
    const core = await startCore({ config: { notifyRoute: 'telegram:200' } });
    try {
      await core.host.ingest(inboundEvent({ rawId: 'nf-0', text: '/notify status' }));
      assert.match(core.adapter.lastText(), /telegram\/default\/200/u);
      assert.match(core.adapter.lastText(), /环境变量/u);

      await core.host.ingest(inboundEvent({ rawId: 'nf-1', text: '/notify here' }));
      assert.match(core.adapter.lastText(), /推送到这里/u);
      await core.host.ingest(inboundEvent({ rawId: 'nf-2', text: '/notify status' }));
      assert.match(core.adapter.lastText(), /telegram\/default\/42/u);
      assert.match(core.adapter.lastText(), /聊天里的 \/notify here/u);
      const saved = core.fake.readJson(join(core.fake.home, 'channels', 'notify.json'));
      assert.equal(saved.mode, 'chat');
      assert.equal(saved.route.chatId, '42');

      await core.host.ingest(inboundEvent({ rawId: 'nf-3', text: '/notify off' }));
      assert.match(core.adapter.lastText(), /已关闭默认推送/u);
      await core.host.ingest(inboundEvent({ rawId: 'nf-4', text: '/notify status' }));
      assert.match(core.adapter.lastText(), /未设置/u);

      await core.host.ingest(inboundEvent({ rawId: 'nf-5', text: '/notify auto' }));
      assert.match(core.adapter.lastText(), /跟随环境变量/u);
      assert.match(core.adapter.lastText(), /telegram\/default\/200/u);
    } finally {
      await core.fake.dispose();
    }
  });

  it('/notify 用法说明与 /help 注册', async () => {
    await withCore(async (core) => {
      await core.host.ingest(inboundEvent({ rawId: 'nf-9', text: '/notify bogus' }));
      assert.match(core.adapter.lastText(), /\/notify here/u);
      await core.host.ingest(inboundEvent({ rawId: 'nf-10', text: '/help' }));
      for (const command of ['/usage', '/retry', '/notify']) {
        assert.ok(core.adapter.lastText().includes(command), `help 缺少 ${command}`);
      }
      const menu = core.core.botCommands().map((/** @type {any} */ entry) => entry.name);
      for (const name of ['usage', 'retry', 'notify']) assert.ok(menu.includes(name), `菜单缺少 ${name}`);
    });
  });
});

describe('话题角色', () => {
  /**
   * @param {Awaited<ReturnType<typeof startCore>>} core
   * @returns {Promise<string>}
   */
  async function finishTurn(core) {
    const sessionId = /** @type {string} */ (core.fake.prompts.at(-1)?.sessionId);
    core.fake.appendSessionEvent(sessionId, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    await eventually(() => core.core.inFlightCount() === 0, { label: 'turn finished' });
    return sessionId;
  }

  it('topic 规则决定新会话的预设与目录，话题名只写进首条消息', async () => {
    await withCore(async (core) => {
      await core.host.ingest(inboundEvent({
        rawId: 'tr-1',
        text: '开始',
        chatId: '-100',
        threadId: '2',
        chatType: 'supergroup',
        isForum: true,
        topic: { name: 'ops', preset: 'minimal', cwd: '/tmp/ops' }
      }));
      const topicCreate = core.fake.creates.at(-1);
      assert.equal(topicCreate.agentPreset, 'minimal');
      assert.equal(topicCreate.cwd, '/tmp/ops');
      assert.equal(typeof topicCreate.workspaceId, 'string', '优先用宿主的 workspaceId 绑定工作区');
      const first = /** @type {any} */ (core.fake.prompts.at(-1));
      assert.match(first.content[0].text, /^（当前话题：ops）/u);

      const routes = JSON.parse(readFileSync(join(core.fake.home, 'channels', 'telegram', 'routes.json'), 'utf8'));
      assert.equal(routes.routes['telegram:default:-100:2'].cwd, '/tmp/ops');
      assert.equal(routes.routes['telegram:default:-100:2'].topic, 'ops');
      assert.equal(routes.routes['telegram:default:-100:2'].agentPreset, 'minimal');

      await finishTurn(core);
      await core.host.ingest(inboundEvent({
        rawId: 'tr-2',
        text: '继续',
        chatId: '-100',
        threadId: '2',
        topic: { name: 'ops' }
      }));
      const second = /** @type {any} */ (core.fake.prompts.at(-1));
      assert.doesNotMatch(second.content[0].text, /当前话题/u, '话题名只应出现在建会话那一回合');
    });
  });

  it('topic 里的 preset 不存在时回退默认并留审计', async () => {
    await withCore(async (core) => {
      const missing = new Error('Unknown agent preset');
      /** @type {any} */ (missing).code = 'agent-preset/not-found';
      core.fake.failNextCreate(missing);
      const result = await core.host.ingest(inboundEvent({
        rawId: 'tr-3',
        text: '开始',
        chatId: '-100',
        threadId: '3',
        topic: { name: '坏角色', preset: 'nope' }
      }));
      assert.equal(result.status, 'accepted');
      assert.equal(core.fake.creates.length, 2, '应先按 topic 建一次，失败后回退');
      assert.equal(core.fake.creates.at(-1)?.agentPreset, undefined);
      const audit = readFileSync(join(core.fake.home, 'audit', `${new Date().toISOString().slice(0, 10)}.jsonl`), 'utf8');
      assert.match(audit, /topic-role-fallback/u);
    });
  });

  it('改了话题配置后，老话题的 /new 采用新 preset/cwd', async () => {
    await withCore(async (core) => {
      // 先在没有 topic 规则时建立路由（模拟配置生效前就存在的会话）。
      await core.host.ingest(inboundEvent({ rawId: 'tc-1', text: '开始', chatId: '-100', threadId: '2' }));
      await finishTurn(core);
      // 重启后 settings 生效：消息带 topic 规则，/new 应采纳它而不是旧绑定。
      await core.host.ingest(inboundEvent({
        rawId: 'tc-2',
        text: '/new',
        chatId: '-100',
        threadId: '2',
        topic: { name: 'ops', preset: 'minimal', cwd: '/tmp/ops' }
      }));
      assert.equal(core.fake.creates.at(-1).agentPreset, 'minimal');
      assert.equal(core.fake.creates.at(-1).cwd, '/tmp/ops');
      const routes = JSON.parse(readFileSync(join(core.fake.home, 'channels', 'telegram', 'routes.json'), 'utf8'));
      assert.equal(routes.routes['telegram:default:-100:2'].cwd, '/tmp/ops');
      assert.equal(routes.routes['telegram:default:-100:2'].topic, 'ops');
    });
  });

  it('/whoami 输出绝对路径（供直接粘贴到配置）', async () => {
    await withCore(async (core) => {
      const home = homedir();
      await core.host.ingest(inboundEvent({
        rawId: 'h-9',
        text: '开始',
        chatId: '-100',
        threadId: '5',
        topic: { name: 'secret', cwd: `${home}/ops` }
      }));
      await finishTurn(core);
      await core.host.ingest(inboundEvent({ rawId: 'h-10', text: '/whoami', chatId: '-100', threadId: '5' }));
      const text = core.adapter.lastText();
      assert.ok(text.includes(`目录：${home}/ops`), '应显示绝对路径');
      assert.ok(!text.includes('目录：~/ops'), '不应再缩成 ~');
    });
  });

  it('/new 沿用话题的预设与目录，/whoami 显示话题名', async () => {
    await withCore(async (core) => {
      await core.host.ingest(inboundEvent({
        rawId: 'tr-4',
        text: '开始',
        chatId: '-100',
        threadId: '2',
        topic: { name: 'ops', preset: 'minimal', cwd: '/tmp/ops' }
      }));
      await finishTurn(core);
      await core.host.ingest(inboundEvent({ rawId: 'tr-5', text: '/new', chatId: '-100', threadId: '2' }));
      assert.equal(core.fake.creates.at(-1).agentPreset, 'minimal');
      assert.equal(core.fake.creates.at(-1).cwd, '/tmp/ops');
      await core.host.ingest(inboundEvent({ rawId: 'tr-6', text: '/whoami', chatId: '-100', threadId: '2' }));
      assert.match(core.adapter.lastText(), /话题：2（ops）/u);
      assert.match(core.adapter.lastText(), /目录：\/tmp\/ops/u);
    });
  });
});

describe('会话与入口配置命令', () => {
  it('/think 只改会话，校验档位，重置并避免空查询建会话', async () => {
    await withCore(async (core) => {
      const controller = core.fake.services.get('sessionController');
      controller.selectModel = async () => { throw new Error('不得修改 Host 默认模型'); };
      await core.host.ingest(inboundEvent({ rawId: 'think-1', text: '/think' }));
      assert.match(core.adapter.lastText(), /可选 · off \/ low \/ high \/ max/u);
      assert.equal(core.fake.creates.length, 0);
      await core.host.ingest(inboundEvent({ rawId: 'think-2', text: '/think unsupported' }));
      assert.equal(core.fake.creates.length, 0);
      assert.equal(core.fake.modelSelections.length, 0);
      await core.host.ingest(inboundEvent({ rawId: 'think-3', text: '/think high' }));
      assert.deepEqual(core.fake.modelSelections, [{ sessionId: 'session-1', provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }]);
      await core.host.ingest(inboundEvent({ rawId: 'think-4', text: '/think reset' }));
      assert.deepEqual(core.fake.modelSelections.at(-1), { sessionId: 'session-1', provider: 'provider-a', model: 'model-a' });
      assert.equal(core.fake.services.get('agentDefaultModel').currentSelection().reasoningEffort, 'max');
      assert.equal(core.fake.prompts.length, 0);
    });
  });

  it('/team_mode 调用原生服务，状态读取无副作用', async () => {
    await withCore(async (core) => {
      const enabled = new Set();
      core.fake.services.set('agentTeams', {
        isEnabled: (agent) => enabled.has(agent.id),
        setEnabled: async (agent, value) => value ? enabled.add(agent.id) : enabled.delete(agent.id)
      });
      const send = (rawId, text) => core.host.ingest(inboundEvent({ rawId, text }));
      await send('team-1', '/team_mode');
      assert.equal(core.fake.creates.length, 0);
      await send('team-2', '/team_mode on');
      assert.deepEqual([...enabled], ['session-1']);
      await send('team-3', '/team_mode status');
      assert.match(core.adapter.lastText(), /开启/u);
      await send('team-4', '/team_mode off');
      assert.equal(enabled.size, 0);
      assert.equal(core.fake.prompts.length, 0);
    });
  });

  it('入口覆盖按 Topic 保存，重置继承，而忙时输入使用原生 steer', async () => {
    await withCore(async (core) => {
      const send = (rawId, text, threadId = '9') => core.host.ingest(inboundEvent({
        rawId, text, chatId: '-10042', chatType: 'supergroup', threadId
      }));
      await send('entry-1', '/display progress off');
      await send('entry-2', '/display replies final');
      await send('entry-3', '/input steer');
      await send('entry-4', '/display status', '10');
      assert.match(core.adapter.lastText(), /progress · on/u);
      await send('entry-5', '/display reset progress');
      assert.match(core.adapter.lastText(), /progress · on/u);
      assert.match(core.adapter.lastText(), /replies · final/u);
      const result = await send('entry-6', '普通输入');
      core.fake.appendSessionEvent(result.sessionId, { type: 'turn/start', data: { turn: 1 } });
      await eventually(() => core.core.inFlightCount() === 1);
      await send('entry-7', '/steer 补充要求');
      assert.equal(core.fake.prompts.at(-1).mode, 'steer');
      assert.deepEqual(core.fake.prompts.at(-1).content, [{ type: 'text', text: '补充要求' }]);
      assert.equal(core.core.inFlightCount(), 1);
      await send('entry-8', '/queue 下一轮任务');
      assert.equal(core.fake.prompts.at(-1).mode, 'queue');
      assert.equal(core.core.inFlightCount(), 2);
    });
  });

  it('不枚举其他入口会话，恢复序号使用最近一次列表', async () => {
    await withCore(async (core) => {
      const original = await bindAndFinish(core);
      const host = core.fake.services.get('sessionController');
      const unrelated = await host.create();
      const send = (rawId, text) => core.host.ingest(inboundEvent({ rawId, text }));
      await send('resume-1', '/sessions');
      assert.doesNotMatch(core.adapter.lastText(), new RegExp(unrelated.sessionId, 'u'));
      await send('resume-2', '/new');
      await send('resume-3', '/resume 1');
      assert.match(core.adapter.lastText(), new RegExp('已接回会话 ' + original, 'u'));
      await send('resume-4', '/resume ' + unrelated.sessionId);
      assert.match(core.adapter.lastText(), /没有找到/u);
    });
  });
});

it('/usage 优先采用宿主的 tokenUsage 投影，不全量扫描也不虚构调用次数', async () => {
  await withCore(async core => {
    const id = await bindAndFinish(core);
    const agent = core.fake.agents.get(id);
    agent.session.snapshotEvents = assert.fail;
    agent.ctx = {get: key => key === 'sessionProjections' ? {getProjections(session) {
      assert.equal(session, agent.session);
      return {values:{tokenUsage:{uncachedInputTokens:31,outputTokens:5,cacheReadTokens:8,cacheWriteTokens:1}}};
    }} : undefined};
    await core.host.ingest(inboundEvent({text:'/usage'}));
    assert.match(core.adapter.lastText(),/合计：45 tokens（宿主投影）/u);
    assert.doesNotMatch(core.adapter.lastText(),/次模型调用/u);
  });
});
