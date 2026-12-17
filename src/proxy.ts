/**
 * Telegram HTTP 通道的代理解析与客户端。
 *
 * 背景（2026-12-17）：inbound 连续多日 `TypeError: fetch failed`，而同一台机
 * 显式走 `http://127.0.0.1:16888` 可以访问 api.telegram.org。根因是 Node 的
 * 全局 fetch 不会自动读 Windows 系统代理；`NODE_USE_ENV_PROXY=1` 只读
 * HTTP(S)_PROXY 环境变量，而 web 进程启动时并没有这两个变量。
 *
 * 本模块把出口选择做成单一真源：
 *   显式 config.proxyUrl > HTTPS_PROXY > HTTP_PROXY > ALL_PROXY > Windows 系统代理 > direct
 * 只对 Telegram 请求创建 ProxyAgent，不改全局 fetch，也不依赖进程启动环境。
 *
 * 纯判定函数（normalizeProxyUrl / parseWindowsProxyServer / resolveProxy）可直接
 * 离线单测；真实网络只由 createTelegramHttpClient 在运行时懒加载。
 */
import { execFileSync } from 'node:child_process'

export type ProxySource = 'config' | 'env' | 'system' | 'direct'

export interface ProxyResolution {
  /** 空串 = direct */
  url: string
  source: ProxySource
}

export type ProxyEnv = Readonly<Record<string, string | undefined>>

const ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'] as const
const REG_PATH = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

/** 只接受 http(s) 代理；裸 host:port 补成 http://。SOCKS / PAC 不静默降级。 */
export function normalizeProxyUrl(raw: string): string {
  const input = raw.trim()
  if (input === '') return ''
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : 'http://' + input
  let u: URL
  try {
    u = new URL(withScheme)
  } catch {
    throw new Error('代理地址不是合法 URL')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('代理协议只支持 http/https，当前=' + u.protocol)
  }
  return u.toString().replace(/\/$/, '')
}

/**
 * Windows `ProxyServer` 可能是单值 host:port，也可能是
 * `http=host:port;https=host:port`。优先 https，其次 http；SOCKS-only 返回 null。
 */
export function parseWindowsProxyServer(raw: string): string | null {
  const parts = raw.split(';').map((s) => s.trim()).filter((s) => s !== '')
  let candidate = ''
  for (const scheme of ['https', 'http']) {
    const hit = parts.find((p) => p.toLowerCase().startsWith(scheme + '='))
    if (hit !== undefined) {
      candidate = hit.slice(hit.indexOf('=') + 1).trim()
      break
    }
  }
  if (candidate === '' && parts.length === 1 && !parts[0]!.includes('=')) candidate = parts[0]!
  if (candidate === '') return null
  try {
    return normalizeProxyUrl(candidate)
  } catch {
    return null
  }
}

/** 读 Windows 当前用户系统代理。任何异常都返回 null（不阻止插件启动）。 */
export function readWindowsSystemProxy(): string | null {
  if (process.platform !== 'win32') return null
  const value = (name: string): string | null => {
    try {
      const out = execFileSync('reg.exe', ['query', REG_PATH, '/v', name], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      })
      const line = out.split(/\r?\n/).find((l) => l.includes('REG_'))
      if (line === undefined) return null
      const cols = line.trim().split(/\s{2,}/)
      return cols.length >= 3 ? cols[cols.length - 1]!.trim() : null
    } catch {
      return null
    }
  }
  const enabled = value('ProxyEnable')
  if (enabled === null || !/^(0x)?1$/i.test(enabled)) return null
  const server = value('ProxyServer')
  return server === null ? null : parseWindowsProxyServer(server)
}

/**
 * 解析出口。第四参只用于测试与显式注入；省略时在 Windows 上读系统代理。
 * 显式 `direct` / `none` / `off` 用来关闭系统代理（不同于空串=自动探测）。
 */
export function resolveProxy(
  configured: string | undefined,
  env: ProxyEnv = process.env,
  systemProxy?: string | null,
): ProxyResolution {
  const fromConfig = (configured ?? '').trim()
  if (/^(direct|none|off)$/i.test(fromConfig)) return { url: '', source: 'direct' }
  if (fromConfig !== '') return { url: normalizeProxyUrl(fromConfig), source: 'config' }
  for (const key of ENV_KEYS) {
    const raw = (env[key] ?? '').trim()
    if (raw !== '') return { url: normalizeProxyUrl(raw), source: 'env' }
  }
  const system = systemProxy !== undefined ? systemProxy : readWindowsSystemProxy()
  if (system !== null && system !== '') return { url: normalizeProxyUrl(system), source: 'system' }
  return { url: '', source: 'direct' }
}

/** 日志安全的代理标签：保留协议/host/port，丢掉 userinfo 与路径。 */
export function proxyLabel(url: string): string {
  if (url === '') return 'direct'
  try {
    const u = new URL(url)
    return u.protocol + '//' + u.hostname + (u.port === '' ? '' : ':' + u.port)
  } catch {
    return 'invalid'
  }
}

export interface FetchResponse {
  ok: boolean
  status: number
  text(): Promise<string>
  json(): Promise<any>
  arrayBuffer(): Promise<ArrayBuffer>
}

export type TelegramFetch = (url: string, init?: Record<string, unknown>) => Promise<FetchResponse>

export interface FormDataLike {
  append(name: string, value: unknown, filename?: string): void
}

export interface TelegramHttpClient {
  fetch: TelegramFetch
  close(): Promise<void>
  label: string
  source: ProxySource
  createFormData(): FormDataLike
  createBlob(data: Uint8Array): unknown
}

/** 懒加载 undici；direct 时保留原生 fetch，零额外依赖路径。 */
export async function createTelegramHttpClient(resolution: ProxyResolution): Promise<TelegramHttpClient> {
  if (resolution.url === '') {
    const direct: TelegramFetch = async (url, init) =>
      (await fetch(url, init as RequestInit)) as unknown as FetchResponse
    return {
      fetch: direct,
      close: async () => {},
      label: 'direct',
      source: 'direct',
      createFormData: () => new FormData() as unknown as FormDataLike,
      createBlob: (data) => new Blob([data]),
    }
  }
  const mod = await import('undici')
  const dispatcher = new mod.ProxyAgent(resolution.url)
  const proxied = mod.fetch as unknown as (url: string, init?: Record<string, unknown>) => Promise<FetchResponse>
  return {
    fetch: async (url, init) => await proxied(url, { ...(init ?? {}), dispatcher }),
    close: async () => { await dispatcher.close() },
    label: proxyLabel(resolution.url),
    source: resolution.source,
    // Node 全局 FormData 与独立 undici 的 fetch 不共享 brand：必须用同一个 undici
    // 实例的 FormData，否则 multipart 会被静默串化（实测 body 变成
    // "[object FormData]"，content-type 也退化成 text/plain）。全局 Blob 可被
    // undici FormData 接受，无需另外构造。
    createFormData: () => new mod.FormData() as unknown as FormDataLike,
    createBlob: (data) => new Blob([data]),
  }
}
