// Invoked only in a disposable, environment-isolated child by verify-host.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { installed, request, checkAdmission } from './installed.mjs'

const { ctx, home, dispose } = await installed(process.cwd(), process.argv[2], false)
try {
  assert.deepEqual(ctx.imConnector.list(), [])
  assert.ok((await ctx.credentials.listRecords()).every(row => ['client-connection/browser-session', 'client-remote-connection/browser-session'].includes(row.key)))
  assert.equal(ctx.agents.releaseAgentAdmission(ctx.profileAdmission.token), true)
  const ns = 'agent-default-model'
  const key = 'OFFLINE_FIXTURE'
  const editing = ctx.settingsController.mutate(ns, [{ op: 'set', path: ['model'], value: 'fixture' }])
  assert.equal(ctx.agents.tryHoldAgentAdmission(), undefined)
  const changed = await editing
  assert.equal(changed.value.model, 'fixture')
  assert.equal(ctx.agentDefaultModel.currentSelection().model, 'fixture')
  const reset = await ctx.settingsController.replace(ns, { provider: 'mock', model: 'mock' }, changed.revision)
  assert.equal(reset.value.model, 'mock')
  const writing = ctx.credentialsController.set(key, 'fixture')
  assert.equal(ctx.agents.tryHoldAgentAdmission(), undefined)
  await writing
  assert.equal((await ctx.credentialsController.describe([key]))[key].configured, true)
  await ctx.credentialsController.unset(key)
  const second = ctx.agents.tryHoldAgentAdmission()
  assert.equal(typeof second, 'symbol')
  assert.equal(ctx.agents.releaseAgentAdmission(ctx.profileAdmission.token), false)
  await checkAdmission(ctx)
  assert.equal(ctx.agents.releaseAgentAdmission(second), true)
  const { sessionId } = await ctx.sessionController.create({ cwd: join(home, 'workspace') })
  assert.ok(ctx.agents.get(sessionId))
  const { id } = await ctx.schedule.remoteCreate(request)
  assert.equal((await ctx.schedule.list()).total, 1)
  await ctx.schedule.remoteEdit({ id, action: 'delete' })
  assert.equal((await ctx.schedule.list()).total, 0)
  assert.equal(typeof ctx.agents.tryHoldAgentAdmission(), 'symbol')
  await checkAdmission(ctx)
} finally {
  await dispose()
}
console.log('PASS: installed assistant profile, Web and Schedule admission')
