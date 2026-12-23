// dsh-at-enhancement · 外部文件引用核心逻辑行为测试
//
// 运行：node --test test/external-file-references.test.mjs
// 覆盖：路径展开 / 外部查询判定 / 逐级目录枚举 / 包装透传与合并 / 开关 / 还原 / 挂载。
import './environment.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { apply } from '../lib/index.js'
import {
  expandSpecial,
  isExternalQuery,
  listExternal,
  mountExternalFileReferences,
  provideDraftExternalFileReferences,
  wrapFileReferences,
} from '../lib/external-file-references.js'

const SIGNAL = new AbortController().signal

/** 建一棵临时树：sub/ 目录、a.md、.hidden，返回根目录。 */
async function makeTree() {
  const root = await fs.mkdtemp(join(tmpdir(), 'dsh-at-enh-'))
  await fs.mkdir(join(root, 'sub'))
  await fs.writeFile(join(root, 'a.md'), 'hello')
  await fs.writeFile(join(root, '.hidden'), 'secret')
  return root
}

/** 按名称与类型建一棵扁平目录树，返回根目录。 */
async function makeNamedTree(spec) {
  const root = await fs.mkdtemp(join(tmpdir(), 'dsh-at-enh-pinyin-'))
  for (const [name, kind] of Object.entries(spec)) {
    const path = join(root, name)
    if (kind === 'directory') await fs.mkdir(path)
    else await fs.writeFile(path, '')
  }
  return root
}

test('expandSpecial：~ / ~/x / 绝对路径 / 空串', () => {
  assert.equal(expandSpecial('~'), homedir())
  assert.equal(expandSpecial('~/x'), join(homedir(), 'x'))
  assert.equal(expandSpecial('/a/b'), '/a/b')
  assert.equal(expandSpecial(''), '')
})

test('expandSpecial：反斜杠统一成 /', () => {
  assert.equal(expandSpecial('/a\\b\\c'), '/a/b/c')
})

test('isExternalQuery：相对路径与关键词不算外部，绝对/家目录算外部', () => {
  assert.equal(isExternalQuery('foo'), false)
  assert.equal(isExternalQuery('src/a'), false)
  assert.equal(isExternalQuery('/x'), true)
  assert.equal(isExternalQuery('~'), true)
  assert.equal(isExternalQuery('~/x'), true)
})

test('listExternal：目录列表包含子目录与文件、不含隐藏项', async () => {
  const root = await makeTree()
  try {
    const results = await listExternal(`${root}/`, SIGNAL)
    const names = results.map((item) => item.path.slice(root.length + 1))
    assert.ok(names.includes('sub'))
    assert.ok(names.includes('a.md'))
    assert.ok(!names.includes('.hidden'))
    const sub = results.find((item) => item.path === join(root, 'sub'))
    assert.equal(sub?.kind, 'directory')
    const file = results.find((item) => item.path === join(root, 'a.md'))
    assert.equal(file?.kind, 'file')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('listExternal：fragment 过滤返回 sub 目录候选', async () => {
  const root = await makeTree()
  try {
    const results = await listExternal(`${root}/su`, SIGNAL)
    assert.equal(results.length, 1)
    assert.equal(results[0].path, join(root, 'sub'))
    assert.equal(results[0].kind, 'directory')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('listExternal：fragment 过滤返回 a.md 文件候选', async () => {
  const root = await makeTree()
  try {
    const results = await listExternal(`${root}/a`, SIGNAL)
    assert.equal(results.length, 1)
    assert.equal(results[0].path, join(root, 'a.md'))
    assert.equal(results[0].kind, 'file')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('listExternal：fragment 以 . 开头时隐藏项可出现', async () => {
  const root = await makeTree()
  try {
    const results = await listExternal(`${root}/.`, SIGNAL)
    assert.ok(results.some((item) => item.path === join(root, '.hidden')))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('listExternal：不存在的目录返回空数组', async () => {
  const root = await makeTree()
  try {
    const results = await listExternal(`${root}/nope/`, SIGNAL)
    assert.deepEqual(results, [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('listExternal：maxResults 截断', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'dsh-at-enh-max-'))
  try {
    for (let i = 0; i < 6; i += 1) {
      await fs.writeFile(join(root, `f${i}.txt`), 'x')
    }
    const results = await listExternal(`${root}/`, SIGNAL, 2)
    assert.ok(results.length <= 2)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('listExternal：已 abort 的 signal 返回空数组', async () => {
  const root = await makeTree()
  try {
    const controller = new AbortController()
    controller.abort()
    const results = await listExternal(`${root}/`, controller.signal)
    assert.deepEqual(results, [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('RC2 remoteList delegates to the wrapped prototype with its session, signal and receiver', async (t) => {
  const agent = { sessionId: 'session' }
  class Provider {
    remoteList(...args) { return this.list(...args) }
    async list(...args) {
      assert.equal(this, provider)
      assert.deepEqual(args, [agent, 'workspace', SIGNAL])
      return [{ path: 'workspace', kind: 'directory' }]
    }
  }
  const provider = new Provider()
  const wrapper = wrapFileReferences(provider, () => ({ enabled: true }))
  t.after(() => wrapper.restore())
  assert.deepEqual(await provider.remoteList(agent, 'workspace', SIGNAL), [{ path: 'workspace', kind: 'directory' }])
  wrapper.restore()
  assert.equal(Object.hasOwn(provider, 'list'), false)
  assert.equal(provider.list, Provider.prototype.list)
})

test('wrapFileReferences：非外部查询原样透传', async () => {
  const base = { list: async () => [{ path: 'ws.md', kind: 'file' }] }
  const wrapper = wrapFileReferences(base, () => ({ enabled: true }))
  try {
    const results = await base.list(null, 'foo', SIGNAL)
    assert.deepEqual(results, [{ path: 'ws.md', kind: 'file' }])
  } finally {
    wrapper.restore()
  }
})

test('wrapFileReferences：~ 逐级补全含空格的绝对路径，重复候选优先保留原生结果', async (t) => {
  const dir = join(homedir(), 'project notes')
  await fs.mkdir(dir)
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(join(dir, 'file one.md'), '')
  await fs.writeFile(join(dir, 'file two.md'), '')
  const native = { path: join(dir, 'file two.md'), kind: 'file', label: 'native' }
  const base = { list: async (_, query) => query === '~' ? [] : [native] }
  const wrapper = wrapFileReferences(base, () => ({ enabled: true }))
  t.after(() => wrapper.restore())
  assert.deepEqual(await base.list(null, '~', SIGNAL), [{ path: dir, kind: 'directory' }])
  assert.deepEqual(await base.list(null, '~/project notes/fi', SIGNAL), [
    native, { path: join(dir, 'file one.md'), kind: 'file' },
  ])
})

test('wrapFileReferences：外部查询合并原生与外部绝对路径', async () => {
  const root = await makeTree()
  const base = { list: async () => [{ path: 'ws.md', kind: 'file' }] }
  const wrapper = wrapFileReferences(base, () => ({ enabled: true }))
  try {
    const results = await base.list(null, `${root}/`, SIGNAL)
    const paths = results.map((item) => item.path)
    assert.ok(paths.includes('ws.md'))
    assert.ok(paths.includes(join(root, 'a.md')))
    assert.ok(paths.includes(join(root, 'sub')))
  } finally {
    wrapper.restore()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('wrapFileReferences：enabled=false 时只返回原样结果', async () => {
  const root = await makeTree()
  const base = { list: async () => [{ path: 'ws.md', kind: 'file' }] }
  const wrapper = wrapFileReferences(base, () => ({ enabled: false }))
  try {
    const results = await base.list(null, `${root}/`, SIGNAL)
    assert.deepEqual(results, [{ path: 'ws.md', kind: 'file' }])
  } finally {
    wrapper.restore()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('wrapFileReferences：base 抛错时外部查询仍返回外部结果', async () => {
  const root = await makeTree()
  const warnings = []
  const base = {
    list: async () => {
      throw new Error('boom')
    },
  }
  const wrapper = wrapFileReferences(base, () => ({ enabled: true }), (message) => warnings.push(message))
  try {
    const results = await base.list(null, `${root}/`, SIGNAL)
    assert.ok(results.some((item) => item.path === join(root, 'a.md')))
    assert.equal(warnings.length, 1)
  } finally {
    wrapper.restore()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('wrapFileReferences：重复包装守卫且 restore 恢复原行为', async () => {
  const root = await makeTree()
  const base = { list: async () => [{ path: 'ws.md', kind: 'file' }] }
  const first = wrapFileReferences(base, () => ({ enabled: true }))
  const wrappedOnce = base.list
  const second = wrapFileReferences(base, () => ({ enabled: true }))
  try {
    // 第二次包装直接返回空 restore，且不重复替换 list
    assert.equal(base.list, wrappedOnce)
    second.restore()
    assert.equal(base.list, wrappedOnce)
    const merged = await base.list(null, `${root}/`, SIGNAL)
    assert.ok(merged.some((item) => item.path === join(root, 'a.md')))
  } finally {
    first.restore()
    await fs.rm(root, { recursive: true, force: true })
  }
  // restore 后回到原行为：外部查询只返回原生结果
  const restored = await base.list(null, `${root}/`, SIGNAL)
  assert.deepEqual(restored, [{ path: 'ws.md', kind: 'file' }])
})

test('mountExternalFileReferences：provider 就绪后标记 active 并替换 list', async () => {
  const fakeBase = { list: async () => [] }
  const originalList = fakeBase.list
  const ctx = {
    inject(_deps, callback) {
      callback({ fileReferences: fakeBase })
    },
    logger: { warn() {} },
  }
  const mount = mountExternalFileReferences(ctx, () => ({ enabled: true }))
  assert.equal(mount.status().provider, 'active')
  assert.equal(mount.status().enabled, true)
  assert.notEqual(fakeBase.list, originalList)
})

test('mountExternalFileReferences：缺 inject 时旁路为 missing', () => {
  const ctx = { logger: { warn() {} } }
  const mount = mountExternalFileReferences(ctx, () => ({ enabled: true }))
  assert.equal(mount.status().provider, 'missing')
})

function mountDraftService(readSettings = () => ({ enabled: true })) {
  let service
  const effects = []
  provideDraftExternalFileReferences({
    provide(name, value) {
      assert.equal(name, 'draftExternalFileReferences')
      service = value
    },
    effect(register) { effects.push(register()) },
  }, readSettings)
  assert.ok(service)
  return { service, dispose: () => effects.forEach((cleanup) => cleanup()) }
}

async function scopedTree(t) {
  const dir = await makeTree()
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const parent = await fs.realpath(dir)
  return { parent, workspace: { root: join(parent, 'sub'), excludedDirectories: ['.git', 'node_modules'] } }
}

function mountHost(dir) {
  let service, update
  apply({
    get(name) { return name === 'profileContext' ? { dir } : undefined },
    webServer: { register({ path, handler }) {
      if (path.endsWith('/config')) update = handler
      return () => {}
    } },
    provide(name, value) {
      assert.equal(name, 'draftExternalFileReferences')
      service = value
    },
  })
  return {
    service,
    setEnabled(enabled) {
      const request = Object.assign([JSON.stringify({ enabled })], { method: 'POST' })
      return new Promise(resolve => update(request, {
        writeHead(status) { this.status = status },
        end(body) { resolve({ status: this.status, ...JSON.parse(body) }) },
      }))
    },
  }
}

test('draft-only Hosts keep separate profiles when a second Host mounts before the first saves', async (t) => {
  const { parent, workspace } = await scopedTree(t)
  const first = mountHost(parent)
  const second = mountHost(workspace.root)
  const rows = [{ path: join(parent, 'a.md'), kind: 'file' }]
  const query = `${parent}/a.`
  assert.deepEqual(await first.service.list(query, SIGNAL), rows)
  assert.equal((await first.setEnabled(false)).status, 200)
  assert.equal((await second.setEnabled(true)).status, 200)
  assert.equal(await mountHost(parent).service.list(query, SIGNAL), undefined)
  assert.deepEqual(await mountHost(workspace.root).service.list(query, SIGNAL), rows)
})

test('failed config writes leave the live draft provider disabled', async (t) => {
  const { parent } = await scopedTree(t)
  const host = mountHost(parent)
  const { statePath } = await host.setEnabled(false)
  await fs.rename(dirname(statePath), join(parent, 'previous'))
  await fs.writeFile(dirname(statePath), 'not a directory')
  assert.equal((await host.setEnabled(true)).status, 500)
  assert.equal(await host.service.list(`${parent}/a`, SIGNAL), undefined)
})

test('draft service consults the live switch and rejects retained calls after disposal', async (t) => {
  const { parent, workspace } = await scopedTree(t)
  let enabled = false
  const { service, dispose } = mountDraftService(() => ({ enabled }))
  const query = `${parent}/`
  assert.equal(await service.list(query, SIGNAL), undefined)
  assert.equal(await service.list(query, SIGNAL, workspace), undefined)
  enabled = true
  assert.deepEqual(await service.list(query, SIGNAL), await listExternal(query, SIGNAL))
  assert.equal(await service.list('relative/file', SIGNAL, workspace), undefined)
  assert.equal(await service.list('/bad\0path', SIGNAL, workspace), undefined)
  assert.deepEqual(await service.list(`${parent}/does-not-exist/`, SIGNAL), [])
  assert.deepEqual(await service.list(query, AbortSignal.abort(), workspace), [])
  const pending = service.list(`${workspace.root}/`, SIGNAL, workspace)
  enabled = false
  assert.equal(await pending, undefined)
  enabled = true
  dispose()
  assert.equal(await service.list(query, SIGNAL), undefined)
})

test('remote draft lists only in-root entries and excludes symlinks, traversal and ignored directories', async (t) => {
  const { parent, workspace } = await scopedTree(t)
  const { root } = workspace
  const { service } = mountDraftService()
  await fs.mkdir(join(root, 'nested'))
  await fs.mkdir(join(root, '.git'))
  await fs.mkdir(join(root, 'node_modules'))
  await fs.writeFile(join(root, 'z.md'), 'workspace')
  await fs.symlink(parent, join(root, 'outside'), 'dir')
  await fs.symlink(join(root, 'nested'), join(root, 'inside'), 'dir')
  await fs.symlink(join(parent, 'a.md'), join(root, 'outside.md'), 'file')
  await fs.symlink(root, join(parent, 'alias'), 'dir')
  const expected = [{ path: join(root, 'nested'), kind: 'directory' }, { path: join(root, 'z.md'), kind: 'file' }]
  assert.deepEqual(await service.list(`${root}/`, SIGNAL, workspace), expected)
  assert.deepEqual(await service.list(`${root}/z`, SIGNAL, workspace), [expected[1]])
  for (const query of [`${root}/outside/`, `${root}/inside/`, `${root}/../`, `${root}/.git/`,
    `${root}/node_modules/`, `${parent}/alias/`, `${root}-sibling/`]) {
    assert.deepEqual(await service.list(query, SIGNAL, workspace), [], query)
  }
  const alias = join(parent, 'alias')
  assert.deepEqual(await service.list(`${alias}/`, SIGNAL, { ...workspace, root: alias }), [])
  assert.ok((await service.list(`${root}/`, SIGNAL)).some(({ path }) => path === join(root, 'outside')))
})

test('remote draft infers one browse-only child from the registered root without filesystem calls', async (t) => {
  const { parent } = await scopedTree(t)
  const root = join(parent, 'missing', 'node_modules')
  const workspace = { root, excludedDirectories: ['node_modules'] }
  const { service } = mountDraftService()
  t.mock.method(fs, 'realpath', () => { throw new Error('unexpected realpath') })
  t.mock.method(fs, 'readdir', () => { throw new Error('unexpected readdir') })
  t.mock.method(fs, 'open', () => { throw new Error('unexpected open') })
  assert.deepEqual(await service.list(`${parent}/mi`, SIGNAL, workspace), [
    { path: dirname(root), kind: 'directory', browseOnly: true },
  ])
  assert.deepEqual(await service.list(`${dirname(root)}/`, SIGNAL, workspace), [
    { path: root, kind: 'directory', browseOnly: true },
  ])
  assert.deepEqual(await service.list(`${parent}/unknown`, SIGNAL, workspace), [])
  for (const key of ['realpath', 'readdir', 'open']) assert.equal(fs[key].mock.callCount(), 0)
})

test('remote draft expands the Host home only when it is associated with the registered root', async (t) => {
  const { parent, workspace } = await scopedTree(t)
  const { service } = mountDraftService()
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const savedHome = process.env[homeKey]
  t.after(() => {
    if (savedHome === undefined) delete process.env[homeKey]
    else process.env[homeKey] = savedHome
  })
  process.env[homeKey] = parent
  await fs.writeFile(join(workspace.root, 'inside.md'), 'workspace')
  const next = [{ path: workspace.root, kind: 'directory', browseOnly: true }]
  assert.deepEqual(await service.list('~', SIGNAL, workspace), next)
  assert.deepEqual(await service.list('~/', SIGNAL, workspace), next)
  assert.deepEqual(await service.list(`~/${basename(workspace.root)}/`, SIGNAL, workspace), [
    { path: join(workspace.root, 'inside.md'), kind: 'file' },
  ])
  assert.deepEqual(await service.list('~/a', SIGNAL), [{ path: join(parent, 'a.md'), kind: 'file' }])
  process.env[homeKey] = workspace.root
  assert.deepEqual(await service.list('~/i', SIGNAL, workspace), [
    { path: join(workspace.root, 'inside.md'), kind: 'file' },
  ])
  process.env[homeKey] = join(parent, 'unrelated')
  assert.deepEqual(await service.list('~/', SIGNAL, workspace), [])
})

test('remote draft discards rows when a directory or candidate is replaced during enumeration', async (t) => {
  const { parent, workspace } = await scopedTree(t)
  const { root } = workspace
  const { service } = mountDraftService()
  const nested = join(root, 'nested')
  const file = join(nested, 'row.md')
  await fs.mkdir(nested)
  await fs.writeFile(file, 'inside')
  const readdir = fs.readdir
  const spy = t.mock.method(fs, 'readdir', async (...args) => {
    const rows = await readdir(...args)
    await fs.unlink(file)
    await fs.symlink(join(parent, 'a.md'), file, 'file')
    return rows
  })
  assert.deepEqual(await service.list(`${nested}/`, SIGNAL, workspace), [])
  assert.equal(spy.mock.callCount(), 1)
  spy.mock.mockImplementation(async (...args) => {
    const rows = await readdir(...args)
    await fs.rename(nested, join(root, 'moved'))
    await fs.symlink(parent, nested, 'dir')
    return rows
  })
  assert.deepEqual(await service.list(`${nested}/`, SIGNAL, workspace), [])
  assert.equal(spy.mock.callCount(), 2)
})

test('listExternal：外部路径末段支持拼音全拼、末音节截断、首字母与 ü=v', async (t) => {
  const root = await makeNamedTree({
    '协调方案': 'directory',
    '协调者.md': 'file',
    '修改协调者.md': 'file',
    '绿色旅行.md': 'file',
    '其他.md': 'file',
    '.协调隐藏.md': 'file',
  })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const names = async (query) => (await listExternal(`${root}/${query}`, SIGNAL))
    .map((item) => item.path.slice(root.length + 1))

  assert.deepEqual(await names('xietiao'), ['协调方案', '协调者.md', '修改协调者.md'])
  assert.deepEqual(await names('xiet'), ['协调方案', '协调者.md', '修改协调者.md'])
  assert.deepEqual(await names('xgxt'), ['修改协调者.md'])
  assert.deepEqual(await names('xtz'), ['修改协调者.md', '协调者.md'])
  assert.deepEqual(await names('xiediao'), [])
  assert.deepEqual(await names('ietiao'), [])
  assert.deepEqual(await names('LVSE'), ['绿色旅行.md'])
  assert.deepEqual(await names('lvse'), ['绿色旅行.md'])
  assert.deepEqual(await names('lüse'), [])
  assert.deepEqual(await names('x'), [])
})

test('listExternal：按原文前缀>原文包含>全拼前缀>全拼包含>首字母排序', async (t) => {
  const root = await makeNamedTree({
    'fang.md': 'file',
    'x-fang.md': 'file',
    '方案.md': 'file',
    '修改方案.md': 'file',
    '飞爱南国.md': 'file',
    'z-其他.md': 'file',
  })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const results = await listExternal(`${root}/fang`, SIGNAL)
  assert.deepEqual(results.map((item) => item.path.slice(root.length + 1)), [
    'fang.md',
    'x-fang.md',
    '方案.md',
    '修改方案.md',
    '飞爱南国.md',
  ])
  const limited = await listExternal(`${root}/fang`, SIGNAL, 2)
  assert.deepEqual(limited.map((item) => item.path.slice(root.length + 1)), [
    'fang.md',
    'x-fang.md',
  ])
})

test('listExternal：在截断前完成拼音评分，高优先匹配不会被前置名称挤掉', async (t) => {
  const root = await makeNamedTree({
    'a0.md': 'file',
    'a1.md': 'file',
    'a2.md': 'file',
    'a-xietiao.md': 'file',
    'xietiao.md': 'file',
    '协调方案.md': 'file',
    '修改协调者.md': 'file',
  })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const names = async (query, maxResults) => (await listExternal(`${root}/${query}`, SIGNAL, maxResults))
    .map((item) => item.path.slice(root.length + 1))

  assert.deepEqual(await names('xietiao', 1), ['xietiao.md'])
  assert.deepEqual(await names('xietiao', 2), ['xietiao.md', 'a-xietiao.md'])
  assert.deepEqual(await names('xietiao', 4), [
    'xietiao.md',
    'a-xietiao.md',
    '协调方案.md',
    '修改协调者.md',
  ])
  assert.deepEqual(await names('xgxt', 1), ['修改协调者.md'])
})

test('listExternal：~ 与 ~/ 路径末段支持拼音匹配', async (t) => {
  const dir = join(homedir(), '协调方案')
  await fs.mkdir(dir)
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(join(dir, '修改协调者.md'), '')

  assert.deepEqual(await listExternal('~/xietiao', SIGNAL), [{ path: dir, kind: 'directory' }])
  assert.deepEqual(await listExternal('~/协调方案/xietiao', SIGNAL), [
    { path: join(dir, '修改协调者.md'), kind: 'file' },
  ])
  assert.deepEqual(await listExternal('~/xiediao', SIGNAL), [])
})

test('wrapFileReferences：外部查询通过拼音匹配返回末段候选', async (t) => {
  const root = await makeNamedTree({ '协调方案.md': 'file' })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const base = { list: async () => [] }
  const wrapper = wrapFileReferences(base, () => ({ enabled: true }))
  t.after(() => wrapper.restore())
  assert.deepEqual(await base.list(null, `${root}/xietiao`, SIGNAL), [
    { path: join(root, '协调方案.md'), kind: 'file' },
  ])
})

test('wrapFileReferences：并发查询不同目录时结果互不干扰', async (t) => {
  const a = await makeNamedTree({ '协调方案.md': 'file' })
  const b = await makeNamedTree({ '修改协调者.md': 'file' })
  t.after(() => Promise.all([
    fs.rm(a, { recursive: true, force: true }),
    fs.rm(b, { recursive: true, force: true }),
  ]))
  const base = { list: async () => [] }
  const wrapper = wrapFileReferences(base, () => ({ enabled: true }))
  t.after(() => wrapper.restore())

  const [first, second, third] = await Promise.all([
    base.list(null, `${a}/xietiao`, SIGNAL),
    base.list(null, `${b}/xietiao`, SIGNAL),
    base.list(null, `${a}/xietiao`, SIGNAL),
  ])
  assert.deepEqual(first, [{ path: join(a, '协调方案.md'), kind: 'file' }])
  assert.deepEqual(second, [{ path: join(b, '修改协调者.md'), kind: 'file' }])
  assert.deepEqual(third, [{ path: join(a, '协调方案.md'), kind: 'file' }])
})

test('draft service：受限草稿的外部末段与祖先目录支持拼音匹配', async (t) => {
  const parent = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'dsh-at-enh-pinyin-scoped-')))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const root = join(parent, '协调项目')
  await fs.mkdir(root)
  await fs.mkdir(join(root, '协调目录'))
  await fs.mkdir(join(root, '忽略协调'))
  await fs.mkdir(join(root, 'node_modules'))
  await fs.writeFile(join(root, '修改协调者.md'), '')
  await fs.writeFile(join(root, '其他.md'), '')
  await fs.writeFile(join(root, '.隐藏协调.md'), '')
  const workspace = { root, excludedDirectories: ['.git', 'node_modules', '忽略协调'] }
  const { service } = mountDraftService()
  const list = (query) => service.list(query, SIGNAL, workspace)

  assert.deepEqual(await list(`${root}/xietiao`), [
    { path: join(root, '协调目录'), kind: 'directory' },
    { path: join(root, '修改协调者.md'), kind: 'file' },
  ])
  assert.deepEqual(await list(`${root}/xiet`), [
    { path: join(root, '协调目录'), kind: 'directory' },
    { path: join(root, '修改协调者.md'), kind: 'file' },
  ])
  assert.deepEqual(await list(`${root}/xgxt`), [
    { path: join(root, '修改协调者.md'), kind: 'file' },
  ])
  assert.deepEqual(await list(`${root}/hulve`), [])
  assert.deepEqual(await list(`${root}/ietiao`), [])
  assert.deepEqual(await list(`${root}/xiediao`), [])

  assert.deepEqual(await list(`${parent}/xiet`), [
    { path: root, kind: 'directory', browseOnly: true },
  ])
  assert.deepEqual(await list(`${parent}/协调`), [
    { path: root, kind: 'directory', browseOnly: true },
  ])
  assert.deepEqual(await list(`${parent}/xiediao`), [])
})
