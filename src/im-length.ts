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
 * ★ 为什么中文要换算：文章说「100 词」，而中文没有空格分词。
 *   取 1 词 ≈ 1.5 个汉字 —— **保守取值**（宁可早报，不晚报）。
 *   中英混排时分别计数再相加。
 *
 * ★ 为什么 URL 只算 1 词：一条 200 字符的链接在屏幕上只占一行，
 *   按字符数算会让「带链接的短消息」被误报成超长。
 */

/** IM 信道的建议上限（词）。文章原话是 100 词。 */
export const IM_WORD_LIMIT = 100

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
  /** 是否超过 IM 建议上限 */
  overLimit: boolean
  /** 人话提示；未超限时是空串（**不加噪音**） */
  hint: string
}

/**
 * 度量一条 IM 消息。
 *
 * 返回的 `hint` 只在超限时非空 —— 「未超限」不该在每次发送时都刷一句「正常」。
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
  const hint = overLimit
    ? '⚠ 本条约 ' + String(estWords) + ' 词（' + String(chars) + ' 字符），超过 IM 信道建议的 '
      + String(IM_WORD_LIMIT) + ' 词 —— 建议拆成两条，或把细节移进文件/文档只留结论'
    : ''
  return { chars, cjkChars, latinWords, estWords, overLimit, hint }
}
