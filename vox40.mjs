// dsh-vox —— DSH 语音终端。
//
// 设备只是耳朵和嘴：它把一段 PCM 送上来，插件把这段音频变成一句话，塞进一个**真实的
// DSH 会话**，再把会话的回答按句合成念回去。因为进的是真实会话，Agent 有什么工具，
// 语音端就有什么能力——"控制 DSH 所有功能"不需要白名单。
//
// 协议：文本帧 = JSON 控制，二进制帧 = 一段连续 PCM（上行麦克风，下行扬声器）。
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { appendFileSync, readFileSync, watch, openSync, readSync, closeSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { networkInterfaces } from 'node:os'

import {
  handshake, Decoder, encodeText, encodeBinary, encodeClose, encodePong,
  OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING,
} from './lib/ws.js?v=40'
import {
  PCM_RATE, wavWrap, wavUnwrap, speakable, splitSentences, textFromWireEvent, makeConsume,
} from './lib/audio.js?v=40'
import { createVoice } from './lib/voice.js?v=40'
import { createControl } from './lib/control.js?v=40'
import { matchIntent, replyFor } from './lib/intent.js?v=40'
import { listPorts, withPort, summarizeLog } from './lib/serial.js?v=40'
import { matchWake, createSegmenter } from './lib/wake.js'
import { listWorkspaces, matchWorkspace, workspaceOf, currentCwd, moveSessionTo } from './lib/workspaces.js'

export const name = 'dsh-vox'

const RUNTIME_LOG = join(dirname(fileURLToPath(import.meta.url)), 'runtime.log')
function trace(msg) {
  try { appendFileSync(RUNTIME_LOG, new Date().toISOString() + ' ' + msg + '\n') } catch {}
}

const DEFAULTS = {
  path: '/device/ws',
  // 必须另开监听：DSH 的 webServer 只绑 127.0.0.1，局域网设备连不到。
  devicePort: 8098,
  token: '',
  cwd: '',
  agentPreset: '',
  promptMode: 'queue',
  turnTimeoutMs: 180000,
  language: 'zh',
  voice: { mode: 'builtin', sampleRate: PCM_RATE },
  intent: true,
  deviceConfirm: true,
  // 空 = 用默认的危险工具清单（见 GUARDED_BY_DEFAULT）。
  guardedTools: [],
  maxSpeakChars: 600,
  ttsMinChars: 8,
  ttsMaxChars: 120,
  maxUtteranceMs: 30000,
  // 免按键：设备持续上行，网关按能量分段、识别、匹配唤醒词。
  handsFree: true,
  wakeWords: ['你好DSH', '你好大肥鱼', '嗨DSH', '嗨大肥鱼', '你好，DSH', '嗨，大肥鱼'],
  wakeReply: '我在。',
  wakeArmMs: 6000,
  hfSilenceMs: 700,
  hfMinRms: 380,
  hfMaxMs: 8000,
}

const GUARDED_BY_DEFAULT = ['terminal', 'delete_file', 'move_file', 'write_file', 'edit_file', 'apply_patch']

const VOICE_PROMPT = [
  '用户此刻是通过一台语音设备在和你说话：你看到的这句话是语音识别出来的，回答会被直接朗读出来。',
  '因此：回答要短，先说结论；不要用 Markdown 标题、表格、代码块；不要念 URL 和文件路径的长串；',
  '需要分点时用"第一、第二"，数字和单位读得出来的写法。',
  '被识别错的词按上下文猜，不要反问"你刚才说的是不是某某"超过一次。',
  '危险操作（删除、覆盖、执行破坏性命令）先说清楚要做什么，等用户在设备上说"确认"再动手。',
  '用户可以用语音切换工作区（"切到 XX 工作区"）；切换之后你就在那个目录里干活，不要再问路径。',
].join('\n')

// ---------------------------------------------------------------- 小工具

function json(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    // 主界面状态条直接请求 :8098（webServer 的挂载在插件热重载后会丢），
    // 跨源读取需要 CORS。
    'access-control-allow-origin': '*',
  })
  res.end(body)
}

// 本机各个网卡的 IPv4，面板里直接给设备该连的 ws:// 地址。
function localHosts() {
  const out = []
  const ifs = networkInterfaces()
  for (const [name, list] of Object.entries(ifs)) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address })
    }
  }
  return out
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function encodePing() {
  return Buffer.from([0x89, 0x00])
}

// ---------------------------------------------------------------- 连接

class Connection {
  constructor(owner, socket, devId) {
    this.owner = owner
    this.socket = socket
    this.devId = devId
    this.decoder = new Decoder((m) => owner.log('ws warn: ' + m))
    this.pcm = []
    this.pcmBytes = 0
    this.listening = false
    this.turn = null
    this.closed = false
    this.state = 'idle'
    this.lastSeen = Date.now()
    this.heartbeat = null
    this.hf = false
    this.wakeUntil = 0
    // 设备 hello / diag 上报的网络信息，面板用来显示和排障。
    this.net = null
    this.diag = null
    // 面板状态：网关维护页码和翻屏位置，设备只发"翻页/翻屏/选中"。
    this.menuPage = 0
    this.menuOffset = undefined
    this.segmenter = createSegmenter({
      minRms: owner.conf.hfMinRms,
      silenceMs: owner.conf.hfSilenceMs,
      maxMs: owner.conf.hfMaxMs,
    })
  }

  send(obj) {
    if (this.closed) return
    try { this.socket.write(encodeText(JSON.stringify(obj))) } catch { this.closed = true }
  }

  sendPcm(buf) {
    if (this.closed || !buf || !buf.length) return
    try {
      // 设备侧 WS 接收缓冲有限：单帧最多 4 KB（2000 个 16-bit 采样，125 ms）。
      // 之前整段 TTS 一次性发，超过 8 KB 就触发设备"接收缓冲溢出"断链，
      // 每次重连还会漏掉一块堆，几轮之后设备卡死。
      const MAX_FRAME = 4000
      for (let off = 0; off < buf.length; off += MAX_FRAME) {
        this.socket.write(encodeBinary(buf.subarray(off, Math.min(buf.length, off + MAX_FRAME))))
      }
    } catch { this.closed = true }
  }

  setState(s, msg, force = false) {
    // 逐句合成会反复调用；同状态不重复下发，否则设备状态机会被刷爆。
    // force 用于设备重连/异常兜底：即使网关内部状态没变，也要把真实状态补发一次，
    // 否则设备端可能永远停在上一屏。
    if (!force && this.state === s && !msg) return
    this.state = s
    trace('state ' + s + (msg ? ' (' + msg + ')' : ''))
    this.send({ t: 'state', s, msg: msg || undefined })
  }

  attach() {
    this.socket.setNoDelay?.(true)
    this.socket.setKeepAlive?.(true, 15000)
    this.socket.on('data', (chunk) => {
      this.lastSeen = Date.now()
      try { this.onFrames(this.decoder.feed(chunk)) } catch (err) { this.owner.log('frame error: ' + err.message) }
    })
    this.socket.on('error', () => this.close())
    this.socket.on('close', () => this.close())
    // 心跳只用于探测半开连接；不主动断开，避免误杀不发 pong 的固件。
    this.heartbeat = setInterval(() => {
      if (this.closed) return
      if (Date.now() - this.lastSeen > 180000) { this.close(); return }
      try { this.socket.write(encodePing()) } catch { this.close() }
    }, 30000)
    this.heartbeat.unref?.()
  }

  onFrames(frames) {
    for (const f of frames) {
      if (f.opcode === OP_PING) { try { this.socket.write(encodePong(f.payload)) } catch {} ; continue }
      if (f.opcode === OP_CLOSE) { try { this.socket.write(encodeClose(1000)) } catch {} ; this.close(); return }
      if (f.opcode === OP_BINARY) { this.onAudio(f.payload); continue }
      if (f.opcode !== OP_TEXT) continue
      let msg
      try { msg = JSON.parse(f.payload.toString('utf8')) } catch { continue }
      this.onControl(msg)
    }
  }

  onControl(msg) {
    const o = this.owner
    switch (msg.t) {
      case 'hello':
        o.log('hello from ' + this.devId + ' fw=' + (msg.fw || '?'))
        this.net = {
          ssid: msg.ssid || '',
          ip: msg.ip || '',
          rssi: Number(msg.rssi) || 0,
          gw: msg.gw || '',
          port: Number(msg.port) || 0,
          fw: msg.fw || null,
        }
        // 同一台设备重连时把旧连接踢掉：否则状态里会出现一串同名设备，
        // 推送也会打到已经断掉的 socket 上。
        for (const c of [...o.connections]) {
          if (c !== this && c.devId === this.devId) {
            o.log('replacing stale connection for ' + this.devId)
            c.close()
          }
        }
        this.hf = !!o.conf.handsFree
        // 重连后补一次状态：设备掉线期间网关可能已经跑完回合，
        // 不补的话 UI 会一直停在"思考中"。
        if (!this.turn) this.setState('idle', undefined, true)
        o.sendWorkspace(this)
        this.send({
          t: 'hello', ok: true, dev: this.devId, fw: msg.fw || null,
          bound: o.attachedInfo(),
          voice: o.voiceStatus(),
          features: { stt: o.voiceReady().stt, tts: o.voiceReady().tts, intent: !!o.conf.intent, handsFree: this.hf },
        })
        this.send({ t: 'hf', on: this.hf })
        return
      case 'ack':
        o.noteAck(this.devId, msg.what)
        return
      case 'diag':
        this.diag = msg
        if (msg.ssid || msg.ip) {
          this.net = { ...(this.net || {}), ssid: msg.ssid || '', ip: msg.ip || '', rssi: Number(msg.rssi) || 0, gw: msg.gw || '', port: Number(msg.port) || 0 }
        }
        o.log('diag from ' + this.devId + ': ' + (msg.ssid || '?') + ' ' + (msg.ip || '?'))
        return
      case 'listen':
        this.segmenter.reset()
        // 正在播报时再按：只掐声音，不杀 Agent 回合——它可能正在跑任务。
        if (this.turn) {
          if (this.turn.state === 'speaking') this.muteTurn()
          else if (this.turn.state === 'thinking') { /* 允许再录一次，排队 */ }
        }
        this.pcm = []
        this.pcmBytes = 0
        this.listening = true
        this.setState('listening')
        // 录音看门狗：12 秒没有音频就报错并回到 idle，避免两边状态对不上。
        clearTimeout(this.listenWatch)
        const armListenWatch = () => {
          this.listenWatch = setTimeout(() => {
            if (!this.listening) return
            if (Date.now() - (this.lastAudio || 0) < 6000) { armListenWatch(); return }
            this.listening = false
            this.pcm = []
            this.pcmBytes = 0
            this.setState('idle')
            this.send({ t: 'error', msg: '没有收到声音' })
          }, 12000)
        }
        armListenWatch()
        return
      case 'eou':
        trace('eou listening=' + this.listening + ' pcm=' + this.pcmBytes + 'B')
        if (!this.listening) {
          this.send({ t: 'error', msg: 'not listening' })
          this.setState('idle', 'not listening', true)
          return
        }
        this.listening = false
        if (!o.voiceReady().stt) {
          this.send({ t: 'error', msg: '语音识别未就绪' })
          this.setState('error', '语音识别未就绪，请在设置里启用语音输入')
          return
        }
        o.handleUtterance(this, Buffer.concat(this.pcm)).catch((err) => {
          o.log('utterance failed: ' + (err && err.message ? err.message : String(err)))
          this.setState('error', err && err.message ? err.message : String(err))
        })
        this.pcm = []
        this.pcmBytes = 0
        return
      case 'abort':
        this.abortTurn(true)
        return
      case 'ask':
        o.sendStatus(this)
        return
      case 'menu':
        o.handleMenu(this, msg).catch((err) => o.log('menu failed: ' + (err && err.message ? err.message : err)))
        return
      case 'pick':
        trace('pick ' + msg.id)
        o.handlePick(this, msg.id).catch((err) => o.log('pick failed: ' + (err && err.message ? err.message : err)))
        return
      case 'new':
        o.newVoiceSession(this).catch((err) => o.log('new session failed: ' + (err && err.message ? err.message : err)))
        return
      default:
        this.send({ t: 'error', msg: 'unknown frame: ' + msg.t })
    }
  }

  onAudio(buf) {
    this.lastAudio = Date.now()
    if (this.listening) {
      const cap = (this.owner.conf.maxUtteranceMs / 1000) * PCM_RATE * 2
      if (this.pcmBytes + buf.length > cap) {
        this.listening = false
        this.pcm = []
        this.pcmBytes = 0
        this.send({ t: 'error', msg: 'utterance too long' })
        this.setState('idle')
        return
      }
      this.pcm.push(buf)
      this.pcmBytes += buf.length
      return
    }
    if (this.hf) this.onHandsFreeAudio(buf)
  }

  // 免按键：持续到达的 PCM 只做分段，真正干活的是 owner.handleHandsFree。
  onHandsFreeAudio(buf) {
    if (this.closed) return
    // 回合进行中（思考/播报）不接新语音：会把自己的声音录回来，也会抢话。
    if (this.turn) { this.segmenter.reset(); return }
    const segment = this.segmenter.feed(buf)
    if (!segment) return
    this.owner.handleHandsFree(this, segment).catch((err) => {
      this.owner.log('hands-free failed: ' + (err && err.message ? err.message : err))
    })
  }

  muteTurn() {
    const t = this.turn
    if (!t) return
    t.muted = true
    try { t.speechAbort.abort() } catch {}
    this.setState('listening')
  }

  abortTurn(cancelSession) {
    const t = this.turn
    if (!t) return
    try { t.abort.abort() } catch {}
    this.turn = null
    if (cancelSession && t.sessionId) this.owner.control.cancelTurn(t.sessionId)
    this.setState('idle', 'aborted')
  }

  close() {
    if (this.closed) return
    this.closed = true
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.abortTurn(false)
    try { this.socket.destroy() } catch {}
    this.owner.connections.delete(this)
  }
}

// ---------------------------------------------------------------- 播报器

// 按句合成、串行推送。回答边生成边说，不等整段跑完。
class Speaker {
  constructor(conn, voice, conf, turn, log, opts = {}) {
    this.conn = conn
    this.voice = voice
    this.conf = conf
    this.turn = turn
    this.log = log
    // 独立播报（device_say / L0 回话）时 conn.turn 不指向本 turn，不能走"是否仍是当前回合"的判断。
    this.ownsTurn = opts.ownsTurn !== false
    this.queue = []
    this.pending = ''
    this.chain = Promise.resolve()
    this.ended = false
    this.announced = false
    this.spokenChars = 0
    // 推送节流：TTS 合成比实时快得多（44 秒音频 13 秒就合成完）。一口气灌给设备会
    // 撑爆它那点环形缓冲，表现是越到后面越破音。这里限制最多领先播放头 leadMs。
    this.leadMs = Number(conf.audioLeadMs) || 250
    this.sentBytes = 0
    this.playStart = 0
  }

  pushChunk(raw) {
    const cap = Number(this.conf.maxSpeakChars) || 600
    if (this.spokenChars >= cap) return
    let text = speakable(raw)
    if (!text) return
    if (this.spokenChars + text.length > cap) {
      const room = Math.max(0, cap - this.spokenChars)
      text = text.slice(0, room).trim() + '……后面还有内容，请看屏幕。'
      this.spokenChars = cap
      this.queue.push(text)
      return
    }
    this.spokenChars += text.length
    this.queue.push(text)
  }

  async synthOne(chunk) {
    if (this.turn.muted) return
    const gen = this.voice.speak(chunk, this.turn.speechAbort.signal)
    for await (const item of gen) {
      if (this.stale()) return
      if (item.type === 'format') {
        if (!this.announced) {
          this.announced = true
          this.conn.send({ t: 'tts', encoding: 'pcm-s16le', sampleRate: item.rate })
        }
        this.conn.setState('speaking')
        continue
      }
      if (item.type === 'pcm') await this.pushPaced(item.data)
    }
  }

  async pushPaced(buf) {
    if (!this.playStart) this.playStart = Date.now()
    this.sentBytes += buf.length
    const playedMs = (this.sentBytes / (PCM_RATE * 2)) * 1000
    const wait = playedMs - (Date.now() - this.playStart) - this.leadMs
    if (wait > 8) await new Promise((r) => setTimeout(r, wait))
    if (this.stale()) return
    this.conn.sendPcm(buf)
  }

  pump() {
    this.chain = this.chain.then(async () => {
      while (this.queue.length) {
        if (this.stale()) return
        const chunk = this.queue.shift()
        try { await this.synthOne(chunk) } catch (err) {
          if (!this.turn.speechAbort.signal.aborted) this.log('tts failed: ' + (err && err.message ? err.message : err))
        }
      }
    })
    return this.chain
  }

  stale() {
    if (this.turn.muted) return true
    return this.ownsTurn ? this.conn.turn !== this.turn : false
  }

  feed(delta) {
    if (this.ended || this.turn.muted) return
    this.pending += delta
    const { chunks, rest } = splitSentences(this.pending, this.conf.ttsMinChars, this.conf.ttsMaxChars)
    this.pending = rest
    for (const c of chunks) this.pushChunk(c)
    if (this.queue.length) this.pump()
  }

  flush() {
    if (this.ended) return
    const tail = this.pending
    this.pending = ''
    if (tail.trim()) this.pushChunk(tail)
    this.ended = true
    this.pump()
  }

  async done() {
    this.flush()
    await this.chain
    await Promise.resolve()
  }
}

// ---------------------------------------------------------------- 插件

export function apply(ctx, config = {}) {
  const conf = { ...DEFAULTS, ...(config || {}), voice: { ...DEFAULTS.voice, ...((config || {}).voice || {}) } }
  trace('apply enter')

  const logger = ctx.logger
  const log = (m) => {
    if (logger && typeof logger.info === 'function') logger.info('[dsh-vox] ' + m)
    else console.log('[dsh-vox] ' + m)
  }

  const connections = new Set()
  const deviceSessions = new Map()
  // 每台设备选过的工作区目录：会话还没建时先记下来，建会话时用它。
  const deviceCwd = new Map()
  const activeVoiceSessions = new Set()
  const pendingConfirm = new Map()
  const armedConfirm = new Map()
  let attached = null
  let lastAnswer = ''
  let disposers = []
  let heartbeat = null

  const voice = createVoice(ctx, conf, log)
  const control = createControl(ctx, log)

  const voiceReady = () => {
    const s = voice.status()
    return {
      stt: !!(s.stt && s.stt.ready),
      tts: !!(s.tts && s.tts.ready),
      detail: s,
    }
  }
  const voiceStatus = () => voice.status()

  // ---- 识别模型：查询 / 触发下载 / 切换 provider
  function localAsrId(snap) {
    const providers = (snap && snap.providers) || []
    const hit = providers.find((p) => /sensevoice/i.test(String(p.id)))
    return hit ? hit.id : null
  }

  async function asrAction(action, providerId) {
    const svc = ctx.get('speechToText')
    if (!svc) throw new Error('speechToText 服务不可用')
    const snap = svc.snapshot()
    if (action === 'prepare') {
      const id = providerId || localAsrId(snap)
      if (!id) throw new Error('没有本地识别 provider（sensevoice-local）')
      svc.prepare(id)
      return { started: String(id), snapshot: svc.snapshot() }
    }
    if (action === 'use') {
      const id = providerId || localAsrId(snap)
      if (!id) throw new Error('没有可选的识别 provider')
      await svc.configure({ providerId: id })
      return { selected: String(id), snapshot: svc.snapshot() }
    }
    return { snapshot: snap }
  }

  // ---- 绑定：设备说的话进哪个会话
  function attachedInfo() {
    return attached ? { sessionId: attached.sessionId, title: attached.title, since: attached.since } : null
  }

  async function attach(sessionId) {
    if (!sessionId) {
      attached = null
      log('detached')
      return null
    }
    let title = ''
    try {
      const map = await control.titlesOf([sessionId])
      title = map.get(String(sessionId)) || ''
    } catch {}
    attached = { sessionId: String(sessionId), title: title || String(sessionId), since: Date.now() }
    // 显式绑定（设备选中/工具 switch）记一次"设备选择"，和网页端当前会话比时间戳。
    deviceChoice = { sessionId: String(sessionId), at: Date.now() }
    log('attached -> ' + sessionId + (title ? ' (' + title + ')' : ''))
    return attachedInfo()
  }

  async function ensureDeviceSession(devId) {
    const known = deviceSessions.get(devId)
    if (known) return known
    // 先复用上一轮 DSH 里的语音会话：以前每次重启插件都新建一个会话，
    // 会话列表里就堆出一串"未命名"。
    try {
      const recent = await control.sessions(50)
      const reuse = recent.find((s) => /^语音终端/.test(String(s.title || '')))
      if (reuse && reuse.id) {
        deviceSessions.set(devId, reuse.id)
        log('reuse voice session for ' + devId + ': ' + reuse.id)
        return reuse.id
      }
    } catch (err) {
      log('voice session lookup failed: ' + (err && err.message ? err.message : err))
    }
    const id = await control.newSession(deviceCwd.get(devId) || conf.cwd || undefined)
    deviceSessions.set(devId, id)
    const now = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const title = '语音终端 · ' + (now.getMonth() + 1) + '-' + pad(now.getDate()) + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes())
    try { await control.rename(id, title) } catch (err) { log('rename voice session failed: ' + (err && err.message ? err.message : err)) }
    log('device session for ' + devId + ': ' + id + ' (' + title + ')')
    return id
  }

  // 网页端当前打开的会话（客户端插件上报）：优先级高于设备自己的选择，
  // 让"对着设备说话"直接落进网页里正在看的那个会话。
  let webActive = null       // { sessionId, at }
  let deviceChoice = null    // { sessionId, at }

  function currentVoiceSession(devId) {
    // 归档的会话不再作为目标，回退到下一个候选。
    const hidden = control.archivedIds()
    const ok = (id) => (id && !hidden.has(String(id)) ? id : null)
    if (webActive && (!deviceChoice || webActive.at >= deviceChoice.at)) {
      const id = ok(webActive.sessionId)
      if (id) return id
    }
    if (deviceChoice) {
      const id = ok(deviceChoice.sessionId)
      if (id) return id
    }
    const att = ok(attached ? attached.sessionId : null)
    if (att) return att
    const dev = ok(deviceSessions.get(devId) || null)
    if (dev) return dev
    return null
  }

  async function targetSession(devId) {
    const cur = currentVoiceSession(devId)
    if (cur) return cur
    return ensureDeviceSession(devId)
  }

  // 当前语音会话：网页端当前会话 > 设备最近选择 > 投送会话 > 设备专用会话。
  const activeSessionId = (conn) => currentVoiceSession(conn.devId)

  function isVoiceSession(sessionId) {
    if (!sessionId) return false
    if (activeVoiceSessions.has(String(sessionId))) return true
    for (const id of deviceSessions.values()) if (String(id) === String(sessionId)) return true
    return false
  }

  // ---- 状态快照
  async function sendStatus(conn) {
    try {
      const list = listWorkspaces(ctx)
      const cwd = attached ? await currentCwd(ctx, attached.sessionId) : null
      const snap = await control.snapshot({
        device: { online: connections.size, ids: [...connections].map((c) => c.devId) },
        attached: attachedInfo(),
        workspaces: list,
        workspace: cwd ? workspaceOf(cwd, list) : null,
        cwd,
      })
      conn.send({ t: 'status', ...snap })
    } catch (err) {
      conn.send({ t: 'error', msg: '状态获取失败: ' + (err && err.message ? err.message : err) })
    }
  }

  // 当前语音会话在哪个工作区：cwd 从会话摘要读，再映射回工作区（最长前缀）。
  async function currentWorkspaceInfo(sessionId) {
    const list = listWorkspaces(ctx)
    const cwd = await currentCwd(ctx, sessionId)
    return { list, cwd, workspace: cwd ? workspaceOf(cwd, list) : null }
  }

  // 把"当前工作区"推给设备，让主界面右上角能看到。
  async function sendWorkspace(conn) {
    try {
      const info = await currentWorkspaceInfo(activeSessionId(conn))
      conn.send({ t: 'workspace', title: info.workspace ? info.workspace.title : '' })
    } catch (err) {
      log('workspace push failed: ' + (err && err.message ? err.message : err))
    }
  }

  // 设备收到缩略图等动作后的回执：/device/state 里能看到最后一次。
  let lastAck = null
  // 设备对外显示芯片型号：passport-c3 -> ESP32-C3，而不是笼统的"设备"。
  let lastChip = null
  function chipOf(devId) {
    const s = String(devId || '')
    if (/c3/i.test(s)) return 'ESP32-C3'
    if (/c6/i.test(s)) return 'ESP32-C6'
    if (/s3/i.test(s)) return 'ESP32-S3'
    return s || null
  }
  function noteAck(devId, what) {
    lastAck = { dev: String(devId || ''), what: String(what || ''), at: Date.now() }
  }

  // ---- 设备面板：首页 + 子页。网关维护页码/窗口/当前项，设备只显示和回传 id。
  const MENU_WINDOW = 5   // 5 条内容 + 1 条合并的"下一页/返回"行，正好 6 行
  const MENU_PAGES = { 'nav:ws': 1, 'nav:sess': 2, 'nav:jobs': 3, 'nav:sch': 4, 'nav:more': 5 }

  // 会话没有标题时给个能区分的时间标签，面板里不会出现一屏"未命名"。
  function sessionLabel(s) {
    const t = String((s && s.title) || '').trim()
    if (t) return t
    const at = s && s.updatedAt ? new Date(s.updatedAt) : null
    if (!at || Number.isNaN(at.getTime())) return '未命名会话'
    const pad = (n) => String(n).padStart(2, '0')
    const now = new Date()
    return at.toDateString() === now.toDateString()
      ? '未命名 · ' + pad(at.getHours()) + ':' + pad(at.getMinutes())
      : '未命名 · ' + (at.getMonth() + 1) + '-' + pad(at.getDate())
  }

  // 设备端按字节截断可能切断多字节字符；按码点裁剪，并去掉控制字符和
  // 落单的 UTF-16 代理项（JSON 里会变成非法 UTF-8，LVGL 文本渲染会异常）。
  function clipText(value, max) {
    const clean = String(value == null ? '' : value)
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/[\uD800-\uDFFF]/g, '')
    const chars = Array.from(clean)
    return chars.length > max ? chars.slice(0, max).join('') : clean
  }

  // 会话/工作区标题里可能混着 HTML 注释、Markdown 标记，设备上看起来就是乱码。
  // 统一去掉标签和符号、压平空白，再按码点截断。
  function cleanTitle(value, max = 18) {
    const t = String(value == null ? '' : value)
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[`*#>|]/g, ' ')
      .replace(/[\u{10000}-\u{10FFFF}]/gu, '')   // 设备字体没有 emoji，留着只会显示方框
      .replace(/\s+/g, ' ')
      .trim()
    const chars = Array.from(t)
    return chars.length > max ? chars.slice(0, max).join('') + '…' : t
  }

  async function listSchedules(limit = 50) {
    const svc = ctx.get('schedule')
    if (!svc || typeof svc.list !== 'function') return []
    try {
      const value = await svc.list({ limit })
      const items = (value && value.items) || []
      return items.map((s) => ({
        id: String(s.id),
        title: String(s.title || '未命名计划'),
        status: String(s.status || 'unknown'),
        kind: String(s.kind || ''),
        scheduledAt: s.scheduledAt || '',
      }))
    } catch (err) {
      log('schedule list failed: ' + (err && err.message ? err.message : err))
      return []
    }
  }

  async function buildMenu(conn) {
    const page = [0, 1, 2, 3, 4, 5, 6].includes(conn.menuPage) ? conn.menuPage : 0
    const workspaces = listWorkspaces(ctx)
    const info = await currentWorkspaceInfo(activeSessionId(conn))
    // 还没有会话时，用这台设备"预选"的目录算当前工作区，面板才不会一打开就没有选中项。
    let curWs = info.workspace ? info.workspace.id : null
    if (!curWs) {
      const pref = deviceCwd.get(conn.devId)
      const w = pref ? workspaceOf(pref, workspaces) : null
      curWs = w ? w.id : null
    }

    if (page === 0) {
      const sessions = await control.sessions(20).catch(() => [])
      const curSess = currentVoiceSession(conn.devId)
      // 像网页版侧栏一样：根页直接列最近 5 个会话，选中即切换；
      // 工作区/后台任务/定时计划收进"更多"，不干扰日常聊天。
      // 只列有归属工作区的会话：未分组的不显示。
      const items = sessions.filter((s) => !s.blank && workspaceOf(s.cwd, workspaces)).slice(0, 4).map((s) => ({
        id: 'sess:' + s.id,
        label: cleanTitle(sessionLabel(s), 16),
        sub: cleanTitle(String(s.cwd || '').replace(/^.*[\\/]/, ''), 10),
        icon: 'list',
        cur: String(s.id) === String(curSess),
      }))
      // 明确的"新会话"入口：在当前工作区新开一个对话（选工作区也会走同样的新建）。
      items.push({ id: 'nav:new', label: '新会话', sub: '当前工作区', icon: 'play' })
      items.push({ id: 'nav:more', label: '更多', sub: '工作区/任务/计划', icon: 'left' })
      const curIndex = items.findIndex((i) => i.cur)
      return {
        t: 'menu', page: 0, title: '会话', hint: 'OK进入 · 长按OK返回',
        sel: curIndex >= 0 ? curIndex : 0,
        items,
      }
    }

    if (page === 5) {
      return {
        t: 'menu', page: 5, title: '更多', hint: '长按OK返回', sel: 0,
        items: [
          { id: 'nav:sess', label: '全部会话', sub: '', icon: 'list' },
          { id: 'nav:ws', label: '工作区', sub: workspaces.length + '个', icon: 'dir' },
          { id: 'nav:jobs', label: '后台任务', sub: control.jobsList().length + '个', icon: 'play' },
          { id: 'nav:sch', label: '定时计划', sub: (await listSchedules()).length + '个', icon: 'refresh' },
        ],
      }
    }

    if (page === 6) {
      const ws = conn.menuWorkspace
      if (!ws) {
        conn.menuPage = 1
        return buildMenu(conn)
      }
      const sessions = await control.sessions(50).catch(() => [])
      const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      const curSess = currentVoiceSession(conn.devId)
      // 只显示这个工作区目录下的会话；未分组/别的工作区一律不出现。
      const own = sessions
        .filter((s) => !s.blank && norm(s.cwd) === norm(ws.path))
        .slice(0, 4)
        .map((s) => ({
          id: 'sess:' + s.id,
          label: cleanTitle(sessionLabel(s), 16),
          sub: s.running ? '在跑' : '',
          icon: 'list',
          cur: String(s.id) === String(curSess),
        }))
      return {
        t: 'menu', page: 6, title: cleanTitle(ws.title, 12), hint: 'OK进入 · 长按OK返回', sel: 0,
        items: [
          { id: 'new:ws', label: '新会话', sub: '此工作区', icon: 'play' },
          ...own,
          { id: 'nav:home', label: '返回', sub: '', icon: 'left' },
        ],
      }
    }

    let all = []
    let title = ''
    if (page === 1) {
      title = '工作区'
      all = workspaces.map((w) => ({
        id: 'ws:' + w.id,
        label: cleanTitle(w.title),
        icon: 'dir',
        sub: w.sessions ? w.sessions + '会话' : '',
        cur: w.id === curWs,
      }))
    } else if (page === 2) {
      title = '会话'
      const sessions = await control.sessions(30)
      const curSess = attached ? String(attached.sessionId) : (deviceSessions.get(conn.devId) || null)
      // 空会话（没输入过内容）不显示；优先只显示当前工作区的会话，
      // 否则 10 个工作区的会话堆在一起，面板上很难挑。
      const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      const wsCwd = norm(info.cwd || deviceCwd.get(conn.devId) || conf.cwd || '')
      const visible = sessions.filter((s) => !s.blank)
      const inWs = wsCwd ? visible.filter((s) => norm(s.cwd) === wsCwd) : []
      const pool = (inWs.length ? inWs : visible).slice(0, 12)
      all = pool.map((s) => ({
        id: 'sess:' + s.id,
        label: cleanTitle(sessionLabel(s)),
        icon: 'list',
        sub: s.running ? '在跑' : (inWs.length ? '' : String(s.cwd || '').replace(/^.*[\\/]/, '')),
        cur: String(s.id) === String(curSess),
      }))
    } else if (page === 3) {
      title = '后台任务'
      all = control.jobsList().map((j) => ({ id: 'job:' + j.id, label: j.label, sub: j.status, cur: false, icon: 'play' }))
    } else {
      title = '定时计划'
      all = (await listSchedules()).map((s) => ({
        id: 'sch:' + s.id,
        label: s.title,
        icon: 'refresh',
        sub: s.status === 'active' ? '计划中' : s.status === 'paused' ? '已暂停' : s.status === 'ended' ? '已结束' : s.status,
        cur: false,
      }))
    }

    const curIndex = Math.max(0, all.findIndex((i) => i.cur))
    const maxOffset = Math.max(0, all.length - MENU_WINDOW)
    if (conn.menuOffset === undefined) conn.menuOffset = Math.min(maxOffset, Math.max(0, curIndex - 2))
    if (conn.menuOffset > maxOffset) conn.menuOffset = maxOffset
    if (conn.menuOffset < 0) conn.menuOffset = 0

    const rows = all.slice(conn.menuOffset, conn.menuOffset + MENU_WINDOW)
    const total = all.length
    const hasNext = conn.menuOffset + MENU_WINDOW < total
    // 只留一条导航行：还有下一页就显示"下一页"，最后一页显示"返回"。
    // 往回翻靠长按 ▲（网关的 scroll -1 仍然有效）。
    rows.push(hasNext
      ? { id: 'nav:next', label: '下一页', sub: '', icon: 'play' }
      : { id: 'nav:home', label: '返回', sub: '', icon: 'left' })
    const sel = Math.max(0, all.slice(conn.menuOffset, conn.menuOffset + MENU_WINDOW).findIndex((i) => i.cur))
    return {
      t: 'menu',
      page,
      title: title + (total ? ' ' + (conn.menuOffset + 1) + '-' + Math.min(conn.menuOffset + MENU_WINDOW, total) + '/' + total : ' 0'),
      hint: 'OK确认 · 长按返回',
      sel,
      items: rows.map(({ id, label, sub, cur, icon }) => ({
        id,
        label: clipText(label, 16),
        sub: clipText(sub, 24),
        cur: !!cur,
        icon: icon || '',
      })),
    }
  }

  async function handleMenu(conn, msg) {
    if (Number.isInteger(msg.page)) {
      conn.menuPage = [0, 1, 2, 3, 4, 5, 6].includes(msg.page) ? msg.page : 0
      conn.menuOffset = undefined
    }
    if (Number.isInteger(msg.scroll) && msg.scroll !== 0) {
      conn.menuOffset = Math.max(0, (conn.menuOffset || 0) + msg.scroll * MENU_WINDOW)
    }
    trace('menu page=' + (conn.menuPage || 0) + ' offset=' + (conn.menuOffset || 0))
    try {
      const menu = await buildMenu(conn)
      trace('menu ok page=' + menu.page + ' items=' + menu.items.length)
      conn.send(menu)
    } catch (err) {
      // 任何一页构建失败都要回一帧，否则设备会一直停在"读取中…"。
      log('menu build failed: ' + (err && err.message ? err.message : err))
      conn.send({
        t: 'menu', page: conn.menuPage || 0, title: '面板', hint: '读取失败 · 长按返回', sel: 0,
        items: [{ id: 'nav:home', label: '返回', sub: '', cur: false, icon: 'left' }],
      })
    }
  }

  async function handlePick(conn, id) {
    const raw = String(id || '')
    if (!raw) return

    if (raw === 'nav:home') {
      // 工作区会话页返回工作区列表，其它页返回根页。
      conn.menuPage = conn.menuPage === 6 ? 1 : 0
      conn.menuOffset = undefined
      conn.send(await buildMenu(conn))
      return
    }
    if (raw === 'nav:prev' || raw === 'nav:next') {
      const step = raw === 'nav:next' ? MENU_WINDOW : -MENU_WINDOW
      conn.menuOffset = Math.max(0, (conn.menuOffset || 0) + step)
      conn.send(await buildMenu(conn))
      return
    }
    if (raw === 'nav:new') {
      await newVoiceSession(conn)
      return
    }
    if (raw === 'new:ws') {
      await newVoiceSession(conn, conn.menuWorkspace && conn.menuWorkspace.path)
      return
    }
    if (MENU_PAGES[raw]) {
      conn.menuPage = MENU_PAGES[raw]
      conn.menuOffset = undefined
      conn.send(await buildMenu(conn))
      return
    }

    const colon = raw.indexOf(':')
    const kind = colon > 0 ? raw.slice(0, colon) : ''
    const value = colon > 0 ? raw.slice(colon + 1) : ''

    if (kind === 'ws') {
      const target = listWorkspaces(ctx).find((w) => w.id === value)
      if (!target) { await speakDirect(conn, '这个工作区已经不在了。'); return }
      // 点工作区 = 弹出它名下的会话（未分组/别的目录的不显示）。
      conn.menuWorkspace = { id: target.id, path: target.path, title: target.title }
      conn.menuPage = 6
      conn.menuOffset = undefined
      conn.send(await buildMenu(conn))
      return
    }

    if (kind === 'sess') {
      try {
        await attach(value)
        deviceChoice = { sessionId: String(value), at: Date.now() }
        for (const c of connections) c.send({ t: 'bind', bound: attachedInfo() })
      } catch (err) {
        log('panel attach failed: ' + (err && err.message ? err.message : err))
        await speakDirect(conn, '切换会话失败。')
        return
      }
      // 选完会话直接进入：收起面板、更新工作区，不播报（用户要安静的进入）。
      conn.send({ t: 'panel', show: false })
      await sendWorkspace(conn)
      return
    }

    if (kind === 'job') {
      try {
        control.killJob(value)
        await speakDirect(conn, '已停止。')
      } catch (err) {
        log('panel kill failed: ' + (err && err.message ? err.message : err))
        await speakDirect(conn, '停止失败。')
      }
      conn.send(await buildMenu(conn))
      return
    }

    if (kind === 'sch') {
      const svc = ctx.get('schedule')
      if (!svc || typeof svc.run !== 'function') { await speakDirect(conn, '定时服务不可用。'); return }
      try {
        await svc.run({ id: value })
        await speakDirect(conn, '已触发。')
      } catch (err) {
        log('panel schedule run failed: ' + (err && err.message ? err.message : err))
        await speakDirect(conn, '触发失败。')
      }
      conn.send(await buildMenu(conn))
    }
  }

  // 一键新建会话：在当前工作区开一个"语音终端"会话并绑定，面板自动收起。
  async function newVoiceSession(conn, cwdOverride) {
    const cwd = cwdOverride || deviceCwd.get(conn.devId) || conf.cwd || undefined
    try {
      const id = await control.newSession(cwd)
      deviceSessions.set(conn.devId, id)
      if (cwd) deviceCwd.set(conn.devId, cwd)
      const now = new Date()
      const pad = (n) => String(n).padStart(2, '0')
      const title = '语音终端 · ' + (now.getMonth() + 1) + '-' + pad(now.getDate()) +
        ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes())
      await control.rename(id, title).catch(() => {})
      await attach(id)
      deviceChoice = { sessionId: String(id), at: Date.now() }
      for (const c of connections) c.send({ t: 'bind', bound: attachedInfo() })
      conn.send({ t: 'panel', show: false })
      trace('new session ' + id + ' cwd=' + (cwd || '?'))
    } catch (err) {
      log('new session failed: ' + (err && err.message ? err.message : err))
      await speakDirect(conn, '新建会话失败。')
    }
  }
  // ---- 直接把一段文本念出来（L0 回话、device_say、通知都用它）
  async function speakDirect(conn, text, opts = {}) {
    const turn = { abort: new AbortController(), speechAbort: new AbortController(), muted: false, state: 'speaking', sessionId: null }
    turn.abort.signal.addEventListener('abort', () => { try { turn.speechAbort.abort() } catch {} })
    const speaker = new Speaker(conn, voice, conf, turn, log, { ownsTurn: false })
    if (!voiceReady().tts) {
      conn.send({ t: 'text', text })
      return
    }
    speaker.feed(text)
    await speaker.done()
    if (opts.markIdle !== false) conn.setState('idle')
  }

  // ---- 一轮语音对话
  async function handleUtterance(conn, pcm) {
    trace('utterance ' + pcm.length + 'B')
    if (pcm.length < PCM_RATE * 2 * 0.2) { conn.setState('idle', 'too short'); return }
    if (conn.turn && conn.turn.state === 'thinking') { conn.send({ t: 'error', msg: 'busy' }); return }

    const turn = {
      abort: new AbortController(), speechAbort: new AbortController(),
      muted: false, state: 'thinking', sessionId: null, consume: makeConsume(),
    }
    turn.abort.signal.addEventListener('abort', () => { try { turn.speechAbort.abort() } catch {} })
    conn.turn = turn
    conn.setState('thinking')

    const fail = (msg) => {
      conn.turn = null
      trace('turn fail: ' + msg)
      conn.setState('error', msg)
    }

    try {
      // 1) 识别
      const wav = wavWrap(pcm, PCM_RATE)
      const asr = await voice.transcribe(wav, turn.abort.signal)
      const text = asr.text
      log('asr(' + asr.ms + 'ms): ' + text)
      if (!text) { conn.send({ t: 'asr', text: '', final: true }); return fail('没有听清') }
      conn.send({ t: 'asr', text, final: true, ms: asr.ms })

      await dispatchText(conn, turn, text)
    } catch (err) {
      if (turn.abort.signal.aborted) { conn.turn = null; conn.setState('idle', 'aborted'); return }
      log('turn failed: ' + (err && err.stack ? err.stack : String(err)))
      fail(err && err.message ? err.message : String(err))
    } finally {
      if (turn.sessionId) activeVoiceSessions.delete(String(turn.sessionId))
    }
  }

  // L0 命中就地处理，否则交给真实会话。
  async function dispatchText(conn, turn, text) {
    if (conf.intent) {
      const intent = matchIntent(text)
      if (intent && (await runIntent(conn, turn, intent))) return
    }
    await runAgentTurn(conn, turn, text)
  }

  // ---- 免按键：分段音频 -> 识别 -> 唤醒词 -> 直接当命令
  async function handleHandsFree(conn, pcm) {
    if (conn.turn) return
    if (pcm.length < PCM_RATE * 2 * 0.3) return
    let asr
    try {
      asr = await voice.transcribe(wavWrap(pcm, PCM_RATE), new AbortController().signal)
    } catch (err) {
      log('hf asr failed: ' + (err && err.message ? err.message : err))
      return
    }
    const text = asr.text
    if (!text) return

    const wake = matchWake(text, conf.wakeWords)
    let command = ''
    if (wake.hit) {
      conn.wakeUntil = 0
      if (!wake.rest) {
        // 只叫了名字：应一声，并在几秒内允许直接说命令。
        conn.send({ t: 'asr', text, final: true, wake: true })
        conn.wakeUntil = Date.now() + (Number(conf.wakeArmMs) || 6000)
        try { await speakDirect(conn, conf.wakeReply || '我在。') } catch (err) {
          log('wake reply failed: ' + err.message)
        }
        return
      }
      command = wake.rest
      conn.send({ t: 'asr', text: command, final: true, wake: true })
    } else if (Date.now() < conn.wakeUntil) {
      conn.wakeUntil = 0
      command = text
      conn.send({ t: 'asr', text: command, final: true })
    } else {
      log('hf ignored: ' + text)
      return
    }
    if (!command) return

    const turn = {
      abort: new AbortController(), speechAbort: new AbortController(),
      muted: false, state: 'thinking', sessionId: null, consume: makeConsume(),
    }
    turn.abort.signal.addEventListener('abort', () => { try { turn.speechAbort.abort() } catch {} })
    conn.turn = turn
    conn.setState('thinking')
    try {
      await dispatchText(conn, turn, command)
    } catch (err) {
      if (turn.abort.signal.aborted) { conn.turn = null; conn.setState('idle', 'aborted'); return }
      log('hf turn failed: ' + (err && err.stack ? err.stack : String(err)))
      conn.turn = null
      conn.setState('error', err && err.message ? err.message : String(err))
    } finally {
      if (turn.sessionId) activeVoiceSessions.delete(String(turn.sessionId))
    }
  }

  async function runAgentTurn(conn, turn, text) {
    const ctrl = ctx.get('sessionController')
    if (!ctrl) return (conn.turn = null, conn.setState('error', '会话服务不可用'))

    const sessionId = await targetSession(conn.devId)
    turn.sessionId = String(sessionId)
    conn.lastSessionId = String(sessionId)
    activeVoiceSessions.add(String(sessionId))

    // 目标会话正在跑：别把话塞进队列，否则设备会长时间停在"思考中"。
    try {
      const list = await control.sessions(50)
      const busy = list.some((s) => String(s.id) === String(sessionId) && s.running)
      if (busy) {
        turn.state = 'idle'
        conn.turn = null
        activeVoiceSessions.delete(String(sessionId))
        await speakDirect(conn, '这个会话还在跑，等它跑完再说。')
        return
      }
    } catch {}

    const state = await ctrl.state({ sessionId }, turn.abort.signal).catch(() => null)
    const afterSeq = state && Number.isFinite(state.cursor) ? state.cursor : undefined

    const speaker = new Speaker(conn, voice, conf, turn, log)
    // 优先用 follow 的 assistant-stream：它在 token 级给增量，首句一出来就能合成，
    // 不必等整条消息提交（一次工具调用 + 长回答能差出几十秒）。
    const stream = typeof ctrl.follow === 'function'
      ? ctrl.follow({ address: { kind: 'session', sessionId }, assistantStream: true }, turn.abort.signal)
      : ctrl.observeEvent({ address: { kind: 'session', sessionId } }, turn.abort.signal)
    const streaming = typeof ctrl.follow === 'function'
    ;(async () => {
      let attempt = ''
      try {
        for await (const frame of stream) {
          if (conn.turn !== turn) return
          if (!frame) continue
          if (frame.type === 'event') {
            const body = textFromWireEvent(frame.event)
            if (!body) continue
            const delta = turn.consume(body)
            if (delta) {
              lastAnswer = body
              turn.lastText = body
              conn.send({ t: 'text', text: delta, delta: true })
              speaker.feed(delta)
            }
            continue
          }
          if (streaming && frame.type === 'assistant-stream') {
            const f = frame.frame
            if (!f) continue
            if (f.type === 'start') { attempt = ''; continue }
            if (f.type === 'chunk' && f.chunk && f.chunk.type === 'text-delta' && f.chunk.text) {
              attempt += f.chunk.text
              const delta = turn.consume(attempt)
              if (delta) {
                conn.send({ t: 'text', text: delta, delta: true })
                speaker.feed(delta)
              }
            }
          }
        }
      } catch (err) {
        if (turn.abort.signal.aborted) return
        log('observe error: ' + (err && err.message ? err.message : err))
      }
    })()

    await ctrl.prompt({
      requestId: 'vox-' + randomUUID(),
      sessionId,
      mode: conf.promptMode === 'steer' ? 'steer' : 'queue',
      content: [{ type: 'text', text }],
    }, turn.abort.signal)
    conn.send({ t: 'session', sessionId: String(sessionId), bound: !!attached })

    // Agent 跑几十秒是常态；不吭声设备那边看起来就是死机。
    const startedAt = Date.now()
    const ticker = setInterval(() => {
      if (conn.turn !== turn) return
      const sec = Math.round((Date.now() - startedAt) / 1000)
      conn.send({ t: 'state', s: 'thinking', msg: '思考中 ' + sec + 's' })
    }, 15000)
    ticker.unref?.()

    let finalText = ''
    let reason = 'timeout'
    try {
      const w = await ctrl.wait({ sessionId, timeoutMs: conf.turnTimeoutMs, afterSeq, maxMessages: 80 }, turn.abort.signal)
      reason = (w && w.reason) || 'unknown'
      const records = (w && w.output && w.output.records) || []
      for (const rec of records) {
        if (rec && rec.type === 'event') {
          const body = textFromWireEvent(rec.event)
          if (body) finalText = body
        }
      }
    } catch (err) {
      if (turn.abort.signal.aborted) return
      log('wait failed: ' + (err && err.message ? err.message : err))
    } finally {
      clearInterval(ticker)
    }

    if (conn.turn !== turn) return
    // wait 返回"空闲"和事件流把最后一段推过来之间有一个很小的窗口，等它一拍再收尾。
    await new Promise((r) => setTimeout(r, 150))
    // 权威文本可能比流式拼出来的更完整，补齐尾巴
    if (finalText && finalText !== turn.lastText) {
      const delta = turn.consume(finalText)
      if (delta) {
        lastAnswer = finalText
        turn.lastText = finalText
        conn.send({ t: 'text', text: delta, delta: true })
        speaker.feed(delta)
      }
    }
    await speaker.done()
    if (conn.turn !== turn) return
    conn.send({ t: 'turn', reason, sessionId: String(sessionId) })
    conn.turn = null
    conn.setState('idle')
  }

  // L0 收尾：先把话说完，再发 turn、再清回合。
  // 顺序不能反：固件收到 turn 会把 s_playing 清零，先发 turn 再推音频，设备可能
  // 不再收这轮的声音（上一版就踩在这里）。
  async function finishIntent(conn, speech, reason = 'done') {
    try {
      if (speech) await speakDirect(conn, speech, { markIdle: true })
      conn.send({ t: 'turn', reason })
    } finally {
      conn.turn = null
      conn.setState('idle')
    }
    return true
  }

  // ---- L0 指令执行；返回 true 表示已处理，不再走 Agent
  async function runIntent(conn, turn, intent) {
    switch (intent.kind) {
      case 'stop': {
        const sessionId = turn.sessionId || conn.lastSessionId
        if (sessionId) control.cancelTurn(sessionId)
        return finishIntent(conn, replyFor(intent), 'stopped')
      }
      case 'newSession': {
        const id = await control.newSession(conf.cwd || undefined)
        await attach(id)
        for (const c of connections) c.send({ t: 'bind', bound: attachedInfo() })
        return finishIntent(conn, replyFor(intent))
      }
      case 'status': {
        const snap = await control.snapshot({ attached: attachedInfo() })
        const running = snap.jobs.filter((j) => /run|active|pending/i.test(j.status))
        const parts = ['现在有 ' + snap.totalSessions + ' 个会话']
        parts.push(running.length ? '，' + running.length + ' 个任务在跑' : '，没有在跑的任务')
        if (snap.sessions[0]) parts.push('。最近的是「' + (snap.sessions[0].title || '未命名') + '」')
        return finishIntent(conn, parts.join(''))
      }
      case 'replay': {
        return finishIntent(conn, lastAnswer ? lastAnswer.slice(0, 400) : '刚才没有可复述的内容。')
      }
      case 'switchSession': {
        const list = await control.sessions(8)
        const target = list[intent.index]
        if (!target) return finishIntent(conn, '没有第 ' + (intent.index + 1) + ' 个会话。')
        await attach(target.id)
        for (const c of connections) c.send({ t: 'bind', bound: attachedInfo() })
        return finishIntent(conn, '切到「' + (target.title || '未命名') + '」。')
      }
      case 'workspaces': {
        const list = listWorkspaces(ctx)
        if (!list.length) return finishIntent(conn, '还没有建立工作区。')
        const names = list.slice(0, 6).map((w, i) => (i + 1) + '、' + w.title).join('；')
        return finishIntent(conn, '有 ' + list.length + ' 个工作区：' + names + '。')
      }
      case 'wsCurrent': {
        const info = await currentWorkspaceInfo(activeSessionId(conn))
        if (!info.cwd) {
          const fallback = deviceCwd.get(conn.devId) || conf.cwd || 'DSH 默认工作目录'
          return finishIntent(conn, '还没开语音会话，默认目录是 ' + fallback + '。')
        }
        return finishIntent(conn, '现在在「' + (info.workspace ? info.workspace.title : info.cwd) + '」。')
      }
      case 'wsSwitch': {
        const list = listWorkspaces(ctx)
        if (!list.length) return finishIntent(conn, '没有可用的工作区。')
        let target = null
        if (Number.isInteger(intent.index)) {
          target = list[intent.index] || null
        } else {
          const m = matchWorkspace(intent.name || '', list)
          if (m.ambiguous) {
            return finishIntent(conn, '有多个匹配：' + m.ambiguous.map((w) => w.title).join('、') + '，说完整一点。')
          }
          target = m.workspace || null
        }
        if (!target) {
          const asked = intent.name || ('第' + (intent.index + 1) + '个')
          return finishIntent(conn, '没找到「' + asked + '」这个工作区。')
        }
        const sessionId = activeSessionId(conn)
        try {
          if (sessionId) await moveSessionTo(ctx, sessionId, target.path)
          else deviceCwd.set(conn.devId, target.path)
        } catch (err) {
          log('workspace switch failed: ' + (err && err.message ? err.message : err))
          return finishIntent(conn, '切换失败：' + (err && err.message ? err.message : String(err)))
        }
        log('workspace -> ' + target.title + ' (' + target.path + ')')
        conn.send({ t: 'workspace', id: target.id, title: target.title, path: target.path })
        return finishIntent(conn, '好，切到「' + target.title + '」。')
      }
      case 'confirm': {
        const pending = takePending(conn)
        if (!pending) return finishIntent(conn, '没有待确认的操作。')
        armedConfirm.set(String(pending.sessionId), { tool: pending.tool, until: Date.now() + 60000 })
        await speakDirect(conn, replyFor(intent))
        try {
          const ctrl = ctx.get('sessionController')
          await ctrl.prompt({
            requestId: 'vox-confirm-' + randomUUID(),
            sessionId: pending.sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: '用户已在设备上口头确认，继续执行刚才被拦下的操作。' }],
          }, new AbortController().signal)
        } catch (err) { log('confirm prompt failed: ' + err.message) }
        conn.turn = null
        return true
      }
      case 'reject': {
        const pending = takePending(conn)
        if (pending) {
          armedConfirm.delete(String(pending.sessionId))
          return finishIntent(conn, replyFor(intent), 'cancelled')
        }
        // 没有待确认的操作时，"取消"等价于"停"。
        if (conn.lastSessionId) control.cancelTurn(conn.lastSessionId)
        return finishIntent(conn, '好，停了。', 'stopped')
      }
      default:
        return false
    }
  }

  function takePending(conn) {
    for (const [sessionId, value] of pendingConfirm) {
      if (Date.now() - value.at < 120000) {
        pendingConfirm.delete(sessionId)
        return { ...value, sessionId }
      }
      pendingConfirm.delete(sessionId)
    }
    return null
  }

  // ---- 工具：给 Agent 的反向控制面
  // 工具的 output.render 由运行时传回真正的返回值；不能闭包捕获定义期的空对象。
  function toolOutput() {
    return {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => {
        const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
        return [{ type: 'text', text }]
      },
    }
  }

  function registerTools() {
    const tools = ctx.get('tools')
    if (!tools || typeof tools.register !== 'function') { log('tools 服务不可用，跳过工具注册'); return }

    const add = (def) => {
      try { disposers.push(tools.register(def)) } catch (err) { log('register tool ' + def.name + ' failed: ' + err.message) }
    }

    add({
      name: 'dsh_status',
      description: '读取 DSH 当前全景：会话列表、在跑/最近的任务、默认模型、以及是否有语音设备在线。回答"现在什么状态"时用它。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: toolOutput(),
      async execute() {
        const list = listWorkspaces(ctx)
        const cwd = attached ? await currentCwd(ctx, attached.sessionId) : null
        const snap = await control.snapshot({
          device: { online: connections.size, ids: [...connections].map((c) => c.devId) },
          attached: attachedInfo(),
          workspaces: list,
          workspace: cwd ? workspaceOf(cwd, list) : null,
          cwd,
        })
        return snap
      },
    })

    add({
      name: 'dsh_sessions',
      description: '管理 DSH 会话：list 列表、new 新建、switch 把语音设备绑到某个会话、rename 改名。用户说"开个新会话""切到那个会话"时用。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'new', 'switch', 'rename'] },
          sessionId: { type: 'string', description: 'switch/rename 的目标会话' },
          title: { type: 'string', description: 'rename 的新标题' },
          cwd: { type: 'string', description: 'new 的工作目录，可省略' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args) {
        const a = args || {}
        if (a.action === 'list') return { sessions: await control.sessions(12), attached: attachedInfo() }
        if (a.action === 'new') {
          const id = await control.newSession(a.cwd || conf.cwd || undefined)
          if (connections.size) await attach(id)
          return { created: id, attached: attachedInfo() }
        }
        if (a.action === 'switch') {
          if (!a.sessionId) throw new Error('switch 需要 sessionId')
          const info = await attach(a.sessionId)
          for (const c of connections) c.send({ t: 'bind', bound: info })
          return { attached: info }
        }
        if (a.action === 'rename') {
          if (!a.sessionId || !a.title) throw new Error('rename 需要 sessionId 和 title')
          return { title: await control.rename(a.sessionId, a.title) }
        }
        throw new Error('未知 action: ' + a.action)
      },
    })

    add({
      name: 'dsh_jobs',
      description: '列出或停止 DSH 的后台任务。用户说"停掉那个编译""现在几个任务"时用。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'kill'] },
          jobId: { type: 'string', description: 'kill 的任务 id' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args) {
        const a = args || {}
        if (a.action === 'list') return { jobs: control.jobsList() }
        if (a.action === 'kill') {
          if (!a.jobId) throw new Error('kill 需要 jobId')
          return { result: control.killJob(a.jobId) }
        }
        throw new Error('未知 action: ' + a.action)
      },
    })

    add({
      name: 'dsh_model',
      description: '查看或切换模型。list 列出可路由的模型；set 切换（给 sessionId 只影响该会话，否则改默认）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'list', 'set'] },
          provider: { type: 'string' },
          model: { type: 'string' },
          sessionId: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args) {
        const a = args || {}
        if (a.action === 'get') return { model: control.modelInfo() }
        if (a.action === 'list') {
          const catalog = await control.modelCatalog()
          const groups = (catalog && catalog.groups) || []
          return {
            default: catalog && catalog.default,
            models: groups.map((g) => ({ provider: g.id, models: (g.models || []).map((m) => m.id) })),
          }
        }
        if (a.action === 'set') {
          if (!a.provider || !a.model) throw new Error('set 需要 provider 和 model')
          return { selected: await control.setModel(a.provider, a.model, a.sessionId) }
        }
        throw new Error('未知 action: ' + a.action)
      },
    })

    add({
      name: 'dsh_workspaces',
      description: '工作区：list 列出全部；current 看语音会话现在在哪个工作区；use 把语音会话切到指定工作区（workspaceId 或名字）。切过去以后，文件、终端、构建都在那个目录里干活。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'current', 'use'] },
          workspaceId: { type: 'string', description: '精确 id（list 里给）' },
          query: { type: 'string', description: '工作区名字，模糊匹配' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args) {
        const a = args || {}
        const list = listWorkspaces(ctx)
        // 没有绑定会话时，落到当前在线设备（或 default）的预选目录上；
        // use 会先确保这个设备有一个会话，再改它的 cwd，这样 current 才读得到。
        const devId = attached ? attached.devId : ([...connections][0] ? [...connections][0].devId : 'default')
        const sessionId = currentVoiceSession(devId)
        if (a.action === 'list') return { workspaces: list }
        if (a.action === 'current') {
          const info = await currentWorkspaceInfo(sessionId)
          if (!info.cwd) {
            const pref = deviceCwd.get(devId)
            if (pref) return { list, cwd: pref, workspace: workspaceOf(pref, list) }
          }
          return info
        }
        if (a.action === 'use') {
          let target = a.workspaceId ? list.find((w) => w.id === a.workspaceId) : null
          if (!target) {
            const m = matchWorkspace(a.query || '', list)
            if (m.ambiguous) throw new Error('多个匹配：' + m.ambiguous.map((w) => w.title).join('、'))
            target = m.workspace || null
          }
          if (!target) throw new Error('没找到这个工作区')
          const sid = sessionId || await ensureDeviceSession(devId)
          if (sid) await moveSessionTo(ctx, sid, target.path)
          else deviceCwd.set(devId, target.path)
          for (const c of connections) await sendWorkspace(c)
          return { switched: true, workspace: target, sessionId: sid }
        }
        throw new Error('未知 action: ' + a.action)
      },
    })

    add({
      name: 'dsh_schedules',
      description: '定时计划（自动化任务）：list 列出标题/状态/下次触发时间；run 立刻触发一次。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'run'] },
          id: { type: 'string', description: 'run 的计划 id' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args) {
        const a = args || {}
        if (a.action === 'list') return { schedules: await listSchedules() }
        if (a.action === 'run') {
          if (!a.id) throw new Error('run 需要 id')
          const svc = ctx.get('schedule')
          if (!svc || typeof svc.run !== 'function') throw new Error('定时服务不可用')
          return { result: await svc.run({ id: a.id }) }
        }
        throw new Error('未知 action: ' + a.action)
      },
    })

    add({
      name: 'device_asr',
      description: '本地语音识别模型：status 看就绪状态；prepare 触发下载（约 239 MB，后台任务，之后轮询 status）；use 把识别切到指定 provider（如离线的 sensevoice-local）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'prepare', 'use'] },
          providerId: { type: 'string', description: '可选，默认自动找 sensevoice' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args) {
        const a = args || {}
        return asrAction(a.action, a.providerId)
      },
    })

    add({
      name: 'device_say',
      description: '让语音设备开口说话（不进入会话历史）。需要主动播报、提醒或确认时用。没有设备在线时返回错误。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要朗读的纯文本' },
          deviceId: { type: 'string', description: '可选，指定设备；省略则广播' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args) {
        const a = args || {}
        const targets = [...connections].filter((c) => !a.deviceId || c.devId === a.deviceId)
        if (!targets.length) throw new Error('没有在线的语音设备')
        await Promise.all(targets.map((c) => speakDirect(c, String(a.text || ''), { markIdle: true })))
        return { spoke: true, devices: targets.map((c) => c.devId), chars: String(a.text || '').length }
      },
    })

    add({
      name: 'device_serial',
      description: '串口管理：ports 枚举串口并标出 ESP32；read 抓 N 秒日志并给出 panic/watchdog 摘要；cli 向固件控制台发送一条命令并回读。注意打开串口会复位设备一次。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['ports', 'read', 'cli'] },
          port: { type: 'string', description: '如 COM4' },
          seconds: { type: 'number', description: 'read 的时长，默认 5 秒' },
          command: { type: 'string', description: 'cli 要发送的命令，如 net / ui / ptt 3' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args) {
        const a = args || {}
        if (a.action === 'ports') return { ports: await listPorts() }
        if (a.action === 'read') {
          if (!a.port) throw new Error('read 需要 port')
          const text = await withPort(a.port, a.seconds || 5)
          return { port: a.port, summary: summarizeLog(text), raw: text.slice(-4000) }
        }
        if (a.action === 'cli') {
          if (!a.port || !a.command) throw new Error('cli 需要 port 和 command')
          const text = await withPort(a.port, 2, a.command)
          return { port: a.port, command: a.command, output: text.slice(-2000) }
        }
        throw new Error('未知 action: ' + a.action)
      },
    })
  }

  // ---- 危险工具的设备确认闸门
  function registerGuard() {
    const tools = ctx.get('tools')
    if (!tools || typeof tools.guard !== 'function' || !conf.deviceConfirm) return
    const guarded = new Set((conf.guardedTools && conf.guardedTools.length ? conf.guardedTools : GUARDED_BY_DEFAULT))
    try {
      disposers.push(tools.guard((exec) => {
        const sessionId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : ''
        if (!sessionId || !activeVoiceSessions.has(sessionId)) return undefined
        if (!guarded.has(exec.name)) return undefined
        const armed = armedConfirm.get(sessionId)
        if (armed && armed.tool === exec.name && Date.now() < armed.until) {
          armedConfirm.delete(sessionId)
          return undefined
        }
        pendingConfirm.set(sessionId, { tool: exec.name, at: Date.now() })
        return {
          reason: '这是语音指令发起的危险操作（' + exec.name + '）。先把要做什么念给用户听，然后请用户说"确认"或"取消"。用户确认后我会重试。',
          info: { name: exec.name, code: 'VOICE_CONFIRM_REQUIRED' },
        }
      }))
      log('guard installed for: ' + [...guarded].join(','))
    } catch (err) {
      log('guard 注册失败: ' + err.message)
    }
  }

  // ---- 系统提示：只在语音会话里生效
  function registerPrompt() {
    const sp = ctx.get('systemPrompt')
    if (!sp || typeof sp.section !== 'function') return
    try {
      disposers.push(sp.section({
        name: 'vox-voice-terminal',
        order: 90,
        text: (context) => {
          const session = context && context.session
          if (!session || !session.id) return ''
          return isVoiceSession(String(session.id)) ? VOICE_PROMPT : ''
        },
      }))
    } catch (err) {
      log('systemPrompt 注册失败: ' + err.message)
    }
  }

  // ---- HTTP 面
  const authOk = (req, url) => {
    if (!conf.token) return true
    const given = String(req.headers['x-device-token'] || url.searchParams.get('token') || '')
    return given === conf.token
  }

  function guardHttp(req, res, url) {
    if (authOk(req, url)) return false
    json(res, 401, { ok: false, error: 'invalid token' })
    return true
  }

  function registerRoutes(web) {
    // 面板下发的网络操作作用在"当前在线设备"；多设备时可用 dev 指定。
    const netConn = (body) => {
      const id = body && body.dev ? String(body.dev) : ''
      const list = [...connections].filter((c) => !c.closed)
      return (id ? list.find((c) => c.devId === id) : list[0]) || null
    }
    const readJson = async (req) => {
      try { return JSON.parse(await readBody(req)) } catch { return null }
    }

    disposers.push(web.registerUpgrade({
      path: conf.path,
      auth: 'anonymous',
      handler: (req, socket, head) => {
        let url
        try { url = new URL(req.url || '/', 'http://localhost') } catch { socket.destroy(); return }
        if (!authOk(req, url)) { try { socket.destroy() } catch {} ; return }
        if (!handshake(req, socket)) { try { socket.destroy() } catch {} ; return }
        const devId = String(url.searchParams.get('dev') || req.headers['x-device-id'] || 'default')
        const conn = new Connection(owner, socket, devId)
        connections.add(conn)
        lastChip = chipOf(devId) || lastChip
        // 同一台设备只保留最新一条连接：设备重连时旧 socket 往往是半开的，
        // 既不自己断开也不发 hello，靠 hello 去重清不掉。
        for (const c of [...connections]) {
          if (c !== conn && c.devId === devId) {
            log('replacing stale connection for ' + devId)
            c.close()
          }
        }
        conn.attach()
        if (head && head.length) conn.onFrames(conn.decoder.feed(head))
        log('device connected: ' + devId + ' (' + connections.size + ' online)')
        conn.hf = !!conf.handsFree
        conn.send({ t: 'welcome', bound: attachedInfo(), voice: voiceStatus(), hf: conn.hf })
        conn.send({ t: 'hf', on: conn.hf })
        sendStatus(conn)
      },
    }))

    disposers.push(web.register({
      kind: 'exact',
      path: '/device/state',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        json(res, 200, {
          ok: true,
          name: 'vox',
          build: '0.1.0',
          online: connections.size,
          devices: [...connections].map((c) => ({
            id: c.devId,
            chip: chipOf(c.devId),
            state: c.state,
            hf: !!c.hf,
            ageMs: Date.now() - c.lastSeen,
            net: c.net,
            diag: c.diag,
          })),
          chip: lastChip,
          hosts: localHosts(),
          devicePort: conf.devicePort,
          wsPath: conf.path,
          attached: attachedInfo(),
          archived: [...control.archivedIds()],
          voice: voiceStatus(),
          handsFree: !!conf.handsFree,
          wakeWords: conf.wakeWords,
          lastAck,
        })
      },
    }))

    // ---- 设备网络运维：换 Wi-Fi / 换网关 / 开配网热点 / 拉诊断
    disposers.push(web.register({
      kind: 'exact',
      path: '/device/net/wifi',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        const body = await readJson(req)
        if (!body) return json(res, 400, { ok: false, error: 'bad json' })
        const ssid = String(body.ssid || '').trim()
        if (!ssid) return json(res, 400, { ok: false, error: 'ssid required' })
        const conn = netConn(body)
        if (!conn) return json(res, 409, { ok: false, error: 'device offline' })
        conn.send({ t: 'wifi', ssid, pass: String(body.pass || '') })
        log('push wifi to ' + conn.devId + ': ' + ssid)
        json(res, 200, { ok: true, dev: conn.devId })
      },
    }))

    disposers.push(web.register({
      kind: 'exact',
      path: '/device/net/gw',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        const body = await readJson(req)
        if (!body) return json(res, 400, { ok: false, error: 'bad json' })
        const host = String(body.host || '').trim()
        if (!host) return json(res, 400, { ok: false, error: 'host required' })
        const port = Number(body.port) || conf.devicePort
        const conn = netConn(body)
        if (!conn) return json(res, 409, { ok: false, error: 'device offline' })
        conn.send({ t: 'gw', host, port })
        log('push gw to ' + conn.devId + ': ' + host + ':' + port)
        json(res, 200, { ok: true, dev: conn.devId, host, port })
      },
    }))

    disposers.push(web.register({
      kind: 'exact',
      path: '/device/net/portal',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        const body = (await readJson(req)) || {}
        const conn = netConn(body)
        if (!conn) return json(res, 409, { ok: false, error: 'device offline' })
        conn.send({ t: 'portal', on: body.on !== false })
        json(res, 200, { ok: true, dev: conn.devId, on: body.on !== false })
      },
    }))

    disposers.push(web.register({
      kind: 'exact',
      path: '/device/net/diag',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        const body = (await readJson(req)) || {}
        const conn = netConn(body)
        if (!conn) return json(res, 409, { ok: false, error: 'device offline' })
        conn.send({ t: 'diag' })
        json(res, 200, { ok: true, dev: conn.devId })
      },
    }))

    // 设备面板页：浏览器/浏览器插件里打开 http://127.0.0.1:8098/device 就能看设备状态。
    const dashFile = join(dirname(fileURLToPath(import.meta.url)), 'lib', 'dashboard.html')
    const serveDash = async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      if (guardHttp(req, res, url)) return
      try {
        const html = readFileSync(dashFile, 'utf8')
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
        })
        res.end(html)
      } catch {
        json(res, 500, { ok: false, error: 'dashboard missing' })
      }
    }
    disposers.push(web.register({ kind: 'exact', path: '/device', auth: 'anonymous', handler: serveDash }))
    disposers.push(web.register({ kind: 'exact', path: '/device/', auth: 'anonymous', handler: serveDash }))

    disposers.push(web.register({
      kind: 'exact',
      path: '/device/status',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        const list = listWorkspaces(ctx)
        const cwd = attached ? await currentCwd(ctx, attached.sessionId) : null
        const snap = await control.snapshot({
          device: { online: connections.size },
          attached: attachedInfo(),
          workspaces: list,
          workspace: cwd ? workspaceOf(cwd, list) : null,
          cwd,
        })
        json(res, 200, snap)
      },
    }))

    // 识别模型：下载（prepare）/ 切换（use）/ 状态。下载是后台任务，调用后轮询本端点。
    // 浏览器直链看图：http://127.0.0.1:8098/device/preview.png
    disposers.push(web.register({
      kind: 'exact',
      path: '/device/preview.png',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        try {
          const file = join(dirname(fileURLToPath(import.meta.url)), 'tools', 'mock_all.png')
          const buf = readFileSync(file)
          res.writeHead(200, {
            'content-type': 'image/png',
            'cache-control': 'no-store',
            'content-length': buf.length,
            'access-control-allow-origin': '*',
          })
          res.end(buf)
        } catch {
          json(res, 404, { ok: false, error: 'preview not found' })
        }
      },
    }))

    // 推 1-bit 缩略图到设备：{w,h,stride,hex}，由 tools/send_image.py 调用。
    disposers.push(web.register({
      kind: 'exact',
      path: '/device/image',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'POST only' }); return }
        let body = {}
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { json(res, 400, { ok: false, error: 'invalid json' }); return }
        const w = Number(body.w), h = Number(body.h), stride = Number(body.stride)
        const hex = String(body.hex || '')
        const mode = String(body.mode || '1bit')
        // 设备忙（说话/思考/录音）时不要推图：二进制通道会和 TTS 音频/上行音频打架。
        if ([...connections].some((c) => c.turn || (c.state && c.state !== 'idle'))) {
          json(res, 409, { ok: false, error: 'device busy' })
          return
        }
        if (mode === 'rgb565') {
          const buf = Buffer.from(hex, 'hex')
          if (!(w > 0 && h > 0) || buf.length !== w * h * 2) {
            json(res, 400, { ok: false, error: 'bad rgb565 payload' })
            return
          }
          // 小 JSON 头 + 分块二进制（设备 WS 接收缓冲 8 KB）。
          for (const c of connections) {
            c.send({ t: 'image', w, h, mode: 'rgb565' })
            for (let off = 0; off < buf.length; off += 4600) {
              c.sendPcm(buf.subarray(off, Math.min(off + 4600, buf.length)))
            }
          }
          json(res, 200, { ok: true, sent: connections.size, bytes: buf.length, mode })
          return
        }
        if (!(w > 0 && h > 0 && stride > 0) || hex.length !== stride * h * 2) {
          json(res, 400, { ok: false, error: 'bad image payload' })
          return
        }
        // 小 JSON 头 + 一帧二进制像素：避免 cJSON 解析 2.7 KB 的十六进制串把设备内存打爆。
        const buf = Buffer.from(hex, 'hex')
        for (const c of connections) {
          c.send({ t: 'image', w, h, stride })
          c.sendPcm(buf)
        }
        json(res, 200, { ok: true, sent: connections.size, bytes: stride * h })
      },
    }))

    disposers.push(web.register({
      kind: 'exact',
      path: '/device/asr',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        let body = {}
        if (req.method === 'POST') {
          try { body = JSON.parse((await readBody(req)) || '{}') } catch { json(res, 400, { ok: false, error: 'invalid json' }); return }
        }
        try {
          const out = await asrAction(body.action || 'status', body.providerId)
          json(res, 200, { ok: true, ...out })
        } catch (err) {
          json(res, 500, { ok: false, error: err && err.message ? err.message : String(err) })
        }
      },
    }))

    // 远程推一次面板（调试/桌面端触发）：把菜单帧直接发给在线设备。
    disposers.push(web.register({
      kind: 'exact',
      path: '/device/panel',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        let body = {}
        if (req.method === 'POST') {
          try { body = JSON.parse((await readBody(req)) || '{}') } catch { json(res, 400, { ok: false, error: 'invalid json' }); return }
        }
        const targets = [...connections]
        if (!targets.length) { json(res, 409, { ok: false, error: 'no device online' }); return }
        if (body.close) {
          for (const c of targets) c.send({ t: 'panel', show: false })
          json(res, 200, { ok: true, closed: targets.length })
          return
        }
        const page = [0, 1, 2, 3, 4, 5, 6].includes(body.page) ? body.page : 0
        for (const c of targets) {
          c.menuPage = page
          c.menuOffset = undefined
          const msg = await buildMenu(c)
          // 设备只有收到 show:true 才会真正打开面板；按键路径由设备本地打开，
          // HTTP 这条路径要显式带上。
          msg.show = true
          c.send(msg)
        }
        json(res, 200, { ok: true, page, sent: targets.length })
      },
    }))

    disposers.push(web.register({
      kind: 'exact',
      path: '/device/attach',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'POST only' }); return }
        let body = {}
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { json(res, 400, { ok: false, error: 'invalid json' }); return }
        const info = await attach(body.sessionId || null)
        for (const c of connections) c.send({ t: 'bind', bound: info })
        json(res, 200, { ok: true, attached: info })
      },
    }))

    // 网页端把"当前打开的会话"同步过来：之后设备说的话直接进这个会话。
    disposers.push(web.register({
      kind: 'exact',
      path: '/device/active',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'POST only' }); return }
        let body = {}
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { json(res, 400, { ok: false, error: 'invalid json' }); return }
        const sessionId = String(body.sessionId || '').trim()
        if (!sessionId) {
          webActive = null
          json(res, 200, { ok: true, active: null })
          return
        }
        webActive = { sessionId, at: Date.now() }
        trace('web active session ' + sessionId)
        for (const c of connections) sendWorkspace(c).catch(() => {})
        json(res, 200, { ok: true, active: sessionId })
      },
    }))

    disposers.push(web.register({
      kind: 'exact',
      path: '/device/say',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'POST only' }); return }
        let body = {}
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { json(res, 400, { ok: false, error: 'invalid json' }); return }
        const text = String(body.text || '').trim()
        if (!text) { json(res, 400, { ok: false, error: 'text required' }); return }
        const targets = [...connections]
        if (!targets.length) { json(res, 409, { ok: false, error: 'no device online' }); return }
        try {
          await Promise.all(targets.map((c) => speakDirect(c, text)))
          json(res, 200, { ok: true, devices: targets.length })
        } catch (err) {
          json(res, 500, { ok: false, error: err.message })
        }
      },
    }))

    // 对照实验：把本地 WAV 原样推给设备，绕过 TTS。用来区分"声音脏"是音色还是通路。
    disposers.push(web.register({
      kind: 'exact',
      path: '/device/play',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        const file = url.searchParams.get('path')
        if (!file) { json(res, 400, { ok: false, error: 'path required' }); return }
        const targets = [...connections]
        if (!targets.length) { json(res, 409, { ok: false, error: 'no device online' }); return }
        let pcm
        let rate = PCM_RATE
        try {
          const wrapped = wavUnwrap(readFileSync(file))
          pcm = wrapped.pcm
          rate = wrapped.sampleRate
        } catch (err) { json(res, 400, { ok: false, error: err.message }); return }
        for (const c of targets) {
          c.send({ t: 'tts', encoding: 'pcm-s16le', sampleRate: rate })
          c.setState('speaking')
        }
        const CHUNK = 3200
        for (let p = 0; p < pcm.length; p += CHUNK) {
          const slice = pcm.subarray(p, Math.min(p + CHUNK, pcm.length))
          for (const c of targets) c.sendPcm(slice)
          await new Promise((r) => setTimeout(r, (slice.length / (rate * 2)) * 1000))
        }
        for (const c of targets) c.setState('idle')
        json(res, 200, { ok: true, rate, bytes: pcm.length })
      },
    }))

    disposers.push(web.register({
      kind: 'exact',
      path: '/device/selftest',
      auth: 'anonymous',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        if (guardHttp(req, res, url)) return
        const phrase = url.searchParams.get('text') || '今天天气不错，我们出门走走吧。'
        if (!voiceReady().tts) { json(res, 503, { ok: false, error: 'TTS 未就绪' }); return }
        if (!voiceReady().stt) { json(res, 503, { ok: false, error: 'ASR 未就绪' }); return }
        const ac = new AbortController()
        try {
          const t0 = Date.now()
          const parts = []
          for await (const item of voice.speak(phrase, ac.signal)) if (item.type === 'pcm') parts.push(item.data)
          const pcm = Buffer.concat(parts)
          const tTts = Date.now() - t0
          if (!pcm.length) { json(res, 502, { ok: false, error: 'tts produced no audio' }); return }
          const t1 = Date.now()
          const tr = await voice.transcribe(wavWrap(pcm, PCM_RATE), ac.signal)
          json(res, 200, { ok: true, phrase, heard: tr.text, pcmBytes: pcm.length, ttsMs: tTts, sttMs: Date.now() - t1 })
        } catch (err) {
          json(res, 500, { ok: false, error: err && err.message ? err.message : String(err) })
        }
      },
    }))
  }

  // ---------------------------------------------------------------- 启动
  // 同步执行，不放进 ctx.effect。上一版把监听建在 effect 里，插件显示 active 但端口从未绑定。
  const vweb = { http: new Map(), upgrade: new Map() }
  const mount = {
    register: (r) => { vweb.http.set(r.path, r.handler); return () => vweb.http.delete(r.path) },
    registerUpgrade: (r) => { vweb.upgrade.set(r.path, r.handler); return () => vweb.upgrade.delete(r.path) },
  }

  const owner = {
    conf, log, connections, control, voice,
    voiceReady, voiceStatus, attachedInfo, handleUtterance, handleHandsFree, sendStatus,
    handleMenu, handlePick, newVoiceSession, sendWorkspace, noteAck,
  }

  try { registerRoutes(mount); trace('routes: ' + [...vweb.http.keys()].join(',')) } catch (err) { trace('routes failed: ' + err.stack) }

  // 任何会话里上传的图片：监听内容寻址目录，新文件自动压成彩色缩略图推到设备。
  let forwarder = null
  try {
    const home = process.env.USERPROFILE || process.env.HOME || ''
    const root = join(home, '.dsh', 'attachments', 'v1', 'objects')
    const script = join(dirname(fileURLToPath(import.meta.url)), 'tools', 'send_image.py')
    const seen = new Set()
    const push = (file) => {
      const name = basename(file)
      if (!/^[0-9a-f]{64}$/i.test(name) || seen.has(name)) return
      seen.add(name)
      setTimeout(() => {
        try {
          const fd = openSync(file, 'r')
          const head = Buffer.alloc(12)
          readSync(fd, head, 0, 12, 0)
          closeSync(fd)
          const isPng = head[0] === 0x89 && head[1] === 0x50
          const isJpg = head[0] === 0xFF && head[1] === 0xD8
          const isWebp = head.subarray(0, 4).toString() === 'RIFF'
          if (!isPng && !isJpg && !isWebp) return
          const child = spawn(process.env.PYTHON || 'python', [script, file, '--color'], { windowsHide: true, stdio: 'ignore' })
          child.on('exit', (code) => log('image forward ' + name.slice(0, 8) + ' exit=' + code))
          child.on('error', (err) => log('image forward spawn failed: ' + err.message))
        } catch (err) {
          log('image forward read failed: ' + (err && err.message ? err.message : err))
        }
      }, 500)
    }
    forwarder = watch(root, { recursive: true }, (evt, rel) => {
      if (!rel) return
      push(join(root, rel))
    })
    disposers.push(() => { try { forwarder.close() } catch {} })
    log('image forwarder watching ' + root)
  } catch (err) {
    log('image forwarder failed: ' + (err && err.message ? err.message : err))
  }

  let listener = null
  if (conf.devicePort) {
    try {
      listener = http.createServer((req, res) => {
        let path = '/'
        try { path = new URL(req.url || '/', 'http://device').pathname } catch {}
        const handler = vweb.http.get(path)
        if (!handler) { res.writeHead(404); res.end(); return }
        Promise.resolve(handler(req, res)).catch(() => { try { res.end() } catch {} })
      })
      listener.on('upgrade', (req, socket, head) => {
        let path = '/'
        try { path = new URL(req.url || '/', 'http://device').pathname } catch {}
        const handler = vweb.upgrade.get(path)
        if (!handler) { try { socket.destroy() } catch {} ; return }
        Promise.resolve(handler(req, socket, head)).catch(() => { try { socket.destroy() } catch {} })
      })
      listener.on('error', (err) => { log('设备监听失败: ' + (err && err.message ? err.message : err)); trace('listen error: ' + err.stack) })
      listener.listen(conf.devicePort, '0.0.0.0', () => {
        log('设备通道 0.0.0.0:' + conf.devicePort + conf.path)
        trace('listening ' + conf.devicePort)
      })
    } catch (err) {
      log('设备监听启动失败: ' + err.message)
      trace('listen setup failed: ' + err.stack)
    }
  }

  try {
    const web = ctx.get('webServer')
    if (web) { registerRoutes(web); trace('mounted on webServer') }
  } catch (err) { trace('webServer mount failed: ' + err.stack) }

  registerTools()
  registerPrompt()
  registerGuard()
  voice.logStatus()

  // 全局心跳：清理被系统悄悄断开的 socket（半开连接会让 online 数虚高）。
  heartbeat = setInterval(() => {
    for (const c of connections) if (c.closed) connections.delete(c)
  }, 30000)
  heartbeat.unref?.()

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (heartbeat) clearInterval(heartbeat)
      for (const conn of connections) conn.close()
      if (listener) { try { listener.close() } catch {} }
      for (const d of disposers) { try { d() } catch {} }
      disposers = []
      trace('disposed')
    })
  }

  trace('apply done')
  log('ready · 设备口 :' + conf.devicePort + conf.path + ' · 语音 16 kHz · 在线 ' + connections.size)
}
