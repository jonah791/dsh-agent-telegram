/**
 * 消息格式化与分片（2026-11-15 按官方 Bot API 文档重写）。
 *
 * ## 为什么换掉 MarkdownV2
 * 官方 `parse_mode` 支持三种：**MarkdownV2 / HTML / Markdown**。
 * 旧实现用 MarkdownV2，而它要转义 `_ * [ ] ( ) ~ ` > # + - = | { } . !` 等 21 个字符
 * ——连句末的 `.` 和 `!` 都要转义。后果是「一个字符漏转 ⇒ 整条 400 ⇒ 降级纯文本丢格式」，
 * 于是旧代码里长了一个「解析失败自动降级」的补丁。**那个补丁不是修复，是在绕自己挖的坑。**
 *
 * HTML 只需转义三个字符（`&` `<` `>`），且官方能力更多：
 *   `<pre><code class="language-python">` 语法高亮
 *   `<blockquote expandable>` 折叠引用
 *   `<b> <i> <u> <s> <code> <a href> <tg-spoiler> <tg-emoji> <tg-time>`
 *
 * ## 本模块的取舍
 * 只做「Markdown 常见子集 → Telegram HTML」的**确定性**转换：
 * 认不出的语法**原样保留成文本**（再转义），不猜它想表达什么。
 * 猜错格式比不做格式更糟——它会让消息读起来像乱码。
 */

/** HTML 转义：官方只要求这三个（比 MarkdownV2 的 21 个少一个数量级） */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// 占位符用两个不会出现在消息里的控制字符包住下标，避免与正文冲突
const PH_OPEN = '\u0000'
const PH_CLOSE = '\u0001'
const PH_RE = new RegExp(PH_OPEN + '(\\d+)' + PH_CLOSE, 'g')

/**
 * Markdown 子集 → Telegram HTML。
 *
 * 处理顺序是承重的：**先把要生成 HTML 的片段抽成占位符**，最后统一转义剩下的纯文本，
 * 再把占位符还原。反过来做（先转义再替换）会把刚生成的标签一起转义掉。
 */
export function markdownToTelegramHtml(md: string): string {
  const slots: string[] = []
  const hold = (html: string): string => {
    slots.push(html)
    return PH_OPEN + String(slots.length - 1) + PH_CLOSE
  }

  let s = md

  // ① 围栏代码块 ```lang ... ```（必须最先抽：里面的 `*` `_` 不该被当格式）
  s = s.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_m, lang: string, body: string) => {
    const l = lang.trim()
    const cls = l !== '' ? ' class="language-' + escapeHtml(l) + '"' : ''
    return hold('<pre><code' + cls + '>' + escapeHtml(body.replace(/\n$/, '')) + '</code></pre>')
  })

  // ② 行内代码 `...`
  s = s.replace(/`([^`\n]+)`/g, (_m, body: string) => hold('<code>' + escapeHtml(body) + '</code>'))

  // ③ 链接 [text](url)
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) =>
    hold('<a href="' + escapeHtml(url) + '">' + escapeHtml(label) + '</a>'))

  // ④ 删除线 ~~x~~
  s = s.replace(/~~([^~\n]+)~~/g, (_m, body: string) => hold('<s>' + escapeHtml(body) + '</s>'))

  // ⑤ 粗体 **x**
  s = s.replace(/\*\*([^*\n]+)\*\*/g, (_m, body: string) => hold('<b>' + escapeHtml(body) + '</b>'))

  // ⑥ 斜体 *x* / _x_
  //    要求两侧落在边界上，避免把 `2*3*4` 这种算式吃掉
  s = s.replace(/(^|[\s(（])\*([^*\n]+)\*(?=$|[\s)）.,;:!?。，；：！？])/g,
    (_m, pre: string, body: string) => pre + hold('<i>' + escapeHtml(body) + '</i>'))
  s = s.replace(/(^|[\s(（])_([^_\n]+)_(?=$|[\s)）.,;:!?。，；：！？])/g,
    (_m, pre: string, body: string) => pre + hold('<i>' + escapeHtml(body) + '</i>'))

  // ⑦ 引用块：连续 `>` 开头的行合成一个 blockquote（官方支持，MarkdownV2 时代做不到）
  s = s.replace(/(^|\n)((?:>[ \t]?[^\n]*(?:\n|$))+)/g, (_m, pre: string, block: string) => {
    const lines = block.replace(/\n$/, '').split('\n')
      .map((ln) => escapeHtml(ln.replace(/^>[ \t]?/, '')))
    return pre + hold('<blockquote>' + lines.join('\n') + '</blockquote>')
  })

  // ⑧ 剩下的都是纯文本 —— 一次转义（占位符里的 \u0000/\u0001 不受影响）
  s = escapeHtml(s)

  // ⑨ 还原
  return s.replace(PH_RE, (_m, i: string) => slots[Number(i)] ?? '')
}

/** 去掉 Markdown 符号（仅在 HTML 发送失败、降级纯文本时用；这是保底路径，不是主路 */
export function stripMarkdown(text: string): string {
  return text
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, '$1')
    .replace(/[_*`~]/g, '')
}

/**
 * 按**语义边界**分片（旧的按字符硬切会把代码块劈成两半、把列表从中间截断）。
 *
 * 优先级：段落（`\n\n`）> 行（`\n`）> 句末标点 > 空格 > 硬切。
 * 另外做一件旧版没做的事：**代码块围栏必须配对** —— 若本片 ``` 计数为奇数，
 * 就在片尾补一个 ``` 并把下一片开头补回 ```，否则 Telegram 会把后半段当普通文本渲染。
 */
export function smartChunks(text: string, limit: number): string[] {
  if (limit <= 0) return [text]
  if (text.length <= limit) return [text]

  const chunks: string[] = []
  let rest = text
  const floor = Math.floor(limit * 0.3) // 切点太靠前就别切了，宁可超一点点

  while (rest.length > limit) {
    let cut = -1

    const para = rest.lastIndexOf('\n\n', limit)
    if (para > floor) cut = para + 2

    if (cut < 0) {
      const line = rest.lastIndexOf('\n', limit)
      if (line > floor) cut = line + 1
    }

    if (cut < 0) {
      const head = rest.slice(0, limit)
      const m = head.match(/[^。！？.!?\n]*[。！？.!?]/g)
      if (m !== null && m.length > 0) {
        const last = m[m.length - 1]!
        const idx = head.lastIndexOf(last)
        if (idx > floor) cut = idx + last.length
      }
    }

    if (cut < 0) {
      const sp = rest.lastIndexOf(' ', limit)
      if (sp > floor) cut = sp + 1
    }

    if (cut <= 0) cut = limit

    let piece = rest.slice(0, cut)
    const fences = (piece.match(/```/g) ?? []).length
    if (fences % 2 === 1) {
      // 切在代码块中间：片尾闭合，下一片重新打开
      piece += '\n```'
      rest = '```\n' + rest.slice(cut)
    } else {
      rest = rest.slice(cut)
    }
    chunks.push(piece)
  }
  chunks.push(rest)
  return chunks
}
