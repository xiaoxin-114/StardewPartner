/**
 * Minimal zero-dependency RFC 6455 WebSocket client over Node.js built-in `node:https` / `node:http`.
 * Supports arbitrary handshake headers (`Authorization`, `Origin`, `Cookie`, `User-Agent`)
 * needed by Microsoft Edge Neural TTS and Alibaba Cloud DashScope CosyVoice WSS.
 */

import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'

export function encodeWsClientFrame(opcode, payloadBuf) {
  const buf = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf)
  const maskKey = crypto.randomBytes(4)
  const len = buf.length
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
    masked[i] = buf[i] ^ maskKey[i & 3]
  }
  return Buffer.concat([header, masked])
}

/**
 * Open a WebSocket connection with custom headers and return a tiny handle:
 *   `{ sendText(str), sendBinary(buf), close(), onText, onBinary, onClose, onError }`
 */
export function openWebSocket(urlStr, { headers = {}, timeoutMs = 18000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const u = new URL(urlStr)
    const isSecure = u.protocol === 'wss:' || u.protocol === 'https:'
    const transport = isSecure ? https : http
    const wsKey = crypto.randomBytes(16).toString('base64')

    let settled = false
    const onAbort = () => {
      if (!settled) {
        settled = true
        clearTimeout(connectTimer)
        try { req.destroy() } catch { /* ignore */ }
        reject(new DOMException('Aborted', 'AbortError'))
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const connectTimer = setTimeout(() => {
      if (!settled) {
        settled = true
        signal?.removeEventListener('abort', onAbort)
        try { req.destroy() } catch { /* ignore */ }
        reject(new Error(`WebSocket 连接超时 (${u.hostname})`))
      }
    }, timeoutMs)

    const req = transport.request({
      hostname: u.hostname,
      port: u.port || (isSecure ? 443 : 80),
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': wsKey,
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    })

    req.on('response', (res) => {
      let body = ''
      res.on('data', c => { if (body.length < 512) body += c.toString('utf8') })
      res.on('end', () => {
        if (settled) return
        settled = true
        clearTimeout(connectTimer)
        signal?.removeEventListener('abort', onAbort)
        const err = new Error(`WebSocket 握手失败 (HTTP ${res.statusCode})${body ? `：${body.slice(0, 160)}` : ''}`)
        err.statusCode = res.statusCode
        err.serverDate = res.headers?.date || null
        reject(err)
      })
    })

    req.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer)
      signal?.removeEventListener('abort', onAbort)
      reject(new Error(`WebSocket 连接失败：${err?.message || err}`))
    })

    req.on('upgrade', (_res, socket, head) => {
      if (settled) {
        socket.destroy()
        return
      }
      settled = true
      clearTimeout(connectTimer)
      signal?.removeEventListener('abort', onAbort)

      const listeners = { text: [], binary: [], close: [], error: [] }
      let rxBuf = Buffer.alloc(0)
      let fragOpcode = 0
      let fragChunks = []
      let closed = false

      const emit = (kind, ...args) => {
        for (const fn of listeners[kind]) {
          try { fn(...args) } catch { /* ignore */ }
        }
      }

      const closeSocket = () => {
        if (closed) return
        closed = true
        try { socket.write(encodeWsClientFrame(0x8, Buffer.alloc(0))) } catch { /* ignore */ }
        try { socket.destroy() } catch { /* ignore */ }
      }

      const handleFrame = (opcode, payload) => {
        if (opcode === 0x8) {
          let code = 1005
          let reason = ''
          if (payload && payload.length >= 2) {
            code = payload.readUInt16BE(0)
            reason = payload.subarray(2).toString('utf8')
          }
          closed = true
          try { socket.destroy() } catch { /* ignore */ }
          emit('close', { code, reason })
          return
        }
        if (opcode === 0x9) {
          try { socket.write(encodeWsClientFrame(0xA, payload)) } catch { /* ignore */ }
          return
        }
        if (opcode === 0x1) {
          emit('text', payload.toString('utf8'))
        } else if (opcode === 0x2) {
          emit('binary', payload)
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

      socket.on('data', (chunk) => {
        rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk
        consumeRx()
      })
      socket.on('error', err => emit('error', err))
      socket.on('close', () => {
        if (!closed) {
          closed = true
          emit('close', { code: 1006, reason: '' })
        }
      })

      const ws = {
        sendText(str) {
          if (!closed) socket.write(encodeWsClientFrame(0x1, Buffer.from(String(str), 'utf8')))
        },
        sendBinary(buf) {
          if (!closed) socket.write(encodeWsClientFrame(0x2, buf))
        },
        onText(fn) { listeners.text.push(fn) },
        onBinary(fn) { listeners.binary.push(fn) },
        onClose(fn) { listeners.close.push(fn) },
        onError(fn) { listeners.error.push(fn) },
        close: closeSocket,
        drainInitial() {
          if (head?.length) {
            rxBuf = head
            consumeRx()
          }
        },
      }
      resolve(ws)
    })

    req.end()
  })
}
