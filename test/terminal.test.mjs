// The argv of the terminal tabs (shell and logs) and the saved log height. `docker` and `orca` are stand-in
// shell scripts put first on PATH before the worker modules look them up; no engine or Orca is contacted.
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'containers-test-terminal-')))
after(() => rmSync(base, { recursive: true, force: true }))
const [root, focused, bin] = ['wt', 'focused', 'bin'].map((name) => join(base, name))
const [PS, LOG, DAEMON] = [join(base, 'ps'), join(base, 'log'), join(base, 'daemon')]
for (const dir of [root, focused, bin]) mkdirSync(dir)

const script = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755) }
const print = (result) => `printf '%s' '${JSON.stringify({ ok: true, result })}'`
// `docker info` prints the daemon ID kept in DAEMON (fails when that file is missing); anything else is `ps`.
script('docker', `case " $* " in *" info "*) /bin/cat '${DAEMON}';; *) /bin/cat '${PS}';; esac`)
const remoteHostScope = {
  hostIds: ['local'],
  omittedHostIds: ['runtime:1'],
  omittedHostSelectors: [{ hostId: 'local', selector: null }, { hostId: 'runtime:1', selector: '--environment devsrv01' }]
}
for (const name of ['orca', 'orca-ide']) {
  script(name, `case "$1 $2 $3 $4" in
  "worktree list --environment devsrv01") ${print({ worktrees: [{ id: 'r1::/remote/devel-a', path: '/remote/devel-a', branch: 'refs/heads/devel', displayName: 'devel' }, { id: 'r2::/remote/devel-b', path: '/remote/devel-b', branch: 'refs/heads/devel', displayName: 'devel' }, { id: 'r3::/remote/unique', path: '/remote/unique', branch: 'refs/heads/unique-remote', displayName: 'unique-remote' }] })};;
  "terminal list --environment devsrv01") ${print({ terminals: [{ handle: 'term_remote', worktreePath: '/remote/devel-a' }] })};;
  "worktree list "*) ${print({ worktrees: [{ path: root }], hostScope: remoteHostScope })};;
  "repo list "*) ${print({ repos: [] })};;
  "terminal list "*) ${print({ terminals: [{ handle: 'term_1', worktreePath: focused }], hostScope: remoteHostScope })};;
  "terminal create "*) printf '%s\\0' "$@" > '${LOG}'; ${print({})};;
esac`)
}
process.env.PATH = [bin, process.env.PATH].join(delimiter)
const { logsTerminal, shellTerminal } = await import('../lib/terminal.mjs')
const { selectEngine } = await import('../lib/docker.mjs')
const { DOCKER } = await import('../lib/exec.mjs')
const { logsHeightPref } = await import('../lib/prefs.mjs')
const { resetPathCache } = await import('../lib/worktree.mjs')
const { onDaemon } = await import('../lib/shell.mjs')
selectEngine({ name: 'colima', endpoint: '' })

const ID = '0123456789ab'
const orca = { host: { call: async (method) => (method === 'workspace.readContext' ? { terminals: [{ id: 'term_1' }] } : {}) } }
const container = (state, workdir = root, id = ID) => {
  const labels = workdir ? `com.docker.compose.project=web,com.docker.compose.project.working_dir=${workdir}` : ''
  writeFileSync(PS, `${JSON.stringify({ ID: id, Names: 'web-1', State: state, Status: state, Labels: labels })}\n`)
  rmSync(LOG, { force: true })
}
const scope = { kind: 'worktree', path: root }
// The argv `orca terminal create` received, or null when no terminal was asked for.
const created = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').split('\0').slice(0, -1) : null)
const argv = (path, title, command) => ['terminal', 'create', '--worktree', `path:${path}`, '--title', title, '--command', command, '--focus', '--json']
// The command a terminal on devsrv01 gets: `inner` behind the daemon ID check of the selected remote engine.
const REMOTE_DAEMON = 'XQ7A:remote-daemon'
const MISMATCH = "Docker on devsrv01 does not reach the engine selected in Containers (devsrv01), or is not available. Select the engine that runs on that server, or focus a local worktree."
const onRemote = (inner) => onDaemon('docker', REMOTE_DAEMON, MISMATCH, inner)
const REMOTE_SHELL = `'docker' exec -it '${ID}' sh -c 'command -v bash >/dev/null && exec bash || exec sh'`
const remoteEngine = () => { selectEngine({ name: 'devsrv01', endpoint: 'ssh://user@10.0.0.1' }); writeFileSync(DAEMON, `${REMOTE_DAEMON}\n`) }
const logs = (follow) => `'${DOCKER}' --context 'colima' logs${follow ? ' -f' : ''} --tail '200' --timestamps '${ID}'`

describe('logsTerminal', () => {
  test('follows a running container in its worktree', async () => {
    container('running')
    assert.deepEqual(await logsTerminal(orca, { id: ID, scope }), { ok: true })
    assert.deepEqual(created(), argv(root, 'logs web-1', logs(true)))
  })

  test('prints the log of a stopped container without following', async () => {
    container('exited')
    assert.deepEqual(await logsTerminal(orca, { id: ID, scope }), { ok: true })
    assert.deepEqual(created(), argv(root, 'logs web-1', logs(false)))
  })

  test('uses the focused worktree for a container outside one', async () => {
    container('running', null)
    assert.deepEqual(await logsTerminal(orca, { id: ID, scope: { kind: 'container', id: ID } }), { ok: true })
    assert.deepEqual(created(), argv(focused, 'logs web-1', logs(true)))
  })

  test('refuses a container outside the scope, or an unexpected id', async () => {
    container('running', join(base, 'elsewhere'))
    assert.equal((await logsTerminal(orca, { id: ID, scope })).ok, false)
    assert.equal(created(), null)
    container('running', root, '--details')
    assert.deepEqual(await logsTerminal(orca, { id: '--details', scope }), { ok: false, message: 'Unexpected container id.' })
    assert.equal(created(), null)
  })
})

describe('shellTerminal', () => {
  test('still needs a running container', async () => {
    container('exited')
    assert.deepEqual(await shellTerminal(orca, { id: ID, scope }), { ok: false, message: 'A shell needs a running container.' })
    assert.equal(created(), null)
    container('running')
    assert.deepEqual(await shellTerminal(orca, { id: ID, scope }), { ok: true })
    assert.match(created()[7], /--context 'colima' exec -it '0123456789ab' sh -c /)
    assert.equal(created()[5], 'sh web-1')
  })

  test('opens a shell on a paired remote environment using remote docker without local context', async () => {
    resetPathCache()
    remoteEngine()
    try {
      const remoteOrca = { host: { call: async (method) => (method === 'workspace.readContext' ? { branch: 'devel', displayName: 'devel', terminals: [{ id: 'term_remote' }] } : {}) } }
      container('running', null)
      assert.deepEqual(await shellTerminal(remoteOrca, { id: ID, scope: { kind: 'container', id: ID } }), { ok: true })
      assert.deepEqual(created(), [
        'terminal', 'create', '--environment', 'devsrv01', '--worktree', 'path:/remote/devel-a',
        '--title', 'sh web-1', '--command', onRemote(REMOTE_SHELL), '--focus', '--json'
      ])
    } finally {
      selectEngine({ name: 'colima', endpoint: '' })
      rmSync(DAEMON, { force: true })
      resetPathCache()
    }
  })

  test('disambiguates multiple remote worktrees on the same branch via workspaceId when terminals is empty', async () => {
    resetPathCache()
    remoteEngine()
    try {
      const remoteOrca = { host: { call: async (method) => (method === 'workspace.readContext' ? { workspaceId: 'r2::/remote/devel-b', branch: 'devel', displayName: 'devel', terminals: [] } : {}) } }
      container('running', null)
      assert.deepEqual(await shellTerminal(remoteOrca, { id: ID, scope: { kind: 'container', id: ID } }), { ok: true })
      assert.deepEqual(created(), [
        'terminal', 'create', '--environment', 'devsrv01', '--worktree', 'path:/remote/devel-b',
        '--title', 'sh web-1', '--command', onRemote(REMOTE_SHELL), '--focus', '--json'
      ])
    } finally {
      selectEngine({ name: 'colima', endpoint: '' })
      rmSync(DAEMON, { force: true })
      resetPathCache()
    }
  })

  test('resolves a remote worktree without open terminals and opens logs on it', async () => {
    resetPathCache()
    remoteEngine()
    try {
      const remoteOrca = { host: { call: async (method) => (method === 'workspace.readContext' ? { branch: 'unique-remote', displayName: 'unique-remote', terminals: [] } : {}) } }
      container('running', null)
      assert.deepEqual(await logsTerminal(remoteOrca, { id: ID, scope: { kind: 'container', id: ID } }), { ok: true })
      assert.deepEqual(created(), [
        'terminal', 'create', '--environment', 'devsrv01', '--worktree', 'path:/remote/unique',
        '--title', 'logs web-1', '--command', onRemote(`'docker' logs -f --tail '200' --timestamps '${ID}'`), '--focus', '--json'
      ])
    } finally {
      selectEngine({ name: 'colima', endpoint: '' })
      rmSync(DAEMON, { force: true })
      resetPathCache()
    }
  })

  test('opens a shell from the focused remote worktree view (omitted scope)', async () => {
    resetPathCache()
    remoteEngine()
    try {
      const remoteOrca = { host: { call: async (method) => (method === 'workspace.readContext' ? { branch: 'devel', displayName: 'devel', terminals: [{ id: 'term_remote' }] } : {}) } }
      container('running', '/remote/devel-a')
      assert.deepEqual(await shellTerminal(remoteOrca, { id: ID }), { ok: true })
      assert.deepEqual(created().slice(0, 6), ['terminal', 'create', '--environment', 'devsrv01', '--worktree', 'path:/remote/devel-a'])
      assert.equal(created()[9], onRemote(REMOTE_SHELL))
    } finally {
      selectEngine({ name: 'colima', endpoint: '' })
      rmSync(DAEMON, { force: true })
      resetPathCache()
    }
  })

  test('refuses to open a local Docker engine container from a remote workspace', async () => {
    resetPathCache()
    selectEngine({ name: 'colima', endpoint: 'unix:///Users/me/.colima/default/docker.sock' })
    try {
      const remoteOrca = { host: { call: async (method) => (method === 'workspace.readContext' ? { branch: 'devel', displayName: 'devel', terminals: [{ id: 'term_remote' }] } : {}) } }
      container('running', null)
      const res = await shellTerminal(remoteOrca, { id: ID, scope: { kind: 'container', id: ID } })
      assert.equal(res.ok, false)
      assert.equal(res.message, 'A shell cannot open on devsrv01: the selected engine runs on this machine. Select the engine that runs on that server, or focus a local worktree.')
      assert.equal(created(), null)
    } finally {
      selectEngine({ name: 'colima', endpoint: '' })
      rmSync(DAEMON, { force: true })
      resetPathCache()
    }
  })
})

describe('terminals on a paired remote environment', () => {
  const remoteOrca = { host: { call: async (method) => (method === 'workspace.readContext' ? { branch: 'devel', displayName: 'devel', terminals: [{ id: 'term_remote' }] } : {}) } }

  test('refuses when the selected remote engine cannot tell its daemon ID', async () => {
    resetPathCache()
    remoteEngine()
    rmSync(DAEMON)
    try {
      container('running', null)
      const res = await logsTerminal(remoteOrca, { id: ID, scope: { kind: 'container', id: ID } })
      assert.deepEqual(res, { ok: false, message: 'A log terminal cannot open on devsrv01: could not read the ID of the selected engine.' })
      assert.equal(created(), null)
    } finally {
      selectEngine({ name: 'colima', endpoint: '' })
      resetPathCache()
    }
  })

  test('a local workspace keeps the local docker, its context and no --environment, even with a remote engine', async () => {
    resetPathCache()
    remoteEngine()
    try {
      container('running')
      assert.deepEqual(await shellTerminal(orca, { id: ID, scope }), { ok: true })
      assert.deepEqual(created(), argv(root, 'sh web-1', `'${DOCKER}' --context 'devsrv01' exec -it '${ID}' sh -c 'command -v bash >/dev/null && exec bash || exec sh'`))
    } finally {
      selectEngine({ name: 'colima', endpoint: '' })
      rmSync(DAEMON, { force: true })
      resetPathCache()
    }
  })
})

describe('logsHeightPref', () => {
  const storage = () => {
    const data = new Map()
    return { data, host: { call: async (method, { key, value }) => {
      if (method === 'storage.set') data.set(key, value)
      if (method === 'storage.delete') data.delete(key)
      return { value: data.get(key) }
    } } }
  }

  test('saves, reads and clears the height', async () => {
    const store = storage()
    assert.deepEqual(await logsHeightPref(store, {}), { height: null })
    assert.deepEqual(await logsHeightPref(store, { height: 400 }), { height: 400 })
    assert.deepEqual(await logsHeightPref(store, {}), { height: 400 })
    assert.deepEqual(await logsHeightPref(store, { height: null }), { height: null })
    assert.equal(store.data.size, 0)
  })

  test('ignores anything that is not a height in range', async () => {
    const store = storage()
    await logsHeightPref(store, { height: 400 })
    for (const height of [0, 119, 4001, 300.5, '300', {}]) assert.deepEqual(await logsHeightPref(store, { height }), { height: 400 }, JSON.stringify(height))
  })

  test('survives a failing storage', async () => {
    const broken = { host: { call: async () => { throw new Error('unavailable') } } }
    assert.deepEqual(await logsHeightPref(broken, {}), { height: null })
    assert.deepEqual(await logsHeightPref(broken, { height: 300 }), { height: 300 })
  })
})
