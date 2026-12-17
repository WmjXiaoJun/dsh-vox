import test from 'node:test'
import assert from 'node:assert/strict'

import { Decoder } from '../lib/ws.js'

function frame(bytes, { fin = true, opcode = 1 } = {}) {
  const payload = Buffer.from(bytes)
  return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, payload.length]), payload])
}

test('解析普通文本帧', () => {
  const warnings = []
  const decoder = new Decoder((m) => warnings.push(m))
  const out = decoder.feed(frame('{"t":"hello"}'))
  assert.equal(out.length, 1)
  assert.equal(out[0].opcode, 1)
  assert.equal(out[0].payload.toString(), '{"t":"hello"}')
  assert.deepEqual(warnings, [])
})

test('解析跨 TCP 分片的帧', () => {
  const decoder = new Decoder()
  const all = frame('abcdef')
  assert.deepEqual(decoder.feed(all.subarray(0, 3)), [])
  const out = decoder.feed(all.subarray(3))
  assert.equal(out.length, 1)
  assert.equal(out[0].payload.toString(), 'abcdef')
})

test('拼接 WebSocket 分片消息', () => {
  const decoder = new Decoder()
  const a = decoder.feed(frame('hello ', { fin: false, opcode: 1 }))
  assert.deepEqual(a, [])
  const b = decoder.feed(frame('world', { fin: true, opcode: 0 }))
  assert.equal(b.length, 1)
  assert.equal(b[0].payload.toString(), 'hello world')
})

test('超大帧触发 fatal 并不会静默错位', () => {
  const fatal = []
  const decoder = new Decoder(() => {}, (m) => fatal.push(m))
  // 0x82 = FIN + binary；127 长度；声明 9 MB，但没有后续内容
  const head = Buffer.alloc(10)
  head[0] = 0x82
  head[1] = 127
  head.writeBigUInt64BE(9n * 1024n * 1024n, 2)
  const out = decoder.feed(head)
  assert.deepEqual(out, [])
  assert.deepEqual(fatal, ['frame too large'])
})
