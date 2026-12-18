// L0：确定性短指令。
//
// 为什么要有这一层：说"停"却要等模型往返一秒多才生效，体验是灾难。这些指令
// 语义唯一、误判代价低，放在本机执行。命中不了就返回 null，交回 Agent 回合。

const PUNCT = /[\s，。！？、,.!?；;：:"'「」（）()]/g

const CN_DIGIT = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
const ORDINAL = '[0-9一二两三四五六七八九十]+'

/** "2" / "二" / "十二" → 1-based 序号；认不出返回 0。 */
export function toOrdinal(text) {
  const s = String(text || '').trim()
  if (/^\d+$/.test(s)) return Number(s)
  if (CN_DIGIT[s]) return CN_DIGIT[s]
  let m = /^十([一二三四五六七八九])$/.exec(s)
  if (m) return 10 + CN_DIGIT[m[1]]
  m = /^([一二三四五六七八九])十([一二三四五六七八九])?$/.exec(s)
  if (m) return CN_DIGIT[m[1]] * 10 + (m[2] ? CN_DIGIT[m[2]] : 0)
  return 0
}

export function normalize(text) {
  return String(text || '').replace(PUNCT, '')
}

// 英文指令保留空格（规则按词匹配）；撇号直接去掉，其余标点当空格。
function normalizeEn(text) {
  return String(text || '').toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[，。！？、,.!?；;：:"「」（）()~～]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const RULES = [
  // 确认/取消必须排在"停"前面：取消的是待确认的操作，不是当前回合。
  { kind: 'confirm', re: /^(确认|确定|好的执行|执行吧)$/ },
  { kind: 'reject', re: /^(取消|不要|不行|算了|别执行)$/ },
  { kind: 'stop', re: /^(停|停下|停止|别说了|闭嘴|安静|别念了)$/ },
  { kind: 'workspaces', re: /^(有哪些工作区|工作区列表|列出工作区|看看工作区|都有哪些工作区|几个工作区)$/ },
  { kind: 'wsCurrent', re: /^(现在|当前)(在)?(哪个|什么)工作区$/ },
  { kind: 'newSession', re: /^(新会话|新建会话|开个新会话|新建一个会话|开新会话)$/ },
  { kind: 'status', re: /^(状态|现在什么状态|现在怎么样|什么情况|几个任务|在跑什么|任务状态)$/ },
  { kind: 'replay', re: /^(再说一遍|念一下|重播|刚才说什么|没听清)$/ },
]

// 英文 L0 规则：只收明确的短指令，不收 "yes" / "no" 这类日常回答，
// 免得它们在普通对话里被当成确认/取消截走。
const EN_RULES = [
  { kind: 'confirm', re: /^(confirm|confirmed|go ahead|do it|proceed|execute it)$/ },
  { kind: 'reject', re: /^(cancel|never mind|nevermind|abort|dont do it|do not do it|skip it)$/ },
  { kind: 'stop', re: /^(stop|stop it|stop talking|be quiet|quiet|silence|enough)$/ },
  { kind: 'workspaces', re: /^(what are (the |my )?workspaces|list (the |my )?workspaces|show (me )?(the |my )?workspaces|workspaces)$/ },
  { kind: 'wsCurrent', re: /^(which|what) (is (the |my )?)?(current )?workspace( am i in)?$/ },
  { kind: 'newSession', re: /^(new session|new chat|new conversation|start a new (session|chat|conversation))$/ },
  { kind: 'status', re: /^(status|whats (the )?status|what is (the )?status|whats running|what is running|any jobs running)$/ },
  { kind: 'replay', re: /^(say (that )?again|repeat|repeat that|replay|what did you say|i didnt hear (you|that)|come again)$/ },
]

/** 返回 {kind, ...} 或 null。 */
export function matchIntent(text, language = 'zh') {
  if (!/^zh/i.test(String(language || 'zh'))) return matchIntentEn(text)
  const t = normalize(text)
  if (!t) return null
  for (const rule of RULES) {
    if (rule.re.test(t)) return { kind: rule.kind, text: t }
  }
  const sw = new RegExp('^切到(?:第)?(' + ORDINAL + ')(?:个)?(?:会话)?$').exec(t)
  if (sw) {
    const n = toOrdinal(sw[1])
    if (n > 0) return { kind: 'switchSession', index: n - 1, text: t }
  }

  // 工作区：先认"第 N 个"，再认名字；"会话"优先于"工作区"由上面的规则保证。
  const wsIndex = new RegExp('^(?:切到|切换到|换到|接到|去|进入|打开)(?:第)?(' + ORDINAL + ')(?:个)?工作区$').exec(t)
  if (wsIndex) {
    const n = toOrdinal(wsIndex[1])
    if (n > 0) return { kind: 'wsSwitch', index: n - 1, text: t }
  }
  const wsName = /^(?:切到|切换到|换到|接到|去|进入|打开)(.{1,40}?)(?:工作区|工作目录)$/.exec(t)
  if (wsName && wsName[1] && !/^(第)?\d+个?$/.test(wsName[1])) {
    return { kind: 'wsSwitch', name: wsName[1], text: t }
  }
  // 口语里常常省略"工作区"三个字："切到 Cesium"。这里只认"切到/切换到/进入"，
  // 不带"打开"——否则"打开文件"之类的命令会被误判成切工作区。
  // "接到"是"切到"最常见的识别错法，一起收下。
  const loose = /^(?:切到|切换到|换到|接到|进入)(.{2,40})$/.exec(t)
  if (loose) return { kind: 'wsSwitch', name: loose[1], text: t }
  return null
}

function matchIntentEn(text) {
  const t = normalizeEn(text)
  if (!t) return null
  for (const rule of EN_RULES) {
    if (rule.re.test(t)) return { kind: rule.kind, text: t }
  }
  // switch to session 2 / go to chat 3
  let m = /^(?:switch to|go to|open) (?:session|chat) (\d+)$/.exec(t)
  if (m) {
    const n = Number(m[1])
    if (n > 0) return { kind: 'switchSession', index: n - 1, text: t }
  }
  // switch to workspace 2 / go to workspace 2
  m = /^(?:switch to|go to) (?:the )?workspace (\d+)$/.exec(t)
  if (m) {
    const n = Number(m[1])
    if (n > 0) return { kind: 'wsSwitch', index: n - 1, text: t }
  }
  // switch to workspace Cesium / switch to the Cesium workspace
  m = /^(?:switch to|go to|enter) (?:the )?(?:workspace (.{1,40})|(.{1,40}?) workspace)$/.exec(t)
  if (m) return { kind: 'wsSwitch', name: (m[1] || m[2]).trim(), text: t }
  // 口语省略 workspace：switch to Cesium / go to Cesium
  m = /^(?:switch to|go to|enter) (.{2,40})$/.exec(t)
  if (m) return { kind: 'wsSwitch', name: m[1].trim(), text: t }
  return null
}

/** 给人看的一句话，用于 L0 的即时回话。 */
export function replyFor(intent, extra = {}, language = 'zh') {
  const en = !/^zh/i.test(String(language || 'zh'))
  const pick = (zh, enText) => (en ? enText : zh)
  switch (intent.kind) {
    case 'stop': return pick('好，停了。', 'Okay, stopped.')
    case 'newSession': return pick('开好了，新会话。', 'New chat ready.')
    case 'status': return extra.speech || pick('我看看。', 'Let me check.')
    case 'replay': return extra.speech || pick('刚才没有可复述的内容。', 'Nothing to repeat yet.')
    case 'confirm': return pick('收到，继续。', 'Got it, continuing.')
    case 'reject': return pick('好，不执行。', 'Okay, skipping it.')
    case 'switchSession': return extra.speech || pick('切好了。', 'Switched.')
    case 'workspaces': return extra.speech || pick('我看看有哪些工作区。', 'Let me look up your workspaces.')
    case 'wsCurrent': return extra.speech || pick('我看看现在在哪个工作区。', 'Let me check the current workspace.')
    case 'wsSwitch': return extra.speech || pick('切好了。', 'Switched.')
    default: return ''
  }
}
