// Copied by verify-host.mjs beside the compiled upstream tests. The Loader
// owns the core services by default. --profile-start also exercises runProfile.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { Satori } from '@deepseek-ai/cordis-plugin-im-core'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import ImService from '@deepseek-ai/dsh-im'
import ImConnector from '@deepseek-ai/dsh-im-connector'
import { ScriptedModel, insertions } from '../../im/tests/support/sessions-harness.js'

async function waitFor(operation) {
  const end = Date.now() + 5000
  while (!await operation()) {
    if (Date.now() >= end) throw Error('Native Profile component did not settle')
    await delay(10)
  }
}

export async function compose(directory, transport, seed = false, generation = 'seed', trial) {
  if (transport.module) {
    const { composeHost } = await import(transport.module)
    const app = await composeHost(directory, transport.stage, seed, generation)
    if (!seed) assert.ok(app.admission?.held && app.admission.connectorHeld)
    const model = new ScriptedModel()
    model.reply = app.reply
    model.resolveModel = async (provider, id) => ({ provider, id, name: id, context: { contextWindow: 128_000 } })
    app.ctx.llm.registerAdapter(['mock'], model)
    return { ...app, model }
  }
  assert.equal(directory, process.cwd())
  assert.equal(process.env.HOME, directory)
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(directory).href + '/'
  await ctx.plugin(Loader)
  const model = new ScriptedModel()
  const plugins = {
    LlmRuntime, SessionStore, PersistedSessionDataService, SessionProjectionRegistry,
    SystemPrompt, ToolRuntime, NativeToolRegistry, AgentRegistry, JsonlSessionPersistence,
    AgentLoop, AgentPresetRegistry, AgentPreset, Storage, StorageJson, StorageDomain,
    LocalAttachments, LocalCredentials, Satori, ImService, ImConnector,
  }
  const config = {
    JsonlSessionPersistence: { root: join(directory, 'sessions'), compression: 'none' },
    AgentPresetRegistry: { default: 'fixture' }, AgentPreset: { id: 'fixture', plugins: [] },
    StorageJson: { root: join(directory, 'stores') }, StorageDomain: { backend: 'json' },
    LocalAttachments: { dshHome: directory }, LocalCredentials: { dshHome: directory, watch: false },
    ImService: { startHeldForHandover: true, retryIntervalMs: 60_000 },
    ImConnector: { startHeldForHandover: !seed },
  }
  const entries = []
  Object.assign(ctx.loader.builtins, plugins)
  for (const id of Object.keys(plugins)) {
    entries.push(await ctx.loader.create({ name: 'cordis:' + id, config: config[id] ?? {} }))
  }
  await ctx.loader.await()
  ctx.llm.registerAdapter(['mock'], model)
  assert.equal(ctx.imConnector.isConfigurationHeld(), !seed)
  const { registerNativePlatform, z } = await import(transport)
  let client
  const platform = ctx.plugin({ name: 'fixture-platform', inject: ['imConnector'], apply(child) {
    registerNativePlatform(child, {
      platform: trial?.platform ?? 'telegram', options: z.object({}), build() { assert.fail('no direct login') },
      externalBuild(hooks) {
        assert.equal(hooks.secret, undefined)
        if (trial?.build) return trial.build(hooks)
        return {
          async start() { client = hooks },
          async stop() { client = undefined },
          async send() { assert.fail('no external publication') },
        }
      },
    })
  } })
  await platform.await()
  await delay(0) // IM marks Loader composition readiness on its next macrotask.
  return {
    ctx, model, client: () => client,
    async dispose() {
      // Keep an independent reader across teardown. The native JSONL
      // tracker must close it; a missing service alone is not proof.
      const json = ctx.storage.backend.get('json')
      const [record] = ctx.im.sessions.list()
      const reader = record && await ctx.sessionPersistence.open(record.sessionId, 'read')
      if (reader) assert.ok((await reader.read()).events.length)
      await platform.dispose()
      assert.equal(client, undefined)
      // Reverse dependency order, not a concurrent ctx.fiber.dispose().
      for (const id of entries.reverse()) {
        const fiber = ctx.loader.resolve(id).fiber
        assert.ok(fiber)
        await fiber.dispose()
      }
      for (const name of ['imConnector', 'im', 'storageDomain', 'storage', 'sessionPersistence']) {
        assert.equal(ctx.get(name), undefined)
      }
      if (reader) await assert.rejects(reader.read(), { name: 'SessionHandleClosedError', sessionId: record.sessionId })
      await assert.rejects(json.kv.open({ name: 'fixture', version: 1, tables: [] }), { name: 'StorageError', code: 'closed' })
      await ctx.fiber.dispose()
    },
  }
}

// A one-off offline configuration before the supervisor begins. Each
// supervised process subsequently reads the same native Connector record.
export async function seed(transport) {
  const { ctx, dispose } = await compose(process.cwd(), transport, true)
  try {
    const record = await ctx.imConnector.createExternal({
      platform: 'telegram', label: 'Fixture', appId: '1',
      access: { chats: ['room'], users: ['human'], writable: true, dispatch: {
        ...(transport.module ? { agentPreset: 'standard', output: 'assistant-final' } : { agentPreset: 'fixture' }),
        cwd: process.cwd(), provider: 'mock', model: 'mock',
      } },
    })
    assert.ok((await ctx.credentials.listRecords()).every(row => transport.module &&
      ['client-connection/browser-session', 'client-remote-connection/browser-session'].includes(row.key)))
    return { bot: record.satoriId, source: 'im-connector:' + record.id, revision: 'fixture' }
  } finally { await dispose() }
}

export async function boot({ mode, directory, generation }, transport, identity) {
  const { ctx, model, client, dispose, receive, confirmed, checkAdmission, admission } = await compose(directory, transport, false, generation)
  const isolated = mode === 'prepare'
  assert.equal(process.connected === true, !isolated)
  let agent, dispatch, connector, opened = false
  function fence() {
    if (admission) return admission.fence()
    connector = ctx.imConnector.tryHoldConfiguration()
    dispatch = ctx.im.holdDispatchForHandover()
    agent = ctx.agents.tryHoldAgentAdmission()
    for (const token of [agent, dispatch, connector]) assert.equal(typeof token, 'symbol')
    assert.equal(ctx.imConnector.isConfigurationHeld(connector), true)
    return true
  }
  async function settle() {
    await checkAdmission?.()
    if (admission) return admission.settle()
    return ctx.imConnector.isConfigurationHeld(connector) &&
      await ctx.im.waitHeldDispatch(dispatch) && ctx.im.trySealHeldImWork(dispatch)
  }
  async function history() {
    const rows = ctx.im.sessions.list()
    if (!rows.length) return { inputs: [] }
    assert.equal(rows.length, 1)
    if (transport.module) assert.equal(rows[0].owner, 'assistant-native-im')
    const { sessionId } = rows[0]
    const log = await insertions({ ctx }, sessionId)
    const inputs = log.map(message => {
      const text = message.content.map(block => block.text).join('')
      return ['before-transfer', 'during-transfer'].find(value => text.includes(value))
    })
    for (const id of inputs) {
      assert.ok(id)
      const key = 'telegram:1|' + id
      assert.equal(ctx.im.getReceivedEvent('telegram:1', 'event:' + id).message, key)
      assert.equal(ctx.im.history.get(key).text, id)
    }
    return { sessionId, inputs }
  }
  if (transport.module) assert.equal(await admission.settle(), true)
  else fence()
  const rows = ctx.imConnector.list()
  assert.equal(rows.length, isolated ? 0 : 1)
  if (!isolated) {
    const [{ id }] = rows
    await waitFor(() => client() && ctx.imConnector.state(id).kind === 'running')
    // Test-only physical platform on inherited IPC. Only the ACK after
    // registerNativePlatform -> Satori -> native durable IM may clear staging.
    process.on('message', async ({ operation, frame }) => {
      if (operation === 'online') {
        client().status('online')
        return process.send(true)
      }
      if (operation === 'history') {
        assert.equal(model.requests.length, 0)
        assert.equal(admission ? admission.connectorHeld : ctx.imConnector.isConfigurationHeld(connector), true)
        return process.send(await history())
      }
      assert.equal(operation, 'accept')
      assert.equal(ctx.imConnector.isConfigurationHeld(), false)
      if (receive) await receive(frame)
      else await client().emit(frame)
      const receipt = ctx.im.getReceivedEvent(client().bot, frame.eventId)
      assert.equal(receipt.message, client().bot + '|' + frame.id)
      process.send({ source: client().source, bot: client().bot, eventId: frame.eventId })
      await waitFor(() => model.requests.length === 1 && ctx.im.status().pendingDeliveries === 0)
      const [running] = ctx.agents.list()
      await running.whenIdle()
      if (confirmed) await waitFor(() => confirmed(running.session.id))
      assert.equal(await ctx.sessions.flush(running.session), true)
      assert.match(model.promptText(0), /before-transfer/u)
      if (generation !== 'old') {
        assert.match(model.promptText(0), /during-transfer/u)
        if (transport.module) assert.match(model.promptText(0), /first-response/u)
      }
      process.send({ turn: await history() })
    })
  }
  return {
    ...identity, ctx, barrier: true, externalTransport: true,
    revision: id => rows[0]?.id === id ? 'fixture' : undefined,
    get held() { return admission ? admission.held : Boolean(agent && dispatch) },
    get connectorHeld() {
      if (admission) return admission.connectorHeld
      return connector === undefined ? ctx.imConnector.isConfigurationHeld() : ctx.imConnector.isConfigurationHeld(connector)
    },
    async probe() { return isolated && model.requests.length === 0 && await settle() },
    fence, settle,
    async open() {
      if (admission) {
        opened = admission.open()
        return opened
      }
      assert.equal(ctx.agents.releaseAgentAdmission(agent), true)
      assert.equal(ctx.imConnector.releaseConfiguration(connector), true)
      assert.equal(ctx.im.releaseHeldDispatch(dispatch), true)
      agent = dispatch = connector = undefined
      opened = true
      return true
    },
    async close() {
      assert.equal(await settle(), true)
      assert.equal(model.requests.length, opened ? 1 : 0)
      await dispose(opened)
      return true
    },
  }
}
