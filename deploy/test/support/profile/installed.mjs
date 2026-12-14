// Private worker of the offline Profile proof. Only fresh, disposable
// DSH_HOME trees are accepted. Do not call against a user's DSH installation.
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { requireNativeHostHandover } from '../../../native-host-admission.mjs'
import { normalizeProfileBundles } from '../../../profile-bundles.mjs'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))
const url = path => pathToFileURL(path).href
const read = path => JSON.parse(readFileSync(path, 'utf8'))

function install(directory, stage) {
  const home = join(directory, 'profile-home')
  const profile = join(home, 'profiles/assistant')
  const modules = join(profile, 'node_modules')
  const roots = read(join(stage, 'profile-build/roots.json'))
  Object.assign(process.env, {
    DSH_HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
    XDG_RUNTIME_DIR: join(home, 'run'), DSH_TELEMETRY_DISABLED: '1', DSH_ASSISTANT_WATCHDOG: '0',
    DSH_ASSISTANT_WEB_PORT: '0', CI: '1',
  })
  const marker = join(home, '.assistant-offline-profile')
  if (existsSync(home)) assert.equal(readFileSync(marker, 'utf8'), stage)
  if (!existsSync(modules)) {
    mkdirSync(join(modules, '@deepseek-ai'), { recursive: true })
    writeFileSync(marker, stage, { flag: 'wx' })
    const manifest = normalizeProfileBundles({ name: 'assistant-handover-test', private: true }, {
      flavor: 'full', repo, protocol: 'link',
    })
    writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest))
    for (const [name, path] of Object.entries(roots)) {
      symlinkSync(path, join(modules, name), 'dir')
    }
    const deps = new Set(['@junjiangao/assistant-core-bundle', '@junjiangao/assistant-bundle'])
    for (const name of deps) {
      const source = join(repo, 'packages', name.slice(name.indexOf('/') + 1))
      const target = join(modules, name)
      const pkg = read(join(source, 'package.json'))
      assert.equal(pkg.name, name)
      mkdirSync(target, { recursive: true })
      for (const file of ['package.json', 'src', 'client.js', 'generated', 'cordis.patch.yml']) {
        if (existsSync(join(source, file))) cpSync(join(source, file), join(target, file), { recursive: true })
      }
      for (const dep of Object.keys(pkg.dependencies ?? {})) if (dep.startsWith('@junjiangao/')) deps.add(dep)
    }
  }
  const overlay = [
    { insert: [{ id: 'fixture-admission', name: new URL('./admission.mjs', import.meta.url).href }] },
    { id: 'schedule', inject: ['assistantStartup', 'profileAdmission'] },
    { id: 'webserver', inject: ['webStartup', 'profileAdmission'] },
    { id: 'session-controller', inject: ['profileAdmission'] },
    { id: 'settings-controller', inject: ['profileAdmission'] },
    { id: 'hmr', disabled: true }, { id: 'client-hmr', disabled: true },
    { id: 'im-markdown', disabled: true },
    { id: 'credentials', config: { watch: false } },
    { id: 'web-runtime', config: { openBrowser: false, printUrl: false, surfaceContext: true } },
    { id: 'im', config: { startHeldForHandover: true, retryIntervalMs: 60_000 } },
    { id: 'im-connector', config: { startHeldForHandover: true } },
    { id: 'agent-default-model', config: { provider: 'mock', model: 'mock' } },
  ]
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(overlay))
  return { roots, home, modules }
}

export async function installed(directory, stage, seed, prepare) {
  // RC2 Web ships a native Computer Use group; this fixture checks the
  // unmodified Linux defaults, never starts a desktop-specific provider.
  assert.equal(process.platform, 'linux', 'This offline Profile proof is Linux-only')
  assert.equal(directory, process.cwd())
  assert.equal(directory, process.env.HOME)
  assert.equal(directory, process.env.TMPDIR)
  const { roots, home, modules } = install(directory, stage)
  const runtime = realpathSync(join(stage, 'node_modules/@deepseek-ai'))
  // No outbound sockets, including boot-time background integrations.
  let attempts = 0
  globalThis.profileUnexpectedIO = () => { attempts++; throw Error('offline profile') }
  Socket.prototype.connect = globalThis.profileUnexpectedIO
  globalThis.fetch = async () => globalThis.profileUnexpectedIO()
  const routes = new Map([
    ['@deepseek-ai/cordis-fetch-file', 'fixture:fetch-file'],
    ['@deepseek-ai/cordis-plugin-im-adapter-lark', 'fixture:lark'],
    ['@deepseek-ai/satori-element', url(join(dirname(roots['@deepseek-ai/cordis-plugin-im-core']), 'satori-element/lib/index.js'))],
    ['@deepseek-ai/cordis-plugin-im-adapter-qq', url(join(roots['@deepseek-ai/cordis-plugin-im-adapter-qq'], 'lib/index.js'))],
  ])
  for (const [name, path] of Object.entries(roots)) {
    if (!['@deepseek-ai/cordis-plugin-im-core', '@deepseek-ai/dsh-im-bundle',
      '@deepseek-ai/dsh-im', '@deepseek-ai/dsh-im-connector'].includes(name)) routes.set(name, url(join(path, 'lib/index.js')))
  }
  registerHooks({
    resolve(name, context, next) {
      if (!routes.has(name)) return next(name, context)
      return { shortCircuit: true, url: routes.get(name) }
    },
    load(name, context, next) {
      if (name === 'fixture:lark' || name === 'fixture:fetch-file') return { shortCircuit: true, format: 'module', source: `
        export const AccessToken = class { constructor() { globalThis.profileUnexpectedIO() } }
        export const LarkApiError = class extends Error {}, resolveBaseUrl = globalThis.profileUnexpectedIO
        export default function disabled() { globalThis.profileUnexpectedIO() }
      ` }
      return next(name, context)
    },
  })
  await prepare?.()
  const { runProfile } = await import(url(join(runtime, 'dsh/lib/profile-boot.js')))
  const { loadLayeredEnv } = await import(url(join(runtime, 'dsh-app-boot/lib/index.js')))
  const { ctx } = await runProfile({
    profile: 'assistant', environment: loadLayeredEnv('dsh'), args: [], patchFiles: [],
  })
  // Browser signers and journal initialization use modifyRecord even for reads. At this
  // point native startup must have finished; a still-busy provider cannot attest readiness.
  await delay(0) // IM publishes Loader composition readiness on its next macrotask.
  const admission = requireNativeHostHandover(ctx)
  assert.equal(admission.held, true)
  assert.equal(admission.connectorHeld, true)
  assert.throws(() => requireNativeHostHandover(ctx), { message: 'native host admission unavailable' })
  assert.equal(ctx.get('hmr'), undefined)
  assert.equal(ctx.webServer.host, '127.0.0.1')
  assert.ok(ctx.webServer.port > 0)
  assert.equal(ctx.webApp.getAdvertisedUrl(), ctx.webServer.getOrigin())
  assert.equal(ctx.imConnector.isConfigurationHeld(), true)
  assert.deepEqual(ctx.imConnector.platforms().sort(), ['discord', 'lark', 'qq', 'telegram', 'wecom'])
  for (const key of ['profileAdmission', 'agentPresets', 'schedule', 'sessionController', 'im', 'imConnectorController',
    'credentialsController', 'settingsController', 'modelController', 'assistantRuntime', 'assistantStartup',
    'assistantRoles', 'assistantNativeIm', 'assistantMemory', 'assistantTasks',
    'assistantTelegram', 'assistantWecom', 'assistantDiscord']) assert.ok(ctx.get(key), key)
  assert.deepEqual(ctx.profileContext.startedBundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app',
    '@deepseek-ai/dsh-im-bundle', '@junjiangao/assistant-core-bundle', '@junjiangao/assistant-bundle'])
  const entries = [...ctx.loader.entries()]
  // Pinned Cordis 4.2.0 FiberState.ACTIVE. A configured row or a loaded
  // package alone does not imply the plugin is running.
  for (const id of ['webserver', 'web-runtime', 'schedule', 'session-controller', 'settings-controller',
    'credentials', 'config-editor', 'settings', 'assistant-runtime',
    'assistant-startup', 'assistant-model-fallback', 'assistant-roles', 'assistant-memory', 'assistant-native-im',
    'assistant-tasks', 'assistant-stt', 'assistant-im-provision', 'channel-telegram', 'channel-wecom', 'channel-discord',
    'im-http', 'im-core', 'im', 'im-session-commands', 'im-connector', 'im-connector-ui', 'im-connector-lark', 'im-connector-qq']) {
    const matching = entries.filter(e => e.options.id === id)
    assert.equal(matching.length, 1, id)
    const [entry] = matching
    assert.equal(entry.fiber?.state, 2, id)
    const name = entry.options.name
    if (name.startsWith('@junjiangao/')) {
      const root = name.split('/').slice(0, 2).join('/')
      assert.equal(realpathSync(ctx.pluginPackages.packageOf(name, entry.ctx.baseUrl).dir), join(modules, root))
    }
  }
  // The group itself runs. Without cuaEnabled, ComputerUseGroup filters out
  // the provider, native input, frame and animation rows before loading.
  const group = entries.find(e => e.options.id === 'cua-runtime')
  assert.equal(group?.options.name, '@deepseek-ai/dsh-cua/runtime-group')
  assert.equal(group.fiber?.state, 2)
  assert.equal(ctx.get('cuaEnabled'), undefined)
  for (const id of ['cua-provider-registry', 'cua-macos', 'cua-windows', 'frame-forwarding', 'app-cast', 'cua-animations']) {
    assert.equal(entries.some(e => e.options.id === id), false, id)
  }
  for (const id of ['ui-cua', 'hmr', 'client-hmr', 'im-markdown']) {
    assert.equal(entries.find(e => e.options.id === id)?.disabled, true)
    assert.equal(entries.find(e => e.options.id === id)?.fiber, undefined)
  }
  assert.equal(ctx.assistantStartup.mode, 'daemon')
  assert.equal(ctx.assistantRuntime.dshHome, home)
  assert.equal(ctx.profileAdmission.token, undefined)
  await checkAdmission(ctx)
  if (seed) {
    assert.deepEqual(ctx.imConnector.list(), [])
    assert.equal(await admission.settle(), true)
    assert.equal(admission.open(), true)
  }
  return { ctx, home, admission, async dispose() {
    await ctx.fiber.dispose()
    assert.equal(attempts, 0)
    assert.equal(existsSync(join(home, 'run/host.pid')), false)
  } }
}

export const request = { title: 'offline', prompt: 'offline', timing: { kind: 'after', after_seconds: 3600 }, target: { kind: 'new' } }
export async function checkAdmission(ctx) {
  assert.equal((await ctx.schedule.list()).total, 0)
  await assert.rejects(ctx.schedule.remoteCreate(request), { code: 'SOURCE_TASK_RECEIVER_UNAVAILABLE' })
  const held = { message: 'agent admission is held for handover' }
  await assert.rejects(ctx.sessionController.create({}), held)
  const key = 'OFFLINE_FIXTURE'
  const ns = 'agent-default-model'
  assert.equal((await ctx.credentialsController.describe([key]))[key].configured, false)
  const value = ctx.settingsController.describe().namespaces.find(row => row.ns === ns)
  assert.equal(value.value.model, 'mock')
  await assert.rejects(ctx.settingsController.update(ns, { model: 'held' }, value.revision),
    { ...held, code: 'settings/rejected' })
  await assert.rejects(ctx.credentialsController.set(key, 'fixture'), { ...held, code: 'credential/rejected' })
  await assert.rejects(ctx.modelController.initializeDefaultModel(), held)
  await assert.rejects(ctx.agentDefaultModel.saveSelection({ provider: 'mock', model: 'held' }), held)
  await assert.rejects(ctx.settings.update(ns, { model: 'held' }), held)
  await assert.rejects(ctx.credentials.set(key, 'fixture'), held)
  await assert.rejects(ctx.credentials.modifyRecord('fixture/held', async () => assert.fail('held record')), held)
  assert.equal((await ctx.schedule.list()).total, 0)
}
