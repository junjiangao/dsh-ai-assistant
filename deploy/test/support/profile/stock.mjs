// Separate child, no candidate alias hooks. Mount the released registry with
// its actual dependencies, without opening a Profile, store, server or account.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { holdNativeHostBeforeStartup } from '../../../native-host-admission.mjs'

const fromRelease = name => import(pathToFileURL(join(process.argv[2], '@deepseek-ai', name, 'lib/index.js')).href)
const { Context } = await fromRelease('cordis')
const ctx = new Context()
try {
  for (const name of ['dsh-session-data-persisted', 'dsh-session-projection', 'dsh-agent']) {
    await ctx.plugin((await fromRelease(name)).default)
  }
  assert.deepEqual(ctx.agents.list(), [])
  assert.equal(ctx.agents.tryHoldAgentAdmission, undefined)
  assert.throws(() => holdNativeHostBeforeStartup(ctx), { message: 'native host admission unavailable' })
  assert.equal(ctx.get('profileAdmission'), undefined)
} finally {
  await ctx.fiber.dispose()
}
console.log('PASS: stock RC2 AgentRegistry cannot claim native host admission')
