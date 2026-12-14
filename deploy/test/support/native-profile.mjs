// Standalone: verify-host.mjs --profile-rust <candidate CLI> invokes this
// after checking and compiling the patched local Git tree. --profile-start
// adds an isolated installed Profile. No live accounts, model or HMR.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createResidentIngress } from '../../../packages/assistant-native-im/src/resident-ingress.js'
import { handover } from '../../native-handover.mjs'
import { createNativeSupervisor } from '../../native-supervisor.mjs'
import { openRustHandoverCheckpoint } from '../../rust-handover-checkpoint.mjs'

const [, , stage, binary] = process.argv
const pin = { dsh: '0.3.0-rc.2', build: 'c'.repeat(64) }
const from = { ...pin, generation: 'old', assistant: 'commit:' + 'a'.repeat(40) }
const to = { ...pin, generation: 'new', assistant: 'release:v1@sha256:' + 'b'.repeat(64) }
const installed = process.argv[4] === '--profile-start'
const transport = installed ? { module: new URL('./profile/transfer.mjs', import.meta.url).href, stage } : new URL('../../../packages/assistant-native-im/src/transport.js', import.meta.url).href
const prelude = [
  'import ' + JSON.stringify(pathToFileURL(join(stage, 'resolve.mjs')).href),
  'const host = await import(' + JSON.stringify(pathToFileURL(join(stage, 'build/experimental/im-connector/tests/native-profile-host.mjs')).href) + ')',
  'const transport = ' + JSON.stringify(transport),
].join('\n') + '\n'

function artifacts(root) {
  // Separate synthetic identities, same host source. Not release attestation.
  return [from, to].map(({ generation, ...identity }) => {
    const module = join(root, generation + '.mjs')
    writeFileSync(module, prelude + 'export const boot = input => host.boot(input, transport, ' + JSON.stringify(identity) + ')\n')
    return { ...identity, module }
  })
}

function frame(id) {
  return { id, eventId: 'event:' + id, chat: { id: 'room', type: 'direct' }, sender: { id: 'human' }, text: id }
}

for (const rollback of [false, true]) {
  const expected = rollback ? 'restored' : 'activated'
  const mode = installed ? 'Installed Profile' : 'Loader'
  test(mode + ' + native JSON/JSONL + Rust, held message after ' + expected, { timeout: installed ? 120_000 : 45_000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-profile-handover-'))
    const home = join(root, 'instance'), directory = join(home, 'run')
    const journal = join(directory, 'upgrade-transaction')
    mkdirSync(journal, { recursive: true, mode: 0o700 })
    let platform, ingress, host, checkpoint
    t.after(async () => {
      try { await checkpoint?.close().catch(() => {}); await host?.close(); await ingress?.close() }
      finally { rmSync(root, { recursive: true, force: true }) }
    })
    const seed = join(root, 'seed.mjs')
    writeFileSync(seed, prelude + 'console.log(JSON.stringify(await host.seed(transport)))\n')
    const account = JSON.parse(execFileSync(process.execPath, [seed], {
      cwd: directory, env: { HOME: directory, TMPDIR: directory }, encoding: 'utf8', timeout: installed ? 30_000 : 10_000,
    }))
    ingress = createResidentIngress({ directory: home, accounts: [account], retentionMs: 60_000 })
    const births = [], frames = [], turns = []
    // A test-only platform endpoint on inherited IPC. Not the bounded
    // resident-ipc modes: the coordinator still refuses both of those.
    async function request(child, operation, input) {
      const reply = once(child, 'message', { signal: AbortSignal.timeout(8000) })
      child.send({ operation, frame: input })
      return (await reply)[0]
    }
    host = createNativeSupervisor({
      directory, artifacts: artifacts(root),
      bind(generation, child) {
        const previous = births.at(-1)?.child
        if (previous) {
          assert.equal(previous.exitCode, 0)
          assert.notEqual(previous.pid, child.pid)
        }
        births.push({ generation, child })
        child.on('message', message => { if (message.turn) turns.push({ generation, ...message.turn }) })
        ingress.attach(generation, {
          account, ready: () => child.connected && child.exitCode === null,
          async status(value) {
            assert.equal(value, 'online')
            // Leave the candidate's real adapter in CONNECT. No owner
            // snapshots or native status values are fabricated here.
            if (rollback && generation === 'new') return
            assert.equal(await request(child, 'online'), true)
          },
          async accept(input) {
            frames.push([generation, input.id])
            return await request(child, 'accept', input)
          },
        })
      },
    })
    await ingress.start(account, hooks => {
      platform = hooks
      return {
        async start() { hooks.status('online') },
        async stop() {},
        async send() { assert.fail('no external target') },
      }
    })
    assert.equal(await host.claim(from), true)
    assert.equal(await host.open(from.generation), true)
    await ingress.resumeVerified(from.generation, () => true)
    await platform.emit(frame('before-transfer'))
    await t.waitFor(() => assert.equal(turns.length, 1), { timeout: 8000 })
    const { sessionId } = turns[0]
    assert.ok(sessionId)
    assert.deepEqual(turns[0], { generation: 'old', sessionId, inputs: ['before-transfer'] })
    checkpoint = openRustHandoverCheckpoint({ home, binary })
    const readbacks = []
    const supervisor = {
      ...host,
      async claim(target) {
        assert.equal(await host.owner(), null)
        if (target.generation === 'new') await platform.emit(frame('during-transfer'))
        const claimed = await host.claim(target)
        const view = await host.owner()
        assert.equal(view.held && view.connectorHeld, true)
        readbacks.push(await request(births.at(-1).child, 'history'))
        assert.equal(ingress.snapshot().pending, 1)
        return claimed
      },
    }
    const result = await handover({ ingress, supervisor, checkpoint, from, to })
    assert.equal(result.status, expected)
    assert.equal(result.assistant, rollback ? from.assistant : to.assistant)
    const active = result.generation
    if (rollback) assert.ok(!['old', 'new'].includes(active))
    else assert.equal(active, 'new')
    assert.deepEqual(births.map(entry => entry.generation), rollback ? ['old', 'new', active] : ['old', 'new'])
    assert.equal(readbacks.length, rollback ? 2 : 1)
    for (const snapshot of readbacks) assert.deepEqual(snapshot, { sessionId, inputs: ['before-transfer'] })
    await t.waitFor(() => assert.equal(turns.length, 2), { timeout: 8000 })
    const finalHistory = { sessionId, inputs: ['before-transfer', 'during-transfer'] }
    assert.deepEqual(turns[1], { generation: active, ...finalHistory })
    assert.equal(ingress.snapshot().pending, 0)
    assert.deepEqual(frames, [['old', 'before-transfer'], [active, 'during-transfer']])
    await checkpoint.close()
    checkpoint = undefined
    assert.equal(existsSync(join(journal, 'native-handover.json')), false)
    assert.equal(JSON.parse(readFileSync(join(directory, 'native-handover-last.json'))).phase, expected)
    ingress.pause(active)
    await ingress.waitAccepted(active)
    assert.equal(await host.fence(active), true)
    assert.equal(await host.waitIdle(active, 2000), true)
    assert.equal((await host.settle(active)).settled, true)
    await ingress.drain(active)
    assert.equal(await host.release(active), true)
    assert.equal(await host.claim({ ...from, generation: 'readback' }), true)
    assert.deepEqual(await request(births.at(-1).child, 'history'), finalHistory)
    assert.equal(await host.release('readback'), true)
    assert.equal(await host.owner(), null)
    if (installed) {
      const sent = readFileSync(join(directory, 'published.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      const destination = { bot: account.bot, source: account.source, room: 'room' }
      assert.deepEqual(sent, [
        { ...destination, generation: 'old', text: 'first-response' },
        { ...destination, generation: active, text: 'second-response' },
      ])
    }
  })
}
