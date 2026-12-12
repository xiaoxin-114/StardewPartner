/**
 * Unified Speech Emotion Engine, LLM Emotion-Tag Stream Parser, & Multi-Vendor Emotion Mapping (v0.6.0).
 *
 * Supports TWO complementary emotion sources:
 *   1. LLM-driven opening emotion tags (`[开心]`, `[紧张]`, `[心疼]`, `[惊讶]`, etc.) parsed in real time
 *      at the start of an assistant stream and STRIPPED completely before TTS synthesis!
 *   2. Rule-based fallback from live Stardew Valley game state (late night, low HP, rainy evening)
 *      and reply text when no explicit LLM tag is present.
 */

export const EMOTIONS = Object.freeze({
  neutral: { label: '自然平静', tag: '平静', rateDelta: 0.0, pitchHz: 0 },
  excited: { label: '开心激动', tag: '开心', rateDelta: 0.06, pitchHz: 5 },
  urgent: { label: '紧张催促', tag: '紧张', rateDelta: 0.11, pitchHz: 6 },
  gentle: { label: '温柔轻声', tag: '温柔', rateDelta: -0.05, pitchHz: -3 },
  playful: { label: '俏皮调侃', tag: '调侃', rateDelta: 0.04, pitchHz: 4 },
  sympathetic: { label: '心疼安慰', tag: '心疼', rateDelta: -0.04, pitchHz: -2 },
  surprised: { label: '惊讶感叹', tag: '惊讶', rateDelta: 0.07, pitchHz: 7 },
  serious: { label: '冷静干练', tag: '干练', rateDelta: 0.02, pitchHz: -2 },
})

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
    // Leading bracket detected: wait for closing bracket (up to 16 chars safety cap)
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
      // Not a short emotion tag; release raw text immediately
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
 * Translate canonical emotion into vendor-specific TTS parameters.
 * Unsupported providers degrade gracefully to speed/prosody adjustments.
 */
export function mapEmotionForProvider(providerId, emotion = 'neutral', { intensity = 1.0 } = {}) {
  const key = Object.prototype.hasOwnProperty.call(EMOTIONS, emotion) ? emotion : 'neutral'
  const meta = EMOTIONS[key]
  const scale = Math.max(0.4, Math.min(1.5, Number(intensity) || 1.0))
  const rateDelta = Number((meta.rateDelta * scale).toFixed(3))
  const pitchHz = Math.round(meta.pitchHz * scale)

  if (providerId === 'doubao') {
    const doubaoMap = {
      neutral: { emotion: 'neutral', emotion_scale: 3.0 },
      excited: { emotion: 'happy', emotion_scale: Math.min(5, Number((4.2 * scale).toFixed(1))) },
      urgent: { emotion: 'excited', emotion_scale: Math.min(5, Number((4.4 * scale).toFixed(1))) },
      gentle: { emotion: 'gentle', emotion_scale: Math.min(5, Number((3.8 * scale).toFixed(1))) },
      playful: { emotion: 'happy', emotion_scale: Math.min(5, Number((3.6 * scale).toFixed(1))) },
      sympathetic: { emotion: 'sad', emotion_scale: Math.min(5, Number((3.5 * scale).toFixed(1))) },
      surprised: { emotion: 'surprised', emotion_scale: Math.min(5, Number((4.2 * scale).toFixed(1))) },
      serious: { emotion: 'neutral', emotion_scale: 3.0 },
    }
    return { ...doubaoMap[key], rateDelta, pitchHz }
  }

  if (providerId === 'openai' || providerId === 'dashscope') {
    const instructMap = {
      neutral: '用自然轻松、像熟人语音连麦聊天的口吻说，不要播音腔。',
      excited: '用开心、雀跃、明显带笑意的语气自然表达，像替好朋友高兴一样。',
      urgent: '用略带紧迫和关切的提醒语气，语速稍快、重点突出、清晰自然。',
      gentle: '用温柔、舒缓、让人放松的轻声陪伴语气说话。',
      playful: '用轻松俏皮、带一点善意调侃和笑意的熟人损友语气说话。',
      sympathetic: '用带着心疼、体贴和安慰的柔和语气说话，让对方觉得被照顾。',
      surprised: '用明显惊讶、眼前一亮或略带感叹的生动口吻说话。',
      serious: '用干练、利落、清晰直接的语气说话。',
    }
    return { instructions: instructMap[key], rateDelta, pitchHz }
  }

  return { rateDelta, pitchHz }
}
