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
import { formatUserVocalToneHint } from './voice/asr-providers.mjs'
import { VoiceController } from './voice/voice-controller.mjs'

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

async function lookupModelInfo(llm, provider, model) {
  if (!llm || !provider || !model) return null
  if (typeof llm.getModel === 'function') {
    const direct = await llm.getModel(provider, model)
    if (direct) return direct
  }
  if (typeof llm.listModels === 'function') {
    const list = await llm.listModels(provider)
    if (Array.isArray(list)) {
      return list.find(m => m && (m.id === model || m.model === model)) || null
    }
  }
  return null
}

export async function resolveSupportedReasoningEffort(llm, provider, model, wanted = 'off') {
  if (!wanted || !llm) return null
  try {
    const info = await lookupModelInfo(llm, provider, model)
    const efforts = info?.reasoning?.efforts
    if (!Array.isArray(efforts) || efforts.length === 0) return null
    const ids = efforts.map(e => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
    if (ids.includes(wanted)) return wanted
    if (wanted === 'off' && ids.length > 0) return ids[0]
    return null
  } catch {
    return null
  }
}

function formatFinishFailure(reason) {
  if (!reason || typeof reason !== 'object') return null
  if (reason.kind === 'error' || reason.kind === 'aborted') {
    const code = reason.failure?.code || reason.kind
    const msg = reason.failure?.message || reason.message || '模型返回异常终止'
    return `${code}: ${msg}`
  }
  return null
}

async function runHostLlmText(ctx, runtime, systemPrompt, userText, modelOverride = '', { maxTokens = 160 } = {}) {
  const llm = getOptionalService(ctx, 'llm')
  if (!llm || typeof llm.stream !== 'function') return ''
  const route = parseProviderModel(modelOverride) || parseProviderModel(runtime.lastObservedModel)
  if (!route) return ''

  let text = ''
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 12000)
  try {
    const effort = await resolveSupportedReasoningEffort(llm, route.provider, route.model, 'off')
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      ...(effort ? { reasoningEffort: effort } : {}),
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

export async function runHostVisionAnalysis(ctx, { attachment, question, meta, modelSpec, maxTokens = 1024 }) {
  const llm = getOptionalService(ctx, 'llm')
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('当前 DSH 宿主未提供 llm 服务，无法调用视觉副模型。')
  }
  const route = parseProviderModel(modelSpec)
  if (!route) {
    throw new Error(`视觉副模型格式无效（需要 provider/model，当前为 "${modelSpec}"）。`)
  }
  if (!attachment) {
    throw new Error('当前宿主未提供图片附件存储，无法向视觉副模型发送截图。')
  }

  let text = ''
  let reasoningText = ''
  let finishReason = null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 35000)
  try {
    const contextHint = [
      meta?.location ? `当前地图：${meta.location}` : '',
      (meta?.game_clock_text || meta?.game_clock) ? `游戏时间：${meta.game_clock_text || meta.game_clock}` : '',
    ].filter(Boolean).join('，')
    const userPrompt = `${contextHint ? `[${contextHint}]\n` : ''}${question}`
    const effort = await resolveSupportedReasoningEffort(llm, route.provider, route.model, 'off')
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      ...(effort ? { reasoningEffort: effort } : {}),
      system: '你是《星露谷物语》游戏画面观察助手。请仔细查看截图，用简洁、客观、口语化的中文直接回答玩家的问题（聚焦布局、建筑、作物、角色附近物体、界面弹窗或数值），控制在 150 字以内，不要编造看不清的细节。',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: userPrompt },
            { type: 'image', attachment },
          ],
        },
      ],
      temperature: 0.2,
      ...(maxTokens != null ? { maxTokens } : {}),
      signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
      } else if (chunk?.type === 'text-delta' && typeof chunk.delta === 'string') {
        text += chunk.delta
      } else if (chunk?.type === 'text' && typeof chunk.text === 'string') {
        text += chunk.text
      } else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') {
        reasoningText += chunk.text
      } else if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string' && !text) {
        text += chunk.block.text
      } else if (chunk?.type === 'finish') {
        finishReason = chunk.reason || null
      }
    }
  } finally {
    clearTimeout(timer)
  }

  const failure = formatFinishFailure(finishReason)
  if (failure) {
    throw new Error(`视觉副模型 ${modelSpec} 调用失败（${failure}）。请检查 8766 面板中的视觉副模型 ID 是否与 DSH 设置中完全一致（例如 zai/glm-4.6v 而非 zai/glm-4.6-v）。`)
  }
  const clean = text.trim()
  if (clean) return clean
  if (reasoningText.trim()) {
    return `（视觉模型仅输出了思考过程，摘要如下）${reasoningText.trim().slice(0, 260)}`
  }
  return `截图已查看，但视觉模型 ${modelSpec} 未返回有效文本（finish=${finishReason?.kind || 'unknown'}）。`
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

  // Phase 4: Decoupled Vision Sidecar Analyzer (fast text main LLM + on-demand VLM!)
  runtime.visionAnalyzer = payload => runHostVisionAnalysis(ctx, payload)

  // Phase 2/3/4: Host-native Voice Controller (Full-Duplex WSS + LLM Emotions + Live Context Snapshot)
  const voiceController = new VoiceController({
    configManager,
    getContext: () => ({
      gameObservation: runtime._lastObs,
      personaStyle: configManager.get().chat?.personaStyle || 'casual',
    }),
    onUserUtterance: async (text, meta = {}) => {
      const agent = await ensureStardewAgent()
      if (!agent) return
      await syncAgentReasoningEffort(agent)
      const voiceCfg = configManager.get().voice || {}
      const prefixLines = []
      if (voiceCfg.attachLiveContext !== false) {
        const snapshot = await runtime.getQuickVoiceContextSnapshot().catch(() => '')
        if (snapshot) prefixLines.push(snapshot)
      }
      if (voiceCfg.emotion?.asrEmotionEnabled !== false) {
        const toneHint = formatUserVocalToneHint({
          emotion: meta?.userEmotion || null,
          audioEvents: meta?.userAudioEvents || [],
        })
        if (toneHint) prefixLines.push(toneHint)
      }
      const outgoing = prefixLines.length > 0 ? `${prefixLines.join('\n')}\n${text}` : text
      const msg = makeBridgeUserMessage(outgoing)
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

  /**
   * Apply configured `chat.reasoningEffort` BEFORE step preparation via `agent.model.select()`.
   * DSH (>=0.3.0) freezes `reasoningEffort` during step preparation and throws if `agent/request`
   * attempts to mutate it afterwards.
   */
  async function syncAgentReasoningEffort(agent) {
    if (!agent || !isTrackedStardew(agent)) return
    const wanted = configManager.get().chat?.reasoningEffort
    if (!wanted) return
    const modelApi = agent.model
    if (!modelApi || typeof modelApi.current !== 'function' || typeof modelApi.select !== 'function') return
    try {
      const cur = modelApi.current()
      if (!cur?.provider || !cur?.model) return
      const llmSvc = getOptionalService(ctx, 'llm')
      const resolvedEffort = await resolveSupportedReasoningEffort(llmSvc, cur.provider, cur.model, wanted)
      if (!resolvedEffort || cur.reasoningEffort === resolvedEffort) return
      modelApi.select({
        provider: cur.provider,
        model: cur.model,
        reasoningEffort: resolvedEffort,
      })
    } catch {
      // Best-effort pre-step selection; never crash session lifecycle
    }
  }

  function bindStardewAgent(agent) {
    const sid = String(agent.id)
    stardewSessionIds.add(sid)
    activeAgentId = agent.id
    runtime.activeSessionId = sid
    runtime.dshBusy = agent.status === 'running'
    injectInitialBrief(agent)
    void syncAgentReasoningEffort(agent)
  }

  // Apply configured `temperature` and `maxTokens` ONLY to `stardew-partner` sessions.
  // NOTE: Do NOT mutate `reasoningEffort` here — DSH locks model selection during step preparation
  // and requires `agent.model.select()` before step preparation instead (`syncAgentReasoningEffort`).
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
      void syncAgentReasoningEffort(agent)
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
      void syncAgentReasoningEffort(agent)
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
      const pollSec = configManager.get().game.pollSeconds
      const delayMs = pollSec === 0 ? 15000 : Math.max(5000, pollSec * 1000)
      pollTimer = setTimeout(async () => {
        try {
          if (configManager.get().game.pollSeconds === 0) {
            await runtime.pollWallRemindersOnly()
          } else {
            await runtime.pollOnce()
          }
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
      if (configManager.get().game.pollSeconds === 0) {
        void runtime.pollWallRemindersOnly().catch(() => undefined)
      } else {
        void runtime.pollOnce().catch(() => undefined)
      }
      void runtime.syncModConfig({ silent: true }).catch(() => undefined)
      scheduleNextPoll()
    }, 1500)

    const unsubConfigEffort = configManager.onChange(() => {
      if (disposed) return
      const live = resolveLiveAgent()
      if (live) void syncAgentReasoningEffort(live)
    })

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
      unsubConfigEffort?.()
      clearTimeout(bootTimer)
      clearTimeout(pollTimer)
      clearInterval(flushTimer)
      if (panelHandle) void panelHandle.close()
      clearActiveRuntime(runtime)
      runtime.dispose()
    }
  })
}
