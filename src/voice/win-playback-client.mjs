/**
 * Node.js client for the persistent Windows Audio Playback Helper (`win-playback-helper.ps1`).
 *
 * Keeps ONE warm PowerShell/C# playback process alive on Windows:
 *   - Real-time PCM streaming directly to Windows speaker via `winmm.dll` `waveOut` (zero temp files, zero sentence gap)
 *   - Warm MP3/WAV file playback with zero PowerShell cold-start overhead (~0.8s saved per sentence)
 *   - Instant <15ms barge-in `stop()`
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const VOICE_DIR = path.dirname(fileURLToPath(import.meta.url))
const WIN_PLAYER_PATH = path.join(VOICE_DIR, 'win-playback-helper.ps1')

export class WinPlaybackClient {
  constructor({ platform = process.platform } = {}) {
    this.platform = platform
    this._proc = null
    this._readyPromise = null
    this._pending = new Map() // id -> { resolve, reject }
    this._disposed = false
  }

  get isAvailable() {
    return this.platform === 'win32' && !this._disposed
  }

  get isRunning() {
    return Boolean(this._proc && !this._proc.killed)
  }

  async ensureStarted() {
    if (!this.isAvailable) return false
    if (this._readyPromise && this._proc && !this._proc.killed) {
      return this._readyPromise
    }

    this._readyPromise = new Promise((resolve) => {
      try {
        const child = spawn('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
          '-File', WIN_PLAYER_PATH,
        ], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
        this._proc = child
        // Prevent uncaught EPIPE crashes if PowerShell exits while writes are in flight (e.g. during plugin disable/dispose)
        child.stdin?.on('error', () => {})
        child.stdout?.on('error', () => {})
        child.stderr?.on('error', () => {})
        let resolved = false
        const done = (ok) => {
          if (resolved) return
          resolved = true
          clearTimeout(timer)
          resolve(ok)
        }
        const timer = setTimeout(() => done(false), 8000)

        const rl = readline.createInterface({ input: child.stdout })
        rl.on('line', (line) => {
          if (!line.trim()) return
          let msg
          try { msg = JSON.parse(line) } catch { return }
          if (msg.type === 'ready') {
            done(true)
            return
          }
          if (msg.id && this._pending.has(msg.id)) {
            const waiter = this._pending.get(msg.id)
            this._pending.delete(msg.id)
            if (msg.type === 'error') {
              waiter.reject(new Error(msg.message || 'Windows 音频播放错误'))
            } else {
              waiter.resolve({ aborted: Boolean(msg.aborted) })
            }
          }
        })

        child.once('error', () => {
          done(false)
          this._rejectAll(new Error('Windows 音频播放进程启动失败'))
        })
        child.once('exit', () => {
          rl.close()
          if (this._proc === child) {
            this._proc = null
            this._readyPromise = null
          }
          done(false)
          this._rejectAll(new Error('Windows 音频播放进程已退出'))
        })
      } catch {
        resolve(false)
      }
    })

    return this._readyPromise
  }

  _send(line) {
    if (this._proc && !this._proc.killed && this._proc.stdin && !this._proc.stdin.destroyed && this._proc.stdin.writable) {
      try {
        this._proc.stdin.write(`${line}\n`, () => {
          // Ignore async EPIPE/broken-pipe errors when helper exits concurrently
        })
        return true
      } catch {
        return false
      }
    }
    return false
  }

  _rejectAll(err) {
    for (const [, waiter] of this._pending) {
      waiter.reject(err)
    }
    this._pending.clear()
  }

  /** Begin a real-time PCM stream directly to Windows `waveOut` speaker. */
  async startPcmStream(id, { sampleRate = 24000, channels = 1, bits = 16 } = {}) {
    const ok = await this.ensureStarted()
    if (!ok) return false
    return this._send(`PCM_START|${id}|${sampleRate}|${channels}|${bits}`)
  }

  /** Push a raw PCM16LE audio chunk immediately to the active `waveOut` stream. */
  writePcmChunk(id, pcmBuffer) {
    if (!pcmBuffer || pcmBuffer.length === 0) return false
    return this._send(`PCM_CHUNK|${id}|${pcmBuffer.toString('base64')}`)
  }

  /** Mark end of PCM input and await speaker drain completion (or instant barge-in abort). */
  endPcmStream(id, { signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        this.stop()
        resolve({ aborted: true })
        return
      }
      const onAbort = () => {
        this._pending.delete(id)
        this.stop()
        resolve({ aborted: true })
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this._pending.set(id, {
        resolve: (res) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(res)
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
      })
      if (!this._send(`PCM_END|${id}`)) {
        this._pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        resolve({ aborted: true })
      }
    })
  }

  /** Play an MP3 or WAV file inside the warm persistent PowerShell helper (no cold-start delay). */
  async playFile(id, filePath, format = 'mp3', { signal } = {}) {
    const ok = await this.ensureStarted()
    if (!ok) return null
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        resolve({ aborted: true })
        return
      }
      const onAbort = () => {
        this._pending.delete(id)
        this.stop()
        resolve({ aborted: true })
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this._pending.set(id, {
        resolve: (res) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(res)
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
      })
      if (!this._send(`PLAY_FILE|${id}|${format}|${filePath}`)) {
        this._pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        resolve({ aborted: true })
      }
    })
  }

  /** Instant <15ms barge-in stop: calls `waveOutReset` + stops MediaPlayer/SoundPlayer. */
  stop() {
    this._send('STOP')
    for (const [id, waiter] of this._pending) {
      waiter.resolve({ aborted: true })
      this._pending.delete(id)
    }
  }

  dispose() {
    this._disposed = true
    for (const [id, waiter] of this._pending) {
      waiter.resolve({ aborted: true })
      this._pending.delete(id)
    }
    const proc = this._proc
    this._proc = null
    this._readyPromise = null
    if (proc) {
      try {
        if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
          proc.stdin.end('QUIT\n', () => {})
        }
      } catch { /* ignore */ }
      const forceKill = setTimeout(() => {
        try { if (!proc.killed) proc.kill() } catch { /* ignore */ }
      }, 150)
      forceKill.unref?.()
    }
  }
}
