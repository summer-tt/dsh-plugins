/**
 * dsh-at-enhancement · 工作区外绝对路径枚举 + `fileReferences.list` 包装（宿主半侧）
 *
 * 背景：DSH 自带 `@` 文件补全只索引会话工作区（cwd），宿主 provider 是
 * `@deepseek-ai/dsh-file-reference-local`（`LocalFileReferenceService`），对
 * 绝对路径查询返回 `[]`。本模块**不改动**它，只是在宿主侧把它的 `list` 包一层：
 *
 *   - 非外部查询（相对路径 / 普通关键词）→ 纯透传，行为与原生完全一致；
 *   - 外部查询（`/…`、`~`、`~/…`）→ 先透传原 provider 结果（通常为空），再追加
 *     本地按目录逐级列出的候选；按 `path` 去重合并。
 *
 * 路径末段的拼音等增强匹配不在本包内实现：每次外部查询调用一次可选同步 Cordis
 * bail 事件 `reference/search-policy`，由外部搜索策略（@ Finder）按目录 owner 与
 * 缓存容量评分。未注册策略、旧 Core 没有 `bail`、停用或策略出错时退回原文字面
 * 匹配基线，不阻断补全，也不把查询内容写入诊断。
 *
 * `read` 工具读绝对路径不受沙箱限制（`dsh-fs-sandbox` 只限制写/删/移），因此
 * 引用外部绝对路径后，模型可用 `read` 按路径读到内容。
 *
 * 版本漂移防御：宿主 `fileReferences` 缺失 / 形态不符时一律旁路，绝不阻断原生
 * 补全；重复包装用 `Symbol.for` 标记防双包。
 *
 * 本模块只用 `node:fs` / `node:path` / `node:os`，不 import 任何 `@deepseek-ai/*`。
 */
import { constants, promises as fs } from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  DraftExternalFileReference,
  DraftExternalFileReferences,
  DraftExternalWorkspace,
  FileReferenceCandidateLike,
  FileReferenceServiceLike,
  HostContextLike,
  ProviderStatus,
  ReferenceSearchPolicy,
  ReferenceSearchPolicyRequest,
} from './types.js'

/** 默认最多返回多少条外部候选（与设置页展示保持一致）。 */
const DEFAULT_MAX_RESULTS = 20

/** 路径末段策略的缓存容量上限，随请求传给策略。 */
const POLICY_LIMIT = 1024

/** 可选同步搜索策略事件；未注册时 bail 返回 undefined。 */
const POLICY_EVENT = 'reference/search-policy'

/** 已包装实例的标记；用全局 Symbol 防同进程内多份包重复包装。 */
const WRAPPED = Symbol.for('dsh-at-enhancement.external-refs')

/**
 * 展开 `~`（家目录）并把反斜杠统一成 `/`。
 *
 * - `~` → `os.homedir()`
 * - `~/x` → `<home>/x`
 * - 其它 → 仅做反斜杠归一
 */
export function expandSpecial(input: string, home = homedir()): string {
  const normalized = input.replace(/\\/g, '/')
  if (normalized === '~') return home
  if (normalized.startsWith('~/')) return home + normalized.slice(1)
  return normalized
}

/** 判断一次补全查询是否是「工作区外绝对路径」查询。 */
export function isExternalQuery(query: string): boolean {
  return query === '~' || query.startsWith('~/') || query.startsWith('/')
}

/** 候选排序档位：原文前缀 > 原文包含 > 策略命中（分数降序）> 目录浏览。 */
const RANK_LITERAL_PREFIX = 0
const RANK_LITERAL_CONTAINS = 1
const RANK_POLICY = 2
const RANK_LIST = 3

interface FragmentMatcher {
  readonly fragment: string
  readonly loweredFragment: string
  readonly acceptsHidden: boolean
}

function createFragmentMatcher(fragment: string): FragmentMatcher {
  return {
    fragment,
    loweredFragment: fragment.toLowerCase(),
    acceptsHidden: fragment.startsWith('.'),
  }
}

/** 每个实例只保留最近一个目录的空对象 owner；切换目录后旧 owner 可随策略 WeakMap 回收。 */
interface DirectoryOwner {
  forDirectory(dir: string): object
  clear(): void
}

function createDirectoryOwner(): DirectoryOwner {
  let active: { readonly dir: string; readonly owner: object } | undefined
  return {
    forDirectory(dir) {
      if (active?.dir !== dir) active = { dir, owner: {} }
      return active.owner
    },
    clear() {
      active = undefined
    },
  }
}

interface PolicySession {
  score(name: string): number | undefined
}

interface PolicyRuntime {
  readonly ctx?: HostContextLike
  readonly owners: DirectoryOwner
  readonly warn: (message: string) => void
}

/**
 * 每个外部查询调用一次同步策略事件；未注册或未认领返回 undefined。
 * 事件或评分异常由调用方回退到原文基线，诊断不记录查询内容。
 */
function openSearchPolicy(
  runtime: PolicyRuntime | undefined,
  dir: string,
  query: string,
): PolicySession | undefined {
  if (runtime === undefined) return undefined
  const bail = runtime.ctx?.bail
  if (typeof bail !== 'function') return undefined
  const request: ReferenceSearchPolicyRequest = {
    kind: 'external',
    query,
    owner: runtime.owners.forDirectory(dir),
    limit: POLICY_LIMIT,
  }
  let raw: unknown
  try {
    raw = bail.call(runtime.ctx, POLICY_EVENT, request)
  } catch {
    runtime.warn('reference/search-policy dispatch failed')
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const score = (raw as ReferenceSearchPolicy).score
  if (typeof score !== 'function') return undefined
  return {
    score(name: string): number | undefined {
      const value = score.call(raw, name)
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    },
  }
}

interface CandidateEntry {
  readonly name: string
  readonly kind: FileReferenceCandidateLike['kind']
  readonly path: string
}

interface RankedCandidate extends CandidateEntry {
  readonly rank: number
  readonly score: number
}

function compareCandidates(a: RankedCandidate, b: RankedCandidate): number {
  if (a.rank !== b.rank) return a.rank - b.rank
  if (a.rank === RANK_POLICY && a.score !== b.score) return b.score - a.score
  if (a.name < b.name) return -1
  if (a.name > b.name) return 1
  return 0
}

function rankCandidates(
  entries: readonly CandidateEntry[],
  matcher: FragmentMatcher,
  policy: PolicySession | undefined,
): RankedCandidate[] {
  const ranked: RankedCandidate[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.') && !matcher.acceptsHidden) continue
    if (matcher.fragment === '') {
      ranked.push({ ...entry, rank: RANK_LIST, score: 0 })
      continue
    }
    const loweredName = entry.name.toLowerCase()
    const literal = loweredName.startsWith(matcher.loweredFragment)
      ? RANK_LITERAL_PREFIX
      : loweredName.includes(matcher.loweredFragment)
        ? RANK_LITERAL_CONTAINS
        : undefined
    if (literal !== undefined) {
      // 原文字面已命中时无需策略评分；隐藏项浏览也不交给策略。
      ranked.push({ ...entry, rank: literal, score: 0 })
      continue
    }
    if (policy === undefined || matcher.acceptsHidden || entry.name.startsWith('.')) continue
    const policyScore = policy.score(entry.name)
    if (policyScore !== undefined) ranked.push({ ...entry, rank: RANK_POLICY, score: policyScore })
  }
  ranked.sort(compareCandidates)
  return ranked
}

/** 策略评分抛错时丢弃已得命中并整次回退原文基线；诊断不记录名称或查询。 */
function rankEntries(
  entries: readonly CandidateEntry[],
  matcher: FragmentMatcher,
  policy: PolicySession | undefined,
  warn: (message: string) => void,
): RankedCandidate[] {
  if (policy === undefined) return rankCandidates(entries, matcher, undefined)
  try {
    return rankCandidates(entries, matcher, policy)
  } catch {
    warn('reference/search-policy score failed')
    return rankCandidates(entries, matcher, undefined)
  }
}

/** 祖先目录推导（browse-only）：原文包含匹配优先，未命中时交给策略评分。 */
function matchesBrowseChild(
  child: string,
  matcher: FragmentMatcher,
  policy: PolicySession | undefined,
  warn: (message: string) => void,
): boolean {
  if (child.toLowerCase().includes(matcher.loweredFragment)) return true
  if (policy === undefined || matcher.acceptsHidden || child.startsWith('.')) return false
  try {
    return policy.score(child) !== undefined
  } catch {
    warn('reference/search-policy score failed')
    return false
  }
}

function splitQuery(expanded: string, home: string): { dir: string; fragment: string } {
  if (expanded === home || expanded.endsWith('/')) return { dir: expanded, fragment: '' }
  return { dir: dirname(expanded), fragment: basename(expanded) }
}

async function listExternalCandidates(
  query: string,
  signal: AbortSignal,
  runtime: PolicyRuntime | undefined,
  maxResults: number,
): Promise<FileReferenceCandidateLike[]> {
  if (signal.aborted) return []
  signal.throwIfAborted()
  if (query === '') return []

  const home = homedir()
  const { dir, fragment } = splitQuery(expandSpecial(query, home), home)
  const matcher = createFragmentMatcher(fragment)
  const policy = openSearchPolicy(runtime, dir, fragment)
  const warn = runtime?.warn ?? (() => undefined)

  let entries: Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    // 目录不存在 / 无权限：静默返回空，不打断补全
    return []
  }

  const candidates: CandidateEntry[] = []
  for (const dirent of entries) {
    if (signal.aborted) return []
    const name = dirent.name
    if (name.startsWith('.') && !matcher.acceptsHidden) continue

    let kind: FileReferenceCandidateLike['kind'] | null = null
    if (dirent.isDirectory()) {
      kind = 'directory'
    } else if (dirent.isFile()) {
      kind = 'file'
    } else if (dirent.isSymbolicLink()) {
      try {
        const stat = await fs.stat(join(dir, name))
        kind = stat.isDirectory() ? 'directory' : 'file'
      } catch {
        // 断链 / 无权限：跳过
        kind = null
      }
    }
    if (kind === null) continue

    candidates.push({ path: join(dir, name), kind, name })
  }

  const ranked = rankEntries(candidates, matcher, policy, warn)
  return ranked.slice(0, maxResults).map(({ path, kind }) => ({ path, kind }))
}

/**
 * 逐级列出工作区外某个目录下的文件/目录候选。
 *
 * 语义：
 * - `''` → `[]`；
 * - `~` 或展开后正好是家目录且无 fragment → 列出家目录子项；
 * - 展开后以 `/` 结尾（含 `@/`、`@~/`）→ 目录 = 展开值，fragment = `''`；
 * - 否则目录 = `dirname(展开值)`，fragment = `basename(展开值)`。
 *
 * 隐藏项只有在 fragment 也以 `.` 开头时才列出；目录不存在 / 无权限返回 `[]`。
 * 符号链接用 `stat` 判定类型（目录算 directory，但不递归）。
 */
export async function listExternal(
  query: string,
  signal: AbortSignal,
  maxResults = DEFAULT_MAX_RESULTS,
): Promise<FileReferenceCandidateLike[]> {
  return listExternalCandidates(query, signal, undefined, maxResults)
}

function isWithin(root: string, path: string): boolean {
  const delta = relative(root, path)
  return delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta)
}

function isFullyQualified(path: string): boolean {
  return isAbsolute(path) && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(path))
}

function kindOf(entry: Dirent | Stats): FileReferenceCandidateLike['kind'] | undefined {
  if (entry.isDirectory()) return 'directory'
  if (entry.isFile()) return 'file'
  return undefined
}

async function canonicalDirectory(path: string): Promise<Stats | undefined> {
  if (await fs.realpath(path) !== path) return undefined
  const entry = await fs.lstat(path)
  return entry.isDirectory() ? entry : undefined
}

function sameDirectory(a: Stats | undefined, b: Stats): boolean {
  return a?.dev === b.dev && a?.ino === b.ino
}

async function readScopedRows(
  accessDir: string,
  dir: string,
  matcher: FragmentMatcher,
  excluded: ReadonlySet<string>,
  signal: AbortSignal,
  policy: PolicySession | undefined,
  warn: (message: string) => void,
): Promise<DraftExternalFileReference[]> {
  const entries = await fs.readdir(accessDir, { withFileTypes: true })
  const candidates: CandidateEntry[] = []
  for (const entry of entries) {
    if (signal.aborted) return []
    const kind = kindOf(entry)
    if (!kind || (kind === 'directory' && excluded.has(entry.name))) continue
    if (entry.name.startsWith('.') && !matcher.acceptsHidden) continue
    candidates.push({ path: join(dir, entry.name), kind, name: entry.name })
  }
  const ranked = rankEntries(candidates, matcher, policy, warn)

  const result: DraftExternalFileReference[] = []
  for (const { path, kind, name } of ranked) {
    if (signal.aborted || result.length === DEFAULT_MAX_RESULTS) break
    const entry = await fs.lstat(join(accessDir, name)).catch(() => undefined)
    if (entry && kindOf(entry) === kind) result.push({ path, kind })
  }
  return result
}

async function listScopedExternal(
  query: string,
  signal: AbortSignal,
  { root, excludedDirectories }: DraftExternalWorkspace,
  runtime: PolicyRuntime,
): Promise<DraftExternalFileReference[]> {
  if (signal.aborted) return []
  if (!isFullyQualified(root) || resolve(root) !== root || root.includes('\0')) return []
  const home = homedir()
  if (query.startsWith('~') && (!isFullyQualified(home) || (!isWithin(root, home) && !isWithin(home, root)))) {
    return []
  }
  const expanded = expandSpecial(query, home)
  if (!isFullyQualified(expanded) || expanded.split(/[\\/]/).includes('..')) return []

  const { dir: rawDir, fragment } = splitQuery(expanded, home)
  const dir = resolve(rawDir)
  const matcher = createFragmentMatcher(fragment)
  if (!isWithin(root, dir)) {
    if (!isWithin(dir, root)) return []
    const child = relative(dir, root).split(sep)[0]
    const policy = openSearchPolicy(runtime, dir, fragment)
    return matchesBrowseChild(child, matcher, policy, runtime.warn)
      ? [{ path: join(dir, child), kind: 'directory', browseOnly: true }]
      : []
  }

  const excluded = new Set(excludedDirectories)
  if (relative(root, dir).split(sep).some((segment) => excluded.has(segment))) return []
  const policy = openSearchPolicy(runtime, dir, fragment)

  try {
    const rootBefore = await canonicalDirectory(root)
    if (!rootBefore || signal.aborted) return []
    const dirBefore = dir === root ? rootBefore : await canonicalDirectory(dir)
    if (!dirBefore || signal.aborted) return []
    // On Linux, enumerate and check children through the validated descriptor
    // so replacing an intermediate path cannot redirect those filesystem calls.
    const handle = process.platform === 'linux'
      ? await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      : undefined
    let rows: DraftExternalFileReference[]
    try {
      const accessDir = handle ? `/proc/self/fd/${handle.fd}` : dir
      if (handle && (!sameDirectory(await handle.stat(), dirBefore) || await fs.realpath(accessDir) !== dir)) return []
      if (signal.aborted) return []
      rows = await readScopedRows(accessDir, dir, matcher, excluded, signal, policy, runtime.warn)
    } finally {
      await handle?.close()
    }
    if (signal.aborted || !sameDirectory(await canonicalDirectory(dir), dirBefore) ||
        !sameDirectory(await canonicalDirectory(root), rootBefore)) return []
    return rows
  } catch {
    // A missing or replaced directory has no scoped candidates.
    return []
  }
}

/** 读取当前设置的入口；由插件在每次补全请求时调用。 */
export type SettingsReader = () => { enabled: boolean }

/** Register the Host-only provider with the plugin fiber as its owner. */
export function provideDraftExternalFileReferences(ctx: HostContextLike, readSettings: SettingsReader): void {
  if (!ctx.provide) return
  const owners = createDirectoryOwner()
  const warned = new Set<string>()
  const warn = (message: string): void => {
    if (warned.has(message)) return
    warned.add(message)
    ctx.logger?.warn?.(`[dsh-at-enhancement] ${message}`)
  }
  let active = true
  ctx.effect?.(() => () => {
    active = false
    owners.clear()
  }, 'dsh-at-enhancement draft listing lifetime')
  const runtime: PolicyRuntime = { ctx, owners, warn }
  const service: DraftExternalFileReferences = {
    async list(query, signal, workspace) {
      if (!active || !readSettings().enabled || !isExternalQuery(query) || query.includes('\0')) return undefined
      if (signal.aborted) return []
      let results: DraftExternalFileReference[]
      if (workspace === undefined) {
        if (!isFullyQualified(expandSpecial(query))) return undefined
        results = await listExternalCandidates(query, signal, runtime, DEFAULT_MAX_RESULTS)
      } else {
        results = await listScopedExternal(query, signal, workspace, runtime)
      }
      if (!active || !readSettings().enabled) return undefined
      return signal.aborted ? [] : results
    },
  }
  ctx.provide('draftExternalFileReferences', service)
}

/** 包装结果：`restore()` 还原原始行为。 */
export interface FileReferencesWrapper {
  restore(): void
}

/**
 * 包装宿主 `fileReferences` 服务的 `list`。
 *
 * @param base - 宿主 provider（`LocalFileReferenceService` 等）。
 * @param readSettings - 设置读取器；每次调用 `list` 时求值。
 * @param warn - 可选告警回调（同一消息由调用方去重）。
 * @param ctx - 宿主上下文；提供 `bail` 时消费可选搜索策略事件。
 * @returns `restore()`；若该实例已被包装过则返回空实现（防双包）。
 */
export function wrapFileReferences(
  base: FileReferenceServiceLike,
  readSettings: SettingsReader,
  warn?: (message: string) => void,
  ctx?: HostContextLike,
): FileReferencesWrapper {
  const target = base as unknown as Record<PropertyKey, unknown>
  if (target[WRAPPED] === true) {
    // 同进程内多份插件包：不重复包装，也不在 restore 时拆掉别人的包装
    return { restore: () => undefined }
  }

  const originalMethod = base.list
  const original = originalMethod.bind(base)
  const hadOwnList = Object.prototype.hasOwnProperty.call(base, 'list')
  const owners = createDirectoryOwner()
  const runtime: PolicyRuntime = { ctx, owners, warn: warn ?? (() => undefined) }

  const wrapped = async (
    agent: unknown,
    query: string,
    signal: AbortSignal,
  ): Promise<FileReferenceCandidateLike[]> => {
    if (!readSettings().enabled) return original(agent, query, signal)
    if (!isExternalQuery(query)) return original(agent, query, signal)

    let baseResults: FileReferenceCandidateLike[] = []
    try {
      baseResults = await original(agent, query, signal)
    } catch {
      warn?.('host fileReferences.list failed for external query')
    }

    const external = await listExternalCandidates(query, signal, runtime, DEFAULT_MAX_RESULTS)
    const merged: FileReferenceCandidateLike[] = []
    const seen = new Set<string>()
    for (const candidate of [...baseResults, ...external]) {
      if (seen.has(candidate.path)) continue
      seen.add(candidate.path)
      merged.push(candidate)
    }
    return merged
  }

  target.list = wrapped
  Object.defineProperty(base, WRAPPED, { value: true, configurable: true })

  return {
    restore(): void {
      try {
        if (hadOwnList) {
          // 原本就是自有属性：赋回原方法
          target.list = originalMethod
        } else {
          // 原本来自原型：删除自有覆盖，回落到原型方法
          delete target.list
        }
      } catch {
        /* 只读对象：留给进程生命周期结束 */
      }
      try {
        delete target[WRAPPED]
      } catch {
        /* ignore */
      }
      owners.clear()
    },
  }
}

/** 校验对象是否具备 `fileReferences.list` 形态。 */
function isServiceLike(value: unknown): value is FileReferenceServiceLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { list?: unknown }).list === 'function'
  )
}

/** 挂载结果：读取 provider 状态。 */
export interface ExternalFileReferencesMount {
  status(): { enabled: boolean; provider: ProviderStatus }
}

/**
 * 挂载外部文件引用增强。
 *
 * 用 `ctx.inject(['fileReferences'], cb)` 等宿主 provider 就绪后再包装；服务变化
 * 时 Cordis 会先执行清理（还原）再重跑。宿主缺 `inject` / provider 形态不符时
 * 一律旁路，只记录一次告警。
 *
 * @param ctx - 宿主插件上下文。
 * @param readSettings - 当前设置读取器。
 * @returns 状态读取器。
 */
export function mountExternalFileReferences(
  ctx: HostContextLike,
  readSettings: SettingsReader,
): ExternalFileReferencesMount {
  let provider: ProviderStatus = 'missing'
  const warned = new Set<string>()
  const warnOnce = (message: string): void => {
    if (warned.has(message)) return
    warned.add(message)
    ctx.logger?.warn?.(`[dsh-at-enhancement] ${message}`)
  }

  if (typeof ctx.inject !== 'function') {
    warnOnce('host ctx.inject is unavailable; external file reference browsing is bypassed')
    return { status: () => ({ enabled: readSettings().enabled, provider }) }
  }

  try {
    ctx.inject(['fileReferences'], (scope: unknown) => {
      const base = (scope as { fileReferences?: unknown } | undefined)?.fileReferences
      if (!isServiceLike(base)) {
        provider = 'missing'
        warnOnce('host fileReferences service is unavailable; external file reference browsing is bypassed')
        return
      }
      const wrapper = wrapFileReferences(base, readSettings, warnOnce, ctx)
      provider = 'active'
      return () => {
        provider = 'missing'
        wrapper.restore()
      }
    })
  } catch (error) {
    // inject 形态漂移 / 依赖解析异常：旁路，不阻断插件加载
    provider = 'missing'
    warnOnce(`host ctx.inject failed (${String(error)}); external file reference browsing is bypassed`)
  }

  return { status: () => ({ enabled: readSettings().enabled, provider }) }
}
