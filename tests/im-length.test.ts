/**
 * IM 信道长度度量的判据测试。
 *
 * 判据重点：
 *   · **未超限时 hint 必须是空串**（不加噪音：每次发送都刷「正常」等于没有信号）
 *   · **中文按 1 词 ≈ 1.5 字换算**（文章说「100 词」，中文没有空格分词）
 *   · **URL 只算 1 词**（否则一条带链接的短消息会被误报成超长）
 *   · 边界：恰好 100 词不超限，101 词超限
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { measureImLength, IM_WORD_LIMIT, IM_HARD_LIMIT, CJK_PER_WORD } from '../src/im-length.ts'

test('短消息不超限，且 hint 为空串（不加噪音）', () => {
  const r = measureImLength('好的，已完成。')
  assert.equal(r.overLimit, false)
  assert.equal(r.hint, '')
  assert.ok(r.estWords > 0)
})

test('★ 超限时 hint 非空且带实际读数', () => {
  // ⚠ 2026-12-10：本样本原为 repeat(40)（≈240 词），加硬上限后落进了拦截档，
  // 断言「建议的 100 词」自然不成立。改到**建议档**（≈133 词），两档各测各的：
  // 档位变了就换样本，不许把断言放宽成 /超过 IM 信道/ 这种谁都满足的写法。
  const long = '这是一段很长的消息。'.repeat(20)
  const r = measureImLength(long)
  assert.equal(r.overLimit, true)
  assert.equal(r.blocked, false, '这条测的是建议档（101–200 词），不是硬上限档')
  assert.match(r.hint, /超过 IM 信道建议的 100 词/)
  assert.match(r.hint, new RegExp(String(r.estWords)))
})

test('中文换算：约 150 汉字 ≈ 100 词（边界内）', () => {
  const text = '字'.repeat(150)
  const r = measureImLength(text)
  assert.equal(r.cjkChars, 150)
  assert.equal(r.estWords, Math.round(150 / CJK_PER_WORD))
  assert.equal(r.overLimit, false, '150 汉字 = 100 词，恰好不超')
})

test('中文换算：151 汉字超限', () => {
  const r = measureImLength('字'.repeat(151))
  assert.equal(r.overLimit, true)
})

test('★ URL 只算 1 词（不被长链接误报）', () => {
  const url = 'https://example.com/' + 'a'.repeat(300)
  const r = measureImLength('看这个 ' + url)
  assert.equal(r.latinWords, 1, '「看这个」全是 CJK，不算拉丁词；只有 URL 那 1 个')
  assert.equal(r.cjkChars, 3)
  assert.equal(r.overLimit, false, '一条 300 字符的链接不该把短消息顶成超限')
})

test('URL 计数：一条链接 + 两个英文词 = 3', () => {
  const r = measureImLength('see https://example.com/abc for details')
  assert.equal(r.latinWords, 4, 'see / URL / for / details')
  assert.equal(r.overLimit, false, '带链接的短消息不该被误报')
})

test('中英混排：CJK 与拉丁词分别计数后相加', () => {
  const r = measureImLength('hello world 你好世界')
  assert.equal(r.cjkChars, 4)
  assert.equal(r.latinWords, 2)
  assert.equal(r.estWords, Math.round(4 / CJK_PER_WORD + 2))
})

test('emoji 按码点计数，不拆成两半', () => {
  const r = measureImLength('🎉🎉🎉')
  assert.equal(r.chars, 3, '三个 emoji 是三个码点')
})

test('空串：0 词，不超限', () => {
  const r = measureImLength('')
  assert.equal(r.estWords, 0)
  assert.equal(r.overLimit, false)
  assert.equal(r.hint, '')
})

test('上限常量与文章一致（100 词）', () => {
  assert.equal(IM_WORD_LIMIT, 100)
})

test('★ 尸体样本：恰好 100 词的英文不超限（边界不能早报）', () => {
  const r = measureImLength(Array.from({ length: 100 }, () => 'word').join(' '))
  assert.equal(r.latinWords, 100)
  assert.equal(r.estWords, 100)
  assert.equal(r.overLimit, false, '100 词恰好在上限内')
})

test('★ 尸体样本：101 词超限（边界不能晚报）', () => {
  const r = measureImLength(Array.from({ length: 101 }, () => 'word').join(' '))
  assert.equal(r.overLimit, true)
})

// ───────────────────── 硬上限（2026-12-10 补）─────────────────────
//
// 下面这组测试的来历是一个反面事实：100 词那条「建议上限」存在了很久，
// 却**从未拦下过任何一条**——三次实测超限全部照发，其中最后一次我正读着它自己的记录。
// ⇒ 这组测试问的不是「度量算得对不对」，而是
//   **「超太多的时候，有没有一个东西能在发送之前说不」**。

test('★ 三档：≤100 正常 / 101–200 只提示 / >200 拦截', () => {
  const short = measureImLength(Array.from({ length: 100 }, () => 'word').join(' '))
  assert.equal(short.overLimit, false)
  assert.equal(short.blocked, false, '100 词属正常档')

  const mid = measureImLength(Array.from({ length: 150 }, () => 'word').join(' '))
  assert.equal(mid.overLimit, true)
  assert.equal(mid.blocked, false, '150 词只提示，仍然照发')

  const long = measureImLength(Array.from({ length: 201 }, () => 'word').join(' '))
  assert.equal(long.overLimit, true)
  assert.equal(long.blocked, true, '201 词必须被拦')
})

test('★ 硬上限边界：恰好 200 词不拦（闸不能早报）', () => {
  const r = measureImLength(Array.from({ length: 200 }, () => 'word').join(' '))
  assert.equal(r.estWords, 200)
  assert.equal(r.blocked, false, '200 恰好在上限内')
  assert.match(r.hint, /200 词/, '200 仍属建议档，提示说的是建议上限')
})

test('★ 硬上限边界：201 词拦（闸不能晚报）', () => {
  const r = measureImLength(Array.from({ length: 201 }, () => 'word').join(' '))
  assert.equal(r.estWords, 201)
  assert.equal(r.blocked, true)
})

test('硬上限对中文同样生效（不是只按拉丁词算）', () => {
  // 200 词 ≈ 300 汉字（1 词 = 1.5 字）
  assert.equal(measureImLength('字'.repeat(300)).blocked, false, '300 汉字 = 200 词，不拦')
  assert.equal(measureImLength('字'.repeat(301)).blocked, true, '301 汉字 > 200 词，拦')
})

test('★ 拦截提示必须给出路，而不只是说「太长」', () => {
  const r = measureImLength(Array.from({ length: 250 }, () => 'word').join(' '))
  assert.equal(r.blocked, true)
  assert.match(r.hint, /硬上限/, '要点名是哪条线（不然读起来像和 100 词那条重复）')
  assert.match(r.hint, /200/, '要给出具体数字')
  assert.match(r.hint, /forceLength/, '要给显式放行的出口——否则调用方只剩「删内容」一条路')
  assert.match(r.hint, /telegram_edit|文件/, '要给更好的载体，否则内容只会被压成另一种长消息')
})

test('★ hint 只描述规则、不断言发送结果', () => {
  // 纯函数管不到调用方会不会真的发送，所以它不能写「已发送 / 未发送」——
  // 那两句话在 forceLength=true 放行时立刻变成谎话。（一个会随上下文变假的断言，
  // 比没有断言更坏：它会让人相信它。）
  for (const n of [50, 150, 250]) {
    const h = measureImLength(Array.from({ length: n }, () => 'word').join(' ')).hint
    assert.doesNotMatch(h, /已发送|未发送/, n + ' 词档的 hint 不能断言发送结果')
  }
})

test('硬上限常量是 200', () => {
  assert.equal(IM_HARD_LIMIT, 200)
})
