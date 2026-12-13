/**
 * Pluggable Multi-Vendor ASR Provider Registry (Phase 3).
 *
 * Built-in adapters (zero external dependencies):
 *   - 'openai'    : Standard OpenAI Whisper multipart `/audio/transcriptions` (OpenAI / SiliconFlow / local Whisper)
 *   - 'zhipu'     : Zhipu BigModel `glm-asr-2512` (`stream=false`, no `response_format`)
 *   - 'dashscope' : Alibaba Cloud Bailian OpenAI-compatible transcription / Qwen-ASR
 *   - 'doubao'    : Volcengine Doubao Flash ASR HTTP (`openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash`)
 */

import crypto from 'node:crypto'

const registry = new Map()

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
  try {
    const parsed = JSON.parse(rawText)
    return String(parsed?.text || '').trim()
  } catch {
    return rawText.trim()
  }
}

registerAsrProvider('openai', {
  label: 'OpenAI 兼容（硅基流动 / OpenAI / 本机 Whisper）',
  async transcribe({ wavBuffer, asrConfig, fetchImpl = fetch }) {
    const endpoint = resolveTranscriptionsUrl(asrConfig?.baseUrl)
    const autoZhipu = /bigmodel\.cn/i.test(endpoint)
    return postMultipartAsr({ endpoint, wavBuffer, asrConfig, zhipuMode: autoZhipu, fetchImpl })
  },
})

registerAsrProvider('zhipu', {
  label: '智谱 BigModel（glm-asr-2512）',
  async transcribe({ wavBuffer, asrConfig, fetchImpl = fetch }) {
    const endpoint = resolveTranscriptionsUrl(asrConfig?.baseUrl, 'https://open.bigmodel.cn/api/paas/v4')
    return postMultipartAsr({
      endpoint,
      wavBuffer,
      asrConfig: { ...asrConfig, model: asrConfig?.model || 'glm-asr-2512' },
      zhipuMode: true,
      fetchImpl,
    })
  },
})

registerAsrProvider('dashscope', {
  label: '阿里云百炼 · DashScope Qwen3-ASR',
  async transcribe({ wavBuffer, asrConfig, fetchImpl = fetch }) {
    if (!asrConfig?.apiKey) {
      throw new Error('阿里云百炼 ASR 需要填写 DashScope API Key')
    }
    const rawBase = String(asrConfig.baseUrl || '').trim().replace(/\/+$/, '')
    // If user explicitly provided an `/audio/transcriptions` endpoint, keep multipart fallback
    if (/\/audio\/transcriptions$/i.test(rawBase)) {
      return postMultipartAsr({
        endpoint: rawBase,
        wavBuffer,
        asrConfig: { ...asrConfig, model: asrConfig?.model || 'qwen3-asr-flash' },
        zhipuMode: false,
        fetchImpl,
      })
    }
    // Official DashScope Qwen3-ASR-Flash protocol: OpenAI-compatible chat/completions with `input_audio` data URL
    const endpoint = rawBase
      ? (/\/chat\/completions$/i.test(rawBase) ? rawBase : `${rawBase}/chat/completions`)
      : 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${asrConfig.apiKey}`,
      },
      body: JSON.stringify({
        model: asrConfig?.model || 'qwen3-asr-flash',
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
                input_audio: {
                  data: `data:audio/wav;base64,${wavBuffer.toString('base64')}`,
                },
              },
            ],
          },
        ],
        stream: false,
        asr_options: {
          enable_itn: true,
          ...(asrConfig?.language ? { language: asrConfig.language } : {}),
        },
      }),
      signal: AbortSignal.timeout(asrConfig?.timeoutMs || 15000),
    })
    const raw = await resp.text()
    if (!resp.ok) {
      throw new Error(`阿里云百炼 ASR 返回 HTTP ${resp.status}：${raw.slice(0, 180)}`)
    }
    const parsed = JSON.parse(raw)
    const content = parsed?.choices?.[0]?.message?.content
    if (Array.isArray(content)) {
      return content.map(b => b?.text || '').join('').trim()
    }
    return String(content || parsed?.text || '').trim()
  },
})

registerAsrProvider('doubao', {
  label: '火山引擎 · 豆包极速语音识别（Flash ASR）',
  async transcribe({ wavBuffer, asrConfig, fetchImpl = fetch }) {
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
    return String(parsed?.result?.text || '').trim()
  },
})
