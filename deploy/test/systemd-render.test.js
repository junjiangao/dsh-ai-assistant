import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {render, servicePath, upgradeUnits} from '../systemd/render.mjs';

test('无摘要的历史主单元能迁移，但保留对实际启动命令的校验',()=>{
  const home='/home/user/.dsh-assistant', cli='/home/user/.local/bin/dsh-assistant';
  const name='dsh-assistant.service';
  const template=join(import.meta.dirname,'../systemd/'+name+'.in');
  const upgrade=unit=>upgradeUnits({[name]:unit},home,cli,'/usr/bin/node','/usr/bin/pnpm')[name];
  for (const bin of ['/usr/bin/dsh','']) {
    const main=render(template,home+'/repo',bin,home,'/custom/config',
      '/usr/bin','/usr/bin','/usr/bin:/bin','',cli,'1').split('\n').slice(1).join('\n');
    for (const line of ['', '@UNGUARDED_WRITER_LIMITS@']) {
      const legacy=main.replace('Description=Personal AI Assistant\n',
        'Description=Personal AI Assistant\n'+line+'\n');
      assert.equal(legacy.split('\n')[35],line);
      const result=upgrade(legacy);
      assert.match(result,/^# dsh-assistant managed sha256=/u);
      assert.doesNotMatch(result,/@UNGUARDED_WRITER_LIMITS@/u);
      assert.throws(()=>upgrade(legacy.replace('ExecStart=', 'ExecStart=/custom/wrapper ')),/保留原件/u);
    }
  }
});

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
