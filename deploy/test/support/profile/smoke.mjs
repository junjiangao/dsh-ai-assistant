// Invoked only in a disposable, environment-isolated child by verify-host.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { installed, request, checkAdmission } from './installed.mjs'

const { ctx, home, admission, dispose } = await installed(process.cwd(), process.argv[2], false)
try {
  assert.deepEqual(ctx.imConnector.list(), [])
  assert.ok((await ctx.credentials.listRecords()).every(row => ['client-connection/browser-session', 'client-remote-connection/browser-session'].includes(row.key)))
  assert.equal(await admission.settle(), true)
  assert.equal(admission.open(), true)
  assert.equal(admission.held, false)
  assert.equal(admission.connectorHeld, false)
  assert.equal(ctx.im.isDispatchHeld(), false)
  assert.throws(() => admission.open(), { message: 'native host admission unavailable' })
  // A hold by another native caller cannot be mistaken for this owner's
  // open state or claimed by a second call to open().
  const other = ctx.imConnector.tryHoldConfiguration()
  assert.equal(typeof other, 'symbol')
  assert.throws(() => admission.held, { message: 'native host admission unavailable' })
  assert.throws(() => admission.open(), { message: 'native host admission unavailable' })
  assert.equal(ctx.imConnector.isConfigurationHeld(other), true)
  assert.equal(ctx.imConnector.releaseConfiguration(other), true)
  assert.equal(admission.held, false)
  const ns = 'agent-default-model'
  const key = 'OFFLINE_FIXTURE'
  const editing = ctx.settingsController.mutate(ns, [{ op: 'set', path: ['model'], value: 'fixture' }])
  assert.equal(admission.fence(), false)
  assert.equal(admission.held, false)
  const changed = await editing
  assert.equal(changed.value.model, 'fixture')
  assert.equal(ctx.agentDefaultModel.currentSelection().model, 'fixture')
  const reset = await ctx.settingsController.replace(ns, { provider: 'mock', model: 'mock' }, changed.revision)
  assert.equal(reset.value.model, 'mock')
  const writing = ctx.credentialsController.set(key, 'fixture')
  assert.equal(admission.fence(), false)
  assert.equal(admission.held, false)
  await writing
  assert.equal((await ctx.credentialsController.describe([key]))[key].configured, true)
  await ctx.credentialsController.unset(key)
  assert.equal(admission.fence(), true)
  assert.equal(admission.held, true)
  assert.equal(admission.connectorHeld, true)
  assert.equal(ctx.im.isDispatchHeld(), true)
  await checkAdmission(ctx)
  assert.equal(await admission.settle(), true)
  assert.equal(admission.open(), true)
  const { sessionId } = await ctx.sessionController.create({ cwd: join(home, 'workspace') })
  assert.ok(ctx.agents.get(sessionId))
  const { id } = await ctx.schedule.remoteCreate(request)
  assert.equal((await ctx.schedule.list()).total, 1)
  await ctx.schedule.remoteEdit({ id, action: 'delete' })
  assert.equal((await ctx.schedule.list()).total, 0)
  assert.equal(admission.fence(), true)
  assert.equal(await admission.settle(), true)
  await checkAdmission(ctx)
} finally {
  await dispose()
}
console.log('PASS: installed assistant profile, Web and Schedule admission')
