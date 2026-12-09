/**
 * Standard DeepSeek Harness (`dsh`) Cordis plugin for StardewPartner.
 * Single-process Node.js 24+ runtime: native tools, SQLite store + SL rollback,
 * StarDojo observer, live `temperature`/`maxTokens` request injection, and local status/config panel.
 */

import path from 'node:path'

import { StardewRuntime, makeBridgeUserMessage } from './companion-loop.mjs'
import { ConfigManager } from './config.mjs'
import { GameSource } from './game-source.mjs'
import { startStatusPanel } from './status-panel.mjs'
import { Store } from './store.mjs'
import { createStardewTools } from './tools.mjs'
import { WikiSource } from './wiki-source.mjs'

export const name = 'stardew-partner'
export const inject = ['agents', 'tools']
export const STARDEW_PRESET_ID = 'stardew-partner'

export function getAgentPreset(agent) {
  return (
    agent?.session?.header?.agentPreset
    ?? agent?.session?.meta?.agentPreset
    ?? agent?.meta?.agentPreset
    ?? null
  )
}

export function isStardewAgent(agent) {
  return getAgentPreset(agent) === STARDEW_PRESET_ID
}

function parseProviderModel(spec) {
  if (!spec || typeof spec !== 'string') return null
  const idx = spec.indexOf('/')
  if (idx <= 0 || idx >= spec.length - 1) return null
  return { provider: spec.slice(0, idx).trim(), model: spec.slice(idx + 1).trim() }
}

async function runLlmJudge(ctx, runtime, candidate, judgePrompt) {
  if (!ctx.llm || typeof ctx.llm.stream !== 'function') return false
  const cfg = runtime.configManager.get()
  const route = parseProviderModel(cfg.proactive.judgeModel) || parseProviderModel(runtime.lastObservedModel)
  if (!route) return false

  let text = ''
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const stream = ctx.llm.stream({
      provider: route.provider,
      model: route.model,
      system: judgePrompt,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: JSON.stringify(candidate) }],
        },
      ],
      temperature: 0,
      maxTokens: 64,
      signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.delta === 'string') {
        text += chunk.delta
      } else if (chunk?.type === 'text' && typeof chunk.text === 'string') {
        text += chunk.text
      }
    }
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }

  const trimmed = text.trim()
  const match = /\{[\s\S]*\}/.exec(trimmed)
  if (!match) return false
  try {
    const parsed = JSON.parse(match[0])
    return parsed?.should_start === true
  } catch {
    return false
  }
}

export function apply(ctx, pluginConfig = {}) {
  const configManager = new ConfigManager({
    dataDir: pluginConfig?.dataDir || '',
    pluginOverrides: pluginConfig || {},
  })
  const initialCfg = configManager.get()
  const store = new Store(path.join(configManager.dataDir, 'stardew-partner.sqlite3'))
  const game = new GameSource({
    host: initialCfg.game.host,
    port: initialCfg.game.port,
    logPath: initialCfg.game.smapiLogPath || null,
    timeoutMs: initialCfg.game.timeoutMs,
    probeTimeoutMs: initialCfg.game.probeTimeoutMs,
  })
  const wiki = new WikiSource(path.join(configManager.dataDir, 'wiki-cache'))

  let activeAgentId = null
  const briefedAgents = new Set()
  const pluginMessageIds = new Set()

  function resolveLiveAgent() {
    if (activeAgentId) {
      const live = ctx.agents.get(activeAgentId)
      if (live && isStardewAgent(live)) return live
    }
    const all = ctx.agents.list().filter(isStardewAgent)
    if (all.length > 0) {
      activeAgentId = all[all.length - 1].id
      return all[all.length - 1]
    }
    return null
  }

  const runtime = new StardewRuntime({
    configManager,
    store,
    game,
    wiki,
    screenshotDir: path.join(configManager.dataDir, 'screenshots'),
    judgeEvaluator: (candidate, prompt) => runLlmJudge(ctx, runtime, candidate, prompt),
    deliverEvent: async (ev) => {
      const agent = resolveLiveAgent()
      if (!agent) return false
      if (ev.mode === 'followup' && agent.status !== 'idle') return false
      const msg = makeBridgeUserMessage(ev.text)
      pluginMessageIds.add(msg.id)
      if (ev.mode === 'inject') {
        agent.inject(msg)
      } else {
        agent.followup(msg)
      }
      return true
    },
  })

  function injectInitialBrief(agent) {
    const id = String(agent.id)
    if (briefedAgents.has(id)) return
    briefedAgents.add(id)
    try {
      const { brief_text: briefText } = runtime.formatInitialBrief()
      if (briefText) {
        const msg = makeBridgeUserMessage(briefText)
        pluginMessageIds.add(msg.id)
        agent.inject(msg)
      }
    } catch {
      briefedAgents.delete(id)
    }
  }

  // Register all Stardew native tools strictly scoped to `stardew-partner` preset sessions.
  const tools = createStardewTools(runtime)
  ctx.effect(() => {
    const disposers = tools.map(tool => ctx.tools.register(tool, {
      when: ({ agent }) => isStardewAgent(agent),
    }))
    return () => {
      for (const dispose of disposers) {
        try { dispose?.() } catch { /* ignore */ }
      }
    }
  })

  // Apply configured `temperature` (and optional `maxTokens`) ONLY to `stardew-partner` sessions.
  ctx.on('agent/request', async ({ agent }, next) => {
    const base = await next()
    if (!base || typeof base !== 'object') return base
    if (!isStardewAgent(agent)) {
      return base
    }
    if (base.provider && base.model) {
      runtime.lastObservedModel = `${base.provider}/${base.model}`
    }
    const cfg = configManager.get()
    const patched = { ...base }
    if (cfg.chat.temperature !== null && cfg.chat.temperature !== undefined) {
      patched.temperature = cfg.chat.temperature
    }
    if (cfg.chat.maxTokens !== null && cfg.chat.maxTokens !== undefined) {
      patched.maxTokens = cfg.chat.maxTokens
    }
    return patched
  })

  // Track lifecycle and user activity ONLY for `stardew-partner` sessions.
  ctx.on('agent/created', ({ agent }) => {
    if (!isStardewAgent(agent)) return
    activeAgentId = agent.id
    runtime.activeSessionId = String(agent.id)
    runtime.dshBusy = agent.status === 'running'
    injectInitialBrief(agent)
  })

  ctx.on('agent/status', ({ agent }) => {
    if (!isStardewAgent(agent)) return
    activeAgentId = agent.id
    runtime.activeSessionId = String(agent.id)
    runtime.dshBusy = agent.status === 'running'
    if (agent.status === 'idle') {
      void runtime.flushPendingEvents()
    }
  })

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!isStardewAgent(agent)) return
    activeAgentId = agent.id
    if (message?.id && !pluginMessageIds.has(message.id) && message?.source?.kind === 'user') {
      runtime.lastUserActivityMs = Date.now()
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (!isStardewAgent(agent)) return
    if (activeAgentId === agent.id) {
      activeAgentId = null
      runtime.activeSessionId = null
      runtime.dshBusy = false
    }
    briefedAgents.delete(String(agent.id))
  })

  // Background observer loop + optional status/config HTTP panel + auto session creation.
  ctx.effect(() => {
    let disposed = false
    let pollTimer = null
    let panelHandle = null

    const scheduleNextPoll = () => {
      if (disposed) return
      const delayMs = Math.max(5000, configManager.get().game.pollSeconds * 1000)
      pollTimer = setTimeout(async () => {
        try {
          await runtime.pollOnce()
        } catch {
          // transient game/poll errors retry on next tick
        } finally {
          scheduleNextPoll()
        }
      }, delayMs)
    }

    const flushTimer = setInterval(() => {
      void runtime.flushPendingEvents()
    }, 2000)

    const bootTimer = setTimeout(() => {
      if (disposed) return
      if (process.env.STARDEW_AUTO_CREATE_SESSION === '1' && ctx.agents.list().filter(isStardewAgent).length === 0) {
        void ctx.agents.create({
          meta: { agentPreset: STARDEW_PRESET_ID },
        }).catch(() => undefined)
      }
      void runtime.pollOnce().catch(() => undefined)
      scheduleNextPoll()
    }, 1500)

    const panelCfg = configManager.get().panel
    if (panelCfg.enabled) {
      startStatusPanel(runtime, { host: panelCfg.host, port: panelCfg.port })
        .then((handle) => {
          if (disposed) {
            void handle.close()
            return
          }
          panelHandle = handle
          console.log(`[stardew-partner] 状态与配置面板：${handle.url}`)
        })
        .catch((err) => {
          console.warn(`[stardew-partner] 状态面板未能监听 ${panelCfg.host}:${panelCfg.port}：${err?.message || err}`)
        })
    }

    return () => {
      disposed = true
      clearTimeout(bootTimer)
      clearTimeout(pollTimer)
      clearInterval(flushTimer)
      if (panelHandle) void panelHandle.close()
      runtime.dispose()
    }
  })
}
