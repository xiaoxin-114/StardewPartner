/**
 * Zero-dependency Microsoft Edge Read-Aloud Neural TTS client for Node.js 24+.
 *
 * Implements:
 *   - Edge-TTS V2 Sec-MS-GEC token (CS64 + adjusted SHA-256) with automatic clock-skew retry
 *   - Minimal RFC 6455 WebSocket client over built-in `node:https` so required browser headers
 *     (`Origin`, `User-Agent`, `Cookie: muid=...`) are preserved without external dependencies
 *   - SSML prosody rate/pitch control & optional emotion modulation
 */

import crypto from 'node:crypto'
import https from 'node:https'

const HOST = 'speech.platform.bing.com'
const BASE_PATH = '/consumer/speech/synthesize/readaloud/edge/v1'
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const CHROMIUM_FULL_VERSION = '143.0.3650.75'
const CHROMIUM_MAJOR_VERSION = '143'
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`

const WIN_EPOCH = 11644473600

export const EDGE_CHINESE_VOICES = Object.freeze([
  { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 温暖自然女声（推荐）' },
  { id: 'zh-CN-XiaoyiNeural', label: '晓伊 · 活泼亲切女声' },
  { id: 'zh-CN-YunxiNeural', label: '云希 · 阳光少年男声' },
  { id: 'zh-CN-YunjianNeural', label: '云健 · 沉稳活力男声' },
  { id: 'zh-CN-YunyangNeural', label: '云扬 · 清晰干练男声' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北 · 东北俏皮女声' },
  { id: 'zh-TW-HsiaoChenNeural', label: '晓臻 · 温柔台湾女声' },
])

// ---- Edge-TTS V2 Sec-MS-GEC (pure unsigned 32-bit JS, zero dependencies) ----

const SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]
const SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a,
  0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
]
const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba,
  0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33,
  0xd258b060, 0x72766564,
]
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]
const SHA256_ADJUSTMENT = 0xc9dc06a7
const SHA256_BLOCK_K = [...SHA256_K.slice(0, 14), SHA256_ADJUSTMENT, ...SHA256_K.slice(15)]
const SHA256_SIGMA0_ADJ = 0x059c0b80
const SHA256_SIGMA1_ADJ = 0x000b92c0

const CS64_COEFFS = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
]
const CS64_FACTOR = 0x82893933
const CS64_ADJ0 = 0xf2f90b1a
const CS64_ADJ1 = 0x0b1a0000

function u32(v) {
  return v >>> 0
}

function mul32(a, b) {
  return Math.imul(a, b) >>> 0
}

function rotr(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0
}

function rol16(x) {
  return ((x << 16) | (x >>> 16)) >>> 0
}

function sigma0(x) {
  return (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0
}

function sigma1(x) {
  return (rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10)) >>> 0
}

function expandSchedule(words, firstWord = 16) {
  for (let i = firstWord; i < 64; i++) {
    const s1 = sigma1(words[i - 2])
    const s0 = sigma0(words[i - 15])
    words[i] = u32(s1 + words[i - 7] + s0 + words[i - 16])
  }
}

function sha256Rounds(state, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state
  const kTable = firstRound === 14 ? SHA256_BLOCK_K : SHA256_K
  for (let i = firstRound; i < 64; i++) {
    const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0
    const ch = (g ^ (e & (f ^ g))) >>> 0
    const t1 = u32(h + S1 + ch + kTable[i] + words[i])
    const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0
    const maj = ((a & b) | (c & (a | b))) >>> 0
    const t2 = u32(S0 + maj)
    h = g
    g = f
    f = e
    e = u32(d + t1)
    d = c
    c = b
    b = a
    a = u32(t1 + t2)
  }
  return [a, b, c, d, e, f, g, h]
}

function sha256Init(head7) {
  const words = new Array(64).fill(0)
  words[14] = ((head7[0] << 16) | (head7[1] << 8) | head7[2]) >>> 0
  words[15] = head7.readUInt32BE(3)
  for (let i = 16; i < 30; i++) {
    let val = SHA256_SCHEDULE[i - 16]
    if (i - 2 >= 14) {
      const s1 = sigma1(words[i - 2])
      val = u32(val + (i === 16 ? (s1 ^ SHA256_SIGMA1_ADJ) >>> 0 : s1))
    }
    if (i - 7 >= 14) {
      val = u32(val + words[i - 7])
    }
    if (i - 15 >= 14) {
      const s0 = sigma0(words[i - 15])
      val = u32(val + (i === 29 ? (s0 ^ SHA256_SIGMA0_ADJ) >>> 0 : s0))
    }
    words[i] = val
  }
  words[30] = u32(
    sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA256_ADJUSTMENT - SHA256_K[14],
  )
  expandSchedule(words, 31)
  const working = sha256Rounds(SHA256_STATE, words, 14)
  return SHA256_INITIAL.map((x, idx) => u32(x + working[idx]))
}

function sha256TokenDigest(data) {
  const totalLen = 57 + data.length
  const rest = data.subarray(7)
  const zeroPadLen = ((55 - totalLen) % 64 + 64) % 64
  const padded = Buffer.alloc(rest.length + 1 + zeroPadLen + 8)
  rest.copy(padded, 0)
  padded[rest.length] = 0x80
  padded.writeBigUInt64BE(BigInt(totalLen) * 8n, padded.length - 8)

  let state = sha256Init(data.subarray(0, 7))
  for (let off = 0; off < padded.length; off += 64) {
    const words = new Array(64).fill(0)
    for (let i = 0; i < 16; i++) {
      words[i] = padded.readUInt32BE(off + i * 4)
    }
    expandSchedule(words, 16)
    const working = sha256Rounds(state, words, 0)
    state = state.map((x, idx) => u32(x + working[idx]))
  }
  const out = Buffer.alloc(32)
  for (let i = 0; i < 8; i++) out.writeUInt32BE(state[i], i * 4)
  return out
}

function wordsLe4Even(buf) {
  const padLen = (4 - (buf.length % 4)) % 4
  const padded = padLen ? Buffer.concat([buf, Buffer.alloc(padLen)]) : buf
  const words = []
  for (let i = 0; i < padded.length; i += 4) {
    words.push(padded.readUInt32LE(i))
  }
  if (words.length % 2 === 1) words.push(0)
  return words
}

function cs64Digest(data, digest) {
  const keyA = u32(digest.readUInt32LE(0) | 1)
  const keyB = u32(digest.readUInt32LE(4) | 1)
  const factors = [mul32(keyA, CS64_FACTOR), mul32(keyB, CS64_FACTOR)]
  const terms = CS64_COEFFS.map(([coeff], idx) => mul32(coeff, factors[idx % 2]))
  const offsets = CS64_COEFFS.map(([, offset]) => offset)

  const words = wordsLe4Even(Buffer.concat([Buffer.from([0]), data]))
  for (let idx = 0; idx < words.length; idx++) {
    const w = words[idx]
    let term = mul32(w, idx % 2 === 0 ? keyA : keyB)
    let offset = mul32(rol16(w), idx % 2 === 0 ? 0xef0569fb : 0xc31713db)
    if (idx === 0) {
      term = u32(term + mul32(CS64_ADJ0, factors[0]))
      offset = u32(offset + CS64_ADJ1)
    }
    terms.push(term)
    offsets.push(offset)
  }

  let swapAcc = 0
  let swapLast = 0
  let state = 0
  let acc = 0
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i]
    const y = terms[i + 1]

    let t = rol16(u32(offsets[i] + x))
    let q = mul32(t, 0x76f50f34)
    swapAcc = u32(swapAcc + u32(mul32(rol16(q), 0xc3efea97) + q))

    t = rol16(u32(offsets[i + 1] + y))
    q = mul32(t, 0x1881ce3c)
    swapLast = u32(mul32(rol16(q), 0x35bd1ec9) + q)
    swapAcc = u32(swapAcc + swapLast)

    state = u32(mul32(state, keyA) + x)
    state = mul32(rol16(state), 0xcf98b111)
    state = mul32(rol16(state), 0x87085b9f)
    state = mul32(rol16(state), 0x12ceb96d)
    state = mul32(rol16(state), 0x257e1d83)
    acc = u32(acc + state)

    t = u32(mul32(state, keyB) + y)
    t = mul32(rol16(t), 0xa27416f5)
    t = mul32(rol16(t), 0xd38396ff)
    state = mul32(rol16(mul32(rol16(t), 0x7c932b89)), 0xbfa49f69)
    acc = u32(acc + state)
  }

  const out = Buffer.alloc(8)
  out.writeUInt32LE((swapLast ^ state) >>> 0, 0)
  out.writeUInt32LE((swapAcc ^ acc) >>> 0, 4)
  return out
}

export function generateSecMsGecV2(unixSeconds = Date.now() / 1000) {
  let ticks = Math.floor(unixSeconds) + WIN_EPOCH
  ticks -= ticks % 300
  const ticks100ns = (BigInt(ticks) * 10000000n).toString()
  const raw = Buffer.from(`${ticks100ns}${TRUSTED_CLIENT_TOKEN}`, 'ascii')
  const sha = sha256TokenDigest(raw)
  const cs64 = cs64Digest(raw, sha)
  return `${cs64.toString('hex').toUpperCase()}-${sha.toString('hex').toUpperCase()}`
}

// ---- Minimal RFC 6455 WebSocket Client over Node built-in `node:https` ----

function encodeClientFrame(opcode, payloadBuf) {
  const maskKey = crypto.randomBytes(4)
  const len = payloadBuf.length
  let header
  if (len < 126) {
    header = Buffer.alloc(6)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | len
    maskKey.copy(header, 2)
  } else if (len < 65536) {
    header = Buffer.alloc(8)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
    maskKey.copy(header, 4)
  } else {
    header = Buffer.alloc(14)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
    maskKey.copy(header, 10)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ maskKey[i & 3]
  }
  return Buffer.concat([header, masked])
}

function escapeXml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function formatRatePercent(speed = 1.0) {
  const pct = Math.max(-50, Math.min(100, Math.round((Number(speed) - 1.0) * 100)))
  return `${pct >= 0 ? '+' : ''}${pct}%`
}

function formatPitchHz(pitchHz = 0) {
  const hz = Math.max(-25, Math.min(25, Math.round(Number(pitchHz) || 0)))
  return `${hz >= 0 ? '+' : ''}${hz}Hz`
}

export function buildEdgeSsml({ text, voice = 'zh-CN-XiaoxiaoNeural', speed = 1.0, pitchHz = 0 }) {
  const rate = formatRatePercent(speed)
  const pitch = formatPitchHz(pitchHz)
  return (
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>`
    + `<voice name='${escapeXml(voice)}'>`
    + `<prosody pitch='${pitch}' rate='${rate}' volume='+0%'>`
    + escapeXml(text)
    + `</prosody></voice></speak>`
  )
}

let clockSkewSeconds = 0

function synthesizeOnce({ text, voice, speed, pitchHz, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const connId = crypto.randomUUID().replace(/-/g, '')
    const secMsGec = generateSecMsGecV2(Date.now() / 1000 + clockSkewSeconds)
    const reqPath = `${BASE_PATH}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&ConnectionId=${connId}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`
    const muid = crypto.randomBytes(16).toString('hex').toUpperCase()
    const wsKey = crypto.randomBytes(16).toString('base64')

    let socket = null
    let settled = false
    const audioChunks = []
    let rxBuf = Buffer.alloc(0)
    let fragOpcode = 0
    let fragChunks = []

    const finish = (err, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try { socket?.destroy() } catch { /* ignore */ }
      if (err) reject(err)
      else resolve(result)
    }

    const onAbort = () => finish(new DOMException('Aborted', 'AbortError'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => finish(new Error('Edge TTS 合成超时')), timeoutMs || 18000)

    const req = https.request({
      hostname: HOST,
      port: 443,
      path: reqPath,
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': wsKey,
        'Sec-WebSocket-Version': '13',
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Cookie: `muid=${muid};`,
      },
    })

    req.on('response', (res) => {
      res.resume()
      const err = new Error(`Edge TTS 握手失败 (HTTP ${res.statusCode})`)
      err.statusCode = res.statusCode
      err.serverDate = res.headers?.date || null
      finish(err)
    })

    req.on('error', err => finish(new Error(`Edge TTS 连接失败：${err?.message || err}`)))

    req.on('upgrade', (_res, sock, head) => {
      socket = sock
      const handleFrame = (opcode, payload) => {
        if (opcode === 0x8) {
          // Close frame
          if (audioChunks.length > 0) finish(null, Buffer.concat(audioChunks))
          else finish(new Error('Edge TTS 连接提前关闭且未返回音频'))
          return
        }
        if (opcode === 0x9) {
          // Ping -> Pong
          try { socket.write(encodeClientFrame(0xA, payload)) } catch { /* ignore */ }
          return
        }
        if (opcode === 0x1) {
          const msg = payload.toString('utf8')
          if (msg.includes('Path:turn.end')) {
            try { socket.write(encodeClientFrame(0x8, Buffer.alloc(0))) } catch { /* ignore */ }
            finish(null, Buffer.concat(audioChunks))
          }
          return
        }
        if (opcode === 0x2 && payload.length >= 2) {
          const headerLen = payload.readUInt16BE(0)
          if (payload.length > 2 + headerLen) {
            const headerStr = payload.subarray(2, 2 + headerLen).toString('utf8')
            if (headerStr.includes('Path:audio')) {
              audioChunks.push(payload.subarray(2 + headerLen))
            }
          }
        }
      }

      const consumeRx = () => {
        while (rxBuf.length >= 2) {
          const b0 = rxBuf[0]
          const b1 = rxBuf[1]
          const fin = (b0 & 0x80) !== 0
          const opcode = b0 & 0x0f
          const masked = (b1 & 0x80) !== 0
          let payloadLen = b1 & 0x7f
          let off = 2
          if (payloadLen === 126) {
            if (rxBuf.length < 4) return
            payloadLen = rxBuf.readUInt16BE(2)
            off = 4
          } else if (payloadLen === 127) {
            if (rxBuf.length < 10) return
            payloadLen = Number(rxBuf.readBigUInt64BE(2))
            off = 10
          }
          const maskLen = masked ? 4 : 0
          if (rxBuf.length < off + maskLen + payloadLen) return

          let payload = rxBuf.subarray(off + maskLen, off + maskLen + payloadLen)
          if (masked) {
            const m = rxBuf.subarray(off, off + 4)
            const unmasked = Buffer.allocUnsafe(payloadLen)
            for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ m[i & 3]
            payload = unmasked
          }
          rxBuf = rxBuf.subarray(off + maskLen + payloadLen)

          if (opcode >= 0x8) {
            handleFrame(opcode, payload)
          } else if (!fin) {
            if (opcode !== 0) {
              fragOpcode = opcode
              fragChunks = [payload]
            } else {
              fragChunks.push(payload)
            }
          } else if (opcode === 0) {
            fragChunks.push(payload)
            const merged = Buffer.concat(fragChunks)
            const op = fragOpcode
            fragOpcode = 0
            fragChunks = []
            handleFrame(op, merged)
          } else {
            handleFrame(opcode, payload)
          }
        }
      }

      sock.on('data', (chunk) => {
        rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk
        consumeRx()
      })
      sock.on('error', err => finish(new Error(`Edge TTS 数据传输错误：${err?.message || err}`)))
      sock.on('close', () => {
        if (!settled) {
          if (audioChunks.length > 0) finish(null, Buffer.concat(audioChunks))
          else finish(new Error('Edge TTS 连接意外断开'))
        }
      })

      if (head?.length) {
        rxBuf = head
        consumeRx()
      }

      // Send speech.config + SSML request
      const nowStr = new Date((Date.now() / 1000 + clockSkewSeconds) * 1000).toUTCString()
      const cfgMsg = `X-Timestamp:${nowStr}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n`
        + JSON.stringify({
          context: {
            synthesis: {
              audio: {
                metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
              },
            },
          },
        })
      const reqId = crypto.randomUUID().replace(/-/g, '')
      const ssml = buildEdgeSsml({ text, voice, speed, pitchHz })
      const ssmlMsg = `X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${nowStr}Z\r\nPath:ssml\r\n\r\n${ssml}`

      sock.write(encodeClientFrame(0x1, Buffer.from(cfgMsg, 'utf8')))
      sock.write(encodeClientFrame(0x1, Buffer.from(ssmlMsg, 'utf8')))
    })

    req.end()
  })
}

export async function synthesizeEdgeTts({
  text,
  voice = 'zh-CN-XiaoxiaoNeural',
  speed = 1.0,
  pitchHz = 0,
  timeoutMs = 18000,
  signal,
} = {}) {
  try {
    return await synthesizeOnce({ text, voice, speed, pitchHz, timeoutMs, signal })
  } catch (err) {
    // Auto-sync clock skew once on HTTP 403 using Microsoft's response Date header
    if (err?.statusCode === 403 && err?.serverDate) {
      const serverSec = Date.parse(err.serverDate) / 1000
      if (Number.isFinite(serverSec)) {
        clockSkewSeconds = serverSec - Date.now() / 1000
        return synthesizeOnce({ text, voice, speed, pitchHz, timeoutMs, signal })
      }
    }
    throw err
  }
}
