/** 外部路径末段的拼音匹配，规则与 Core @deepseek-ai/dsh-util-text-search 一致。 */
import { pinyin } from 'pinyin-pro'

const HAN_RUN = /[\p{Unified_Ideograph}〇]+/gu
const MAX_CACHED_RUNS = 1024

interface RunReadings {
  readonly full: string
  readonly starts: readonly number[]
  readonly initials: string
}

interface PinyinRun extends RunReadings {
  readonly prefix: boolean
}

type PinyinSearchKey = readonly PinyinRun[]

interface PinyinMatch {
  readonly kind: 'full' | 'initials'
  readonly prefix: boolean
  readonly complete: boolean
}

/** 规范化查询：至少两个 ASCII 拉丁字母，忽略大小写，ü 用 v 输入。 */
export function pinyinTerm(query: string): string | undefined {
  if (!/^[a-zA-Z]{2,}$/.test(query)) return undefined
  return query.toLowerCase()
}

function translate(run: string): readonly string[] {
  return pinyin(run, { type: 'array', toneType: 'none', v: true })
}

function readingsOf(syllables: readonly string[]): RunReadings {
  const starts: number[] = []
  let full = ''
  let initials = ''
  for (const syllable of syllables) {
    starts.push(full.length)
    // 词典对不认识的汉字原样返回；用空格占位，禁止跨字或跨标点匹配。
    const reading = /^[a-z]+$/.test(syllable) ? syllable : ' '
    full += reading
    initials += reading.charAt(0)
  }
  return { full, starts, initials }
}

function matchReadings(key: PinyinSearchKey, term: string): PinyinMatch | undefined {
  for (const run of key) {
    for (const start of run.starts) {
      if (!run.full.startsWith(term, start)) continue
      const end = start + term.length
      return {
        kind: 'full',
        prefix: run.prefix && start === 0,
        complete: end === run.full.length || run.starts.includes(end),
      }
    }
  }
  for (const run of key) {
    const start = run.initials.indexOf(term)
    if (start >= 0) return { kind: 'initials', prefix: run.prefix && start === 0, complete: true }
  }
  return undefined
}

/**
 * 固定容量转音缓存的匹配器；由调用方持有生命周期，避免模块级缓存长期保留名称。
 * 超出容量的片段只计算不写入，保留已缓存的首批片段；测试可注入转音函数与更小容量。
 */
export class PinyinMatcher {
  readonly #maxEntries: number
  readonly #translate: (run: string) => readonly string[]
  readonly #cache = new Map<string, RunReadings>()

  constructor(maxEntries = MAX_CACHED_RUNS, translateRun: (run: string) => readonly string[] = translate) {
    this.#maxEntries = Math.max(0, Math.floor(maxEntries))
    this.#translate = translateRun
  }

  clear(): void {
    this.#cache.clear()
  }

  /** 用 pinyinTerm 规范化后的查询词匹配路径末段。 */
  matchTerm(text: string, term: string): PinyinMatch | undefined {
    if (!/^[a-z]{2,}$/.test(term)) return undefined
    const runs: PinyinRun[] = []
    for (const match of text.matchAll(HAN_RUN)) {
      const readings = this.#readings(match[0])
      if (readings.initials.trim() !== '') runs.push({ prefix: match.index === 0, ...readings })
    }
    return matchReadings(runs, term)
  }

  #readings(run: string): RunReadings {
    const cached = this.#cache.get(run)
    if (cached !== undefined) return cached
    const readings = readingsOf(this.#translate(run))
    if (this.#cache.size < this.#maxEntries) this.#cache.set(run, readings)
    return readings
  }
}
