// Staged by verify-host.mjs beside the pinned Connector tests, not a production plugin.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import z from '@deepseek-ai/schemastery'
import { h, Satori } from '@deepseek-ai/cordis-plugin-im-core'
import { FakeAdapter, createTextMode } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import { boot, cleanRoots } from '../../im/tests/support/sessions-harness.ts'
import { ImService } from '../../im/src/index.ts'
import { Config } from '../../im/src/config.ts'
import { ImMessageKey } from '../../im/src/api.ts'
import { ImConnector } from '../src/index.ts'

test('external Connector reaches held native IM; receipt is scoped and not a dispatch', async t => {
  const host = await boot({ withoutStart: true })
  t.after(async () => { await host.close(); await cleanRoots() })
  const { ctx } = host
  const handled = [], connections = []
  await ctx.plugin(Satori)
  await ctx.plugin(MemoryCredentials)
  ctx.provide('attachments', { saveImages: async () => [] })
  ctx.on('im/message', async ({ message }) => {
    handled.push(message.text)
    return { kind: 'ignored', reason: 'fixture' }
  })
  await ctx.plugin(ImService, Config({ startHeldForHandover: true, retryIntervalMs: 60_000 }))
  const token = ctx.im.holdDispatchForHandover()
  assert.equal(typeof token, 'symbol')
  await ctx.plugin(ImConnector)
  ctx.effect(() => ctx.imConnector.registerPlatform({
    id: 'fake', options: z.object({}), adapter: FakeAdapter, satoriId: appId => 'fake:' + appId,
    adapterConfig() { assert.fail('unexpected direct adapter') },
    externalTransport: {
      adapter: FakeAdapter,
      async configure(bot, options, signal) {
        signal.throwIfAborted()
        connections.push(bot.id)
        return { id: bot.satoriId, selfId: 'bot', modes: { text: createTextMode() } }
      },
      async check() { return { kind: 'ready' } },
    },
  }))
  const record = await ctx.imConnector.createExternal({
    platform: 'fake', label: 'Fixture', appId: 'app',
    access: { chats: ['room'], users: ['human'], writable: true },
  })
  assert.deepEqual(connections, [record.id])
  assert.deepEqual(await ctx.credentials.listRecords(), [])
  const bot = ctx.bots.find(entry => entry.id === record.satoriId)
  async function inbound(id, room) {
    const message = {
      id, chat: { id: room, type: 'group' }, sender: { id: 'human' }, content: h('message', h.text(id)),
      mentions: { self: true, all: false, users: [] }, time: Date.now(), raw: null,
    }
    await bot.receive(bot.session({ type: 'message', id: 'event-' + id, timestamp: message.time, message }))
  }
  await inbound('one', 'room')
  await inbound('filtered', 'other')
  await ctx.im.waitHeldDispatch(token)
  assert.equal(ctx.im.getReceivedEvent(bot.id, 'event-one').message, ImMessageKey(bot.id, 'one'))
  assert.equal(ctx.im.getReceivedEvent('another:bot', 'event-one'), undefined)
  const receipt = ctx.im.getReceivedEvent(bot.id, 'event-filtered')
  assert.equal(typeof receipt.receivedAt, 'number')
  assert.equal(receipt.message, undefined)
  assert.equal(ctx.im.history.get(ImMessageKey(bot.id, 'filtered')), undefined)
  assert.equal(ctx.im.status().pendingMessages, 1)
  assert.deepEqual(handled, [])
  await t.waitFor(() => assert.equal(ctx.im.releaseHeldDispatch(token), true))
  await t.waitFor(() => assert.deepEqual(handled, ['one']))
  assert.equal(host.model.requests.length, 0)
})
