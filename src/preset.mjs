/**
 * Preset-scoped Cordis plugin mounted inside `preset-stardew-partner.config.plugins`.
 * Because Cordis activates this module inside the `stardew-partner` preset scope,
 * every registered tool is automatically visible ONLY to `stardew-partner` sessions
 * (including blank sessions switched via the UI mode selector) and hidden from all other modes.
 */

import { DomainError } from './domain.mjs'
import { getActiveRuntime } from './runtime-registry.mjs'
import { createStardewTools } from './tools.mjs'

export const name = 'stardew-partner-tools'
export const inject = ['tools']

export function apply(ctx) {
  const resolveRuntime = () => {
    const rt = getActiveRuntime()
    if (!rt) {
      throw new DomainError('unavailable', '星露谷陪玩后台服务尚未就绪，请稍后重试或检查插件是否已启用。')
    }
    return rt
  }

  const tools = createStardewTools(resolveRuntime)
  ctx.effect(() => {
    const disposers = tools.map(tool => ctx.tools.register(tool))
    return () => {
      for (const dispose of disposers) {
        try { dispose?.() } catch { /* ignore */ }
      }
    }
  })
}
