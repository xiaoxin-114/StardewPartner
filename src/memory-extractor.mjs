/**
 * Asynchronous background memory extractor (Phase 2).
 * Scans finished user+assistant exchanges during idle gaps to silently save clear
 * long-term player preferences without adding any latency to the main reply.
 */

import { STANDARD_PREFERENCE_SCOPES } from './domain.mjs'

const EXTRACT_PROMPT =
  '你是后台记忆提炼器。阅读一轮玩家与星露谷陪玩助手的对话，只在玩家明确表达了长期偏好（例如说话风格、剧透政策、主动插话频率、本档玩法路线或称呼偏好）且尚未记录时，返回 JSON：{"preferences":[{"key":"reply_style|spoiler_policy|proactivity_level|addressing|playstyle_focus","value":"简短值"}]}。如果只是普通闲聊、单次提问或临时操作，必须返回 {"preferences":[]}。只输出 JSON，不要解释或 Markdown。'

export class MemoryExtractor {
  constructor({ configManager, runtime, llmRunner = null }) {
    this.configManager = configManager
    this.runtime = runtime
    this.llmRunner = llmRunner
    this._running = false
    this._queue = []
    this.extractedCount = 0
  }

  enqueue(userText, assistantText) {
    const cfg = this.configManager.get()
    if (!cfg.memory?.autoExtract || !this.llmRunner) return
    const u = String(userText || '').trim()
    const a = String(assistantText || '').trim()
    if (u.length < 4 || u.startsWith('[') || !a) return
    this._queue.push({ userText: u.slice(0, 600), assistantText: a.slice(0, 600) })
    if (this._queue.length > 5) this._queue.shift()
    if (!this._running) {
      void this._drain()
    }
  }

  async _drain() {
    this._running = true
    try {
      while (this._queue.length > 0) {
        const item = this._queue.shift()
        await this.extractOnce(item.userText, item.assistantText)
      }
    } finally {
      this._running = false
    }
  }

  async extractOnce(userText, assistantText) {
    const cfg = this.configManager.get()
    if (!cfg.memory?.autoExtract || !this.llmRunner) return []
    const brief = this.runtime.getBrief(null)
    const existingKeys = new Set((brief.preferences || []).map(p => `${p.key}=${p.value}`))

    const payload = {
      existing_preferences: brief.preferences || [],
      user: userText,
      assistant: assistantText,
    }
    let raw = ''
    try {
      raw = await this.llmRunner(EXTRACT_PROMPT, JSON.stringify(payload), cfg.memory.extractModel || '')
    } catch {
      return []
    }
    const match = /\{[\s\S]*\}/.exec(String(raw || '').trim())
    if (!match) return []
    let parsed
    try {
      parsed = JSON.parse(match[0])
    } catch {
      return []
    }
    const list = Array.isArray(parsed?.preferences) ? parsed.preferences : []
    const saved = []
    for (const item of list.slice(0, 3)) {
      const key = String(item?.key || '').trim()
      const value = String(item?.value || '').trim()
      if (!key || !value || !(key in STANDARD_PREFERENCE_SCOPES) || key === 'custom') continue
      if (existingKeys.has(`${key}=${value}`)) continue
      const scope = STANDARD_PREFERENCE_SCOPES[key] || 'global'
      try {
        const res = await this.runtime.handleSetPreference({ op: 'set', key, value, scope })
        if (res?.status === 'ok') {
          saved.push({ key, value, scope })
          this.extractedCount += 1
        }
      } catch {
        // ignore e.g. save-scoped pref when offline
      }
    }
    return saved
  }
}
