// The remembered collapsed groups of the "All" tree and the clean-up of the ones that no longer exist.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { collapsedPref, pruneCollapsed } from '../lib/prefs.mjs'

const lists = { complete: true, worktrees: [{ path: '/w' }, { path: '/old', isArchived: true }], repos: [{ id: 'r' }] }
const compose = (workdir) => `o:${encodeURIComponent(`web\0${workdir}`)}`
const exists = (dir) => dir === '/here'
const alive = ['engines', 'other', 'individual', 'p:r', 'p:', 'w:/w', compose('/here'), compose('')]
const dead = ['p:gone', 'w:/gone', 'w:/old', compose('/gone'), 'o:%']

const storage = (value) => {
  const data = new Map(value ? [['collapsedGroups', value]] : [])
  let writes = 0
  return {
    data, writes: () => writes,
    host: { call: async (method, params) => {
      if (method === 'storage.set') { writes++; data.set(params.key, params.value) }
      return { value: data.get(params.key) }
    } }
  }
}
const deps = { lists: async () => lists, exists }

describe('pruneCollapsed', () => {
  test('drops only what no longer exists', () => {
    assert.deepEqual(pruneCollapsed([...alive, ...dead], lists, exists), alive)
  })

  test('drops nothing when the Orca lists are incomplete', () => {
    assert.deepEqual(pruneCollapsed(dead, { ...lists, complete: false }, exists), dead)
  })
})

describe('collapsedPref', () => {
  test('cleans up the saved list when it is read, and writes only if something changed', async () => {
    const store = storage(['w:/w', 'w:/gone'])
    assert.deepEqual(await collapsedPref(store, {}, deps), { collapsed: ['w:/w'] })
    assert.deepEqual(await collapsedPref(store, {}, deps), { collapsed: ['w:/w'] })
    assert.equal(store.writes(), 1)
  })

  test('still returns the list when it cannot be written back', async () => {
    const readOnly = { host: { call: async (method) => { if (method === 'storage.set') throw new Error('full'); return { value: ['w:/w', 'w:/gone'] } } } }
    assert.deepEqual(await collapsedPref(readOnly, {}, deps), { collapsed: ['w:/w'] })
  })

  test('applies changes in order, ignoring anything that is not a group key', async () => {
    const store = storage()
    await Promise.all([
      collapsedPref(store, { collapse: ['w:/a', 'w:/b', 'nope', 7] }, deps),
      collapsedPref(store, { collapse: ['other', 'engines'] }, deps),
      collapsedPref(store, { expand: ['w:/a'] }, deps)
    ])
    assert.deepEqual(store.data.get('collapsedGroups'), ['w:/b', 'other', 'engines'])
  })

  test('keeps at most 500 keys, forgetting the oldest', async () => {
    const store = storage()
    const { collapsed } = await collapsedPref(store, { collapse: Array.from({ length: 501 }, (_, i) => `w:/${i}`) }, deps)
    assert.equal(collapsed.length, 500)
    assert.equal(collapsed[0], 'w:/1')
  })

  test('survives a failing storage', async () => {
    const broken = { host: { call: async () => { throw new Error('unavailable') } } }
    assert.deepEqual(await collapsedPref(broken, {}, deps), {})
    assert.deepEqual(await collapsedPref(broken, { collapse: ['other'] }, deps), {})
  })
})
