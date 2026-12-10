/**
 * IM 信道的长度度量（纯函数 · 零 IO）。
 *
 * 存在理由：文章《Super-agent 设计探索》§4.2 M2 ——
 *   「IM 信道：低打扰、只问直接问题、给简短结论、**单次回复不超过 100 词**」。
 *
 * ★ 为什么是「度量 + 报告」而不是「自动截断」：
 *   截断会**破坏信息**（半句话比长句更糟），而「哪部分能砍」是语义判断，不是长度函数能做的。
 *   所以本模块只回答「这条有多长、超没超」，**把决定权留给发送方**
 *   （AGENTS.md §1.3：机制把信号送达、不代替决策）。
 *
 * ★ 2026-12-10 补：光「报告」不构成拦截力，所以加了一条**硬上限**（IM_HARD_LIMIT）。
 *   分工不变——本模块仍只是纯函数，只产出 `blocked` 这个**判断输入**，
 *   拒绝与放行都由调用方做（`telegram_send` 读到 blocked 就拒，除非显式 forceLength）。
 *   变的只是：把「超太多」从建议区挪进了决策区。
 *
 * ★ 为什么中文要换算：文章说「100 词」，而中文没有空格分词。
 *   取 1 词 ≈ 1.5 个汉字 —— **保守取值**（宁可早报，不晚报）。
 *   中英混排时分别计数再相加。
 *
 * ★ 为什么 URL 只算 1 词：一条 200 字符的链接在屏幕上只占一行，
 *   按字符数算会让「带链接的短消息」被误报成超长。
 */

/** IM 信道的建议上限（词）。文章原话是 100 词。 */
export const IM_WORD_LIMIT = 100

/**
 * IM 信道的**硬上限**（词）。超过这条线，`telegram_send` 默认拒绝发送。
 *
 * ★ 为什么要一条硬线：100 词那条判据存在了很久，而它**从未拦下过任何一条**——
 *   三次实测超限全部照发（260 词 / 440 字符 / 106 词 213 字符），
 *   其中最后一次我**正在读着它自己的记录**，发出去的消息仍然超限。
 *   ⇒ 「存在一条判据」不构成拦截力；判据要在**发送前**有决定权，
 *     而「发送之后再报 overLimit」的那种判据，判的是历史，不是这一次。
 *
 * ★ 为什么是 200，不是 150 也不是 400：
 *   200 词 ≈ 300 汉字，在手机上已经要滚动才能看完——**一屏放不下就不再是「汇报」，是「文档」**，
 *   而文档有更好的载体（文件、面板、或用 `telegram_edit` 更新同一条）。
 *   400 太宽（等于没闸，而现在最大的一次实测才 209 词，闸形同虚设）；
 *   150 太紧（正常的三段式汇报会被误拦，而**误拦会训练我养成加 forceLength 的习惯**，
 *   那等于把闸拆掉）。
 */
export const IM_HARD_LIMIT = 200

/** 汉字换算成「词」的除数（1 词 ≈ 1.5 汉字，保守）。 */
export const CJK_PER_WORD = 1.5

/** CJK 字符（中日韩 + 假名 + 谚文）—— 逐字计数，不按空格分词。 */
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]/

export interface ImLength {
  /** 字符数（按码点，emoji 不拆成两半） */
  chars: number
  /** CJK 字符数 */
  cjkChars: number
  /** 拉丁词数（URL 只算 1） */
  latinWords: number
  /** 估算总词数（cjkChars / 1.5 + latinWords） */
  estWords: number
  /** 是否超过 IM 建议上限（**建议**拆条，调用方可以照发） */
  overLimit: boolean
  /** 是否超过 IM 硬上限（调用方**默认应拒绝**，除非显式放行） */
  blocked: boolean
  /** 人话提示；未超限时是空串（**不加噪音**） */
  hint: string
}

/**
 * 度量一条 IM 消息。
 *
 * 返回的 `hint` 只在超限时非空 —— 「未超限」不该在每次发送时都刷一句「正常」。
 *
 * ⚠ `hint` 描述的是**规则**，不是**结果**：纯函数管不到调用方会不会真的发送，
 *   所以这里绝不写「已发送 / 未发送」（那是一句会随时变成谎话的断言）。
 */
export function measureImLength(text: string): ImLength {
  const chars = [...text].length
  // URL 先摘出来，避免一条链接被算成几十个「词」
  const urls = text.match(/https?:\/\/\S+/g) ?? []
  const withoutUrls = text.replace(/https?:\/\/\S+/g, ' ')
  const cjkChars = [...withoutUrls].filter((c) => CJK_RE.test(c)).length
  const latinPart = withoutUrls.replace(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]/g, ' ')
  const latinWords = (latinPart.match(/[A-Za-z0-9_]+(?:['’-][A-Za-z0-9_]+)*/g) ?? []).length + urls.length
  const estWords = Math.round(cjkChars / CJK_PER_WORD + latinWords)
  const overLimit = estWords > IM_WORD_LIMIT
  const blocked = estWords > IM_HARD_LIMIT
  const hint = blocked
    ? '⛔ 本条约 ' + String(estWords) + ' 词（' + String(chars) + ' 字符），超过 IM 信道硬上限 '
      + String(IM_HARD_LIMIT) + ' 词 —— 默认拒绝发送，除非传 forceLength: true。'
      + '只给结论与直接问题，细节移进文件/文档，或用 telegram_edit 更新同一条'
    : overLimit
      ? '⚠ 本条约 ' + String(estWords) + ' 词（' + String(chars) + ' 字符），超过 IM 信道建议的 '
        + String(IM_WORD_LIMIT) + ' 词 —— 建议拆成两条，或把细节移进文件/文档只留结论'
      : ''
  return { chars, cjkChars, latinWords, estWords, overLimit, blocked, hint }
}
