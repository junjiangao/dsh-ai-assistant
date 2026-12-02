import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

it('启动器与独立 doctor row 在未安装 channel-core 时加载、注册、清理', () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-isolated-'));
  try {
    const packages = new URL('../../', import.meta.url);
    const scope = join(root, 'node_modules', '@junjiangao');
    mkdirSync(scope, { recursive: true });
    for (const name of ['assistant-runtime', 'assistant-startup', 'channel-telegram', 'channel-wecom']) {
      const target = join(scope, name);
      mkdirSync(target);
      cpSync(new URL(`${name}/package.json`, packages), join(target, 'package.json'));
      cpSync(new URL(`${name}/src`, packages), join(target, 'src'), { recursive: true });
    }
    const script = `
      import assert from 'node:assert/strict';
      import { createAssistantRuntime } from '@junjiangao/assistant-runtime';
      import { apply as startup, internals } from '@junjiangao/assistant-startup';
      import * as tg from '@junjiangao/channel-telegram/doctor';
      import * as wecom from '@junjiangao/channel-wecom/doctor';
      assert.deepEqual(tg.inject, ['assistantRuntime']);
      assert.deepEqual(wecom.inject, ['assistantRuntime']);
      const runtime = createAssistantRuntime({ args:['--doctor'], home:process.cwd(), env:{} });
      const disposers = [], services = new Map([['assistantRuntime', runtime]]), exits = [];
      const ctx = { get: name=>services.get(name), provide:(name,value)=>services.set(name,value),
        effect: factory=>{ const dispose=factory(); disposers.push(dispose); return dispose; },
        logger:{warn(){},info(){}} };
      services.set('appExit', code=>exits.push(code));
      internals.env={}; internals.stdout={write(){}}; internals.stderr={write: text=>{throw Error(text);}};
      tg.apply(ctx); wecom.apply(ctx);
      const report = await runtime.runDoctorChecks();
      assert.deepEqual(report.map(x=>x.id), ['channel.telegram','channel.wecom']);
      assert.equal(report.every(x=>x.ok && x.skipped),true);
      startup(ctx);
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(exits,[0]);
      for(const dispose of disposers) { dispose(); dispose(); }
      assert.deepEqual(await runtime.runDoctorChecks(),[]);
    `;
    // 子进程只看到临时 node_modules；不允许从工作区的 channel-core 偶然补齐依赖。
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('DSH_') && !key.startsWith('TELEGRAM_') && key !== 'NODE_PATH'));
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env, timeout: 10000, stdio: 'pipe' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
