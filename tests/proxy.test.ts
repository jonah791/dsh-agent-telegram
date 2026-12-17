/**
 * Telegram 出口代理判定测试（2026-12-17）。
 *
 * 现场：web 进程只有 NODE_USE_ENV_PROXY=1、没有 HTTP(S)_PROXY，Node 全局 fetch
 * 因此直连超时；本机显式 http://127.0.0.1:16888 可通。判据必须锁住：
 *   · 显式配置优先于环境与系统代理
 *   · 环境变量按 HTTPS > HTTP > ALL 取第一个非空
 *   · 环境为空时回退 Windows 系统代理；显式 direct/off 可关闭自动探测
 *   · 非法代理地址必须响亮失败，不许静默退回直连
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  createTelegramHttpClient, normalizeProxyUrl, parseWindowsProxyServer,
  proxyLabel, resolveProxy,
} from '../src/proxy.ts'

test('裸 host:port 补 http://，尾部斜杠归一', () => {
  assert.equal(normalizeProxyUrl('127.0.0.1:16888'), 'http://127.0.0.1:16888')
  assert.equal(normalizeProxyUrl('http://127.0.0.1:16888/'), 'http://127.0.0.1:16888')
})

test('非法或非 http(s) 代理响亮失败（不静默直连）', () => {
  assert.throws(() => normalizeProxyUrl('socks5://127.0.0.1:1080'), /http\/https/)
  assert.throws(() => normalizeProxyUrl('not a url'), /合法 URL/)
})

test('配置优先于环境与系统代理', () => {
  const r = resolveProxy('http://config:1234', { HTTPS_PROXY: 'http://env:9999' }, 'http://system:7777')
  assert.deepEqual(r, { url: 'http://config:1234', source: 'config' })
})

test('环境变量优先级：HTTPS > HTTP > ALL', () => {
  assert.deepEqual(
    resolveProxy('', { ALL_PROXY: 'http://all:3', HTTP_PROXY: 'http://http:2', HTTPS_PROXY: 'http://https:1' }, null),
    { url: 'http://https:1', source: 'env' },
  )
  assert.deepEqual(
    resolveProxy('', { ALL_PROXY: 'http://all:3', HTTP_PROXY: 'http://http:2' }, null),
    { url: 'http://http:2', source: 'env' },
  )
})

test('环境为空时回退系统代理；direct 关闭自动探测', () => {
  assert.deepEqual(resolveProxy('', {}, 'http://system:7777'), { url: 'http://system:7777', source: 'system' })
  assert.deepEqual(resolveProxy('direct', { HTTPS_PROXY: 'http://env:9999' }, 'http://system:7777'), { url: '', source: 'direct' })
  assert.deepEqual(resolveProxy('', {}, null), { url: '', source: 'direct' })
})

test('Windows ProxyServer：优先 https 项，SOCKS-only 不冒充 HTTP 代理', () => {
  assert.equal(parseWindowsProxyServer('127.0.0.1:16888'), 'http://127.0.0.1:16888')
  assert.equal(parseWindowsProxyServer('http=127.0.0.1:80;https=127.0.0.1:443'), 'http://127.0.0.1:443')
  assert.equal(parseWindowsProxyServer('socks=127.0.0.1:1080'), null)
})

test('日志标签去掉 userinfo，避免代理凭据进日志', () => {
  assert.equal(proxyLabel('http://alice:secret@127.0.0.1:16888'), 'http://127.0.0.1:16888')
  assert.equal(proxyLabel(''), 'direct')
})

test('direct 客户端零依赖可用，close 幂等', async () => {
  const c = await createTelegramHttpClient({ url: '', source: 'direct' })
  assert.equal(c.label, 'direct')
  assert.equal(c.source, 'direct')
  await c.close()
  await c.close()
})

test('代理客户端可创建（懒加载 undici）且不发起连接', async () => {
  const c = await createTelegramHttpClient({ url: 'http://127.0.0.1:1', source: 'config' })
  assert.equal(c.label, 'http://127.0.0.1:1')
  assert.equal(c.source, 'config')
  await c.close()
})

test('★ 代理客户端的 FormData 与 undici fetch 同 brand（multipart 不得串化）', async () => {
  const srv = createServer((req, res) => {
    let bytes = 0
    req.on('data', (c) => { bytes += c.length })
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ bytes, contentType: req.headers['content-type'] ?? '' }))
    })
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  try {
    const addr = srv.address()
    assert.ok(addr !== null && typeof addr === 'object')
    const c = await createTelegramHttpClient({ url: 'http://127.0.0.1:1', source: 'config' })
    const form = c.createFormData()
    form.append('file', c.createBlob(Buffer.from('hello')), 'a.txt')
    const { fetch: undiciFetch } = await import('undici')
    const res = await undiciFetch('http://127.0.0.1:' + addr.port + '/', {
      method: 'POST',
      body: form as never,
    })
    const got = await res.json() as { bytes: number; contentType: string }
    assert.match(got.contentType, /multipart\/form-data/)
    assert.ok(got.bytes > 100, 'multipart 编码后的字节数应远大于 [object FormData]')
    await c.close()
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
})
