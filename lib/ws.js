// 最小 WebSocket 帧实现（RFC 6455）。只做我们协议需要的部分：
// 服务端握手、text/binary 收发、ping/pong、close。不处理分片续帧(outbound 不分片，
// 入站分片只记录一次告警后按序拼接)。
//
// 依赖仅为 node:crypto 与 node:buffer，避免给 profile 增加安装面。
import { createHash } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export const OP_CONT = 0x0
export const OP_TEXT = 0x1
export const OP_BINARY = 0x2
export const OP_CLOSE = 0x8
export const OP_PING = 0x9
export const OP_PONG = 0xa

export function acceptKey(key) {
  return createHash('sha1').update(String(key) + GUID).digest('base64')
}

// 完成握手。返回 false 表示请求不是合法 WS 升级，调用方应销毁 socket。
export function handshake(req, socket) {
  const key = req.headers['sec-websocket-key']
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return false
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Accept: ' + acceptKey(key),
    '',
    '',
  ].join('\r\n'))
  return true
}

function encode(opcode, payload) {
  const len = payload.length
  let head
  if (len < 126) {
    head = Buffer.alloc(2)
    head[1] = len
  } else if (len < 65536) {
    head = Buffer.alloc(4)
    head[1] = 126
    head.writeUInt16BE(len, 2)
  } else {
    head = Buffer.alloc(10)
    head[1] = 127
    head.writeBigUInt64BE(BigInt(len), 2)
  }
  head[0] = 0x80 | opcode
  return Buffer.concat([head, payload])
}

export function encodeText(str) {
  return encode(OP_TEXT, Buffer.from(str, 'utf8'))
}

export function encodeBinary(buf) {
  return encode(OP_BINARY, Buffer.isBuffer(buf) ? buf : Buffer.from(buf))
}

export function encodeClose(code = 1000) {
  const p = Buffer.alloc(2)
  p.writeUInt16BE(code, 0)
  return encode(OP_CLOSE, p)
}

export function encodePong(payload) {
  return encode(OP_PONG, payload || Buffer.alloc(0))
}

// 增量解码器：把 TCP 字节流切成帧。feed() 返回 {opcode, payload} 数组。
const MAX_FRAME = 8 * 1024 * 1024
const MAX_MESSAGE = 8 * 1024 * 1024

export class Decoder {
  constructor(onWarn, onFatal) {
    this.buf = Buffer.alloc(0)
    this.fragments = null
    this.fragmentOp = 0
    this.fragmentBytes = 0
    this.onWarn = onWarn || (() => {})
    this.onFatal = onFatal || (() => {})
  }

  reset() {
    this.buf = Buffer.alloc(0)
    this.fragments = null
    this.fragmentBytes = 0
  }

  feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    const out = []
    for (;;) {
      if (this.buf.length < 2) break
      const b0 = this.buf[0]
      const b1 = this.buf[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let offset = 2
      if (len === 126) {
        if (this.buf.length < 4) break
        len = this.buf.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (this.buf.length < 10) break
        const big = this.buf.readBigUInt64BE(2)
        if (big > BigInt(MAX_FRAME)) {
          // 丢字节流会永久错位；直接交给上层关连接。
          this.onFatal('frame too large')
          this.reset()
          return out
        }
        len = Number(big)
        offset = 10
      }
      if (len > MAX_FRAME) { this.onFatal('frame too large'); this.reset(); return out }
      const maskLen = masked ? 4 : 0
      if (this.buf.length < offset + maskLen + len) break
      let payload = this.buf.subarray(offset + maskLen, offset + maskLen + len)
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4)
        const copy = Buffer.allocUnsafe(len)
        for (let i = 0; i < len; i++) copy[i] = payload[i] ^ mask[i & 3]
        payload = copy
      } else {
        payload = Buffer.from(payload)
      }
      this.buf = this.buf.subarray(offset + maskLen + len)

      if (opcode === OP_CONT) {
        if (!this.fragments) { this.onWarn('unexpected continuation'); continue }
        this.fragments.push(payload)
        this.fragmentBytes += payload.length
        if (this.fragmentBytes > MAX_MESSAGE) {
          this.onFatal('fragmented message too large')
          this.reset()
          return out
        }
        if (fin) {
          out.push({ opcode: this.fragmentOp, payload: Buffer.concat(this.fragments) })
          this.fragments = null
          this.fragmentBytes = 0
        }
        continue
      }
      if (!fin) {
        if (len > MAX_MESSAGE) { this.onFatal('fragmented message too large'); this.reset(); return out }
        this.fragmentOp = opcode
        this.fragments = [payload]
        this.fragmentBytes = payload.length
        continue
      }
      out.push({ opcode, payload })
    }
    return out
  }
}
