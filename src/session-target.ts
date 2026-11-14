/**
 * 目标会话解析（2026-11-15 · 主人原话「要让电报插件动态绑定最新会话」）。
 *
 * 历史两版都错过，错的方向相反：
 *   · 2026-09-03 版：**谁最近说话就发给谁**（只看最后事件时间）⇒ 电报自己的注入让旧会话
 *     事件变新 ⇒ 下次又选它，自我强化。改成只认 `source.kind === 'user'` 的真人消息。
 *   · 2026-11-15 版：**钉住第一次投递成功的会话，只进不退** ⇒ 漂移没了，但主人在 GUI
 *     新建会话后电报仍投旧会话 —— 这就是「要动态绑定最新会话」缺的那一格。
 *
 * 本模块定的规则：**跟着最新，但不跟着抖动**。
 *   1. 候选池只含 `delegationDepth === 0`（顶层）；分身/子代理会话永不成为目标。
 *   2. 候选池只含**有过真人消息**（`source.kind === 'user'`）的会话；插件注入不算，
 *      主人还没说过话的新空会话也不算（没人说话，不该抢走目标）。
 *   3. 最新判据 = 该会话最后一条真人消息的时间，取最大者。
 *   4. 钉住只做**锚点**不做锁：只要另有会话的真人消息**严格更新**，就跟随过去；
 *      时间相同则原地不动（防抖动）。钉住会话消失时同样跟随最新。
 *   5. `mainSessionId`（配置里显式钉死）压过一切——主人明确要固定时不该被动态覆盖。
 *
 * 与调用方分工：本模块只回答「该投哪个」，不判断 agent 是否可用、不落盘。
 * 可用性校验与「只在真的投递成功后才落盘钉住」由插件侧负责。
 */

/** 一个会话的最近真人活动读数。`lastUserMessageAt === 0` 表示从未有过真人消息。 */
export interface SessionActivity {
  id: string
  /** 0 = 顶层；>0 = 某层分身 */
  delegationDepth: number
  lastUserMessageAt: number
}

/**
 * 判断一条 `user/message` 是不是**主人本人**发的。
 *
 * `source.kind === 'user'` 不够：守护重启后注入的「web 已重启，请继续」也带
 * `kind: 'user'`（2026-11-15 实测）。它与真主人消息的稳定差别在 `rpcId`：
 *   · 真主人消息（GUI 客户端）：`rpcId` 是 uuid，且另带 `clientTimeZone`
 *   · 守护生命周期注入：`rpcId` 形如 `dsh-lifecycle-<毫秒>`
 * 这里只排除 lifecycle 前缀——比「要求 clientTimeZone 存在」更窄，不会误伤将来
 * 别的真实客户端（ACP / SDK / 移动端）发来的消息。
 *
 * 不做排除的后果不是小事：每次重启都会把「被恢复的那个会话」标成「主人刚说话」，
 * 电报目标就跟着重启跳到那个会话 —— 与要消灭的漂移是同一形状。
 */
export function isRealUserMessage(source: { kind?: string; rpcId?: string } | undefined): boolean {
  if (source?.kind !== 'user') return false
  return !(source.rpcId ?? '').startsWith('dsh-lifecycle-')
}

export type TargetReason =
  /** 显式配置压过一切（不做动态跟随） */
  | 'main-session'
  /** 另有会话的真人消息严格更新 ⇒ 跟随过去 */
  | 'fresher-session'
  /** 钉住的就是最新的（或时间相同 ⇒ 不动） */
  | 'pinned'
  /** 未钉住，直接取最新 */
  | 'fresh-pick'
  /** 候选池为空，调用方自行兜底 */
  | 'no-candidate'

export interface ResolveTargetInput {
  mainSessionId?: string
  pinnedSessionId: string | null
  activities: readonly SessionActivity[]
}

export interface ResolveTargetResult {
  sessionId: string | null
  reason: TargetReason
  /** 需要改钉时给出新会话 id；`null` = 保持现状，不要动钉 */
  repin: string | null
}

export function resolveTargetSession(input: ResolveTargetInput): ResolveTargetResult {
  if (input.mainSessionId !== undefined && input.mainSessionId !== '') {
    return { sessionId: input.mainSessionId, reason: 'main-session', repin: null }
  }

  const pool = input.activities.filter((a) => a.delegationDepth === 0 && a.lastUserMessageAt > 0)
  let best: SessionActivity | null = null
  for (const a of pool) {
    if (best === null || a.lastUserMessageAt > best.lastUserMessageAt) best = a
  }

  const pinnedId = input.pinnedSessionId
  if (pinnedId !== null && pinnedId !== '') {
    if (best === null) return { sessionId: pinnedId, reason: 'pinned', repin: null }
    if (best.id === pinnedId) return { sessionId: pinnedId, reason: 'pinned', repin: null }
    // 钉住的会话可能已从候选池消失（被删 / 从没有过真人消息）⇒ 时间按 0 算，必然让位
    const pinnedAt = pool.find((a) => a.id === pinnedId)?.lastUserMessageAt ?? 0
    if (best.lastUserMessageAt > pinnedAt) {
      return { sessionId: best.id, reason: 'fresher-session', repin: best.id }
    }
    return { sessionId: pinnedId, reason: 'pinned', repin: null }
  }

  if (best !== null) return { sessionId: best.id, reason: 'fresh-pick', repin: best.id }
  return { sessionId: null, reason: 'no-candidate', repin: null }
}
