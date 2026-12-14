// Offline only. Read the pinned Git objects and stage the candidates in a disposable tree.
// Neither an installed Profile nor the supplied checkout is a patch destination.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const pin = '3c8592f5417a5cb74e52832ac656260f3a3b58ee'
const patches = [
  'connector-external', 'im-ingress-receipt', 'im-adopt-root', 'handover-admission',
  'schedule-admission', 'web-write-admission', 'handover-output-quiescence', 'connector-freeze', 'settings-admission',
  // Also pin the opt-in Lark source, without registering a resident platform in the default Profile.
  'lark-resident',
]
const priorTree = '76d51282c39a49e450bcf3a26eca241616003b86'
const readback = '3c8592f-host-admission-readback.patch'
const expectedTree = '44011fd65207653c5ffc180c3c8fe26022aeb012'
const stringOption = { type: 'string' }
const { values: options } = parseArgs({
  options: { source: stringOption, runtime: stringOption, dev: stringOption, im: stringOption, mime: stringOption,
    'qq-resident': { type: 'boolean' }, 'profile-start': { type: 'boolean' }, 'profile-rust': stringOption, 'apply-only': { type: 'boolean' } },
})
const profile = options['profile-start'] || options['profile-rust'] || options['qq-resident']
assert(!(profile && options['apply-only']), 'Profile tests require compilation')
assert(options.source, 'Pass --source <local DSH checkout> (see README.md)')
const source = realpathSync(options.source)
// Ignore inherited Git work trees/indexes and never fetch promised objects.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
Object.assign(gitEnv, { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' })
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()
}
assert.equal(git(source, 'rev-parse', '--verify', 'HEAD'), pin, 'Wrong DSH checkout')
const objects = git(source, 'rev-parse', '--path-format=absolute', '--git-path', 'objects')
const dir = mkdtempSync(join(tmpdir(), 'assistant-rc-proof-'))
try {
  git(dir, 'init', '-q', '--template=', '--object-format=sha1')
  gitEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects
  git(dir, 'read-tree', '--reset', '-u', pin)
  const files = [...patches.map(name => 'bb6cdc3-' + name + '.patch'), readback]
  for (const file of files) {
    if (file === readback) assert.equal(git(dir, 'write-tree'), priorTree, 'Unexpected original ten-patch tree')
    const patch = join(import.meta.dirname, file)
    git(dir, 'apply', '--check', '--index', patch)
    git(dir, 'apply', '--index', patch)
  }
  git(dir, 'diff', '--cached', '--check', pin)
  const tree = git(dir, 'write-tree')
  assert.equal(tree, expectedTree, 'Unexpected candidate tree; inspect source and patch changes')
  console.log('DSH', pin, '+', files.length, 'patches:', tree)
  if (!options['apply-only']) compileAndTest()
} finally {
  rmSync(dir, { recursive: true, force: true })
}

function compileAndTest() {
  const runtime = realpathSync(options.runtime ?? join(source, 'node_modules'))
  const dev = realpathSync(options.dev ?? resolve(import.meta.dirname, '../../../node_modules'))
  const im = realpathSync(options.im ?? join(runtime, '@deepseek-ai/cordis-plugin-im-core'))
  const mime = realpathSync(options.mime ?? join(runtime, '@types/mime-types'))
  function check(root, name, version) {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    assert.equal(pkg.name, name, 'Unexpected package at ' + root)
    assert.equal(pkg.version, version, name + ': expected ' + version)
  }
  check(join(dev, 'typescript'), 'typescript', '5.9.3')
  check(join(dev, '@types/node'), '@types/node', '24.19.2')
  check(mime, '@types/mime-types', '3.0.1')
  check(im, '@deepseek-ai/cordis-plugin-im-core', '5.0.1')
  if (options['profile-start']) {
    assert.equal(process.platform, 'linux', 'Installed Profile smoke targets the Linux defaults')
    for (const name of ['@deepseek-ai/dsh', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-cua']) {
      check(join(runtime, name), name, '0.3.0-rc.2')
    }
  }
  if (profile) {
    check(join(runtime, '@deepseek-ai/schemastery'), '@deepseek-ai/schemastery', '3.20.0')
    check(join(runtime, '@deepseek-ai/cordis-plugin-loader'), '@deepseek-ai/cordis-plugin-loader', '1.2.0')
    for (const dep of ['storage-json', 'attachment-local', 'credentials-local', 'agent-preset-registry', 'agent-preset',
      'storage', 'session-data-persisted', 'session-projection', 'tools', 'system-prompt', 'tool-registry-native']) {
      const name = '@deepseek-ai/dsh-' + dep
      check(join(runtime, name), name, '0.3.0-rc.2')
    }
  }
  check(join(runtime, '@deepseek-ai/cordis'), '@deepseek-ai/cordis', '4.2.0')
  for (const dep of ['llm', 'session-store', 'storage-domain', 'session-persistence-jsonl', 'typert-protocol']) {
    const name = '@deepseek-ai/dsh-' + dep
    check(join(runtime, name), name, '0.3.0-rc.2')
  }
  symlinkSync(runtime, join(dir, 'node_modules'), 'dir')
  const modules = {
    agent: 'core/agent', 'agent-loop': 'core/agent-loop', im: 'experimental/im',
    'im-connector': 'experimental/im-connector', schedule: 'schedule/schedule',
    'api-session-controller': 'api/session-controller', credentials: 'credentials/credentials',
    'api-settings-controller': 'api/settings-controller', 'credentials-local': 'credentials/credentials-local',
    'agent-default-model': 'core/agent-default-model', settings: 'settings/settings', 'config-editor': 'boot/config-editor',
  }
  const tests = [
    'experimental/im/tests/adopt-root.test.mjs',
    'experimental/im/tests/agent-admission-handover.test.mjs',
    'experimental/im/tests/im-dispatch-handover.test.mjs',
    'schedule/schedule/tests/handover.test.mjs',
    'api/session-controller/tests/web-write-admission.test.mjs',
    'api/settings-controller/tests/settings-admission.test.mjs',
    'experimental/im-connector/tests/configuration-handover.test.mjs',
    'experimental/im-connector/tests/combined-host.mjs',
  ]
  copyFileSync(join(import.meta.dirname, 'combined-host.mjs'), join(dir, 'packages', tests.at(-1)))
  const paths = {
    '@deepseek-ai/cordis': [join(runtime, '@deepseek-ai/cordis/lib/types/index.d.ts')],
    '@deepseek-ai/cordis-plugin-im-core': [join(im, 'lib/types/index.d.ts')],
    '@deepseek-ai/cordis-plugin-im-core/testing': [join(im, 'lib/types/testing.d.ts')],
    'mime-types': [join(mime, 'index.d.ts')],
  }
  const aliases = {
    '@deepseek-ai/cordis-plugin-im-core': pathToFileURL(join(im, 'lib/index.js')).href,
    '@deepseek-ai/cordis-plugin-im-core/testing': pathToFileURL(join(im, 'lib/testing.js')).href,
  }
  if (profile) {
    // The Assistant transport lives outside the disposable DSH checkout.
    aliases['@deepseek-ai/schemastery'] = pathToFileURL(join(runtime, '@deepseek-ai/schemastery/lib/index.mjs')).href
  }
  for (const [key, location] of Object.entries(modules)) {
    const name = '@deepseek-ai/dsh-' + key
    paths[name] = ['./packages/' + location + '/src/index.ts']
    aliases[name] = pathToFileURL(join(dir, 'build', location, 'src/index.js')).href
  }
  // Let tsc transform the official decorators, TS extensions and const enums.
  // The tests and imports by package name must run that exact same emitted code.
  writeFileSync(join(dir, 'tsconfig.proof.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2024', module: 'nodenext', moduleResolution: 'nodenext', strict: true,
      exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, noEmitOnError: true,
      rewriteRelativeImportExtensions: true, allowImportingTsExtensions: true, allowJs: true,
      rootDir: 'packages', outDir: 'build', baseUrl: '.', paths, skipLibCheck: true,
      types: ['node'], typeRoots: [join(dev, '@types')],
    },
    files: [...Object.values(modules).map(location => location + '/src/index.ts'), ...tests]
      .map(file => 'packages/' + file),
  }))
  const run = args => execFileSync(process.execPath, args, { cwd: dir, stdio: 'inherit' })
  run([join(dev, 'typescript/bin/tsc'), '-p', 'tsconfig.proof.json'])
  writeFileSync(join(dir, 'resolve.mjs'), [
    "import { registerHooks } from 'node:module'",
    'const aliases = new Map(Object.entries(' + JSON.stringify(aliases) + '))',
    'registerHooks({ resolve(name, ctx, next) { return next(aliases.get(name) ?? name, ctx) } })',
  ].join('\n'))
  run(['--import', './resolve.mjs', '--test', '--test-timeout=15000', ...tests.map(file => 'build/' + file)])
  const fixtures = resolve(import.meta.dirname, '../../../deploy/test/support')
  if (options['profile-start']) {
    const scratch = join(dir, 'profile-smoke')
    mkdirSync(scratch, { mode: 0o700 })
    const stock = execFileSync(process.execPath, [join(fixtures, 'profile/stock.mjs'), runtime], {
      cwd: scratch, env: { HOME: scratch, TMPDIR: scratch }, encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(stock.trim(), 'PASS: stock RC2 AgentRegistry cannot claim native host admission')
    console.log(stock.trim())
    run([join(fixtures, 'profile/prepare.mjs'), dir, dev, im])
    const proof = execFileSync(process.execPath, ['--import', join(dir, 'resolve.mjs'),
      join(fixtures, 'profile/smoke.mjs'), dir], {
      cwd: scratch, env: { HOME: scratch, TMPDIR: scratch }, encoding: 'utf8', timeout: 30_000,
    })
    assert.equal(proof.trim(), 'PASS: installed assistant profile, Web and Schedule admission')
    console.log(proof.trim())
  }
  if (options['profile-rust'] || options['qq-resident']) {
    copyFileSync(join(fixtures, 'native-profile-host.mjs'), join(dir, 'build/experimental/im-connector/tests/native-profile-host.mjs'))
  }
  if (options['qq-resident']) {
    run([join(fixtures, 'verify-qq-resident.mjs'), '--source', source, '--runtime', runtime, '--host', dir])
  }
  if (options['profile-rust']) {
    const test = [join(fixtures, 'native-profile.mjs'), dir, realpathSync(options['profile-rust'])]
    run(test)
    if (options['profile-start']) run([...test, '--profile-start'])
  }
}
