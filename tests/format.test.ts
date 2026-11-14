/**
 * 消息格式化的判据测试（2026-11-15 · 按官方 Bot API 文档重写后）。
 *
 * 测的是两件事，正好是旧实现的两个病灶：
 *   ① **转义范围**：HTML 只需 `& < >` 三个；旧版 MarkdownV2 要 21 个（连句末 `.` `!` 都转），
 *      一个漏转就整条 400 → 降级纯文本丢格式。
 *   ② **分片边界**：旧版按字符硬切，会把代码块劈成两半；现在要求每片围栏成对、优先在段落切。
 *
 * 尸体样本的思路：把 `escapeHtml` 改成「转 21 个字符」，第 1 条立刻红；
 * 把分片的「围栏配对」段删掉，第 6 条立刻红。⇒ 这些断言能拦住回退，不是跑了没报错。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { escapeHtml, markdownToTelegramHtml, smartChunks } from '../src/format.ts'

test('★ 转义只碰 & < > 三个（不碰句末的 . 和 !）', () => {
  const h = markdownToTelegramHtml('A&B <tag> 结束。危险!')
  assert.equal(h, 'A&amp;B &lt;tag&gt; 结束。危险!')
  // 旧版 MarkdownV2 会输出 '结束\。危险\!' —— 这条断言正是防那个回退
  assert.ok(!h.includes('\\'), '输出里不该出现反斜杠转义')
})

test('escapeHtml 的边界：& 先于 < >（顺序错了会双重转义）', () => {
  assert.equal(escapeHtml('<&>'), '&lt;&amp;&gt;')
  assert.equal(escapeHtml('a &amp; b'), 'a &amp;amp; b')
})

test('粗体 / 斜体 / 删除线', () => {
  assert.equal(markdownToTelegramHtml('**粗**'), '<b>粗</b>')
  assert.equal(markdownToTelegramHtml('*斜*'), '<i>斜</i>')
  assert.equal(markdownToTelegramHtml('~~删~~'), '<s>删</s>')
})

test('行内代码与围栏代码块（带语言高亮）', () => {
  assert.equal(markdownToTelegramHtml('`x=1`'), '<code>x=1</code>')
  assert.equal(
    markdownToTelegramHtml('```python\nprint(1)\n```'),
    '<pre><code class="language-python">print(1)</code></pre>',
  )
})

test('★ 代码块里的 Markdown 符号与尖括号都不被当格式', () => {
  const h = markdownToTelegramHtml('```\n**不是粗体** <b>不是标签</b>\n```')
  assert.equal(h, '<pre><code>**不是粗体** &lt;b&gt;不是标签&lt;/b&gt;</code></pre>')
})

test('链接：URL 里的 & 要转义，label 里的 < 也要', () => {
  assert.equal(
    markdownToTelegramHtml('[文档](https://x.com/a?b=1&c=2)'),
    '<a href="https://x.com/a?b=1&amp;c=2">文档</a>',
  )
  assert.equal(
    markdownToTelegramHtml('[<x>](https://x.com)'),
    '<a href="https://x.com">&lt;x&gt;</a>',
  )
})

test('★ 引用块（MarkdownV2 时代做不到，官方 HTML 才有 blockquote）', () => {
  assert.equal(
    markdownToTelegramHtml('> 第一行\n> 第二行'),
    '<blockquote>第一行\n第二行</blockquote>',
  )
})

test('算式里的星号不被当成斜体（边界判定）', () => {
  assert.equal(markdownToTelegramHtml('2*3*4'), '2*3*4')
})

test('生成的标签不会被二次转义（占位符机制）', () => {
  const h = markdownToTelegramHtml('**粗** 与 <script>')
  assert.equal(h, '<b>粗</b> 与 &lt;script&gt;')
  assert.ok(!h.includes('&lt;b&gt;'), '自己的 <b> 不能变成 &lt;b&gt;')
})

test('★ 分片：每片代码块围栏必须是偶数（旧版会把代码块劈开）', () => {
  const fence = '```\n' + 'x'.repeat(120) + '\n```'
  const chunks = smartChunks('开头\n\n' + fence + '\n\n结尾', 80)
  assert.ok(chunks.length > 1, '构造的样本必须真的被切开，否则测不到')
  for (const c of chunks) {
    const n = (c.match(/```/g) ?? []).length
    assert.equal(n % 2, 0, '围栏必须成对，实际 ' + String(n) + ' 个：' + JSON.stringify(c.slice(0, 50)))
  }
})

test('分片：优先在段落边界切', () => {
  const text = 'A'.repeat(30) + '\n\n' + 'B'.repeat(30)
  const chunks = smartChunks(text, 40)
  assert.ok(chunks[0]!.endsWith('\n\n'), '应在段落边界切开，实际结尾：' + JSON.stringify(chunks[0]!.slice(-6)))
})

test('分片：短消息不切', () => {
  assert.deepEqual(smartChunks('短', 100), ['短'])
})

test('分片：拼回去不丢字符（除围栏补齐的 4 字符外）', () => {
  const text = ('句子。'.repeat(40))
  const chunks = smartChunks(text, 50)
  const joined = chunks.join('').replace(/```\n?/g, '')
  assert.equal(joined, text.replace(/```\n?/g, ''))
})
