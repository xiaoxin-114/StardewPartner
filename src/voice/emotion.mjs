/**
 * Unified Speech Emotion Engine & Multi-Vendor Emotion Mapping Adapter (Phase 3).
 *
 * Non-invasively infers speech emotion from live Stardew Valley game state,
 * active companion persona style, and reply text WITHOUT injecting any markup
 * tags into DSH chat transcripts.
 */

export const EMOTIONS = Object.freeze({
  neutral: { label: '自然平静', rateDelta: 0.0, pitchHz: 0 },
  excited: { label: '开心激动', rateDelta: 0.06, pitchHz: 5 },
  urgent: { label: '紧张催促', rateDelta: 0.11, pitchHz: 6 },
  gentle: { label: '温柔轻声', rateDelta: -0.05, pitchHz: -3 },
  playful: { label: '俏皮调侃', rateDelta: 0.04, pitchHz: 4 },
  serious: { label: '冷静干练', rateDelta: 0.02, pitchHz: -2 },
})

const STYLE_DEFAULT_EMOTION = Object.freeze({
  casual: 'neutral',
  warm: 'gentle',
  banter: 'playful',
  concise: 'serious',
})

const URGENT_RE = /(快两点|两点|晕倒|快没血|残血|没体力|快没体力|赶紧回家|快跑|别忘了|抓紧|来不及|小心|危险|关门前|最后一小时)/u
const EXCITED_RE = /(太棒|发财|大丰收|恭喜|升级啦|钓到|传说了|铱星|好耶|赚翻|暴富|终于|哇塞|太赚|真香|祝贺|开心|节日快乐)/u
const GENTLE_RE = /(晚安|早点睡|慢慢来|没关系|没事|别着急|下雨|雨天|辛苦了|歇一会|喝口水|陪你|放心吧)/u
const PLAYFUL_RE = /(哈哈|笑死|嘴硬|又忘|得了吧|好家伙|离谱|翻车|白跑一趟|真有你的|老铁|贪心)/u

/**
 * Infer a canonical emotion (`neutral | excited | urgent | gentle | playful | serious`)
 * from live game observation, reply text, persona style, and event source.
 */
export function inferSpeechEmotion({
  text = '',
  gameObservation = null,
  personaStyle = 'casual',
  sourceKind = 'reply',
} = {}) {
  const s = String(text || '').trim()

  // 1. Explicit urgent phrasing always wins (e.g. "快两点了赶紧回家", "血量见底")
  if (URGENT_RE.test(s)) {
    return { emotion: 'urgent', reason: 'text_urgent' }
  }

  // 2. Game-state urgency (past 00:30 AM or low health/energy in mines)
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

  // 3. Text emotional cues
  if (EXCITED_RE.test(s)) {
    return { emotion: 'excited', reason: 'text_excited' }
  }
  if (PLAYFUL_RE.test(s)) {
    return { emotion: 'playful', reason: 'text_playful' }
  }
  if (GENTLE_RE.test(s)) {
    return { emotion: 'gentle', reason: 'text_gentle' }
  }

  // 4. Proactive reminder defaults to lively helpful tone
  if (sourceKind === 'reminder') {
    return { emotion: 'excited', reason: 'proactive_reminder' }
  }

  // 5. Late evening or rainy ambiance leans gentle for casual/warm styles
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
      serious: { emotion: 'neutral', emotion_scale: 3.0 },
    }
    return {
      ...doubaoMap[key],
      rateDelta,
      pitchHz,
    }
  }

  if (providerId === 'openai' || providerId === 'dashscope') {
    const instructMap = {
      neutral: '用自然轻松、像朋友语音连麦聊天的口吻说，不要播音腔。',
      excited: '用开心、雀跃、带笑意的语气自然表达，像替好朋友高兴一样。',
      urgent: '用略带紧迫和关切的提醒语气，语速稍快但清晰自然。',
      gentle: '用温柔、舒缓、让人放松的轻声陪伴语气说话。',
      playful: '用轻松俏皮、带一点善意调侃和笑意的熟人损友语气说话。',
      serious: '用干练、利落、清晰直接的语气说话。',
    }
    return {
      instructions: instructMap[key],
      rateDelta,
      pitchHz,
    }
  }

  // Edge / System / fallback
  return {
    rateDelta,
    pitchHz,
  }
}
