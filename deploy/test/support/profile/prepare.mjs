// All input is local: the already checked-out + patched DSH proof tree,
// its verified runtime dependencies and the test compiler. Never install
// a package or mutate the installed CLI.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [, , stage, dev, im] = process.argv
const build = join(stage, 'profile-build')
mkdirSync(build, { recursive: true })
const locations = [
  'packages/experimental/im-session-commands',
  'packages/experimental/client-ui-im-connector',
  'packages/experimental/im-connector-qq',
  'packages/experimental/im-connector-lark',
  'vendor/http',
  'vendor/im/adapter-qq',
]
const roots = {
  '@deepseek-ai/cordis-plugin-im-core': im,
  '@deepseek-ai/dsh-im-bundle': join(stage, 'packages/experimental/im-bundle'),
}
// Compile host-side files only. The strict compilation of the handover
// candidate is separate; this pass emits the remaining optional plugins.
writeFileSync(join(build, 'tsconfig.json'), JSON.stringify({
  compilerOptions: {
    target: 'ES2024', module: 'nodenext', moduleResolution: 'nodenext',
    noCheck: true, rewriteRelativeImportExtensions: true, allowImportingTsExtensions: true,
    rootDir: stage, outDir: build, types: [],
  },
  include: locations.map(dir => join(stage, dir, 'src/**/*.ts')),
}))
execFileSync(process.execPath, [join(dev, 'typescript/bin/tsc'), '-p', join(build, 'tsconfig.json')], { cwd: stage, stdio: 'inherit' })
function add(dir, lib) {
  const pkg = JSON.parse(readFileSync(join(stage, dir, 'package.json')))
  const root = join(build, dir)
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg))
  symlinkSync(lib, join(root, 'lib'), 'dir')
  roots[pkg.name] = root
}
for (const dir of locations) add(dir, join(build, dir, 'src'))
for (const id of ['im', 'im-connector']) add('packages/experimental/' + id, join(stage, 'build/experimental', id, 'src'))
const cli = JSON.parse(readFileSync(join(stage, 'node_modules/@deepseek-ai/dsh/package.json')))
assert.equal(cli.name, '@deepseek-ai/dsh')
assert.equal(cli.version, '0.3.0-rc.2')
writeFileSync(join(build, 'roots.json'), JSON.stringify(roots))
