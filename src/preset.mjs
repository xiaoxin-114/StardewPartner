/**
 * Preset-scoped Cordis plugin mounted inside `preset-stardew-partner.config.plugins`.
 * Because Cordis activates this module inside the `stardew-partner` preset scope,
 * every registered tool is automatically visible ONLY to `stardew-partner` sessions
 * (including blank sessions switched via the UI mode selector) and hidden from all other modes.
 */

import { buildPersonaAddon, resolveBasePersona } from './config.mjs'
import { DomainError } from './domain.mjs'
import { getActiveRuntime } from './runtime-registry.mjs'
import { createStardewTools, createStardewVisionTools } from './tools.mjs'

export const name = 'stardew-partner-tools'
export const inject = ['tools', 'systemPrompt']

export function apply(ctx) {
  const resolveRuntime = () => {
    const rt = getActiveRuntime()
    if (!rt) {
      throw new DomainError('unavailable', '星露谷陪玩后台服务尚未就绪，请稍后重试或检查插件是否已启用。')
    }
    return rt
  }

  const saveImageAttachment = async (input) => {
    const attachments = typeof ctx.get === 'function' ? ctx.get('attachments') : ctx.attachments
    if (attachments && typeof attachments.saveImage === 'function') {
      return attachments.saveImage(input)
    }
    return null
  }

  const coreTools = createStardewTools(resolveRuntime)
  const visionTools = createStardewVisionTools(resolveRuntime, { saveImageAttachment })

  ctx.effect(() => {
    const disposers = [
      ...coreTools.map(tool => ctx.tools.register(tool)),
      ...visionTools.map(tool => ctx.tools.register(tool, {
        when: () => Boolean(getActiveRuntime()?.configManager?.get()?.vision?.enabled),
      })),
    ]
    if (ctx.systemPrompt && typeof ctx.systemPrompt.variable === 'function') {
      disposers.push(
        ctx.systemPrompt.variable('stardew_base_persona', () => {
          const cfg = getActiveRuntime()?.configManager?.get() || {}
          return resolveBasePersona(cfg.chat || {})
        }),
        ctx.systemPrompt.variable('stardew_persona_addon', () => {
          const cfg = getActiveRuntime()?.configManager?.get() || {}
          return buildPersonaAddon(cfg.chat || {}, cfg.voice || {})
        }),
      )
    }
    return () => {
      for (const dispose of disposers) {
        try { dispose?.() } catch { /* ignore */ }
      }
    }
  })
}
