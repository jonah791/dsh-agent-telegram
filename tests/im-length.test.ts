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
import { measureImLength, IM_WORD_LIMIT, CJK_PER_WORD } from '../src/im-length.ts'

test('短消息不超限，且 hint 为空串（不加噪音）', () => {
  const r = measureImLength('好的，已完成。')
  assert.equal(r.overLimit, false)
  assert.equal(r.hint, '')
  assert.ok(r.estWords > 0)
})

test('★ 超限时 hint 非空且带实际读数', () => {
  const long = '这是一段很长的消息。'.repeat(40)
  const r = measureImLength(long)
  assert.equal(r.overLimit, true)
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
