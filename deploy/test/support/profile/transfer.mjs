// Only the test Telegram transport is injected. Keep the real platform
// plugin, options, renderer, resident receipt checks and native dispatcher.
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installed, checkAdmission } from './installed.mjs'

const url = path => pathToFileURL(path).href
export async function composeHost(directory, stage, seed, generation) {
  const modules = join(directory, 'profile-home/profiles/assistant/node_modules')
  const telegram = url(join(modules, '@junjiangao/channel-telegram/src/native.js'))
  const native = join(modules, '@junjiangao/assistant-native-im/src')
  let client
  const sent = []
  let residentBuild
  globalThis.fixtureTransport = hooks => {
    assert.equal(hooks.secret, undefined)
    const { source, bot } = hooks
    const account = { source, bot, revision: 'fixture' }
    return residentBuild({
      snapshot: () => ({ accounts: [account] }),
      attach(id, endpoint) {
        assert.equal(id, generation)
        assert.equal(client, undefined)
        client = { ...endpoint, source, bot }
        return {
          async stop() { client = undefined },
          async send(target, input) {
            const event = { generation, bot, source, room: target.chat.id, text: input.text }
            sent.push(event)
            appendFileSync(join(directory, 'published.jsonl'), JSON.stringify(event) + '\n')
            return [{ id: 'ack:' + input.text }]
          },
        }
      },
    }, generation, () => true)(hooks)
  }
  registerHooks({
    resolve(name, context, next) {
      if (name === '@junjiangao/assistant-native-im/transport' && context.parentURL === telegram) {
        return { shortCircuit: true, url: 'fixture:telegram' }
      }
      return next(name, context)
    },
    load(name, context, next) {
      if (name === 'fixture:telegram') return { shortCircuit: true, format: 'module', source: `
        import { z, registerNativePlatform as register } from ${JSON.stringify(url(join(native, 'transport.js')))}
        export { z }
        export function registerNativePlatform(ctx, options) {
          return register(ctx, { ...options, externalBuild: globalThis.fixtureTransport })
        }
      ` }
      return next(name, context)
    },
  })
  const { ctx, home, admission, dispose } = await installed(directory, stage, seed, async () => {
    residentBuild = (await import(url(join(native, 'resident-ingress.js')))).residentBuild
  })
  const reply = generation === 'old' ? 'first-response' : 'second-response'
  const receipts = join(home, 'run/native-im-final-receipts.json')
  if (generation === 'readback') {
    const rows = JSON.parse(readFileSync(receipts, 'utf8'))
    const [session] = ctx.im.sessions.list()
    assert.equal(rows.length, 2)
    for (const row of rows) {
      assert.equal(row.sessionId, session.sessionId)
      assert.equal(row.parts.length, 1)
      assert.equal(row.parts[0].attempt, 0)
      assert.equal(row.parts[0].status, 'confirmed')
    }
    assert.deepEqual(rows.map(row => row.origin.key).sort(), ['telegram:1|before-transfer', 'telegram:1|during-transfer'])
  }
  return {
    ctx, reply, admission, client: () => client,
    checkAdmission: () => checkAdmission(ctx),
    async receive(frame) {
      assert.equal(client.ready(), true)
      const result = await client.accept(frame)
      assert.deepEqual(result, { source: client.source, bot: client.bot, eventId: frame.eventId })
    },
    confirmed(id) {
      if (!existsSync(receipts)) return false
      const rows = JSON.parse(readFileSync(receipts, 'utf8'))
      return rows.some(row => row.sessionId === id && row.origin.key === client.bot + '|' +
        (generation === 'old' ? 'before-transfer' : 'during-transfer') &&
        row.parts.length === 1 && row.parts[0].status === 'confirmed')
    },
    async dispose(opened) {
      const json = ctx.storage.backend.get('json')
      const [session] = ctx.im.sessions.list()
      const reader = session && await ctx.sessionPersistence.open(session.sessionId, 'read')
      if (reader) assert.ok((await reader.read()).events.length)
      await dispose()
      if (reader) await assert.rejects(reader.read(), { name: 'SessionHandleClosedError', sessionId: session.sessionId })
      await assert.rejects(json.kv.open({ name: 'fixture', version: 1, tables: [] }), { name: 'StorageError', code: 'closed' })
      assert.equal(client, undefined)
      assert.deepEqual(sent.map(row => row.text), opened ? [reply] : [])
    },
  }
}
