// 语音层：把「识别」和「合成」收敛成两个动作，底层可换实现。
//
//   builtin  DSH 自带的 speechToText / textToSpeech（默认）
//   sidecar  本地 Python 语音服务（可选，需自己起；本包不带）
//
// 为什么要这层：TTS 的原生采样率由 provider 决定（deepseek-tts 是 24 kHz），
// 设备端只接受一种采样率——开机配一次 codec 之后不再切。所以统一在网关降采样到 16 k。

import { makeDownsampler } from './audio.js'

const TARGET_RATE = 16000

function summarizeStt(snapshot) {
  if (!snapshot) return null
  const selected = snapshot.selection || {}
  const providers = Array.isArray(snapshot.providers) ? snapshot.providers : []
  const chosen = providers.find((p) => String(p.id) === String(selected.providerId)) || providers[0]
  if (!chosen) return { providers: providers.length, selected: selected.providerId || null, ready: false }
  return {
    id: String(chosen.id),
    name: chosen.name,
    location: chosen.location,
    phase: chosen.preparation && chosen.preparation.phase ? chosen.preparation.phase : 'unknown',
    languages: chosen.languages || [],
    // standby = 模型已就绪但 worker 空闲释放，下一次识别会自动唤醒；waking/loading 同理排队。
    // 只认 ready 会把"空闲"误判成"不可用"，用户一按就报"语音识别未就绪"。
    ready: !!chosen.preparation && ['ready', 'standby', 'waking', 'loading'].includes(chosen.preparation.phase),
  }
}

function summarizeTts(snapshot) {
  if (!snapshot) return null
  const providers = Array.isArray(snapshot.providers) ? snapshot.providers : []
  const chosen = providers.find((p) => String(p.id) === String(snapshot.selected)) || providers[0]
  if (!chosen) return { providers: providers.length, ready: false }
  return {
    id: String(chosen.id),
    name: chosen.name,
    location: chosen.location,
    phase: chosen.availability && chosen.availability.phase ? chosen.availability.phase : 'unknown',
    voice: chosen.voice,
    voices: chosen.voices || [],
    sampleRate: chosen.audio && chosen.audio.sampleRate ? chosen.audio.sampleRate : null,
    maxCharacters: chosen.maxCharacters,
    ready: !!chosen.availability && chosen.availability.phase === 'ready',
  }
}

export function createVoice(ctx, conf, log) {
  const cfg = conf.voice || {}
  const mode = cfg.mode || 'builtin'
  // sidecar 从来没实现过；至少别让配置看起来生效了。
  if (mode !== 'builtin' && mode !== 'sidecar') log('voice.mode=' + mode + ' 未知，按 builtin 处理')
  if (mode === 'sidecar') log('voice.mode=sidecar 尚未实现，仍使用 DSH 内置 speechToText / textToSpeech')

  const sttService = () => ctx.get('speechToText')
  const ttsService = () => ctx.get('textToSpeech')

  function status() {
    const out = { mode, targetRate: TARGET_RATE, stt: null, tts: null }
    try {
      const svc = sttService()
      out.stt = svc && typeof svc.snapshot === 'function' ? summarizeStt(svc.snapshot()) : { missing: true }
    } catch (err) { out.stt = { error: String(err && err.message ? err.message : err) } }
    try {
      const svc = ttsService()
      out.tts = svc && typeof svc.snapshot === 'function' ? summarizeTts(svc.snapshot()) : { missing: true }
    } catch (err) { out.tts = { error: String(err && err.message ? err.message : err) } }
    out.usable = !!(out.stt && out.stt.ready) && !!(out.tts && out.tts.ready)
    return out
  }

  /** 语音识别的实际入口。wav 是 16 kHz 单声道 16 bit 的完整 WAV。 */
  async function transcribe(wav, signal) {
    const svc = sttService()
    if (!svc) throw new Error('speechToText 服务不可用')
    const spec = svc.resolve({ audio: wav, language: conf.language || 'zh' })
    const started = Date.now()
    const transcript = await svc.transcribe(spec, signal)
    const text = String((transcript && transcript.text) || '').trim()
    return { text, ms: Date.now() - started }
  }

  /**
   * 合成一段文本，按块产出 16 kHz 单声道 PCM。
   * 首个 yield 是 { type: 'format', sourceRate }，之后是 { type: 'pcm', data }。
   * provider 原生就是 16 k 时不做重采样。
   */
  async function* speak(text, signal) {
    const svc = ttsService()
    if (!svc) throw new Error('textToSpeech 服务不可用')
    const spec = svc.resolve({ text })
    const info = (spec.provider && spec.provider.info) || {}
    const sourceRate = (info.audio && info.audio.sampleRate) || TARGET_RATE
    const downsample = sourceRate === TARGET_RATE ? null : makeDownsampler(sourceRate, TARGET_RATE)
    yield { type: 'format', sourceRate, rate: TARGET_RATE }

    // provider 直接透传 HTTP 响应体分块，块长度可能是奇数。按 int16 逐块解析时，
    // 一个奇数字节就会让后面所有样本错位半个采样 —— 听感是整段变成"沙沙"的噪声。
    // 所以跨块保留那个落单的字节，永远只处理完整采样。
    let carry = Buffer.alloc(0)
    const align = (chunk) => {
      let buf = carry.length ? Buffer.concat([carry, chunk]) : chunk
      carry = Buffer.alloc(0)
      if (buf.length & 1) {
        carry = Buffer.from(buf.subarray(buf.length - 1))
        buf = buf.subarray(0, buf.length - 1)
      }
      return buf
    }

    for await (const chunk of svc.synthesize(spec, signal)) {
      const buf = align(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      if (!buf.length) continue
      if (downsample) {
        const out = downsample(buf)
        if (out.length) yield { type: 'pcm', data: out }
      } else {
        yield { type: 'pcm', data: buf }
      }
    }
    // 末尾若剩下半个采样，直接丢弃（不足一个采样，没有意义）。
  }

  /** 启动时打印一次，出问题时不用猜是哪一层没就绪。 */
  function logStatus() {
    const s = status()
    const fmt = (v, label) => {
      if (!v) return label + '=missing'
      if (v.missing) return label + '=missing'
      if (v.error) return label + '=error(' + v.error + ')'
      return label + '=' + (v.id || '?') + '/' + (v.phase || '?')
    }
    log('voice mode=' + mode + ' ' + fmt(s.stt, 'stt') + ' ' + fmt(s.tts, 'tts'))
    if (s.tts && (s.tts.missing || s.tts.error)) {
      log('TTS 不可用：本机 DSH 没有 textToSpeech 服务。语音回合会退化为纯文本，' +
        'device_say 只发 text 帧；需要 DSH >= 0.3.0-rc.3 并启用对应语音包。')
    }
  }

  const sttReady = () => {
    const s = status()
    return !!(s.stt && s.stt.ready)
  }
  const ttsReady = () => {
    const s = status()
    if (!(s.tts && s.tts.phase)) return false
    // 正在唤醒/加载也允许尝试：synthesize 会等它起来，直接判死会退化成纯文本。
    return !!s.tts.ready || s.tts.phase === 'waking' || s.tts.phase === 'loading'
  }

  return {
    mode,
    status,
    transcribe,
    speak,
    logStatus,
    sttReady,
    ttsReady,
    ready: () => sttReady() && ttsReady(),
  }
}
