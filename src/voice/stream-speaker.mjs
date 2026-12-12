/**
 * Streaming Sentence Chunker for low-latency incremental TTS playback (Phase 3).
 *
 * Feeds live `text-delta` chunks from `agent/assistant-stream` and emits speakable
 * sentences as soon as natural punctuation arrives, so sentence #1 begins TTS
 * synthesis and playback while the LLM is still generating sentence #2.
 */

import { sanitizeSpeechText } from './wav.mjs'

const HARD_SPLIT_RE = /([。！？!?；;\n]+)/u
const SOFT_SPLIT_RE = /([，,、：:]+)/u

export class SentenceChunker {
  constructor({ minChars = 12, maxSoftChars = 42 } = {}) {
    this.minChars = minChars
    this.maxSoftChars = maxSoftChars
    this._buffer = ''
  }

  /** Push a new text delta and return 0 or more complete sentences ready to synthesize. */
  push(delta) {
    if (!delta) return []
    this._buffer += String(delta)
    const ready = []

    while (true) {
      const hardMatch = HARD_SPLIT_RE.exec(this._buffer)
      if (hardMatch) {
        const endIdx = hardMatch.index + hardMatch[0].length
        const candidate = this._buffer.slice(0, endIdx)
        const clean = sanitizeSpeechText(candidate)
        if (clean.length >= this.minChars || hardMatch[0].includes('\n')) {
          this._buffer = this._buffer.slice(endIdx)
          if (clean) ready.push(clean)
          continue
        }
        // Very short fragment (e.g. "嗯。"): wait unless buffer grows past minChars * 2
        if (this._buffer.length > endIdx) {
          const restMatch = HARD_SPLIT_RE.exec(this._buffer.slice(endIdx))
          if (restMatch) {
            const end2 = endIdx + restMatch.index + restMatch[0].length
            const merged = sanitizeSpeechText(this._buffer.slice(0, end2))
            this._buffer = this._buffer.slice(end2)
            if (merged) ready.push(merged)
            continue
          }
        }
        break
      }

      if (this._buffer.length >= this.maxSoftChars) {
        const softMatch = SOFT_SPLIT_RE.exec(this._buffer.slice(this.minChars))
        if (softMatch) {
          const endIdx = this.minChars + softMatch.index + softMatch[0].length
          const clean = sanitizeSpeechText(this._buffer.slice(0, endIdx))
          this._buffer = this._buffer.slice(endIdx)
          if (clean) ready.push(clean)
          continue
        }
      }
      break
    }

    return ready
  }

  /** Flush any trailing text remaining when the assistant stream finishes. */
  flush() {
    const clean = sanitizeSpeechText(this._buffer)
    this._buffer = ''
    return clean ? [clean] : []
  }

  reset() {
    this._buffer = ''
  }
}
