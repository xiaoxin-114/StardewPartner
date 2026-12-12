/**
 * Host-level DeepSeek Harness (`dsh`) Cordis plugin for StardewPartner (Phase 2).
 * Owns:
 *   - Shared SQLite store, StarDojo observer loop, status/config HTTP panel
 *   - `stardew-partner`-scoped temperature/maxTokens injection
 *   - Host-native voice controller (Wake Word + Global Keyboard/Gamepad PTT + Follow-up + TTS playback)
 *   - Asynchronous background memory extractor for implicit preferences
 */

import path from 'node:path'

import { StardewRuntime, makeBridgeUserMessage } from './companion-loop.mjs'
import { ConfigManager } from './config.mjs'
import { GameSource } from './game-source.mjs'
import { MemoryExtractor } from './memory-extractor.mjs'
import { clearActiveRuntime, setActiveRuntime } from './runtime-registry.mjs'
import { startStatusPanel } from './status-panel.mjs'
import { Store } from './store.mjs'
import { VoiceController } from './voice/voice-controller.mjs'
import { WikiSource } from './wiki-source.mjs'

export const name = 'stardew-partner'
export const inject = ['agents']
export const STARDEW_PRESET_ID = 'stardew-partner'

/**
 * Safely read an optional Cordis service (`agentPresets`, `llm`, etc.) without
 * triggering Cordis's strict `cannot get property "..." without inject` Proxy error,
 * while remaining compatible with plain-object unit test contexts.
 */
function getOptionalService(ctx, serviceName) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    return ctx.get(serviceName)
  }
  return ctx[serviceName]
}

export function getAgentPreset(agent, ctx = null) {
  const agentPresets = getOptionalService(ctx, 'agentPresets')
  if (agent?.session && agentPresets && typeof agentPresets.presetForSession === 'function') {
    try {
      const livePreset = agentPresets.presetForSession(agent.session)
      if (livePreset) return livePreset
    } catch {
      // fall back to static session header/meta below
    }
  }
  return (
    agent?.session?.header?.agentPreset
    ?? agent?.session?.meta?.agentPreset
    ?? agent?.meta?.agentPreset
    ?? null
  )
}

export function isStardewAgent(agent, ctx = null) {
  return getAgentPreset(agent, ctx) === STARDEW_PRESET_ID
}

function parseProviderModel(spec) {
  if (!spec || typeof spec !== 'string') return null
  const idx = spec.indexOf('/')
  if (idx <= 0 || idx >= spec.length - 1) return null
  return { provider: spec.slice(0, idx).trim(), model: spec.slice(idx + 1).trim() }
}

async function runHostLlmText(ctx, runtime, systemPrompt, userText, modelOverride = '', { maxTokens = 160 } = {}) {
  const llm = getOptionalService(ctx, 'llm')
  if (!llm || typeof llm.stream !== 'function') return ''
  const route = parseProviderModel(modelOverride) || parseProviderModel(runtime.lastObservedModel)
  if (!route) return ''

  let text = ''
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)
  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      system: systemPrompt,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: userText }],
        },
      ],
      temperature: 0,
      maxTokens,
      signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
      } else if (chunk?.type === 'text-delta' && typeof chunk.delta === 'string') {
        text += chunk.delta
      } else if (chunk?.type === 'text' && typeof chunk.text === 'string') {
        text += chunk.text
      }
    }
  } finally {
    clearTimeout(timer)
  }
  return text.trim()
}

async function runLlmJudge(ctx, runtime, candidate, judgePrompt) {
  const cfg = runtime.configManager.get()
  try {
    const raw = await runHostLlmText(
      ctx, runtime, judgePrompt, JSON.stringify(candidate), cfg.proactive.judgeModel, { maxTokens: 64 },
    )
    const match = /\{[\s\S]*\}/.exec(raw)
    if (!match) return false
    return JSON.parse(match[0])?.should_start === true
  } catch {
    return false
  }
}

function extractUserText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('\n')
    .trim()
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
  const stardewSessionIds = new Set()
  const briefedAgents = new Set()
  const pluginMessageIds = new Set()
  const lastUserTextByAgent = new Map()
  const streamBuffers = new Map() // key `${agentId}:${attemptId}` -> { text, hasToolCall }

  function isTrackedStardew(agent) {
    if (!agent) return false
    if (stardewSessionIds.has(String(agent.id))) return true
    if (isStardewAgent(agent, ctx)) {
      stardewSessionIds.add(String(agent.id))
      return true
    }
    return false
  }

  function resolveLiveAgent() {
    if (activeAgentId) {
      const live = ctx.agents.get(activeAgentId)
      if (live && isTrackedStardew(live)) return live
    }
    const all = ctx.agents.list().filter(a => isTrackedStardew(a))
    if (all.length > 0) {
      const chosen = all[all.length - 1]
      activeAgentId = chosen.id
      runtime.activeSessionId = String(chosen.id)
      return chosen
    }
    return null
  }

  async function ensureStardewAgent() {
    const existing = resolveLiveAgent()
    if (existing) return existing
    try {
      const created = await ctx.agents.create({ meta: { agentPreset: STARDEW_PRESET_ID } })
      if (created) bindStardewAgent(created)
      return created
    } catch {
      return null
    }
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

  // Phase 2: Async background preference extractor
  const memoryExtractor = new MemoryExtractor({
    configManager,
    runtime,
    llmRunner: (sys, user, modelOverride) =>
      runHostLlmText(ctx, runtime, sys, user, modelOverride, { maxTokens: 160 }),
  })
  runtime.memoryExtractor = memoryExtractor

  // Phase 2/3: Host-native Voice Controller (Multi-Vendor ASR/TTS + Dynamic Emotion + Streaming Sentence Playback)
  const voiceController = new VoiceController({
    configManager,
    getContext: () => ({
      gameObservation: runtime._lastObs,
      personaStyle: configManager.get().chat?.personaStyle || 'casual',
    }),
    onUserUtterance: async (text) => {
      const agent = await ensureStardewAgent()
      if (!agent) return
      const msg = makeBridgeUserMessage(text)
      lastUserTextByAgent.set(String(agent.id), text)
      runtime.lastUserActivityMs = Date.now()
      agent.followup(msg)
    },
  })
  runtime.voiceController = voiceController

  setActiveRuntime(runtime)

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

  function bindStardewAgent(agent) {
    const sid = String(agent.id)
    stardewSessionIds.add(sid)
    activeAgentId = agent.id
    runtime.activeSessionId = sid
    runtime.dshBusy = agent.status === 'running'
    injectInitialBrief(agent)
  }

  // Apply configured `temperature` (and optional `maxTokens`) ONLY to `stardew-partner` sessions.
  ctx.on('agent/request', async ({ agent }, next) => {
    const base = await next()
    if (!base || typeof base !== 'object') return base
    if (!isTrackedStardew(agent)) {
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

  // Capture assistant replies on `stardew-partner` sessions for streaming TTS playback & async memory extraction.
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (!isTrackedStardew(agent) || !frame) return
    const key = `${agent.id}:${frame.attemptId}`
    if (frame.type === 'start') {
      streamBuffers.set(key, { text: '', hasToolCall: false })
      voiceController.beginStreamTurn(key, { sourceKind: 'reply' })
      return
    }
    if (frame.type === 'chunk') {
      const buf = streamBuffers.get(key) || { text: '', hasToolCall: false }
      const ch = frame.chunk
      if (ch?.type === 'text-delta' && typeof ch.text === 'string') {
        buf.text += ch.text
        if (!buf.hasToolCall) {
          voiceController.pushStreamDelta(key, ch.text)
        }
      } else if (ch?.type === 'tool-call-delta') {
        buf.hasToolCall = true
        voiceController.cancelStreamTurn(key)
      } else if (ch?.type === 'block-end' && ch.block?.type === 'tool-call') {
        buf.hasToolCall = true
        voiceController.cancelStreamTurn(key)
      }
      streamBuffers.set(key, buf)
      return
    }
    if (frame.type === 'end') {
      const buf = streamBuffers.get(key)
      streamBuffers.delete(key)
      const finalText = (buf?.text || '').trim()
      const hasToolCall = Boolean(buf?.hasToolCall)
      void voiceController.endStreamTurn(key, {
        hasToolCall,
        fullText: finalText,
        openFollowUp: true,
        sourceKind: 'reply',
      })
      if (finalText && !hasToolCall) {
        const lastUser = lastUserTextByAgent.get(String(agent.id)) || ''
        if (lastUser) {
          memoryExtractor.enqueue(lastUser, finalText)
        }
      }
    }
  })

  // Track preset switches on blank sessions (e.g. DSH Desktop dropdown switching standard -> stardew-partner).
  ctx.on('agent-preset/selected', (sessionId, presetId) => {
    const sid = String(sessionId)
    if (presetId === STARDEW_PRESET_ID) {
      stardewSessionIds.add(sid)
      const agent = ctx.agents.get(sessionId)
      if (agent) {
        bindStardewAgent(agent)
      } else {
        activeAgentId = sessionId
        runtime.activeSessionId = sid
      }
    } else {
      stardewSessionIds.delete(sid)
      briefedAgents.delete(sid)
      if (String(activeAgentId) === sid) {
        activeAgentId = null
        runtime.activeSessionId = null
        runtime.dshBusy = false
      }
    }
  })

  // Track lifecycle and user activity ONLY for `stardew-partner` sessions.
  ctx.on('agent/created', ({ agent }) => {
    if (!isTrackedStardew(agent)) return
    bindStardewAgent(agent)
  })

  ctx.on('agent/status', ({ agent }) => {
    if (!isTrackedStardew(agent)) return
    activeAgentId = agent.id
    runtime.activeSessionId = String(agent.id)
    runtime.dshBusy = agent.status === 'running'
    if (agent.status === 'idle') {
      void runtime.flushPendingEvents()
    }
  })

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!isTrackedStardew(agent)) return
    activeAgentId = agent.id
    runtime.activeSessionId = String(agent.id)
    if (message?.id && !pluginMessageIds.has(message.id) && message?.source?.kind === 'user') {
      runtime.lastUserActivityMs = Date.now()
      const text = extractUserText(message)
      if (text) lastUserTextByAgent.set(String(agent.id), text)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const sid = String(agent.id)
    stardewSessionIds.delete(sid)
    briefedAgents.delete(sid)
    lastUserTextByAgent.delete(sid)
    if (String(activeAgentId) === sid) {
      activeAgentId = null
      runtime.activeSessionId = null
      runtime.dshBusy = false
    }
  })

  // Background observer loop + voice controller + optional status/config HTTP panel.
  ctx.effect(() => {
    let disposed = false
    let pollTimer = null
    let panelHandle = null

    for (const agent of ctx.agents.list()) {
      if (isTrackedStardew(agent)) {
        bindStardewAgent(agent)
      }
    }

    voiceController.start()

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
      if (process.env.STARDEW_AUTO_CREATE_SESSION === '1' && ctx.agents.list().filter(a => isTrackedStardew(a)).length === 0) {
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
      clearActiveRuntime(runtime)
      runtime.dispose()
    }
  })
}
