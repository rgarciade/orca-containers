// Which Orca worktree is focused, and the path helpers shared by the scope rules.
import { orcaJson } from './exec.mjs'

const WORKTREE_AMBIGUITY_TTL_MS = 5000 // an unresolved lookup is retried at most this often

// Maps the active workspace context to a worktree path. The host gives no path (and `orca worktree
// show --worktree active` follows the CLI's cwd, not the focused workspace), so we match:
// 1) terminal ids of the context -> `orca terminal list` -> worktreePath (authoritative);
// 2) branch + display name against `orca worktree list`, only when exactly one worktree fits.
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

// Pure matcher over `orca worktree list` rows. Returns { path, environment? } or { error } saying why not.
export function matchWorktree(worktrees, ctx) {
  const rows = (worktrees ?? []).filter((w) => w && w.path && !w.isArchived)
  const branch = stripRef(ctx?.branch)
  const name = String(ctx?.displayName ?? '')
  const label = branch || name || 'the focused workspace'
  const pick = (w) => (w.environment ? { path: w.path, environment: w.environment } : { path: w.path })
  // Authoritative when present: `workspaceId` matches the worktree's `id` (`<repo-id>::<path>`).
  const id = typeof ctx?.workspaceId === 'string' && ctx.workspaceId ? ctx.workspaceId : null
  if (id) {
    const byId = rows.filter((w) => w.id === id)
    if (byId.length === 1) return pick(byId[0])
    if (byId.length > 1) return { error: `${byId.length} worktrees match ${label}. Open a terminal in the one you want.` }
  }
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
  return { error: `No Orca worktree matches ${label}.` }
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
  let found = null
  let environment = null
  let error = null
  // Terminal ids are CLI handles (term_...); the CLI terminal list maps them to a worktree path.
  const ids = new Set((ctx.terminals ?? []).map((t) => t.id))
  if (ids.size > 0) {
    const terminals = await orcaJson(['terminal', 'list'])
    const findHit = (res) => (res.result?.terminals ?? []).find((t) => ids.has(t.handle) || ids.has(t.ptyId))
    const hit = findHit(terminals)
    if (hit?.worktreePath) {
      found = hit.worktreePath
    } else {
      const envs = omittedEnvironments(terminals.result?.hostScope)
      if (envs.length > 0) {
        const remotes = await Promise.all(envs.map(async (env) => ({ env, res: await orcaJson(['terminal', 'list', '--environment', env]) })))
        for (const { env, res } of remotes) {
          const remoteHit = findHit(res)
          if (remoteHit?.worktreePath) { found = remoteHit.worktreePath; environment = env; break }
        }
      }
    }
  }
  if (!found) {
    const list = await orcaJson(['worktree', 'list'])
    if (list.ok === false || !list.result?.worktrees) {
      error = 'Could not read the worktree list from the orca CLI.'
    } else {
      const envs = omittedEnvironments(list.result.hostScope)
      const rows = [...list.result.worktrees]
      if (envs.length > 0) {
        const remotes = await Promise.all(envs.map(async (env) => ({ env, res: await orcaJson(['worktree', 'list', '--environment', env]) })))
        for (const { env, res } of remotes) {
          for (const w of res.result?.worktrees ?? []) rows.push({ ...w, environment: env })
        }
      }
      ;({ path: found = null, environment = null, error = null } = matchWorktree(rows, ctx))
    }
  }
  pathCache = { key, path: found, environment, error, at: Date.now() }
  return { path: found, environment, error }
}

export function resetPathCache() {
  pathCache = { key: null, path: null, environment: null, error: null, at: 0 }
}

export const inside = (dir, root) => Boolean(dir) && (dir === root || dir.startsWith(`${root}/`))
