import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {render, servicePath, upgradeUnits} from '../systemd/render.mjs';

test('升级与安装共用模板，保留自定义 env 位置和稳定路径，补齐受管项',()=>{
  const home='/srv/assistant', cli='/opt/bin/dsh-assistant';
  const path=servicePath('/opt/node','/opt/pnpm',join(process.env.HOME,'.local/bin'),
    '/user/bin:/user/bin:/tmp/foo:/home/u/.codex/tmp/bin:/run/user/1/bin:.:relative','/opt/packages');
  assert.equal(path.split(':').filter(s=>s==='/user/bin').length,1);
  assert.doesNotMatch(path,/codex|tmp|run\/user|relative/u);
  const name='dsh-assistant.service';
  const main=render(join(import.meta.dirname,'../systemd/'+name+'.in'),home+'/repo','',home,
    '/custom/config','/opt/node','/opt/pnpm',path,'/opt/packages',cli,'1');
  const upgrade=files=>upgradeUnits(files,home,cli,'/opt/node/node','/opt/pnpm/pnpm');
  const next=upgrade({[name]:main,'dsh-assistant-reconcile.service':null,
    'dsh-assistant-reconcile-boot.service':null,'dsh-assistant.service.d/50-upgrade-gate.conf':null});
  assert.equal(next[name],main);
  assert.match(main,/EnvironmentFile=\/custom\/config\/env/u);
  assert.deepEqual(upgrade(next),next);
  for (const key of Object.keys(next)) {
    assert.throws(()=>upgrade({...next,[key]:next[key]+'# custom\n'}),/保留原件/u);
  }
  assert.throws(()=>upgradeUnits(next,'/other',cli,'/bin/node','/bin/pnpm'),/当前实例/u);
});
