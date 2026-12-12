/**
 * Multi-provider Speech-to-Text client delegating to the pluggable ASR provider registry.
 * Supports OpenAI-compatible (SiliconFlow / OpenAI / local Whisper), Zhipu (glm-asr-2512),
 * Alibaba DashScope, and Volcengine Doubao Flash ASR. Zero external dependencies.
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
    if (!pcmBuffer || pcmBuffer.length < 3200) {
      return ''
    }
    const wavBuffer = encodePcm16ToWav(pcmBuffer)
    return this.transcribeWav(wavBuffer, asrConfig)
  }

  async transcribeWav(wavBuffer, asrConfig) {
    const provider = getAsrProvider(asrConfig?.provider || 'openai')
    try {
      return await provider.transcribe({
        wavBuffer,
        asrConfig: asrConfig || {},
        fetchImpl: this.fetch,
      })
    } catch (err) {
      if (err instanceof AsrError) throw err
      const msg = err?.message || '语音识别失败'
      const code = msg.includes('尚未配置') ? 'not_configured' : (msg.includes('HTTP') ? 'http_error' : 'network_error')
      throw new AsrError(code, msg)
    }
  }
}
