/**
 * Pluggable Multi-Vendor TTS Provider Registry (Phase 3).
 *
 * Built-in adapters (zero external dependencies):
 *   - 'edge'      : Microsoft Edge Read-Aloud Neural TTS (free, zero API key, zh-CN neural voices)
 *   - 'doubao'    : Volcengine / Doubao Speech TTS (supports both V1 /api/v1/tts & V3 /api/v3/tts/unidirectional + native emotion)
 *   - 'dashscope' : Alibaba Cloud Bailian / DashScope (Qwen-TTS multimodal-generation & CosyVoice REST)
 *   - 'openai'    : OpenAI / SiliconFlow CosyVoice2 / Zhipu glm-tts / local OpenAI-compatible /audio/speech
 *   - 'system'    : Offline OS fallback (Windows System.Speech / macOS say)
 */

import crypto from 'node:crypto'

import { EDGE_CHINESE_VOICES, synthesizeEdgeTts } from './edge-tts.mjs'
import { applyInlineEmotionTag, mapEmotionForProvider, resolveDashScopeModelProfile } from './emotion.mjs'
import { encodePcm16ToWav } from './wav.mjs'
import { openWebSocket } from './ws-client.mjs'

const registry = new Map()

export function registerTtsProvider(id, adapter) {
  registry.set(String(id).toLowerCase(), adapter)
}

export function getTtsProvider(id) {
  return registry.get(String(id || 'edge').toLowerCase()) || registry.get('edge')
}

export function listTtsProviders() {
  return [...registry.entries()].map(([id, p]) => ({
    id,
    label: p.label,
    supportsEmotion: Boolean(p.supportsEmotion),
    requiresApiKey: Boolean(p.requiresApiKey),
  }))
}

export function resolveOpenAiSpeechUrl(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!clean) throw new Error('使用 OpenAI 兼容 TTS 时必须填写 TTS Base URL')
  if (/\/audio\/speech$/i.test(clean)) return clean
  return `${clean}/audio/speech`
}

function clampSpeed(baseSpeed, delta = 0) {
  const v = (Number(baseSpeed) || 1.0) + (Number(delta) || 0)
  return Number(Math.max(0.5, Math.min(2.0, v)).toFixed(2))
}

function combineSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs || 20000)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

// 1. Microsoft Edge Neural TTS (Free, Zero-Key, High-Quality Chinese Neural Voices)
registerTtsProvider('edge', {
  label: '微软 Edge 神经语音（免费零 Key 推荐）',
  supportsEmotion: true,
  requiresApiKey: false,
  voices: EDGE_CHINESE_VOICES,
  async synthesize({ text, ttsConfig, emotion, emotionEnabled, signal }) {
    const mapped = emotionEnabled
      ? mapEmotionForProvider('edge', emotion, { intensity: ttsConfig.emotionIntensity })
      : { rateDelta: 0, pitchHz: 0 }
    const voice = ttsConfig.edgeVoice || ttsConfig.voice || 'zh-CN-XiaoxiaoNeural'
    const resolvedVoice = /Neural$/i.test(voice) ? voice : 'zh-CN-XiaoxiaoNeural'
    const audio = await synthesizeEdgeTts({
      text,
      voice: resolvedVoice,
      speed: clampSpeed(ttsConfig.speed, mapped.rateDelta),
      pitchHz: mapped.pitchHz,
      timeoutMs: ttsConfig.timeoutMs || 18000,
      signal,
    })
    return { audio, format: 'mp3', provider: 'edge' }
  },
})

// 2. Volcengine / Doubao TTS (V1 & V3 HTTP with native multi-emotion tags)
registerTtsProvider('doubao', {
  label: '火山引擎 · 豆包语音大模型（原生多情感）',
  supportsEmotion: true,
  requiresApiKey: true,
  async synthesize({ text, ttsConfig, emotion, emotionEnabled, signal, fetchImpl = fetch }) {
    const apiVersion = String(ttsConfig.doubaoApiVersion || 'v1').toLowerCase()
    const voiceType = ttsConfig.voice || 'zh_female_shuangkuaisisi_moon_bigtts'
    const format = ttsConfig.format === 'wav' ? 'wav' : 'mp3'
    const mapped = emotionEnabled
      ? mapEmotionForProvider('doubao', emotion, { intensity: ttsConfig.emotionIntensity })
      : { emotion: null, emotion_scale: null, rateDelta: 0 }
    const speedRatio = clampSpeed(ttsConfig.speed, mapped.rateDelta)

    if (apiVersion === 'v3') {
      const endpoint = (ttsConfig.baseUrl || '').trim() || 'https://openspeech.bytedance.com/api/v3/tts/unidirectional'
      const headers = { 'Content-Type': 'application/json' }
      if (ttsConfig.appId) headers['X-Api-App-Id'] = ttsConfig.appId
      if (ttsConfig.apiKey) {
        headers['X-Api-Access-Key'] = ttsConfig.apiKey
        if (!ttsConfig.appId) headers['X-Api-Key'] = ttsConfig.apiKey
      }
      headers['X-Api-Resource-Id'] = ttsConfig.resourceId || ttsConfig.cluster || 'seed-tts-2.0'
      headers['X-Api-Request-Id'] = crypto.randomUUID()

      const audioParams = {
        format,
        sample_rate: 24000,
        speech_rate: Math.max(-50, Math.min(100, Math.round((speedRatio - 1.0) * 100))),
      }
      if (emotionEnabled && mapped.emotion && mapped.emotion !== 'neutral') {
        audioParams.emotion = mapped.emotion
        audioParams.emotion_scale = mapped.emotion_scale
      }
      const body = {
        user: { uid: 'stardew-partner' },
        req_params: {
          text,
          speaker: voiceType,
          audio_params: audioParams,
        },
      }
      const resp = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: combineSignal(signal, ttsConfig.timeoutMs || 20000),
      })
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '')
        throw new Error(`豆包 TTS V3 返回 HTTP ${resp.status}：${errText.slice(0, 180)}`)
      }
      const ctype = (resp.headers.get('content-type') || '').toLowerCase()
      if (ctype.includes('audio/')) {
        return { audio: Buffer.from(await resp.arrayBuffer()), format, provider: 'doubao' }
      }
      // V3 unidirectional HTTP returns newline-delimited JSON chunks with base64 `data`
      const rawText = await resp.text()
      const chunks = []
      for (const line of rawText.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const obj = JSON.parse(trimmed)
          if (obj?.code && obj.code !== 0 && obj.code !== 20000000 && obj.code !== 3000) {
            throw new Error(`豆包 TTS V3 错误 (${obj.code})：${obj.message || ''}`)
          }
          if (typeof obj?.data === 'string' && obj.data.length > 0) {
            chunks.push(Buffer.from(obj.data, 'base64'))
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('豆包 TTS V3 错误')) throw err
        }
      }
      if (chunks.length === 0) {
        throw new Error(`豆包 TTS V3 未返回音频数据：${rawText.slice(0, 180)}`)
      }
      return { audio: Buffer.concat(chunks), format, provider: 'doubao' }
    }

    // Default: Doubao V1 HTTP API (`https://openspeech.bytedance.com/api/v1/tts`)
    if (!ttsConfig.appId || !ttsConfig.apiKey) {
      throw new Error('豆包 TTS V1 需要填写 AppID 与 Access Token（API Key）')
    }
    const endpoint = (ttsConfig.baseUrl || '').trim() || 'https://openspeech.bytedance.com/api/v1/tts'
    const audioBlock = {
      voice_type: voiceType,
      encoding: format,
      speed_ratio: speedRatio,
      volume_ratio: 1.0,
      pitch_ratio: 1.0,
    }
    if (emotionEnabled && mapped.emotion && mapped.emotion !== 'neutral') {
      audioBlock.emotion = mapped.emotion
      audioBlock.emotion_scale = mapped.emotion_scale
    }
    const payload = {
      app: {
        appid: ttsConfig.appId,
        token: ttsConfig.apiKey,
        cluster: ttsConfig.cluster || 'volcano_tts',
      },
      user: { uid: 'stardew-partner' },
      audio: audioBlock,
      request: {
        reqid: crypto.randomUUID(),
        text,
        text_type: 'plain',
        operation: 'query',
      },
    }
    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer;${ttsConfig.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: combineSignal(signal, ttsConfig.timeoutMs || 20000),
    })
    const raw = await resp.text()
    if (!resp.ok) {
      throw new Error(`豆包 TTS V1 返回 HTTP ${resp.status}：${raw.slice(0, 180)}`)
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`豆包 TTS V1 返回非 JSON：${raw.slice(0, 140)}`)
    }
    if (parsed.code !== 3000 || !parsed.data) {
      throw new Error(`豆包 TTS V1 失败 (${parsed.code})：${parsed.message || '未知错误'}`)
    }
    return { audio: Buffer.from(parsed.data, 'base64'), format, provider: 'doubao' }
  },
})

// 3. Alibaba Cloud Bailian / DashScope TTS
//    - Qwen-Audio 3.1 (`qwen-audio-3.1-tts-flash`) & CosyVoice (`cosyvoice-v2` / `cosyvoice-v3-*`):
//      official Inference WSS (`wss://dashscope.aliyuncs.com/api-ws/v1/inference`, run-task -> continue-task -> finish-task)
//    - Realtime (`qwen3-tts-flash-realtime` / `qwen-tts-realtime`):
//      official Realtime WSS (`wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=...`)
//    - Qwen3-TTS (`qwen3-tts-flash` / `qwen-tts`):
//      official HTTP REST (`https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation`)
async function synthesizeDashScopeInferenceWss({
  endpoint,
  apiKey,
  model,
  voice,
  format,
  sampleRate,
  speed,
  pitch = 1.0,
  volume = 50,
  text,
  instruct,
  timeoutMs,
  signal,
  wsFactory = openWebSocket,
}) {
  const ws = await wsFactory(endpoint, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'X-DashScope-DataInspection': 'enable',
    },
    timeoutMs: timeoutMs || 18000,
    signal,
  })
  return new Promise((resolve, reject) => {
    const taskId = crypto.randomUUID()
    const audioChunks = []
    let lastServerMsg = ''
    let settled = false
    const finish = (err, buf) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      ws.close()
      if (err) reject(err)
      else resolve(buf)
    }
    const onAbort = () => finish(new DOMException('Aborted', 'AbortError'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => finish(new Error('阿里云百炼 Inference WSS 合成超时')), timeoutMs || 20000)

    ws.onBinary(chunk => {
      if (chunk?.length) audioChunks.push(chunk)
    })
    ws.onText(raw => {
      lastServerMsg = String(raw || '').slice(0, 200)
      let msg
      try { msg = JSON.parse(raw) } catch { return }
      const ev = msg?.header?.event
      if (ev === 'task-started') {
        ws.sendText(JSON.stringify({
          header: { action: 'continue-task', task_id: taskId, streaming: 'duplex' },
          payload: { input: { text } },
        }))
        ws.sendText(JSON.stringify({
          header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
          payload: { input: {} },
        }))
      } else if (ev === 'task-finished') {
        if (audioChunks.length > 0) finish(null, Buffer.concat(audioChunks))
        else finish(new Error('阿里云百炼 WSS 完成但未返回音频数据'))
      } else if (ev === 'task-failed') {
        finish(new Error(`阿里云百炼 WSS 失败 (${msg?.header?.error_code || 'err'})：${msg?.header?.error_message || lastServerMsg}`))
      }
    })
    ws.onError(err => finish(new Error(`阿里云百炼 WSS 错误：${err?.message || err}`)))
    ws.onClose((info) => {
      if (!settled) {
        if (audioChunks.length > 0) finish(null, Buffer.concat(audioChunks))
        else {
          const detail = [
            info?.code ? `code=${info.code}` : '',
            info?.reason ? `reason=${info.reason}` : '',
            lastServerMsg ? `last=${lastServerMsg}` : '',
          ].filter(Boolean).join(', ')
          finish(new Error(`阿里云百炼 WSS 连接提前关闭${detail ? ` (${detail})` : ''}`))
        }
      }
    })
    ws.drainInitial?.()

    const params = {
      text_type: 'PlainText',
      voice,
      format,
      sample_rate: sampleRate || 24000,
      volume,
      rate: speed,
      pitch,
    }
    if (instruct) params.instruction = instruct

    ws.sendText(JSON.stringify({
      header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
      payload: {
        task_group: 'audio',
        task: 'tts',
        function: 'SpeechSynthesizer',
        model,
        parameters: params,
        input: {},
      },
    }))
  })
}

// 3b. DashScope Realtime WSS (`wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=...`)
//     Used by `qwen-audio-3.1-tts-flash`, `qwen3-tts-flash-realtime`, `qwen-tts-realtime`, etc.
async function synthesizeDashScopeRealtimeWss({
  endpoint,
  apiKey,
  model,
  voice,
  speed,
  pitch = 1.0,
  volume = 50,
  text,
  instruct,
  timeoutMs,
  signal,
  wsFactory = openWebSocket,
}) {
  const url = endpoint.includes('model=')
    ? endpoint
    : `${endpoint}${endpoint.includes('?') ? '&' : '?'}model=${encodeURIComponent(model)}`
  const ws = await wsFactory(url, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    timeoutMs: timeoutMs || 18000,
    signal,
  })

  return new Promise((resolve, reject) => {
    const sampleRate = 24000
    const pcmChunks = []
    let lastServerMsg = ''
    let settled = false
    let sessionSent = false
    let textSent = false

    const finish = (err, wavBuf) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      ws.close()
      if (err) reject(err)
      else resolve(wavBuf)
    }
    const onAbort = () => finish(new DOMException('Aborted', 'AbortError'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => finish(new Error('阿里云百炼 Realtime WSS 合成超时')), timeoutMs || 20000)

    const sendSessionUpdate = () => {
      if (sessionSent) return
      sessionSent = true
      const session = {
        voice,
        mode: 'commit',
        language_type: 'Chinese',
        response_format: 'pcm',
        sample_rate: sampleRate,
        speech_rate: speed,
        volume,
        pitch_rate: pitch,
      }
      if (instruct) session.instructions = instruct
      ws.sendText(JSON.stringify({
        event_id: crypto.randomUUID(),
        type: 'session.update',
        session,
      }))
    }

    const sendTextCommit = () => {
      if (textSent) return
      textSent = true
      ws.sendText(JSON.stringify({
        event_id: crypto.randomUUID(),
        type: 'input_text_buffer.append',
        text,
      }))
      ws.sendText(JSON.stringify({
        event_id: crypto.randomUUID(),
        type: 'input_text_buffer.commit',
      }))
    }

    ws.onText((raw) => {
      lastServerMsg = String(raw || '').slice(0, 200)
      let ev
      try { ev = JSON.parse(raw) } catch { return }
      const type = ev?.type
      if (type === 'session.created') {
        sendSessionUpdate()
      } else if (type === 'session.updated') {
        sendTextCommit()
      } else if (type === 'response.audio.delta' && typeof ev.delta === 'string' && ev.delta.length > 0) {
        pcmChunks.push(Buffer.from(ev.delta, 'base64'))
      } else if (type === 'response.done' || type === 'session.finished') {
        if (pcmChunks.length > 0) {
          const wav = encodePcm16ToWav(Buffer.concat(pcmChunks), sampleRate, 1)
          finish(null, wav)
        } else {
          finish(new Error('阿里云百炼 Realtime WSS 完成但未返回音频数据'))
        }
      } else if (type === 'error') {
        finish(new Error(`阿里云百炼 Realtime WSS 错误：${ev?.error?.message || ev?.message || JSON.stringify(ev).slice(0, 140)}`))
      }
    })
    ws.onBinary((chunk) => {
      if (chunk?.length) pcmChunks.push(chunk)
    })
    ws.onError(err => finish(new Error(`阿里云百炼 Realtime WSS 连接错误：${err?.message || err}`)))
    ws.onClose((info) => {
      if (!settled) {
        if (pcmChunks.length > 0) {
          finish(null, encodePcm16ToWav(Buffer.concat(pcmChunks), sampleRate, 1))
        } else {
          const detail = [
            info?.code ? `code=${info.code}` : '',
            info?.reason ? `reason=${info.reason}` : '',
            lastServerMsg ? `last=${lastServerMsg}` : '',
          ].filter(Boolean).join(', ')
          finish(new Error(`阿里云百炼 Realtime WSS 连接提前关闭${detail ? ` (${detail})` : ''}`))
        }
      }
    })
    ws.drainInitial?.()
    // Fallback kick if server does not emit session.created within 600ms
    setTimeout(() => {
      if (!settled && !sessionSent) sendSessionUpdate()
    }, 600)
  })
}

registerTtsProvider('dashscope', {
  label: '阿里云百炼 · DashScope（Realtime WSS / CosyVoice WSS / HTTP）',
  supportsEmotion: true,
  requiresApiKey: true,
  async synthesize({ text, ttsConfig, emotion, emotionEnabled, signal, fetchImpl = fetch, wsFactory = openWebSocket }) {
    if (!ttsConfig.apiKey) {
      throw new Error('阿里云百炼 TTS 需要填写 DashScope API Key')
    }
    const model = (ttsConfig.model || 'qwen-audio-3.1-tts-flash').trim()
    const endpoint = (ttsConfig.baseUrl || '').trim()
    const profile = resolveDashScopeModelProfile(model, endpoint)
    const voice = (ttsConfig.voice || profile.defaultVoice).trim()
    const mapped = emotionEnabled
      ? mapEmotionForProvider('dashscope', emotion, {
          intensity: ttsConfig.emotionIntensity,
          model,
          endpoint,
          inlineTags: ttsConfig.emotionInlineTags !== false,
        })
      : { instructions: '', rateDelta: 0, pitch: 1.0, volume: 50, inlineTag: '' }
    const speed = clampSpeed(ttsConfig.speed, mapped.rateDelta)
    const pitch = Number.isFinite(mapped.pitch) ? mapped.pitch : 1.0
    const volume = Number.isFinite(mapped.volume) ? mapped.volume : 50
    const instruct = emotionEnabled ? (mapped.instructions || '') : ''
    const inlineTag = emotionEnabled ? (mapped.inlineTag || '') : ''
    const speechText = inlineTag ? applyInlineEmotionTag(text, inlineTag) : text
    const appliedParams = {
      family: profile.family,
      emotion,
      speed,
      pitch,
      volume,
      hasInstruction: Boolean(instruct),
      inlineTag,
    }
    let format = ttsConfig.format === 'wav' ? 'wav' : 'mp3'

    // Route 1: DashScope Realtime WSS (`qwen3-tts-flash-realtime`, `qwen-tts-realtime`)
    if (profile.isRealtime && !/^https?:\/\//i.test(endpoint)) {
      const wsUrl = endpoint || 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime'
      const audio = await synthesizeDashScopeRealtimeWss({
        endpoint: wsUrl,
        apiKey: ttsConfig.apiKey,
        model,
        voice,
        speed,
        pitch,
        volume,
        text: speechText,
        instruct,
        timeoutMs: ttsConfig.timeoutMs || 20000,
        signal,
        wsFactory,
      })
      return { audio, format: 'wav', provider: 'dashscope', appliedParams }
    }

    // Route 2: DashScope Inference WSS (`qwen-audio-3.1-tts-flash` & `cosyvoice-*`)
    if (profile.isInferenceWss && !/^https?:\/\//i.test(endpoint)) {
      const wsUrl = endpoint || 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
      const audio = await synthesizeDashScopeInferenceWss({
        endpoint: wsUrl,
        apiKey: ttsConfig.apiKey,
        model,
        voice,
        format,
        sampleRate: profile.sampleRate,
        speed,
        pitch,
        volume,
        text: speechText,
        instruct,
        timeoutMs: ttsConfig.timeoutMs || 20000,
        signal,
        wsFactory,
      })
      return { audio, format, provider: 'dashscope', appliedParams }
    }

    // Route 3: HTTP REST (Qwen3-TTS multimodal-generation OR explicit Workspace SpeechSynthesizer URL)
    const sig = combineSignal(signal, ttsConfig.timeoutMs || 20000)
    let httpEndpoint = endpoint
    let body
    if (profile.isInferenceWss) {
      body = {
        model,
        input: { text: speechText },
        voice,
        format,
        sample_rate: profile.sampleRate,
        rate: speed,
        pitch,
        volume,
      }
      if (instruct) body.instruct = instruct
    } else {
      if (!httpEndpoint) {
        httpEndpoint = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
      } else if (!/\/generation$/i.test(httpEndpoint)) {
        httpEndpoint = `${httpEndpoint.replace(/\/+$/, '')}/services/aigc/multimodal-generation/generation`
      }
      format = 'wav'
      body = {
        model,
        input: {
          text: speechText,
          voice,
          language_type: 'Chinese',
        },
      }
      if (instruct) {
        body.input.instructions = instruct
      }
    }

    const resp = await fetchImpl(httpEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ttsConfig.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: sig,
    })
    const raw = await resp.text()
    if (!resp.ok) {
      throw new Error(`阿里云百炼 TTS 返回 HTTP ${resp.status}：${raw.slice(0, 180)}`)
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`阿里云百炼 TTS 返回非 JSON：${raw.slice(0, 140)}`)
    }
    const audioInfo = parsed?.output?.audio
    if (audioInfo?.data) {
      return { audio: Buffer.from(audioInfo.data, 'base64'), format, provider: 'dashscope', appliedParams }
    }
    if (audioInfo?.url) {
      const dl = await fetchImpl(audioInfo.url, { signal: sig })
      if (!dl.ok) throw new Error(`下载百炼合成音频失败 (HTTP ${dl.status})`)
      const urlFmt = /\.mp3(\?|$)/i.test(audioInfo.url) ? 'mp3' : (/\.wav(\?|$)/i.test(audioInfo.url) ? 'wav' : format)
      return { audio: Buffer.from(await dl.arrayBuffer()), format: urlFmt, provider: 'dashscope', appliedParams }
    }
    throw new Error(`阿里云百炼 TTS 未返回音频：${raw.slice(0, 180)}`)
  },
})

// 4. OpenAI-Compatible TTS (OpenAI gpt-4o-mini-tts / SiliconFlow CosyVoice2 / Zhipu glm-tts / Local Fish-Speech)
registerTtsProvider('openai', {
  label: 'OpenAI 兼容（OpenAI / 硅基流动 / 智谱 / 本地）',
  supportsEmotion: true,
  requiresApiKey: false,
  async synthesize({ text, ttsConfig, emotion, emotionEnabled, signal, fetchImpl = fetch }) {
    const endpoint = resolveOpenAiSpeechUrl(ttsConfig.baseUrl)
    const isZhipu = /bigmodel\.cn/i.test(endpoint)
    const format = (isZhipu || ttsConfig.format === 'wav') ? 'wav' : 'mp3'
    const mapped = emotionEnabled
      ? mapEmotionForProvider('openai', emotion, { intensity: ttsConfig.emotionIntensity })
      : { instructions: '', rateDelta: 0 }
    const model = ttsConfig.model || 'FunAudioLLM/CosyVoice2-0.5B'
    const headers = { 'Content-Type': 'application/json' }
    if (ttsConfig.apiKey) headers.Authorization = `Bearer ${ttsConfig.apiKey}`

    const payload = {
      model,
      input: text,
      voice: ttsConfig.voice || 'FunAudioLLM/CosyVoice2-0.5B:alex',
      response_format: format,
      speed: clampSpeed(ttsConfig.speed, mapped.rateDelta),
    }
    // Pass natural-language `instructions` to models that support it (gpt-4o-mini-tts / instruct models)
    if (emotionEnabled && mapped.instructions && (/gpt-4o-mini-tts|instruct/i.test(model) || ttsConfig.sendInstructions)) {
      payload.instructions = mapped.instructions
    }

    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: combineSignal(signal, ttsConfig.timeoutMs || 20000),
    })
    if (!resp.ok) {
      const body = await resp.text().catch(() => '')
      throw new Error(`TTS 接口返回 HTTP ${resp.status}：${body.slice(0, 180)}`)
    }
    return { audio: Buffer.from(await resp.arrayBuffer()), format, provider: 'openai' }
  },
})

// 5. Offline OS System Fallback
registerTtsProvider('system', {
  label: '系统自带语音（离线兜底）',
  supportsEmotion: false,
  requiresApiKey: false,
  isSystem: true,
})
