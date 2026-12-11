/**
 * OpenAI-compatible Speech-to-Text (`POST /audio/transcriptions`) client.
 * Works with SiliconFlow (SenseVoiceSmall), Zhipu (glm-asr), OpenAI (whisper-1),
 * or any local faster-whisper / whisper.cpp HTTP server. Zero external dependencies.
 */

import { encodePcm16ToWav } from './wav.mjs'

export class AsrError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AsrError'
    this.code = code
  }
}

export function resolveTranscriptionsUrl(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!clean) {
    throw new AsrError('not_configured', '尚未配置语音识别（ASR）的 Base URL，请先在状态面板中填写。')
  }
  if (/\/audio\/transcriptions$/i.test(clean)) return clean
  return `${clean}/audio/transcriptions`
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
    const endpoint = resolveTranscriptionsUrl(asrConfig?.baseUrl)
    const isZhipu = /bigmodel\.cn/i.test(endpoint)
    const form = new FormData()
    form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'utterance.wav')
    form.append('model', asrConfig?.model || (isZhipu ? 'glm-asr-2512' : 'FunAudioLLM/SenseVoiceSmall'))
    if (isZhipu) {
      form.append('stream', 'false')
    } else {
      if (asrConfig?.language) {
        form.append('language', asrConfig.language)
      }
      form.append('response_format', 'json')
    }

    const headers = {}
    if (asrConfig?.apiKey) {
      headers.Authorization = `Bearer ${asrConfig.apiKey}`
    }

    let resp
    try {
      resp = await this.fetch(endpoint, {
        method: 'POST',
        headers,
        body: form,
        signal: AbortSignal.timeout(asrConfig?.timeoutMs || 15000),
      })
    } catch (err) {
      throw new AsrError('network_error', `语音识别请求失败：${err?.message || 'timeout'}`)
    }

    const rawText = await resp.text()
    if (!resp.ok) {
      throw new AsrError('http_error', `语音识别接口返回 HTTP ${resp.status}：${rawText.slice(0, 180)}`)
    }
    try {
      const parsed = JSON.parse(rawText)
      return String(parsed?.text || '').trim()
    } catch {
      return rawText.trim()
    }
  }
}
