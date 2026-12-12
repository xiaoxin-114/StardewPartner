/**
 * Pure-Node PCM16/WAV utilities, RMS energy VAD helper, wake-word matching,
 * and speech-friendly text sanitization.
 */

export const SAMPLE_RATE = 16000
export const CHANNELS = 1
export const BITS_PER_SAMPLE = 16

/** Wrap raw signed 16-bit little-endian mono PCM bytes in a standard RIFF/WAV header. */
export function encodePcm16ToWav(pcmBuffer, sampleRate = SAMPLE_RATE, channels = CHANNELS) {
  const byteRate = sampleRate * channels * 2
  const blockAlign = channels * 2
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 4, 'ascii')
  header.writeUInt32LE(36 + pcmBuffer.length, 4)
  header.write('WAVE', 8, 4, 'ascii')
  header.write('fmt ', 12, 4, 'ascii')
  header.writeUInt32LE(16, 16) // PCM fmt chunk size
  header.writeUInt16LE(1, 20) // PCM format
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(BITS_PER_SAMPLE, 34)
  header.write('data', 36, 4, 'ascii')
  header.writeUInt32LE(pcmBuffer.length, 40)
  return Buffer.concat([header, pcmBuffer])
}

/** Compute normalized RMS amplitude (0.0 ~ 1.0) for a PCM16LE buffer. */
export function computePcm16Rms(pcmBuffer) {
  const sampleCount = Math.floor(pcmBuffer.length / 2)
  if (sampleCount <= 0) return 0
  let sumSq = 0
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcmBuffer.readInt16LE(i * 2) / 32768
    sumSq += sample * sample
  }
  return Math.sqrt(sumSq / sampleCount)
}

/** Parse primary wake phrase + comma-separated aliases into a deduplicated list sorted longest-first. */
export function parseWakePhrases(phrase = '小星', aliases = '') {
  const raw = [phrase, ...String(aliases || '').split(/[,，、;\n]+/)]
  const cleaned = [...new Set(raw.map(s => String(s || '').trim()).filter(Boolean))]
  return cleaned.sort((a, b) => b.length - a.length)
}

const LEAD_FILLER_RE = /^[\s,，。！？!?、~～嗯啊呃诶嘿嗨哈喂你好]+/u
const TRAIL_PUNCT_RE = /^[\s,，。！？!?、:：;；~～-]+/u

/**
 * Match a transcribed utterance against configured wake phrases.
 * Supports:
 *   - Wake-only: "小星" / "嘿，小星！" -> { matched: true, wakeOnly: true, phrase, command: '' }
 *   - One-shot:  "小星，我现在有多少钱？" -> { matched: true, wakeOnly: false, phrase, command: '我现在有多少钱？' }
 */
export function matchWakeWord(transcript, phrases) {
  const raw = String(transcript || '').trim()
  if (!raw || !Array.isArray(phrases) || phrases.length === 0) {
    return { matched: false, wakeOnly: false, phrase: null, command: '' }
  }
  const strippedLead = raw.replace(LEAD_FILLER_RE, '')
  const lowerRaw = raw.toLowerCase()
  const lowerLead = strippedLead.toLowerCase()

  for (const phrase of phrases) {
    const pLower = phrase.toLowerCase()
    if (!pLower) continue

    // Check start of utterance (with or without leading filler like "嘿/你好")
    for (const [src, low] of [[strippedLead, lowerLead], [raw, lowerRaw]]) {
      if (low.startsWith(pLower)) {
        const rest = src.slice(phrase.length).replace(TRAIL_PUNCT_RE, '').trim()
        return { matched: true, wakeOnly: rest.length === 0, phrase, command: rest }
      }
    }

    // Also allow wake word within the first 12 characters (e.g. ASR prefix noise / filler words)
    const idx = lowerRaw.indexOf(pLower)
    if (idx > 0 && idx <= 12) {
      const rest = raw.slice(idx + phrase.length).replace(TRAIL_PUNCT_RE, '').trim()
      return { matched: true, wakeOnly: rest.length === 0, phrase, command: rest }
    }
  }
  return { matched: false, wakeOnly: false, phrase: null, command: '' }
}

/** Clean assistant markdown/links/code into crisp natural spoken Chinese for TTS. */
export function sanitizeSpeechText(text, maxChars = 280) {
  const cleaned = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~|>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars)}。`
}
