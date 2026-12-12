import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { foldLastTurn, runOnce } from '../src/once.js';
import { capture, createStartupHost } from './support/fake.js';
import { eventually } from './support/wait.js';

/**
 * 跑 `--once` 并在提示提交后按脚本推进回合。
 * @param {{ finish: (host: any, sessionId: string) => void, timeoutMs?: number, workspaceDir?: string }} options
 */
async function runScripted({ finish, timeoutMs = 5000, workspaceDir }) {
  const host = createStartupHost({ dshHome: mkdtempSync(join(tmpdir(), 'once-')) });
  const stdout = capture();
  const stderr = capture();
  const promise = runOnce({ ctx: host.ctx, task: '报一下时间', timeoutMs, workspaceDir, stdout, stderr });
  const sessionId = await eventually(() => host.prompts.at(0)?.sessionId, { label: 'prompt submitted' });
  finish(host, /** @type {string} */ (sessionId));
  const outcome = await promise;
  return { host, outcome, stdout: stdout.text(), stderr: stderr.text() };
}

describe('一次性回合', () => {
  it('走 sessionController（保住 preset 工具面），打印终稿并退出 0', async () => {
    const { host, outcome, stdout, stderr } = await runScripted({
      finish: (fake, sessionId) => {
        fake.append(sessionId, { type: 'turn/start', data: { turn: 0 } });
        fake.append(sessionId, { type: 'assistant/message', data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '今天是 2026-11-09。' }] } } });
        fake.append(sessionId, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
      }
    });
    assert.equal(outcome.exitCode, 0);
    assert.equal(stdout.trim(), '今天是 2026-11-09。');
    assert.match(stderr, /一次性回合（session session-1）/u);
    assert.equal(host.cancels.length, 0);
    assert.equal(host.creates.length, 1);
    assert.equal(host.prompts[0].content[0].text, '报一下时间');
    assert.match(host.prompts[0].requestId, /^once-/u);
  });

  it('新会话落在默认工作区（workspaceDir），走宿主的 workspaceId', async () => {
    const workspaceDir = join(mkdtempSync(join(tmpdir(), 'once-ws-')), 'workspace');
    const { host } = await runScripted({
      workspaceDir,
      finish: (fake, sessionId) => {
        fake.append(sessionId, { type: 'turn/start', data: { turn: 0 } });
        fake.append(sessionId, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
      }
    });
    assert.equal(host.creates[0]?.workspaceId, 'workspace-1', '优先用 workspaceId，而不是裸 cwd');
    assert.equal(host.creates[0]?.cwd, workspaceDir);
    assert.deepEqual(host.workspaceCreates, [{ path: workspaceDir, title: 'Assistant' }]);
  });

  it('宿主挂接工作区失败时保留已建会话继续跑，不重复建会话', async () => {
    const host = createStartupHost({ dshHome: mkdtempSync(join(tmpdir(), 'once-attach-')) });
    const controller = host.ctx.get('sessionController');
    controller.create = async () => {
      host.makeSession('session-1');
      const error = new Error('session "session-1" could not attach');
      /** @type {any} */ (error).code = 'session/workspace-attach-failed';
      /** @type {any} */ (error).details = { sessionId: 'session-1', workspaceId: 'workspace-1' };
      throw error;
    };
    const stderr = capture();
    const promise = runOnce({ ctx: host.ctx, task: 'x', timeoutMs: 5000, workspaceDir: join(host.home, 'workspace'),
      stdout: capture(), stderr });
    const sessionId = await eventually(() => host.prompts.at(0)?.sessionId, { label: 'prompt submitted' });
    assert.equal(sessionId, 'session-1', '保留宿主已经建好的会话，不回退重建');
    host.append('session-1', { type: 'turn/start', data: { turn: 0 } });
    host.append('session-1', { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
    const outcome = await promise;
    assert.equal(outcome.exitCode, 0);
    assert.match(stderr.text(), /工作区/u);
  });

  it('多步文本按步拼接，重试只覆盖同一步', async () => {
    const { stdout } = await runScripted({
      finish: (fake, sessionId) => {
        fake.append(sessionId, { type: 'turn/start', data: { turn: 0 } });
        fake.append(sessionId, { type: 'assistant/message', data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '先看文件' }] } } });
        fake.append(sessionId, { type: 'assistant/message', data: { turn: 0, step: 1, message: { content: [{ type: 'text', text: '结论' }] } } });
        fake.append(sessionId, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
      }
    });
    assert.equal(stdout.trim(), '先看文件\n\n结论');
  });

  it('失败回合打印错误码并以 1 退出', async () => {
    const { outcome, stderr } = await runScripted({
      finish: (fake, sessionId) => {
        fake.append(sessionId, { type: 'turn/start', data: { turn: 0 } });
        fake.append(sessionId, { type: 'turn/end', data: { turn: 0, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '限速' } } } });
      }
    });
    assert.equal(outcome.exitCode, 1);
    assert.match(stderr, /RATE_LIMIT: 限速/u);
  });

  it('超时会请求中断并以 124 退出，而不是挂死', async () => {
    const { host, outcome, stderr } = await runScripted({ finish: () => {}, timeoutMs: 30 });
    assert.equal(outcome.exitCode, 124);
    assert.equal(outcome.timedOut, true);
    assert.equal(host.cancels.length, 1);
    assert.match(stderr, /没有结束，已请求中断/u);
  });

  it('prompt 被拒绝时不吞异常', async () => {
    const host = createStartupHost({ dshHome: mkdtempSync(join(tmpdir(), 'once-')) });
    host.ctx.get('sessionController').prompt = async () => {
      throw new Error('session/agent-busy');
    };
    await assert.rejects(async () => await runOnce({ ctx: host.ctx, task: 'x', timeoutMs: 100, stdout: capture(), stderr: capture() }), /agent-busy/u);
  });
});

describe('foldLastTurn', () => {
  it('只取最后一轮，排除工具旁白', () => {
    const session = {
      snapshotEvents: () => [
        { type: 'turn/start', data: { turn: 0 } },
        { type: 'assistant/message', data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '旧回合' }] } } },
        { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } },
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'assistant/message', data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'A' }, { type: 'tool-call' }] } } },
        { type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'B' }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
      ]
    };
    assert.deepEqual(foldLastTurn(session.snapshotEvents()), { text: 'B', reason: { kind: 'completed' } });
  });

  it('没有 turn/start 时返回空文本', () => {
    assert.deepEqual(foldLastTurn([]), { text: '' });
  });
});

it('--once 在子任务唤醒后只读取最后一个父回合，正文和取消原因一致', async () => {
  const reads=[];
  const {outcome,stdout,stderr}=await runScripted({
    finish(host,id) {
      const session=host.sessions.get(id);
      session.snapshotEvents=assert.fail;
      session.readEvents=async(from,to)=>{
        reads.push([from,to]);
        return session.events.slice(from,to);
      };
      const event=(type,turn,rest={})=>host.append(id,{type,data:{turn,...rest}});
      event('turn/start',0);
      event('assistant/message',0,{step:0,message:{content:[{type:'text',text:'前一轮'}]}});
      event('turn/end',0,{reason:{kind:'completed'}});
      event('turn/start',1);
      event('assistant/message',1,{step:0,message:{content:[{type:'text',text:'进度'},{type:'tool-call'}]}});
      event('assistant/message',1,{step:1,message:{content:[{type:'reasoning',text:'思考'},{type:'text',text:'半稿'}]}});
      event('turn/end',1,{reason:{kind:'aborted',reason:{kind:'user'}}});
      host.append(id,{type:'session/title',data:{title:'不属于回合'}});
    }
  });
  assert.deepEqual(reads,[[3,7]]);
  assert.equal(stdout.trim(),'半稿');
  assert.match(stderr,/已取消/u);
  assert.equal(outcome.exitCode,1);
});
