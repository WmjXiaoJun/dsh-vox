import test from 'node:test'
import assert from 'node:assert/strict'

import {
  splitSentences,
  makeConsume,
  wavWrap,
  wavUnwrap,
  speakable,
  textFromWireEvent,
  makeDownsampler,
  PCM_RATE,
} from '../lib/audio.js'

test('短首句不会卡住整段：要继续找下一个边界', () => {
  const { chunks, rest } = splitSentences('好的。我马上试一下这个方案。', 8, 120)
  assert.deepEqual(chunks, ['好的。我马上试一下这个方案。'])
  assert.equal(rest, '')
})

test('没有标点时按 maxChars 硬切，且保留尾巴', () => {
  const text = '啊'.repeat(25)
  const { chunks, rest } = splitSentences(text, 8, 10)
  assert.deepEqual(chunks, ['啊'.repeat(10), '啊'.repeat(10)])
  assert.equal(rest, '啊'.repeat(5))
})

test('英文句号也能断句', () => {
  const { chunks } = splitSentences('hello world. this is a test.', 8, 120)
  assert.deepEqual(chunks, ['hello world.', ' this is a test.'])
})

test('小数/版本号里的点不是句末', () => {
  const { chunks } = splitSentences('版本是 3.14 之后再说。', 8, 120)
  assert.deepEqual(chunks, ['版本是 3.14 之后再说。'])
})

test('makeConsume 对增长取尾巴，换消息另起一段', () => {
  const consume = makeConsume()
  assert.equal(consume('你好'), '你好')
  assert.equal(consume('你好，世界'), '，世界')
  assert.equal(consume('新的消息'), '\n新的消息')
  assert.equal(consume('新的消息，继续'), '，继续')
  assert.equal(consume('新的消息，继续'), '')
})

test('WAV 包装/解包 round-trip', () => {
  const pcm = Buffer.alloc(320 * 2)
  for (let i = 0; i < 320; i++) pcm.writeInt16LE(i - 160, i * 2)
  const wav = wavWrap(pcm, PCM_RATE)
  const back = wavUnwrap(wav)
  assert.equal(back.sampleRate, PCM_RATE)
  assert.deepEqual(back.pcm, pcm)
})

test('24k -> 16k 降采样输出长度约为 2/3', () => {
  const input = Buffer.alloc(2400 * 2)
  for (let i = 0; i < 2400; i++) input.writeInt16LE(Math.round(8000 * Math.sin(i / 8)), i * 2)
  const down = makeDownsampler(24000, 16000)
  const out = down(input)
  assert.ok(out.length > 0)
  const samples = out.length / 2
  assert.ok(samples >= 1550 && samples <= 1620, 'samples=' + samples)
})

test('speakable 去掉 Markdown 标记', () => {
  const text = speakable('# 标题\n\n**粗体** `代码`\n- 列表\n| a | b |\n|---|---|\n[链接](https://x)')
  assert.ok(!text.includes('#'))
  assert.ok(!text.includes('**'))
  assert.ok(!text.includes('|'))
  assert.ok(text.includes('链接'))
})

test('textFromWireEvent 从 assistant/message 里取正文', () => {
  const ev = {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '你好' }, { type: 'tool-call' }] } },
  }
  assert.equal(textFromWireEvent(ev), '你好')
  assert.equal(textFromWireEvent({ type: 'tool/result', data: {} }), '')
})
