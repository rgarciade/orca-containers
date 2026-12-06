// Shell quoting and the per-request engine guard. Quoting is checked by letting /bin/sh parse the words;
// docker itself is never run.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EngineError, guardEngine } from '../lib/docker.mjs'
import { buildLogsCommand, buildShellCommand, onDaemon, shellQuote } from '../lib/shell.mjs'

// The words /sh sees in `command`, NUL-separated so newlines inside a word survive.
// It runs in a throwaway directory with no usable PATH, so a quoting regression cannot touch the repository
// or run installed commands.
const shellWords = (command) => {
  const cwd = mkdtempSync(join(tmpdir(), 'containers-test-sh-'))
  try {
    return execFileSync('/bin/sh', ['-c', `set -- ${command}\nprintf '%s\\0' "$@"`], { encoding: 'utf8', cwd, env: { PATH: cwd } }).split('\0').slice(0, -1)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

const HOSTILE = [
  '', 'plain', 'with space', "it's", "'", "''", "'; echo pwned; '", '$(echo pwned)', '`echo pwned`', '${HOME}',
  'a\nb', 'a;b&&c||d|e>f<g', '"quoted"', 'back\\slash\\', '*?[a]', '~', '#x', '-n', 'ñandú 🐳', "'\\''"
]

describe('shellQuote', () => {
  test('every hostile string stays a single literal word', () => {
    for (const text of HOSTILE) {
      assert.deepEqual(shellWords(shellQuote(text)), [text], JSON.stringify(text))
    }
  })

  test('stringifies non-string values', () => {
    assert.equal(shellQuote(42), "'42'")
  })
})

describe('buildShellCommand', () => {
  const ID = '0123456789ab'
  const BIN = '/Applications/My Apps/docker'
  const SHELL = 'command -v bash >/dev/null && exec bash || exec sh'

  test('targets the context explicitly', () => {
    assert.deepEqual(shellWords(buildShellCommand(BIN, 'colima', ID)), [BIN, '--context', 'colima', 'exec', '-it', ID, 'sh', '-c', SHELL])
  })

  test('omits --context when there is none', () => {
    for (const context of [null, undefined, '']) {
      assert.deepEqual(shellWords(buildShellCommand(BIN, context, ID)), [BIN, 'exec', '-it', ID, 'sh', '-c', SHELL])
    }
  })

  test('keeps a hostile binary path and context name literal', () => {
    const bin = "/tmp/x'; echo pwned; '/docker"
    const context = '$(echo pwned) --privileged'
    assert.deepEqual(shellWords(buildShellCommand(bin, context, ID)), [bin, '--context', context, 'exec', '-it', ID, 'sh', '-c', SHELL])
  })

  test('accepts a full 64-character id', () => {
    const id = 'f'.repeat(64)
    assert.equal(shellWords(buildShellCommand(BIN, null, id))[3], id)
  })

  test('throws on anything that is not a lowercase hex container id', () => {
    for (const id of ['', 'abc', 'my-container', '--privileged', `${ID};id`, `${ID} -u root`, `${ID}\n`, `\n${ID}`, ID.toUpperCase(), 'a'.repeat(65), undefined, null]) {
      assert.throws(() => buildShellCommand(BIN, null, id), /Invalid container id/, JSON.stringify(id))
    }
  })
})

describe('buildLogsCommand', () => {
  const ID = '0123456789ab'
  const BIN = '/Applications/My Apps/docker'

  test('follows the log of one container on an explicit context', () => {
    assert.deepEqual(shellWords(buildLogsCommand(BIN, 'colima', ID, { tail: 200, follow: true })),
      [BIN, '--context', 'colima', 'logs', '-f', '--tail', '200', '--timestamps', ID])
  })

  test('omits -f and --context when not asked for', () => {
    assert.deepEqual(shellWords(buildLogsCommand(BIN, null, ID, { tail: 50, follow: false })), [BIN, 'logs', '--tail', '50', '--timestamps', ID])
  })

  test('keeps a hostile binary path and context name literal', () => {
    const bin = "/tmp/x'; echo pwned; '/docker"
    const context = '$(echo pwned) --privileged'
    assert.deepEqual(shellWords(buildLogsCommand(bin, context, ID, { tail: 1, follow: false })),
      [bin, '--context', context, 'logs', '--tail', '1', '--timestamps', ID])
  })

  test('throws on a bad id or tail', () => {
    for (const id of ['', 'my-container', '--details', `${ID};id`, `${ID}\n`, ID.toUpperCase(), undefined]) {
      assert.throws(() => buildLogsCommand(BIN, null, id, { tail: 200 }), /Invalid container id/, JSON.stringify(id))
    }
    for (const tail of [0, -1, 1.5, '200', 'all', undefined]) {
      assert.throws(() => buildLogsCommand(BIN, null, ID, { tail }), /Invalid tail/, JSON.stringify(tail))
    }
  })
})

describe('onDaemon', () => {
  // Runs `command` with /bin/sh in a throwaway directory whose stand-in `docker` prints `id` for `info`
  // (or fails when id is null). Only the stand-in and /bin/sh run.
  const runOn = (id, mismatch, command) => {
    const cwd = mkdtempSync(join(tmpdir(), 'containers-test-daemon-'))
    try {
      const docker = join(cwd, 'docker')
      writeFileSync(docker, id == null ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\nprintf '%s\\n' ${shellQuote(id)}\n`)
      chmodSync(docker, 0o755)
      const res = spawnSync('/bin/sh', ['-c', onDaemon(docker, 'daemon:1', mismatch, command)], { encoding: 'utf8', cwd, env: { PATH: '/bin:/usr/bin' } })
      return { out: res.stdout, err: res.stderr, files: readdirSync(cwd) }
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  }

  test('runs the command only on the expected daemon', () => {
    assert.deepEqual(runOn('daemon:1', 'other', "printf '%s' ran"), { out: 'ran', err: '', files: ['docker'] })
  })

  test('prints the mismatch instead on another daemon, or when docker fails', () => {
    for (const id of ['daemon:2', null]) {
      const { out, err } = runOn(id, 'Docker on dev is not the selected engine.', "printf '%s' ran")
      assert.equal(out, '', String(id))
      assert.equal(err, 'Docker on dev is not the selected engine.\n', String(id))
    }
  })

  test('keeps a hostile mismatch text literal', () => {
    for (const text of HOSTILE.filter(Boolean)) {
      const { out, err, files } = runOn('daemon:2', text, "printf '%s' ran")
      assert.deepEqual({ out, err, files }, { out: '', err: `${text}\n`, files: ['docker'] }, JSON.stringify(text))
    }
  })
})

describe('guardEngine', () => {
  test('allows a request whose engine is unchanged', () => {
    assert.equal(guardEngine('colima', 'colima', false), null)
    assert.equal(guardEngine(null, null, false), null)
  })

  test('allows calls made outside a request', () => {
    assert.equal(guardEngine(undefined, 'colima', false), null)
  })

  test('refuses when the engine changed during the request', () => {
    assert.match(guardEngine('colima', 'desktop-linux', false), /changed/)
    assert.match(guardEngine(null, 'colima', false), /changed/)
    assert.match(guardEngine('colima', null, false), /changed/)
  })

  test('refuses a missing engine, even for an unchanged or outside-request call', () => {
    assert.match(guardEngine('gone', 'gone', true), /"gone" no longer exists/)
    assert.match(guardEngine(undefined, 'gone', true), /no longer exists/)
    assert.match(guardEngine(undefined, null, true), /no longer exists/)
  })

  test('EngineError is a distinguishable Error', () => {
    assert.ok(new EngineError('x') instanceof Error)
    assert.equal(new Error('x') instanceof EngineError, false)
  })
})
