// The command composeRun really executes. `docker`, `docker-compose` and `orca` are stand-in shell scripts
// put first on PATH before the worker modules look them up; no engine is contacted.
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'containers-test-compose-')))
after(() => rmSync(base, { recursive: true, force: true }))
const root = join(base, 'wt')
const bin = join(base, 'bin')
const [PS, LOG, MODE] = [join(base, 'ps'), join(base, 'log'), join(base, 'mode')]
for (const dir of [root, bin]) mkdirSync(dir)
writeFileSync(join(base, 'outside.yml'), 'services: {}\n')
writeFileSync(join(root, 'real.yml'), 'services: {}\n')
symlinkSync(join(base, 'outside.yml'), join(root, 'compose.yaml'))
writeFileSync(MODE, 'plugin')

const script = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755) }
script('docker', [
  `mode=$(/bin/cat '${MODE}')`,
  `if [ "$1" = --context ]; then shift 2; fi`,
  `if [ "$1" = ps ]; then /bin/cat '${PS}'; exit 0; fi`,
  `if [ "$mode" = no-plugin ]; then`,
  `  if [ "$1" = compose ] && [ "$2" = version ]; then echo "docker: unknown command: docker compose" >&2; exit 1; fi`,
  `  echo "unknown shorthand flag: 'p' in -p" >&2; exit 125`,
  `fi`,
  `if [ "$mode" = compose-error ]; then`,
  `  if [ "$1" = compose ] && [ "$2" = version ]; then echo "Docker Compose version v2.29.0"; exit 0; fi`,
  `  echo "no such service: broken" >&2; exit 1`,
  `fi`,
  `{ /bin/pwd; printf '%s\\n' "$@"; } > '${LOG}'`
].join('\n'))
script('docker-compose', `{ /bin/pwd; printf 'ctx=%s\\n' "\${DOCKER_CONTEXT-}"; printf '%s\\n' "$@"; } > '${LOG}'`)
const lists = (key, rows) => `printf '%s' '${JSON.stringify({ ok: true, result: { [key]: rows } })}'`
for (const name of ['orca', 'orca-ide']) script(name, `if [ "$1" = worktree ]; then ${lists('worktrees', [{ path: root }])}; else ${lists('repos', [])}; fi`)
process.env.PATH = [bin, process.env.PATH].join(delimiter)
const { composeRun } = await import('../lib/compose.mjs')
const { selectEngine } = await import('../lib/docker.mjs')

// Runs `action` on project `web`, whose one container carries `configFiles`: returns the completion payload.
async function runAction(action, configFiles, scope = { kind: 'worktree', path: root }) {
  const labels = [`com.docker.compose.project=web`, `com.docker.compose.project.working_dir=${root}`, `com.docker.compose.project.config_files=${configFiles.join(',')}`]
  writeFileSync(PS, `${JSON.stringify({ ID: '0123456789ab', Names: 'web-1', State: 'running', Status: 'Up', Labels: labels.join(',') })}\n`)
  let done
  const finished = new Promise((resolve) => { done = resolve })
  const out = await composeRun({ panels: { post: (_name, payload) => done(payload) } }, { action, stack: 'p:web', scope })
  assert.deepEqual(out, { started: true })
  return finished
}

async function composeCall(action, configFiles) {
  const res = await runAction(action, configFiles)
  assert.equal(res.ok, true)
  const [cwd, ...args] = readFileSync(LOG, 'utf8').trim().split('\n')
  return { cwd, args }
}

describe('composeRun', () => {
  test('without a trusted file, runs by project name where nothing can be discovered', async () => {
    writeFileSync(MODE, 'plugin')
    const cases = { none: [], outside: [join(base, 'outside.yml')], escaping: [join(root, 'compose.yaml')] }
    for (const [label, files] of Object.entries(cases)) {
      for (const [action, verb] of [['down', 'down'], ['restart', 'restart'], ['start', 'start'], ['stop', 'stop']]) {
        assert.deepEqual(await composeCall(action, files), { cwd: '/', args: ['compose', '-p', 'web', verb] }, `${label} ${action}`)
      }
    }
  })

  test('with trusted files, passes them and runs in the working dir', async () => {
    writeFileSync(MODE, 'plugin')
    const file = join(root, 'real.yml')
    assert.deepEqual(await composeCall('down', [file]), { cwd: root, args: ['compose', '-p', 'web', '-f', file, 'down'] })
    assert.deepEqual(await composeCall('up', [file]), { cwd: root, args: ['compose', '-p', 'web', '-f', file, 'up', '-d'] })
  })

  test('falls back to standalone docker-compose with DOCKER_CONTEXT when the compose plugin is missing', async () => {
    writeFileSync(MODE, 'no-plugin')
    selectEngine({ name: 'devsrv01', endpoint: 'ssh://user@host' })
    try {
      const res = await runAction('restart', [], { kind: 'compose', workdir: root })
      assert.equal(res.ok, true)
      const [cwd, ctx, ...args] = readFileSync(LOG, 'utf8').trim().split('\n')
      assert.deepEqual({ cwd, ctx, args }, { cwd: '/', ctx: 'ctx=devsrv01', args: ['-p', 'web', 'restart'] })
    } finally {
      selectEngine({ name: null, endpoint: '' })
    }
  })

  test('keeps the original error when the compose plugin is installed and fails', async () => {
    writeFileSync(MODE, 'compose-error')
    const res = await runAction('restart', [])
    assert.equal(res.ok, false)
    assert.match(res.error, /no such service: broken/)
  })

  test('reports a clear error when neither the compose plugin nor docker-compose is available', async () => {
    writeFileSync(MODE, 'no-plugin')
    const realExistsSync = fs.existsSync
    fs.existsSync = (p) => (basename(String(p)) === 'docker-compose' ? false : realExistsSync(p))
    syncBuiltinESMExports()
    try {
      const res = await runAction('down', [])
      assert.equal(res.ok, false)
      assert.match(res.error, /Docker Compose is not available/)
    } finally {
      fs.existsSync = realExistsSync
      syncBuiltinESMExports()
    }
  })
})
