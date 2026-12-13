import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

it('仅安装 runtime 和 startup 时离线 doctor 可以独立运行', () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-isolated-'));
  try {
    const packages = new URL('../../', import.meta.url);
    const scope = join(root, 'node_modules', '@junjiangao');
    mkdirSync(scope, { recursive: true });
    for (const name of ['assistant-runtime', 'assistant-startup']) {
      const target = join(scope, name);
      mkdirSync(target);
      cpSync(new URL(`${name}/package.json`, packages), join(target, 'package.json'));
      cpSync(new URL(`${name}/src`, packages), join(target, 'src'), { recursive: true });
    }
    const script = `
      import assert from 'node:assert/strict';
      import { createAssistantRuntime } from '@junjiangao/assistant-runtime';
      import { apply as startup, internals } from '@junjiangao/assistant-startup';
      const runtime = createAssistantRuntime({ args:['--doctor'], home:process.cwd(), env:{} });
      const disposers = [], services = new Map([['assistantRuntime', runtime]]), exits = [];
      const ctx = { get: name=>services.get(name), provide:(name,value)=>services.set(name,value),
        effect: factory=>{ const dispose=factory(); disposers.push(dispose); return dispose; },
        logger:{warn(){},info(){}} };
      services.set('appExit', code=>exits.push(code));
      internals.env={}; internals.stdout={write(){}}; internals.stderr={write: text=>{throw Error(text);}};
      const unregister = runtime.registerDoctorCheck({
        id: 'network', label: '外部平台', network: true,
        run() { throw new Error('离线 doctor 不应调用网络探针'); }
      });
      startup(ctx);
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(exits,[0]);
      unregister();
      for(const dispose of disposers) { dispose(); dispose(); }
      assert.deepEqual(await runtime.runDoctorChecks(),[]);
    `;
    // 子进程只看到临时 node_modules；不允许从工作区补齐平台依赖。
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('DSH_') && key !== 'NODE_PATH'));
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env, timeout: 10000, stdio: 'pipe' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
