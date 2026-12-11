// Embedded in the installed Rust CLI. Node is invoked with cleared environment and
// read access to the staged checkout only. Link static ESM, NEVER evaluate it.
// No Profile generation, package manager, platform adapter or DSH process.
import { readFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { SourceTextModule, SyntheticModule } from 'node:vm';

const root = realpathSync(process.argv[1]);
const files = new Map(), packages = new Map();
function inside(path) {
  const resolved = realpathSync(path);
  if (!resolved.startsWith(root + sep)) throw new Error('插件引用超出候选仓库');
  return resolved;
}
const read = path => readFileSync(inside(path), 'utf8');
function target(name) {
  const match = /^(@junjiangao\/[a-z0-9-]+)(?:\/(.+))?$/.exec(name);
  if (!match) throw new Error('不支持的候选插件依赖: ' + name);
  const [, pkg, sub] = match;
  const dir = join(root, 'packages', pkg.split('/')[1]);
  if (!packages.has(pkg)) packages.set(pkg, JSON.parse(read(join(dir, 'package.json'))));
  const manifest = packages.get(pkg);
  if (manifest.name !== pkg) throw new Error('候选包名与目录不符: ' + pkg);
  const entry = manifest.exports?.[sub ? './' + sub : '.'];
  if (typeof entry !== 'string') throw new Error('缺少候选包导出: ' + name);
  return inside(resolve(dir, entry));
}
async function load(name, parent) {
  if (name.startsWith('node:') && isBuiltin(name)) {
    if (!files.has(name)) {
      const namespace = await import(name); // platform export names only
      if (!files.has(name)) files.set(name, new SyntheticModule(Object.keys(namespace), () => {}));
    }
    return files.get(name);
  }
  const path = name.startsWith('./') || name.startsWith('../')
    ? inside(resolve(dirname(parent.identifier), name)) : target(name);
  if (!files.has(path)) files.set(path, new SourceTextModule(read(path), { identifier: path }));
  return files.get(path);
}
try {
  const { slots } = JSON.parse(read(join(root, 'deploy/plugin-catalog.json')));
  if (!Array.isArray(slots) || !slots.length) throw new Error('助手插件清单为空');
  const entries = slots.map(row => 'import ' + JSON.stringify(row.name) + ';').join('\n');
  const graph = new SourceTextModule(entries);
  await graph.link(load);
  {
    const pkg = packages.get('@junjiangao/channel-core');
    const abi = pkg?.dshAssistant;
    if (abi?.gatewayWorkerProtocol !== 1 || typeof abi.gatewayWorkerEntry !== 'string')
      throw new Error('候选没有相同版本的共享网关 worker，请改用本地维护');
    const entry = inside(resolve(root, 'packages/channel-core', abi.gatewayWorkerEntry));
    const worker = files.get(entry);
    // Must actually be reachable from a catalog entry and declare the worker
    // factory. Reading export names after link does not evaluate any module.
    if (!worker || !Object.getOwnPropertyNames(worker.namespace).includes('createGatewayWorker'))
      throw new Error('候选插件没有链接共享网关 worker，拒绝切换为直连模式');
  }
  console.log('upgrade: 候选助手静态链接通过（' + slots.length + ' 个插件入口；未启动服务）');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
