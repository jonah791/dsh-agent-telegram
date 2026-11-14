/**
 * 目标会话解析的判据测试（2026-11-15 · 主人「要让电报插件动态绑定最新会话」）。
 *
 * 要钉住的是**两条互相拉扯的性质**，测试必须同时守住：
 *   · **动态**：主人在 GUI 新建会话并说话后，电报要跟过去（旧的「只进不退的钉住」会红）。
 *   · **不抖动**：没有任何会话比钉住的更新时，目标不许动（纯「谁最后一次说话」在时间相同时会来回抖）。
 *
 * 三条尸体样本（改坏了立刻红，不是「跑了没报错」）：
 *   ① 把规则退回「钉住即锁死」⇒「新会话更近要跟随」红。
 *   ② 去掉 `delegationDepth === 0` 过滤 ⇒「分身会话再新也不选」红。
 *   ③ 把严格大于写成 `>=` ⇒「时间相同时原地不动」红。
 *
 * 另一条容易漏的：**空会话不许抢目标**。`lastUserMessageAt === 0` 是「从没有真人说过话」，
 * 不是「很久以前说过」——新建一个空会话就把电报吸过去，等于把消息投进没人看的房间。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isRealUserMessage, resolveTargetSession, type SessionActivity } from '../src/session-target.ts'

const T = (min: number): number => 1_700_000_000_000 + min * 60_000

/** ★ 真人消息判据（2026-11-15 用 telegram_session 自证时发现）：`kind === 'user'` 不够。 */
test('★ 守护重启注入的「请继续」不算主人说话（rpcId 形如 dsh-lifecycle-<毫秒>）', () => {
  assert.equal(isRealUserMessage({ kind: 'user', rpcId: 'dsh-lifecycle-1794680411650' }), false)
  // 真主人消息：uuid 型 rpcId，且带 clientTimeZone（实测两处差别，只排除 lifecycle 前缀更窄）
  assert.equal(isRealUserMessage({ kind: 'user', rpcId: '9b7b396e-e0a6-4228-8e89-0f207d052e0b' }), true)
  // 老事件可能没有 rpcId —— 不能因此判成「非真人」
  assert.equal(isRealUserMessage({ kind: 'user' }), true)
  // 非 user 来源（插件注入 / 运行时上下文 / 分身委派）一律不算
  assert.equal(isRealUserMessage({ kind: 'runtime-context', rpcId: 'x' }), false)
  assert.equal(isRealUserMessage({ kind: 'dsh-agent-telegram' }), false)
  assert.equal(isRealUserMessage(undefined), false)
})

function act(id: string, min: number, depth = 0): SessionActivity {
  return { id, delegationDepth: depth, lastUserMessageAt: min === 0 ? 0 : T(min) }
}

test('未钉住：取真人消息最新的那个，并给出改钉目标', () => {
  const r = resolveTargetSession({
    pinnedSessionId: null,
    activities: [act('old', 10), act('mid', 20), act('new', 30)],
  })
  assert.equal(r.sessionId, 'new')
  assert.equal(r.reason, 'fresh-pick')
  assert.equal(r.repin, 'new')
})

test('钉住的仍是最新：不动（不给改钉目标）', () => {
  const r = resolveTargetSession({
    pinnedSessionId: 'new',
    activities: [act('old', 10), act('new', 30)],
  })
  assert.equal(r.sessionId, 'new')
  assert.equal(r.reason, 'pinned')
  assert.equal(r.repin, null)
})

test('★ 动态：新建会话有了更近的真人消息 ⇒ 跟随过去', () => {
  const r = resolveTargetSession({
    pinnedSessionId: 'old',
    activities: [act('old', 30), act('brand-new', 40)],
  })
  assert.equal(r.sessionId, 'brand-new')
  assert.equal(r.reason, 'fresher-session')
  assert.equal(r.repin, 'brand-new')
})

test('★ 不抖动：时间相同 ⇒ 原地不动（不是 >= 就切换）', () => {
  // ⚠ 顺序有意义：把 other 放在前面，`best` 才会是 other（时间相同取先出现的），
  //   这样走的才是「改钉」那条比较分支。若把 pinned 放前面，`best.id === pinnedId`
  //   会先短路返回 —— 测试照样绿，但**测不到 >= 与 > 的差别**（第一版就是这么写的，实测不红）。
  const r = resolveTargetSession({
    pinnedSessionId: 'pinned',
    activities: [act('other', 30), act('pinned', 30)],
  })
  assert.equal(r.sessionId, 'pinned')
  assert.equal(r.repin, null)
})

test('主人回到旧会话并继续说话：它就是最新的 ⇒ 跟过去（动态绑定不等于 monotonous 前进）', () => {
  const r = resolveTargetSession({
    pinnedSessionId: 'new',
    activities: [act('old', 50), act('new', 40)],
  })
  assert.equal(r.sessionId, 'old')
  assert.equal(r.repin, 'old')
})

test('★ 分身会话（深度 > 0）即便消息最新也永不成为目标', () => {
  const r = resolveTargetSession({
    pinnedSessionId: null,
    activities: [act('main', 10), act('sub-agent', 99, 1)],
  })
  assert.equal(r.sessionId, 'main')
})

test('★ 空会话（从无真人消息）不抢目标', () => {
  const r = resolveTargetSession({
    pinnedSessionId: null,
    activities: [act('空会话', 0), act('main', 10)],
  })
  assert.equal(r.sessionId, 'main')
})

test('钉住的会话已消失（被删）：跟随最新候选', () => {
  const r = resolveTargetSession({
    pinnedSessionId: 'gone',
    activities: [act('main', 10)],
  })
  assert.equal(r.sessionId, 'main')
  assert.equal(r.repin, 'main')
})

test('钉住的会话从没有过真人消息：任何有真人消息的会话都比它新', () => {
  const r = resolveTargetSession({
    pinnedSessionId: 'ghost',
    activities: [act('ghost', 0), act('main', 5)],
  })
  assert.equal(r.sessionId, 'main')
})

test('显式 mainSessionId 压过动态跟随（不做任何改钉）', () => {
  const r = resolveTargetSession({
    mainSessionId: 'fixed',
    pinnedSessionId: 'old',
    activities: [act('old', 10), act('new', 30)],
  })
  assert.equal(r.sessionId, 'fixed')
  assert.equal(r.reason, 'main-session')
  assert.equal(r.repin, null)
})

test('候选池为空：有钉住就留着（它可能仍活着，只是没有真人消息）', () => {
  const r = resolveTargetSession({
    pinnedSessionId: 'pinned',
    activities: [act('pinned', 0), act('sub', 99, 2)],
  })
  assert.equal(r.sessionId, 'pinned')
  assert.equal(r.reason, 'pinned')
})

test('候选池为空且未钉住：返回 null，让调用方兜底（不瞎猜一个会话）', () => {
  const r = resolveTargetSession({
    pinnedSessionId: null,
    activities: [],
  })
  assert.equal(r.sessionId, null)
  assert.equal(r.reason, 'no-candidate')
  assert.equal(r.repin, null)
})
