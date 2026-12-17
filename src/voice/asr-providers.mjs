/**
 * Pluggable Multi-Vendor ASR Provider Registry (Phase 3 + v0.8.0 Vocal Emotion Parsing).
 *
 * Built-in adapters (zero external dependencies):
 *   - 'openai'    : Standard OpenAI Whisper multipart `/audio/transcriptions` (OpenAI / SiliconFlow / SenseVoiceSmall / local Whisper)
 *   - 'zhipu'     : Zhipu BigModel `glm-asr-2512` (`stream=false`, no `response_format`)
 *   - 'dashscope' : Alibaba Cloud Bailian Qwen3-ASR-Flash (`annotations[].emotion` + `language`)
 *   - 'doubao'    : Volcengine Doubao Flash ASR HTTP (`openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash`)
 */

import crypto from 'node:crypto'

const registry = new Map()

export const ASR_EMOTION_LABELS = Object.freeze({
  neutral: '平静',
  happy: '开心',
  sad: '低落/难过',
  angry: '生气/急躁',
  surprised: '惊讶',
  fearful: '紧张/慌张',
  disgusted: '嫌弃/无奈',
})

export const ASR_EVENT_LABELS = Object.freeze({
  laughter: '笑声',
  sigh: '叹气',
  cry: '哽咽',
})

const VALID_ASR_EMOTIONS = new Set(Object.keys(ASR_EMOTION_LABELS))
const SENSEVOICE_TAG_RE = /<\|([^|>]+)\|>/g

/**
 * Parse & strip SenseVoiceSmall inline tags such as `<|zh|><|HAPPY|><|LAUGHTER|><|woitn|>太棒啦`.
 * Returns clean human text alongside normalized emotion and paralinguistic audio events.
 */
export function parseSenseVoiceTags(rawText) {
  const src = String(rawText || '')
  let emotion = null
  let language = null
  const audioEvents = []
  const cleaned = src.replace(SENSEVOICE_TAG_RE, (_full, inner) => {
    const token = String(inner || '').trim().toLowerCase()
    if (VALID_ASR_EMOTIONS.has(token)) {
      emotion = token
    } else if (token === 'laughter' || token === 'laugh') {
      if (!audioEvents.includes('laughter')) audioEvents.push('laughter')
    } else if (token === 'sigh') {
      if (!audioEvents.includes('sigh')) audioEvents.push('sigh')
    } else if (token === 'cry') {
      if (!audioEvents.includes('cry')) audioEvents.push('cry')
    } else if (/^(zh|en|ja|ko|yue)$/.test(token)) {
      language = token
    }
    return ''
  }).replace(/\s+/g, ' ').trim()

  return { text: cleaned, emotion, audioEvents, language }
}

/**
 * Extract official DashScope Qwen3-ASR-Flash `annotations` (`type === 'audio_info'`).
 * Supports both OpenAI-compatible `choices[0].message.annotations` and native `output.choices[0].message.annotations`.
 */
export function extractDashScopeAsrMeta(parsed) {
  const annotations =
    parsed?.choices?.[0]?.message?.annotations
    || parsed?.output?.choices?.[0]?.message?.annotations
    || []
  let emotion = null
  let language = null
  if (Array.isArray(annotations)) {
    for (const item of annotations) {
      if (!item || typeof item !== 'object') continue
      if (item.type && item.type !== 'audio_info') continue
      const emo = String(item.emotion || '').trim().toLowerCase()
      if (VALID_ASR_EMOTIONS.has(emo)) emotion = emo
      if (typeof item.language === 'string' && item.language.trim()) {
        language = item.language.trim().toLowerCase()
      }
    }
  }
  return { emotion, language }
}

/**
 * Format a compact `[玩家语气：...]` hint for the LLM when non-neutral emotion or notable audio events are detected.
 * Returns `''` for plain neutral speech so ordinary turns carry zero extra noise.
 */
export function formatUserVocalToneHint({ emotion = null, audioEvents = [] } = {}) {
  const emoKey = emotion && VALID_ASR_EMOTIONS.has(emotion) ? emotion : null
  const events = Array.isArray(audioEvents)
    ? audioEvents.map(ev => ASR_EVENT_LABELS[ev]).filter(Boolean)
    : []
  const hasNonNeutral = Boolean(emoKey && emoKey !== 'neutral')
  if (!hasNonNeutral && events.length === 0) return ''
  const parts = []
  if (hasNonNeutral) parts.push(ASR_EMOTION_LABELS[emoKey])
  if (events.length > 0) parts.push(`带${events.join('、')}`)
  return `[玩家语气：${parts.join('，')}]`
}

export function registerAsrProvider(id, adapter) {
  registry.set(String(id).toLowerCase(), adapter)
}

export function getAsrProvider(id) {
  return registry.get(String(id || 'openai').toLowerCase()) || registry.get('openai')
}

export function listAsrProviders() {
  return [...registry.entries()].map(([id, p]) => ({ id, label: p.label }))
}

export function resolveTranscriptionsUrl(baseUrl, defaultUrl = '') {
  const clean = String(baseUrl || defaultUrl || '').trim().replace(/\/+$/, '')
  if (!clean) {
    throw new Error('尚未配置语音识别（ASR）的 Base URL，请先在状态面板中填写。')
  }
  if (/\/audio\/transcriptions$/i.test(clean)) return clean
  return `${clean}/audio/transcriptions`
}

const STARDEW_ASR_HOTWORDS =
  '星露谷物语游戏语音识别：好感度、亲密度、几颗心、零颗心、满心、阿比盖尔、塞巴斯蒂安、海莉、谢恩、莉亚、潘妮、山姆、亚历克斯、哈维、艾利欧特、玛鲁、艾米丽、克罗布斯、献祭、社区中心、乔家、温室、洒水器、铱洒水器、下矿、骷髅洞穴、钓鱼、金币、体力、水壶、鸡舍、畜棚、防风草、草莓、蓝莓、蔓越莓、上古水果、杨桃、小星。'

async function postMultipartAsr({ endpoint, wavBuffer, asrConfig, zhipuMode = false, fetchImpl = fetch }) {
  const form = new FormData()
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'utterance.wav')
  form.append('model', asrConfig?.model || (zhipuMode ? 'glm-asr-2512' : 'FunAudioLLM/SenseVoiceSmall'))
  if (zhipuMode) {
    form.append('stream', 'false')
  } else {
    if (asrConfig?.language) form.append('language', asrConfig.language)
    form.append('prompt', STARDEW_ASR_HOTWORDS)
    form.append('response_format', 'json')
  }
  const headers = {}
  if (asrConfig?.apiKey) headers.Authorization = `Bearer ${asrConfig.apiKey}`

  const resp = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: form,
    signal: AbortSignal.timeout(asrConfig?.timeoutMs || 15000),
  })
  const rawText = await resp.text()
  if (!resp.ok) {
    throw new Error(`语音识别接口返回 HTTP ${resp.status}：${rawText.slice(0, 180)}`)
  }
  let textOut = rawText.trim()
  try {
    const parsed = JSON.parse(rawText)
    textOut = String(parsed?.text || '').trim()
  } catch {
    // plain text response
  }
  return parseSenseVoiceTags(textOut)
}

registerAsrProvider('openai', {
  label: 'OpenAI 兼容（硅基流动 / OpenAI / 本机 Whisper）',
  async transcribeDetailed({ wavBuffer, asrConfig, fetchImpl = fetch }) {
    const endpoint = resolveTranscriptionsUrl(asrConfig?.baseUrl)
    const autoZhipu = /bigmodel\.cn/i.test(endpoint)
    return postMultipartAsr({ endpoint, wavBuffer, asrConfig, zhipuMode: autoZhipu, fetchImpl })
  },
  async transcribe(opts) {
    const res = await this.transcribeDetailed(opts)
    return res.text
  },
})

registerAsrProvider('zhipu', {
  label: '智谱 BigModel（glm-asr-2512）',
  async transcribeDetailed({ wavBuffer, asrConfig, fetchImpl = fetch }) {
    const endpoint = resolveTranscriptionsUrl(asrConfig?.baseUrl, 'https://open.bigmodel.cn/api/paas/v4')
    return postMultipartAsr({
      endpoint,
      wavBuffer,
      asrConfig: { ...asrConfig, model: asrConfig?.model || 'glm-asr-2512' },
      zhipuMode: true,
      fetchImpl,
    })
  },
  async transcribe(opts) {
    const res = await this.transcribeDetailed(opts)
    return res.text
  },
})

registerAsrProvider('dashscope', {
  label: '阿里云百炼 · DashScope Qwen-ASR（支持 3.0 情绪与 3.1 原生多模态）',
  async transcribeDetailed({ wavBuffer, asrConfig, fetchImpl = fetch }) {
    if (!asrConfig?.apiKey) {
      throw new Error('阿里云百炼 ASR 需要填写 DashScope API Key')
    }
    const model = String(asrConfig?.model || 'qwen3-asr-flash').trim()
    const rawBase = String(asrConfig.baseUrl || '').trim().replace(/\/+$/, '')
    if (/\/audio\/transcriptions$/i.test(rawBase)) {
      return postMultipartAsr({
        endpoint: rawBase,
        wavBuffer,
        asrConfig: { ...asrConfig, model },
        zhipuMode: false,
        fetchImpl,
      })
    }

    const audioDataUrl = `data:audio/wav;base64,${wavBuffer.toString('base64')}`
    const useNativeMultimodal = /qwen-audio-3/i.test(model) || /multimodal-generation/i.test(rawBase)

    let endpoint
    let headers
    let payload
    if (useNativeMultimodal) {
      // Official DashScope native multimodal-generation HTTP protocol required by `qwen-audio-3.1-asr-flash`
      // (OpenAI `/compatible-mode/v1/chat/completions` returns HTTP 404 model_not_supported for 3.1).
      if (!rawBase) {
        endpoint = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
      } else if (/\/generation$/i.test(rawBase)) {
        endpoint = rawBase
      } else {
        const origin = rawBase.replace(/\/(compatible-mode\/v1(\/chat\/completions)?|api\/v1.*)$/i, '')
        endpoint = `${origin}/api/v1/services/aigc/multimodal-generation/generation`
      }
      headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${asrConfig.apiKey}`,
        'X-DashScope-SSE': 'disable',
      }
      payload = {
        model,
        input: {
          messages: [
            {
              role: 'system',
              content: [{ text: STARDEW_ASR_HOTWORDS }],
            },
            {
              role: 'user',
              content: [
                { audio: audioDataUrl },
              ],
            },
          ],
        },
        parameters: {
          format: 'wav',
          sample_rate: 16000,
          asr_options: {
            enable_itn: true,
            ...(asrConfig?.language ? { language: asrConfig.language } : {}),
          },
        },
      }
    } else {
      // OpenAI-compatible chat/completions protocol (`qwen3-asr-flash`, includes `annotations[].emotion`)
      endpoint = rawBase
        ? (/\/chat\/completions$/i.test(rawBase) ? rawBase : `${rawBase}/chat/completions`)
        : 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
      headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${asrConfig.apiKey}`,
      }
      payload = {
        model,
        messages: [
          {
            role: 'system',
            content: STARDEW_ASR_HOTWORDS,
          },
          {
            role: 'user',
            content: [
              {
                type: 'input_audio',
                input_audio: { data: audioDataUrl },
              },
            ],
          },
        ],
        stream: false,
        asr_options: {
          enable_itn: true,
          ...(asrConfig?.language ? { language: asrConfig.language } : {}),
        },
      }
    }

    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(asrConfig?.timeoutMs || 15000),
    })
    const raw = await resp.text()
    if (!resp.ok) {
      throw new Error(`阿里云百炼 ASR 返回 HTTP ${resp.status}：${raw.slice(0, 180)}`)
    }
    const parsed = JSON.parse(raw)
    const content =
      parsed?.choices?.[0]?.message?.content
      ?? parsed?.output?.choices?.[0]?.message?.content
    let rawText = ''
    if (Array.isArray(content)) {
      rawText = content.map(b => b?.text || '').join('').trim()
    } else if (typeof content === 'string') {
      rawText = content.trim()
    }
    if (!rawText && Array.isArray(parsed?.output?.sentences)) {
      rawText = parsed.output.sentences.map(s => s?.text || '').join('').trim()
    }
    if (!rawText) {
      rawText = String(parsed?.output?.text || parsed?.output?.transcript || parsed?.text || '').trim()
    }
    const tagParsed = parseSenseVoiceTags(rawText)
    const meta = extractDashScopeAsrMeta(parsed)
    return {
      text: tagParsed.text,
      emotion: meta.emotion || tagParsed.emotion || null,
      audioEvents: tagParsed.audioEvents,
      language: meta.language || tagParsed.language || null,
      ...(tagParsed.text ? {} : { rawDebug: raw.slice(0, 240) }),
    }
  },
  async transcribe(opts) {
    const res = await this.transcribeDetailed(opts)
    return res.text
  },
})

registerAsrProvider('doubao', {
  label: '火山引擎 · 豆包极速语音识别（Flash ASR）',
  async transcribeDetailed({ wavBuffer, asrConfig, fetchImpl = fetch }) {
    if (!asrConfig?.apiKey) {
      throw new Error('豆包语音识别需要填写 Access Token（API Key）')
    }
    const endpoint = (asrConfig.baseUrl || '').trim()
      || 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash'
    const headers = {
      'Content-Type': 'application/json',
      'X-Api-Access-Key': asrConfig.apiKey,
      'X-Api-Resource-Id': asrConfig.resourceId || 'volc.bigasr.auc_turbo',
      'X-Api-Request-Id': crypto.randomUUID(),
      'X-Api-Sequence': '-1',
    }
    if (asrConfig.appId) headers['X-Api-App-Key'] = asrConfig.appId

    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        user: { uid: 'stardew-partner' },
        audio: { data: wavBuffer.toString('base64') },
        request: { model_name: asrConfig.model || 'bigmodel' },
      }),
      signal: AbortSignal.timeout(asrConfig?.timeoutMs || 15000),
    })
    const raw = await resp.text()
    if (!resp.ok) {
      throw new Error(`豆包 ASR 返回 HTTP ${resp.status}：${raw.slice(0, 180)}`)
    }
    const parsed = JSON.parse(raw)
    return {
      text: String(parsed?.result?.text || '').trim(),
      emotion: null,
      audioEvents: [],
      language: null,
    }
  },
  async transcribe(opts) {
    const res = await this.transcribeDetailed(opts)
    return res.text
  },
})
