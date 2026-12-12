// Offline local administration only. No keys or signing capability in this CLI.
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { deviceAdministration } from './device-proof.js';

function run() {
  const home = process.env.DSH_HOME;
  if (!home || !isAbsolute(home)) throw Error('请先用 DSH_HOME 指定实例绝对路径');
  const [command,...args] = process.argv.slice(2);
  const admin = deviceAdministration({home});
  if (command === 'init' && args.length === 1)
    return admin.initialize(readFileSync(args[0],'utf8'));
  if (command === 'begin' && args.length === 2) {
    const scope = JSON.parse(readFileSync(args[1],'utf8'));
    return admin.begin(scope,readFileSync(args[0],'utf8'));
  }
  if (command === 'approve' && args.length === 1)
    return admin.approve(args[0],readFileSync(0,'utf8').trim());
  if (command === 'list' && !args.length) return admin.list();
  if (command === 'revoke' && args.length === 1) {
    admin.revoke(args[0]);
    return {id:args[0],status:'revoked'};
  }
  throw Error('用法：device-admin.js init <issuer.pem> | begin <device.pem> <scope.json> | approve <id> < signature.txt | list | revoke <id>');
}

try {
  console.log(JSON.stringify(run(),null,2));
} catch (error) {
  console.error(error instanceof SyntaxError ? '无法读取配对范围 JSON' :
    error instanceof Error ? error.message : '设备管理失败');
  process.exitCode = 1;
}
