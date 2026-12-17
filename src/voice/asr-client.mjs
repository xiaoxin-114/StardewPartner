/**
 * Multi-provider Speech-to-Text client delegating to the pluggable ASR provider registry.
 * Supports OpenAI-compatible (SiliconFlow / SenseVoiceSmall / OpenAI / local Whisper),
 * Zhipu (glm-asr-2512), Alibaba DashScope Qwen3-ASR (with emotion annotations), and
 * Volcengine Doubao Flash ASR. Zero external dependencies.
 */

import { getAsrProvider, resolveTranscriptionsUrl } from './asr-providers.mjs'
import { encodePcm16ToWav } from './wav.mjs'

export { resolveTranscriptionsUrl }

export class AsrError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AsrError'
    this.code = code
  }
}

export class AsrClient {
  constructor({ fetchImpl = fetch } = {}) {
    this.fetch = fetchImpl
  }

  async transcribePcm16(pcmBuffer, asrConfig) {
    const res = await this.transcribePcm16Detailed(pcmBuffer, asrConfig)
    return res.text
  }

  async transcribePcm16Detailed(pcmBuffer, asrConfig) {
    if (!pcmBuffer || pcmBuffer.length < 3200) {
      return { text: '', emotion: null, audioEvents: [], language: null }
    }
    const wavBuffer = encodePcm16ToWav(pcmBuffer)
    return this.transcribeWavDetailed(wavBuffer, asrConfig)
  }

  async transcribeWav(wavBuffer, asrConfig) {
    const res = await this.transcribeWavDetailed(wavBuffer, asrConfig)
    return res.text
  }

  async transcribeWavDetailed(wavBuffer, asrConfig) {
    const provider = getAsrProvider(asrConfig?.provider || 'openai')
    try {
      if (typeof provider.transcribeDetailed === 'function') {
        const res = await provider.transcribeDetailed({
          wavBuffer,
          asrConfig: asrConfig || {},
          fetchImpl: this.fetch,
        })
        if (typeof res === 'string') {
          return { text: res, emotion: null, audioEvents: [], language: null }
        }
        return {
          text: String(res?.text || '').trim(),
          emotion: res?.emotion || null,
          audioEvents: Array.isArray(res?.audioEvents) ? res.audioEvents : [],
          language: res?.language || null,
          ...(res?.rawDebug ? { rawDebug: res.rawDebug } : {}),
        }
      }
      const text = await provider.transcribe({
        wavBuffer,
        asrConfig: asrConfig || {},
        fetchImpl: this.fetch,
      })
      return { text: String(text || '').trim(), emotion: null, audioEvents: [], language: null }
    } catch (err) {
      if (err instanceof AsrError) throw err
      const msg = err?.message || '语音识别失败'
      const code = msg.includes('尚未配置') ? 'not_configured' : (msg.includes('HTTP') ? 'http_error' : 'network_error')
      throw new AsrError(code, msg)
    }
  }
}
