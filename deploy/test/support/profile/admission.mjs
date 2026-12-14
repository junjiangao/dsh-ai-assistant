// Test-only assembly ordering: hold before either entry can be used.
// IM and Connector also start held in the profile overlay.
import assert from 'node:assert/strict'
export const inject = ['agents']
export function apply(ctx) {
  assert.equal(ctx.get('webServer'), undefined)
  assert.equal(ctx.get('schedule'), undefined)
  assert.equal(ctx.get('sessionController'), undefined)
  assert.equal(ctx.get('settingsController'), undefined)
  const token = ctx.agents.tryHoldAgentAdmission()
  assert.equal(typeof token, 'symbol')
  ctx.provide('profileAdmission', { token })
}
