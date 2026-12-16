/**
 * True Full-Duplex Streaming WSS TTS Session for Alibaba Cloud Bailian / DashScope (v0.6.0).
 *
 * Uses ONE WebSocket connection per assistant reply turn:
 *   - Inference WSS (`qwen-audio-3.1-tts-flash` / `cosyvoice-*`):
 *     `run-task` (PCM 24kHz + emotion `instruction`) -> incremental `continue-task` per LLM text delta
 *     -> binary PCM chunks piped IMMEDIATELY to Windows `waveOut` speaker -> `finish-task` -> `task-finished`
 *   - Realtime WSS (`qwen3-tts-flash-realtime` / `*-realtime`):
 *     `session.update` -> incremental `input_text_buffer.append` -> `response.audio.delta` PCM straight
 *     to `waveOut` speaker -> `input_text_buffer.commit` -> `response.done`
 *
 * Eliminates:
 *   - Per-sentence WebSocket handshakes
 *   - Inter-sentence prosody breaks
 *   - Temporary MP3/WAV files & PowerShell cold-start pauses!
 */

import crypto from 'node:crypto'

import { applyInlineEmotionTag, mapEmotionForProvider, resolveDashScopeModelProfile } from './emotion.mjs'
import { sanitizeSpeechText } from './wav.mjs'
import { openWebSocket } from './ws-client.mjs'

export function supportsDashScopeDuplexStream(ttsConfig = {}) {
  if (String(ttsConfig?.provider || '').toLowerCase() !== 'dashscope') return false
  if (!ttsConfig?.apiKey) return false
  const endpoint = String(ttsConfig.baseUrl || '').trim()
  if (/^https?:\/\//i.test(endpoint)) return false
  const profile = resolveDashScopeModelProfile(ttsConfig.model, endpoint)
  return profile.supportsDuplex || /^wss?:\/\//i.test(endpoint)
}

function clampSpeed(baseSpeed, delta = 0) {
  const v = (Number(baseSpeed) || 1.0) + (Number(delta) || 0)
  return Number(Math.max(0.5, Math.min(2.0, v)).toFixed(2))
}

export class DashScopeDuplexSession {
  constructor({
    ttsConfig,
    emotion = 'neutral',
    emotionEnabled = true,
    onPcmChunk,
    onLog = () => {},
    wsFactory = openWebSocket,
  }) {
    this.ttsConfig = ttsConfig || {}
    this.emotion = emotion
    this.emotionEnabled = emotionEnabled
    this.onPcmChunk = onPcmChunk
    this.onLog = onLog
    this.wsFactory = wsFactory

    this.model = String(this.ttsConfig.model || 'qwen-audio-3.1-tts-flash').trim()
    const endpoint = String(this.ttsConfig.baseUrl || '').trim()
    this.profile = resolveDashScopeModelProfile(this.model, endpoint)
    this.isRealtime = this.profile.isRealtime
    this.isQwenAudio31 = this.profile.family === 'qwen-audio-3.1'
    this.sampleRate = this.profile.sampleRate
    this.voice = String(this.ttsConfig.voice || this.profile.defaultVoice).trim()
    this._inlineTag = ''
    this._inlineTagApplied = false
    this.appliedParams = null

    this.endpoint = this.isRealtime
      ? (endpoint || 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime')
      : (endpoint || 'wss://dashscope.aliyuncs.com/api-ws/v1/inference')

    this._taskId = crypto.randomUUID()
    this._ws = null
    this._ready = false
    this._finishedInput = false
    this._aborted = false
    this._settled = false
    this._pendingText = []
    this._textAcc = ''
    this._receivedAudioBytes = 0
    this._lastServerMsg = ''
    this._abortCtrl = new AbortController()
    this._donePromise = new Promise((resolve, reject) => {
      this._resolveDone = resolve
      this._rejectDone = reject
    })
  }

  get receivedAudioBytes() {
    return this._receivedAudioBytes
  }

  async start() {
    if (this._aborted) return
    const mapped = this.emotionEnabled
      ? mapEmotionForProvider('dashscope', this.emotion, {
          intensity: this.ttsConfig.emotionIntensity,
          model: this.model,
          endpoint: this.endpoint,
          inlineTags: this.ttsConfig.emotionInlineTags !== false,
        })
      : { instructions: '', rateDelta: 0, pitch: 1.0, volume: 50, inlineTag: '' }
    const speed = clampSpeed(this.ttsConfig.speed, mapped.rateDelta)
    const pitch = Number.isFinite(mapped.pitch) ? mapped.pitch : 1.0
    const volume = Number.isFinite(mapped.volume) ? mapped.volume : 50
    const instruct = this.emotionEnabled ? (mapped.instructions || '') : ''
    this._inlineTag = this.emotionEnabled ? (mapped.inlineTag || '') : ''
    this.appliedParams = {
      family: this.profile.family,
      emotion: this.emotion,
      speed,
      pitch,
      volume,
      hasInstruction: Boolean(instruct),
      inlineTag: this._inlineTag,
    }

    const connectUrl = this.isRealtime && !this.endpoint.includes('model=')
      ? `${this.endpoint}${this.endpoint.includes('?') ? '&' : '?'}model=${encodeURIComponent(this.model)}`
      : this.endpoint

    const ws = await this.wsFactory(connectUrl, {
      headers: {
        Authorization: `Bearer ${this.ttsConfig.apiKey}`,
        ...(this.isRealtime ? {} : { 'X-DashScope-DataInspection': 'enable' }),
      },
      timeoutMs: this.ttsConfig.timeoutMs || 18000,
      signal: this._abortCtrl.signal,
    })
    if (this._aborted) {
      ws.close()
      return
    }
    this._ws = ws

    this._timer = setTimeout(() => {
      this._fail(new Error('百炼双向流式 WSS 合成超时'))
    }, Math.max(30000, (this.ttsConfig.timeoutMs || 20000) * 2))
    this._timer.unref?.()

    if (this.isRealtime) {
      this._wireRealtime(ws, { speed, pitch, volume, instruct })
    } else {
      this._wireInference(ws, { speed, pitch, volume, instruct })
    }
  }

  _wireInference(ws, { speed, pitch, volume, instruct }) {
    ws.onBinary((chunk) => {
      if (this._aborted || !chunk?.length) return
      this._receivedAudioBytes += chunk.length
      this.onPcmChunk?.(chunk)
    })
    ws.onText((raw) => {
      this._lastServerMsg = String(raw || '').slice(0, 200)
      let msg
      try { msg = JSON.parse(raw) } catch { return }
      const ev = msg?.header?.event
      if (ev === 'task-started') {
        this._ready = true
        this._flushPendingToWs()
      } else if (ev === 'task-finished') {
        this._complete()
      } else if (ev === 'task-failed') {
        this._fail(new Error(`百炼流式 WSS 失败 (${msg?.header?.error_code || 'err'})：${msg?.header?.error_message || this._lastServerMsg}`))
      }
    })
    ws.onError(err => this._fail(new Error(`百炼流式 WSS 错误：${err?.message || err}`)))
    ws.onClose((info) => {
      if (this._settled || this._aborted) return
      if (this._receivedAudioBytes > 0 && this._finishedInput) {
        this._complete()
      } else {
        const detail = [
          info?.code ? `code=${info.code}` : '',
          info?.reason ? `reason=${info.reason}` : '',
          this._lastServerMsg ? `last=${this._lastServerMsg}` : '',
        ].filter(Boolean).join(', ')
        this._fail(new Error(`百炼流式 WSS 连接提前关闭${detail ? ` (${detail})` : ''}`))
      }
    })
    ws.drainInitial?.()

    const params = {
      text_type: 'PlainText',
      voice: this.voice,
      format: 'pcm',
      sample_rate: this.sampleRate,
      volume,
      rate: speed,
      pitch,
    }
    if (instruct) params.instruction = instruct
    ws.sendText(JSON.stringify({
      header: { action: 'run-task', task_id: this._taskId, streaming: 'duplex' },
      payload: {
        task_group: 'audio',
        task: 'tts',
        function: 'SpeechSynthesizer',
        model: this.model,
        parameters: params,
        input: {},
      },
    }))
  }

  _wireRealtime(ws, { speed, pitch, volume, instruct }) {
    let sessionSent = false
    const sendSession = () => {
      if (sessionSent || this._aborted) return
      sessionSent = true
      const session = {
        voice: this.voice,
        mode: 'commit',
        language_type: 'Chinese',
        response_format: 'pcm',
        sample_rate: this.sampleRate,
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

    ws.onBinary((chunk) => {
      if (this._aborted || !chunk?.length) return
      this._receivedAudioBytes += chunk.length
      this.onPcmChunk?.(chunk)
    })
    ws.onText((raw) => {
      this._lastServerMsg = String(raw || '').slice(0, 200)
      let ev
      try { ev = JSON.parse(raw) } catch { return }
      if (ev?.type === 'session.created') {
        sendSession()
      } else if (ev?.type === 'session.updated') {
        this._ready = true
        this._flushPendingToWs()
      } else if (ev?.type === 'response.audio.delta' && typeof ev.delta === 'string' && ev.delta.length > 0) {
        const pcm = Buffer.from(ev.delta, 'base64')
        this._receivedAudioBytes += pcm.length
        this.onPcmChunk?.(pcm)
      } else if (ev?.type === 'response.done' || ev?.type === 'session.finished') {
        this._complete()
      } else if (ev?.type === 'error') {
        this._fail(new Error(`百炼 Realtime WSS 错误：${ev?.error?.message || ev?.message || this._lastServerMsg}`))
      }
    })
    ws.onError(err => this._fail(new Error(`百炼 Realtime WSS 错误：${err?.message || err}`)))
    ws.onClose((info) => {
      if (this._settled || this._aborted) return
      if (this._receivedAudioBytes > 0 && this._finishedInput) {
        this._complete()
      } else {
        const detail = [
          info?.code ? `code=${info.code}` : '',
          info?.reason ? `reason=${info.reason}` : '',
          this._lastServerMsg ? `last=${this._lastServerMsg}` : '',
        ].filter(Boolean).join(', ')
        this._fail(new Error(`百炼 Realtime WSS 连接提前关闭${detail ? ` (${detail})` : ''}`))
      }
    })
    ws.drainInitial?.()
    const fallbackTimer = setTimeout(() => {
      if (!this._settled && !this._aborted && !sessionSent) sendSession()
    }, 600)
    fallbackTimer.unref?.()
  }

  /** Feed raw incremental LLM text deltas; coalesces tiny tokens cleanly into small chunks. */
  pushText(delta) {
    if (this._aborted || this._finishedInput || !delta) return
    this._textAcc += String(delta)
    if (this._textAcc.length >= 6 || /[。！？!?\n，,；;]/u.test(this._textAcc)) {
      const clean = sanitizeSpeechText(this._textAcc, 400)
      this._textAcc = ''
      if (clean) {
        this._pendingText.push(clean)
        if (this._ready) this._flushPendingToWs()
      }
    }
  }

  /** Signal end of LLM text stream and wait for DashScope to finish pushing all audio frames. */
  finishInput() {
    if (this._aborted || this._finishedInput) return this._donePromise
    this._finishedInput = true
    if (this._textAcc) {
      const clean = sanitizeSpeechText(this._textAcc, 400)
      this._textAcc = ''
      if (clean) this._pendingText.push(clean)
    }
    if (this._ready) {
      this._flushPendingToWs()
    }
    return this._donePromise
  }

  _flushPendingToWs() {
    if (!this._ws || !this._ready || this._aborted) return
    while (this._pendingText.length > 0) {
      let piece = this._pendingText.shift()
      if (!this._inlineTagApplied && this._inlineTag && piece) {
        this._inlineTagApplied = true
        piece = applyInlineEmotionTag(piece, this._inlineTag)
      }
      if (this.isRealtime) {
        this._ws.sendText(JSON.stringify({
          event_id: crypto.randomUUID(),
          type: 'input_text_buffer.append',
          text: piece,
        }))
      } else {
        this._ws.sendText(JSON.stringify({
          header: { action: 'continue-task', task_id: this._taskId, streaming: 'duplex' },
          payload: { input: { text: piece } },
        }))
      }
    }
    if (this._finishedInput && !this._finishSent) {
      this._finishSent = true
      if (this.isRealtime) {
        this._ws.sendText(JSON.stringify({
          event_id: crypto.randomUUID(),
          type: 'input_text_buffer.commit',
        }))
      } else {
        this._ws.sendText(JSON.stringify({
          header: { action: 'finish-task', task_id: this._taskId, streaming: 'duplex' },
          payload: { input: {} },
        }))
      }
    }
  }

  abort() {
    if (this._aborted) return
    this._aborted = true
    clearTimeout(this._timer)
    this._abortCtrl.abort()
    try { this._ws?.close() } catch { /* ignore */ }
    if (!this._settled) {
      this._settled = true
      this._resolveDone({ aborted: true, bytes: this._receivedAudioBytes })
    }
  }

  _complete() {
    if (this._settled) return
    this._settled = true
    clearTimeout(this._timer)
    try { this._ws?.close() } catch { /* ignore */ }
    this._resolveDone({ aborted: false, bytes: this._receivedAudioBytes })
  }

  _fail(err) {
    if (this._settled) return
    this._settled = true
    clearTimeout(this._timer)
    try { this._ws?.close() } catch { /* ignore */ }
    this._rejectDone(err)
  }
}
