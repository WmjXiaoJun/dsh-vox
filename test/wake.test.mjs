import test from 'node:test'
import assert from 'node:assert/strict'

import { matchWake, createSegmenter, rms16 } from '../lib/wake.js'

const RATE = 16000
const ALIVE = Buffer.alloc(RATE * 2 / 50) // 20 ms
for (let i = 0; i < ALIVE.length / 2; i++) ALIVE.writeInt16LE(i % 2 ? 8000 : -8000, i * 2)
const QUIET = Buffer.alloc(ALIVE.length)

function feedMs(segmenter, buf, ms) {
  const out = []
  for (let t = 0; t < ms; t += 20) out.push(...segmenter.feed(buf))
  return out
}

test('唤醒词匹配允许句首语气词', () => {
  assert.deepEqual(matchWake('嗯，你好DSH', ['你好DSH']), { hit: true, rest: '', word: '你好DSH' })
  assert.equal(matchWake('你好DSH今天天气怎么样', ['你好DSH']).rest, '今天天气怎么样')
  assert.equal(matchWake('我听说你好DSH', ['你好DSH']).hit, false)
})

test('rms16 对静音和满幅的读数', () => {
  assert.equal(rms16(QUIET), 0)
  assert.ok(Math.abs(rms16(ALIVE) - 8000) < 1)
})

test('20 ms 包也按 50 ms 整帧算静音，700 ms 才切段', () => {
  const seg = createSegmenter({ minRms: 380, silenceMs: 700, maxMs: 8000 })
  const speech = feedMs(seg, ALIVE, 500)
  assert.equal(speech.length, 0)

  let silence = 0
  let segment = null
  for (let t = 0; t < 1200 && !segment; t += 20) {
    silence += 20
    const out = seg.feed(QUIET)
    if (out.length) segment = out[0]
  }
  assert.ok(segment, 'should emit one segment')
  assert.ok(silence >= 640 && silence <= 760, 'silence=' + silence)
  // 段落 = 500 ms 语音 + 约 700 ms 尾静音（按 50 ms 帧量化）
  const ms = (segment.length / (RATE * 2)) * 1000
  assert.ok(ms >= 1150 && ms <= 1300, 'segmentMs=' + ms)
})

test('过短的噪声不会切出语音段', () => {
  const seg = createSegmenter({ minRms: 380, silenceMs: 700, maxMs: 8000 })
  const out = feedMs(seg, ALIVE, 20).concat(feedMs(seg, QUIET, 800))
  assert.equal(out.length, 0)
})

test('reset 会丢掉未成帧的尾巴', () => {
  const seg = createSegmenter({ minRms: 380, silenceMs: 700, maxMs: 8000 })
  seg.feed(ALIVE.subarray(0, 100)) // 半帧
  seg.reset()
  const out = feedMs(seg, QUIET, 200)
  assert.equal(out.length, 0)
})
