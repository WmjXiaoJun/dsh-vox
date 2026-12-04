// 唤醒词与端点检测：纯函数，宿主可测。
//
// 为什么唤醒词放在网关而不是固件：
// C3 上能跑的是 ESP-SR 的固定模型（"你好小智"之类），"你好DSH / 你好大肥鱼"没有现成模型，
// 自己训一个 WakeNet 需要 Espressif 的定制服务。而网关手上有完整的 ASR——把连续音频按
// 能量切成句子，识别出来再看开头是不是唤醒词，改词只改配置，不用重新烧固件。
//
// 代价是唤醒延迟多一次识别（约 0.6–1 s），换来的是任意唤醒词。

const PUNCT = /[\s，。！？、,.!?；;：:"'「」（）()~～]/g

export function normalize(text) {
  return String(text || '').toLowerCase().replace(PUNCT, '')
}

/** 16 bit 单声道 PCM 的均方根，用来区分"有人在说话"和"环境噪声"。 */
export function rms16(buf) {
  const n = buf.length >> 1
  if (!n) return 0
  let sum = 0
  for (let i = 0; i < n; i++) {
    const v = buf.readInt16LE(i * 2)
    sum += v * v
  }
  return Math.sqrt(sum / n)
}

/**
 * 在识别文本里找唤醒词。
 * 返回 { hit, rest, word }：rest 是唤醒词之后的部分（可能为空）。
 */
export function matchWake(text, words) {
  const norm = normalize(text)
  if (!norm) return { hit: false }
  for (const raw of words || []) {
    const word = normalize(raw)
    if (!word) continue
    const at = norm.indexOf(word)
    // 允许在句首或很短的前缀里出现（"嗯你好DSH"），太靠后多半是句子中间碰巧命中。
    if (at >= 0 && at <= 2) {
      const rest = norm.slice(at + word.length).replace(/^[，。！？、,.!?；;:]+/, '')
      return { hit: true, rest, word: raw }
    }
  }
  return { hit: false }
}

/**
 * 能量端点检测。喂 50 ms 一块，吐出一个完整的语音段。
 *
 *   feed(buf) → Buffer | null
 *
 * 自适应噪声底：静音时缓慢下沉，有人说话时立刻判定，避免空调声把阈值顶高。
 */
export function createSegmenter(options = {}) {
  const minRms = Number(options.minRms) || 380
  const silenceMs = Number(options.silenceMs) || 700
  const maxMs = Number(options.maxMs) || 8000
  const frameMs = Number(options.frameMs) || 50
  const startFrames = 2
  const silenceFrames = Math.ceil(silenceMs / frameMs)

  let noise = minRms / 2
  let speaking = false
  let speechFrames = 0
  let silentFrames = 0
  let chunks = []
  let bytes = 0

  const reset = () => {
    speaking = false
    speechFrames = 0
    silentFrames = 0
    chunks = []
    bytes = 0
  }

  return {
    reset,
    get speaking() { return speaking },
    feed(buf) {
      const level = rms16(buf)
      const threshold = Math.max(minRms, noise * 2.4)
      const loud = level > threshold

      if (!speaking) {
        // 噪声底只在不说话时更新，且只允许缓慢上升。
        noise = level < noise ? (noise * 0.8 + level * 0.2) : Math.min(level, noise * 1.02 + 2)
        if (!loud) return null
        speechFrames += 1
        if (speechFrames < startFrames) return null
        speaking = true
        chunks = []
        bytes = 0
        silentFrames = 0
      }

      chunks.push(Buffer.from(buf))
      bytes += buf.length
      silentFrames = loud ? 0 : silentFrames + 1

      const tooLong = (bytes / 32000) * 1000 >= maxMs
      if (silentFrames >= silenceFrames || tooLong) {
        const out = Buffer.concat(chunks)
        const ms = (bytes / 32000) * 1000
        reset()
        return ms >= 350 ? out : null
      }
      return null
    },
  }
}
