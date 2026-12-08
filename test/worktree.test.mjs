// resolveActiveWorktree against a stand-in `orca` CLI with paired remote environments: local workspaces resolve
// as before (and never ask a remote environment when the local runtime answers), remote ones carry their name.
import { after, beforeEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'containers-test-worktree-')))
after(() => rmSync(base, { recursive: true, force: true }))
const [bin, replies, CALLS] = ['bin', 'replies', 'calls'].map((name) => join(base, name))
mkdirSync(bin)

// The stand-in logs its argv and prints the reply saved for exactly that argv, else a CLI failure.
for (const name of ['orca', 'orca-ide']) {
  writeFileSync(join(bin, name), `#!/bin/sh
printf '%s\\n' "$*" >> '${CALLS}'
f='${replies}/'"$(printf '%s' "$*" | tr ' /' '__')"
if [ -f "$f" ]; then /bin/cat "$f"; else printf '%s' '{"ok":false,"error":{"message":"unavailable"}}'; fi
`)
  chmodSync(join(bin, name), 0o755)
}
process.env.PATH = [bin, process.env.PATH].join(delimiter)
const { resetPathCache, resolveActiveWorktree } = await import('../lib/worktree.mjs')

const reply = (args, result) => writeFileSync(join(replies, [...args, '--json'].join(' ').replace(/[ /]/g, '_')), JSON.stringify({ ok: true, result }))
const calls = () => (existsSync(CALLS) ? readFileSync(CALLS, 'utf8').trim().split('\n') : [])
const remoteCalls = () => calls().filter((c) => c.includes('--environment'))
const focus = (ctx) => resolveActiveWorktree({ host: { call: async () => ctx } })

const hostScope = { omittedHostIds: ['runtime:1'], omittedHostSelectors: [{ hostId: 'local', selector: null }, { hostId: 'runtime:1', selector: '--environment devsrv01' }] }
const row = (path, branch, extra = {}) => ({ path, branch: `refs/heads/${branch}`, displayName: branch, ...extra })
const localDevel = row('/local/app', 'devel', { id: 'repo0::/local/app' })
const remoteDevel = row('/home/me/app', 'devel', { id: 'repo1::/home/me/app' })

beforeEach(() => {
  rmSync(replies, { recursive: true, force: true })
  mkdirSync(replies)
  rmSync(CALLS, { force: true })
  resetPathCache()
})

describe('resolveActiveWorktree with paired environments', () => {
  test('a local workspace matched by name never lists the remote one, even with the same branch there', async () => {
    reply(['worktree', 'list'], { worktrees: [localDevel], hostScope })
    reply(['worktree', 'list', '--environment', 'devsrv01'], { worktrees: [remoteDevel] })
    assert.deepEqual(await focus({ branch: 'devel', displayName: 'devel', terminals: [] }), { path: '/local/app', environment: null, error: null })
    assert.deepEqual(remoteCalls(), [])
  })

  test('a local terminal id or a local workspaceId never lists the remote one', async () => {
    reply(['terminal', 'list'], { terminals: [{ handle: 'term_1', worktreePath: '/local/app' }], hostScope })
    assert.deepEqual(await focus({ terminals: [{ id: 'term_1' }] }), { path: '/local/app', environment: null, error: null })
    reply(['worktree', 'list'], { worktrees: [localDevel], hostScope })
    assert.deepEqual(await focus({ workspaceId: 'repo0::/local/app', branch: 'x', terminals: [] }), { path: '/local/app', environment: null, error: null })
    assert.deepEqual(remoteCalls(), [])
  })

  test('local ambiguity stays an error, as before, without asking the remote one', async () => {
    reply(['worktree', 'list'], { worktrees: [localDevel, row('/local/app2', 'devel')], hostScope })
    const out = await focus({ branch: 'devel', displayName: 'other', terminals: [] })
    assert.match(out.error, /2 worktrees match branch devel/)
    assert.deepEqual(remoteCalls(), [])
  })

  test('finds a remote terminal id after the local list has none', async () => {
    reply(['terminal', 'list'], { terminals: [], hostScope })
    reply(['terminal', 'list', '--environment', 'devsrv01'], { terminals: [{ handle: 'term_r', worktreePath: '/home/me/app' }] })
    assert.deepEqual(await focus({ terminals: [{ id: 'term_r' }] }), { path: '/home/me/app', environment: 'devsrv01', error: null })
  })

  test('a remote workspaceId wins over a local worktree with the same branch and name', async () => {
    reply(['worktree', 'list'], { worktrees: [localDevel], hostScope })
    reply(['worktree', 'list', '--environment', 'devsrv01'], { worktrees: [remoteDevel] })
    const ctx = { workspaceId: 'repo1::/home/me/app', branch: 'devel', displayName: 'devel', terminals: [] }
    assert.deepEqual(await focus(ctx), { path: '/home/me/app', environment: 'devsrv01', error: null })
  })

  test('falls back to a remote name match only when nothing local matches', async () => {
    reply(['worktree', 'list'], { worktrees: [localDevel], hostScope })
    reply(['worktree', 'list', '--environment', 'devsrv01'], { worktrees: [row('/home/me/feat', 'feat')] })
    assert.deepEqual(await focus({ branch: 'feat', displayName: 'feat', terminals: [] }), { path: '/home/me/feat', environment: 'devsrv01', error: null })
  })

  test('a failed local terminal list goes to the worktree list without asking remote terminals', async () => {
    reply(['worktree', 'list'], { worktrees: [localDevel], hostScope })
    assert.deepEqual(await focus({ branch: 'devel', displayName: 'devel', terminals: [{ id: 'term_1' }] }), { path: '/local/app', environment: null, error: null })
    assert.deepEqual(remoteCalls(), [])
  })

  test('refuses to guess between remote worktrees on the same branch', async () => {
    reply(['worktree', 'list'], { worktrees: [localDevel], hostScope })
    reply(['worktree', 'list', '--environment', 'devsrv01'], { worktrees: [row('/home/me/a', 'feat'), row('/home/me/b', 'feat')] })
    const out = await focus({ branch: 'feat', displayName: 'other', terminals: [] })
    assert.equal(out.path, null)
    assert.match(out.error, /2 worktrees match branch feat/)
  })

  test('a local workspaceId that matches no row still resolves by local name', async () => {
    reply(['worktree', 'list'], { worktrees: [localDevel], hostScope })
    reply(['worktree', 'list', '--environment', 'devsrv01'], { worktrees: [remoteDevel] })
    assert.deepEqual(await focus({ workspaceId: 'stale::/x', branch: 'devel', displayName: 'devel', terminals: [] }), { path: '/local/app', environment: null, error: null })
  })

  test('says which environment could not be read when nothing matched', async () => {
    reply(['worktree', 'list'], { worktrees: [localDevel], hostScope })
    const out = await focus({ branch: 'feat', displayName: 'feat', terminals: [] })
    assert.deepEqual(out, { path: null, environment: null, error: 'No Orca worktree matches feat. Could not read the worktrees of devsrv01.' })
  })

  test('without paired environments the errors are the ones from before', async () => {
    assert.deepEqual(await focus({ branch: 'feat', terminals: [] }), { path: null, environment: null, error: 'Could not read the worktree list from the orca CLI.' })
    resetPathCache()
    reply(['worktree', 'list'], { worktrees: [localDevel] })
    assert.deepEqual(await focus({ branch: 'feat', terminals: [] }), { path: null, environment: null, error: 'No Orca worktree matches feat.' })
    assert.deepEqual(remoteCalls(), [])
  })
})
