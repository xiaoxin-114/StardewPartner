/**
 * Multi-Provider Host TTS Player with parallel sentence pre-fetching,
 * dynamic emotion adaptation, instant barge-in (`stop()`), and optional offline fallback (Phase 3).
 *
 * Supported providers via pluggable registry (`tts-providers.mjs`):
 *   - 'edge'      : Microsoft Edge Neural TTS (free, zero API key, zh-CN neural voices)
 *   - 'doubao'    : Volcengine Doubao Seed-TTS (V1 & V3 HTTP, native multi-emotion tags)
 *   - 'dashscope' : Alibaba Cloud Bailian / DashScope (Qwen-TTS & CosyVoice REST)
 *   - 'openai'    : OpenAI / SiliconFlow / Zhipu / Local OpenAI-compatible `/audio/speech`
 *   - 'system'    : Offline OS fallback (Windows System.Speech / macOS say)
 */

import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { mapEmotionForProvider } from './emotion.mjs'
import { getTtsProvider, resolveOpenAiSpeechUrl } from './tts-providers.mjs'
import { sanitizeSpeechText } from './wav.mjs'
import { WinPlaybackClient } from './win-playback-client.mjs'

export const resolveSpeechUrl = resolveOpenAiSpeechUrl

function runCommandWithCancel(bin, args, { env = process.env, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ aborted: true })
      return
    }
    const child = spawn(bin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env,
    })
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8') })
    const onAbort = () => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      if (process.platform === 'win32') {
        try { child.kill() } catch { /* ignore */ }
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.once('error', (err) => {
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.once('exit', (code) => {
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) {
        resolve({ aborted: true })
      } else if (code === 0) {
        resolve({ aborted: false })
      } else {
        reject(new Error(stderr.trim() || `${bin} exited with code ${code}`))
      }
    })
  })
}

export class TtsPlayer {
  constructor({ fetchImpl = fetch, tmpDir = null, platform = process.platform, winPlayback = null } = {}) {
    this.fetch = fetchImpl
    this.tmpDir = tmpDir || path.join(os.tmpdir(), 'stardew-partner-tts')
    this.platform = platform
    this.winPlayback = winPlayback || (platform === 'win32' ? new WinPlaybackClient({ platform }) : null)
    this._epoch = 0
    this._activeAbort = null
    this._inFlightSyntheses = new Set()
    this._speaking = false
    this._playQueue = Promise.resolve()
  }

  get isSpeaking() {
    return this._speaking
  }

  /** Immediately stop ongoing speech AND cancel all queued/pre-fetching sentences (barge-in). */
  stop() {
    this._epoch += 1
    if (this._activeAbort) {
      this._activeAbort.abort()
      this._activeAbort = null
    }
    for (const ctrl of this._inFlightSyntheses) {
      try { ctrl.abort() } catch { /* ignore */ }
    }
    this._inFlightSyntheses.clear()
    this.winPlayback?.stop()
    this._speaking = false
  }

  dispose() {
    this.stop()
    this.winPlayback?.dispose()
  }

  /** Play a short chime tone to acknowledge wake word activation. */
  async playChime() {
    try {
      if (this.platform === 'win32') {
        await runCommandWithCancel('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          '[Console]::Beep(880, 90); [Console]::Beep(1174, 110)',
        ])
      }
    } catch {
      // chime is best-effort
    }
  }

  /**
   * Enqueue a sentence for synthesis & playback.
   * Non-system providers begin synthesizing IMMEDIATELY (pre-fetching in parallel while
   * earlier sentences are still playing) and play back strictly in FIFO order!
   */
  speak(rawText, ttsConfig = {}, { emotion = 'neutral', emotionEnabled = true } = {}) {
    const text = sanitizeSpeechText(rawText)
    if (!text) return Promise.resolve({ spoken: false, aborted: false, provider: ttsConfig?.provider || 'edge' })

    const myEpoch = this._epoch
    const providerId = String(ttsConfig?.provider || 'edge').toLowerCase()
    const adapter = getTtsProvider(providerId)

    // Kick off synthesis immediately for network providers so sentence N+1 pre-fetches during sentence N playback
    let synthPromise = null
    let synthController = null
    if (!adapter.isSystem) {
      synthController = new AbortController()
      this._inFlightSyntheses.add(synthController)
      synthPromise = adapter.synthesize({
        text,
        ttsConfig,
        emotion,
        emotionEnabled,
        signal: synthController.signal,
        fetchImpl: this.fetch,
      }).then(
        res => ({ ok: true, res }),
        err => ({ ok: false, err }),
      ).finally(() => {
        this._inFlightSyntheses.delete(synthController)
      })
    }

    const runPlayback = async () => {
      if (myEpoch !== this._epoch) {
        return { spoken: false, aborted: true, provider: providerId }
      }
      const playController = new AbortController()
      this._activeAbort = playController
      this._speaking = true
      try {
        if (adapter.isSystem) {
          return await this._speakSystem(text, ttsConfig, playController.signal, { emotion, emotionEnabled })
        }

        const outcome = await synthPromise
        if (myEpoch !== this._epoch || playController.signal.aborted) {
          return { spoken: false, aborted: true, provider: providerId }
        }
        if (!outcome.ok) {
          // Optional graceful offline fallback to OS system voice
          if (ttsConfig?.fallbackToSystem && this.platform !== 'linux') {
            const fb = await this._speakSystem(text, ttsConfig, playController.signal, { emotion, emotionEnabled })
            return {
              ...fb,
              fallbackFrom: providerId,
              fallbackReason: outcome.err?.message || String(outcome.err),
            }
          }
          throw outcome.err
        }

        const { audio, format, provider, appliedParams = null } = outcome.res
        if (!audio || audio.length === 0 || myEpoch !== this._epoch || playController.signal.aborted) {
          return { spoken: false, aborted: playController.signal.aborted, provider, appliedParams }
        }

        fs.mkdirSync(this.tmpDir, { recursive: true })
        const audioFile = path.join(this.tmpDir, `tts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${format}`)
        fs.writeFileSync(audioFile, audio)
        try {
          const res = await this._playAudioFile(audioFile, format, playController.signal)
          return { spoken: !res.aborted, aborted: res.aborted, provider, emotion, appliedParams }
        } finally {
          try { fs.unlinkSync(audioFile) } catch { /* ignore */ }
        }
      } finally {
        if (this._activeAbort === playController) {
          this._activeAbort = null
        }
        this._speaking = false
      }
    }

    this._playQueue = this._playQueue.then(runPlayback, runPlayback)
    return this._playQueue
  }

  async _speakSystem(text, ttsConfig, signal, { emotion = 'neutral', emotionEnabled = true } = {}) {
    const delta = emotionEnabled ? mapEmotionForProvider('system', emotion).rateDelta : 0
    const speed = Math.max(0.5, Math.min(2.0, (Number(ttsConfig?.speed) || 1.0) + delta))
    if (this.platform === 'win32') {
      const rate = Math.max(-10, Math.min(10, Math.round((speed - 1.0) * 6)))
      const script = [
        'Add-Type -AssemblyName System.Speech;',
        '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
        `$s.Rate = ${rate};`,
        '$zh = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like "zh*" } | Select-Object -First 1;',
        'if ($zh) { $s.SelectVoice($zh.VoiceInfo.Name) };',
        '$s.Speak($env:STARDEW_TTS_TEXT);',
      ].join(' ')
      const res = await runCommandWithCancel(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { env: { ...process.env, STARDEW_TTS_TEXT: text }, signal },
      )
      return { spoken: !res.aborted, aborted: res.aborted, provider: 'system', emotion }
    }
    if (this.platform === 'darwin') {
      const wpm = Math.max(120, Math.min(360, Math.round(210 * speed)))
      const res = await runCommandWithCancel('say', ['-r', String(wpm), text], { signal })
      return { spoken: !res.aborted, aborted: res.aborted, provider: 'system', emotion }
    }
    return { spoken: false, aborted: false, provider: 'system', emotion }
  }

  async _playAudioFile(filePath, format, signal) {
    if (this.platform === 'win32') {
      // Prefer persistent warm Windows playback helper (zero PowerShell cold-start gap!)
      if (this.winPlayback?.isAvailable) {
        try {
          const warmRes = await this.winPlayback.playFile(crypto.randomUUID(), filePath, format, { signal })
          if (warmRes) return warmRes
        } catch {
          // Fall back to one-shot PowerShell below if warm helper failed
        }
      }
      if (format === 'wav') {
        const script = '(New-Object System.Media.SoundPlayer $env:STARDEW_TTS_FILE).PlaySync()'
        return runCommandWithCancel(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { env: { ...process.env, STARDEW_TTS_FILE: filePath }, signal },
        )
      }
      // MP3 via WPF MediaPlayer (built into Windows Desktop .NET), polling actual playback completion cleanly
      const script = [
        'Add-Type -AssemblyName PresentationCore;',
        '$p = New-Object System.Windows.Media.MediaPlayer;',
        '$p.Open([Uri]::new($env:STARDEW_TTS_FILE));',
        '$p.Play();',
        '$waited = 0;',
        'while (-not $p.NaturalDuration.HasTimeSpan -and $waited -lt 60) { Start-Sleep -Milliseconds 50; $waited++ };',
        'if ($p.NaturalDuration.HasTimeSpan) {',
        '  $dur = $p.NaturalDuration.TimeSpan.TotalMilliseconds;',
        '  $elapsed = 0;',
        '  while ($elapsed -lt ($dur + 120)) { Start-Sleep -Milliseconds 60; $elapsed += 60; if ($p.Position.TotalMilliseconds -ge ($dur - 30) -and $elapsed -gt 200) { break } }',
        '} else { Start-Sleep -Seconds 2 };',
        '$p.Close();',
      ].join(' ')
      return runCommandWithCancel(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
        { env: { ...process.env, STARDEW_TTS_FILE: filePath }, signal },
      )
    }
    if (this.platform === 'darwin') {
      return runCommandWithCancel('afplay', [filePath], { signal })
    }
    return { aborted: false }
  }
}
