/**
 * Host-native Voice Controller for dsh-stardew-partner (Phase 2).
 *
 * Orchestrates:
 *   - Dual trigger fallback: Wake Word (local RMS energy VAD + ASR) & Global Keyboard/Gamepad PTT
 *     (each independently toggleable via config; at least one active when voice.enabled=true)
 *   - Instant barge-in when PTT is pressed while TTS is speaking
 *   - Continuous follow-up listening window (`followUpWindowSeconds`) after assistant replies
 *   - Automatic TTS playback of assistant replies & background proactive/reminder announcements
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

import { AsrClient } from './asr-client.mjs'
import { TtsPlayer } from './tts-player.mjs'
import { computePcm16Rms, matchWakeWord, parseWakePhrases } from './wav.mjs'

const VOICE_DIR = path.dirname(fileURLToPath(import.meta.url))
const WIN_HELPER_PATH = path.join(VOICE_DIR, 'win-audio-helper.ps1')

const MAX_UTTERANCE_BYTES = 16000 * 2 * 18 // 18s cap per utterance
const MIN_UTTERANCE_BYTES = 16000 * 2 * 0.35 // 350ms min utterance

export class VoiceController {
  constructor({
    configManager,
    onUserUtterance,
    asrClient = null,
    ttsPlayer = null,
    platform = process.platform,
    now = () => Date.now(),
  }) {
    this.configManager = configManager
    this.onUserUtterance = onUserUtterance
    this.asr = asrClient || new AsrClient()
    this.tts = ttsPlayer || new TtsPlayer({ platform })
    this.platform = platform
    this.now = now

    this.state = 'disabled' // disabled | standby | listening_ptt | listening_vad | followup | transcribing | speaking
    this.helperRunning = false
    this.micAvailable = false
    this.lastTranscript = ''
    this.lastTriggeredBy = null
    this.lastError = null
    this.lastSpokenText = ''

    this._helperProc = null
    this._pttActive = false
    this._pttChunks = []
    this._pttBytes = 0

    this._vadSpeaking = false
    this._vadChunks = []
    this._vadBytes = 0
    this._vadLastVoiceMs = 0
    this._preRollChunks = []

    this._followUpUntilMs = 0
    this._followUpTimer = null
    this._disposed = false

    this._unsubConfig = configManager.onChange(() => {
      this.reconcile()
    })
  }

  start() {
    this.reconcile()
  }

  dispose() {
    this._disposed = true
    this._unsubConfig?.()
    this._clearFollowUp()
    this.tts.stop()
    this._stopHelper()
    this.state = 'disabled'
  }

  status() {
    const cfg = this.configManager.get().voice
    return {
      enabled: cfg.enabled,
      state: this.state,
      platform: this.platform,
      helper_running: this.helperRunning,
      mic_available: this.micAvailable,
      wake_word_enabled: cfg.wakeWord.enabled,
      wake_phrase: cfg.wakeWord.phrase,
      ptt_enabled: cfg.pushToTalk.enabled,
      ptt_hotkey: cfg.pushToTalk.hotkey,
      ptt_gamepad: cfg.pushToTalk.gamepadButton,
      followup_active: this._followUpUntilMs > this.now(),
      speaking: this.tts.isSpeaking,
      last_transcript: this.lastTranscript,
      last_triggered_by: this.lastTriggeredBy,
      last_spoken: this.lastSpokenText,
      last_error: this.lastError,
    }
  }

  reconcile() {
    if (this._disposed) return
    const cfg = this.configManager.get().voice
    if (!cfg.enabled) {
      this._clearFollowUp()
      this.tts.stop()
      this._stopHelper()
      this.state = 'disabled'
      return
    }
    if (this.state === 'disabled') {
      this.state = 'standby'
    }
    // Restart helper if hotkey / gamepad binding changed on Windows
    if (this.platform === 'win32') {
      const sig = `${cfg.pushToTalk.enabled ? cfg.pushToTalk.hotkey : 'none'}|${cfg.pushToTalk.enabled ? cfg.pushToTalk.gamepadButton : 'none'}|1`
      if (this._helperSig !== sig || !this._helperProc) {
        this._stopHelper()
        this._startWinHelper(cfg, sig)
      }
    }
  }

  _startWinHelper(cfg, sig) {
    this._helperSig = sig
    const hotkey = cfg.pushToTalk.enabled ? cfg.pushToTalk.hotkey : 'none'
    const gamepad = cfg.pushToTalk.enabled ? cfg.pushToTalk.gamepadButton : 'none'
    try {
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', WIN_HELPER_PATH,
        '-Hotkey', hotkey,
        '-GamepadButton', gamepad,
        '-CaptureAudio', '1',
      ], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      this._helperProc = child
      this.helperRunning = true
      this.lastError = null

      const rl = readline.createInterface({ input: child.stdout })
      rl.on('line', (line) => {
        if (!line.trim()) return
        try {
          const msg = JSON.parse(line)
          this._handleHelperEvent(msg)
        } catch {
          // ignore malformed stdout line
        }
      })
      child.stderr?.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim()
        if (text) this.lastError = text.slice(0, 240)
      })
      child.once('exit', () => {
        rl.close()
        if (this._helperProc === child) {
          this._helperProc = null
          this.helperRunning = false
          this.micAvailable = false
        }
      })
    } catch (err) {
      this.helperRunning = false
      this.lastError = err?.message || '无法启动 Windows 音频与按键辅助进程'
    }
  }

  _stopHelper() {
    if (this._helperProc) {
      try { this._helperProc.kill() } catch { /* ignore */ }
      this._helperProc = null
    }
    this._helperSig = null
    this.helperRunning = false
    this.micAvailable = false
    this._pttActive = false
    this._resetVad()
  }

  _handleHelperEvent(msg) {
    if (msg.type === 'ready') {
      this.micAvailable = Boolean(msg.mic)
      return
    }
    if (msg.type === 'ptt') {
      this.handlePttSignal(Boolean(msg.pressed), msg.source || 'hotkey')
      return
    }
    if (msg.type === 'audio' && typeof msg.pcm === 'string') {
      const pcm = Buffer.from(msg.pcm, 'base64')
      this.handleAudioChunk(pcm)
    }
  }

  _clearFollowUp() {
    this._followUpUntilMs = 0
    if (this._followUpTimer) {
      clearTimeout(this._followUpTimer)
      this._followUpTimer = null
    }
  }

  _openFollowUpWindow() {
    const cfg = this.configManager.get().voice
    if (!cfg.enabled || cfg.followUpWindowSeconds <= 0) return
    this._clearFollowUp()
    this._followUpUntilMs = this.now() + cfg.followUpWindowSeconds * 1000
    if (this.state === 'standby' || this.state === 'speaking') {
      this.state = 'followup'
    }
    this._followUpTimer = setTimeout(() => {
      this._followUpUntilMs = 0
      this._followUpTimer = null
      if (this.state === 'followup') {
        this.state = 'standby'
      }
    }, cfg.followUpWindowSeconds * 1000)
  }

  _resetVad() {
    this._vadSpeaking = false
    this._vadChunks = []
    this._vadBytes = 0
    this._vadLastVoiceMs = 0
  }

  /** Handle global keyboard/gamepad Push-to-Talk press/release. */
  handlePttSignal(pressed, source = 'hotkey') {
    const cfg = this.configManager.get().voice
    if (!cfg.enabled || !cfg.pushToTalk.enabled) return

    if (pressed) {
      // Barge-in: immediately interrupt ongoing TTS playback!
      if (this.tts.isSpeaking) {
        this.tts.stop()
      }
      this._clearFollowUp()
      this._resetVad()
      this._pttActive = true
      this._pttChunks = []
      this._pttBytes = 0
      this.state = 'listening_ptt'
      return
    }

    if (!this._pttActive) return
    this._pttActive = false
    const pcm = Buffer.concat(this._pttChunks)
    this._pttChunks = []
    this._pttBytes = 0
    if (pcm.length >= MIN_UTTERANCE_BYTES) {
      void this.processUtterancePcm(pcm, { source: `ptt:${source}`, requireWakeWord: false })
    } else {
      this.state = 'standby'
    }
  }

  /** Feed a 100ms PCM16LE audio chunk from microphone capture. */
  handleAudioChunk(pcmChunk) {
    const cfg = this.configManager.get().voice
    if (!cfg.enabled || !pcmChunk || pcmChunk.length === 0) return

    if (this._pttActive) {
      if (this._pttBytes < MAX_UTTERANCE_BYTES) {
        this._pttChunks.push(pcmChunk)
        this._pttBytes += pcmChunk.length
      }
      return
    }

    // Do not feed self-playback audio back into wake-word VAD while TTS is speaking
    if (this.tts.isSpeaking || this.state === 'transcribing') {
      this._resetVad()
      return
    }

    const inFollowUp = this._followUpUntilMs > this.now()
    if (!cfg.wakeWord.enabled && !inFollowUp) return

    const rms = computePcm16Rms(pcmChunk)
    const nowMs = this.now()
    const threshold = cfg.wakeWord.vadThreshold

    if (!this._vadSpeaking) {
      this._preRollChunks.push(pcmChunk)
      if (this._preRollChunks.length > 3) this._preRollChunks.shift()

      if (rms >= threshold) {
        this._vadSpeaking = true
        this._vadChunks = [...this._preRollChunks]
        this._vadBytes = this._vadChunks.reduce((acc, b) => acc + b.length, 0)
        this._vadLastVoiceMs = nowMs
        this.state = 'listening_vad'
      }
      return
    }

    this._vadChunks.push(pcmChunk)
    this._vadBytes += pcmChunk.length
    if (rms >= threshold * 0.75) {
      this._vadLastVoiceMs = nowMs
    }

    const silentLongEnough = nowMs - this._vadLastVoiceMs >= cfg.wakeWord.silenceMs
    const hitCap = this._vadBytes >= MAX_UTTERANCE_BYTES
    if (silentLongEnough || hitCap) {
      const pcm = Buffer.concat(this._vadChunks)
      this._resetVad()
      if (pcm.length >= MIN_UTTERANCE_BYTES) {
        void this.processUtterancePcm(pcm, {
          source: inFollowUp ? 'followup' : 'wake_word',
          requireWakeWord: !inFollowUp,
        })
      } else {
        this.state = inFollowUp ? 'followup' : 'standby'
      }
    }
  }

  async processUtterancePcm(pcmBuffer, { source = 'wake_word', requireWakeWord = true } = {}) {
    const cfg = this.configManager.get().voice
    this.state = 'transcribing'
    let transcript = ''
    try {
      transcript = await this.asr.transcribePcm16(pcmBuffer, cfg.asr)
      this.lastError = null
    } catch (err) {
      this.lastError = err?.message || '语音识别失败'
      this.state = this._followUpUntilMs > this.now() ? 'followup' : 'standby'
      return { handled: false, error: this.lastError }
    }
    return this.handleTranscript(transcript, { source, requireWakeWord })
  }

  /**
   * Process transcribed text through wake-word / follow-up routing and forward to DSH.
   * Also callable directly from the status panel or unit tests for hardware-free verification.
   */
  async handleTranscript(transcript, { source = 'wake_word', requireWakeWord = true } = {}) {
    const cfg = this.configManager.get().voice
    const text = String(transcript || '').trim()
    this.lastTranscript = text
    if (!text) {
      this.state = this._followUpUntilMs > this.now() ? 'followup' : 'standby'
      return { handled: false, reason: 'empty_transcript' }
    }

    const inFollowUp = this._followUpUntilMs > this.now()
    let commandText = text
    let triggerKind = source

    if (requireWakeWord && !inFollowUp) {
      const phrases = parseWakePhrases(cfg.wakeWord.phrase, cfg.wakeWord.aliases)
      const matched = matchWakeWord(text, phrases)
      if (!matched.matched) {
        this.state = 'standby'
        return { handled: false, reason: 'no_wake_word', transcript: text }
      }
      if (cfg.chimeOnWake) {
        void this.tts.playChime()
      }
      if (matched.wakeOnly) {
        this.lastTriggeredBy = `wake:${matched.phrase}`
        this._openFollowUpWindow()
        return { handled: true, wakeOnly: true, phrase: matched.phrase }
      }
      commandText = matched.command
      triggerKind = `wake_oneshot:${matched.phrase}`
    }

    this._clearFollowUp()
    this.lastTriggeredBy = triggerKind
    this.state = 'standby'
    if (typeof this.onUserUtterance === 'function') {
      await this.onUserUtterance(commandText, { source: triggerKind, rawTranscript: text })
    }
    return { handled: true, wakeOnly: false, command: commandText, source: triggerKind }
  }

  /** Speak an assistant reply (or proactive reminder) and open the follow-up window afterward. */
  async speakReply(text, { openFollowUp = true } = {}) {
    const cfg = this.configManager.get().voice
    if (!cfg.enabled || !cfg.speakReplies) return { spoken: false, skipped: true }
    const clean = String(text || '').trim()
    if (!clean) return { spoken: false, skipped: true }

    this.state = 'speaking'
    this.lastSpokenText = clean.slice(0, 280)
    try {
      const res = await this.tts.speak(clean, cfg.tts)
      this.lastError = null
      if (res.spoken && openFollowUp && cfg.enabled && cfg.followUpWindowSeconds > 0) {
        this._openFollowUpWindow()
      } else if (this.state === 'speaking') {
        this.state = 'standby'
      }
      return res
    } catch (err) {
      this.lastError = err?.message || '语音播报失败'
      if (this.state === 'speaking') this.state = 'standby'
      return { spoken: false, error: this.lastError }
    }
  }

  /** One-click TTS self-test callable from the status dashboard even while voice.enabled=false. */
  async testSpeak(sampleText = '你好，我是星露谷陪玩助手小星，语音播报已经就绪啦！') {
    const cfg = this.configManager.get().voice
    this.lastSpokenText = sampleText
    try {
      const res = await this.tts.speak(sampleText, cfg.tts)
      this.lastError = null
      return { ok: true, ...res }
    } catch (err) {
      this.lastError = err?.message || '语音测试失败'
      return { ok: false, message: this.lastError }
    }
  }
}
