// The command lines typed into the new Orca terminals: a container shell and a container's logs.
// `--context` is explicit, so the user's own DOCKER_HOST/DOCKER_CONTEXT cannot redirect them to another engine.
import { CONTAINER_ID_RE } from './containers.mjs'

// POSIX single-quote quoting: safe for any text, including quotes, spaces and $.
export const shellQuote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`

// `docker [--context <name>]`, quoted. Throws on an id that is not a hex container id.
function dockerFor(dockerBin, context, id) {
  if (!CONTAINER_ID_RE.test(id)) throw new Error('Invalid container id.')
  return `${shellQuote(dockerBin)}${context ? ` --context ${shellQuote(context)}` : ''}`
}

export function buildShellCommand(dockerBin, context, id) {
  // bash when the image has it, else sh (images like alpine ship only sh).
  return `${dockerFor(dockerBin, context, id)} exec -it ${shellQuote(id)} sh -c ${shellQuote('command -v bash >/dev/null && exec bash || exec sh')}`
}

// `command` run only when `dockerBin` on the host that runs it reaches the daemon `daemonId`; otherwise
// `mismatch` is printed (also when docker there is missing or fails). For terminals on another host, whose
// docker may reach a different daemon than the selected engine. The check runs in `sh -c`, not in the user's
// login shell.
export function onDaemon(dockerBin, daemonId, mismatch, command) {
  const script = `if [ "$(${shellQuote(dockerBin)} info --format '{{.ID}}' 2>/dev/null)" = "$1" ]; then ${command}; else printf '%s\\n' "$2" >&2; fi`
  return `sh -c ${shellQuote(script)} sh ${shellQuote(daemonId)} ${shellQuote(mismatch)}`
}

export function buildLogsCommand(dockerBin, context, id, { tail, follow = false }) {
  const docker = dockerFor(dockerBin, context, id)
  if (!Number.isInteger(tail) || tail < 1) throw new Error('Invalid tail.')
  return `${docker} logs${follow ? ' -f' : ''} --tail ${shellQuote(tail)} --timestamps ${shellQuote(id)}`
}
