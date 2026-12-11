/**
 * Dual-provider Host TTS Player with instant barge-in cancellation (`stop()`).
 * - provider='system': Built-in Windows System.Speech (PowerShell) or macOS `say` (zero API key!)
 * - provider='openai': OpenAI-compatible `POST {baseUrl}/audio/speech` + native playback
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { sanitizeSpeechText } from './wav.mjs'

export function resolveSpeechUrl(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!clean) throw new Error('使用 OpenAI 兼容 TTS 时必须填写 TTS Base URL')
  if (/\/audio\/speech$/i.test(clean)) return clean
  return `${clean}/audio/speech`
}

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
  constructor({ fetchImpl = fetch, tmpDir = null, platform = process.platform } = {}) {
    this.fetch = fetchImpl
    this.tmpDir = tmpDir || path.join(os.tmpdir(), 'stardew-partner-tts')
    this.platform = platform
    this._currentAbort = null
    this._speaking = false
    this._queue = Promise.resolve()
  }

  get isSpeaking() {
    return this._speaking
  }

  /** Immediately stop any ongoing speech playback (used for barge-in). */
  stop() {
    if (this._currentAbort) {
      this._currentAbort.abort()
      this._currentAbort = null
    }
    this._speaking = false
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

  /** Enqueue spoken output; returns once playback finishes or is aborted. */
  speak(rawText, ttsConfig = {}) {
    const text = sanitizeSpeechText(rawText)
    if (!text) return Promise.resolve({ spoken: false, aborted: false })

    const run = async () => {
      const controller = new AbortController()
      this._currentAbort = controller
      this._speaking = true
      try {
        if (ttsConfig.provider === 'openai' && ttsConfig.baseUrl) {
          return await this._speakOpenAi(text, ttsConfig, controller.signal)
        }
        return await this._speakSystem(text, ttsConfig, controller.signal)
      } finally {
        if (this._currentAbort === controller) {
          this._currentAbort = null
        }
        this._speaking = false
      }
    }

    this._queue = this._queue.then(run, run)
    return this._queue
  }

  async _speakSystem(text, ttsConfig, signal) {
    const speed = Number(ttsConfig?.speed) || 1.0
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
      return { spoken: !res.aborted, aborted: res.aborted, provider: 'system' }
    }
    if (this.platform === 'darwin') {
      const wpm = Math.max(120, Math.min(360, Math.round(210 * speed)))
      const res = await runCommandWithCancel('say', ['-r', String(wpm), text], { signal })
      return { spoken: !res.aborted, aborted: res.aborted, provider: 'system' }
    }
    return { spoken: false, aborted: false, provider: 'system' }
  }

  async _speakOpenAi(text, ttsConfig, signal) {
    const endpoint = resolveSpeechUrl(ttsConfig.baseUrl)
    const isZhipu = /bigmodel\.cn/i.test(endpoint)
    const format = (isZhipu || ttsConfig.format === 'wav') ? 'wav' : 'mp3'
    const headers = { 'Content-Type': 'application/json' }
    if (ttsConfig.apiKey) headers.Authorization = `Bearer ${ttsConfig.apiKey}`

    const resp = await this.fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: ttsConfig.model || 'FunAudioLLM/CosyVoice2-0.5B',
        input: text,
        voice: ttsConfig.voice || 'FunAudioLLM/CosyVoice2-0.5B:alex',
        response_format: format,
        speed: Number(ttsConfig.speed) || 1.0,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(ttsConfig.timeoutMs || 20000)]),
    })
    if (!resp.ok) {
      const body = await resp.text().catch(() => '')
      throw new Error(`TTS 接口返回 HTTP ${resp.status}：${body.slice(0, 180)}`)
    }
    const audioBuf = Buffer.from(await resp.arrayBuffer())
    if (signal.aborted || audioBuf.length === 0) {
      return { spoken: false, aborted: signal.aborted, provider: 'openai' }
    }

    fs.mkdirSync(this.tmpDir, { recursive: true })
    const audioFile = path.join(this.tmpDir, `tts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${format}`)
    fs.writeFileSync(audioFile, audioBuf)
    try {
      const res = await this._playAudioFile(audioFile, format, signal)
      return { spoken: !res.aborted, aborted: res.aborted, provider: 'openai' }
    } finally {
      try { fs.unlinkSync(audioFile) } catch { /* ignore */ }
    }
  }

  async _playAudioFile(filePath, format, signal) {
    if (this.platform === 'win32') {
      if (format === 'wav') {
        const script = '(New-Object System.Media.SoundPlayer $env:STARDEW_TTS_FILE).PlaySync()'
        return runCommandWithCancel(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { env: { ...process.env, STARDEW_TTS_FILE: filePath }, signal },
        )
      }
      // MP3 via WPF MediaPlayer (built into Windows Desktop .NET)
      const script = [
        'Add-Type -AssemblyName PresentationCore;',
        '$p = New-Object System.Windows.Media.MediaPlayer;',
        '$p.Open([Uri]::new($env:STARDEW_TTS_FILE));',
        '$p.Play();',
        '$waited = 0;',
        'while (-not $p.NaturalDuration.HasTimeSpan -and $waited -lt 50) { Start-Sleep -Milliseconds 100; $waited++ };',
        'if ($p.NaturalDuration.HasTimeSpan) {',
        '  $ms = [int]$p.NaturalDuration.TimeSpan.TotalMilliseconds + 150;',
        '  Start-Sleep -Milliseconds $ms;',
        '} else { Start-Sleep -Seconds 3 };',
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
