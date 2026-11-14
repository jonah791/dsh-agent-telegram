/**
 * 运行时开关的判据测试（2026-11-15）。
 *
 * 主人原话「**能通信但没有开关**」—— 这里测的正是「开关能不能真的拨动、拨了之后是否可判」：
 *   · 三层优先级：runtime override > 配置 > 缺省 true
 *   · **每个开关单独判来源**（只拨 outbound 不能把 inbound 的配置值顶掉）
 *   · 坏状态文件回落配置，**不崩、也不静默当 true**
 *   · 「拨了同一个值」不算变更（否则「我拨过」与「它本来就是」不可区分）
 *
 * 尸体样本的思路：下面每条都断言了 **source 的精确取值**。
 * 若把优先级写反（config 压 runtime），`source.inbound` 会变成 'config' ⇒ 立刻红；
 * 若坏文件时返回 `{inbound:true}`，第 3 条会红。⇒ 这两条不是「跑了没报错」，是**能拦住错**。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  diffSwitch,
  readSwitchOverride,
  resolveSwitch,
  switchPath,
  type SwitchState,
} from '../src/switch.ts'

const ALL_ON: SwitchState = { inbound: true, outbound: true, ask: true }

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'tg-switch-'))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('★ 三层优先级：override 压配置、配置压缺省', () => {
  const r = resolveSwitch(
    { inboundEnabled: false, outboundEnabled: false },
    { inbound: true },
  )
  // inbound 被 override 打开 ⇒ 必须是 runtime。顺序写反（config 压 runtime）这里就红。
  assert.equal(r.state.inbound, true)
  assert.equal(r.source.inbound, 'runtime')
  // outbound 没被拨过 ⇒ 跟配置走 false
  assert.equal(r.state.outbound, false)
  assert.equal(r.source.outbound, 'config')
  // ask 配置里根本没给 ⇒ 缺省 true
  assert.equal(r.state.ask, true)
  assert.equal(r.source.ask, 'default')
})

test('★ 只拨一个开关，不污染另两个（部分更新）', () => {
  const cfg = { inboundEnabled: false, outboundEnabled: true, askEnabled: false }
  const r = resolveSwitch(cfg, { outbound: false })
  assert.equal(r.state.outbound, false)
  assert.equal(r.source.outbound, 'runtime')
  // 另两个必须还是配置的值与来源，不能被「顺手重置成 true」
  assert.equal(r.state.inbound, false)
  assert.equal(r.source.inbound, 'config')
  assert.equal(r.state.ask, false)
  assert.equal(r.source.ask, 'config')
})

test('状态文件不存在 ⇒ 空 override（回落到配置）', () => {
  withTempDir((dir) => {
    const ov = readSwitchOverride(join(dir, 'nope.json'))
    assert.deepEqual(ov, {})
    const r = resolveSwitch({ inboundEnabled: false }, ov)
    assert.equal(r.state.inbound, false)
    assert.equal(r.source.inbound, 'config')
  })
})

test('★ 状态文件坏（非法 JSON）⇒ 回落配置，不崩也不静默当 true', () => {
  withTempDir((dir) => {
    const p = join(dir, 'bad.json')
    writeFileSync(p, '{ 这不是 json', 'utf8')
    const ov = readSwitchOverride(p)
    assert.deepEqual(ov, {})
    const r = resolveSwitch({ inboundEnabled: false }, ov)
    assert.equal(r.state.inbound, false)
    assert.equal(r.source.inbound, 'config')
  })
})

test('★ 非布尔值一律丢弃（手改文件写进 "yes" 不能被当成 true）', () => {
  withTempDir((dir) => {
    const p = join(dir, 'weird.json')
    writeFileSync(p, JSON.stringify({ inbound: 'yes', outbound: 1, ask: false }), 'utf8')
    const ov = readSwitchOverride(p)
    assert.equal(ov.inbound, undefined)
    assert.equal(ov.outbound, undefined)
    assert.equal(ov.ask, false)
  })
})

test('正常读取：三个布尔与 updatedAt 都取到', () => {
  withTempDir((dir) => {
    const p = join(dir, 'ok.json')
    writeFileSync(p, JSON.stringify({
      inbound: false, outbound: true, ask: false, updatedAt: '2026-11-15T00:00:00.000Z',
    }), 'utf8')
    const ov = readSwitchOverride(p)
    assert.equal(ov.inbound, false)
    assert.equal(ov.outbound, true)
    assert.equal(ov.ask, false)
    assert.equal(ov.updatedAt, '2026-11-15T00:00:00.000Z')
  })
})

test('★ 拨同一个值不算变更（不写盘、不留假变更记录）', () => {
  const r = diffSwitch(ALL_ON, { inbound: true, outbound: true })
  assert.deepEqual(r.patch, {})
  assert.equal(r.changed, '')
})

test('★ 只拨有差异的键，变更描述带方向', () => {
  const r = diffSwitch({ inbound: true, outbound: true, ask: true }, { outbound: false })
  assert.deepEqual(r.patch, { outbound: false })
  assert.equal(r.changed, 'outbound 开→关')
})

test('不给参数 ⇒ 没有变更（只读查询不写盘）', () => {
  const r = diffSwitch(ALL_ON, {})
  assert.deepEqual(r.patch, {})
  assert.equal(r.changed, '')
})

test('多个键同时拨：变更描述按固定顺序拼接', () => {
  const r = diffSwitch(ALL_ON, { ask: false, inbound: false })
  assert.deepEqual(r.patch, { inbound: false, ask: false })
  assert.equal(r.changed, 'inbound 开→关 · ask 开→关')
})

test('switchPath 落在 DSH_HOME 下的固定文件名', () => {
  assert.equal(switchPath('/x/.dsh'), join('/x/.dsh', 'telegram-switch.json'))
})
