// New Orca terminal tabs on one container: a shell, or its logs. The terminal belongs to the user afterwards.
import { CONTAINER_ID_RE } from './containers.mjs'
import { activeEndpoint, daemonId, dockerArgs } from './docker.mjs'
import { isRemoteEndpoint } from './engines/context.mjs'
import { DOCKER, orcaJson } from './exec.mjs'
import { LOG_TAIL_LINES } from './logs/follow.mjs'
import { NOT_OWNED, ownedContainer } from './scope.mjs'
import { buildLogsCommand, buildShellCommand, onDaemon } from './shell.mjs'
import { resolveActiveWorktree } from './worktree.mjs'

const FOLLOWABLE = ['running', 'paused', 'restarting']
// A terminal on a paired remote Orca server runs on that host, where this machine's docker path and contexts
// do not exist: it uses the server's own `docker` from its PATH.
const REMOTE_DOCKER = 'docker'

// The command for a terminal on paired environment `environment`: { command } or { refuse }. A server cannot
// reach this machine's engine; for a remote engine the command first checks that the server's docker reaches
// the same daemon as the selected engine, so it never acts on another one.
async function remoteCommand(command, environment, context) {
  const fix = 'Select the engine that runs on that server, or focus a local worktree.'
  if (!isRemoteEndpoint(activeEndpoint())) return { refuse: `the selected engine runs on this machine. ${fix}` }
  const id = await daemonId()
  if (!id) return { refuse: 'could not read the ID of the selected engine.' }
  const mismatch = `Docker on ${environment} does not reach the engine selected in Containers${context ? ` (${context})` : ''}, or is not available. ${fix}`
  return { command: onDaemon(REMOTE_DOCKER, id, mismatch, command) }
}

// The container must belong to the scope (fresh lists). `plan(target, dockerBin, context)` returns
// { title, command } or { refuse }.
async function openTerminal(orca, input, what, plan) {
  const { worktree, environment, kind, target } = await ownedContainer(orca, String(input?.id ?? ''), input?.scope, true)
  if (!target) return NOT_OWNED
  if (!CONTAINER_ID_RE.test(target.id)) return { ok: false, message: 'Unexpected container id.' }
  // A terminal tab must belong to a worktree: containers outside one open in the focused workspace.
  // Not `--worktree active`: the CLI resolves that from its cwd, which for the worker is no worktree.
  const where = kind === 'worktree' && worktree ? { path: worktree, environment } : await resolveActiveWorktree(orca)
  // dockerArgs refuses if the engine changed meanwhile; its `--context <name>` is the one put in the command.
  const [, context = null] = dockerArgs([])
  const remote = where.environment ?? null
  const { refuse, title, command } = plan(target, remote ? REMOTE_DOCKER : DOCKER, remote ? null : context)
  if (refuse) return { ok: false, message: refuse }
  if (!where.path) return { ok: false, message: `${what} opens in the focused workspace: ${where.error}` }
  const typed = remote ? await remoteCommand(command, remote, context) : { command }
  if (typed.refuse) return { ok: false, message: `${what} cannot open on ${remote}: ${typed.refuse}` }
  const res = await orcaJson(['terminal', 'create', ...(remote ? ['--environment', remote] : []),
    '--worktree', `path:${where.path}`, '--title', title, '--command', typed.command, '--focus'])
  return res.ok ? { ok: true } : { ok: false, message: `orca CLI failed: ${String(res.error?.message ?? '').slice(0, 200)}` }
}

export const shellTerminal = (orca, input) => openTerminal(orca, input, 'A shell', (target, dockerBin, context) =>
  target.state === 'running'
    ? { title: `sh ${target.name}`, command: buildShellCommand(dockerBin, context, target.id) }
    : { refuse: 'A shell needs a running container.' })

// Stopped containers work too: their log is printed once, without following.
export const logsTerminal = (orca, input) => openTerminal(orca, input, 'A log terminal', (target, dockerBin, context) =>
  ({ title: `logs ${target.name}`, command: buildLogsCommand(dockerBin, context, target.id, { tail: LOG_TAIL_LINES, follow: FOLLOWABLE.includes(target.state) }) }))
