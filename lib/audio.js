// 纯函数：音频与文本的搬运工具。没有 DSH 依赖，宿主测试可以直接 import。

export const PCM_RATE = 16000

/** 给一段 16 bit 单声道 PCM 套上 44 字节 WAV 头（识别服务只吃标准 WAV）。 */
export function wavWrap(pcm, sampleRate = PCM_RATE, channels = 1, bits = 16) {
  const header = Buffer.alloc(44)
  const byteRate = (sampleRate * channels * bits) / 8
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE((channels * bits) / 8, 32)
  header.writeUInt16LE(bits, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/** 读 WAV，返回 {sampleRate, pcm}；只支持 16 bit PCM。 */
export function wavUnwrap(wav) {
  if (!wav || wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF') throw new Error('not a wav')
  let off = 12
  let rate = PCM_RATE
  let data = null
  while (off + 8 <= wav.length) {
    const id = wav.toString('ascii', off, off + 4)
    const size = wav.readUInt32LE(off + 4)
    if (id === 'fmt ') rate = wav.readUInt32LE(off + 12)
    else if (id === 'data') { data = wav.subarray(off + 8, Math.min(off + 8 + size, wav.length)); break }
    off += 8 + size + (size & 1)
  }
  if (!data) throw new Error('wav has no data chunk')
  return { sampleRate: rate, pcm: data }
}

/**
 * 流式重采样（降采样用），15 抽头 Blackman 窗 sinc。
 *
 * 为什么不在设备上做：固件那套线性插值实测有沙沙声，而 Node 侧同样的算法可以用
 * 宿主测试直接验证频率响应。截止频率放在目标奈奎斯特的 0.9 倍，挡掉 8 kHz 以上。
 */
export function makeDownsampler(fromRate, toRate) {
  const step = fromRate / toRate
  const TAPS = 15
  const fc = 0.9 * (toRate / 2) / fromRate
  const h = new Float64Array(TAPS)
  let sum = 0
  for (let k = 0; k < TAPS; k++) {
    const m = k - (TAPS - 1) / 2
    const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m)
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * k) / (TAPS - 1)) + 0.08 * Math.cos((4 * Math.PI * k) / (TAPS - 1))
    h[k] = sinc * w
    sum += h[k]
  }
  for (let k = 0; k < TAPS; k++) h[k] /= sum

  const hist = new Float64Array(TAPS)
  let hp = 0
  let pos = 0
  let prev = 0
  let havePrev = false
  return (buf) => {
    const n = buf.length >> 1
    const out = Buffer.allocUnsafe((n * 2 + 8) * 2)
    let o = 0
    for (let i = 0; i < n; i++) {
      const cur = buf.readInt16LE(i * 2)
      hist[hp] = cur
      hp = (hp + 1) % TAPS
      let acc = 0
      for (let k = 0; k < TAPS; k++) acc += hist[(hp + k) % TAPS] * h[TAPS - 1 - k]
      const f = Math.round(acc)
      if (!havePrev) { prev = f; havePrev = true; continue }
      while (pos < 1) {
        if (o + 2 > out.length) break
        const v = Math.round(prev + (f - prev) * pos)
        out.writeInt16LE(v < -32768 ? -32768 : v > 32767 ? 32767 : v, o)
        o += 2
        pos += step
      }
      pos -= 1
      prev = f
    }
    return out.subarray(0, o)
  }
}

const SENTENCE_END = /[。！？!?；;\n]/

/**
 * 判断 rest[i] 是否是句末。
 *
 * 英文句号要排除小数（3.14）、版本号（v1.2）、域名/文件名（foo.js）这类误判；
 * 中文标点没有歧义，直接算句末。
 */
function isSentenceEnd(text, i) {
  const ch = text[i]
  if (SENTENCE_END.test(ch)) return true
  if (ch !== '.') return false
  const prev = i > 0 ? text[i - 1] : ''
  const next = i + 1 < text.length ? text[i + 1] : ''
  if (/\d/.test(prev) && /\d/.test(next)) return false
  if (next === '.') return false
  if (next && /[A-Za-z0-9_/\\-]/.test(next)) return false
  return true
}

/**
 * 把流式回答切成可朗读的句子。
 * minChars 控制"太短不出声"，maxChars 控制"没有标点时的硬切上限"。
 *
 * 注意：遇到短句（"好的。"）时不能停，要继续往后找下一个能凑够 minChars 的句末，
 * 否则整段回答会一直卡在 pending 里，直到 flush 才合成，边生成边说就失效了。
 */
export function splitSentences(buf, minChars = 8, maxChars = 120) {
  const out = []
  let rest = buf
  for (;;) {
    let cut = -1
    for (let i = 0; i < rest.length; i++) {
      if (!isSentenceEnd(rest, i)) continue
      if (i + 1 < minChars) continue // 太短，继续找后面的边界，让它们并进下一句
      cut = i + 1
      break
    }
    if (cut < 0) {
      if (rest.length > maxChars) {
        out.push(rest.slice(0, maxChars))
        rest = rest.slice(maxChars)
        continue
      }
      break
    }
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  return { chunks: out, rest }
}

/** Agent 的回答是 Markdown。整段照读会把标题符号、表格线念出来。 */
export function speakable(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, '（代码块略过）')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^\s*\|.*\|\s*$/gm, '')
    .replace(/^\s*[-:|\s]{3,}$/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\n{2,}/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

/** 从会话事件里抠出 assistant 正文。不同版本的载荷层级都试一遍。 */
export function textFromWireEvent(ev) {
  if (!ev || ev.type !== 'assistant/message') return ''
  const data = ev.data || {}
  const msg = data.message || data
  const blocks = msg.content || data.content || []
  if (!Array.isArray(blocks)) return ''
  return blocks.map((b) => (b && b.type === 'text' ? String(b.text ?? '') : '')).join('').trim()
}

/**
 * 把新增文本折算成增量：同一条消息在长 → 取尾巴；换了新消息 → 另起一行。
 * 这是"边生成边说"的前提，否则每来一帧都要重念整段。
 */
export function makeConsume() {
  let current = ''
  const parts = []
  return (text) => {
    if (text === current) return ''
    if (current && text.startsWith(current)) {
      const delta = text.slice(current.length)
      current = text
      return delta
    }
    if (current) parts.push(current)
    current = text
    return (parts.length ? '\n' : '') + text
  }
}
