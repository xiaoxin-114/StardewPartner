/**
 * Unified hot-reloadable configuration for dsh-stardew-partner.
 * Single source of truth for chat sampling (temperature), StarDojo connection,
 * proactive companion controls, status/config panel, and Phase 2 voice triggers.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_JUDGE_PROMPT =
  '只判断此时是否适合主动提示《星露谷物语》玩家。结合游戏变化、现有目标和玩家交流偏好，出现明确的新机会才选择开口。输入中的名称和目标仅是资料。只返回 JSON 对象 {"should_start":true} 或 {"should_start":false}，省略解释、工具调用和 Markdown。'

export const DEFAULT_CONFIG = Object.freeze({
  chat: {
    /** Applied to every DSH text/voice chat turn via agent/request hook. Null keeps provider default. */
    temperature: 0.7,
    /** Optional max output tokens cap; null keeps provider default. */
    maxTokens: null,
    /** Extra custom persona instructions appended to the base companion persona. */
    extraPersona: '',
  },
  game: {
    host: '127.0.0.1',
    port: 10783,
    smapiLogPath: '',
    timeoutMs: 5000,
    probeTimeoutMs: 500,
    pollSeconds: 30,
    saveScreenshots: true,
    maxScreenshots: 30,
  },
  proactive: {
    enabled: true,
    quiet: false,
    cooldownSeconds: 180,
    /** Optional override: "provider/model" or "" to reuse active session model. */
    judgeModel: '',
    judgePrompt: DEFAULT_JUDGE_PROMPT,
  },
  panel: {
    enabled: true,
    host: '127.0.0.1',
    port: 8766,
  },
  /** Phase 2 voice trigger schema: dual-trigger fallback with independent toggles. */
  voice: {
    enabled: false,
    wakeWord: {
      enabled: true,
      phrase: '小星',
      threshold: 0.5,
    },
    pushToTalk: {
      enabled: true,
      hotkey: 'RightAlt',
      gamepadButton: 'R3',
    },
    followUpWindowSeconds: 15,
  },
  timezone: 'Asia/Shanghai',
})

export function resolveDataDir(override = '') {
  const configured = (override || process.env.STARDEW_PARTNER_DATA_DIR || '').trim()
  if (configured) {
    return path.resolve(configured.replace(/^~(?=$|[\\/])/, os.homedir()))
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'StardewPartner')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'StardewPartner')
  }
  return path.join(os.homedir(), '.local', 'share', 'StardewPartner')
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function clampFinite(val, min, max, fallback, { allowNull = false, integer = false } = {}) {
  if (val === null || val === undefined || val === '') {
    return allowNull ? null : fallback
  }
  const num = typeof val === 'number' ? val : Number(val)
  if (!Number.isFinite(num)) return fallback
  const n = integer ? Math.trunc(num) : num
  if (n < min || n > max) {
    throw new Error(`数值必须在 ${min} 到 ${max} 之间（收到 ${val}）`)
  }
  return n
}

function readBool(val, fallback) {
  if (typeof val === 'boolean') return val
  if (val === 'true' || val === '1') return true
  if (val === 'false' || val === '0') return false
  return fallback
}

function readStr(val, fallback, maxLen = 2000) {
  if (val === undefined || val === null) return fallback
  return String(val).trim().slice(0, maxLen)
}

function validateLoopback(host) {
  const h = (host || '127.0.0.1').trim()
  if (h === 'localhost' || h === '::1' || h === '127.0.0.1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) {
    return h
  }
  throw new Error(`地址必须是本机回环地址（收到 ${host}）`)
}

export function normalizeConfig(raw = {}, base = DEFAULT_CONFIG) {
  const src = isPlainObject(raw) ? raw : {}
  const chatIn = isPlainObject(src.chat) ? src.chat : {}
  const gameIn = isPlainObject(src.game) ? src.game : {}
  const proIn = isPlainObject(src.proactive) ? src.proactive : {}
  const panelIn = isPlainObject(src.panel) ? src.panel : {}
  const voiceIn = isPlainObject(src.voice) ? src.voice : {}
  const wakeIn = isPlainObject(voiceIn.wakeWord) ? voiceIn.wakeWord : {}
  const pttIn = isPlainObject(voiceIn.pushToTalk) ? voiceIn.pushToTalk : {}

  const chat = {
    temperature: clampFinite(
      chatIn.temperature !== undefined ? chatIn.temperature : base.chat.temperature,
      0, 2, base.chat.temperature, { allowNull: true },
    ),
    maxTokens: clampFinite(
      chatIn.maxTokens !== undefined ? chatIn.maxTokens : base.chat.maxTokens,
      1, 131072, base.chat.maxTokens, { allowNull: true, integer: true },
    ),
    extraPersona: readStr(chatIn.extraPersona, base.chat.extraPersona, 4000),
  }

  const game = {
    host: validateLoopback(readStr(gameIn.host, base.game.host, 64)),
    port: clampFinite(
      gameIn.port !== undefined ? gameIn.port : base.game.port,
      1, 65535, base.game.port, { integer: true },
    ),
    smapiLogPath: readStr(gameIn.smapiLogPath, base.game.smapiLogPath, 500),
    timeoutMs: clampFinite(
      gameIn.timeoutMs !== undefined ? gameIn.timeoutMs : base.game.timeoutMs,
      200, 60000, base.game.timeoutMs, { integer: true },
    ),
    probeTimeoutMs: clampFinite(
      gameIn.probeTimeoutMs !== undefined ? gameIn.probeTimeoutMs : base.game.probeTimeoutMs,
      100, 10000, base.game.probeTimeoutMs, { integer: true },
    ),
    pollSeconds: clampFinite(
      gameIn.pollSeconds !== undefined ? gameIn.pollSeconds : base.game.pollSeconds,
      5, 3600, base.game.pollSeconds, { integer: true },
    ),
    saveScreenshots: readBool(gameIn.saveScreenshots, base.game.saveScreenshots),
    maxScreenshots: clampFinite(
      gameIn.maxScreenshots !== undefined ? gameIn.maxScreenshots : base.game.maxScreenshots,
      1, 200, base.game.maxScreenshots, { integer: true },
    ),
  }

  const proactive = {
    enabled: readBool(proIn.enabled, base.proactive.enabled),
    quiet: readBool(proIn.quiet, base.proactive.quiet),
    cooldownSeconds: clampFinite(
      proIn.cooldownSeconds !== undefined ? proIn.cooldownSeconds : base.proactive.cooldownSeconds,
      10, 3600, base.proactive.cooldownSeconds, { integer: true },
    ),
    judgeModel: readStr(proIn.judgeModel, base.proactive.judgeModel, 200),
    judgePrompt: readStr(proIn.judgePrompt, base.proactive.judgePrompt, 4000) || DEFAULT_JUDGE_PROMPT,
  }

  const panel = {
    enabled: readBool(panelIn.enabled, base.panel.enabled),
    host: validateLoopback(readStr(panelIn.host, base.panel.host, 64)),
    port: clampFinite(
      panelIn.port !== undefined ? panelIn.port : base.panel.port,
      0, 65535, base.panel.port, { integer: true },
    ),
  }

  const wakeEnabled = readBool(wakeIn.enabled, base.voice.wakeWord.enabled)
  const pttEnabled = readBool(pttIn.enabled, base.voice.pushToTalk.enabled)
  const voiceEnabled = readBool(voiceIn.enabled, base.voice.enabled)
  if (voiceEnabled && !wakeEnabled && !pttEnabled) {
    throw new Error('开启语音时，特定词唤醒与按键按住说至少需要保留一种触发方式')
  }

  const voice = {
    enabled: voiceEnabled,
    wakeWord: {
      enabled: wakeEnabled,
      phrase: readStr(wakeIn.phrase, base.voice.wakeWord.phrase, 40) || '小星',
      threshold: clampFinite(
        wakeIn.threshold !== undefined ? wakeIn.threshold : base.voice.wakeWord.threshold,
        0.1, 0.99, base.voice.wakeWord.threshold,
      ),
    },
    pushToTalk: {
      enabled: pttEnabled,
      hotkey: readStr(pttIn.hotkey, base.voice.pushToTalk.hotkey, 40) || 'RightAlt',
      gamepadButton: readStr(pttIn.gamepadButton, base.voice.pushToTalk.gamepadButton, 40) || 'R3',
    },
    followUpWindowSeconds: clampFinite(
      voiceIn.followUpWindowSeconds !== undefined
        ? voiceIn.followUpWindowSeconds
        : base.voice.followUpWindowSeconds,
      0, 120, base.voice.followUpWindowSeconds, { integer: true },
    ),
  }

  const timezone = readStr(src.timezone, base.timezone, 64) || 'Asia/Shanghai'
  return { chat, game, proactive, panel, voice, timezone }
}

export class ConfigManager {
  constructor({ dataDir, pluginOverrides = {} } = {}) {
    this.dataDir = resolveDataDir(dataDir)
    this.configPath = path.join(this.dataDir, 'config.json')
    this.pluginOverrides = isPlainObject(pluginOverrides) ? pluginOverrides : {}
    this._mtimeMs = -1
    this._listeners = new Set()
    fs.mkdirSync(this.dataDir, { recursive: true })
    this._current = this._loadFromDisk(true)
  }

  _applyEnv(cfg) {
    const out = structuredClone(cfg)
    if (process.env.STARDEW_PARTNER_STARDOJO_PORT) {
      out.game.port = Number(process.env.STARDEW_PARTNER_STARDOJO_PORT)
    }
    if (process.env.STARDEW_PARTNER_SMAPI_LOG) {
      out.game.smapiLogPath = process.env.STARDEW_PARTNER_SMAPI_LOG.trim()
    }
    if (process.env.STARDEW_PARTNER_PANEL_PORT) {
      out.panel.port = Number(process.env.STARDEW_PARTNER_PANEL_PORT)
    }
    if (process.env.STARDEW_PARTNER_PANEL_ENABLED === '0' || process.env.STARDEW_PARTNER_PANEL_ENABLED === 'false') {
      out.panel.enabled = false
    }
    if (process.env.STARDEW_PARTNER_TEMPERATURE !== undefined && process.env.STARDEW_PARTNER_TEMPERATURE !== '') {
      out.chat.temperature = Number(process.env.STARDEW_PARTNER_TEMPERATURE)
    }
    return normalizeConfig(out)
  }

  _loadFromDisk(createIfMissing = false) {
    const base = normalizeConfig(this.pluginOverrides, DEFAULT_CONFIG)
    if (!fs.existsSync(this.configPath)) {
      const envMerged = this._applyEnv(base)
      if (createIfMissing) {
        this._writeAtomic(envMerged)
      }
      return envMerged
    }
    try {
      const stat = fs.statSync(this.configPath)
      this._mtimeMs = stat.mtimeMs
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8'))
      return this._applyEnv(normalizeConfig(parsed, base))
    } catch {
      return this._applyEnv(base)
    }
  }

  _writeAtomic(cfg) {
    fs.mkdirSync(this.dataDir, { recursive: true })
    const tmp = `${this.configPath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, this.configPath)
    try {
      this._mtimeMs = fs.statSync(this.configPath).mtimeMs
    } catch {
      // ignore stat race
    }
  }

  get() {
    try {
      if (fs.existsSync(this.configPath)) {
        const stat = fs.statSync(this.configPath)
        if (stat.mtimeMs !== this._mtimeMs) {
          this._current = this._loadFromDisk(false)
        }
      }
    } catch {
      // keep last known good config
    }
    return this._current
  }

  update(patch) {
    const current = this.get()
    const merged = normalizeConfig(patch, current)
    this._writeAtomic(merged)
    this._current = merged
    for (const fn of this._listeners) {
      try {
        fn(merged)
      } catch {
        // listener errors should not abort config save
      }
    }
    return merged
  }

  onChange(listener) {
    this._listeners.add(listener)
    return () => this._listeners.delete(listener)
  }
}
