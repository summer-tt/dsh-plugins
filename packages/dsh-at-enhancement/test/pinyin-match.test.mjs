// dsh-at-enhancement · 拼音匹配规则与有界缓存测试
//
// 运行：node --test test/pinyin-match.test.mjs
import './environment.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PinyinMatcher, pinyinTerm } from '../lib/pinyin-match.js'

const matcher = new PinyinMatcher()

function match(text, query) {
  const term = pinyinTerm(query)
  return term === undefined ? undefined : matcher.matchTerm(text, term)
}

test('pinyinTerm：只接受 >=2 拉丁字母，忽略大小写，ü 用 v 输入', () => {
  assert.equal(pinyinTerm('xietiao'), 'xietiao')
  assert.equal(pinyinTerm('XieTiao'), 'xietiao')
  assert.equal(pinyinTerm('xi'), 'xi')
  assert.equal(pinyinTerm('LVSE'), 'lvse')
  assert.equal(pinyinTerm('lv'), 'lv')
  for (const query of ['', 'x', 'X', 'v', 'x1', 'xi-', 'xie tiao', 'xie调', ' xi', 'xié', 'lü', 'LÜ']) {
    assert.equal(pinyinTerm(query), undefined, JSON.stringify(query))
  }
})

test('修改协调者：全拼、不完整末音节、连续首字母与负例', () => {
  const title = '修改协调者'
  assert.deepEqual(match(title, 'xietiao'), { kind: 'full', prefix: false, complete: true })
  assert.deepEqual(match(title, 'XieTiao'), { kind: 'full', prefix: false, complete: true })
  assert.deepEqual(match(title, 'xiet'), { kind: 'full', prefix: false, complete: false })
  assert.deepEqual(match(title, 'xie'), { kind: 'full', prefix: false, complete: true })
  assert.deepEqual(match(title, 'xiugai'), { kind: 'full', prefix: true, complete: true })
  for (const query of ['xt', 'xtz', 'xgxt', 'XGXT']) {
    assert.deepEqual(match(title, query), {
      kind: 'initials',
      prefix: query.toLowerCase().startsWith('xgxt'),
      complete: true,
    }, query)
  }
  for (const query of ['ietiao', 'xiediao', 'xiezhe', 'xgz', 'xgxtt', 'x', 'x1']) {
    assert.equal(match(title, query), undefined, query)
  }
})

test('连续汉字按词组转音，标点与未知字符不允许跳字', () => {
  assert.deepEqual(match('重庆银行', 'chongqingyinhang'), {
    kind: 'full',
    prefix: true,
    complete: true,
  })
  assert.equal(match('重庆银行', 'zhongqing'), undefined)
  assert.deepEqual(match('协调者.md', 'xiet'), { kind: 'full', prefix: true, complete: false })
  assert.deepEqual(match(' 协调者', 'xie'), { kind: 'full', prefix: false, complete: true })
  assert.deepEqual(match('DSH协调者', 'xt'), { kind: 'initials', prefix: false, complete: true })
  assert.deepEqual(match('协调者', 'tiao'), { kind: 'full', prefix: false, complete: true })

  for (const separator of ['.', '-', '_', ' ', '2', 'abc', '𠀀']) {
    const text = `中${separator}国`
    assert.equal(match(text, 'zhongguo'), undefined, text)
    assert.equal(match(text, 'zg'), undefined, text)
    assert.deepEqual(match(text, 'guo'), { kind: 'full', prefix: false, complete: true }, text)
  }
  assert.equal(match('README.md', 'readme'), undefined)
  assert.equal(match('𠀀', 'x'), undefined)
})

test('ü=v 与大小写不敏感', () => {
  assert.deepEqual(match('绿色旅行', 'LVSE'), { kind: 'full', prefix: true, complete: true })
  assert.deepEqual(match('绿色旅行', 'lvse'), { kind: 'full', prefix: true, complete: true })
  assert.deepEqual(match('绿色旅行', 'lvxing'), { kind: 'full', prefix: false, complete: true })
  assert.equal(match('绿色旅行', 'lüse'), undefined)
  assert.deepEqual(match('女', 'nv'), { kind: 'full', prefix: true, complete: true })
  assert.equal(match('女', 'nü'), undefined)
  assert.equal(match('女', 'nu'), undefined)
})

test('PinyinMatcher：顺序扫描保留首批缓存，超出容量的片段只计算不写入', () => {
  const calls = []
  const dict = {
    修: 'xiu',
    改: 'gai',
    协: 'xie',
    调: 'tiao',
    者: 'zhe',
    方: 'fang',
    案: 'an',
    绿: 'lv',
    色: 'se',
    旅: 'lv',
    行: 'xing',
  }
  const cached = new PinyinMatcher(2, (run) => {
    calls.push(run)
    return [...run].map((char) => dict[char] ?? char)
  })
  const names = ['修改协调者', '协调方案', '绿色旅行']
  const scan = () => names.map((name) => cached.matchTerm(name, 'xietiao'))

  const first = scan()
  assert.equal(first[0]?.kind, 'full')
  assert.equal(first[1]?.kind, 'full')
  assert.equal(first[2], undefined)
  assert.deepEqual(calls, ['修改协调者', '协调方案', '绿色旅行'])

  // 第二次扫描只重新转换超出容量的“绿色旅行”，前两项保持命中。
  scan()
  assert.deepEqual(calls, ['修改协调者', '协调方案', '绿色旅行', '绿色旅行'])
  assert.equal(cached.matchTerm('修改协调者.md', 'xietiao')?.kind, 'full')
  assert.equal(calls.length, 4)

  cached.clear()
  scan()
  assert.deepEqual(calls.slice(-3), ['修改协调者', '协调方案', '绿色旅行'])
})

test('PinyinMatcher：maxEntries=0 时不缓存', () => {
  let calls = 0
  const uncached = new PinyinMatcher(0, (run) => {
    calls += 1
    return [...run].map(() => 'xi')
  })
  uncached.matchTerm('修改', 'xi')
  uncached.matchTerm('修改', 'xi')
  assert.equal(calls, 2)
})
