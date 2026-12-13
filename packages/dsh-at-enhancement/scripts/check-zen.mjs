// node scripts/check-zen.mjs <built zen root> <installed DSH entrypoint>
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { apply } from '../lib/index.js'

const inputs = process.argv.slice(2)
assert.ok(inputs.length === 2 && inputs.every(Boolean),
  'Usage: node scripts/check-zen.mjs <built Zen root> <installed DSH entrypoint or DSH package.json>')
const [zen, entrypoint] = inputs.map(arg => resolve(arg))
const { createDraftFileCandidates } = await import(pathToFileURL(join(zen, 'lib/new-conversation/draft-file-candidates.js')))

test('Zen combines scoped At candidates with revocable grants and native workspace search', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'at-zen-')))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const root = join(parent, 'workspace')
  const grant = join(parent, 'shared notes')
  await mkdir(root)
  await mkdir(grant)
  const file = join(grant, 'one file.md')
  await writeFile(file, '')
  await writeFile(join(root, 'native.md'), '')
  const services = new Map([['profileContext', { dir: parent }]])
  const dispose = []
  apply({
    get: name => services.get(name),
    provide: (name, value) => services.set(name, value),
    effect: fn => dispose.push(fn()),
    webServer: { register: () => () => {} },
  })
  const registry = () => ({ get: id => id === 'ws' ? { path: root } : undefined })
  const external = () => services.get('draftExternalFileReferences')
  const local = createDraftFileCandidates(registry, entrypoint, external)
  let grants = []
  const remote = createDraftFileCandidates(registry, entrypoint, external, true, async () => grants)
  const list = (fn, query) => fn({ workspaceId: 'ws', query }, new AbortController().signal, 'device')
  const expected = [{ path: file, kind: 'file', external: true }]
  assert.deepEqual(await list(local, file), expected)
  assert.deepEqual(await list(remote, file), [])
  assert.deepEqual(await list(remote, `${parent}/`), [
    { path: root, kind: 'directory', external: true, browseOnly: true },
  ])
  grants = [grant]
  assert.deepEqual(await list(remote, file), expected)
  grants = []
  assert.deepEqual(await list(remote, file), [])
  for (const release of dispose) release()
  assert.deepEqual(await list(local, file), [])
  assert.deepEqual(await list(remote, 'native'), [{ path: 'native.md', kind: 'file' }])
})
