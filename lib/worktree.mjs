// Which Orca worktree is focused, and the path helpers shared by the scope rules.
import { orcaJson } from './exec.mjs'

const WORKTREE_AMBIGUITY_TTL_MS = 5000 // an unresolved lookup is retried at most this often

// Maps the active workspace context to a worktree path. The host gives no path (and `orca worktree
// show --worktree active` follows the CLI's cwd, not the focused workspace), so we match:
// 1) terminal ids of the context -> `orca terminal list` -> worktreePath (authoritative);
// 2) workspaceId, then branch + display name, against `orca worktree list`, only when exactly one worktree fits.
// Paired remote Orca servers (`--environment <name>`) are left out of plain listings and are asked only after
// the local runtime gave no answer, so local workspaces resolve as they always did.
export const stripRef = (b) => String(b ?? '').replace(/^refs\/heads\//, '')

// Pure. Environment names reported as omitted by `orca ... --json` in `result.hostScope`.
export function omittedEnvironments(hostScope) {
  const seen = new Set()
  for (const entry of hostScope?.omittedHostSelectors ?? []) {
    if (typeof entry?.selector !== 'string') continue
    const m = /^--environment\s+(.+)$/.exec(entry.selector.trim())
    const name = m?.[1]?.trim()
    if (name && !name.startsWith('-') && !/[\0\r\n]/.test(name)) seen.add(name)
  }
  return [...seen]
}

const usableRows = (worktrees) => (worktrees ?? []).filter((w) => w && w.path && !w.isArchived)
// Rows of a paired environment carry its name; local rows have none.
const pick = (w) => (w.environment ? { path: w.path, environment: w.environment } : { path: w.path })

// Pure. The row whose `id` (`<repo-id>::<path>`) is the context's `workspaceId`: { path, environment? }, or
// null when the context has no id or no row carries it. An id is unique, so it beats any name match.
const workspaceIdOf = (ctx) => (typeof ctx?.workspaceId === 'string' && ctx.workspaceId ? ctx.workspaceId : null)
export function matchWorkspaceId(worktrees, ctx) {
  const id = workspaceIdOf(ctx)
  const hit = id ? usableRows(worktrees).find((w) => w.id === id) : null
  return hit ? pick(hit) : null
}

// Pure matcher over `orca worktree list` rows by branch and display name. Returns { path, environment? }
// or { error } saying why not; `none: true` marks "nothing matched" (as opposed to "several matched").
export function matchWorktree(worktrees, ctx) {
  const rows = usableRows(worktrees)
  const branch = stripRef(ctx?.branch)
  const name = String(ctx?.displayName ?? '')
  const label = branch || name || 'the focused workspace'
  // Exact: same branch (refs/heads/ ignored) and same display name. A detached HEAD has no branch,
  // so only the display name can tell worktrees apart.
  const exact = rows.filter((w) => stripRef(w.branch) === branch && w.displayName === name)
  if (exact.length === 1) return pick(exact[0])
  if (exact.length > 1) return { error: `${exact.length} worktrees match ${branch ? `branch ${branch}` : `name ${name}`}. Open a terminal in the one you want.` }
  // Loose: the display name may have been renamed after the context was read; accept a unique branch.
  const byBranch = branch ? rows.filter((w) => stripRef(w.branch) === branch) : []
  if (byBranch.length === 1) return pick(byBranch[0])
  if (byBranch.length > 1) return { error: `${byBranch.length} worktrees match branch ${branch}. Open a terminal in the one you want.` }
  const byName = name ? rows.filter((w) => w.displayName === name) : []
  if (byName.length === 1) return pick(byName[0])
  if (byName.length > 1) return { error: `${byName.length} worktrees match name ${name}. Open a terminal in the one you want.` }
  return { error: `No Orca worktree matches ${label}.`, none: true }
}

// The same CLI listing on every paired environment the local one left out (`result.hostScope`), in parallel:
// [{ environment, res }].
const listOmitted = (args, hostScope) =>
  Promise.all(omittedEnvironments(hostScope).map(async (environment) => ({ environment, res: await orcaJson([...args, '--environment', environment]) })))

// 1) A terminal id of the context in `orca terminal list`: local runtime first, then paired environments.
// The context's terminals are live ones of the focused workspace, so a local miss means it is not local; a
// failed local listing proves nothing and goes straight to the worktree list, as it always did.
// Returns { path, environment } or null.
async function fromTerminals(ids) {
  const hit = (res) => (res.result?.terminals ?? []).find((t) => ids.has(t.handle) || ids.has(t.ptyId))?.worktreePath
  const local = await orcaJson(['terminal', 'list'])
  if (local.ok === false) return null
  const localPath = hit(local)
  if (localPath) return { path: localPath, environment: null }
  for (const { environment, res } of await listOmitted(['terminal', 'list'], local.result?.hostScope)) {
    const path = hit(res)
    if (path) return { path, environment }
  }
  return null
}

// 2) `orca worktree list`. Local rows always win, so a local workspace resolves exactly as before paired
// environments existed, and those are listed only when the local rows cannot answer:
// workspaceId (local, then remote), then branch + display name (local, then remote).
// Returns { path, environment } or { error }.
async function fromWorktrees(ctx) {
  const local = await orcaJson(['worktree', 'list'])
  if (local.ok === false || !Array.isArray(local.result?.worktrees)) return { error: 'Could not read the worktree list from the orca CLI.' }
  const localRows = local.result.worktrees
  const localId = matchWorkspaceId(localRows, ctx)
  if (localId) return localId
  let remote = null
  const remoteRows = async () => {
    remote ??= await listOmitted(['worktree', 'list'], local.result.hostScope)
    return remote.flatMap(({ environment, res }) => (res.result?.worktrees ?? []).map((w) => ({ ...w, environment })))
  }
  // A remote workspaceId must beat a local name match: a remote worktree often shares its branch with a local
  // one. The cost is listing the paired environments when the id matches no local row.
  if (workspaceIdOf(ctx)) {
    const remoteId = matchWorkspaceId(await remoteRows(), ctx)
    if (remoteId) return remoteId
  }
  const byName = matchWorktree(localRows, ctx)
  if (!byName.none) return byName
  const remoteByName = matchWorktree(await remoteRows(), ctx)
  if (!remoteByName.none) return remoteByName
  const failed = remote.filter(({ res }) => res.ok === false || !Array.isArray(res.result?.worktrees)).map((r) => r.environment)
  return { error: failed.length ? `${byName.error} Could not read the worktrees of ${failed.join(', ')}.` : byName.error }
}

let pathCache = { key: null, path: null, environment: null, error: null, at: 0 }

// Returns { path, environment, error }: exactly one of path / error is non-null.
// `environment` is null for the local Orca runtime, or the `--environment` name of a paired remote server.
export async function resolveActiveWorktree(orca) {
  const ctx = await orca.host.call('workspace.readContext', {})
  if (!ctx) return { path: null, environment: null, error: 'No workspace is focused.' }
  const key = JSON.stringify(ctx)
  if (pathCache.key === key && (pathCache.path || Date.now() - pathCache.at < WORKTREE_AMBIGUITY_TTL_MS)) {
    return { path: pathCache.path, environment: pathCache.environment, error: pathCache.error }
  }
  // Terminal ids are CLI handles (term_...); the CLI terminal list maps them to a worktree path.
  const ids = new Set((ctx.terminals ?? []).map((t) => t.id))
  const r = (ids.size > 0 ? await fromTerminals(ids) : null) ?? await fromWorktrees(ctx)
  const out = { path: r.path ?? null, environment: r.path ? r.environment ?? null : null, error: r.path ? null : r.error }
  pathCache = { key, ...out, at: Date.now() }
  return out
}

export function resetPathCache() {
  pathCache = { key: null, path: null, environment: null, error: null, at: 0 }
}

export const inside = (dir, root) => Boolean(dir) && (dir === root || dir.startsWith(`${root}/`))
