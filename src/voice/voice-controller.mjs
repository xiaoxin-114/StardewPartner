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
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

import { PERSONA_STYLE_PRESETS } from '../config.mjs'
import { AsrClient } from './asr-client.mjs'
import { EMOTIONS, inferSpeechEmotion } from './emotion.mjs'
import { SentenceChunker } from './stream-speaker.mjs'
import { TtsPlayer } from './tts-player.mjs'
import { computePcm16Rms, matchWakeWord, parseWakePhrases } from './wav.mjs'

const VOICE_DIR = path.dirname(fileURLToPath(import.meta.url))
const WIN_HELPER_PATH = path.join(VOICE_DIR, 'win-audio-helper.ps1')

const MAX_PTT_BYTES = 16000 * 2 * 18 // 18s cap for push-to-talk
const MAX_VAD_BYTES = 16000 * 2 * 8 // 8s cap for wake-word VAD so ambient noise never hangs
const MIN_UTTERANCE_BYTES = 16000 * 2 * 0.35 // 350ms min utterance
const MAX_LOG_ENTRIES = 25

export class VoiceController {
  constructor({
    configManager,
    onUserUtterance,
    getContext = () => ({ gameObservation: null, personaStyle: 'casual' }),
    asrClient = null,
    ttsPlayer = null,
    platform = process.platform,
    now = () => Date.now(),
  }) {
    this.configManager = configManager
    this.onUserUtterance = onUserUtterance
    this.getContext = getContext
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
    this.lastEmotion = 'neutral'
    this.lastEmotionReason = ''
    this.lastTtsProvider = ''
    this.currentRms = 0
    this.peakRms = 0
    this.noiseFloor = 0.004
    this._audioChunksSeen = 0
    this.debugLogPath = configManager?.dataDir ? path.join(configManager.dataDir, 'voice-debug.log') : null
    this._logs = []
    this._streamTurns = new Map() // turnKey -> { chunker, sourceKind, spokenCount, lastPromise }
    this._cancelledTurns = new Set()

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

  _log(event, detail = '') {
    const ts = new Date(this.now()).toTimeString().slice(0, 8)
    const entry = { ts, event, detail: String(detail || '') }
    this._logs.push(entry)
    if (this._logs.length > MAX_LOG_ENTRIES) {
      this._logs.splice(0, this._logs.length - MAX_LOG_ENTRIES)
    }
    if (this.debugLogPath) {
      try {
        fs.appendFileSync(this.debugLogPath, `[${ts}] ${event}${detail ? `: ${detail}` : ''}\n`, 'utf8')
      } catch {
        // best-effort debug log
      }
    }
  }

  _effectiveThresholds(cfg) {
    const base = cfg.wakeWord.vadThreshold
    const start = Math.min(0.45, Math.max(base, this.noiseFloor * 2.2))
    const keep = Math.min(start * 0.85, Math.max(base * 0.65, this.noiseFloor * 1.35))
    return { start, keep }
  }

  status() {
    const cfg = this.configManager.get().voice
    const { start } = this._effectiveThresholds(cfg)
    return {
      enabled: cfg.enabled,
      state: this.state,
      platform: this.platform,
      helper_running: this.helperRunning,
      mic_available: this.micAvailable,
      audio_chunks_seen: this._audioChunksSeen,
      current_rms: Number(this.currentRms.toFixed(4)),
      peak_rms: Number(this.peakRms.toFixed(4)),
      noise_floor: Number(this.noiseFloor.toFixed(4)),
      effective_threshold: Number(start.toFixed(4)),
      wake_word_enabled: cfg.wakeWord.enabled,
      wake_phrase: cfg.wakeWord.phrase,
      wake_aliases: cfg.wakeWord.aliases,
      ptt_enabled: cfg.pushToTalk.enabled,
      ptt_hotkey: cfg.pushToTalk.hotkey,
      ptt_gamepad: cfg.pushToTalk.gamepadButton,
      followup_active: this._followUpUntilMs > this.now(),
      speaking: this.tts.isSpeaking,
      tts_provider: this.lastTtsProvider || cfg.tts?.provider || 'edge',
      streaming_tts: Boolean(cfg.streamingTts),
      emotion_enabled: Boolean(cfg.emotion?.enabled),
      last_emotion: this.lastEmotion,
      last_emotion_label: EMOTIONS[this.lastEmotion]?.label || this.lastEmotion,
      last_emotion_reason: this.lastEmotionReason,
      last_transcript: this.lastTranscript,
      last_triggered_by: this.lastTriggeredBy,
      last_spoken: this.lastSpokenText,
      last_error: this.lastError,
      debug_log_path: this.debugLogPath,
      logs: [...this._logs],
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
      this._log('helper_ready', `mic=${this.micAvailable} vk=${msg.vk} padMask=${msg.padMask}`)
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
      // Barge-in: immediately interrupt ongoing TTS playback AND silence any active streaming turn!
      for (const k of this._streamTurns.keys()) this._cancelledTurns.add(k)
      this._streamTurns.clear()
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
      this._log('ptt_end', `source=${source} 时长=${(pcm.length / 32000).toFixed(2)}s，开始 ASR 识别`)
      void this.processUtterancePcm(pcm, { source: `ptt:${source}`, requireWakeWord: false })
    } else {
      this._log('ptt_short', `source=${source} 录音过短(${(pcm.length / 32000).toFixed(2)}s)，已忽略`)
      this.state = 'standby'
    }
  }

  /** Feed a 100ms PCM16LE audio chunk from microphone capture. */
  handleAudioChunk(pcmChunk) {
    const cfg = this.configManager.get().voice
    if (!cfg.enabled || !pcmChunk || pcmChunk.length === 0) return

    this._audioChunksSeen += 1
    const rms = computePcm16Rms(pcmChunk)
    this.currentRms = rms
    this.peakRms = Math.max(rms, this.peakRms * 0.96)

    if (this._pttActive) {
      if (this._pttBytes < MAX_PTT_BYTES) {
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

    const nowMs = this.now()
    const { start: startThreshold, keep: keepThreshold } = this._effectiveThresholds(cfg)

    if (!this._vadSpeaking) {
      // Smoothly adapt ambient noise floor while idle (ignore loud spikes)
      if (rms < startThreshold) {
        const clamped = Math.min(rms, 0.08)
        this.noiseFloor = this.noiseFloor * 0.94 + clamped * 0.06
      }
      this._preRollChunks.push(pcmChunk)
      if (this._preRollChunks.length > 3) this._preRollChunks.shift()

      if (rms >= startThreshold) {
        this._vadSpeaking = true
        this._vadChunks = [...this._preRollChunks]
        this._vadBytes = this._vadChunks.reduce((acc, b) => acc + b.length, 0)
        this._vadLastVoiceMs = nowMs
        this.state = 'listening_vad'
        this._log('vad_start', `rms=${rms.toFixed(4)} floor=${this.noiseFloor.toFixed(4)} thr=${startThreshold.toFixed(4)}`)
      }
      return
    }

    this._vadChunks.push(pcmChunk)
    this._vadBytes += pcmChunk.length
    if (rms >= keepThreshold) {
      this._vadLastVoiceMs = nowMs
    }

    const silentLongEnough = nowMs - this._vadLastVoiceMs >= cfg.wakeWord.silenceMs
    const hitCap = this._vadBytes >= MAX_VAD_BYTES
    if (silentLongEnough || hitCap) {
      const pcm = Buffer.concat(this._vadChunks)
      this._resetVad()
      if (pcm.length >= MIN_UTTERANCE_BYTES) {
        const reason = hitCap ? '达到8秒上限' : '停顿判尾'
        this._log('vad_end', `${reason}，时长=${(pcm.length / 32000).toFixed(2)}s，开始 ASR 识别`)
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
      this._log('asr_ok', `[${source}] 「${transcript || '(空)'}」`)
    } catch (err) {
      this.lastError = err?.message || '语音识别失败'
      this._log('asr_err', `[${source}] ${this.lastError}`)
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
        this._log('wake_miss', `未命中唤醒词(${phrases.join('/')})：「${text}」`)
        return { handled: false, reason: 'no_wake_word', transcript: text }
      }
      if (cfg.chimeOnWake) {
        void this.tts.playChime()
      }
      if (matched.wakeOnly) {
        this.lastTriggeredBy = `wake:${matched.phrase}`
        this._log('wake_hit', `命中「${matched.phrase}」，开启 ${cfg.followUpWindowSeconds}s 追问窗口`)
        this._openFollowUpWindow()
        return { handled: true, wakeOnly: true, phrase: matched.phrase }
      }
      commandText = matched.command
      triggerKind = `wake_oneshot:${matched.phrase}`
      this._log('wake_oneshot', `命中「${matched.phrase}」-> 发送：「${commandText}」`)
    }

    this._clearFollowUp()
    this.lastTriggeredBy = triggerKind
    this.state = 'standby'
    if (typeof this.onUserUtterance === 'function') {
      if (!triggerKind.startsWith('wake_oneshot:')) {
        this._log('send_dsh', `[${triggerKind}] 「${commandText}」`)
      }
      await this.onUserUtterance(commandText, { source: triggerKind, rawTranscript: text })
    }
    return { handled: true, wakeOnly: false, command: commandText, source: triggerKind }
  }

  _resolveEffectiveTtsConfig() {
    const full = this.configManager.get()
    const voiceCfg = full.voice
    const ttsCfg = {
      ...voiceCfg.tts,
      emotionIntensity: voiceCfg.emotion?.intensity ?? 1.0,
    }
    if (voiceCfg.linkPersonaVoice && ttsCfg.provider === 'edge') {
      const styleMeta = PERSONA_STYLE_PRESETS[full.chat?.personaStyle || 'casual']
      if (styleMeta?.edgeVoice) {
        ttsCfg.edgeVoice = styleMeta.edgeVoice
      }
    }
    return { voiceCfg, ttsCfg, personaStyle: full.chat?.personaStyle || 'casual' }
  }

  _inferEmotionFor(text, { explicitEmotion = null, sourceKind = 'reply' } = {}) {
    const { voiceCfg, personaStyle } = this._resolveEffectiveTtsConfig()
    if (explicitEmotion && Object.prototype.hasOwnProperty.call(EMOTIONS, explicitEmotion)) {
      return { emotion: explicitEmotion, reason: 'explicit', enabled: true }
    }
    if (!voiceCfg.emotion?.enabled) {
      return { emotion: 'neutral', reason: 'disabled', enabled: false }
    }
    const ctxInfo = this.getContext ? (this.getContext() || {}) : {}
    const res = inferSpeechEmotion({
      text,
      gameObservation: ctxInfo.gameObservation || null,
      personaStyle: ctxInfo.personaStyle || personaStyle,
      sourceKind,
    })
    return { ...res, enabled: true }
  }

  /** Begin an incremental streaming TTS turn (called on `agent/assistant-stream` `start`). */
  beginStreamTurn(turnKey, { sourceKind = 'reply' } = {}) {
    this._cancelledTurns.delete(turnKey)
    this._streamTurns.set(turnKey, {
      chunker: new SentenceChunker(),
      sourceKind,
      spokenCount: 0,
      lastPromise: null,
    })
  }

  /** Feed incremental assistant `text-delta` for sentence-by-sentence low-latency playback. */
  pushStreamDelta(turnKey, delta) {
    if (!delta || this._cancelledTurns.has(turnKey)) return
    const { voiceCfg } = this._resolveEffectiveTtsConfig()
    if (!voiceCfg.enabled || !voiceCfg.speakReplies || !voiceCfg.streamingTts) return
    const turn = this._streamTurns.get(turnKey)
    if (!turn) return
    const sentences = turn.chunker.push(delta)
    for (const sentence of sentences) {
      turn.spokenCount += 1
      turn.lastPromise = this._enqueueSentence(sentence, { sourceKind: turn.sourceKind })
    }
  }

  /** Cancel an in-progress streaming turn (e.g. when the LLM starts emitting a tool call). */
  cancelStreamTurn(turnKey) {
    this._cancelledTurns.add(turnKey)
    this._streamTurns.delete(turnKey)
  }

  /** Finalize an assistant turn: flush trailing streamed fragment or speak full non-streamed text. */
  async endStreamTurn(turnKey, { hasToolCall = false, fullText = '', openFollowUp = true, sourceKind = 'reply' } = {}) {
    const turn = this._streamTurns.get(turnKey)
    this._streamTurns.delete(turnKey)
    if (this._cancelledTurns.has(turnKey)) {
      this._cancelledTurns.delete(turnKey)
      return { spoken: false, aborted: true }
    }
    if (hasToolCall) return { spoken: false, skipped: true }

    const { voiceCfg } = this._resolveEffectiveTtsConfig()
    if (!voiceCfg.enabled || !voiceCfg.speakReplies) return { spoken: false, skipped: true }

    if (voiceCfg.streamingTts && turn) {
      const rest = turn.chunker.flush()
      for (const sentence of rest) {
        turn.spokenCount += 1
        turn.lastPromise = this._enqueueSentence(sentence, { sourceKind: turn.sourceKind || sourceKind })
      }
      if (turn.spokenCount > 0 && turn.lastPromise) {
        const res = await turn.lastPromise
        if (res?.spoken && openFollowUp && voiceCfg.enabled && voiceCfg.followUpWindowSeconds > 0) {
          this._openFollowUpWindow()
        } else if (this.state === 'speaking') {
          this.state = 'standby'
        }
        return res
      }
      return { spoken: false, skipped: true }
    }

    return this.speakReply(fullText, { openFollowUp, sourceKind })
  }

  async _enqueueSentence(sentence, { explicitEmotion = null, sourceKind = 'reply' } = {}) {
    const { ttsCfg } = this._resolveEffectiveTtsConfig()
    const emo = this._inferEmotionFor(sentence, { explicitEmotion, sourceKind })
    this.state = 'speaking'
    this.lastSpokenText = sentence.slice(0, 280)
    this.lastEmotion = emo.emotion
    this.lastEmotionReason = emo.reason
    try {
      const res = await this.tts.speak(sentence, ttsCfg, {
        emotion: emo.emotion,
        emotionEnabled: emo.enabled,
      })
      this.lastTtsProvider = res?.provider || ttsCfg.provider
      if (res?.fallbackFrom) {
        this._log('tts_fallback', `${res.fallbackFrom} 失败(${res.fallbackReason}) -> 已降级系统语音`)
      } else {
        this._log('tts_ok', `[${this.lastTtsProvider}/${emo.emotion}] 「${sentence.slice(0, 48)}」`)
      }
      this.lastError = null
      return res
    } catch (err) {
      this.lastError = err?.message || '语音播报失败'
      this._log('tts_err', `[${ttsCfg.provider}] ${this.lastError}`)
      if (this.state === 'speaking') this.state = 'standby'
      return { spoken: false, error: this.lastError }
    }
  }

  /** Speak an assistant reply (or proactive reminder) and open the follow-up window afterward. */
  async speakReply(text, { openFollowUp = true, emotion = null, sourceKind = 'reply' } = {}) {
    const { voiceCfg } = this._resolveEffectiveTtsConfig()
    if (!voiceCfg.enabled || !voiceCfg.speakReplies) return { spoken: false, skipped: true }
    const clean = String(text || '').trim()
    if (!clean) return { spoken: false, skipped: true }

    const res = await this._enqueueSentence(clean, { explicitEmotion: emotion, sourceKind })
    if (res?.spoken && openFollowUp && voiceCfg.enabled && voiceCfg.followUpWindowSeconds > 0) {
      this._openFollowUpWindow()
    } else if (this.state === 'speaking') {
      this.state = 'standby'
    }
    return res
  }

  /** One-click TTS self-test callable from the status dashboard even while voice.enabled=false. */
  async testSpeak(sampleText = '你好呀，我是星露谷陪玩小星！快两点了记得回家睡觉哦！', { emotion = null } = {}) {
    const { ttsCfg } = this._resolveEffectiveTtsConfig()
    const emo = this._inferEmotionFor(sampleText, { explicitEmotion: emotion })
    this.lastSpokenText = sampleText
    this.lastEmotion = emo.emotion
    this.lastEmotionReason = emo.reason
    try {
      const res = await this.tts.speak(sampleText, ttsCfg, {
        emotion: emo.emotion,
        emotionEnabled: emo.enabled,
      })
      this.lastTtsProvider = res?.provider || ttsCfg.provider
      this.lastError = null
      return { ok: true, emotion: emo.emotion, ...res }
    } catch (err) {
      this.lastError = err?.message || '语音测试失败'
      this._log('tts_test_err', `[${ttsCfg.provider}] ${this.lastError}`)
      return { ok: false, message: this.lastError }
    }
  }
}
