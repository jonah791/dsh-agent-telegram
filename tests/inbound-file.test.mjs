// 入站文件的离线测试（对应 src/index.ts 顶部的三个纯函数）。
// 纪律：每组「应该这样」都配一条「不该那样」的尸体样本 —— 恒为真的断言不是判据。
// 特别地：photo 是**尺寸数组**，取错一端会稳定拿到最小的那张（看起来「有图」，实际糊）。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { extractIncomingFile, formatIncomingFile, safeIncomingName, TG_DOWNLOAD_MAX } from '../lib/index.js'

// ── extractIncomingFile：认得出各种附件 ──

test('document 取文件名与 mime', () => {
  const f = extractIncomingFile({
    document: { file_id: 'D1', file_name: '报告.docx', mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', file_size: 12345 },
  })
  assert.equal(f.fileId, 'D1')
  assert.equal(f.fileName, '报告.docx')
  assert.equal(f.kind, 'document')
  assert.equal(f.size, 12345)
})

test('photo 取**末位**（最大尺寸），不是首位', () => {
  const f = extractIncomingFile({
    photo: [
      { file_id: 'small', file_size: 100 },
      { file_id: 'middle', file_size: 900 },
      { file_id: 'biggest', file_size: 5000 },
    ],
  })
  assert.equal(f.fileId, 'biggest', '取到最小那张会让主人发的高清图变成缩略图')
  assert.equal(f.kind, 'photo')
  assert.equal(f.fileName, 'photo.jpg')
})

test('photo 顺序颠倒时仍然取末位（证明是位置语义不是大小语义）', () => {
  const f = extractIncomingFile({ photo: [{ file_id: 'a', file_size: 5000 }, { file_id: 'z', file_size: 100 }] })
  assert.equal(f.fileId, 'z')
})

test('voice / audio / video / animation / video_note / sticker 都认', () => {
  const kinds = [
    [{ voice: { file_id: 'v1' } }, 'voice'],
    [{ audio: { file_id: 'a1', file_name: 'song.mp3' } }, 'audio'],
    [{ video: { file_id: 'm1' } }, 'video'],
    [{ animation: { file_id: 'g1' } }, 'animation'],
    [{ video_note: { file_id: 'n1' } }, 'video_note'],
    [{ sticker: { file_id: 's1' } }, 'sticker'],
  ]
  for (const [msg, kind] of kinds) {
    const f = extractIncomingFile(msg)
    assert.notEqual(f, null, kind + ' 应被识别')
    assert.equal(f.kind, kind)
  }
})

test('纯文本 / 空消息 → null（不能凭空造一个文件）', () => {
  assert.equal(extractIncomingFile({}), null)
  assert.equal(extractIncomingFile({ caption: '只有文字说明' }), null)
})

test('file_id 缺失的残缺对象 → null', () => {
  assert.equal(extractIncomingFile({ document: { file_name: 'x.pdf' } }), null)
})

// ── safeIncomingName：堵路径穿越 ──

test('路径穿越被剥掉（只留 basename）', () => {
  assert.equal(safeIncomingName('../../etc/passwd'), 'passwd')
  assert.equal(safeIncomingName('..\\..\\win.ini'), 'win.ini')
  assert.equal(safeIncomingName('/abs/path/a.txt'), 'a.txt')
  assert.equal(safeIncomingName('C:\\Users\\tr\\桌面\\报告.docx'), '报告.docx')
})

test('控制字符与 Windows 保留字符被替换', () => {
  assert.equal(safeIncomingName('a\u0000b\u001fc.txt'), 'abc.txt')
  assert.equal(safeIncomingName('a<b>c:d"e|f?g*h.txt'), 'a_b_c_d_e_f_g_h.txt')
})

test('空名与超长名都有兜底', () => {
  assert.equal(safeIncomingName(''), 'file')
  assert.equal(safeIncomingName('...'), 'file')
  assert.equal(safeIncomingName('   '), 'file')
  assert.equal(safeIncomingName('x'.repeat(400)).length, 120)
})

test('中文与常见扩展名原样保留（不能因为清洗把文件名洗没了）', () => {
  assert.equal(safeIncomingName('实验报告4-大数据分析.docx'), '实验报告4-大数据分析.docx')
  assert.equal(safeIncomingName('剪辑 (1).mp4'), '剪辑 (1).mp4')
})

// ── formatIncomingFile：注入文本 ──

test('成功：带本地路径、大小、附言', () => {
  const text = formatIncomingFile(
    { fileId: 'x', fileName: '报告.pdf', mime: 'application/pdf', size: 1048576, kind: 'document' },
    'E:\\alice\\.dsh\\telegram-inbox\\2026-11-02\\abc-报告.pdf',
    null,
    '这是我要你看的',
  )
  assert.match(text, /\[主人通过电报发来文件\]/)
  assert.match(text, /名称：报告\.pdf/)
  assert.match(text, /大小：1\.00 MB/)
  assert.match(text, /本地路径：E:/)
  assert.match(text, /附言：这是我要你看的/)
  assert.doesNotMatch(text, /未取到/)
})

test('失败：必须写明原因，且**不能**出现本地路径', () => {
  const text = formatIncomingFile(
    { fileId: 'x', fileName: 'big.zip', size: 30 * 1048576, kind: 'document' },
    null,
    '文件 30.0MB 超过 Bot API 下载上限 20MB',
    '',
  )
  assert.match(text, /未取到：文件 30\.0MB 超过 Bot API 下载上限 20MB/)
  assert.doesNotMatch(text, /本地路径/)
})

test('没有附言时不制造空行', () => {
  const text = formatIncomingFile({ fileId: 'x', fileName: 'a.txt', kind: 'document' }, '/tmp/a.txt', null, '   ')
  assert.doesNotMatch(text, /附言/)
  assert.equal(text.split('\n').filter((l) => l.trim() === '').length, 0)
})

test('下载上限常量是 20MB（Bot API 的下载上限，不是上传的 50MB）', () => {
  assert.equal(TG_DOWNLOAD_MAX, 20 * 1024 * 1024)
})
