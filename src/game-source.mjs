/**
 * Read-only access to the original StarDojo TCP bridge (`observe_v2%3`) and SMAPI log,
 * plus pure-Node RGBA->PNG downsampled screenshot encoding.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

export const OBSERVE_REQUEST = Buffer.from('observe_v2%3', 'ascii')
export const FRAME_END = Buffer.from('<EOF>', 'ascii')
export const MAX_FRAME_BYTES = 64 * 1024 * 1024
export const OBSERVATION_FIELDS = new Set([
  'balance', 'energy', 'health', 'inventory', 'game_clock', 'weather', 'location', 'shop', 'crops', 'farm', 'npcs',
])

const LOG_LOADED_RE = /Context: loaded save ['"](?<directory>.+?)['"](?:[.,; ]|$)/
const LOG_TITLE_RE = /Context: returning to title\b/
const LOG_ANCHOR_BYTES = 256
const MAX_LOG_LINE_BYTES = 16 * 1024

export class SourceError extends Error {
  constructor(code, message, { retryable = false, cause = undefined } = {}) {
    super(message)
    this.name = 'SourceError'
    this.code = code
    this.retryable = retryable
    this.causeCode = cause
  }
}

export function defaultSmapiPath() {
  if (process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'StardewValley', 'ErrorLogs', 'SMAPI-latest.txt')
  }
  if (process.platform === 'darwin') {
    const macPath = path.join(os.homedir(), '.config', 'StardewValley', 'ErrorLogs', 'SMAPI-latest.txt')
    return macPath
  }
  return null
}

export class SmapiIdentity {
  constructor(logPath) {
    this.logPath = logPath ? path.resolve(logPath) : null
    this._fileKey = null
    this._offset = 0
    this._anchor = Buffer.alloc(0)
    this._state = { status: 'unknown', directory_name: null, epoch: 0, marker: null, generation: 0 }
  }

  _reset() {
    if (this._fileKey !== null || this._state.status !== 'unknown') {
      const epoch = this._state.epoch + 1
      this._state = { status: 'unknown', directory_name: null, epoch, marker: null, generation: epoch }
    }
    this._fileKey = null
    this._offset = 0
    this._anchor = Buffer.alloc(0)
  }

  _acceptLine(lineBuf) {
    const text = lineBuf.toString('utf8').replace(/^\uFEFF/, '').replace(/\r?\n$/, '')
    const marker = createHash('sha256')
      .update(`${this._fileKey}:${this._offset}:`)
      .update(lineBuf)
      .digest('hex')
      .slice(0, 24)
    const loaded = LOG_LOADED_RE.exec(text)
    if (loaded?.groups?.directory) {
      const directory = loaded.groups.directory.trim()
      if (directory && directory !== '.' && directory !== '..'
          && !directory.includes('/') && !directory.includes('\\')) {
        const epoch = this._state.epoch + 1
        this._state = { status: 'loaded', directory_name: directory, epoch, marker, generation: marker }
      }
      return
    }
    if (LOG_TITLE_RE.test(text)) {
      const epoch = this._state.epoch + 1
      this._state = { status: 'title', directory_name: null, epoch, marker, generation: marker }
    }
  }

  read() {
    if (!this.logPath) return { ...this._state }
    let fd = null
    try {
      fd = fs.openSync(this.logPath, 'r')
      const stat = fs.fstatSync(fd)
      const fileKey = `${stat.dev}:${stat.ino}`
      let replaced = this._fileKey !== fileKey || stat.size < this._offset
      if (!replaced && this._anchor.length > 0) {
        const checkBuf = Buffer.alloc(this._anchor.length)
        fs.readSync(fd, checkBuf, 0, checkBuf.length, this._offset - this._anchor.length)
        replaced = !checkBuf.equals(this._anchor)
      }
      if (replaced) {
        this._reset()
        this._fileKey = fileKey
      }

      const remaining = stat.size - this._offset
      if (remaining > 0) {
        const chunk = Buffer.alloc(remaining)
        const bytesRead = fs.readSync(fd, chunk, 0, remaining, this._offset)
        let pos = 0
        while (pos < bytesRead) {
          const nl = chunk.indexOf(0x0a, pos)
          if (nl === -1) break
          const lineLen = nl - pos + 1
          if (lineLen <= MAX_LOG_LINE_BYTES) {
            this._acceptLine(chunk.subarray(pos, nl + 1))
          }
          pos = nl + 1
          this._offset += lineLen
        }
      }

      const anchorStart = Math.max(0, this._offset - LOG_ANCHOR_BYTES)
      const anchorLen = this._offset - anchorStart
      if (anchorLen > 0) {
        this._anchor = Buffer.alloc(anchorLen)
        fs.readSync(fd, this._anchor, 0, anchorLen, anchorStart)
      } else {
        this._anchor = Buffer.alloc(0)
      }
    } catch {
      this._reset()
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd) } catch { /* ignore */ }
      }
    }
    return { ...this._state }
  }
}

function isInt(value, min, max = Infinity) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function plainText(value, maxLen = 240) {
  if (typeof value === 'string' && value.trim()) {
    return value.trim().slice(0, maxLen)
  }
  return null
}

export function projectObservation(raw, fields) {
  const fieldSet = new Set(fields)
  const player = raw && typeof raw.Player === 'object' && raw.Player ? raw.Player : {}
  const clock = raw && typeof raw.GameState === 'object' && raw.GameState ? raw.GameState : {}
  const location = plainText(player.Location)
  const result = {}

  if (fieldSet.has('balance') && isInt(player.Money, 0)) {
    result.balance = player.Money
  }
  if (fieldSet.has('energy')) {
    const cur = Number.isFinite(player.Energy) ? Math.round(player.Energy)
      : (Number.isFinite(player.Stamina) ? Math.round(player.Stamina) : null)
    const max = Number.isFinite(player.MaxEnergy) ? Math.round(player.MaxEnergy)
      : (Number.isFinite(player.MaxStamina) ? Math.round(player.MaxStamina) : null)
    if (cur !== null && cur >= 0) {
      result.energy = cur
      if (max !== null && max > 0) result.max_energy = max
    }
  }
  if (fieldSet.has('health')) {
    const cur = Number.isFinite(player.Health) ? Math.round(player.Health) : null
    const max = Number.isFinite(player.MaxHealth) ? Math.round(player.MaxHealth) : null
    if (cur !== null && cur >= 0) {
      result.health = cur
      if (max !== null && max > 0) result.max_health = max
    }
  }
  if (fieldSet.has('location') && location) {
    result.location = location
  }
  if (fieldSet.has('game_clock')) {
    const year = clock.Year
    const season = clock.Season
    const day = clock.DayOfMonth
    const time = clock.Time
    if (
      isInt(year, 1)
      && typeof season === 'string'
      && ['spring', 'summer', 'fall', 'winter'].includes(season)
      && isInt(day, 1, 28)
      && isInt(time, 600, 2600) && time % 100 < 60 && time % 10 === 0
    ) {
      result.game_clock = { year, season, day, time_hhmm: time }
    }
  }
  if (fieldSet.has('weather')) {
    const weather = plainText(clock.Weather || raw?.Weather)
    if (weather) {
      result.weather = weather
    }
  }
  if (fieldSet.has('inventory') && Array.isArray(player.Inventory)) {
    const items = []
    for (let idx = 0; idx < Math.min(player.Inventory.length, 120); idx++) {
      const item = player.Inventory[idx]
      if (item && typeof item === 'object') {
        const name = plainText(item.Name)
        if (name && isInt(item.Quantity, 1)) {
          items.push({ slot: idx + 1, name, quantity: item.Quantity })
        }
      }
    }
    result.inventory = items
  }
  const menu = raw?.CurrentMenuData
  if (fieldSet.has('shop') && menu && typeof menu === 'object' && typeof menu.type === 'string') {
    const stock = Array.isArray(menu.shopMenuData) ? menu.shopMenuData : []
    const items = []
    for (const item of stock.slice(0, 100)) {
      if (item && typeof item === 'object') {
        const name = plainText(item.name)
        if (!name) continue
        const entry = { name }
        if (isInt(item.price, 0)) entry.price = item.price
        items.push(entry)
      }
    }
    result.shop = { location, is_open: menu.type === 'ShopMenu', items }
  }
  if (fieldSet.has('npcs') && Array.isArray(raw?.NPCs)) {
    const items = []
    for (const npc of raw.NPCs.slice(0, 80)) {
      if (!npc || typeof npc !== 'object') continue
      const name = plainText(npc.Name)
      if (!name) continue
      const friendship = Number.isInteger(npc.Friendship) ? npc.Friendship : 0
      const entry = {
        name,
        location: plainText(npc.Location),
        friendship,
        hearts: Math.floor(friendship / 250),
      }
      if (typeof npc.isTalked === 'boolean') entry.is_talked = npc.isTalked
      if (Number.isInteger(npc.GiftsToday)) entry.gifts_today = npc.GiftsToday
      items.push(entry)
    }
    result.npcs = items
  }
  if (fieldSet.has('crops') && location && Array.isArray(raw?.Crops)) {
    const items = []
    for (const item of raw.Crops.slice(0, 100)) {
      if (item && typeof item === 'object') {
        const entry = {}
        for (const key of ['id', 'position', 'isWatered', 'isDead', 'forage_crop', 'current_phase']) {
          if (key in item) {
            const val = item[key]
            if (typeof val === 'boolean' || Number.isInteger(val)) {
              entry[key] = val
            } else {
              const txt = plainText(val)
              if (txt) entry[key] = txt
            }
          }
        }
        items.push(entry)
      }
    }
    result.crops = { location, items, current_map_only: true, truncated: raw.Crops.length > 100 }
  }
  if (fieldSet.has('farm') && raw?.Farm && typeof raw.Farm === 'object' && Array.isArray(raw.Farm.Buildings)) {
    const buildings = []
    for (const item of raw.Farm.Buildings.slice(0, 100)) {
      if (item && typeof item === 'object') {
        const name = plainText(item.type)
        if (!name) continue
        const building = { type: name }
        const position = plainText(item.position)
        if (position) building.position = position
        if (isInt(item.upgradeLevel, 0)) building.upgrade_level = item.upgradeLevel
        buildings.push(building)
      }
    }
    result.farm = { buildings, animals_available: false }
  }

  const missing = [...fieldSet].filter(k => !(k in result)).sort()
  return { data: result, missing }
}

// Pure-Node PNG encoder (zero external image dependencies)
const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  }
  CRC_TABLE[n] = c >>> 0
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(tagStr, payload) {
  const tag = Buffer.from(tagStr, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(payload.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, payload])), 0)
  return Buffer.concat([len, tag, payload, crcBuf])
}

export function encodeRgbaPng(rgba, width, height, { downsample = 2 } = {}) {
  const stride = width * 4
  let outW = width
  let outH = height
  let scanlines
  if (downsample > 1 && width >= downsample * 2 && height >= downsample * 2) {
    outW = Math.floor(width / downsample)
    outH = Math.floor(height / downsample)
    const rowLen = 1 + outW * 4
    scanlines = Buffer.alloc(rowLen * outH)
    const step = downsample * 4
    for (let y = 0; y < outH; y++) {
      const srcRow = y * downsample * stride
      const dstRow = y * rowLen
      scanlines[dstRow] = 0
      for (let x = 0; x < outW; x++) {
        const s = srcRow + x * step
        const d = dstRow + 1 + x * 4
        scanlines[d] = rgba[s]
        scanlines[d + 1] = rgba[s + 1]
        scanlines[d + 2] = rgba[s + 2]
        scanlines[d + 3] = rgba[s + 3]
      }
    }
  } else {
    const rowLen = 1 + stride
    scanlines = Buffer.alloc(rowLen * height)
    for (let y = 0; y < height; y++) {
      const dstRow = y * rowLen
      scanlines[dstRow] = 0
      rgba.copy(scanlines, dstRow + 1, y * stride, (y + 1) * stride)
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(outW, 0)
  ihdr.writeUInt32BE(outH, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const idat = zlib.deflateSync(scanlines, { level: 6 })
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  return { png, width: outW, height: outH }
}

export function extractScreenshotPng(raw, { downsample = 2 } = {}) {
  const rawEncoded = raw?.ScreenShot || raw?.Screenshot || raw?.screenshot
  if (typeof rawEncoded !== 'string' || rawEncoded.length < 32) return null
  const encoded = rawEncoded.startsWith('data:') ? rawEncoded.slice(rawEncoded.indexOf(',') + 1) : rawEncoded
  const blob = Buffer.from(encoded, 'base64')
  if (blob.length === 0) return null
  if (blob.length >= 24 && blob.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    const width = blob.readUInt32BE(16)
    const height = blob.readUInt32BE(20)
    const hash = createHash('sha256').update(blob).digest('hex')
    return { png: blob, width, height, hash }
  }
  const meta = raw?.MetaData && typeof raw.MetaData === 'object' ? raw.MetaData : {}
  const vp = Array.isArray(meta.ViewportSize) && meta.ViewportSize.length >= 2 ? meta.ViewportSize : null
  let width = (vp && Number.isInteger(vp[0]) && vp[0] > 0)
    ? vp[0]
    : (Number.isInteger(meta.ScreenWidth) && meta.ScreenWidth > 0 ? meta.ScreenWidth : 1280)
  let height = (vp && Number.isInteger(vp[1]) && vp[1] > 0)
    ? vp[1]
    : (Number.isInteger(meta.ScreenHeight) && meta.ScreenHeight > 0 ? meta.ScreenHeight : 720)
  if (blob.length !== width * height * 4) {
    const fallback = [
      [1280, 720], [1920, 1080], [2560, 1440], [2560, 1600],
      [3840, 2160], [3440, 1440], [1920, 1200], [1600, 900],
      [1440, 900], [1366, 768], [800, 600],
    ].find(([w, h]) => blob.length === w * h * 4)
    if (!fallback) return null
    ;[width, height] = fallback
  }
  // Check if StarDojo left the RGBA buffer completely zeroed (happens if game Zoom != 100%)
  let allZero = true
  for (let i = 0; i < blob.length; i += 64) {
    if (blob[i] !== 0) {
      allZero = false
      break
    }
  }
  const effectiveDownsample = downsample === 2 && width >= 2400 ? 3 : downsample
  const { png, width: outW, height: outH } = encodeRgbaPng(blob, width, height, { downsample: effectiveDownsample })
  const hash = createHash('sha256').update(png).digest('hex')
  return { png, width: outW, height: outH, hash, allZero }
}

export class GameSource {
  constructor({
    logPath = null,
    host = '127.0.0.1',
    port = 10783,
    timeoutMs = 5000,
    probeTimeoutMs = 500,
    maxBytes = MAX_FRAME_BYTES,
  } = {}) {
    this.host = host
    this.port = port
    this.timeoutMs = timeoutMs
    this.probeTimeoutMs = probeTimeoutMs
    this.maxBytes = maxBytes
    this._identity = new SmapiIdentity(logPath || defaultSmapiPath())
    this._modIdentity = null // Optional identity updated directly from Mod v1.2.0 SaveFolderName / event pushes
    this._modGeneration = 0
    this.modCapabilities = null // Populated via get_config% when talking to Mod v1.2.0+
    this._locked = false
    this._waiters = []
    this._foregroundWaiters = 0
  }

  reconfigure({ logPath, host, port, timeoutMs, probeTimeoutMs } = {}) {
    if (host) this.host = host
    if (port) this.port = port
    if (timeoutMs) this.timeoutMs = timeoutMs
    if (probeTimeoutMs) this.probeTimeoutMs = probeTimeoutMs
    const nextPath = logPath ? path.resolve(logPath) : defaultSmapiPath()
    if (nextPath !== this._identity.logPath) {
      this._identity = new SmapiIdentity(nextPath)
    }
  }

  /** Update live save identity directly from Mod v1.2.0 SaveFolderName / save_loaded / returned_to_title push. */
  updateModIdentity({ status, directoryName = null, bumpEpoch = false } = {}) {
    if (status === 'title') {
      this._modGeneration += 1
      this._modIdentity = {
        status: 'title',
        directory_name: null,
        epoch: this._modGeneration,
        marker: `mod:${this._modGeneration}`,
        generation: `mod:${this._modGeneration}`,
      }
      return this._modIdentity
    }
    if (status === 'loaded' && directoryName) {
      const clean = String(directoryName).trim()
      if (!clean) return this._modIdentity
      const changed = !this._modIdentity || this._modIdentity.status !== 'loaded' || this._modIdentity.directory_name !== clean
      if (changed || bumpEpoch) {
        this._modGeneration += 1
        this._modIdentity = {
          status: 'loaded',
          directory_name: clean,
          epoch: this._modGeneration,
          marker: `mod:${this._modGeneration}`,
          generation: `mod:${this._modGeneration}`,
        }
      }
      return this._modIdentity
    }
    return this._modIdentity
  }

  identity() {
    const smapi = this._identity.read()
    // Prefer SMAPI log when present; fall back to Mod v1.2.0 SaveFolderName / push identity (e.g. if SMAPI log path unavailable or push arrived first)
    if (this._modIdentity) {
      if (smapi.status === 'unknown') return { ...this._modIdentity }
      if (this._modIdentity.status === 'title' && smapi.status === 'loaded') {
        // Keep SMAPI unless mod explicitly pushed title more recently? Respect mod push for title when mod v1.2.0 active
        return { ...this._modIdentity }
      }
      if (this._modIdentity.status === 'loaded' && smapi.status !== 'loaded') {
        return { ...this._modIdentity }
      }
    }
    return smapi
  }

  async reachable() {
    return new Promise((resolve) => {
      const socket = net.createConnection({ host: this.host, port: this.port })
      let settled = false
      const done = (ok) => {
        if (settled) return
        settled = true
        socket.destroy()
        resolve(ok)
      }
      socket.setTimeout(this.probeTimeoutMs)
      socket.once('connect', () => done(true))
      socket.once('timeout', () => done(false))
      socket.once('error', () => done(false))
    })
  }

  async _acquireLock() {
    if (!this._locked) {
      this._locked = true
      return
    }
    await new Promise(resolve => this._waiters.push(resolve))
    this._locked = true
  }

  _releaseLock() {
    const next = this._waiters.shift()
    if (next) {
      next()
    } else {
      this._locked = false
    }
  }

  async _sendRawCommand(cmdBuffer, { timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      let connected = false
      let done = false
      const socket = net.createConnection({ host: this.host, port: this.port })
      const finish = (err, value) => {
        if (done) return
        done = true
        socket.destroy()
        if (err) reject(err)
        else resolve(value)
      }
      socket.setTimeout(timeoutMs)
      socket.once('connect', () => {
        connected = true
        socket.write(cmdBuffer)
      })
      socket.on('data', (chunk) => {
        total += chunk.length
        if (total > this.maxBytes) {
          finish(new SourceError('unavailable', 'StarDojo 响应超过大小限制'))
          return
        }
        chunks.push(chunk)
        const tail = Buffer.concat(chunks.slice(-2))
        if (tail.length >= FRAME_END.length
            && tail.subarray(tail.length - FRAME_END.length).equals(FRAME_END)) {
          const all = Buffer.concat(chunks)
          finish(null, all.subarray(0, all.length - FRAME_END.length))
        }
      })
      socket.once('end', () => {
        finish(new SourceError('unavailable', 'StarDojo 响应未完整结束', { retryable: true, cause: 'incomplete_frame' }))
      })
      socket.once('timeout', () => {
        finish(new SourceError(
          'unavailable',
          connected ? 'StarDojo 已连接，但等待游戏数据超时' : '连接 StarDojo 超时',
          { retryable: true, cause: connected ? 'read_timeout' : 'connect_timeout' },
        ))
      })
      socket.once('error', () => {
        finish(new SourceError('unavailable', 'StarDojo 连接中断', { retryable: true, cause: 'connection_error' }))
      })
    })
  }

  async _readFrame() {
    const rawBuf = await this._sendRawCommand(OBSERVE_REQUEST, { timeoutMs: this.timeoutMs })

    let payload
    try {
      payload = JSON.parse(rawBuf.toString('utf8'))
    } catch {
      throw new SourceError('unavailable', 'StarDojo 未返回有效的游戏观察', { retryable: true, cause: 'invalid_frame' })
    }
    if (!payload || typeof payload !== 'object' || !payload.Player || typeof payload.Player !== 'object') {
      throw new SourceError('unavailable', 'StarDojo 缺少玩家观察', { retryable: true })
    }
    const saveFolder = plainText(payload.SaveFolderName || payload.MetaData?.SaveFolderName)
    if (saveFolder) {
      this.updateModIdentity({ status: 'loaded', directoryName: saveFolder })
    }
    return payload
  }

  /** Probe Mod v1.2.0+ capabilities via `get_config%` (gracefully returns null on legacy StarDojo). */
  async getModConfig({ timeoutMs = 2000 } = {}) {
    await this._acquireLock()
    try {
      const rawBuf = await this._sendRawCommand(Buffer.from('get_config%', 'ascii'), { timeoutMs })
      const parsed = JSON.parse(rawBuf.toString('utf8'))
      if (parsed && parsed.ok && Array.isArray(parsed.capabilities)) {
        this.modCapabilities = {
          mod_version: String(parsed.mod_version || '1.2.0'),
          capabilities: parsed.capabilities,
          supportsCaptureScreenshot: parsed.capabilities.includes('capture_screenshot'),
          supportsHotConfig: parsed.capabilities.includes('set_config'),
          supportsEventPush: parsed.capabilities.includes('game_event_push'),
          config: parsed.config || {},
        }
        return this.modCapabilities
      }
      return null
    } catch {
      return null
    } finally {
      this._releaseLock()
    }
  }

  /**
   * Push hot-reloadable runtime config to Mod v1.2.0+ via `set_config%<base64_json>`.
   * Splits into compact chunks if needed so each TCP write stays strictly under ModEntry's 256-byte read buffer.
   */
  async setModConfig(partialConfig = {}, { timeoutMs = 2500 } = {}) {
    const entries = Object.entries(partialConfig).filter(([, v]) => v !== undefined)
    if (entries.length === 0) return { ok: true, skipped: true }

    const batches = []
    let cur = {}
    for (const [k, v] of entries) {
      const trial = { ...cur, [k]: v }
      const cmdLen = 'set_config%'.length + Buffer.from(JSON.stringify(trial), 'utf8').toString('base64').length
      if (cmdLen > 240 && Object.keys(cur).length > 0) {
        batches.push(cur)
        cur = { [k]: v }
      } else {
        cur = trial
      }
    }
    if (Object.keys(cur).length > 0) batches.push(cur)

    await this._acquireLock()
    try {
      let lastRes = null
      for (const batch of batches) {
        const b64 = Buffer.from(JSON.stringify(batch), 'utf8').toString('base64')
        const rawBuf = await this._sendRawCommand(Buffer.from(`set_config%${b64}`, 'ascii'), { timeoutMs })
        const parsed = JSON.parse(rawBuf.toString('utf8'))
        if (!parsed || !parsed.ok) {
          throw new SourceError('unavailable', parsed?.error || 'Mod set_config 返回失败')
        }
        lastRes = parsed
        if (this.modCapabilities && parsed.config) {
          this.modCapabilities.config = parsed.config
        }
      }
      return lastRes
    } finally {
      this._releaseLock()
    }
  }

  /**
   * On-demand 1-frame screenshot via Mod v1.2.0+ `capture_screenshot%<maxWidth>`.
   * Returns `{ png: Buffer, mediaType, width, height, hash, path }` or null if Mod does not support it.
   */
  async captureScreenshot({ maxWidth = 1280, timeoutMs = 8000 } = {}) {
    const clampedW = Math.max(480, Math.min(2560, Math.trunc(Number(maxWidth) || 1280)))
    await this._acquireLock()
    try {
      const rawBuf = await this._sendRawCommand(Buffer.from(`capture_screenshot%${clampedW}`, 'ascii'), { timeoutMs })
      const text = rawBuf.toString('utf8').trim()
      if (!text.startsWith('{')) return null
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object') return null
      if (parsed.ok === false) {
        throw new SourceError('unavailable', `Mod 按需截屏失败：${parsed.error || '未知错误'}`)
      }
      if (!parsed.ok || typeof parsed.data !== 'string' || parsed.data.length < 32) {
        return null
      }
      const imgBuf = Buffer.from(parsed.data, 'base64')
      const fmt = String(parsed.format || 'png').toLowerCase()
      const mediaType = (fmt === 'jpg' || fmt === 'jpeg') ? 'image/jpeg' : 'image/png'
      const hash = createHash('sha256').update(imgBuf).digest('hex')
      return {
        png: imgBuf,
        mediaType,
        format: fmt === 'jpg' || fmt === 'jpeg' ? 'jpg' : 'png',
        width: Number(parsed.width) || 0,
        height: Number(parsed.height) || 0,
        hash,
        path: parsed.path || null,
        allZero: false,
      }
    } catch (err) {
      if (err instanceof SourceError) throw err
      return null
    } finally {
      this._releaseLock()
    }
  }

  async _observeRaw(fields, { background = false } = {}) {
    if (!Array.isArray(fields) || fields.length === 0 || fields.some(f => !OBSERVATION_FIELDS.has(f))) {
      throw new SourceError('invalid_input', '请求的游戏字段无效')
    }
    if (background && (this._foregroundWaiters > 0 || this._locked)) {
      throw new SourceError('busy', '正在处理用户的游戏查询', { retryable: true })
    }
    let waiting = !background
    if (waiting) this._foregroundWaiters++
    try {
      await this._acquireLock()
      try {
        if (waiting) {
          this._foregroundWaiters--
          waiting = false
        }
        const before = this.identity()
        if (before.status === 'title') {
          throw new SourceError('unavailable', '游戏正处于标题界面')
        }
        if (background && before.status !== 'loaded') {
          throw new SourceError('unavailable', '还未确认当前存档')
        }
        const frame = await this._readFrame()
        const observed_at = new Date().toISOString()
        const after = this.identity()
        const initialModDiscovery = before.status === 'unknown' && after.status === 'loaded'
        if (!initialModDiscovery && (after.status !== before.status || after.directory_name !== before.directory_name || after.generation !== before.generation)) {
          throw new SourceError('context_changed', '读取期间存档状态发生变化，请重新查询', { retryable: true })
        }
        const { data, missing } = projectObservation(frame, fields)
        return { observation: { identity: after, observed_at, data, missing }, frame }
      } finally {
        this._releaseLock()
      }
    } finally {
      if (waiting) this._foregroundWaiters--
    }
  }

  async observe(fields, { background = false } = {}) {
    const { observation } = await this._observeRaw(fields, { background })
    return observation
  }

  async observeWithScreenshot(fields, { background = false, downsample = 2, includeScreenshot = true } = {}) {
    const { observation, frame } = await this._observeRaw(fields, { background })
    const playerName = plainText(frame?.Player?.Name)
    const screenshot = includeScreenshot ? extractScreenshotPng(frame, { downsample }) : null
    const screenshotDiag = (includeScreenshot && !screenshot)
      ? {
          has_field: typeof (frame?.ScreenShot || frame?.Screenshot || frame?.screenshot) === 'string',
          encoded_len: typeof (frame?.ScreenShot || frame?.Screenshot || frame?.screenshot) === 'string'
            ? (frame?.ScreenShot || frame?.Screenshot || frame?.screenshot).length
            : 0,
          viewport_size: frame?.MetaData?.ViewportSize || null,
        }
      : null
    return {
      observation,
      screenshot,
      screenshotDiag,
      playerName,
    }
  }
}
