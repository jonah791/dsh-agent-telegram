/**
 * 运行时开关的纯逻辑（2026-11-15）。
 *
 * 为什么单独成文件：`index.ts` 依赖 `@deepseek-ai/*` 那批 peer 包，
 * 而这三个开关的判据**只依赖路径与对象**——抽出来才能被单测直接跑，
 * 不必为了测一条「优先级」把整个宿主依赖图拉进来。
 *
 * 背景（主人 2026-11-15 01:09 原话「**能通信但没有开关**」）：
 * `inboundEnabled` / `outboundEnabled` / `askEnabled` 三个配置项原本是
 * **启动期决策**（`if (config.xxxEnabled !== false)` 在 `apply()` 里只判一次），
 * 于是「关掉」= 根本不注册工具 / 根本不启动轮询 ⇒ 想改回来**必须重启 web**。
 * 通信本身没坏，缺的是**运行时可拨的开关**。
 *
 * 真源三层（前者覆盖后者）：
 *   ① 运行时 override：`$DSH_HOME/telegram-switch.json`（跨重启保留）
 *   ② 配置：yml 的 inboundEnabled / outboundEnabled / askEnabled（冷启动基线）
 *   ③ 缺省：true
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface SwitchState {
  inbound: boolean
  outbound: boolean
  ask: boolean
}

export type SwitchSource = 'runtime' | 'config' | 'default'

export interface SwitchOverride {
  inbound?: boolean
  outbound?: boolean
  ask?: boolean
  updatedAt?: string
}

export interface SwitchConfig {
  inboundEnabled?: boolean
  outboundEnabled?: boolean
  askEnabled?: boolean
}

export interface SwitchResolution {
  state: SwitchState
  source: Record<keyof SwitchState, SwitchSource>
}

export const SWITCH_KEYS = ['inbound', 'outbound', 'ask'] as const

/** 开关状态文件路径（`DSH_HOME/telegram-switch.json`）。 */
export const switchPath = (homeDir: string): string => join(homeDir, 'telegram-switch.json')

/**
 * 读运行时 override。
 *
 * **坏文件当作「没拨过」**（回落到配置）：解析失败不能崩，也不能静默当成 true ——
 * 后者会让「我关过」变成「它自己开了」，前者只是回到配置基线，两个都比静默放行安全。
 * 未知类型的值一律丢弃（防止手改文件写进 `"yes"` 这种）。
 */
export function readSwitchOverride(path: string): SwitchOverride {
  try {
    if (!existsSync(path)) return {}
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    const out: SwitchOverride = {}
    for (const k of SWITCH_KEYS) {
      if (typeof raw[k] === 'boolean') out[k] = raw[k] as boolean
    }
    if (typeof raw.updatedAt === 'string') out.updatedAt = raw.updatedAt
    return out
  } catch {
    return {}
  }
}

/**
 * 合成生效值：runtime override > 配置 > 缺省 true。
 *
 * 每个开关**单独**判来源 —— 这样「只拨了 outbound」不会被 inbound 的配置值顶掉，
 * 也让调用方能回答「这个开关现在为什么是这个值」。
 */
export function resolveSwitch(cfg: SwitchConfig, override: SwitchOverride): SwitchResolution {
  const cfgVal: Record<keyof SwitchState, boolean | undefined> = {
    inbound: cfg.inboundEnabled,
    outbound: cfg.outboundEnabled,
    ask: cfg.askEnabled,
  }
  const state = {} as SwitchState
  const source = {} as Record<keyof SwitchState, SwitchSource>
  for (const k of SWITCH_KEYS) {
    const ov = override[k]
    const cv = cfgVal[k]
    if (typeof ov === 'boolean') {
      state[k] = ov
      source[k] = 'runtime'
    } else if (typeof cv === 'boolean') {
      state[k] = cv
      source[k] = 'config'
    } else {
      state[k] = true
      source[k] = 'default'
    }
  }
  return { state, source }
}

/**
 * 算出「拨动」的差异集合。
 *
 * 只有「给了且真的不同」才算变更 —— 重复拨同一个值不该写盘、也不该在返回里
 * 留一条假变更（否则「我拨过」与「我的值本来就是它」不可区分）。
 */
export function diffSwitch(
  current: SwitchState,
  patch: Partial<SwitchState>,
): { patch: Partial<SwitchState>; changed: string } {
  const next: Partial<SwitchState> = {}
  const parts: string[] = []
  for (const k of SWITCH_KEYS) {
    const want = patch[k]
    if (typeof want !== 'boolean' || want === current[k]) continue
    next[k] = want
    parts.push(k + ' ' + (current[k] ? '开' : '关') + '→' + (want ? '开' : '关'))
  }
  return { patch: next, changed: parts.join(' · ') }
}
