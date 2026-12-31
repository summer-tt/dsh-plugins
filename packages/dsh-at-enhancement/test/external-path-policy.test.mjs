// dsh-at-enhancement · 外部路径策略注入行为测试
//
// 运行：node --test test/external-path-policy.test.mjs
// 覆盖：reference/search-policy 注入、分数排序、截断前完整匹配、停用、回退、授权边界与生命周期。
import './environment.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { apply } from '../lib/index.js'

const SIGNAL = new AbortController().signal
const POLICY_EVENT = 'reference/search-policy'

async function makeTree(spec) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'dsh-at-enh-policy-')))
  for (const [name, kind] of Object.entries(spec)) {
    const path = join(root, name)
    if (kind === 'directory') await fs.mkdir(path)
    else await fs.writeFile(path, '')
  }
  return root
}

async function makeProfile(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-at-enh-profile-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

function policyCalls(host) {
  return host.eventCalls.filter(({ name }) => name === POLICY_EVENT)
}

function createHost({ profileDir, baseList, score, eventError = false, withBail = true, seed } = {}) {
  const eventCalls = []
  const scoreCalls = []
  const warnings = []
  const disposers = []
  const base = { list: baseList ?? (async () => []) }
  let draftService
  let configHandler

  const ctx = {
    get(name) {
      return name === 'profileContext' ? { dir: profileDir } : undefined
    },
    webServer: {
      register({ path, handler }) {
        if (path.endsWith('/config')) configHandler = handler
        return () => {}
      },
    },
    provide(name, value) {
      if (name === 'draftExternalFileReferences') draftService = value
      return () => {}
    },
    inject(deps, callback) {
      assert.deepEqual(deps, ['fileReferences'])
      const cleanup = callback({ fileReferences: base })
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return () => {}
    },
    effect(callback) {
      const cleanup = callback()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return () => {}
    },
    logger: {
      debug() {},
      info() {},
      warn(...args) {
        warnings.push(args.map((value) => value instanceof Error ? value.message : String(value)).join(' '))
      },
      error(...args) {
        warnings.push(args.map((value) => value instanceof Error ? value.message : String(value)).join(' '))
      },
    },
  }

  if (withBail) {
    ctx.bail = (...args) => {
      const offset = typeof args[0] === 'string' ? 0 : 1
      const name = args[offset]
      const payload = args[offset + 1]
      eventCalls.push({ name, payload })
      if (name !== POLICY_EVENT) return undefined
      if (eventError) {
        const failure = typeof eventError === 'function'
          ? eventError(payload)
          : eventError === true ? 'policy event failed' : eventError
        throw failure instanceof Error ? failure : new Error(String(failure))
      }
      if (typeof score !== 'function') return undefined
      return {
        score(candidateName) {
          scoreCalls.push({ query: payload?.query, name: candidateName })
          return score(candidateName, payload)
        },
      }
    }
  }

  apply(ctx, seed)

  return {
    base,
    get service() {
      return draftService
    },
    eventCalls,
    scoreCalls,
    warnings,
    setEnabled(enabled) {
      return new Promise((resolve, reject) => {
        try {
          const request = Object.assign([JSON.stringify({ enabled })], { method: 'POST' })
          configHandler(request, {
            status: 0,
            headersSent: false,
            writeHead(status) {
              this.status = status
              this.headersSent = true
              return this
            },
            end(body) {
              resolve({ status: this.status, ...JSON.parse(body) })
            },
          })
        } catch (error) {
          reject(error)
        }
      })
    },
    dispose() {
      for (const cleanup of disposers.splice(0).reverse()) {
        try {
          cleanup()
        } catch {
          /* 测试清理不掩盖原始断言 */
        }
      }
    },
  }
}

test('外部路径实际入口注入 reference/search-policy 并按策略分数排序', async (t) => {
  const root = await makeTree({
    '协调方案.md': 'file',
    '修改协调者.md': 'file',
    '协调目录': 'directory',
    'z-其他.md': 'file',
    '.协调隐藏.md': 'file',
  })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const profileDir = await makeProfile(t)
  const scores = new Map([
    ['协调方案.md', 470],
    ['协调目录', 440],
    ['修改协调者.md', 200],
    ['.协调隐藏.md', 9999],
  ])
  const host = createHost({
    profileDir,
    baseList: async () => [
      { path: 'ws.md', kind: 'file' },
      { path: join(root, '协调方案.md'), kind: 'file', label: 'native' },
    ],
    score: (name) => scores.get(name),
  })
  t.after(() => host.dispose())

  const merged = await host.base.list({ sessionId: 'session' }, `${root}/xietiao`, SIGNAL)
  const events = policyCalls(host)
  assert.equal(events.length, 1)
  const payload = events[0].payload
  assert.equal(payload.kind, 'external')
  assert.equal(payload.query, 'xietiao')
  assert.equal(payload.limit, 1024)
  assert.equal(typeof payload.owner, 'object')
  assert.notEqual(payload.owner, null)
  assert.deepEqual(Object.keys(payload.owner), [])
  assert.ok(host.scoreCalls.length > 0)
  assert.ok(host.scoreCalls.every(({ name }) => !name.includes('/') && !name.includes('\\')))
  assert.deepEqual(merged, [
    { path: 'ws.md', kind: 'file' },
    { path: join(root, '协调方案.md'), kind: 'file', label: 'native' },
    { path: join(root, '协调目录'), kind: 'directory' },
    { path: join(root, '修改协调者.md'), kind: 'file' },
  ])
  assert.ok(!host.scoreCalls.some(({ name }) => name === '.协调隐藏.md'))

  host.eventCalls.length = 0
  assert.deepEqual(await host.base.list(null, 'xietiao', SIGNAL), [
    { path: 'ws.md', kind: 'file' },
    { path: join(root, '协调方案.md'), kind: 'file', label: 'native' },
  ])
  assert.equal(policyCalls(host).length, 0)

  host.eventCalls.length = 0
  host.scoreCalls.length = 0
  const unscoped = await host.service.list(`${root}/xietiao`, SIGNAL)
  assert.deepEqual(unscoped, [
    { path: join(root, '协调方案.md'), kind: 'file' },
    { path: join(root, '协调目录'), kind: 'directory' },
    { path: join(root, '修改协调者.md'), kind: 'file' },
  ])
  assert.equal(policyCalls(host).length, 1)
  assert.equal(policyCalls(host)[0].payload.kind, 'external')
  assert.equal(policyCalls(host)[0].payload.query, 'xietiao')
  assert.equal(policyCalls(host)[0].payload.limit, 1024)
  assert.equal(typeof policyCalls(host)[0].payload.owner, 'object')

  host.eventCalls.length = 0
  const scoped = await host.service.list(`${root}/xietiao`, SIGNAL, { root, excludedDirectories: [] })
  assert.deepEqual(scoped, [
    { path: join(root, '协调方案.md'), kind: 'file' },
    { path: join(root, '协调目录'), kind: 'directory' },
    { path: join(root, '修改协调者.md'), kind: 'file' },
  ])
  assert.equal(policyCalls(host).length, 1)
  assert.equal(policyCalls(host)[0].payload.query, 'xietiao')
})

test('外部路径按目录复用稳定空对象 owner，目录变化与卸载重挂后更换 owner', async (t) => {
  const root = await makeTree({ 'a.md': 'file', 'sub': 'directory' })
  await fs.writeFile(join(root, 'sub', '协调方案.md'), '')
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const profileDir = await makeProfile(t)
  const host = createHost({ profileDir, score: () => 470 })
  t.after(() => host.dispose())

  await host.base.list(null, `${root}/xie`, SIGNAL)
  await host.base.list(null, `${root}/xiao`, SIGNAL)
  await host.base.list(null, `${root}/sub/xie`, SIGNAL)
  const wrapperPayloads = policyCalls(host).map(({ payload }) => payload)
  assert.equal(wrapperPayloads.length, 3)
  assert.equal(wrapperPayloads[0].owner, wrapperPayloads[1].owner)
  assert.notEqual(wrapperPayloads[0].owner, wrapperPayloads[2].owner)

  host.eventCalls.length = 0
  const workspace = { root, excludedDirectories: [] }
  await host.service.list(`${root}/xie`, SIGNAL, workspace)
  await host.service.list(`${root}/xiao`, SIGNAL, workspace)
  await host.service.list(`${root}/sub/xie`, SIGNAL, workspace)
  const draftPayloads = policyCalls(host).map(({ payload }) => payload)
  assert.equal(draftPayloads.length, 3)
  assert.equal(draftPayloads[0].owner, draftPayloads[1].owner)
  assert.notEqual(draftPayloads[0].owner, draftPayloads[2].owner)

  const oldOwner = wrapperPayloads[0].owner
  host.dispose()
  const nextProfileDir = await makeProfile(t)
  const next = createHost({ profileDir: nextProfileDir, score: () => 470 })
  t.after(() => next.dispose())
  await next.base.list(null, `${root}/xie`, SIGNAL)
  const nextPayloads = policyCalls(next).map(({ payload }) => payload)
  assert.equal(nextPayloads.length, 1)
  assert.notEqual(nextPayloads[0].owner, oldOwner)
})

test('目录 A→B→A 切换后 owner 不复用，连续同目录请求仍复用', async (t) => {
  const root = await makeTree({ 'a.md': 'file', 'sub': 'directory' })
  await fs.writeFile(join(root, 'sub', '协调方案.md'), '')
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const profileDir = await makeProfile(t)
  const host = createHost({ profileDir, score: () => 470 })
  t.after(() => host.dispose())

  const names = (query) => host.base.list(null, `${root}/${query}`, SIGNAL)
  await names('xie')
  await names('xiao')
  await names('sub/xie')
  await names('sub/xiao')
  await names('xie')
  await names('xiao')
  const wrapperPayloads = policyCalls(host).map(({ payload }) => payload)
  assert.equal(wrapperPayloads.length, 6)
  assert.equal(wrapperPayloads[0].owner, wrapperPayloads[1].owner)
  assert.notEqual(wrapperPayloads[2].owner, wrapperPayloads[0].owner)
  assert.equal(wrapperPayloads[2].owner, wrapperPayloads[3].owner)
  assert.notEqual(wrapperPayloads[4].owner, wrapperPayloads[0].owner)
  assert.notEqual(wrapperPayloads[4].owner, wrapperPayloads[2].owner)
  assert.equal(wrapperPayloads[4].owner, wrapperPayloads[5].owner)

  host.eventCalls.length = 0
  const workspace = { root, excludedDirectories: [] }
  const list = (query) => host.service.list(`${root}/${query}`, SIGNAL, workspace)
  await list('xie')
  await list('xiao')
  await list('sub/xie')
  await list('sub/xiao')
  await list('xie')
  await list('xiao')
  const draftPayloads = policyCalls(host).map(({ payload }) => payload)
  assert.equal(draftPayloads.length, 6)
  assert.equal(draftPayloads[0].owner, draftPayloads[1].owner)
  assert.notEqual(draftPayloads[2].owner, draftPayloads[0].owner)
  assert.equal(draftPayloads[2].owner, draftPayloads[3].owner)
  assert.notEqual(draftPayloads[4].owner, draftPayloads[0].owner)
  assert.notEqual(draftPayloads[4].owner, draftPayloads[2].owner)
  assert.equal(draftPayloads[4].owner, draftPayloads[5].owner)
})

test('超限目录在截断前完整扫描并应用策略分数', async (t) => {
  const spec = {}
  for (let i = 0; i < 25; i += 1) spec[`item${String(i).padStart(2, '0')}.md`] = 'file'
  spec['协调方案.md'] = 'file'
  spec['.隐藏.md'] = 'file'
  const root = await makeTree(spec)
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const profileDir = await makeProfile(t)
  const host = createHost({
    profileDir,
    score: (name) => name === '协调方案.md' ? 470 : 200,
  })
  t.after(() => host.dispose())

  const results = await host.base.list(null, `${root}/xietiao`, SIGNAL)
  assert.equal(policyCalls(host).length, 1)
  const scoredNames = host.scoreCalls.map(({ name }) => name)
  assert.equal(scoredNames.length, 26)
  assert.ok(scoredNames.includes('协调方案.md'))
  assert.ok(!scoredNames.includes('.隐藏.md'))
  assert.equal(results.length, 20)
  assert.deepEqual(results[0], { path: join(root, '协调方案.md'), kind: 'file' })
  assert.deepEqual(
    results.slice(1).map((item) => basename(item.path)),
    Array.from({ length: 19 }, (_, i) => `item${String(i).padStart(2, '0')}.md`),
  )
})

test('策略分数降序与同分名称排序，原文匹配始终优先且不泄漏额外候选字段', async (t) => {
  const root = await makeTree({
    'fang.md': 'file',
    'literal-fang.md': 'file',
    'x-fang.md': 'file',
    'a-policy.md': 'file',
    'b-policy.md': 'file',
    'c-policy.md': 'file',
  })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const profileDir = await makeProfile(t)
  const scores = new Map([
    ['literal-fang.md', 5000],
    ['x-fang.md', 5000],
    ['a-policy.md', 470],
    ['b-policy.md', 440],
    ['c-policy.md', 440],
  ])
  const host = createHost({ profileDir, score: (name) => scores.get(name) })
  t.after(() => host.dispose())

  assert.deepEqual(await host.base.list(null, `${root}/fang`, SIGNAL), [
    { path: join(root, 'fang.md'), kind: 'file' },
    { path: join(root, 'literal-fang.md'), kind: 'file' },
    { path: join(root, 'x-fang.md'), kind: 'file' },
    { path: join(root, 'a-policy.md'), kind: 'file' },
    { path: join(root, 'b-policy.md'), kind: 'file' },
    { path: join(root, 'c-policy.md'), kind: 'file' },
  ])
})

test('没有策略事件或未注册策略时退回原文字面基线，不进行拼音匹配', async (t) => {
  const root = await makeTree({
    'fang.md': 'file',
    'x-fang.md': 'file',
    'z-fang.md': 'file',
    '协调方案.md': 'file',
    '.hidden-fang.md': 'file',
  })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const expectedLiteral = [
    { path: join(root, 'fang.md'), kind: 'file' },
    { path: join(root, 'x-fang.md'), kind: 'file' },
    { path: join(root, 'z-fang.md'), kind: 'file' },
  ]
  const workspace = { root, excludedDirectories: [] }

  const legacyProfile = await makeProfile(t)
  const legacy = createHost({ profileDir: legacyProfile, withBail: false })
  t.after(() => legacy.dispose())
  assert.deepEqual(await legacy.base.list(null, `${root}/fang`, SIGNAL), expectedLiteral)
  assert.deepEqual(await legacy.base.list(null, `${root}/xietiao`, SIGNAL), [])
  assert.deepEqual(await legacy.service.list(`${root}/fang`, SIGNAL, workspace), expectedLiteral)
  assert.deepEqual(await legacy.service.list(`${root}/xietiao`, SIGNAL, workspace), [])

  const unclaimedProfile = await makeProfile(t)
  const unclaimed = createHost({ profileDir: unclaimedProfile })
  t.after(() => unclaimed.dispose())
  assert.deepEqual(await unclaimed.base.list(null, `${root}/fang`, SIGNAL), expectedLiteral)
  assert.deepEqual(await unclaimed.base.list(null, `${root}/xietiao`, SIGNAL), [])
  assert.equal(policyCalls(unclaimed).length, 2)
  const xietiaoCall = policyCalls(unclaimed).find(({ payload }) => payload.query === 'xietiao')
  assert.equal(xietiaoCall?.payload.kind, 'external')
  assert.equal(xietiaoCall?.payload.limit, 1024)
  assert.deepEqual(
    await unclaimed.service.list(`${root}/xietiao`, SIGNAL, workspace),
    [],
  )
  assert.equal(policyCalls(unclaimed).length, 3)

  const noHitProfile = await makeProfile(t)
  const noHit = createHost({ profileDir: noHitProfile, score: () => undefined })
  t.after(() => noHit.dispose())
  assert.deepEqual(await noHit.base.list(null, `${root}/fang`, SIGNAL), expectedLiteral)
  assert.deepEqual(await noHit.base.list(null, `${root}/xietiao`, SIGNAL), [])
  assert.equal(policyCalls(noHit).length, 2)
})

test('停用开关关闭时不调用策略且保持透传，重新启用后策略生效', async (t) => {
  const root = await makeTree({ '协调方案.md': 'file', 'xietiao.md': 'file' })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const profileDir = await makeProfile(t)
  const baseRows = [{ path: 'ws.md', kind: 'file' }]
  const host = createHost({
    profileDir,
    seed: { enabled: false },
    baseList: async () => baseRows,
    score: (name) => name === '协调方案.md' ? 470 : undefined,
  })
  t.after(() => host.dispose())
  const workspace = { root, excludedDirectories: [] }

  assert.deepEqual(await host.base.list(null, `${root}/xietiao`, SIGNAL), baseRows)
  assert.equal(await host.service.list(`${root}/xietiao`, SIGNAL), undefined)
  assert.equal(await host.service.list(`${root}/xietiao`, SIGNAL, workspace), undefined)
  assert.equal(policyCalls(host).length, 0)

  assert.equal((await host.setEnabled(true)).status, 200)
  assert.deepEqual(await host.base.list(null, `${root}/xietiao`, SIGNAL), [
    { path: 'ws.md', kind: 'file' },
    { path: join(root, 'xietiao.md'), kind: 'file' },
    { path: join(root, '协调方案.md'), kind: 'file' },
  ])
  assert.equal(policyCalls(host).length, 1)
  assert.deepEqual(await host.service.list(`${root}/xietiao`, SIGNAL, workspace), [
    { path: join(root, 'xietiao.md'), kind: 'file' },
    { path: join(root, '协调方案.md'), kind: 'file' },
  ])
  assert.equal(policyCalls(host).length, 2)

  assert.equal((await host.setEnabled(false)).status, 200)
  host.eventCalls.length = 0
  assert.deepEqual(await host.base.list(null, `${root}/xietiao`, SIGNAL), baseRows)
  assert.equal(await host.service.list(`${root}/xietiao`, SIGNAL, workspace), undefined)
  assert.equal(policyCalls(host).length, 0)
})

test('策略抛错时整次回退默认字面查询并保留取消和授权结果，诊断不记录查询', async (t) => {
  const root = await makeTree({
    'xietiao.md': 'file',
    '协调方案.md': 'file',
    'p1.md': 'file',
    'p2.md': 'file',
  })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const profileDir = await makeProfile(t)
  let scoreCallsThisQuery = 0
  const host = createHost({
    profileDir,
    score: () => {
      scoreCallsThisQuery += 1
      if (scoreCallsThisQuery === 1) return 470
      throw new Error('policy boom')
    },
  })
  t.after(() => host.dispose())

  scoreCallsThisQuery = 0
  assert.deepEqual(await host.base.list(null, `${root}/xietiao`, SIGNAL), [
    { path: join(root, 'xietiao.md'), kind: 'file' },
  ])
  assert.equal(policyCalls(host).length, 1)
  assert.ok(host.warnings.every((message) => !message.includes('xietiao')))

  scoreCallsThisQuery = 0
  host.eventCalls.length = 0
  const workspace = { root, excludedDirectories: [] }
  assert.deepEqual(await host.service.list(`${root}/xietiao`, SIGNAL, workspace), [
    { path: join(root, 'xietiao.md'), kind: 'file' },
  ])
  assert.equal(policyCalls(host).length, 1)
  assert.ok(host.warnings.every((message) => !message.includes('xietiao')))

  host.eventCalls.length = 0
  scoreCallsThisQuery = 0
  assert.deepEqual(await host.service.list(`${root}/../`, SIGNAL, workspace), [])
  assert.deepEqual(await host.service.list(`${root}/xietiao`, AbortSignal.abort(), workspace), [])

  const eventErrorProfile = await makeProfile(t)
  const eventError = createHost({ profileDir: eventErrorProfile, eventError: true })
  t.after(() => eventError.dispose())
  assert.deepEqual(await eventError.base.list(null, `${root}/xietiao`, SIGNAL), [
    { path: join(root, 'xietiao.md'), kind: 'file' },
  ])
  assert.equal(policyCalls(eventError).length, 1)
  assert.ok(eventError.warnings.every((message) => !message.includes('xietiao')))
})

test('策略异常携带查询、候选名和路径时回退字面查询且诊断不泄漏', async (t) => {
  const root = await makeTree({
    'xietiao.md': 'file',
    '协调方案.md': 'file',
  })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const candidate = join(root, '协调方案.md')

  const assertNoLeak = (warnings, query, ...sensitive) => {
    assert.ok(warnings.length > 0, '策略异常应产生诊断')
    for (const message of warnings) {
      assert.ok(!message.includes(query), `诊断不应包含查询: ${message}`)
      for (const value of sensitive) {
        assert.ok(!message.includes(value), `诊断不应包含 ${value}: ${message}`)
      }
    }
  }

  const scoreProfile = await makeProfile(t)
  const scoreError = createHost({
    profileDir: scoreProfile,
    score: (name, payload) => {
      throw new Error(`score failed query=${payload.query} name=${name} candidate=${candidate} path=${root}`)
    },
  })
  t.after(() => scoreError.dispose())
  assert.deepEqual(await scoreError.base.list(null, `${root}/xietiao`, SIGNAL), [
    { path: join(root, 'xietiao.md'), kind: 'file' },
  ])
  assert.equal(policyCalls(scoreError).length, 1)
  assertNoLeak(scoreError.warnings, 'xietiao', 'xietiao.md', '协调方案.md', root)

  const parent = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'dsh-at-enh-policy-diag-')))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const scopedRoot = join(parent, '协调项目')
  await fs.mkdir(scopedRoot)
  const browseProfile = await makeProfile(t)
  const browseError = createHost({
    profileDir: browseProfile,
    score: (name, payload) => {
      throw new Error(`browse failed query=${payload.query} name=${name} path=${scopedRoot}`)
    },
  })
  t.after(() => browseError.dispose())
  assert.deepEqual(
    await browseError.service.list(`${parent}/xiet`, SIGNAL, { root: scopedRoot, excludedDirectories: [] }),
    [],
  )
  assert.equal(policyCalls(browseError).length, 1)
  assertNoLeak(browseError.warnings, 'xiet', '协调项目', scopedRoot)

  const eventProfile = await makeProfile(t)
  const eventError = createHost({
    profileDir: eventProfile,
    eventError: (payload) => new Error(`dispatch failed query=${payload.query} candidate=${candidate} path=${root}`),
  })
  t.after(() => eventError.dispose())
  assert.deepEqual(await eventError.base.list(null, `${root}/xietiao`, SIGNAL), [
    { path: join(root, 'xietiao.md'), kind: 'file' },
  ])
  assert.equal(policyCalls(eventError).length, 1)
  assertNoLeak(eventError.warnings, 'xietiao', '协调方案.md', root)
})

test('外部目录浏览与隐藏项保持基线，策略评分不改变浏览顺序或可见性', async (t) => {
  const root = await makeTree({
    'a.md': 'file',
    'B.md': 'file',
    '乙.md': 'file',
    '甲.md': 'file',
    '.hidden.md': 'file',
    'sub': 'directory',
  })
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const profileDir = await makeProfile(t)
  const scores = new Map([
    ['.hidden.md', 9999],
    ['a.md', 470],
  ])
  const host = createHost({ profileDir, score: (name) => scores.get(name) })
  t.after(() => host.dispose())

  const listing = await host.base.list(null, `${root}/`, SIGNAL)
  assert.deepEqual(listing.map((item) => basename(item.path)), ['B.md', 'a.md', 'sub', '乙.md', '甲.md'])
  assert.ok(!host.scoreCalls.some(({ name }) => name === '.hidden.md'))

  host.eventCalls.length = 0
  host.scoreCalls.length = 0
  assert.deepEqual(await host.base.list(null, `${root}/xietiao`, SIGNAL), [
    { path: join(root, 'a.md'), kind: 'file' },
  ])
  assert.equal(policyCalls(host).length, 1)
  assert.ok(!host.scoreCalls.some(({ name }) => name === '.hidden.md'))

  assert.deepEqual(await host.base.list(null, `${root}/.h`, SIGNAL), [
    { path: join(root, '.hidden.md'), kind: 'file' },
  ])
})

test('受限草稿中策略不扩大授权范围，排除项、符号链接、越界与隐藏项保持过滤', async (t) => {
  const parent = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'dsh-at-enh-auth-')))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const root = join(parent, '协调项目')
  const sibling = join(parent, '其他项目')
  await fs.mkdir(root)
  await fs.mkdir(sibling)
  await fs.mkdir(join(root, '协调目录'))
  await fs.mkdir(join(root, '忽略协调'))
  await fs.mkdir(join(root, 'node_modules'))
  await fs.writeFile(join(root, '修改协调者.md'), '')
  await fs.writeFile(join(root, '.隐藏协调.md'), '')
  await fs.writeFile(join(parent, 'a.md'), '')
  await fs.symlink(join(parent, 'a.md'), join(root, '链接.md'), 'file')
  await fs.symlink(sibling, join(root, '链接目录'), 'dir')

  const profileDir = await makeProfile(t)
  const host = createHost({
    profileDir,
    score: (name, payload) => {
      if (payload.query === 'xietiao') return 470
      if (payload.query === 'hulv' && name === '忽略协调') return 470
      if (payload.query === 'node' && name === 'node_modules') return 470
      if (payload.query === 'lianjie' && name.startsWith('链接')) return 470
      if (payload.query === 'qita' && name === '其他项目') return 470
      return undefined
    },
  })
  t.after(() => host.dispose())
  const workspace = { root, excludedDirectories: ['忽略协调', 'node_modules'] }
  const list = (query, ws = workspace) => host.service.list(query, SIGNAL, ws)

  const matched = await list(`${root}/xietiao`)
  assert.deepEqual(matched, [
    { path: join(root, '修改协调者.md'), kind: 'file' },
    { path: join(root, '协调目录'), kind: 'directory' },
  ])
  const firstQueryNames = host.scoreCalls.map(({ name }) => name)
  for (const hiddenOrBlocked of ['.隐藏协调.md', '忽略协调', 'node_modules', '链接.md', '链接目录']) {
    assert.ok(!firstQueryNames.includes(hiddenOrBlocked), hiddenOrBlocked)
  }

  host.scoreCalls.length = 0
  assert.deepEqual(await list(`${root}/hulv`), [])
  assert.ok(!host.scoreCalls.some(({ name }) => name === '忽略协调'))

  host.scoreCalls.length = 0
  assert.deepEqual(await list(`${root}/node`), [])
  assert.ok(!host.scoreCalls.some(({ name }) => name === 'node_modules'))

  host.scoreCalls.length = 0
  assert.deepEqual(await list(`${root}/lianjie`), [])
  assert.ok(!host.scoreCalls.some(({ name }) => name.startsWith('链接')))

  host.eventCalls.length = 0
  host.scoreCalls.length = 0
  assert.deepEqual(await list(`${parent}/xietiao`), [
    { path: root, kind: 'directory', browseOnly: true },
  ])
  assert.equal(policyCalls(host).length, 1)
  assert.equal(policyCalls(host)[0].payload.kind, 'external')
  assert.equal(policyCalls(host)[0].payload.query, 'xietiao')
  assert.deepEqual(host.scoreCalls.map(({ name }) => name), ['协调项目'])

  host.scoreCalls.length = 0
  assert.deepEqual(await list(`${parent}/qita`), [])
  assert.ok(!host.scoreCalls.some(({ name }) => name === '其他项目'))

  assert.deepEqual(await list(`${root}/../xietiao`), [])
  assert.deepEqual(await list(`${parent}/../xietiao`), [])

  host.scoreCalls.length = 0
  assert.deepEqual(
    await list(`${root}/xietiao`, { root, excludedDirectories: ['协调目录', '忽略协调', 'node_modules'] }),
    [{ path: join(root, '修改协调者.md'), kind: 'file' }],
  )
  assert.ok(!host.scoreCalls.some(({ name }) => name === '协调目录'))

  assert.deepEqual(await list(`${root}/xietiao`, { root: sibling, excludedDirectories: [] }), [])
})
