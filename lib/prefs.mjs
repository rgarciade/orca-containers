// Panel preferences kept in the plugin's storage (the panel itself has none).
import { existsSync } from 'node:fs'
import { orcaLists } from './scope.mjs'

const LOGS_HEIGHT_KEY = 'logsHeight'
const LOGS_HEIGHT_MIN = 120 // keep in step with the panel's limits
const LOGS_HEIGHT_MAX = 4000
const isHeight = (h) => Number.isInteger(h) && h >= LOGS_HEIGHT_MIN && h <= LOGS_HEIGHT_MAX

// The chosen log box height in px, null for automatic. A valid `height` (or null) in the input is saved first.
export async function logsHeightPref(orca, input) {
  const next = input?.height
  if (next === null || isHeight(next)) {
    try {
      if (next === null) await orca.host.call('storage.delete', { key: LOGS_HEIGHT_KEY })
      else await orca.host.call('storage.set', { key: LOGS_HEIGHT_KEY, value: next })
    } catch { /* best-effort */ }
    return { height: next }
  }
  try {
    const { value } = await orca.host.call('storage.get', { key: LOGS_HEIGHT_KEY })
    if (isHeight(value)) return { height: value }
  } catch { /* automatic */ }
  return { height: null }
}

// ---- Collapsed groups of the "All" tree, and of the engine switcher (`engines`) ----
const COLLAPSED_KEY = 'collapsedGroups'
const COLLAPSED_MAX = 500 // the oldest are forgotten first
const GROUP_KEY = /^(engines|other|individual|[pwo]:[^]{0,1000})$/
const groupKeysIn = (list) => (Array.isArray(list) ? list.filter((k) => typeof k === 'string' && GROUP_KEY.test(k)) : [])

// Pure. Drops the keys whose project, worktree or Compose folder no longer exists. Not being in the tree is not
// enough: a worktree leaves it on `compose down`. Nothing is dropped unless the Orca lists are complete.
export function pruneCollapsed(keys, { worktrees, repos, complete }, exists = existsSync) {
  if (!complete) return keys
  const paths = new Set(worktrees.filter((w) => w && !w.isArchived).map((w) => w.path))
  const repoIds = new Set(repos.map((r) => r.id))
  return keys.filter((key) => {
    const id = key.slice(2)
    if (key.startsWith('w:')) return paths.has(id)
    if (key.startsWith('p:')) return id === '' || repoIds.has(id) // '' is the "Unknown project" group
    if (!key.startsWith('o:')) return true
    try {
      const workdir = decodeURIComponent(id).split('\0')[1]
      return !workdir || exists(workdir)
    } catch { return false }
  })
}

let collapsedQueue = Promise.resolve() // one read-modify-write at a time

// With `collapse` or `expand` in the input those keys are saved; without, the saved list is cleaned up and
// returned: { collapsed }. `collapsed` is missing when the storage cannot be read.
export function collapsedPref(orca, input, { lists = () => orcaLists(true), exists = existsSync } = {}) {
  const next = collapsedQueue.then(async () => {
    try {
      const { value } = await orca.host.call('storage.get', { key: COLLAPSED_KEY })
      const saved = groupKeysIn(value)
      let keys
      if (input?.collapse || input?.expand) {
        const drop = new Set([...groupKeysIn(input.collapse), ...groupKeysIn(input.expand)])
        keys = [...saved.filter((k) => !drop.has(k)), ...groupKeysIn(input.collapse)].slice(-COLLAPSED_MAX)
      } else {
        keys = saved.length ? pruneCollapsed(saved, await lists(), exists) : saved
      }
      if (keys.join('\n') !== saved.join('\n')) {
        try { await orca.host.call('storage.set', { key: COLLAPSED_KEY, value: keys }) } catch { /* best-effort */ }
      }
      return { collapsed: keys }
    } catch { return {} }
  })
  collapsedQueue = next
  return next
}
