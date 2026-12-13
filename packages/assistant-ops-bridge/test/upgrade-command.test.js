import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseCommand as parseCoreCommand } from '../../channel-core/src/commands.js';
import { createAssistantRuntime } from '@junjiangao/assistant-runtime';
import { apply as applyBridge } from '../src/index.js';
const parseCommand=text=>parseCoreCommand(text,name=>name==='upgrade');
import { apply as applyCore } from '../../channel-core/src/index.js';
import { writeJsonAtomicSync } from '@junjiangao/assistant-runtime/state-files';
import { UPGRADE_NOTICE_TTL_MS } from '../src/manager.js';
import { inboundEvent, startCore as startTransportCore } from '../../channel-core/test/support/core.js';
import { createFakeAdapter, createFakeDsh } from '../../channel-core/test/support/fake-dsh.js';
import { eventually } from '../../channel-core/test/support/wait.js';

function installBridge(ctx,home,config={}) {
  ctx.provide('assistantRuntime',createAssistantRuntime({home,env:{}}));
  applyBridge(ctx,config);
}
async function startCore(options={}) {
  const result=await startTransportCore(options);
  installBridge(result.fake.ctx,result.fake.home,options.config?.upgrade ?? {});
  return result;
}
function apply(ctx,config) {applyCore(ctx,config);installBridge(ctx,config.home,config.upgrade ?? {});}

/**
 * 构造可记录调用的假命令执行器。
 * @param {(command: string, args: string[]) => { code: number | null, stdout?: string, stderr?: string, error?: string }|Promise<{ code: number | null, stdout?: string, stderr?: string, error?: string }>} handler
 */
function makeRunner(handler) {
  /** @type {Array<{ command: string, args: string[] }>} */
  const calls = [];
  /** @type {import('../src/manager.js').CommandRunner} */
  const runner = async (command, args) => {
    calls.push({ command, args: [...args] });
    const res = await handler(command, args);
    return {
      code: res.code,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      ...(res.error === undefined ? {} : { error: res.error })
    };
  };
  return { calls, runner };
}

const PLAN_A = { schema: 1, target: { kind: 'git', commit: 'a'.repeat(40) },
  dshPin: '0.2.3-alpha.4', currentDsh: '0.2.3-alpha.2', activeAssistant: null };
const MATCHED_PLAN = { ...PLAN_A, currentDsh: PLAN_A.dshPin };
const PLAN_B = { ...MATCHED_PLAN, target: { ...PLAN_A.target, commit: 'b'.repeat(40) } };

/** 典型的 dry-run 成功输出（需要更新 DSH）。 */
const DRY_RUN_NEEDS_UPDATE = [
  'upgrade: 目标助手    Git aaaaaaaaaaaa',
  'upgrade: 数据根      /tmp/dsh-home',
  'upgrade: 项目基线    0.2.3-alpha.4',
  'upgrade: DSH 来源    npm（/usr/local/bin/dsh）',
  'upgrade: 当前版本    0.2.3-alpha.2（需要安装 0.2.3-alpha.4）',
  'upgrade: 服务状态    运行中',
  'upgrade: preset 校验 通过（Git 校验）',
  'upgrade: [dry-run] 计划如上；未安装、未停启服务、未联网查询 Git、未调用 doctor',
  `upgrade: target-plan ${JSON.stringify(PLAN_A)}`
].join('\n');

/** 典型的 dry-run 成功输出（已匹配基线）。 */
const DRY_RUN_MATCHED = [
  'upgrade: 目标助手    Git aaaaaaaaaaaa',
  'upgrade: 数据根      /tmp/dsh-home',
  'upgrade: 项目基线    0.2.3-alpha.4',
  'upgrade: DSH 来源    npm（/usr/local/bin/dsh）',
  'upgrade: 当前版本    0.2.3-alpha.4（已匹配，跳过 DSH 包安装）',
  'upgrade: 服务状态    运行中',
  'upgrade: preset 校验 通过（Git + 生成器校验）',
  'upgrade: [dry-run] 计划如上；未安装、未停启服务、未联网查询 Git、未调用 doctor',
  `upgrade: target-plan ${JSON.stringify(MATCHED_PLAN)}`
].join('\n');

describe('/upgrade 命令与权限门控', () => {
  it('运维桥可独立装卸，核心不含升级命令且其他命令照常运行',async ()=>{
    const fake=createFakeDsh();
    applyCore(fake.ctx,{home:fake.home,owners:{telegram:['7']}});
    fake.ctx.provide('assistantRuntime',createAssistantRuntime({home:fake.home,env:{}}));
    const core=fake.ctx.get('channelCore'),transport=createFakeAdapter(),host=core.registerAdapter(transport.adapter);
    const disposers=[];
    const child={...fake.ctx,effect:factory=>{const dispose=factory();disposers.push(dispose);return dispose;}};
    try {
      assert.equal(core.botCommands().some(item=>item.name==='upgrade'),false);
      applyBridge(child,{runner:makeRunner(()=>({code:0,stdout:DRY_RUN_MATCHED})).runner});
      assert.equal(core.botCommands().some(item=>item.name==='upgrade'),true);
      for(const dispose of disposers.reverse())dispose();
      assert.equal(core.botCommands().some(item=>item.name==='upgrade'),false);
      assert.equal((await host.ingest(inboundEvent({text:'/status'}))).status,'command');
    } finally {await fake.dispose();}
  });
  it('parseCommand 识别 /upgrade 及子命令', () => {
    assert.deepEqual(parseCommand('/upgrade'), { name: 'upgrade', args: '' });
    assert.deepEqual(parseCommand('/upgrade check'), { name: 'upgrade', args: 'check' });
    assert.deepEqual(parseCommand('/upgrade run'), { name: 'upgrade', args: 'run' });
    assert.deepEqual(parseCommand('/upgrade status'), { name: 'upgrade', args: 'status' });
    assert.deepEqual(parseCommand('/upgrade@my_bot status'), { name: 'upgrade', args: 'status' });
  });

  it('多 owner 群聊中非管理员被拒绝且不触发任何升级命令，并写入审计', async () => {
    const { calls, runner } = makeRunner(() => ({ code: 0, stdout: '0.2.3-alpha.2\n' }));
    const core = await startCore({
      owners: { telegram: ['7', '8'] },
      config: {
        entryAdministrators: [{ channel: 'telegram', account: 'default', chatId: '-1001', userId: '7' }],
        upgrade: { runner }
      }
    });
    try {
      // 用户 8 在多 owner 群聊中不是管理员：应被拒绝。
      await core.host.ingest(inboundEvent({
        rawId: 'up-perm-1',
        userId: '8',
        chatId: '-1001',
        chatType: 'supergroup',
        text: '/upgrade check'
      }));
      assert.match(core.adapter.lastText(), /无权执行 \/upgrade/u);
      assert.equal(calls.length, 0);

      // 审计中记录了被拒绝的调用。
      const auditText = readFileSync(join(core.fake.home, 'audit', `${new Date().toISOString().slice(0, 10)}.jsonl`), 'utf8');
      assert.match(auditText, /"kind":"command-denied".*"userId":"8"/u);

      // 用户 8 在私聊中仍是 owner：允许执行。
      await core.host.ingest(inboundEvent({
        rawId: 'up-perm-2',
        userId: '8',
        chatId: '800',
        chatType: 'private',
        text: '/upgrade check'
      }));
      assert.match(core.adapter.lastText(), /升级预检（只读）/u);
      assert.ok(calls.length > 0);

      // 用户 7 是群管理员：在群聊中也允许执行。
      await core.host.ingest(inboundEvent({
        rawId: 'up-perm-3',
        userId: '7',
        chatId: '-1001',
        chatType: 'supergroup',
        text: '/upgrade status'
      }));
      assert.match(core.adapter.lastText(), /当前没有进行中的升级/u);
    } finally {
      await core.fake.dispose();
    }
  });
});

describe('/upgrade 阶段一：只读预检与平台按钮', () => {
  it('结构化预检不依赖展示文案，不接受已拒绝、模式错配或多份计划', async () => {
    const plan = { ...MATCHED_PLAN, mode: 'channel-online', executable: true, reason: null,
      source: 'pnpm', unitRunning: true };
    const line = (value) => 'upgrade: target-plan ' + JSON.stringify(value);
    let stdout = line(plan);
    const env = { DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET: '/example/control.sock' };
    const { calls, runner } = makeRunner(() => ({ code: 0, stdout }));
    const core = await startCore({ config: { upgrade: { runner, env } } });
    try {
      const check = async (rawId) => {
        await core.host.ingest(inboundEvent({ text: '/upgrade check', rawId }));
        return core.adapter.lastText();
      };
      const ready = await check('plan-ok');
      assert.match(ready, /DSH 来源：pnpm/u);
      assert.match(ready, /已启用的通道入口通过预检/u);
      const confirmation = ready.match(/\/upgrade run [a-f0-9]{24}/u)?.[0];
      assert.ok(confirmation);
      env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET = '';
      await core.host.ingest(inboundEvent({ text: confirmation, rawId: 'mode-drift' }));
      assert.equal(calls.length, 1);
      env.DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET = '/example/control.sock';
      for (const [index, row] of [
        line({ ...plan, executable: false, reason: 'accounts_not_ready' }),
        line({ ...plan, mode: 'maintenance' }),
        line({ ...plan, executable: undefined }),
        line(plan) + '\n' + line(plan)
      ].entries()) {
        stdout = row + '\nupgrade: channel-online-ready 1';
        const response = await check('plan-no-' + index);
        assert.doesNotMatch(response, /\/upgrade run/u);
        if (!index) assert.match(response, /未就绪的消息通道或账号/u);
      }
    } finally { await core.fake.dispose(); }
  });

  it('共享入口：任一启用通道未就绪就不签发确认，三个平台共用同一预检', async () => {
    for (const channel of ['telegram', 'wecom', 'discord']) {
      let ready = false;
      let pinned = false;
      const { calls, runner } = makeRunner(() => pinned
        ? { code: 1, stderr: '当前助手已锁定在 v2026.12.07，不会自动升级' } : ({
        code: 0, stdout: DRY_RUN_MATCHED + (ready ? '\nupgrade: channel-online-ready 1\n' : '')
      }));
      const fake = createFakeDsh();
      apply(fake.ctx, {
        home: fake.home,
        owners: { [channel]: ['7'] },
        upgrade: { runner, env: { DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET: join(fake.home, 'control.sock') } }
      });
      const core = /** @type {any} */ (fake.ctx.get('channelCore'));
      const adapter = createFakeAdapter({ id: channel });
      const host = core.registerAdapter(adapter.adapter);
      await adapter.adapter.start(host);
      try {
        const input = { channel, userId: '7', chatId: '7', text: '/upgrade check' };
        await host.ingest(inboundEvent({ ...input, rawId: 'online-not-ready-' + channel }));
        const pending = adapter.outbox.at(-1);
        assert.match(pending.text, /在线升级预检未通过/u);
        assert.match(pending.text, /不会改走停机维护/u);
        assert.equal(pending.buttons, undefined);
        assert.doesNotMatch(pending.text, /\/upgrade run [a-f0-9]{24}/u);
        ready = true;
        await host.ingest(inboundEvent({ ...input, rawId: 'online-ready-' + channel }));
        const confirmed = adapter.outbox.at(-1);
        assert.match(confirmed.text, /已启用的通道入口通过预检/u);
        assert.match(confirmed.text, /\/upgrade run [a-f0-9]{24}/u);
        pinned = true;
        await host.ingest(inboundEvent({ ...input, rawId: 'online-pinned-' + channel }));
        const locked = adapter.outbox.at(-1);
        assert.match(locked.text, /已锁定在 v2026\.12\.07/u);
        assert.doesNotMatch(locked.text, /\/upgrade run [a-f0-9]{24}/u);
        assert.ok(calls.every(({ command, args }) =>
          command === 'dsh-assistant' && args.includes('--channel-online') &&
            args.includes('--check-target') && !args.includes('--sync')));
      } finally { await fake.dispose(); }
    }
  });

  it('Telegram 发现目标 DSH pin 不匹配，不给聊天确认，提示本地维护', async () => {
    const { calls, runner } = makeRunner((command, args) => {
      if (command === 'dsh-assistant' && args.includes('--dry-run')) return { code: 0, stdout: DRY_RUN_NEEDS_UPDATE };
      return { code: 1, stderr: 'unexpected' };
    });
    const core = await startCore({ config: { upgrade: { runner } } });
    try {
      await core.host.ingest(inboundEvent({ rawId: 'chk-1', text: '/upgrade' }));
      const sent = core.adapter.outbox.at(-1);
      assert.ok(sent);
      assert.match(sent.text, /当前 DSH 版本：0\.2\.3-alpha\.2/u);
      assert.match(sent.text, /目标基线版本：0\.2\.3-alpha\.4/u);
      assert.match(sent.text, /需要更新/u);
      assert.match(sent.text, /只能在本机终端维护/u);
      assert.equal(sent.buttons, undefined);
      assert.ok(calls.some((call) => call.command === 'dsh-assistant' && call.args.includes('--dry-run') && call.args.includes('--check-target') && !call.args.includes('--sync')));
    } finally {
      await core.fake.dispose();
    }
  });

  it('企微通道不附带按钮，提示用户发送 /upgrade run', async () => {
    const { runner } = makeRunner((command, args) => {
      if (command === 'dsh' && args[0] === '--version') return { code: 0, stdout: '0.2.3-alpha.4\n' };
      if (command === 'dsh-assistant' && args.includes('--dry-run')) return { code: 0, stdout: DRY_RUN_MATCHED };
      return { code: 1 };
    });
    const fake = createFakeDsh();
    apply(fake.ctx, {
      home: fake.home,
      owners: { wecom: ['alice'] },
      upgrade: { runner }
    });
    const core = /** @type {any} */ (fake.ctx.get('channelCore'));
    const wecom = createFakeAdapter({ id: 'wecom' });
    const host = core.registerAdapter(wecom.adapter);
    await wecom.adapter.start(host);
    try {
      await host.ingest(inboundEvent({
        channel: 'wecom',
        userId: 'alice',
        chatId: 'dm-alice',
        rawId: 'wc-1',
        text: '/upgrade check'
      }));
      const sent = wecom.outbox.at(-1);
      assert.ok(sent);
      assert.match(sent.text, /已匹配目标基线/u);
      assert.match(sent.text, /\/upgrade run/u);
      assert.equal(sent.buttons, undefined);
    } finally {
      await fake.dispose();
    }
  });

  it('旧 CLI 的本地 dry-run 成功也不能当作目标已核实', async () => {
    const { calls, runner } = makeRunner(() => ({ code: 0, stdout: DRY_RUN_MATCHED.replace(/\nupgrade: target-plan .+$/u, '') }));
    const core = await startCore({ config: { upgrade: { runner } } });
    try {
      await core.host.ingest(inboundEvent({ rawId: 'old-cli', text: '/upgrade check' }));
      const sent = core.adapter.outbox.at(-1);
      assert.match(sent.text, /预检结论：未通过/u);
      assert.equal(sent.buttons, undefined);
      assert.equal(calls.find((item) => item.command === 'dsh-assistant')?.args.includes('--sync'), false);
    } finally { await core.fake.dispose(); }
  });

  it('dry-run 失败时报告原因且不附带确认按钮', async () => {
    const { runner } = makeRunner((command, args) => {
      if (command === 'dsh' && args[0] === '--version') return { code: 0, stdout: '0.2.3-alpha.2\n' };
      if (command === 'dsh-assistant' && args.includes('--dry-run')) {
        return { code: 1, stderr: 'upgrade: 生成的 preset 快照被本地改过' };
      }
      return { code: 1 };
    });
    const core = await startCore({ config: { upgrade: { runner } } });
    try {
      await core.host.ingest(inboundEvent({ rawId: 'chk-fail', text: '/upgrade check' }));
      const sent = core.adapter.outbox.at(-1);
      assert.ok(sent);
      assert.match(sent.text, /预检结论：未通过/u);
      assert.match(sent.text, /preset 快照被本地改过/u);
      assert.equal(sent.buttons, undefined);
    } finally {
      await core.fake.dispose();
    }
  });
});

/** @param {Awaited<ReturnType<typeof startCore>>} core @param {string} id @param {string} [threadId] */
async function checkForRun(core, id, threadId) {
  await core.host.ingest(inboundEvent({ rawId: id, text: '/upgrade check', threadId }));
  const token = /\/upgrade run ([a-f0-9]{24})/u.exec(core.adapter.lastText())?.[1];
  assert.ok(token);
  return '/upgrade run ' + token;
}

describe('/upgrade Telegram 按钮回调与 TTL / 一次性语义', () => {
  it('非发起用户点击按钮被拒且不消耗按钮；取消后按钮失效（一次性）', async () => {
    let now = 1_700_000_000_000;
    const { runner } = makeRunner((command, args) => {
      if (command === 'dsh' && args[0] === '--version') return { code: 0, stdout: '0.2.3-alpha.2\n' };
      if (command === 'dsh-assistant' && args.includes('--dry-run')) return { code: 0, stdout: DRY_RUN_MATCHED };
      return { code: 0 };
    });
    const core = await startCore({
      owners: { telegram: ['7', '8'] },
      config: {
        entryAdministrators: [
          { channel: 'telegram', account: 'default', chatId: '-1002', userId: '7' },
          { channel: 'telegram', account: 'default', chatId: '-1002', userId: '8' }
        ],
        upgrade: { runner, clock: { now: () => now } }
      }
    });
    try {
      await core.host.ingest(inboundEvent({
        rawId: 'cb-1',
        userId: '7',
        chatId: '-1002',
        chatType: 'supergroup',
        text: '/upgrade'
      }));
      const buttons = core.adapter.outbox.at(-1)?.buttons?.[0];
      assert.ok(buttons);
      const runToken = buttons[0].data;
      const cancelToken = buttons[1].data;

      // 用户 8 点击用户 7 发起的按钮：被拒，按钮未被消耗。
      await core.host.ingest(inboundEvent({
        rawId: 'cb-2',
        userId: '8',
        chatId: '-1002',
        chatType: 'supergroup',
        kind: 'callback',
        text: '',
        callback: { id: 'q-other', data: runToken }
      }));
      assert.match(core.adapter.acks.at(-1) ?? '', /无权操作该按钮/u);

      // 用户 7 点击取消：成功取消并消耗 nonce。
      await core.host.ingest(inboundEvent({
        rawId: 'cb-3',
        userId: '7',
        chatId: '-1002',
        chatType: 'supergroup',
        kind: 'callback',
        text: '',
        callback: { id: 'q-cancel', data: cancelToken }
      }));
      assert.match(core.adapter.acks.at(-1) ?? '', /正在处理/u);
      assert.match(core.adapter.lastText(), /已取消升级/u);

      // 再次点击确认按钮：应已失效。
      await core.host.ingest(inboundEvent({
        rawId: 'cb-4',
        userId: '7',
        chatId: '-1002',
        chatType: 'supergroup',
        kind: 'callback',
        text: '',
        callback: { id: 'q-replay', data: runToken }
      }));
      assert.match(core.adapter.acks.at(-1) ?? '', /已失效/u);
    } finally {
      await core.fake.dispose();
    }
  });

  it('Telegram 点击「确认升级」按钮触发升级且按钮一次性失效', async () => {
    const now = 1_700_000_000_000;
    // user manager 只有系统 PATH；助手单元另外有安装时绑定的 pnpm 和 CLI。
    const toolsDir = mkdtempSync(join(tmpdir(), 'dsh-user tools-'));
    const servicePath = toolsDir + ':/usr/bin:/bin';
    writeFileSync(join(toolsDir, 'pnpm'), '#!/bin/sh\nprintf "%s" "$PNPM_HOME"\n', { mode: 0o755 });
    writeFileSync(join(toolsDir, 'dsh-assistant'), '#!/bin/sh\n[ "$1 $2 $3" = "upgrade --maintenance --sync" ] && exec pnpm --version\n', { mode: 0o755 });
    let workerOutput;
    const { calls, runner } = makeRunner((command, args) => {
      if (command === 'dsh' && args[0] === '--version') return { code: 0, stdout: '0.2.3-alpha.2\n' };
      if (command === 'dsh-assistant' && args.includes('--dry-run')) return { code: 0, stdout: DRY_RUN_MATCHED };
      if (command === 'systemctl' && args.includes('list-units')) return { code: 0, stdout: '' };
      if (command === 'systemd-run' && args[0] === '--version') return { code: 0, stdout: 'systemd 255\n' };
      if (command === 'systemd-run' && args.includes('--collect')) {
        const childEnv = { PATH: '/usr/bin:/bin' };
        for (const arg of args.filter(item => item.startsWith('--setenv='))) {
          const value = arg.slice('--setenv='.length);
          const eq = value.indexOf('=');
          childEnv[value.slice(0, eq)] = value.slice(eq + 1);
        }
        assert.equal(childEnv.TEST_PRIVATE_SETTING, undefined);
        assert.equal(childEnv.DSH_IM_DEVICE_MODE, 'strict');
        const [exe, ...argv] = args.slice(args.indexOf('--') + 1);
        const worker = spawnSync(exe, argv, { env: childEnv, encoding: 'utf8' });
        workerOutput = worker.stdout;
        return { code: worker.status, stderr: worker.error?.message ?? worker.stderr };
      }
      return { code: 0 };
    });
    const core = await startCore({
      config: { upgrade: { runner, clock: { now: () => now }, env: { PATH: servicePath, PNPM_HOME: toolsDir, DSH_IM_DEVICE_MODE: 'strict', TEST_PRIVATE_SETTING: 'not-for-worker' } } }
    });
    try {
      await core.host.ingest(inboundEvent({ rawId: 'confirm-1', text: '/upgrade' }));
      const runToken = core.adapter.outbox.at(-1)?.buttons?.[0]?.[0]?.data;
      assert.ok(runToken);

      await core.host.ingest(inboundEvent({
        rawId: 'confirm-2',
        kind: 'callback',
        text: '',
        callback: { id: 'q-run', data: runToken }
      }));
      assert.match(core.adapter.acks.at(-1) ?? '', /正在处理/u);
      assert.equal(workerOutput, toolsDir, '独立单元应按助手单元的 PATH 找到 CLI 和 pnpm，并沿用 PNPM_HOME');
      assert.match(core.adapter.lastText(), /已开始维护升级/u);
      assert.equal(calls.filter((call) => call.command === 'systemd-run' && call.args.includes('--collect')).length, 1);

      // 重复点击同一确认按钮应被拒绝（一次性语义）。
      await core.host.ingest(inboundEvent({
        rawId: 'confirm-3',
        kind: 'callback',
        text: '',
        callback: { id: 'q-run-2', data: runToken }
      }));
      assert.match(core.adapter.acks.at(-1) ?? '', /已失效/u);
      assert.equal(calls.filter((call) => call.command === 'systemd-run' && call.args.includes('--collect')).length, 1);
    } finally {
      await core.fake.dispose();
      rmSync(toolsDir, { recursive: true, force: true });
    }
  });

  it('超过 5 分钟 TTL 的确认按钮被拒绝', async (t) => {
    let now = 1_700_000_000_000;
    t.mock.method(Date,'now',()=>now);
    const { runner } = makeRunner((command, args) => {
      if (command === 'dsh' && args[0] === '--version') return { code: 0, stdout: '0.2.3-alpha.2\n' };
      if (command === 'dsh-assistant' && args.includes('--dry-run')) return { code: 0, stdout: DRY_RUN_MATCHED };
      return { code: 0 };
    });
    const core = await startCore({
      config: { upgrade: { runner, clock: { now: () => now } } }
    });
    try {
      await core.host.ingest(inboundEvent({ rawId: 'ttl-1', text: '/upgrade' }));
      const runToken = core.adapter.outbox.at(-1)?.buttons?.[0]?.[0]?.data;
      assert.ok(runToken);

      now += 300_001;
      await core.host.ingest(inboundEvent({
        rawId: 'ttl-2',
        kind: 'callback',
        text: '',
        callback: { id: 'q-exp', data: runToken }
      }));
      assert.match(core.adapter.acks.at(-1) ?? '', /已失效/u);
    } finally {
      await core.fake.dispose();
    }
  });
});

describe('/upgrade 阶段二：执行、重入保护与状态查询', () => {
  it('共享入口的文字确认与预检同为在线升级，只由网关回报结果', async () => {
    const plan = { ...MATCHED_PLAN, mode: 'channel-online', executable: true, reason: null,
      source: 'pnpm', unitRunning: true };
    const env = { DSH_ASSISTANT_CHANNEL_GATEWAY_SOCKET: '/example/control.sock' };
    const { calls, runner } = makeRunner((command, args) => args.includes('--dry-run')
      ? { code: 0, stdout: 'upgrade: target-plan ' + JSON.stringify(plan) }
      : { code: 0 });
    const core = await startCore({ config: { upgrade: { runner, env } } });
    try {
      const text = await checkForRun(core, 'online-check', '42');
      await core.host.ingest(inboundEvent({ rawId: 'online-confirm', text, threadId: '42' }));
      assert.match(core.adapter.lastText(), /已开始在线升级/u);
      assert.doesNotMatch(core.adapter.lastText(), /已开始维护升级|会短暂断开/u);
      assert.equal(calls.filter(({ args }) => args.includes('--channel-online')).length, 2);
      assert.equal(calls.some(({ args }) => args.includes('is-active')), false);
      const notice = JSON.parse(readFileSync(join(core.fake.home, 'run', 'upgrade-notice.json'), 'utf8'));
      assert.equal(notice.chat.threadId, '42');
    } finally {
      await core.fake.dispose();
    }
  });

  it('文本确认不能绕过预检、串话题、复用旧目标或过期计划', async () => {
    let now = 1_700_000_000_000;
    let preview = MATCHED_PLAN;
    const { calls, runner } = makeRunner((command, args) => {
      if (command === 'dsh-assistant' && args.includes('--check-target')) return {
        code: 0, stdout: DRY_RUN_MATCHED.replace(JSON.stringify(MATCHED_PLAN), JSON.stringify(preview))
      };
      return { code: 0, stdout: '' };
    });
    const core = await startCore({ config: { upgrade: { runner, clock: { now: () => now } } } });
    try {
      await core.host.ingest(inboundEvent({ rawId: 'run-empty', text: '/upgrade run', threadId: '99' }));
      assert.match(core.adapter.lastText(), /缺少计划/u);
      const a = await checkForRun(core, 'check-A', '99');
      await core.host.ingest(inboundEvent({ rawId: 'other-topic', text: a, threadId: '88' }));
      assert.match(core.adapter.lastText(), /已失效/u);
      preview = PLAN_B;
      const b = await checkForRun(core, 'check-B', '99');
      await core.host.ingest(inboundEvent({ rawId: 'stale-A', text: a, threadId: '99' }));
      assert.match(core.adapter.lastText(), /已失效/u);
      now += 300001;
      await core.host.ingest(inboundEvent({ rawId: 'late-B', text: b, threadId: '99' }));
      assert.match(core.adapter.lastText(), /已失效/u);
      assert.equal(calls.filter((x) => x.command === 'systemd-run').length, 0);
    } finally { await core.fake.dispose(); }
  });

  it('同时确认两个正常计划，只启动一个 worker 并保留其回执', async () => {
    const { resolve: finishList, promise: listed } = Promise.withResolvers();
    let startGate = true;
    const { calls, runner } = makeRunner((command, args) => {
      if (command === 'dsh-assistant' && args.includes('--dry-run')) return { code: 0, stdout: DRY_RUN_MATCHED };
      if (command === 'systemctl' && args.includes('list-units') && startGate) return listed;
      if (command === 'systemctl' && args.includes('is-active')) return { code: 0, stdout: 'active' };
      return { code: 0 };
    });
    const core = await startCore({ config: { upgrade: { runner, pollIntervalMs: 5, maxPollAttempts: 1 } } });
    try {
      const manager = core.fake.ctx.get('assistantOpsBridge');
      const first = await manager.check({ channel: 'telegram', routeKey: 'chat/thread1', actor: '7' });
      const second = await manager.check({ channel: 'telegram', routeKey: 'chat/thread2', actor: '7' });
      const started = manager.run({
        confirmation: first.confirmation, routeKey: 'chat/thread1',
        chat: { channel: 'telegram', chatId: '42', threadId: '99' }, requestedBy: '7', onStarted: async () => {}
      });
      await eventually(() => calls.some((call) => call.args.includes('list-units')));
      const refused = await manager.run({
        confirmation: second.confirmation, routeKey: 'chat/thread2',
        chat: { channel: 'telegram', chatId: '42', threadId: '88' }, requestedBy: '7', onStarted: async () => {}
      });
      assert.match(refused.text, /已有升级任务正在启动/u);
      startGate = false;
      finishList({ code: 0, stdout: '' });
      await started;
      assert.equal(calls.filter(call => call.args.includes('--collect')).length, 1);
      const notice = JSON.parse(readFileSync(join(core.fake.home, 'run', 'upgrade-notice.json'), 'utf8'));
      assert.equal(notice.chat.threadId, '99');
    } finally {
      finishList({ code: 0, stdout: '' });
      await core.fake.dispose();
    }
  });

  it('/upgrade run 写 notice、立刻回复、并通过 systemd-run 脱离 cgroup 启动', async () => {
    const now = 1_700_000_000_000;
    /** @type {string[]} */
    const timeline = [];
    const { calls, runner } = makeRunner((command, args) => {
      if (command === 'dsh-assistant' && args.includes('--check-target')) return { code: 0, stdout: DRY_RUN_MATCHED };
      if (command === 'systemctl' && args.includes('list-units')) return { code: 0, stdout: '' };
      if (command === 'systemd-run' && args[0] === '--version') return { code: 0, stdout: 'systemd 255\n' };
      if (command === 'dsh' && args[0] === '--version') return { code: 0, stdout: '0.2.3-alpha.2\n' };
      if (command === 'systemd-run' && args.includes('--collect')) {
        timeline.push('systemd-run');
        return { code: 0, stdout: 'Running as unit: dsh-assistant-upgrade-xxx.service\n' };
      }
      return { code: 1, stderr: `unexpected: ${command} ${args.join(' ')}` };
    });

    const core = await startCore({
      config: { upgrade: { runner, clock: { now: () => now } } }
    });
    // 观察发送消息与 systemd-run 的先后顺序。
    const origSend = core.adapter.adapter.send;
    core.adapter.adapter.send = async (chat, text, opts) => {
      timeline.push('chat-reply');
      return await origSend(chat, text, opts);
    };

    try {
      const text = await checkForRun(core, 'check-run-1', '99');
      timeline.length = 0;
      await core.host.ingest(inboundEvent({ rawId: 'run-1', text, threadId: '99' }));

      // 应先回复聊天，再触发 systemd-run。
      assert.deepEqual(timeline, ['chat-reply', 'systemd-run']);
      assert.match(core.adapter.lastText(), /已开始维护升级/u);
      assert.match(core.adapter.lastText(), /聊天升级不更改基座/u);

      // 核对原子落盘的 upgrade-notice.json。
      const noticePath = join(core.fake.home, 'run', 'upgrade-notice.json');
      assert.ok(existsSync(noticePath));
      const notice = JSON.parse(readFileSync(noticePath, 'utf8'));
      assert.deepEqual(notice.chat, { channel: 'telegram', account: 'default', chatId: '42', threadId: '99' });
      assert.equal(notice.requestedBy, '7');
      assert.equal(notice.startedAt, now);
      assert.equal(notice.fromDshVersion, '0.2.3-alpha.4');
      assert.match(notice.unitName, /^dsh-assistant-upgrade-/u);
      assert.match(notice.logPath, /\/logs\/upgrade-.*\.log$/u);

      // 核对 systemd-run 调用参数。
      const spawnCall = calls.find((call) => call.command === 'systemd-run' && call.args.includes('--collect'));
      assert.ok(spawnCall);
      assert.ok(spawnCall.args.includes('--user'));
      assert.ok(spawnCall.args.includes(`--unit=${notice.unitName}`));
      assert.ok(spawnCall.args.includes(`--setenv=DSH_ASSISTANT_UPGRADE_LOG=${notice.logPath}`));
      assert.ok(spawnCall.args.includes(`--property=StandardOutput=append:${notice.logPath}`));
      assert.ok(spawnCall.args.includes(`--property=StandardError=append:${notice.logPath}`));
      assert.ok(spawnCall.args.includes('--maintenance'));
      assert.ok(spawnCall.args.includes('--sync'));
      assert.deepEqual(JSON.parse(spawnCall.args[spawnCall.args.indexOf('--expect-target') + 1]), MATCHED_PLAN);
      assert.ok(spawnCall.args.includes('--no-upgrade-dsh'));
      assert.ok(spawnCall.args.includes('--home'));
      assert.ok(spawnCall.args.includes(core.fake.home));
    } finally {
      await core.fake.dispose();
    }
  });

  it('已有活跃升级单元时拒绝重入并指引 /upgrade status', async () => {
    const { calls, runner } = makeRunner((command, args) => {
      if (command === 'dsh-assistant' && args.includes('--check-target')) return { code: 0, stdout: DRY_RUN_MATCHED };
      if (command === 'systemctl' && args.includes('list-units')) {
        return { code: 0, stdout: 'dsh-assistant-upgrade-20261202.service loaded active running upgrade\n' };
      }
      return { code: 0 };
    });
    const core = await startCore({ config: { upgrade: { runner } } });
    try {
      await core.host.ingest(inboundEvent({ rawId: 're-1', text: await checkForRun(core, 'check-run') }));
      assert.match(core.adapter.lastText(), /已有升级任务正在运行/u);
      assert.match(core.adapter.lastText(), /\/upgrade status/u);
      assert.equal(calls.some((call) => call.command === 'systemd-run'), false);
    } finally {
      await core.fake.dispose();
    }
  });

  it('缺少 systemd-run 时拒绝聊天内升级并提示终端命令', async () => {
    const { runner } = makeRunner((command, args) => {
      if (command === 'dsh-assistant' && args.includes('--check-target')) return { code: 0, stdout: DRY_RUN_MATCHED };
      if (command === 'systemctl' && args.includes('list-units')) return { code: 0, stdout: '' };
      if (command === 'systemd-run' && args[0] === '--version') return { code: null, error: 'spawn systemd-run ENOENT' };
      return { code: 0 };
    });
    const core = await startCore({ config: { upgrade: { runner } } });
    try {
      await core.host.ingest(inboundEvent({ rawId: 'no-sr-1', text: await checkForRun(core, 'check-run') }));
      assert.match(core.adapter.lastText(), /缺少可用的 systemd-run/u);
      assert.match(core.adapter.lastText(), /dsh-assistant upgrade/u);
      assert.equal(existsSync(join(core.fake.home, 'run', 'upgrade-notice.json')), false);
    } finally {
      await core.fake.dispose();
    }
  });

  for (const [status, summary, expected] of [
    ['failed', '找不到 pnpm，未切换服务或 Profile', /升级失败.*找不到 pnpm/su],
    ['rolled_back', 'doctor 未通过，已恢复原版本', /已自动回滚/u],
    ['skipped', '实例设置了版本锁，本次未升级', /已跳过升级，版本未变.*版本锁/su]
  ]) {
    it(`不重启时 ${status} 也主动发回发起话题，运行超过等待窗口不漏报或重复`, async () => {
      let now = 1_700_000_000_000;
      let polls = 0;
      const { runner } = makeRunner((cmd, args) => {
        if (cmd === 'dsh-assistant' && args.includes('--check-target')) return { code: 0, stdout: DRY_RUN_MATCHED };
        if (cmd === 'systemctl' && args.includes('is-active')) { polls++; return { code: 0, stdout: 'active' }; }
        return { code: 0, stdout: '' };
      });
      const core = await startCore({ config: { upgrade: { runner, clock: { now: () => now }, pollIntervalMs: 5, maxPollAttempts: 1 } } });
      try {
        await core.host.ingest(inboundEvent({ rawId: 'notify-' + status, threadId: '99', text: await checkForRun(core, 'check-notify-' + status, '99') }));
        const noticePath = join(core.fake.home, 'run', 'upgrade-notice.json');
        const { logPath } = JSON.parse(readFileSync(noticePath, 'utf8'));
        writeFileSync(logPath, 'local-only maintenance diagnostic');
        now += UPGRADE_NOTICE_TTL_MS + 1000;
        await eventually(() => polls >= 3);
        const manager = core.fake.ctx.get('assistantOpsBridge');
        await manager.reportPostRestart('telegram'); // 第二个 ready 不建立重复投递。
        writeJsonAtomicSync(join(core.fake.home, 'run', 'upgrade-result.json'), {
          status, finishedAt: now, summary, logPath,
        });
        await eventually(() => !existsSync(noticePath));
        const replies = core.adapter.outbox.filter(m => expected.test(m.text));
        assert.equal(replies.length, 1);
        assert.equal(replies[0].chatId, '42');
        assert.equal(replies[0].threadId, '99');
        assert.doesNotMatch(replies[0].text, /local-only|服务已完成重启/u);
        assert.ok(!replies[0].text.includes(logPath));
      } finally { await core.fake.dispose(); }
    });
  }

  it('/upgrade status 报告活跃进度与日志尾部，以及完成后的结果摘要', async () => {
    const now = 1_700_000_000_000;
    let unitActive = 'active';
    const { runner } = makeRunner((command, args) => {
      if (command === 'dsh-assistant' && args.includes('--check-target')) return { code: 0, stdout: DRY_RUN_MATCHED };
      if (command === 'systemctl' && args[1] === 'is-active') return { code: unitActive === 'active' ? 0 : 3, stdout: `${unitActive}\n` };
      return { code: 0 };
    });
    const core = await startCore({ config: { upgrade: { runner, clock: { now: () => now } } } });
    try {
      const logPath = join(core.fake.home, 'logs', 'upgrade-test.log');
      mkdirSync(join(core.fake.home, 'logs'), { recursive: true });
      writeFileSync(logPath, 'line 1\nupgrade: 正在安装新版本\n', 'utf8');
      writeJsonAtomicSync(join(core.fake.home, 'run', 'upgrade-notice.json'), {
        chat: { channel: 'telegram', chatId: '42' },
        requestedBy: '7',
        startedAt: now,
        fromDshVersion: '0.2.3-alpha.2',
        targetBaseline: '0.2.3-alpha.4',
        unitName: 'dsh-assistant-upgrade-test',
        logPath
      });

      await core.host.ingest(inboundEvent({ rawId: 'st-1', text: '/upgrade status' }));
      assert.match(core.adapter.lastText(), /升级正在进行中/u);
      assert.match(core.adapter.lastText(), /正在安装新版本/u);

      // 升级完成后写入 upgrade-result.json，单元变为 inactive。
      unitActive = 'inactive';
      writeJsonAtomicSync(join(core.fake.home, 'run', 'upgrade-result.json'), {
        status: 'committed',
        finishedAt: 1_700_000_030_000,
        fromDshVersion: '0.2.3-alpha.2',
        toDshVersion: '0.2.3-alpha.4',
        summary: '升级提交并通过自检',
        logPath
      });
      await core.host.ingest(inboundEvent({ rawId: 'st-2', text: '/upgrade status' }));
      assert.match(core.adapter.lastText(), /✅ 升级完成/u);
      assert.match(core.adapter.lastText(), /0\.2\.3-alpha\.2 → 0\.2\.3-alpha\.4/u);
      assert.match(core.adapter.lastText(), /升级提交并通过自检/u);
    } finally {
      await core.fake.dispose();
    }
  });
});

describe('重启后自动回报 upgrade-notice.json + upgrade-result.json', () => {
  it('启动后发现未过期 notice 与匹配的 result，自动回推原聊天并删除 notice', async () => {
    const now = 1_700_000_060_000;
    const fake = createFakeDsh();
    mkdirSync(join(fake.home, 'run'), { recursive: true });
    const noticePath = join(fake.home, 'run', 'upgrade-notice.json');
    const resultPath = join(fake.home, 'run', 'upgrade-result.json');
    writeJsonAtomicSync(noticePath, {
      chat: { channel: 'telegram', chatId: '42', threadId: '7' },
      requestedBy: '7',
      startedAt: now - 30_000,
      fromDshVersion: '0.2.3-alpha.2',
      targetBaseline: '0.2.3-alpha.4',
      unitName: 'dsh-assistant-upgrade-post',
      logPath: join(fake.home, 'logs', 'upgrade-post.log')
    });
    writeJsonAtomicSync(resultPath, {
      status: 'committed',
      finishedAt: now - 5_000,
      fromDshVersion: '0.2.3-alpha.2',
      toDshVersion: '0.2.3-alpha.4',
      summary: '已切换到 0.2.3-alpha.4 并通过 doctor 自检',
      logPath: join(fake.home, 'logs', 'upgrade-post.log')
    });

    const { runner } = makeRunner(() => ({ code: 3, stdout: 'inactive\n' }));
    apply(fake.ctx, {
      home: fake.home,
      owners: { telegram: ['7'] },
      upgrade: { runner, clock: { now: () => now }, retryDelayMs: 10, pollIntervalMs: 10 }
    });
    const core = /** @type {any} */ (fake.ctx.get('channelCore'));
    const adapter = createFakeAdapter();
    const host = core.registerAdapter(adapter.adapter);
    await adapter.adapter.start(host);
    try {
      await eventually(() => adapter.outbox.length > 0, { label: 'post-restart upgrade notice' });
      const msg = adapter.outbox[0];
      assert.equal(msg.chatId, '42');
      assert.equal(msg.threadId, '7');
      assert.match(msg.text, /✅ 升级完成/u);
      assert.match(msg.text, /0\.2\.3-alpha\.2 → 0\.2\.3-alpha\.4/u);
      assert.match(msg.text, /已切换到 0\.2\.3-alpha\.4/u);
      await eventually(() => !existsSync(noticePath), { label: 'notice removed' });
    } finally {
      await fake.dispose();
    }
  });

  it('回报回滚未完成，但保留通知供最终恢复回推到原账户和话题', async () => {
    const now = 1_700_001_000_000;
    const fake = createFakeDsh();
    const run = join(fake.home, 'run');
    const noticePath = join(run, 'upgrade-notice.json');
    const resultPath = join(run, 'upgrade-result.json');
    const logPath = join(fake.home, 'logs', 'upgrade-interrupted.log');
    mkdirSync(join(run, 'upgrade-transaction'), { recursive: true });
    writeJsonAtomicSync(noticePath, {
      chat: { channel: 'telegram', account: 'bot-two', chatId: '42', threadId: '7' },
      requestedBy: '7',
      startedAt: now - UPGRADE_NOTICE_TTL_MS - 1000,
      unitName: 'dsh-assistant-upgrade-interrupted',
      logPath
    });
    // 更晚的本地结果不是这条聊天发起的升级，不可领取原账户的通知。
    writeJsonAtomicSync(resultPath, { status: 'failed', finishedAt: now, summary: '其他本地升级失败', logPath: '' });
    const { runner } = makeRunner(() => ({ code: 3, stdout: 'inactive\n' }));
    apply(fake.ctx, {
      home: fake.home,
      owners: { telegram: ['7'] },
      upgrade: { runner, clock: { now: () => now }, pollIntervalMs: 5, maxPollAttempts: 1 }
    });
    const core = /** @type {any} */ (fake.ctx.get('channelCore'));
    const adapter = createFakeAdapter();
    adapter.adapter.account = 'bot-two';
    const host = core.registerAdapter(adapter.adapter);
    await adapter.adapter.start(host);
    try {
      // 让回推任务跨过此前仅一轮的 terminal/TTL 路径。
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(adapter.outbox.length, 0);
      assert.ok(existsSync(noticePath));
      writeJsonAtomicSync(resultPath, {
        status: 'failed', finishedAt: now,
        summary: '助手文件已恢复，但 DSH 版本不兼容', logPath,
      });
      await eventually(() => adapter.outbox.length === 1, { label: 'pending recovery notice delivered' });
      assert.equal(adapter.outbox[0].threadId, '7');
      assert.match(adapter.outbox[0].text, /恢复尚未完成/u);
      assert.ok(existsSync(noticePath));
      writeJsonAtomicSync(resultPath, {
        status: 'rolled_back', finishedAt: now - UPGRADE_NOTICE_TTL_MS - 2000,
        summary: '升级意外中断；已恢复原 Profile 与服务状态', logPath,
      });
      await eventually(() => !existsSync(noticePath), { label: 'recovery notice delivered' });
      assert.equal(adapter.outbox.length, 2);
      assert.equal(adapter.outbox[1].chatId, '42');
      assert.equal(adapter.outbox[1].threadId, '7');
      assert.match(adapter.outbox[1].text, /已自动回滚/u);
    } finally {
      await fake.dispose();
    }
  });

  it('单元已结束且超过 10 分钟仍无本次结果，主动回报未知而非静默清理', async () => {
    const now = 1_700_001_000_000;
    const fake = createFakeDsh();
    mkdirSync(join(fake.home, 'run'), { recursive: true });
    const noticePath = join(fake.home, 'run', 'upgrade-notice.json');
    writeJsonAtomicSync(noticePath, {
      chat: { channel: 'telegram', chatId: '42' },
      requestedBy: '7',
      startedAt: now - UPGRADE_NOTICE_TTL_MS - 1000,
      unitName: 'dsh-assistant-upgrade-stale',
      logPath: join(fake.home, 'logs', 'upgrade-stale.log')
    });
    writeJsonAtomicSync(join(fake.home, 'run', 'upgrade-result.json'), {
      status: 'committed', finishedAt: now, summary: '其他升级成功', logPath: ''
    });
    const { runner } = makeRunner(() => ({ code: 3, stdout: 'inactive\n' }));
    apply(fake.ctx, {
      home: fake.home,
      owners: { telegram: ['7'] },
      upgrade: { runner, clock: { now: () => now }, retryDelayMs: 10, pollIntervalMs: 10 }
    });
    const core = /** @type {any} */ (fake.ctx.get('channelCore'));
    const adapter = createFakeAdapter();
    const host = core.registerAdapter(adapter.adapter);
    await adapter.adapter.start(host);
    try {
      await eventually(() => !existsSync(noticePath), { label: 'missing result reported' });
      assert.equal(adapter.outbox.length, 1);
      assert.match(adapter.outbox[0].text, /未收到本次升级结果.*无法确认版本是否变更/u);
      assert.doesNotMatch(adapter.outbox[0].text, /其他升级成功|已自动回滚/u);
    } finally {
      await fake.dispose();
    }
  });

  it('回推遇到瞬时发送失败时重试一次并成功，不拖垮启动', async () => {
    const now = 1_700_000_060_000;
    const fake = createFakeDsh();
    mkdirSync(join(fake.home, 'run'), { recursive: true });
    const noticePath = join(fake.home, 'run', 'upgrade-notice.json');
    writeJsonAtomicSync(noticePath, {
      chat: { channel: 'telegram', account: 'bot-two', chatId: '42', threadId: '7' },
      requestedBy: '7',
      startedAt: now - UPGRADE_NOTICE_TTL_MS - 20_000,
      unitName: 'dsh-assistant-upgrade-retry',
      logPath: join(fake.home, 'logs', 'upgrade-retry.log')
    });
    writeJsonAtomicSync(join(fake.home, 'run', 'upgrade-result.json'), {
      status: 'rolled_back',
      finishedAt: now - 2_000,
      fromDshVersion: '0.2.3-alpha.2',
      toDshVersion: '0.2.3-alpha.2',
      summary: 'doctor 自检未通过，已回滚',
      logPath: join(fake.home, 'logs', 'upgrade-retry.log')
    });

    const { runner } = makeRunner(() => ({ code: 3, stdout: 'inactive\n' }));
    apply(fake.ctx, {
      home: fake.home,
      owners: { telegram: ['7'] },
      upgrade: { runner, clock: { now: () => now }, retryDelayMs: 10, pollIntervalMs: 10 }
    });
    const core = /** @type {any} */ (fake.ctx.get('channelCore'));
    const adapter = createFakeAdapter();
    adapter.adapter.account = 'bot-two';
    const send = adapter.adapter.send.bind(adapter.adapter);
    const accounts = [];
    adapter.adapter.send = (chat, ...rest) => { accounts.push(chat.account); return send(chat, ...rest); };
    adapter.failNextSend(new Error('transient network error'));
    const host = core.registerAdapter(adapter.adapter);
    await adapter.adapter.start(host);
    try {
      await eventually(() => adapter.outbox.length > 0, { label: 'retried notification sent' });
      assert.equal(adapter.outbox.length, 1);
      assert.deepEqual(accounts, ['bot-two', 'bot-two']); // 同一账号重试一次，最终送达一条。
      assert.equal(adapter.outbox[0].threadId, '7');
      assert.match(adapter.outbox[0].text, /已自动回滚/u);
      await eventually(() => !existsSync(noticePath), { label: 'notice cleaned after retry' });
    } finally {
      await fake.dispose();
    }
  });
});
