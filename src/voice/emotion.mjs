/**
 * Unified Speech Emotion Engine, LLM Emotion-Tag Stream Parser, & Multi-Vendor Capability Profiles (v0.8.0).
 *
 * Architecture:
 *   1. Vendor-agnostic 8-emotion acoustic baseline (`rateDelta`, `pitchDelta`, `pitchHz`, `volumeDelta`)
 *      and high-contrast natural-language performance directions.
 *   2. Per-vendor / per-model-family capability profiles (e.g. DashScope `qwen-audio-3.1-*` free-style
 *      `instruction` + optional inline paralinguistic tags, `cosyvoice-*` official fixed template,
 *      `qwen3-tts-*-realtime` `session.update`, Doubao native emotion enum, OpenAI `instructions`, Edge SSML).
 *   3. Streaming `EmotionPrefixParser` strips LLM opening `[情绪]` tags before TTS synthesis, with
 *      live Stardew Valley game-state & reply-text inference as fallback.
 */

export const EMOTIONS = Object.freeze({
  neutral: {
    label: '自然平静',
    tag: '平静',
    rateDelta: 0.0,
    pitchDelta: 0.0,
    pitchHz: 0,
    volumeDelta: 0,
    inlineTag: '',
  },
  excited: {
    label: '开心激动',
    tag: '开心',
    rateDelta: 0.09,
    pitchDelta: 0.07,
    pitchHz: 7,
    volumeDelta: 9,
    inlineTag: '[excited]',
  },
  urgent: {
    label: '紧张催促',
    tag: '紧张',
    rateDelta: 0.16,
    pitchDelta: 0.06,
    pitchHz: 8,
    volumeDelta: 11,
    inlineTag: '',
  },
  gentle: {
    label: '温柔轻声',
    tag: '温柔',
    rateDelta: -0.09,
    pitchDelta: -0.05,
    pitchHz: -5,
    volumeDelta: -10,
    inlineTag: '',
  },
  playful: {
    label: '俏皮调侃',
    tag: '调侃',
    rateDelta: 0.06,
    pitchDelta: 0.05,
    pitchHz: 5,
    volumeDelta: 4,
    inlineTag: '[giggles]',
  },
  sympathetic: {
    label: '心疼安慰',
    tag: '心疼',
    rateDelta: -0.08,
    pitchDelta: -0.06,
    pitchHz: -5,
    volumeDelta: -8,
    inlineTag: '[sighing]',
  },
  surprised: {
    label: '惊讶感叹',
    tag: '惊讶',
    rateDelta: 0.08,
    pitchDelta: 0.09,
    pitchHz: 9,
    volumeDelta: 8,
    inlineTag: '[gasp]',
  },
  serious: {
    label: '冷静干练',
    tag: '干练',
    rateDelta: 0.03,
    pitchDelta: -0.05,
    pitchHz: -4,
    volumeDelta: 2,
    inlineTag: '',
  },
})

const FREE_STYLE_INSTRUCTIONS = Object.freeze({
  neutral: '像熟人语音连麦一样松弛自然地说话，语速平稳，不要播音腔。',
  excited: '用非常开心、雀跃兴奋、明显带笑意和上扬尾音的语气说，声音明亮有活力，像替好朋友抽中大奖一样高兴！',
  urgent: '用急促、紧迫、焦急提醒的语气说，语速偏快、吐字短促有力、重音明显，像眼看要晕倒或关门了赶紧喊住对方。',
  gentle: '用温柔轻柔、缓慢、温暖舒缓的气声陪伴语气说，声线放轻放低，像深夜雨天轻声安抚熟人。',
  playful: '用灵动俏皮、眉飞色舞、带着明显笑意和善意调侃的熟人损友口吻说，语调活泼有抑扬顿挫。',
  sympathetic: '用明显心疼、惋惜、低落温柔的安慰语气说，语速放慢、带一点轻叹和共情，像真切替对方难过。',
  surprised: '用吃惊、倒吸一口气、音调突然拔高并带感叹的生动口吻说，表现出非常意外。',
  serious: '用冷静沉稳、干脆利落、低沉笃定的语气直接说重点，不拖泥带水。',
})

// Official Alibaba Bailian CosyVoice Instruct fixed sentence template (requires trailing Chinese period).
const COSYVOICE_INSTRUCTIONS = Object.freeze({
  neutral: '你正在进行闲聊互动，你说话的情感是neutral。',
  excited: '你正在进行闲聊互动，你说话的情感是happy。',
  urgent: '你正在进行闲聊互动，你说话的情感是fearful。',
  gentle: '你正在进行闲聊互动，你说话的情感是neutral。',
  playful: '你正在进行闲聊互动，你说话的情感是happy。',
  sympathetic: '你正在进行闲聊互动，你说话的情感是sad。',
  surprised: '你正在进行闲聊互动，你说话的情感是surprised。',
  serious: '你正在进行闲聊互动，你说话的情感是neutral。',
})

/**
 * Resolve model-family capability profile for Alibaba Cloud Bailian / DashScope TTS models.
 * Keeps vendor/model specifics encapsulated in one table instead of scattered regex branches.
 */
export function resolveDashScopeModelProfile(model = '', endpoint = '') {
  const m = String(model || 'qwen-audio-3.1-tts-flash').trim()
  const ep = String(endpoint || '').trim()
  const isRealtime = /realtime/i.test(m) || /\/realtime(\?|$)/i.test(ep)
  const isQwenAudio31 = /qwen-audio-3/i.test(m)
  const isCosyVoice = /cosyvoice/i.test(m)
  const isHttpEndpoint = /^https?:\/\//i.test(ep)

  if (isRealtime) {
    return {
      family: 'qwen-realtime',
      model: m,
      isRealtime: true,
      isInferenceWss: false,
      supportsDuplex: !isHttpEndpoint,
      supportsFreeInstruction: /instruct/i.test(m),
      supportsCosyVoiceInstruction: false,
      supportsInlineTags: false,
      defaultVoice: 'Cherry',
      sampleRate: 24000,
    }
  }
  if (isQwenAudio31) {
    return {
      family: 'qwen-audio-3.1',
      model: m,
      isRealtime: false,
      isInferenceWss: true,
      supportsDuplex: !isHttpEndpoint,
      supportsFreeInstruction: true,
      supportsCosyVoiceInstruction: false,
      supportsInlineTags: true,
      defaultVoice: 'longanhuan_v3.1',
      sampleRate: 24000,
    }
  }
  if (isCosyVoice || /\/inference(\?|$)/i.test(ep)) {
    return {
      family: 'cosyvoice',
      model: m,
      isRealtime: false,
      isInferenceWss: true,
      supportsDuplex: !isHttpEndpoint,
      supportsFreeInstruction: false,
      supportsCosyVoiceInstruction: /v2|v3|instruct/i.test(m),
      supportsInlineTags: false,
      defaultVoice: 'longanyang',
      sampleRate: 22050,
    }
  }
  return {
    family: 'qwen-http',
    model: m,
    isRealtime: false,
    isInferenceWss: false,
    supportsDuplex: false,
    supportsFreeInstruction: /instruct/i.test(m),
    supportsCosyVoiceInstruction: false,
    supportsInlineTags: false,
    defaultVoice: 'Cherry',
    sampleRate: 24000,
  }
}

/** Prepend a supported inline paralinguistic/emotion tag once without duplicating if already present. */
export function applyInlineEmotionTag(text, inlineTag = '') {
  const s = String(text || '').trim()
  const tag = String(inlineTag || '').trim()
  if (!s || !tag) return s
  if (s.startsWith(tag)) return s
  return `${tag}${s}`
}

const TAG_ALIAS_MAP = Object.freeze({
  平静: 'neutral',
  自然: 'neutral',
  neutral: 'neutral',
  开心: 'excited',
  高兴: 'excited',
  激动: 'excited',
  兴奋: 'excited',
  excited: 'excited',
  happy: 'excited',
  紧张: 'urgent',
  着急: 'urgent',
  催促: 'urgent',
  紧迫: 'urgent',
  urgent: 'urgent',
  温柔: 'gentle',
  轻声: 'gentle',
  温和: 'gentle',
  gentle: 'gentle',
  调侃: 'playful',
  俏皮: 'playful',
  吐槽: 'playful',
  笑侃: 'playful',
  playful: 'playful',
  心疼: 'sympathetic',
  安慰: 'sympathetic',
  委屈: 'sympathetic',
  同情: 'sympathetic',
  sympathetic: 'sympathetic',
  sad: 'sympathetic',
  惊讶: 'surprised',
  震惊: 'surprised',
  吃惊: 'surprised',
  surprised: 'surprised',
  干练: 'serious',
  冷静: 'serious',
  认真: 'serious',
  serious: 'serious',
})

const STYLE_DEFAULT_EMOTION = Object.freeze({
  casual: 'neutral',
  warm: 'gentle',
  banter: 'playful',
  concise: 'serious',
})

const URGENT_RE = /(快两点|两点|晕倒|快没血|残血|没体力|快没体力|赶紧回家|快跑|别忘了|抓紧|来不及|小心|危险|关门前|最后一小时)/u
const EXCITED_RE = /(太棒|发财|大丰收|恭喜|升级啦|钓到|传说了|铱星|好耶|赚翻|暴富|终于|哇塞|太赚|真香|祝贺|开心|节日快乐)/u
const SYMPATHETIC_RE = /(心疼|太可惜|好亏|辛苦了|抱抱|别难过|没事啦|下次一定|掉东西了)/u
const SURPRISED_RE = /(卧槽|哇靠|居然|竟然|天哪|不是吧|真的假的|居然掉)/u
const GENTLE_RE = /(晚安|早点睡|慢慢来|没关系|没事|别着急|下雨|雨天|歇一会|喝口水|陪你|放心吧)/u
const PLAYFUL_RE = /(哈哈|笑死|嘴硬|又忘|得了吧|好家伙|离谱|翻车|白跑一趟|真有你的|老铁|贪心)/u

const LEADING_TAG_RE = /^\s*[\[【]([a-zA-Z\u4e00-\u9fa5]{1,12})[\]】]\s*/u

/**
 * Extract & strip an optional leading emotion tag like `[开心] 太棒啦！` -> `{ emotion: 'excited', text: '太棒啦！' }`.
 * Always strips recognized tags so TTS never speaks bracket text aloud.
 */
export function parseLeadingEmotionTag(rawText) {
  const s = String(rawText || '')
  const m = LEADING_TAG_RE.exec(s)
  if (!m) return { emotion: null, rawTag: null, text: s }
  const key = TAG_ALIAS_MAP[m[1].trim().toLowerCase()] || TAG_ALIAS_MAP[m[1].trim()] || null
  if (!key) return { emotion: null, rawTag: null, text: s }
  return {
    emotion: key,
    rawTag: m[1].trim(),
    text: s.slice(m[0].length),
  }
}

/**
 * Incremental streaming parser for an optional leading `[情绪]` tag at the start of an LLM reply.
 * Buffers at most ~14 chars ONLY when the first non-space character is `[` or `【`; otherwise passes
 * tokens through immediately with zero extra latency.
 */
export class EmotionPrefixParser {
  constructor() {
    this._decided = false
    this._buf = ''
    this.emotion = null
    this.rawTag = null
  }

  get decided() {
    return this._decided
  }

  /** Feed a streaming text delta; returns `{ decided, emotion, text }` where `text` is safe to feed to TTS. */
  push(delta) {
    if (!delta) return { decided: this._decided, emotion: this.emotion, text: '' }
    if (this._decided) {
      return { decided: true, emotion: this.emotion, text: String(delta) }
    }
    this._buf += String(delta)
    const trimmedStart = this._buf.trimStart()
    if (!trimmedStart) {
      return { decided: false, emotion: null, text: '' }
    }
    const first = trimmedStart[0]
    if (first !== '[' && first !== '【') {
      this._decided = true
      const out = this._buf
      this._buf = ''
      return { decided: true, emotion: null, text: out }
    }
    const closeIdx = Math.max(trimmedStart.indexOf(']'), trimmedStart.indexOf('】'))
    if (closeIdx > 0) {
      this._decided = true
      const parsed = parseLeadingEmotionTag(this._buf)
      this.emotion = parsed.emotion
      this.rawTag = parsed.rawTag
      this._buf = ''
      return { decided: true, emotion: this.emotion, text: parsed.text }
    }
    if (trimmedStart.length > 16) {
      this._decided = true
      const out = this._buf
      this._buf = ''
      return { decided: true, emotion: null, text: out }
    }
    return { decided: false, emotion: null, text: '' }
  }

  /** Flush any buffered prefix if the stream ends early. */
  flush() {
    if (this._decided) return { emotion: this.emotion, text: '' }
    this._decided = true
    const parsed = parseLeadingEmotionTag(this._buf)
    this.emotion = parsed.emotion
    this.rawTag = parsed.rawTag
    this._buf = ''
    return { emotion: this.emotion, text: parsed.text }
  }
}

/**
 * Infer a canonical emotion from live game observation, reply text, persona style, and event source.
 * Used as fallback when no explicit LLM emotion tag was emitted.
 */
export function inferSpeechEmotion({
  text = '',
  gameObservation = null,
  personaStyle = 'casual',
  sourceKind = 'reply',
} = {}) {
  const s = String(text || '').trim()

  if (URGENT_RE.test(s)) return { emotion: 'urgent', reason: 'text_urgent' }

  const data = gameObservation?.data || gameObservation || null
  const hhmm = Number(data?.game_clock?.time_hhmm)
  if (Number.isFinite(hhmm) && hhmm >= 2430) {
    return { emotion: 'urgent', reason: 'game_late_night' }
  }
  const health = Number(data?.health ?? data?.player?.health)
  const maxHealth = Number(data?.max_health ?? data?.player?.max_health)
  if (Number.isFinite(health) && Number.isFinite(maxHealth) && maxHealth > 0 && health / maxHealth <= 0.3) {
    return { emotion: 'urgent', reason: 'game_low_health' }
  }

  if (SURPRISED_RE.test(s)) return { emotion: 'surprised', reason: 'text_surprised' }
  if (EXCITED_RE.test(s)) return { emotion: 'excited', reason: 'text_excited' }
  if (SYMPATHETIC_RE.test(s)) return { emotion: 'sympathetic', reason: 'text_sympathetic' }
  if (PLAYFUL_RE.test(s)) return { emotion: 'playful', reason: 'text_playful' }
  if (GENTLE_RE.test(s)) return { emotion: 'gentle', reason: 'text_gentle' }

  if (sourceKind === 'reminder') return { emotion: 'excited', reason: 'proactive_reminder' }

  if (personaStyle !== 'concise' && personaStyle !== 'banter') {
    const weather = String(data?.weather || '').toLowerCase()
    if ((Number.isFinite(hhmm) && hhmm >= 2100) || weather.includes('rain') || weather.includes('storm')) {
      return { emotion: 'gentle', reason: 'game_ambiance' }
    }
  }

  const fallback = STYLE_DEFAULT_EMOTION[personaStyle] || 'neutral'
  return { emotion: fallback, reason: `persona_${personaStyle || 'casual'}` }
}

/**
 * Translate canonical emotion into vendor- & model-family-specific TTS parameters.
 * Unsupported providers degrade gracefully to 3D prosody adjustments (`rateDelta`, `pitch`, `volume`).
 */
export function mapEmotionForProvider(
  providerId,
  emotion = 'neutral',
  { intensity = 1.0, model = '', endpoint = '', inlineTags = true } = {},
) {
  const key = Object.prototype.hasOwnProperty.call(EMOTIONS, emotion) ? emotion : 'neutral'
  const meta = EMOTIONS[key]
  const scale = Math.max(0.4, Math.min(1.5, Number(intensity) || 1.0))
  const rateDelta = Number((meta.rateDelta * scale).toFixed(3))
  const pitch = Number(Math.max(0.86, Math.min(1.16, 1.0 + meta.pitchDelta * scale)).toFixed(2))
  const pitchHz = Math.round(meta.pitchHz * scale)
  const volume = Math.round(Math.max(28, Math.min(78, 50 + meta.volumeDelta * scale)))

  if (providerId === 'doubao') {
    const doubaoMap = {
      neutral: { emotion: 'neutral', emotion_scale: 3.0 },
      excited: { emotion: 'happy', emotion_scale: Math.min(5, Number((4.4 * scale).toFixed(1))) },
      urgent: { emotion: 'excited', emotion_scale: Math.min(5, Number((4.6 * scale).toFixed(1))) },
      gentle: { emotion: 'gentle', emotion_scale: Math.min(5, Number((4.0 * scale).toFixed(1))) },
      playful: { emotion: 'happy', emotion_scale: Math.min(5, Number((3.8 * scale).toFixed(1))) },
      sympathetic: { emotion: 'sad', emotion_scale: Math.min(5, Number((3.8 * scale).toFixed(1))) },
      surprised: { emotion: 'surprised', emotion_scale: Math.min(5, Number((4.4 * scale).toFixed(1))) },
      serious: { emotion: 'neutral', emotion_scale: 3.0 },
    }
    return { ...doubaoMap[key], rateDelta, pitch, pitchHz, volume, inlineTag: '' }
  }

  if (providerId === 'dashscope') {
    const profile = resolveDashScopeModelProfile(model, endpoint)
    let instructions = ''
    if (profile.supportsCosyVoiceInstruction) {
      instructions = COSYVOICE_INSTRUCTIONS[key] || COSYVOICE_INSTRUCTIONS.neutral
    } else if (profile.supportsFreeInstruction) {
      instructions = FREE_STYLE_INSTRUCTIONS[key] || FREE_STYLE_INSTRUCTIONS.neutral
    }
    const inlineTag = inlineTags && profile.supportsInlineTags ? (meta.inlineTag || '') : ''
    return {
      instructions,
      rateDelta,
      pitch,
      pitchHz,
      volume,
      inlineTag,
      profile,
    }
  }

  if (providerId === 'openai') {
    return {
      instructions: FREE_STYLE_INSTRUCTIONS[key] || FREE_STYLE_INSTRUCTIONS.neutral,
      rateDelta,
      pitch,
      pitchHz,
      volume,
      inlineTag: '',
    }
  }

  return { rateDelta, pitch, pitchHz, volume, inlineTag: '' }
}
