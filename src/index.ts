/**
 * dsh-agent-telegram：Telegram 一体化插件（inbound + outbound 合并，2026-08-21）
 *
 * 取代旧双插件架构（dsh-agent-telegram inbound + dsh-agent-telegram-outbound）。
 * 一个 bot 连接、共享 owner 绑定 / offset / 日志文件，双向能力统一：
 *
 * ── Inbound（收）：长轮询 getUpdates（timeout=25s）→ owner 白名单绑定 →
 *    文本注入主会话（agent.steer，空闲开 turn / 运行中 step 边界实时干预）→
 *    回复回传（pending 覆盖 + typing 心跳 + assistant/message 事件回传）。
 *    命令：/status /help /ping。
 * ── Outbound（发）：telegram_send（爱丽丝主动发） + telegram_status（诊断）。
 *    可靠：429 尊重 retry_after 退避；5xx/网络退避重试；MarkdownV2 智能转义 +
 *    降级纯文本（内容必达）；4096 分片不切开结构；失败入 outbox 持久化防丢失
 *    （启动 + 周期 flush 自动重发）。
 *
 * 安全：token 在 Config（主人显式提供）；owner 白名单（配置 > 绑定文件 > 首个消息）；
 * 非 owner 静默忽略；不写记忆库；无未知会话访问。
 *
 * 持久化（DSH_HOME 下）：telegram-owner.json / telegram-offset.json / telegram.log /
 * telegram-pending.json / telegram-outbox.json / telegram-outbound.log
 *
 * 代理：显式 proxyUrl > HTTP(S)_PROXY/ALL_PROXY > Windows 系统代理 > direct；
 *      Telegram 请求走独立 undici ProxyAgent，不依赖 web 进程启动环境。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent' // Context.agents / session 事件类型 merge
import type {} from '@deepseek-ai/dsh-session'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { decideColdAlertPush, type ColdStartAlertPayload } from './cold-alert.ts'
import { decidePollAlert, decidePollRecovery } from './poll-alert.ts'
import { isRealUserMessage, resolveTargetSession, type SessionActivity } from './session-target.ts'
import { measureImLength } from './im-length.ts'
import { markdownToTelegramHtml, smartChunks, stripMarkdown } from './format.ts'
import { createTelegramHttpClient, proxyLabel, resolveProxy, type ProxyResolution, type TelegramHttpClient } from './proxy.ts'
import {
  diffSwitch, readSwitchOverride, resolveSwitch, switchPath,
  type SwitchOverride, type SwitchSource, type SwitchState,
} from './switch.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-agent-telegram': { kind: 'dsh-agent-telegram' }
  }
}

/**
 * DSH 0.1.6 适配：`Session.events` 公共属性已移除——同步读取 Session 历史全线弃用
 * （见 deepseek-harness/.agents/notes/implemented/architecture/
 * 2026-09-09-deprecate-synchronous-session-event-reads.md）。改用同语义的
 * `snapshotEvents()`，并保留异常归一：会话未装载时读历史曾抛 TypeError，
 * 该类异常若从定时器逃逸会杀死宿主 web 进程（2026-09-14 线上事故）。
 */
function sessionEvents(session: { snapshotEvents(): readonly unknown[] }): readonly unknown[] {
  try {
    const events = session.snapshotEvents()
    return Array.isArray(events) ? events : []
  } catch {
    return []
  }
}

// ── 入站文件（2026-11-02 · 主人要求「大多数文件格式能双向传递」）──
// 出站一直有 telegram_send_file（按扩展名分发 5 种方法），缺的是**反向**：
// pollOnce 原来只认 `message.text`，非文本消息在 `text === undefined` 那一步就被 continue 掉了，
// 主人发来的任何文件都无声消失。Bot API 的**下载**上限是 20MB（比上传的 50MB 小），超了只能如实说取不到。

export const TG_DOWNLOAD_MAX = 20 * 1024 * 1024

export interface IncomingFile {
  fileId: string
  fileName: string
  mime?: string
  size?: number
  kind: string
}

type TgFilePart = {
  file_id?: string
  file_name?: string
  mime_type?: string
  file_size?: number
}
export type TgMessageLike = {
  document?: TgFilePart
  photo?: TgFilePart[]
  voice?: TgFilePart
  audio?: TgFilePart
  video?: TgFilePart
  animation?: TgFilePart
  video_note?: TgFilePart
  sticker?: TgFilePart
  caption?: string
}

/** photo 是尺寸数组 ⇒ 取末位（Telegram 按从小到大排）。其余类型都是单对象。 */
export function extractIncomingFile(msg: TgMessageLike): IncomingFile | null {
  const one = (part: TgFilePart | undefined, fallbackName: string, kind: string): IncomingFile | null =>
    part?.file_id === undefined
      ? null
      : {
          fileId: part.file_id,
          fileName: part.file_name ?? fallbackName,
          mime: part.mime_type,
          size: part.file_size,
          kind,
        }

  if (msg.document?.file_id !== undefined) return one(msg.document, 'document', 'document')
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    return one(msg.photo[msg.photo.length - 1], 'photo.jpg', 'photo')
  }
  return (
    one(msg.voice, 'voice.ogg', 'voice') ??
    one(msg.audio, 'audio.mp3', 'audio') ??
    one(msg.video, 'video.mp4', 'video') ??
    one(msg.animation, 'animation.mp4', 'animation') ??
    one(msg.video_note, 'video_note.mp4', 'video_note') ??
    one(msg.sticker, 'sticker.webp', 'sticker')
  )
}

/**
 * 文件名清洗。**先按路径语义只留最后一段**（`../../etc/passwd` → `passwd`、`C:\a\x.zip` → `x.zip`），
 * 再去 Windows 保留字符与控制字符、限长。
 * 只做「替换非法字符」是不够的：`..` 段在剥掉 `/` 之后仍会留在名里（变成 `_.._etc_passwd`），
 * 虽然已经不能穿越，但看起来像被污染的垃圾名；先取 basename 才干净。
 */
export function safeIncomingName(name: string): string {
  const last = name
    .split(/[\\/]/)
    .filter((x) => x !== '' && !/^\.+$/.test(x)) // 丢空段，也丢「全由点组成」的段（. / .. / ... 在 Windows 上都非法）
    .pop() ?? ''
  const cleaned = last
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f]/g, '')
    .trim()
  return (cleaned.length > 0 ? cleaned : 'file').slice(0, 120)
}

/**
 * 拼成注入会话的文本。取不到时**必须带原因**——否则我这边看到的就是一片空白，
 * 而「没收到」与「收到但落盘失败」在上下文里长得一模一样（§3.3 空与读不到要分开）。
 */
export function formatIncomingFile(
  f: IncomingFile,
  localPath: string | null,
  error: string | null,
  caption: string,
): string {
  const size = f.size === undefined ? '' : (f.size / 1048576).toFixed(2) + ' MB'
  const body = [
    '类型：' + f.kind,
    '名称：' + f.fileName,
    size !== '' ? '大小：' + size : '',
    localPath !== null ? '本地路径：' + localPath : '⚠️ 未取到：' + (error ?? '未知原因'),
    caption.trim() !== '' ? '附言：' + caption.trim() : '',
  ].filter((x) => x !== '')
  return ['[主人通过电报发来文件]', ...body].join('\n')
}

export const name = 'agent-telegram'
export const inject = ['agents', 'sessions', 'tools'] as const

export interface Config {
  botToken: string
  ownerChatId?: number
  /** 可选：显式锁定目标会话（缺省=追踪最新活跃主会话） */
  mainSessionId?: string
  pollTimeoutMs?: number
  maxReplyChars?: number
  startDelayMs?: number
  /** outbound 重试 */
  maxRetries?: number
  retryBackoffMs?: number
  flushIntervalMs?: number
  /** 自定义 outbox 路径 */
  outboxPath?: string
  /** 禁用 inbound 轮询（只留 outbound 工具） */
  inboundEnabled?: boolean
  /** 禁用 outbound 工具（只留 inbound） */
  outboundEnabled?: boolean
  /** telegram_ask 单题等待超时 ms（缺省 600000=10 分钟） */
  askTimeoutMs?: number
  /** 会话不可用期间消息重试投递的总时限 ms（缺省 300000=5 分钟） */
  retryMaxMs?: number
  /** telegram_ask 是否启用（缺省 true） */
  askEnabled?: boolean
  /** coldstart 告警文件路径（缺省 $DSH_HOME/life-core/coldstart-alert.json） */
  coldstartAlertPath?: string
  /** coldstart 告警轮询间隔 ms（缺省 60000） */
  coldstartWatchIntervalMs?: number
  /** inbound 连续失败达该次数 → 主动告警主人（走 outbound；缺省 30，0=关闭） */
  pollFailAlertThreshold?: number
  /** Telegram 出口代理。空=自动探测；direct/none/off=显式直连 */
  proxyUrl?: string
}
export const Config = z.object({
  // botToken 单一来源（2026-09-06）：config 可选（空 → apply 里读 .credentials.yaml refs.TELEGRAM_BOT_TOKEN 兜底）
  botToken: z.string().default(''),
  ownerChatId: z.number().required(false),
  mainSessionId: z.string().required(false),
  pollTimeoutMs: z.number().default(25000),
  maxReplyChars: z.number().default(3800),
  startDelayMs: z.number().default(5000),
  maxRetries: z.number().default(3),
  retryBackoffMs: z.number().default(1500),
  flushIntervalMs: z.number().default(60000),
  outboxPath: z.string().required(false),
  inboundEnabled: z.boolean().default(true),
  outboundEnabled: z.boolean().default(true),
  askTimeoutMs: z.number().default(600000),
  retryMaxMs: z.number().default(300000),
  askEnabled: z.boolean().default(true),
  coldstartAlertPath: z.string().required(false),
  coldstartWatchIntervalMs: z.number().default(60000),
  pollFailAlertThreshold: z.number().default(30),
  proxyUrl: z.string().default(''),
})

const API = 'https://api.telegram.org/bot'
const homeDir = () => process.env.DSH_HOME ?? join(homedir(), '.dsh')
const ownerFile = () => join(homeDir(), 'telegram-owner.json')
const offsetFile = () => join(homeDir(), 'telegram-offset.json')
const logFile = () => join(homeDir(), 'telegram.log')
const pendingFile = () => join(homeDir(), 'telegram-pending.json')
const outboxFile = () => join(homeDir(), 'telegram-outbox.json')

// ════════════════════════ 运行时开关（2026-11-15） ════════════════════════
// 纯逻辑住在 ./switch.ts —— 抽出去的理由：那三件事（读 override / 合成生效值 / 算变更）
// 只依赖路径与对象，抽出来才能被单测直接跑，不必为了测一条「优先级」把整个
// `@deepseek-ai/*` 依赖图拉进测试进程。
//
// 背景（主人 2026-11-15 01:09 原话「**能通信但没有开关**」）：
// `inboundEnabled` / `outboundEnabled` / `askEnabled` 三个配置项原本是**启动期决策**
// （`if (config.xxxEnabled !== false)` 在 `apply()` 里只判一次），于是「关掉」=
// 根本不注册工具 / 根本不启动轮询 ⇒ 想改回来**必须重启 web**。
// 通信本身没坏（日志里 inbound/outbound 都在跑），缺的是**运行时可拨的开关**。
//
// 真源三层（前者覆盖后者）：运行时 override（落盘、跨重启保留）> 配置（yml 冷启动基线）> 缺省 true。
// 判据：拨开关**不重启**、**立刻生效**、**重启后仍是拨过的状态**。
export const switchFile = () => switchPath(homeDir())

function tgLog(level: 'info' | 'warn' | 'error', event: string, detail?: string): void {
  const line = '[' + new Date().toISOString() + '] [' + level + '] ' + event + (detail ? ' ' + detail : '')
  console.log('[dsh-agent-telegram] ' + line)
  try { appendFileSync(logFile(), line + '\n', 'utf8') } catch { /* 日志失败不阻塞 */ }
}

// ════════════════════════ Markdown 处理（inbound/outbound 共用） ════════════════════════

/** 直播消息清洗：移除 Markdown 符号（粗体/斜体/代码/链接 → 纯文本内容） */
// 消息格式化与分片已抽到 ./format.ts（2026-11-15 按官方 Bot API 文档重写）：
// 那里做 Markdown 子集 → Telegram **HTML** 的确定性转换（只需转义 & < > 三个字符），
// 以及按语义边界分片（段落 > 行 > 句末 > 空格 > 硬切，且代码块围栏必须配对）。
//
// 旧实现用 MarkdownV2 —— 要转义 `_ * [ ] ( ) ~ ` > # + - = | { } . !` 等 21 个字符，
// 连句末的 `.` `!` 都要转，一个漏转就整条 400 → 触发「降级纯文本」丢格式。
// 那个降级补丁不是修复，是绕自己挖的坑；换成 HTML 之后它退化成保底路径。

/** 消息文本提取：只取 text 块（reasoning/tool-call 等非文本块不输出） */
function summarizeBlocks(message: Message | undefined): string {
  if (message === undefined) return ''
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

// ════════════════════════ 主插件 ════════════════════════

export function apply(ctx: Context, config: Config): void {
  const logger = ctx.logger('dsh-agent-telegram')
  // botToken 单一来源（2026-09-06 凭据迁移）：config 优先（兼容旧配置）→ .credentials.yaml refs 兜底。
  // .credentials.yaml 在 DSH_HOME（不入 git），patch config 会被 git 跟踪——凭据迁移到文件更安全。
  if (!config.botToken) {
    try {
      const cred = readFileSync(join(homeDir(), '.credentials.yaml'), 'utf8')
      // YAML 字符串值可能带引号（"..." 或 '...'）——清洗后才是真实 token（2026-09-07 修复：引号污染导致 404）
      const m = cred.match(/^\s*TELEGRAM_BOT_TOKEN:\s*(?:"([^"]+)"|'([^']+)'|(\S+))/m)
      const raw = (m && (m[1] ?? m[2] ?? m[3])) ?? ''
      if (raw) {
        config.botToken = raw
        tgLog('info', 'botToken 来自 .credentials.yaml（config 为空）')
      }
    } catch { /* 无凭据文件：保持 config 值 */ }
  }
  tgLog('info', 'apply (HMR probe)', 'inbound=' + String(config.inboundEnabled) + ' outbound=' + String(config.outboundEnabled))

  // ── HTTP 代理：配置 > 环境 > Windows 系统代理 > 直连 ──
  let proxyResolution: ProxyResolution = { url: '', source: 'direct' }
  let proxyConfigError = ''
  try {
    proxyResolution = resolveProxy(config.proxyUrl, process.env)
  } catch (e) {
    proxyConfigError = String(e)
    tgLog('error', '代理配置无效', proxyConfigError)
  }
  let httpClient: TelegramHttpClient | null = null
  let httpClientPromise: Promise<TelegramHttpClient> | null = null
  function getHttpClient(): Promise<TelegramHttpClient> {
    if (proxyConfigError !== '') return Promise.reject(new Error('代理配置无效：' + proxyConfigError))
    if (httpClientPromise === null) {
      httpClientPromise = createTelegramHttpClient(proxyResolution)
        .then((client) => {
          httpClient = client
          tgLog('info', 'HTTP 通道就绪', 'proxy=' + client.label + ' source=' + client.source)
          return client
        })
        .catch((e) => {
          httpClientPromise = null
          tgLog('error', 'HTTP 通道初始化失败', String(e))
          throw e
        })
    }
    return httpClientPromise
  }
  ctx.effect(() => () => {
    httpClientPromise = null
    const client = httpClient
    httpClient = null
    if (client !== null) void client.close()
  })
  tgLog('info', '出口解析', 'proxy=' + proxyLabel(proxyResolution.url) + ' source=' + proxyResolution.source)

  // ════════ 运行时开关：内存态 + 落盘（2026-11-15） ════════
  // 每次拨动都重算 ⇒ `loop()` 与工具执行处**读实时值**，不再缓存启动期的判断。
  let swOverride = readSwitchOverride(switchFile())
  let swResolved = resolveSwitch(config, swOverride)
  let sw = swResolved.state

  function snapshotSwitch() {
    return {
      inbound: sw.inbound,
      outbound: sw.outbound,
      ask: sw.ask,
      source: swResolved.source,
      updatedAt: swOverride.updatedAt ?? '',
      path: switchFile(),
    }
  }

  /**
   * 拨开关：写内存 → 落盘 → 重算生效值。**立刻生效**（不重启 web）。
   * 只改传进来的键，未传的保持原值（部分更新，避免「改一个不小心把另两个重置」）。
   */
  function setSwitch(patch: { inbound?: boolean; outbound?: boolean; ask?: boolean }) {
    swOverride = { ...swOverride, ...patch, updatedAt: new Date().toISOString() }
    try {
      mkdirSync(homeDir(), { recursive: true })
      writeFileSync(switchFile(), JSON.stringify(swOverride, null, 2), 'utf8')
    } catch (e) {
      // 落盘失败不能让内存态失效——本次照样生效，只是重启后会丢
      tgLog('warn', '开关落盘失败（内存态仍生效，重启后会回落）', String(e))
    }
    swResolved = resolveSwitch(config, swOverride)
    sw = swResolved.state
    tgLog('info', 'switch', 'inbound=' + String(sw.inbound) + ' outbound=' + String(sw.outbound) + ' ask=' + String(sw.ask))
    return snapshotSwitch()
  }

  // ── 共享状态：owner / offset / pending（inbound 用） + outbox（outbound 用） ──
  let ownerChatId: number | null = config.ownerChatId ?? null
  try {
    if (ownerChatId === null && existsSync(ownerFile())) {
      const saved = JSON.parse(readFileSync(ownerFile(), 'utf8')) as { ownerChatId?: number }
      if (typeof saved.ownerChatId === 'number') ownerChatId = saved.ownerChatId
    }
  } catch { /* 损坏忽略 */ }

  // 诊断（2026-10-07 事故）：最近一次 apiCall 的失败原因。
  // 事故形状——poll 不传 retry ⇒ apiCall 里所有 lastErr 都不落日志，409 的具体 description 被完全丢弃；
  // 结果是「收信死了近 2 小时」只能靠外部脚本调 Telegram 才查出根因（webhook 抢占 getUpdates）。
  // 这里只存最近一次、只用于日志与告警，不参与任何业务判断。
  let lastApiFailure = ''

  // ── Telegram API 原语（共享：poll 用超时 90s，send 用 30s + 重试） ──
  async function apiCall<T>(method: string, params: Record<string, unknown>, opts?: { timeoutMs?: number; retry?: boolean }): Promise<T | null> {
    const timeoutMs = opts?.timeoutMs ?? 30000
    const doRetry = opts?.retry ?? false
    const maxRetries = config.maxRetries ?? 3
    const retryBackoffMs = config.retryBackoffMs ?? 1500
    let lastErr = ''
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const client = await getHttpClient()
        const res = (await client.fetch(API + config.botToken + '/' + method, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(timeoutMs),
        })) as unknown as {
          ok: boolean
          status: number
          text(): Promise<string>
          json(): Promise<{ ok: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } }>
        }
        if (res.ok) {
          const json = await res.json()
          if (json.ok && json.result !== undefined) return json.result
          if (json.description !== undefined) {
            if (json.description.includes('Too Many Requests') && doRetry) {
              const retryAfter = json.parameters?.retry_after ?? 2
              tgLog('warn', '429 限流', 'attempt=' + attempt + ' retry_after=' + retryAfter)
              await new Promise((r) => setTimeout(r, retryAfter * 1000))
              continue
            }
            lastErr = json.description
            lastApiFailure = method + ' error_code=' + String(json.error_code ?? '?') + ' ' + json.description
            return null
          }
          lastErr = 'ok=true 但无 result（响应形状异常）'
          lastApiFailure = method + ' → ' + lastErr
          return null
        }
        // HTTP 非 2xx：Telegram 把**真实原因写在 body 里**（409 冲突 / 401 令牌无效 / 404 方法不存在）。
        // 原实现只记 status 不读 body（2026-10-07 事故：409 的 "can't use getUpdates method while
        // webhook is active" 被丢了，收信死近 2 小时查不出根因）。
        let bodySnippet = ''
        try { bodySnippet = (await res.text()).slice(0, 300) } catch { /* body 读不出就只留状态码 */ }
        lastErr = 'HTTP ' + res.status + (bodySnippet ? ' ' + bodySnippet : '')
        lastApiFailure = method + ' → ' + lastErr
        if (doRetry) tgLog('warn', 'api ' + method + ' HTTP ' + res.status, 'attempt=' + attempt)
      } catch (e) {
        lastErr = String(e)
        lastApiFailure = method + ' → ' + lastErr
        if (doRetry) tgLog('warn', 'api ' + method + ' 网络错误', 'attempt=' + attempt + ' ' + lastErr)
      }
      if (doRetry && attempt < maxRetries) {
        const backoff = retryBackoffMs * Math.pow(2, attempt)
        await new Promise((r) => setTimeout(r, backoff))
      } else if (!doRetry) {
        break
      }
    }
    if (doRetry) tgLog('warn', 'api ' + method + ' 重试耗尽', lastErr)
    return null
  }

  // 发送（分片 + MarkdownV2 降级链）：返回 message_id 或 null
  // ── 入站文件落盘（2026-11-02 · 双向传递的「收」这一半）──
  // 走 getFile 拿 file_path → 官方下载端点 → 存 $DSH_HOME/telegram-inbox/<UTC 日期>/。
  // **落盘而不是塞进上下文**：二进制进不了消息，路径能进——我后续用 read_image / fetch_document 去读。
  // ⚠ 下载端点是 `api.telegram.org/file/bot<token>/<path>`，比方法端点多一个 `/file` 段。
  async function downloadIncomingFile(f: IncomingFile): Promise<{ path: string | null; error: string | null }> {
    if (f.size !== undefined && f.size > TG_DOWNLOAD_MAX) {
      return {
        path: null,
        error: '文件 ' + (f.size / 1048576).toFixed(1) + 'MB 超过 Bot API 下载上限 20MB（这个上限比上传的 50MB 小）',
      }
    }
    const info = await apiCall<{ file_path?: string; file_size?: number }>('getFile', { file_id: f.fileId })
    if (info === null || info.file_path === undefined) {
      return { path: null, error: 'getFile 失败：' + (lastApiFailure || '未记录原因') }
    }
    const url = 'https://api.telegram.org/file/bot' + config.botToken + '/' + info.file_path
    try {
      const client = await getHttpClient()
      const res = (await client.fetch(url, { signal: AbortSignal.timeout(120000) })) as unknown as {
        ok: boolean
        status: number
        arrayBuffer(): Promise<ArrayBuffer>
      }
      if (!res.ok) return { path: null, error: '下载 HTTP ' + res.status }
      const buf = Buffer.from(await res.arrayBuffer())
      // 时间戳与日期目录都用**本地时间**：`toISOString()` 给的是 UTC，本地 19:33 会写成 11:33，
      // 凌晨发的东西还会落进「昨天」的目录。路径是我日后回看的唯一坐标，不能差 8 小时。
      const now = new Date()
      const p2 = (n: number): string => String(n).padStart(2, '0')
      const day = now.getFullYear() + '-' + p2(now.getMonth() + 1) + '-' + p2(now.getDate())
      const dir = join(homeDir(), 'telegram-inbox', day)
      mkdirSync(dir, { recursive: true })
      const stamp = day.replace(/-/g, '') + '-' + p2(now.getHours()) + p2(now.getMinutes()) + p2(now.getSeconds())
      const dest = join(dir, stamp + '-' + safeIncomingName(f.fileName))
      writeFileSync(dest, buf)
      tgLog('info', '入站文件已落盘', 'kind=' + f.kind + ' bytes=' + String(buf.length) + ' path=' + dest)
      return { path: dest, error: null }
    } catch (e) {
      return { path: null, error: '下载异常：' + String(e) }
    }
  }

  /**
   * 发送文本。参数按官方 `sendMessage` 参数表补齐（2026-11-15）：
   *   · `link_preview_options.is_disabled` —— **默认关链接预览**：
   *     长 URL 的预览会占掉大半屏并把正文挤走，聊天里只需要看得见地址本身
   *   · `disable_notification` —— 静默发送（夜间/低打扰场景由 `opts.silent` 指定）
   *
   * 格式走 **HTML**（官方只要求转义 `& < >`），失败才降级纯文本。
   * 降级路径现在只是保底：旧版用 MarkdownV2 要转义 21 个字符，经常踩到。
   */
  async function sendText(
    chatId: number,
    text: string,
    plain = false,
    retry = false,
    opts: { silent?: boolean } = {},
  ): Promise<number | null> {
    if (text.length === 0) return null
    const limit = Math.min(4096, config.maxReplyChars ?? 3800)
    const chunks = plain ? [text] : smartChunks(text, limit)
    let firstId: number | null = null
    for (const chunk of chunks) {
      const base: Record<string, unknown> = {
        chat_id: chatId,
        link_preview_options: { is_disabled: true },
      }
      if (opts.silent === true) base.disable_notification = true

      if (plain) {
        const r = await apiCall<{ message_id: number }>('sendMessage', { ...base, text: chunk }, { retry })
        if (r === null) return null
        firstId = r.message_id
        continue
      }
      let r = await apiCall<{ message_id: number }>('sendMessage', {
        ...base, text: markdownToTelegramHtml(chunk), parse_mode: 'HTML',
      }, { retry })
      if (r === null) {
        tgLog('warn', 'HTML 发送失败，降级纯文本', 'len=' + String(chunk.length))
        r = await apiCall<{ message_id: number }>('sendMessage', { ...base, text: stripMarkdown(chunk) }, { retry })
      }
      if (r === null) return null
      firstId = r.message_id
    }
    return firstId
  }

  /**
   * 编辑一条已发出的消息（官方 `editMessageText`，2026-11-15 新增）。
   *
   * 为什么这是「控制」的核心：进度/状态类信息应该**更新同一条**，
   * 而不是每步发一条新的把聊天刷满。旧版没有这个能力，只能靠「少发」省事。
   *
   * 官方约束（照文档，逐条处理）：
   *   · 只能编辑**本 bot 自己发的**消息
   *   · `message is not modified` = 内容与原来一致 ⇒ **当成成功**（幂等），不是故障
   *   · 超过 48 小时的消息不能再编辑 ⇒ 报「找不到」
   *   · 正文上限 4096 —— **edit 不分片**（一条消息就是一条），超了截断并明示，
   *     不能偷偷改发一条新的（那会把「编辑」变成「新发」，与工具意图相反）
   */
  async function editMessage(
    chatId: number,
    messageId: number,
    text: string,
    plain = false,
  ): Promise<{ ok: boolean; notModified?: boolean; error?: string }> {
    if (text.length === 0) return { ok: false, error: '正文为空' }
    const limit = Math.min(4096, config.maxReplyChars ?? 3800)
    let body = text
    if (body.length > limit) body = body.slice(0, limit - 20) + '\n…（超出上限已截断）'
    const base: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      link_preview_options: { is_disabled: true },
    }
    const params = plain
      ? { ...base, text: body }
      : { ...base, text: markdownToTelegramHtml(body), parse_mode: 'HTML' }
    lastApiFailure = '' // 清掉上一次的残留，否则「未变」会被误读成上一次的错误
    const r = await apiCall<unknown>('editMessageText', params, { retry: true })
    if (r !== null) return { ok: true }
    const why = lastApiFailure
    if (why.includes('message is not modified')) return { ok: true, notModified: true }
    if (why.includes('message to edit not found') || why.includes('message can\'t be edited')) {
      return { ok: false, error: '不能编辑这条消息（可能已被删除，或超过 48 小时）' }
    }
    return { ok: false, error: why || '编辑失败（原因未记录）' }
  }

  // ════════════════════════ 文件传输（outbound） ════════════════════════

  const TG_FILE_MAX = 50 * 1024 * 1024 // Telegram Bot API 单文件上传上限 50MB

  /** 按扩展名选 Telegram 发送方法 */
  function fileMethod(path: string): { method: string; field: string; kind: string } {
    const ext = path.split('.').pop()?.toLowerCase() ?? ''
    if (['png', 'jpg', 'jpeg', 'webp', 'bmp'].includes(ext)) return { method: 'sendPhoto', field: 'photo', kind: 'photo' }
    if (['gif'].includes(ext)) return { method: 'sendAnimation', field: 'animation', kind: 'animation' }
    if (['mp4', 'webm', 'mov', 'mkv', 'avi'].includes(ext)) return { method: 'sendVideo', field: 'video', kind: 'video' }
    if (['mp3', 'm4a', 'ogg', 'wav', 'opus', 'flac'].includes(ext)) return { method: 'sendAudio', field: 'audio', kind: 'audio' }
    return { method: 'sendDocument', field: 'document', kind: 'document' }
  }

  /** 发送本地文件（multipart 上传，429 退避重试）；返回 ok/messageId/kind/error */
  async function sendFile(chatId: number, filePath: string, caption?: string): Promise<{ ok: boolean; messageId?: number; error?: string; kind: string }> {
    let st: { size: number; isFile(): boolean }
    try {
      st = statSync(filePath)
    } catch {
      return { ok: false, error: '文件不存在或不可读: ' + filePath, kind: 'document' }
    }
    if (!st.isFile()) return { ok: false, error: '不是文件: ' + filePath, kind: 'document' }
    if (st.size > TG_FILE_MAX) return { ok: false, error: '文件超过 50MB 上限: ' + Math.round(st.size / 1048576) + 'MB', kind: 'document' }
    const { method, field, kind } = fileMethod(filePath)
    const filename = basename(filePath)
    const maxRetries = config.maxRetries ?? 3
    const retryBackoffMs = config.retryBackoffMs ?? 1500
    let lastErr = ''
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const buf = readFileSync(filePath)
        const client = await getHttpClient()
        const form = client.createFormData()
        form.append(field, client.createBlob(buf), filename)
        form.append('chat_id', String(chatId))
        if (caption) form.append('caption', caption.slice(0, 1024))
        const res = (await client.fetch(API + config.botToken + '/' + method, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(120000),
        })) as unknown as {
          ok: boolean
          status: number
          json(): Promise<{ ok: boolean; result?: { message_id?: number }; description?: string; parameters?: { retry_after?: number } }>
        }
        const json: { ok: boolean; result?: { message_id?: number }; description?: string; parameters?: { retry_after?: number } } =
          await res.json().catch(() => ({ ok: false, description: '响应非 JSON' }))
        if (res.ok && json.ok && json.result?.message_id !== undefined) {
          tgLog('info', 'sendFile 成功', method + ' ' + filename + ' mid=' + json.result.message_id)
          return { ok: true, messageId: json.result.message_id, kind }
        }
        if (json.description?.includes('Too Many Requests')) {
          const retryAfter = json.parameters?.retry_after ?? 2
          tgLog('warn', 'sendFile 429', 'attempt=' + attempt + ' retry_after=' + retryAfter)
          await new Promise((r) => setTimeout(r, retryAfter * 1000))
          continue
        }
        lastErr = json.description ?? ('HTTP ' + res.status)
        tgLog('warn', 'sendFile 失败', method + ' ' + lastErr)
        return { ok: false, error: lastErr, kind }
      } catch (e) {
        lastErr = String(e)
        tgLog('warn', 'sendFile 网络错误', 'attempt=' + attempt + ' ' + lastErr)
      }
      if (attempt < maxRetries) {
        const backoff = retryBackoffMs * Math.pow(2, attempt)
        await new Promise((r) => setTimeout(r, backoff))
      }
    }
    return { ok: false, error: lastErr || '未知错误', kind }
  }

  // ════════════════════════ Inbound：长轮询 + 注入 + 回传 ════════════════════════
  let offset = 0
  let stopped = false
  let pollFailCount = 0 // 2026-09-07：getUpdates 连续失败计数（退避防日志风暴）
  let pending: { chatId: number; messageId: number; sessionId?: string } | null = null
  let typingTimer: NodeJS.Timeout | null = null
  let polling = false
  const TYPING_TTL_MS = 15000
  let lastGoodSessionId: string | null = null

  // ════════ 会话钉住（2026-11-15）════════
  // 旧行为：`resolveTargetSessionId()` 的第 ②③ 层是「**谁最近说话就发给谁**」⇒
  // 主人同时在 GUI 与 Telegram 说话时，Telegram 的消息会被注入到**那个 GUI 会话**。
  // 实测（2026-11-14）：同一句话 12:27 进 `session-3e786db2`、15:12 进 `session-03df6c83`。
  // 这看着像「电报插件在跟另一个会话说话」，实际是**目标会话在漂移**。
  //
  // 新行为：**钉住第一次成功投递的会话**，之后不漂移；它失效（重启/关闭）才重新解析并覆盖钉点。
  // 判据：一条主人消息只进一个会话；换会话必须显式 `/unpin` 或该会话真的消失。
  const pinnedFile = () => join(homeDir(), 'telegram-session.json')
  let pinnedSessionId: string | null = (() => {
    try {
      if (!existsSync(pinnedFile())) return null
      const raw = JSON.parse(readFileSync(pinnedFile(), 'utf8')) as { sessionId?: unknown }
      return typeof raw.sessionId === 'string' && raw.sessionId !== '' ? raw.sessionId : null
    } catch {
      return null // 坏文件当「没钉过」，不静默钉到错的地方
    }
  })()

  function pinSession(id: string): void {
    if (pinnedSessionId === id) return
    pinnedSessionId = id
    try {
      mkdirSync(homeDir(), { recursive: true })
      writeFileSync(pinnedFile(), JSON.stringify({ sessionId: id, pinnedAt: new Date().toISOString() }, null, 2), 'utf8')
      tgLog('info', '钉住会话', 'session=' + id)
    } catch (e) {
      tgLog('warn', '钉住会话落盘失败（本次仍生效，重启后会重新解析）', String(e))
    }
  }

  function unpinSession(): void {
    pinnedSessionId = null
    try {
      if (existsSync(pinnedFile())) rmSync(pinnedFile(), { force: true })
      tgLog('info', '解除会话钉住', '下条消息重新解析目标会话')
    } catch (e) {
      tgLog('warn', '解除钉住失败', String(e))
    }
  }

  // ── 会话不可用重试队列（2026-09-07：重启窗口期 agent 未激活时消息被直接丢弃 →
  //    入队轮询重试，agent 就绪后自动补投；retryMaxMs 上限防无限占内存） ──
  interface RetryItem { chatId: number; messageId: number; text: string; deadline: number }
  const retryQueue: RetryItem[] = []
  let retryTimer: NodeJS.Timeout | null = null

  // ── telegram_ask：电报提问等待状态机（2026-09-07 新增）
  //    发问题给 owner → 挂起等待回复 → 把答案作为工具结果返回（不注入会话） ──
  interface AskItem {
    id: string
    question: string
    header?: string
    options?: { label: string; description?: string }[]
    multiSelect: boolean
  }
  let activeAsk: {
    items: AskItem[]
    index: number
    answers: { id: string; selected: string[]; custom?: string }[]
    resolve: (v: { answers: { id: string; selected: string[]; custom?: string }[] }) => void
    reject: (e: Error) => void
    questionMsgId: number | null
    deadline: number
    timer: NodeJS.Timeout | null
    chatId: number
  } | null = null

  function clearRetryTimer(): void {
    if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null }
  }
  function pumpRetryQueue(): void {
    clearRetryTimer()
    if (retryQueue.length === 0) return
    const now = Date.now()
    // 清掉超时项
    for (let i = retryQueue.length - 1; i >= 0; i--) {
      if (retryQueue[i]!.deadline <= now) {
        tgLog('warn', '重试队列丢弃（超时）', 'text=' + retryQueue[i]!.text.slice(0, 60))
        retryQueue.splice(i, 1)
      }
    }
    if (retryQueue.length === 0) return
    const item = retryQueue[0]!
    const targetId = tryDeliver(item.chatId, item.messageId, item.text)
    if (targetId !== null) {
      retryQueue.shift()
      tgLog('info', '重试队列投递成功', 'session=' + targetId + ' 剩余=' + retryQueue.length)
    }
    if (retryQueue.length > 0) retryTimer = setTimeout(pumpRetryQueue, 2000)
  }

  /** 生成当前提问的展示文本（含已答/剩余） */
  function askRender(a: NonNullable<typeof activeAsk>): string {
    const cur = a.items[a.index]!
    const lines: string[] = []
    if (cur.header) lines.push('【' + cur.header + '】')
    lines.push('(' + (a.index + 1) + '/' + a.items.length + ') ' + cur.question)
    if (cur.options && cur.options.length > 0) {
      cur.options.forEach((o, i) => {
        lines.push('  ' + (i + 1) + '. ' + o.label + (o.description ? ' — ' + o.description : ''))
      })
      lines.push(cur.multiSelect ? '（可多选：回复 1,3 或 全部）' : '（回复序号选择；或直接输入自定义答案）')
      if (cur.options.some((o) => o.label.toLowerCase().includes('recommended'))) {
        lines.push('（推荐项已标注）')
      }
    }
    lines.push('回复 /cancel 取消本次提问')
    return lines.join('\n')
  }

  /** 解析主人对当前问题的回复 → answers 推进；返回 null 表示解析失败（让主人重答） */
  function askConsume(a: NonNullable<typeof activeAsk>, text: string): { answers: { id: string; selected: string[]; custom?: string }[] } | null {
    const cur = a.items[a.index]!
    const t = text.trim()
    const ans: { id: string; selected: string[]; custom?: string } = { id: cur.id, selected: [] }
    // 序号选择：1 / 1,3 / 1 3 → 选项 index
    if (cur.options && cur.options.length > 0) {
      const sel: number[] = []
      const parts = t.split(/[\s,，、;；]+/).filter(Boolean)
      let allMatched = true
      for (const p of parts) {
        const n = Number(p)
        if (Number.isInteger(n) && n >= 1 && n <= cur.options.length) {
          sel.push(n - 1)
        } else {
          const li = cur.options.findIndex((o) => o.label === t || o.label.toLowerCase() === t.toLowerCase())
          if (li >= 0) { sel.push(li); break }
          allMatched = false
          break
        }
      }
      if (allMatched && sel.length > 0) {
        const unique = [...new Set(sel)]
        if (!cur.multiSelect && unique.length > 1) return null // 单选却给多序号
        ans.selected = unique.map((i) => cur.options![i]!.label)
      } else if (t.toLowerCase() === '全部' || t === 'all') {
        if (cur.multiSelect) {
          ans.selected = cur.options.map((o) => o.label)
        } else { return null }
      } else if (/^\/cancel$/i.test(t)) {
        return { answers: a.answers.concat([{ id: cur.id, selected: [], custom: '/cancel' }]) }
      } else {
        // 自由文本 → custom
        ans.custom = t
        ans.selected = []
      }
    } else {
      if (/^\/cancel$/i.test(t)) return { answers: a.answers.concat([{ id: cur.id, selected: [], custom: '/cancel' }]) }
      ans.custom = t
      ans.selected = []
    }
    return { answers: a.answers.concat([ans]) }
  }

  /** 收尾：resolve/reject activeAsk + 清 timer */
  function finishAsk(v: { answers: { id: string; selected: string[]; custom?: string }[] } | Error): void {
    const a = activeAsk
    if (a === null) return
    activeAsk = null
    if (a.timer !== null) { clearTimeout(a.timer); a.timer = null }
    if (v instanceof Error) a.reject(v)
    else a.resolve(v)
  }

  try {
    const saved = JSON.parse(readFileSync(offsetFile(), 'utf8')) as { offset?: number }
    if (typeof saved.offset === 'number' && saved.offset > 0) offset = saved.offset
  } catch { /* 无记录或损坏忽略 */ }

  function savePending(): void {
    if (pending === null) return
    try {
      writeFileSync(pendingFile(), JSON.stringify({ chatId: pending.chatId, messageId: pending.messageId, sessionId: pending.sessionId, at: new Date().toISOString() }), 'utf8')
    } catch { /* 持久化失败忽略 */ }
  }
  function clearPending(): void {
    pending = null
    if (typingTimer !== null) { clearInterval(typingTimer); typingTimer = null }
    try { rmSync(pendingFile(), { force: true }) } catch { /* 忽略 */ }
  }
  function startTyping(chatId: number): void {
    if (typingTimer !== null) { clearInterval(typingTimer); typingTimer = null }
    const startedAt = Date.now()
    typingTimer = setInterval(() => {
      if (pending === null) return
      if (Date.now() - startedAt > TYPING_TTL_MS) {
        if (typingTimer !== null) { clearInterval(typingTimer); typingTimer = null }
        return
      }
      void apiCall<unknown>('sendChatAction', { chat_id: pending.chatId, action: 'typing' })
    }, 4000)
  }

  // 恢复持久化 pending（哨兵重启不丢回传目标）
  // 2026-09-02 修复：pending 恢复不得绕过 mainSessionId——若配置了主会话且
  // saved.sessionId 与之不符（幽灵会话误选残留），以 mainSessionId 为准并丢弃旧 pending。
  try {
    const saved = JSON.parse(readFileSync(pendingFile(), 'utf8')) as { chatId?: number; messageId?: number; sessionId?: string }
    if (typeof saved.chatId === 'number' && typeof saved.messageId === 'number' && typeof saved.sessionId === 'string') {
      const sessionId = config.mainSessionId !== undefined ? config.mainSessionId : saved.sessionId
      if (sessionId !== saved.sessionId) {
        tgLog('warn', 'pending session 与 mainSessionId 不符，改用主会话', 'saved=' + saved.sessionId + ' main=' + sessionId)
      }
      pending = { chatId: saved.chatId, messageId: saved.messageId, sessionId }
      tgLog('info', '恢复 pending', 'chat=' + saved.chatId + ' mid=' + saved.messageId + ' session=' + sessionId)
      startTyping(saved.chatId)
    }
  } catch { /* 无记录或损坏忽略 */ }

  // 目标会话解析：追踪「最近收到真实 GUI 用户消息」的主会话。
  //
  // 2026-09-03 修复（错投旧会话根因）：
  //   旧实现按「最后任意事件时间」选目标——telegram 自己注入旧会话 → 旧会话事件变新 →
  //   下次又选它（自我强化循环）；且 patch 硬编码 mainSessionId 指向 9/2 的 GUI 主会话，
  //   今天 GUI 切到新会话后失效。
  //   新实现：只认 source.kind==='user' 的真实 GUI 用户消息（telegram 注入是 plugin 源，
  //   不参与判定），实时从 session/event 监听更新 lastUserPromptAt，选择最新者。
  // 顶层会话 × 最后一条真人消息时间（2026-11-15 重写）。
  // 旧监听有两个缺口：① 没有 `delegationDepth` 过滤 ⇒ 分身会话里由委派产生的 user/message
  // 会被记成「主人刚说话」，把目标抢进分身；② 只记**最近那一条**（全局单值），解析时无法
  // 比较「钉住的会话 vs 别的会话谁更新」——这正是无法动态跟随的根因。
  const userActivity = new Map<string, number>()

  // 与官方 workspace-changes 插件同一判据：`origin === 'subagent' || delegationDepth > 0`
  // 都不是顶层会话。只判深度也能覆盖现实情况（委派会话必带 depth ≥ 1），但两处判据保持一致，
  // 免得将来出现「origin 是 subagent 却 depth 0」的会话时静默漏过。
  function isTopLevelSession(session: unknown): boolean {
    const h = (session as { header?: { delegationDepth?: number; origin?: string } }).header
    if (h?.origin === 'subagent') return false
    return (h?.delegationDepth ?? 0) === 0
  }

  ctx.on('session/event', (session, event) => {
    if (!isTopLevelSession(session)) return // 只有顶层会话能当目标
    const ev = event as { type?: string; data?: { source?: { kind?: string; rpcId?: string } } }
    if (ev.type !== 'user/message' || !isRealUserMessage(ev.data?.source)) return
    const t = (event as { time?: number }).time ?? Date.now()
    if (t > (userActivity.get(session.id) ?? 0)) userActivity.set(session.id, t)
  })

  /** 内存索引里没有该会话时，扫一次它自己的历史取最后一条真人消息时间（扫过即缓存，之后靠监听增量） */
  function scanLastRealUserMessage(session: { snapshotEvents(): readonly unknown[] }): number {
    const events = sessionEvents(session)
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i] as { type?: string; data?: { source?: { kind?: string; rpcId?: string } }; time?: number }
      if (ev === undefined || ev.type !== 'user/message') continue
      if (!isRealUserMessage(ev.data?.source)) continue
      return ev.time ?? 0
    }
    return 0
  }

  /** 这里只需要「有 id、能读历史」这两件事，其余字段与本插件无关（避免绑死宿主类型）。 */
  interface SessionLike {
    id: string
    snapshotEvents(): readonly unknown[]
  }

  /** 顶层会话 × 最后一条真人消息时间。索引缺哪个就扫哪个。 */
  function collectActivities(): SessionActivity[] {
    // 读会话目录可能抛（未装载 / 正在关闭 / 存储层异常）。旧实现只在兜底路径读它，
    // 现在**每次解析**都读 ⇒ 一旦抛出去会顺着 handleUpdate → pollOnce 冒泡，
    // 而 Telegram 的 offset 那时已经前进过 ⇒ 主人那条消息静默丢失。
    // 失败就退成空池，让解析落回 ④⑤⑥ 兜底，并留一条日志（不静默）。
    let list: readonly SessionLike[]
    try {
      list = ctx.sessions.list()
    } catch (e) {
      tgLog('warn', '读会话列表失败，本次解析退化为兜底路径', String(e))
      return []
    }
    const out: SessionActivity[] = []
    for (const s of list) {
      if (!isTopLevelSession(s)) continue
      let at = userActivity.get(s.id)
      if (at === undefined) {
        at = scanLastRealUserMessage(s)
        userActivity.set(s.id, at)
      }
      out.push({ id: s.id, delegationDepth: 0, lastUserMessageAt: at })
    }
    return out
  }

  /** 上次解析的依据（进日志与 /session，让「为什么投到这里」可核） */
  let lastResolveReason: string = '（未解析）'

  /** 本地时钟短格式：MM-DD HH:mm（读数要能直接对照主人的时间感，不用 UTC） */
  function fmtClock(ms: number): string {
    if (ms <= 0) return '无'
    const d = new Date(ms)
    const p = (n: number): string => String(n).padStart(2, '0')
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
  }

  function agentLive(id: string | null): boolean {
    return id !== null && ctx.agents.get(id as never) !== undefined
  }

  function resolveTargetSessionId(): string | null {
    // 判定规则的真源是 ./session-target.ts（纯函数、12 条测试）。这里只做三件事：
    // 取数 → 判活 → 改钉，**不在这份文件里重写规则**。
    const r = resolveTargetSession({ mainSessionId: config.mainSessionId, pinnedSessionId, activities: collectActivities() })
    lastResolveReason = r.reason
    if (r.sessionId !== null) {
      if (agentLive(r.sessionId)) {
        // 动态跟随：「钉住」只是锚点，不是锁——解析出更新的会话就改钉（主人 2026-11-15 要求）。
        if (r.repin !== null && r.repin !== pinnedSessionId) {
          tgLog('info', '目标会话跟随', 'from=' + (pinnedSessionId ?? '（无）') + ' to=' + r.repin + ' 因=' + r.reason)
          pinSession(r.repin)
        }
        lastGoodSessionId = r.sessionId
        return r.sessionId
      }
      tgLog('warn', '解析出的会话无活跃 agent', 'session=' + r.sessionId + ' 因=' + r.reason)
      // 新目标不可用时，钉住的那个只要还活着就先用它——别为了「最新」把能用的丢掉
      if (pinnedSessionId !== null && pinnedSessionId !== r.sessionId && agentLive(pinnedSessionId)) {
        tgLog('info', '回退到钉住的会话', 'pinned=' + pinnedSessionId)
        return pinnedSessionId
      }
    }
    // ④ 最后的兜底：无任何真实用户消息时回退旧缓存
    if (lastGoodSessionId !== null) {
      tgLog('info', '目标会话兜底', 'use cached session=' + lastGoodSessionId)
      return lastGoodSessionId
    }
    // ⑤ 重启恢复：从持久化 pending 文件恢复主会话（重启后内存态清零，
    //    但 telegram-pending.json 记录了上次注入的会话——2026-09-07 修复）
    try {
      const saved = JSON.parse(readFileSync(pendingFile(), 'utf8')) as { sessionId?: string; chatId?: number; messageId?: number }
      if (typeof saved.sessionId === 'string' && saved.sessionId.length > 0) {
        const agentLive = ctx.agents.get(saved.sessionId as never)
        if (agentLive !== undefined) {
          tgLog('info', '目标会话恢复', 'from pending file session=' + saved.sessionId)
          lastGoodSessionId = saved.sessionId
          return saved.sessionId
        }
        // pending 会话 agent 未激活（会话文件在但 agent 未挂载）——
        // 不直接返回，继续尝试其他活跃 agent；同时记日志便于诊断
        tgLog('warn', '目标会话恢复跳过', 'pending session=' + saved.sessionId + ' agent 未激活')
      }
    } catch { /* 无记录或损坏忽略 */ }
    // ⑥ 最终兜底：扫全部活跃 agent，任选一个（重启后 GUI 主会话未激活时，
    //    仍要保证 telegram 消息能注入——2026-09-07 修复）
    const liveAgents = ctx.agents.list()
    if (liveAgents.length > 0) {
      const pick = liveAgents[0]!
      const pickId = String(pick.id ?? pick)
      tgLog('info', '目标会话兜底', 'use live agent session=' + pickId)
      lastGoodSessionId = pickId
      return pickId
    }
    return null
  }

  // 事件：assistant 回复 → 回传 Telegram
  ctx.on('session/event', (session, event) => {
    const ev = event as { type?: string; data?: { message?: Message } }
    if (ev.type === 'user/message' || ev.type === 'assistant/message') {
      tgLog('info', '会话事件', 'type=' + ev.type + ' session=' + session.id + ' pending=' + (pending !== null ? 'yes' : 'no'))
    }
    if (pending === null) return
    if (pending.sessionId !== undefined && session.id !== pending.sessionId) return
    if (ev.type !== 'assistant/message') return
    const message = ev.data?.message
    const blocks = message?.content ?? []
    const text = summarizeBlocks(message)
    const toolNames = blocks
      .filter((b) => b.type === 'tool-call')
      .map((b) => (b as { name?: string }).name ?? '?')
    if (toolNames.length > 0) {
      if (toolNames.includes('telegram_send') && pending !== null) {
        tgLog('info', '检测到 telegram_send 工具调用，清除 pending+typing', 'chat=' + pending.chatId)
        clearPending()
        return
      }
      const live = (text.trim().length > 0 ? stripMarkdown(text).slice(0, 800) + '\n' : '') + '（工具：' + toolNames.join(', ') + '）'
      tgLog('info', '中间消息直播', 'len=' + live.length)
      void sendText(pending.chatId, live, true)
      return
    }
    if (text.trim().length === 0) return
    const target = pending
    clearPending()
    if (typingTimer !== null) { clearInterval(typingTimer); typingTimer = null }
    tgLog('info', '回复回传', 'chat=' + target.chatId + ' len=' + text.length)
    void sendText(target.chatId, text).then((ok) => {
      if (ok === null) tgLog('warn', '回复回传失败', 'chat=' + target.chatId)
    })
  })

  // 消息处理（inbound）
  function handleUpdate(chatId: number, messageId: number, text: string): void {
    if (ownerChatId === null) {
      ownerChatId = chatId
      tgLog('info', 'owner 绑定', 'chat=' + chatId)
      try {
        writeFileSync(ownerFile(), JSON.stringify({ ownerChatId: chatId, boundAt: new Date().toISOString() }), 'utf8')
      } catch (e) { tgLog('warn', 'owner 绑定持久化失败', String(e)) }
      void sendText(chatId, '已绑定为八千代的主人频道。发送 /status 查看状态。')
      return
    }
    if (chatId !== ownerChatId) return // 非 owner：静默忽略

    const trimmed = text.trim()

    if (trimmed === '/status') {
      void sendText(chatId, statusText())
      return
    }
    if (trimmed === '/help' || trimmed === '/start') {
      void sendText(chatId, helpText())
      return
    }
    if (trimmed === '/ping') {
      void sendText(chatId, 'pong ' + new Date().toISOString())
      return
    }

    // ── 运行时开关命令（2026-11-15 · 主人「能通信但没有开关」）──
    // ⚠ **故意不给「全关 / /off 管 inbound」**：inbound 一关，主人从这条通道发的任何命令
    //   都收不到 ⇒ 自锁，只能回 GUI 用 telegram_switch 打开。所以：
    //   · 命令只控制 outbound（「不打扰」方向，安全）
    //   · inbound 只在工具层控制（拨错也能从 GUI 拨回）
    if (trimmed === '/switch') {
      const snap = snapshotSwitch()
      void sendText(chatId,
        'inbound ' + (snap.inbound ? '开' : '关') + '（' + snap.source.inbound + '）'
        + ' · outbound ' + (snap.outbound ? '开' : '关') + '（' + snap.source.outbound + '）'
        + ' · ask ' + (snap.ask ? '开' : '关') + '（' + snap.source.ask + '）'
        + (snap.updatedAt !== '' ? '\n最后拨动 ' + snap.updatedAt : ''))
      return
    }
    if (trimmed === '/mute') {
      setSwitch({ outbound: false })
      // 这一条用 sendText 直发、不走 outbound 工具 ⇒ 关掉之后**仍能送达确认**（否则主人不知道生效没有）
      void sendText(chatId, '已静音：我不再主动推送（这条是最后一条）。\n发 /unmute 恢复；/switch 看状态。')
      return
    }
    if (trimmed === '/unmute') {
      const snap = setSwitch({ outbound: true })
      void sendText(chatId, '已恢复推送。inbound ' + (snap.inbound ? '开' : '关') + ' · outbound 开 · ask ' + (snap.ask ? '开' : '关'))
      return
    }
    if (trimmed === '/on') {
      setSwitch({ inbound: true, outbound: true, ask: true })
      void sendText(chatId, '已全开：inbound 开 · outbound 开 · ask 开')
      return
    }
    if (trimmed === '/session') {
      const target = resolveTargetSessionId()
      const agent = target !== null ? ctx.agents.get(target as never) : undefined
      void sendText(chatId,
        '钉住会话: ' + (pinnedSessionId ?? '（未钉住）')
        + '\n当前目标: ' + (target ?? '（无）') + (agent !== undefined ? '（可用）' : '（不可用）')
        + '\n依据: ' + lastResolveReason
        + '\n规则: 跟随最新真人消息的顶层会话；分身不做目标；时间相同不动')
      return
    }
    if (trimmed === '/unpin') {
      unpinSession()
      const target = resolveTargetSessionId()
      void sendText(chatId, '已解除钉住，下条消息重新解析。\n现在会解析到: ' + (target ?? '（无）'))
      return
    }
    if (trimmed === '/sessions') {
      // 2026-11-15：按「最后一条真人消息」排序 —— 目标就是第一行，可核可对照。
      const target = resolveTargetSessionId()
      const acts = collectActivities().slice().sort((a, b) => b.lastUserMessageAt - a.lastUserMessageAt)
      const all = ctx.sessions.list()
      const sub = all.filter((s) => !isTopLevelSession(s)).length
      const lines = acts.slice(0, 12).map((a) =>
        (a.id === target ? '→' : a.id === pinnedSessionId ? '钉' : '·') + ' ' + a.id
        + ' 真人消息=' + fmtClock(a.lastUserMessageAt))
      void sendText(chatId,
        '顶层候选 ' + acts.length + ' 个（总会话 ' + all.length + '，其中分身 ' + sub + ' 个不做目标）:\n'
        + (lines.join('\n') || '（空）')
        + '\n→ 当前目标 · 钉 已钉住')
      return
    }
    if (trimmed === '/context') {
      const targetId = resolveTargetSessionId()
      const s = targetId !== null ? ctx.sessions.list().find((x) => x.id === targetId) : undefined
      if (s === undefined) { void sendText(chatId, '无活跃会话'); return }
      const events = sessionEvents(s)
      const last = events.length > 0 ? new Date((events[events.length - 1] as { time?: number } | undefined)?.time ?? 0).toISOString() : '-'
      const msgCount = events.filter((e) => (e as { type?: string }).type === 'user/message' || (e as { type?: string }).type === 'assistant/message').length
      void sendText(chatId, '上下文 ' + targetId + '\nevents=' + events.length + ' msgs=' + msgCount + '\nlast=' + last)
      return
    }
    if (trimmed.startsWith('/content')) {
      const n = Number(trimmed.split(/\s+/)[1] ?? '3')
      const k = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 20) : 3
      const targetId = resolveTargetSessionId()
      const s = targetId !== null ? ctx.sessions.list().find((x) => x.id === targetId) : undefined
      if (s === undefined) { void sendText(chatId, '无活跃会话'); return }
      const msgs: string[] = []
      for (const ev of sessionEvents(s)) {
        const type = (ev as { type?: string }).type
        if (type !== 'user/message' && type !== 'assistant/message') continue
        const msg = (ev as { data?: { message?: Message } }).data?.message
        const text = summarizeBlocks(msg).trim().slice(0, 300)
        if (text.length === 0) continue
        msgs.push((type === 'user/message' ? '[用户] ' : '[爱丽丝] ') + text)
      }
      const tail = msgs.slice(-k)
      void sendText(chatId, '最近 ' + tail.length + ' 条消息:\n' + (tail.join('\n---\n') || '（无文本消息）'))
      return
    }

    // ── telegram_ask 提问中：owner 普通消息 = 当前问题答案（不注入会话；命令已在上方优先处理） ──
    if (activeAsk !== null) {
      if (activeAsk.chatId !== chatId) return
      if (/^\/cancel$/i.test(trimmed)) {
        tgLog('info', 'ask 被 /cancel', 'chat=' + chatId + ' 已答=' + activeAsk.answers.length + '/' + activeAsk.items.length)
        void sendText(chatId, '已取消提问。')
        finishAsk(new Error('the user cancelled telegram_ask'))
        return
      }
      const step = askConsume(activeAsk, trimmed)
      if (step === null) {
        void sendText(chatId, '无法解析（单选请只回一个序号；或直接输入自定义答案）。\n' + askRender(activeAsk))
        return
      }
      activeAsk.answers = step.answers
      activeAsk.index += 1
      if (activeAsk.index >= activeAsk.items.length) {
        const done = activeAsk.answers
        tgLog('info', 'ask 全部答完', 'count=' + done.length)
        finishAsk({ answers: done })
        return
      }
      void sendText(chatId, '收到。\n\n' + askRender(activeAsk))
      return
    }

    const targetId = tryDeliver(chatId, messageId, trimmed)
    if (targetId === null) {
      // 会话不可用：入重试队列（重启窗口期 agent 未激活时防丢消息）
      const retryMaxMs = config.retryMaxMs ?? 300000
      // 去重（2026-11-15）：同 chat + 同文只留一条。
      // 实测教训：主人重发同一条话时，队列里那条旧的与后来新投递成功的会**各送一次**
      // ⇒ 会话里同一句话出现两遍（2026-11-14 15:12 的「关键是找 1min 线数据」就是这样）。
      const dup = retryQueue.findIndex((x) => x.chatId === chatId && x.text === trimmed)
      if (dup >= 0) {
        retryQueue[dup] = { chatId, messageId, text: trimmed, deadline: Date.now() + retryMaxMs }
        tgLog('info', '重试队列去重（同文已在队，刷新 deadline）', 'mid=' + messageId + ' 队列=' + retryQueue.length)
      } else {
        retryQueue.push({ chatId, messageId, text: trimmed, deadline: Date.now() + retryMaxMs })
        tgLog('warn', '会话不可用，入重试队列', 'text=' + trimmed.slice(0, 60) + ' 队列=' + retryQueue.length)
      }
      void sendText(chatId, '（当前会话尚未就绪，消息已排队，稍后自动送达）')
      if (retryQueue.length === 1) pumpRetryQueue()
    }
  }

  /** 解析目标会话并注入主会话。成功返回 sessionId；失败（无可注入会话/agent 未激活）返回 null。 */
  function tryDeliver(chatId: number, messageId: number, trimmed: string): string | null {
    const targetId = resolveTargetSessionId()
    if (targetId === null) return null
    const agent = ctx.agents.get(targetId as never)
    if (agent === undefined) return null
    tgLog('info', '收到消息', 'chat=' + chatId + ' mid=' + messageId + ' session=' + targetId + ' text=' + trimmed.slice(0, 80))
    pending = { chatId, messageId, sessionId: targetId }
    savePending()
    startTyping(chatId)
    try {
      agent.steer(
        createUserMessage({
          content: [{ type: 'text', text: '[telegram] ' + trimmed }],
          source: { kind: 'dsh-agent-telegram' },
        }),
      )
      tgLog('info', '注入成功', 'chat=' + chatId + ' mid=' + messageId + ' agent=' + String(agent.status))
      // 只在**真的注入成功**之后才钉住 —— 只钉「验证过能用」的会话，不钉一个才刚解析出来的猜测
      pinSession(targetId)
      return targetId
    } catch (e) {
      clearPending()
      if (typingTimer !== null) { clearInterval(typingTimer); typingTimer = null }
      tgLog('error', '注入失败', 'chat=' + chatId + ' err=' + String(e))
      void sendText(chatId, '注入失败：' + String(e))
      return null
    }
  }

  // inbound 断线告警（2026-10-07 事故驱动）：管道 A（收信）坏了，要用管道 B（发信）报警——
  // 本次 getUpdates 连续失败近 2 小时，而 outbound 全程健康，却没有任何信号到达主人。
  // 一次故障期只告警一次（pollAlerted 去重），恢复时再报一次；阈值可配（0=关闭）。
  let pollAlerted = false
  function maybeAlertPollFailure(): void {
    const text = decidePollAlert({
      pollFailCount,
      threshold: config.pollFailAlertThreshold ?? 30,
      alreadyAlerted: pollAlerted,
      ownerBound: ownerChatId !== null,
      cause: lastApiFailure,
    })
    if (text === null || ownerChatId === null) return
    pollAlerted = true
    void sendText(ownerChatId, text, true)
  }

  async function pollOnce(): Promise<void> {
    const updates = await apiCall<{
      update_id: number
      message?: { chat?: { id?: number }; message_id?: number; text?: string; caption?: string } & TgMessageLike
    }[]>('getUpdates', {
      offset: offset === 0 ? undefined : offset,
      timeout: config.pollTimeoutMs,
      allowed_updates: ['message'],
    }, { timeoutMs: 90000 })
    if (updates === null) {
      // 2026-09-07 修复：失败退避防日志风暴（此前 200ms 死循环每秒刷 warn，日志 17MB）
      pollFailCount += 1
      const backoffMs = Math.min(pollFailCount * 2000, 60000)
      // 2026-10-07：失败必须带**原因**——原来的「API 异常，含 409 冲突」把 webhook 抢占、
      // 网络超时、令牌失效全糊成一句话，等于没有诊断力（§5.22 五问之「断在哪一段」）。
      tgLog('warn', 'getUpdates 失败', 'fail#' + pollFailCount + ' backoff=' + backoffMs + 'ms cause=' + (lastApiFailure || '未记录'))
      maybeAlertPollFailure()
      await new Promise((r) => setTimeout(r, backoffMs))
      return
    }
    if (pollAlerted) {
      const text = decidePollRecovery({ alreadyAlerted: pollAlerted, ownerBound: ownerChatId !== null })
      pollAlerted = false
      if (text !== null && ownerChatId !== null) void sendText(ownerChatId, text, true)
      tgLog('info', '收信恢复（此前已告警）', 'failStreak=' + String(pollFailCount))
    }
    pollFailCount = 0
    if (updates.length > 0) tgLog('info', 'getUpdates 收到', 'count=' + updates.length)
    for (const u of updates) {
      if (u.update_id < offset) continue
      const chatId = u.message?.chat?.id
      const messageId = u.message?.message_id
      if (chatId === undefined || messageId === undefined) continue

      // 非文本消息（2026-11-02）：先把文件落盘，再把「存到哪」拼成文本，走同一条注入链路。
      // 原实现是 `text === undefined` 就 continue —— 主人发来的任何文件都无声消失，
      // 而「他没发」与「发了但我没接住」在我这边长得一模一样。
      let text = u.message?.text
      if (text === undefined && u.message !== undefined) {
        const file = extractIncomingFile(u.message)
        if (file === null) continue // 真无内容的消息（已读回执之类）仍然忽略
        const caption = u.message.caption ?? ''
        try {
          const dl = await downloadIncomingFile(file)
          text = formatIncomingFile(file, dl.path, dl.error, caption)
        } catch (e) {
          tgLog('warn', '入站文件处理异常', String(e))
          text = formatIncomingFile(file, null, String(e), caption)
        }
      }
      if (text === undefined) continue

      try {
        handleUpdate(chatId, messageId, text)
        offset = Math.max(offset, u.update_id + 1)
        try {
          writeFileSync(offsetFile(), JSON.stringify({ offset, updatedAt: new Date().toISOString() }), 'utf8')
        } catch { /* 持久化失败忽略 */ }
      } catch (e) {
        tgLog('warn', 'handleUpdate 异常（保留 offset 下轮重试）', String(e))
      }
    }
  }

  // 启动自检（2026-10-07 安全事件驱动）：**本插件从不设置 webhook**，所以「bot 上有 webhook」
  // 只可能来自外部（token 外流后被第三方注册，用来把主人的消息转发走）。
  // 且 webhook 激活时 getUpdates 必然 409 ⇒ inbound 直接死。
  // 纪律：只检测、只报告——是否删 webhook 归主人裁决（也可能是主人自己接的服务）。
  async function precheckWebhook(): Promise<void> {
    if (process.env.DSH_PREFLIGHT_TRIAL === '1') return // 预检试运行实例不重复告警
    try {
      const info = await apiCall<{ url?: string; pending_update_count?: number }>('getWebhookInfo', {})
      if (info === null) {
        tgLog('warn', '启动自检：getWebhookInfo 失败', lastApiFailure || '未记录')
        return
      }
      const url = info.url ?? ''
      if (url !== '') {
        tgLog('error', '启动自检：bot 上存在 webhook（inbound 必然 409）', 'url=' + url + ' pending=' + String(info.pending_update_count ?? 0))
        if (ownerChatId !== null) {
          void sendText(
            ownerChatId,
            '⚠️ 启动自检：我的电报 bot 上挂着一个 webhook\n\n' + url +
            '\n\nTelegram 规则：webhook 激活时长轮询必然 409 ⇒ 我收不到您的消息。' +
            '我从不设置 webhook，所以这是外部设置的（token 可能外流）。\n\n' +
            '请确认是否是您自己的服务；若不是，建议在 BotFather 轮换 token。',
            true,
          )
        }
      } else {
        tgLog('info', '启动自检：无 webhook（inbound 通道干净）')
      }
    } catch (e) {
      tgLog('warn', 'webhook 自检异常（已吞，不炸 web）', String(e))
    }
  }

  async function loop(): Promise<void> {
    // 预检试运行实例（dsh-agent-preflight 以 DSH_PREFLIGHT_TRIAL=1 spawn 的完整 web）：
    // 跳过长轮询——两个实例轮询同一 bot 会 409 冲突，且后者的 getUpdates 可能吞掉主人的消息
    // （2026-09-13 实测 .watch-web.log 内 409 冲突与预检窗口同行）。插件本身照常加载（组合验证不受影响）。
    if (process.env.DSH_PREFLIGHT_TRIAL === '1') {
      tgLog('info', 'DSH_PREFLIGHT_TRIAL=1（预检试运行实例）→ 跳过 getUpdates 长轮询，避免与 live 实例争抢 bot')
      return
    }
    while (!stopped) {
      // 运行时开关（2026-11-15）：关闭态**不拉取，但循环不停**。
      // 旧实现把 `inboundEnabled` 判在 apply() 里一次 ⇒ 关掉就根本不起循环，开回来必须重启 web。
      // 现在改成「常驻循环 + 每轮查开关」⇒ 拨 `telegram_switch(inbound:false)` 立刻停收、拨回立刻续收。
      if (!sw.inbound) {
        await new Promise((r) => setTimeout(r, 1000))
        continue
      }
      if (!polling) {
        polling = true
        try { await pollOnce() } catch (e) { tgLog('warn', 'poll 异常', String(e)) }
        finally { polling = false }
      }
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  function statusText(): string {
    const now = new Date().toISOString()
    const targetId = resolveTargetSessionId()
    const agent = targetId !== null ? ctx.agents.get(targetId as never) : undefined
    return (
      '八千代在线 ' + now +
      '\n目标会话: ' + (targetId ?? '（无）') + (agent !== undefined ? ' (可用)' : ' (不可用)') +
      '\nagent 状态: ' + (agent !== undefined ? String(agent.status) : '?') +
      '\nowner chat: ' + String(ownerChatId ?? '未绑定') +
      '\npoll offset: ' + offset + (pending !== null ? ' | pending 回复中' : '') +
      '\noutbox 待发: ' + outbox.length +
      '\n钉住会话: ' + (pinnedSessionId ?? '（未钉住）') + ' · 依据 ' + lastResolveReason +
      '\n开关: inbound ' + (sw.inbound ? '开' : '关')
        + ' · outbound ' + (sw.outbound ? '开' : '关')
        + ' · ask ' + (sw.ask ? '开' : '关') +
      (swOverride.updatedAt !== undefined ? '\n最后拨动 ' + swOverride.updatedAt : '')
    )
  }

  function helpText(): string {
    return (
      '八千代 Telegram 远程\n' +
      '/status 状态\n' +
      '/ping 心跳\n' +
      '/sessions 会话列表\n' +
      '/context 上下文压力（events/消息数）\n' +
      '/content [n] 最近 n 条消息摘要（默认 3）\n' +
      '/session 当前钉住的会话（消息只进这一个）\n' +
      '/unpin 解除钉住，下条消息重新解析目标会话\n' +
      '/switch 三个开关的状态（inbound 收 / outbound 发 / ask 问）\n' +
      '/mute 静音：不再主动推送，对话照常\n' +
      '/unmute 恢复推送\n' +
      '/on 全开\n' +
      '其他消息 → 注入主会话（空闲=正常对话；忙碌=实时干预）'
    )
  }

  // ════════════════════════ Outbound：工具 + outbox ════════════════════════
  interface OutboxItem { id: string; chatId: number; text: string; plain: boolean; createdAt: string; attempts: number }
  let outbox: OutboxItem[] = []
  let outboxDirty = false
  let flushing = false

  const obPath = () => config.outboxPath ?? outboxFile()
  function loadOutbox(): void {
    try {
      if (existsSync(obPath())) {
        const saved = JSON.parse(readFileSync(obPath(), 'utf8')) as { items?: OutboxItem[] }
        if (Array.isArray(saved.items)) outbox = saved.items
      }
    } catch (e) { tgLog('warn', 'outbox 载入失败', String(e)) }
    if (outbox.length > 0) tgLog('info', 'outbox 恢复', 'count=' + outbox.length)
  }
  function saveOutbox(): void {
    outboxDirty = false
    try {
      writeFileSync(obPath(), JSON.stringify({ items: outbox, updatedAt: new Date().toISOString() }, null, 2), 'utf8')
    } catch (e) { tgLog('warn', 'outbox 持久化失败', String(e)) }
  }
  function enqueue(chatId: number, text: string, plain: boolean): void {
    const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    outbox.push({ id, chatId, text, plain, createdAt: new Date().toISOString(), attempts: 0 })
    outboxDirty = true
    saveOutbox()
    tgLog('info', '已入 outbox（防丢失）', 'id=' + id + ' len=' + text.length)
  }

  async function flushOutbox(): Promise<void> {
    if (flushing) return
    flushing = true
    try {
      if (outbox.length === 0) return
      const pendingItems = [...outbox]
      outbox = []
      const stillFail: OutboxItem[] = []
      for (const item of pendingItems) {
        const r = await sendText(item.chatId, item.text, item.plain, true)
        if (r !== null) {
          tgLog('info', 'outbox 重发成功', 'id=' + item.id)
        } else {
          item.attempts += 1
          if (item.attempts < 5) stillFail.push(item)
          else tgLog('warn', 'outbox 弃置（重试超限）', 'id=' + item.id)
        }
      }
      if (stillFail.length > 0) {
        outbox = [...stillFail, ...outbox]
        tgLog('warn', 'outbox 仍失败', 'count=' + stillFail.length)
      }
      outboxDirty = true
      saveOutbox()
    } finally {
      flushing = false
    }
  }

  /**
   * 发送并保底：即时失败就进 outbox。
   * `silent` 只作用于**这一次即时发送**；outbox 重发时不静默——
   * 重发是因为上一次没送达，那时主人可能正在等，静默反而不对。
   */
  async function push(
    chatId: number,
    text: string,
    plain: boolean,
    silent = false,
  ): Promise<{ ok: boolean; messageId?: number; queued: boolean; error?: string }> {
    if (text.length === 0) return { ok: true, queued: false }
    const r = await sendText(chatId, text, plain, true, { silent })
    if (r !== null) return { ok: true, messageId: r, queued: false }
    enqueue(chatId, text, plain)
    return { ok: false, queued: true, error: '即时发送失败，已入 outbox 保底重发' }
  }

  // 工具注册（outbound）——**始终注册**（2026-11-15）
  // 旧实现：`if (config.outboundEnabled !== false) { ...注册三个工具... }`
  //   ⇒ 关掉等于工具根本不存在，想开回来必须重启 web。
  // 现在：始终注册，**执行时查 `sw.outbound`**，返回结构化错误让调用方看得见「为什么没发」。
  {
    ctx.tools.register(defineTool({
      name: 'telegram_send',
      deferLoading: true,
      description: '主动发送一条 Telegram 消息给主人（可靠 outbound：429 退避重试 / 失败入 outbox 防丢失 / 4096 按语义分片 / **HTML 渲染**）。'
        + 'plain=true 走纯文本（直播与进度播报推荐）；plain=false 把 Markdown 转 **HTML**（官方只要求转义 & < >，比旧版 MarkdownV2 的 21 个转义字符稳得多）。'
        + '默认**关闭链接预览**（长 URL 的预览会挤掉正文）；`silent=true` 静默发送不响铃。'
        + '进度类信息请用 `telegram_edit` 更新同一条，不要反复调用本工具刷屏。'
        + '★ **IM 信道约束**（文章《Super-agent 设计探索》§4.2 M2：「低打扰、只问直接问题、给简短结论、单次回复不超过 100 词」）：'
        + 'Telegram 是低带宽信道，单次回复建议 **≤100 词（约 150 汉字）**——只给结论与直接问题，细节移进文件或文档。'
        + '返回里的 `imEstWords` / `overLimit` / `blocked` / `hint` 报出本条的实际长度。'
        + '**>200 词会被拒绝发送**（`blocked: true`，不写盘、不入 outbox）——那已经不是汇报而是文档，'
        + '改用文件 / 面板，或用 `telegram_edit` 更新同一条。确需整段发出可传 `forceLength: true`，'
        + '但先自问一次「这能不能压成三句」。',
      parameters: {
        text: { type: 'string', description: '消息正文（可含 Markdown；>4096 按语义自动分片）', required: true },
        plain: { type: 'boolean', description: 'true=纯文本直发（推荐直播用）；缺省 false=Markdown 转 HTML 渲染' },
        chat_id: { type: 'number', description: '目标 chat id（缺省=owner 白名单）' },
        silent: { type: 'boolean', description: 'true=静默发送不响铃（夜间与低打扰场景）；缺省 false 正常通知' },
        forceLength: { type: 'boolean', description: 'true=即使超过 200 词硬上限也照发（缺省拒绝）。只在「压短就会丢关键信息」时才用——它不是常规出口' },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, properties: {
            ok: { type: 'boolean', required: true },
            messageId: { type: 'number' },
            queued: { type: 'boolean' },
            error: { type: 'string' },
            /** IM 信道长度读数（文章 §4.2 M2）：本条字符数 */
            imChars: { type: 'number' },
            /** 估算词数（CJK ÷ 1.5 + 拉丁词；URL 算 1 词） */
            imEstWords: { type: 'number' },
            /** 是否超过 IM 建议的 100 词（建议拆条，仍照发） */
            overLimit: { type: 'boolean' },
            /** 是否超过 IM 硬上限的 200 词（与 `ok:false` 同时出现时 = 本条被拒绝，未发送） */
            blocked: { type: 'boolean' },
            /** 超限时的人话提示；未超限为空串（不加噪音） */
            hint: { type: 'string' },
          },
        },
        render: (_a: unknown, v: any) => [{
          type: 'text',
          text: (v.ok === false && v.blocked === true
            ? '未发送（超长闸拦下）：' + (v.error ?? '')
            : (v.ok
              ? '已发送' + (v.messageId !== undefined ? ' (msg ' + v.messageId + ')' : '')
              : '发送失败：' + (v.queued ? '已入 outbox 保底' : (v.error ?? '未知')))
              + (typeof v.hint === 'string' && v.hint !== '' ? '\n' + v.hint : '')),
        }],
      },
      async execute(args: { text: string; plain?: boolean; chat_id?: number; silent?: boolean; forceLength?: boolean }) {
        if (!sw.outbound) {
          return { ok: false, error: 'outbound 已关闭：telegram_switch(outbound:true) 可立即打开（无需重启）' }
        }
        if (ownerChatId === null) {
          return { ok: false, error: 'owner 未绑定：请在配置 ownerChatId 或先发一条消息完成绑定' }
        }
        const chatId = args.chat_id ?? ownerChatId
        const plain = args.plain ?? false
        // IM 信道长度度量（纯函数；只报不改 —— 截断会破坏信息）
        const im = measureImLength(args.text)
        // 硬上限：拒绝发生在 **push 之前** —— 不写盘、不入 outbox、不留半条。
        // 这是本条闸的全部意义：判据若放在 push 之后，它判的是历史，不是这一次。
        if (im.blocked && args.forceLength !== true) {
          logger.info('send 拒绝（超硬上限）chat=' + chatId + ' estWords=' + im.estWords + ' chars=' + im.chars)
          return {
            ok: false, blocked: true, error: im.hint,
            imChars: im.chars, imEstWords: im.estWords, overLimit: im.overLimit, hint: im.hint,
          }
        }
        if (im.overLimit) {
          logger.info('send 超 IM 建议长度 chat=' + chatId + ' estWords=' + im.estWords + ' chars=' + im.chars
            + (im.blocked ? ' forceLength=true 已放行' : ''))
        }
        logger.info('send ' + (plain ? 'plain' : 'html') + ' chat=' + chatId + ' len=' + args.text.length
          + (args.silent === true ? ' silent' : ''))
        const r = await push(chatId, args.text, plain, args.silent === true)
        return { ...r, imChars: im.chars, imEstWords: im.estWords, overLimit: im.overLimit, blocked: im.blocked, hint: im.hint }
      },
    }))

    ctx.tools.register(defineTool({
      name: 'telegram_status',
      deferLoading: true,
      description: 'Telegram 通道诊断：owner 绑定、outbox 待发队列、出口代理与收信连续失败数。发消息前可先查。',
      parameters: {},
      output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, ownerBound: { type: 'boolean' }, ownerChatId: { type: 'number' }, outboxPending: { type: 'number' }, botPrefix: { type: 'string' }, proxy: { type: 'string' }, proxySource: { type: 'string' }, inboundFailStreak: { type: 'number' }, lastApiFailure: { type: 'string' } } }, render: (_a: unknown, v: any) => [{ type: 'text', text: 'owner=' + (v.ownerBound ? String(v.ownerChatId) : '未绑定') + ' outbox=' + v.outboxPending + ' · proxy=' + v.proxy + '(' + v.proxySource + ')' + (v.inboundFailStreak > 0 ? ' · 收信失败#=' + v.inboundFailStreak + (v.lastApiFailure ? '：' + v.lastApiFailure : '') : '') }] },
      async execute() {
        return {
          ok: ownerChatId !== null,
          ownerBound: ownerChatId !== null,
          ownerChatId: ownerChatId ?? undefined,
          outboxPending: outbox.length,
          botPrefix: config.botToken.slice(0, 8),
          proxy: proxyLabel(proxyResolution.url),
          proxySource: proxyResolution.source,
          inboundFailStreak: pollFailCount,
          lastApiFailure: lastApiFailure || undefined,
        }
      },
    }))

    ctx.tools.register(defineTool({
      name: 'telegram_session',
      deferLoading: true,
      description: '查电报当前绑定的目标会话与判定依据（只读诊断）：目标会话 id、是否钉住、判定原因（pinned / fresher-session / fresh-pick / main-session / no-candidate）、该会话是否可用、以及最新几个候选会话的最后真人消息时间。用于回答「主人的电报消息现在会进哪个会话」「为什么是它」，不需要发消息给主人。',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            target: { type: 'string' },
            pinned: { type: 'string' },
            reason: { type: 'string', required: true },
            agentLive: { type: 'boolean' },
            targetLastUserMessageAt: { type: 'string' },
            candidates: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: { id: { type: 'string', required: true }, lastUserMessageAt: { type: 'string', required: true } },
              },
            },
          },
        },
        render: (_a: unknown, v: any) => [{
          type: 'text',
          text: '目标=' + (v.target ?? '（无）') + (v.agentLive ? '（可用）' : '')
            + ' · 依据=' + v.reason + ' · 钉住=' + (v.pinned ?? '无') + '\n候选：'
            + ((v.candidates ?? []).map((c: any) => c.id + '@' + c.lastUserMessageAt).join(' · ') || '（无）'),
        }],
      },
      async execute() {
        const target = resolveTargetSessionId()
        const acts = collectActivities().slice().sort((a, b) => b.lastUserMessageAt - a.lastUserMessageAt)
        const mine = acts.find((a) => a.id === target)
        return {
          ok: target !== null,
          target: target ?? undefined,
          pinned: pinnedSessionId ?? undefined,
          reason: lastResolveReason,
          agentLive: agentLive(target),
          targetLastUserMessageAt: mine !== undefined ? fmtClock(mine.lastUserMessageAt) : undefined,
          candidates: acts.slice(0, 5).map((a) => ({ id: a.id, lastUserMessageAt: fmtClock(a.lastUserMessageAt) })),
        }
      },
    }))

    ctx.tools.register(defineTool({
      name: 'telegram_send_file',
      deferLoading: true,
      description: '发送一个本地文件给主人（Telegram 可靠文件传输：自动按扩展名选 sendPhoto/sendAnimation/sendVideo/sendAudio/sendDocument；支持中文路径；单文件上限 50MB；429 退避重试）。用于把 ComfyUI 生图输出/截图/文档/音频等本地文件直发主人。',
      parameters: {
        path: { type: 'string', description: '本地文件绝对路径（如 D:\\\\桌面\\\\ComfyUI\\\\output\\\\xxx.png 或 E:/alice/_tmp_review/xxx.png）', required: true },
        caption: { type: 'string', description: '可选说明文字（≤1024 字符，纯文本）' },
        chat_id: { type: 'number', description: '目标 chat id（缺省=owner 白名单）' },
      },
      output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, messageId: { type: 'number' }, kind: { type: 'string' }, error: { type: 'string' } } }, render: (_a: unknown, v: any) => [{ type: 'text', text: v.ok ? '文件已发送 (' + (v.kind ?? 'file') + ')' + (v.messageId !== undefined ? ' msg=' + v.messageId : '') : '文件发送失败：' + (v.error ?? '未知') }] },
      async execute(args: { path: string; caption?: string; chat_id?: number }) {
        if (!sw.outbound) {
          return { ok: false, error: 'outbound 已关闭：telegram_switch(outbound:true) 可立即打开（无需重启）', kind: 'document' }
        }
        if (ownerChatId === null) {
          return { ok: false, error: 'owner 未绑定：请在配置 ownerChatId 或先发一条消息完成绑定', kind: 'document' }
        }
        const chatId = args.chat_id ?? ownerChatId
        logger.info('sendFile chat=' + chatId + ' path=' + args.path)
        return await sendFile(chatId, args.path, args.caption)
      },
    }))
  }

  // ════════════════════════ telegram_edit：编辑已发消息（2026-11-15） ════════════════════════
  // 「控制发过来的信息」的另一半：不只能决定**发什么**，还能决定**改哪条**。
  // 进度/状态类信息应该更新同一条消息，而不是每步发新的刷屏。
  ctx.tools.register(defineTool({
    name: 'telegram_edit',
    deferLoading: true,
    description: '编辑一条**本插件已发出**的 Telegram 消息（官方 editMessageText）。'
      + '用途：进度/状态类信息**更新同一条**，而不是每步发新的把聊天刷满——这是「控制发出去的信息」的关键能力。'
      + '需要 `message_id`（`telegram_send` 的返回里有 `messageId`）。'
      + '内容与原来完全一致时视为成功（返回 `notModified: true`，幂等）；超过 48 小时的消息不能编辑；'
      + '正文超 4096 会**截断并明示**（edit 不像 send 那样分片——一条消息就是一条）。',
    parameters: {
      message_id: { type: 'number', description: '要编辑的消息 id（telegram_send 返回的 messageId）', required: true },
      text: { type: 'string', description: '新的正文（可含 Markdown；>4096 截断）', required: true },
      plain: { type: 'boolean', description: 'true=纯文本直发；缺省 false=按 Markdown 转 HTML 渲染' },
      chat_id: { type: 'number', description: '目标 chat id（缺省=owner 白名单）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, properties: {
          ok: { type: 'boolean', required: true },
          messageId: { type: 'number' },
          notModified: { type: 'boolean' },
          error: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{
        type: 'text',
        text: v.ok
          ? (v.notModified === true
            ? '内容未变，已是最新（幂等成功，不是失败）'
            : '已编辑 (msg ' + String(v.messageId ?? '') + ')')
          : '编辑失败：' + String(v.error ?? '未知'),
      }],
    },
    async execute(args: { message_id: number; text: string; plain?: boolean; chat_id?: number }) {
      if (!sw.outbound) {
        return { ok: false, error: 'outbound 已关闭：telegram_switch(outbound:true) 可立即打开（无需重启）' }
      }
      if (ownerChatId === null) {
        return { ok: false, error: 'owner 未绑定：请在配置 ownerChatId 或先发一条消息完成绑定' }
      }
      const chatId = args.chat_id ?? ownerChatId
      const r = await editMessage(chatId, args.message_id, args.text, args.plain ?? false)
      return { ...r, messageId: args.message_id }
    },
  }))

  // ════════════════════════ telegram_switch：运行时开关（2026-11-15） ════════════════════════
  // 主人原话「能通信但没有开关」—— 三个开关原来是启动期决策，改一次要重启 web。
  // 这个工具把它们变成**运行时可拨**：拨完立刻生效，落盘后跨重启保留。
  ctx.tools.register(defineTool({
    name: 'telegram_switch',
    deferLoading: true,
    description: '运行时开关 Telegram 三个通道：inbound（收，轮询主人消息并注入会话）/ outbound（发，telegram_send 与 send_file）/ ask（问，telegram_ask）。'
      + '**拨完立刻生效、不需要重启 web**；状态落盘到 $DSH_HOME/telegram-switch.json，重启后仍是拨过的值。'
      + '不给任何参数 = 只读当前状态，并报出每个开关的来源：runtime（拨过）/ config（跟着 yml）/ default（缺省 true）。',
    parameters: {
      inbound: { type: 'boolean', description: '收：是否轮询接收主人消息（false = 停收但循环不停，拨回立刻续收）' },
      outbound: { type: 'boolean', description: '发：telegram_send / telegram_send_file 是否可用' },
      ask: { type: 'boolean', description: '问：telegram_ask 是否可用（还要求 inbound 开着，否则答案收不到）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, properties: {
          inbound: { type: 'boolean', required: true },
          outbound: { type: 'boolean', required: true },
          ask: { type: 'boolean', required: true },
          source: {
            type: 'object', additionalProperties: false, properties: {
              inbound: { type: 'string' }, outbound: { type: 'string' }, ask: { type: 'string' },
            },
          },
          updatedAt: { type: 'string' },
          path: { type: 'string' },
          changed: { type: 'string' },
        },
      },
      render: (_a: unknown, v: any) => [{
        type: 'text',
        text: 'inbound ' + (v.inbound ? '开' : '关') + '（' + String(v.source?.inbound ?? '?') + '）'
          + ' · outbound ' + (v.outbound ? '开' : '关') + '（' + String(v.source?.outbound ?? '?') + '）'
          + ' · ask ' + (v.ask ? '开' : '关') + '（' + String(v.source?.ask ?? '?') + '）'
          + (typeof v.changed === 'string' && v.changed !== '' ? '\n本次变更：' + v.changed : '\n（未变更）')
          + (typeof v.updatedAt === 'string' && v.updatedAt !== '' ? '\n最后拨动：' + v.updatedAt : ''),
      }],
    },
    async execute(args: { inbound?: boolean; outbound?: boolean; ask?: boolean }) {
      // 只把「给了且真的不同」的键挑出来 —— 重复拨同一个值不写盘、也不留假变更记录
      // （「我拨过」与「它本来就是那个值」是两件事，不能混成一条变更日志）
      const { patch, changed } = diffSwitch(sw, args)
      if (changed === '') return { ...snapshotSwitch(), changed: '' }
      return { ...setSwitch(patch), changed }
    },
  }))

  // ════════════════════════ telegram_ask：电报提问工具（2026-09-07 新增） ════════════════════════
  // 模型侧工具：把问题发到 owner 电报 → 挂起等待回复（inbound 消息作为答案）→
  // 全部答完返回 answers（不进 GUI 弹窗，主人远程即可作答）。不依赖 outbound 工具集
  // （inbound 轮询收答案 + sendText 发问题）；HMR 卸载时 reject 挂起调用。
  // 始终注册（2026-11-15）：旧实现在 `if (config.askEnabled !== false)` 里 ⇒ 关掉要重启才能开回。
  // 现在改成始终注册、执行时查 `sw.ask`，并**同时要求 inbound 开着**（答案靠轮询收，inbound 关了 ask 必然等不到）。
  {
    ctx.tools.register(defineTool({
      name: 'telegram_ask',
      deferLoading: true,
      description: '通过 Telegram 向主人提问并等待回复（无需 GUI）。需要确认/选择/补充信息时使用——问题会发到主人绑定的 Telegram 频道，主人回复后作为工具结果返回。questions 数组，每项含稳定 id/question/可选 header/options/multi_select；推荐项放 options 首位并标 "(Recommended)"。主人可回序号（单选一个/多选逗号分隔）或直接输入自定义答案；/cancel 取消。注意：一次只应有一个活跃 telegram_ask（并发调用会报错）。',
      parameters: {
        questions: {
          type: 'array',
          required: true,
          description: '要问的问题列表（逐题发送，主人逐题作答）。',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              id: { type: 'string', required: true, description: '稳定 id，答案里原样回显' },
              question: { type: 'string', required: true, description: '问题正文' },
              header: { type: 'string', description: '可选的简短标题（如 Confirm / 选择模式）' },
              options: {
                type: 'array',
                description: '可选选项（主人可回序号选择或输入自定义）',
                items: {
                  type: 'object',
                  additionalProperties: true,
                  properties: {
                    label: { type: 'string', required: true, description: '选项标签' },
                    description: { type: 'string', description: '一句说明' },
                  },
                },
              },
              multi_select: { type: 'boolean', description: '是否允许多选（默认 false）' },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            answers: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  selected: { type: 'array', required: true, items: { type: 'string' } },
                  custom: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_a: unknown, v: any) => [{ type: 'text', text: v.answers.map((x: any) => x.id + '=' + (x.custom ?? x.selected.join(','))).join('; ') }],
      },
      async execute(args: { questions: { id: string; question: string; header?: string; options?: { label: string; description?: string }[]; multi_select?: boolean }[] }, exec) {
        if (!sw.ask) {
          throw new Error('telegram_ask 已关闭：telegram_switch(ask:true) 可立即打开（无需重启）')
        }
        // 答案靠 inbound 轮询收 —— inbound 关着时 ask 必然等到超时，提前说清楚而不是让调用方干等 10 分钟
        if (!sw.inbound) {
          throw new Error('telegram_ask 需要 inbound 开着（答案靠轮询收取），当前 inbound 已关：telegram_switch(inbound:true)')
        }
        if (ownerChatId === null) {
          throw new Error('owner 未绑定：请在配置 ownerChatId 或先发一条消息完成绑定')
        }
        if (activeAsk !== null) {
          throw new Error('已有活跃的 telegram_ask 正在等待主人回复——请勿并发提问')
        }
        if (!args.questions || args.questions.length === 0) {
          throw new Error('telegram_ask 需要至少一个问题')
        }
        const chatId = ownerChatId
        const items: AskItem[] = args.questions.map((q) => ({
          id: q.id,
          question: q.question,
          ...q.header !== undefined ? { header: q.header } : {},
          ...q.options !== undefined ? { options: q.options } : {},
          multiSelect: q.multi_select ?? false,
        }))
        const askTimeoutMs = config.askTimeoutMs ?? 600000
        tgLog('info', 'telegram_ask 开始', 'questions=' + items.length + ' chat=' + chatId)

        return await new Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>((resolve, reject) => {
          // 先发第一题；发送失败直接 reject
          const a: NonNullable<typeof activeAsk> = {
            items, index: 0, answers: [], resolve, reject,
            questionMsgId: null, deadline: Date.now() + askTimeoutMs, timer: null, chatId,
          }
          activeAsk = a
          // 整体超时（从头到尾）
          a.timer = setTimeout(() => {
            tgLog('warn', 'telegram_ask 超时', 'ms=' + askTimeoutMs)
            finishAsk(new Error('telegram_ask timed out after ' + askTimeoutMs + 'ms without a full answer'))
          }, askTimeoutMs)
          void sendText(chatId, '🔔 主人，我有问题要问：\n\n' + askRender(a)).then((ok) => {
            if (ok === null) {
              finishAsk(new Error('telegram_ask 问题发送失败（Telegram API 错误）'))
            }
          })
          // 绑定 exec.signal 取消
          if (exec.signal !== undefined) {
            exec.signal.addEventListener('abort', () => {
              if (activeAsk !== null) finishAsk(new Error('telegram_ask aborted by caller'))
            }, { once: true })
          }
        }).then((v) => ({ answers: v.answers }))
      },
    }))
  }

  // ════════════════════════ 生命周期 ════════════════════════
  // 始终加载 outbox（2026-11-15）：outbound 现在**运行时**可开，启动时不加载会导致
  // 「打开之后 outbox 是空的、之前攒的消息不见了」。要不要真的发，在 flush 处按 `sw.outbound` 判。
  loadOutbox()

  // HMR/卸载清理：清 typing 心跳 + pending 内存态 + 重试队列 + activeAsk
  ctx.effect(() => () => {
    if (typingTimer !== null) { clearInterval(typingTimer); typingTimer = null }
    pending = null
    clearRetryTimer()
    retryQueue.length = 0
    if (activeAsk !== null) {
      const a = activeAsk
      activeAsk = null
      if (a.timer !== null) { clearTimeout(a.timer); a.timer = null }
      a.reject(new Error('telegram_ask aborted: plugin reloaded'))
    }
  }, 'dsh-agent-telegram lifecycle cleanup')

  // 启动：inbound 轮询 + outbound flush
  ctx.effect(() => {
    stopped = false
    if (sw.outbound && outbox.length > 0) {
      tgLog('info', '启动 flush outbox', 'count=' + outbox.length)
      void flushOutbox()
    }
    // 轮询**始终启动**（2026-11-15）：`loop()` 内部每轮查 `sw.inbound`，
    // 关闭态只 sleep 不拉取 ⇒ 拨回来立刻续收，不需要重启 web。
    tgLog('info', 'loop start', 'delay=' + String(config.startDelayMs ?? 5000) + 'ms offset=' + offset + ' inbound=' + String(sw.inbound))
    setTimeout(() => {
      if (stopped) return
      void precheckWebhook()
      void loop()
    }, config.startDelayMs ?? 5000)
    const flushTimer = setInterval(() => {
      // 关闭态**不丢消息**：outbox 原样留着，打开后下一次 flush 照发
      if (sw.outbound && outbox.length > 0) void flushOutbox()
    }, config.flushIntervalMs ?? 60000)

    // coldstart 告警送达（2026-09-11）：life-core 自救失败只落盘告警，插件内部无法通知主人。
    // 本插件作为通道轮询该文件，发现新告警（mtime 晚于上次已**成功推送**的）即送达。
    const coldAlertPath = config.coldstartAlertPath ?? join(homeDir(), 'life-core', 'coldstart-alert.json')
    const coldAlertStatePath = join(homeDir(), 'telegram-coldstart-pushed.json')
    let lastColdAlertPushedMs = 0
    try {
      if (existsSync(coldAlertStatePath)) {
        const st = JSON.parse(readFileSync(coldAlertStatePath, 'utf8')) as { lastPushedMtimeMs?: number }
        if (typeof st.lastPushedMtimeMs === 'number') lastColdAlertPushedMs = st.lastPushedMtimeMs
      }
    } catch { /* 状态文件损坏 → 从 0 开始（宁可重复推送一次，不可漏报） */ }

    const checkColdAlert = (): void => {
      try {
        if (ownerChatId === null) return
        if (!existsSync(coldAlertPath)) return
        let mtimeMs = 0
        try { mtimeMs = statSync(coldAlertPath).mtimeMs } catch { return }
        if (!(mtimeMs > lastColdAlertPushedMs)) return
        let payload: ColdStartAlertPayload | null = null
        try { payload = JSON.parse(readFileSync(coldAlertPath, 'utf8')) as ColdStartAlertPayload } catch { payload = null }
        const text = decideColdAlertPush({
          ownerBound: ownerChatId !== null,
          alertExists: true,
          alertMtimeMs: mtimeMs,
          lastPushedMtimeMs: lastColdAlertPushedMs,
          alert: payload,
        })
        if (text === null) return
        void sendText(ownerChatId, text, true).then((ok) => {
          // 只有真的送达才记状态——推送失败必须能重试（否则漏报，比重复更严重）
          if (ok === null) {
            tgLog('warn', 'coldstart 告警推送失败（未记状态，下轮重试）', 'mtime=' + String(mtimeMs))
            return
          }
          lastColdAlertPushedMs = mtimeMs
          try {
            writeFileSync(coldAlertStatePath, JSON.stringify({ lastPushedMtimeMs: mtimeMs, at: new Date().toISOString() }), 'utf8')
          } catch { /* 状态落盘失败 → 下轮可能重复推送一次，可接受 */ }
          tgLog('info', 'coldstart 告警已送达主人', 'mtime=' + String(mtimeMs))
        })
      } catch (e) {
        tgLog('warn', 'coldstart 告警检查异常（已吞，不炸 web）', String(e))
      }
    }
    const coldAlertTimer = setInterval(checkColdAlert, config.coldstartWatchIntervalMs ?? 60000)

    return () => {
      stopped = true
      clearInterval(flushTimer)
      clearInterval(coldAlertTimer)
      if (outboxDirty) saveOutbox()
      tgLog('info', 'loop stop')
    }
  })

  tgLog('info', 'ready', 'bot=' + config.botToken.slice(0, 8) + '… inbound=' + String(config.inboundEnabled) + ' outbound=' + String(config.outboundEnabled) + ' owner=' + String(ownerChatId ?? '未绑定') + ' outbox=' + outbox.length)
}
