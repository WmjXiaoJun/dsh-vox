// 工作区：把语音会话"搬到"某个工作区目录。
//
// DSH 的工作区是持久注册表（workspaceRegistry），每个工作区拥有一个目录和一串会话；
// 会话干活的范围由 workingDirectory 决定。所以"切工作区"= 把当前语音会话的 cwd 移过去，
// 而不是新建一个聊天窗口——上下文还在，只是文件、终端、构建都换了目录。

import { basename, sep } from 'node:path'
import { toOrdinal } from './intent.js'

const PUNCT = /[\s，。！？、,.!?；;：:"'「」（）()·\-_/\\]/g

export function normalize(text) {
  return String(text || '').toLowerCase().replace(PUNCT, '')
}

function shortTitle(title, path) {
  const t = String(title || '').trim()
  if (t) return t
  return basename(String(path || '').replace(/[\\/]+$/, '')) || path
}

// 语音识别对英文/技术名很不友好（"ESP32 folotoy" → "EP32 foity"）。直接比字符串没救，
// 但把元音去掉之后骨架仍高度相似：ep32foity → p32fty，esp32folotoy → sp32flty。
function skeleton(text) {
  return normalize(text).replace(/[aeiouy]/g, '')
}

function bigrams(text) {
  const out = new Set()
  for (let i = 0; i < text.length - 1; i++) out.add(text.slice(i, i + 2))
  return out
}

/** Dice 系数：两个字符串的字符二元组重合度，0..1。 */
export function similarity(a, b) {
  const x = bigrams(a)
  const y = bigrams(b)
  if (!x.size || !y.size) return 0
  let hit = 0
  for (const g of x) if (y.has(g)) hit += 1
  return (2 * hit) / (x.size + y.size)
}

/** 最长公共子序列比例 0..1：对"多一个/少一个字母"的识别错误比 Dice 宽容。 */
export function lcsRatio(a, b) {
  const n = a.length
  const m = b.length
  if (!n || !m) return 0
  let prev = new Array(m + 1).fill(0)
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1).fill(0)
    for (let j = 1; j <= m; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    }
    prev = cur
  }
  return (2 * prev[m]) / (n + m)
}

/** 读取工作区列表（同步投影，不碰磁盘）。 */
export function listWorkspaces(ctx) {
  const reg = ctx.get('workspaceRegistry')
  if (!reg) return []
  return reg.list().map((w) => ({
    id: String(w.id),
    title: shortTitle(w.title, w.path),
    path: String(w.path),
    sessions: Array.isArray(w.sessionIds) ? w.sessionIds.length : 0,
  }))
}

/** 从会话摘要里找它的 cwd，再映射回工作区（取最长匹配，处理嵌套目录）。 */
export function workspaceOf(cwd, workspaces) {
  if (!cwd) return null
  const target = String(cwd).replace(/[\\/]+$/, '')
  let best = null
  for (const w of workspaces) {
    const p = w.path.replace(/[\\/]+$/, '')
    if (target === p || target.startsWith(p + sep) || target.startsWith(p + '/') || target.startsWith(p + '\\')) {
      if (!best || p.length > best.path.length) best = w
    }
  }
  return best
}

/**
 * 把"用户说的那段话"匹配到工作区。
 * 返回 { workspace } / { ambiguous: [...] } / { none: true }。
 */
export function matchWorkspace(text, workspaces) {
  const raw = String(text || '').trim()
  if (!raw) return { none: true }
  if (!workspaces.length) return { none: true }

  const byIndex = /^(?:第)?([0-9一二两三四五六七八九十]+)(?:个)?$/.exec(normalize(raw))
  if (byIndex) {
    const n = toOrdinal(byIndex[1])
    return n > 0 && workspaces[n - 1] ? { workspace: workspaces[n - 1] } : { none: true }
  }

  const q = normalize(raw)
  if (!q) return { none: true }

  // 先精确（标题或目录名完全相等），再前缀，最后包含。
  const scored = []
  for (const w of workspaces) {
    const title = normalize(w.title)
    const dir = normalize(basename(w.path))
    let score = 0
    if (title === q || dir === q) score = 100
    else if (title.startsWith(q) || dir.startsWith(q)) score = 70 + Math.min(q.length, 20)
    else if (q.length >= 2 && title.includes(q)) score = 40 + Math.min(q.length, 20)
    else if (q.length >= 2 && dir.includes(q)) score = 30 + Math.min(q.length, 20)
    if (score > 0) scored.push({ workspace: w, score })
  }
  if (!scored.length) {
    // 退一步：去掉元音后的骨架相似度。只接受"明显最好"的一个，避免乱切。
    const sk = skeleton(raw)
    if (sk.length >= 3) {
      const fuzzy = workspaces
        .map((w) => ({
          workspace: w,
          score: Math.max(
            lcsRatio(sk, skeleton(w.title)),
            lcsRatio(sk, skeleton(basename(w.path))),
            similarity(sk, skeleton(w.title)),
          ),
        }))
        .sort((a, b) => b.score - a.score)
      const margin = fuzzy.length > 1 ? fuzzy[0].score - fuzzy[1].score : 1
      if (fuzzy[0] && fuzzy[0].score >= 0.72 && margin >= 0.06) {
        return { workspace: fuzzy[0].workspace, fuzzy: true }
      }
    }
    return { none: true }
  }
  scored.sort((a, b) => b.score - a.score)
  if (scored.length > 1 && scored[0].score === scored[1].score) {
    return { ambiguous: scored.slice(0, 4).map((s) => s.workspace) }
  }
  return { workspace: scored[0].workspace }
}

/** 当前语音会话所在的 cwd（从 sessionController.list 的摘要里读）。 */
export async function currentCwd(ctx, sessionId) {
  if (!sessionId) return null
  const sc = ctx.get('sessionController')
  const wd = ctx.get('workingDirectory')
  const agents = ctx.get('agents')

  // 会话摘要里的 cwd 是建会话时的原始目录，workingDirectory.set 之后不会同步更新。
  // 所以优先从活着的 Agent 读实时工作目录。
  const sessionOf = (agent) => (agent && agent.session) || (agent && agent.agent && agent.agent.session) || null
  try {
    let agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
    let session = sessionOf(agent)
    if (!session && sc && typeof sc.resolveAgent === 'function') {
      const resolved = await sc.resolveAgent(sessionId)
      session = sessionOf(resolved && resolved.agent)
    }
    if (session && wd && typeof wd.get === 'function') return String(wd.get(session))
  } catch {
    // 落到摘要
  }

  if (!sc) return null
  try {
    const value = await sc.list({}, new AbortController().signal)
    const hit = ((value && value.items) || []).find((s) => String(s.sessionId) === String(sessionId))
    return hit && hit.cwd ? String(hit.cwd) : null
  } catch {
    return null
  }
}

/**
 * 把某个会话搬到目标目录。
 * 优先 workingDirectory.set（保留会话与上下文）；没有活着的 Agent 时先 resolveAgent 恢复。
 * 返回 { cwd } 或抛错。
 */
export async function moveSessionTo(ctx, sessionId, path) {
  const sc = ctx.get('sessionController')
  const wd = ctx.get('workingDirectory')
  if (!sc || !wd) throw new Error('会话服务或工作目录服务不可用')

  let agent = null
  const agents = ctx.get('agents')
  if (agents && typeof agents.get === 'function') agent = agents.get(sessionId) || null
  if (!agent && typeof sc.resolveAgent === 'function') {
    const resolved = await sc.resolveAgent(sessionId)
    if (resolved && resolved.agent) agent = resolved.agent
    else if (resolved && resolved.error) throw new Error('无法恢复会话: ' + (resolved.error.code || 'unknown'))
  }
  if (!agent) throw new Error('拿不到会话 Agent')

  const cwd = await wd.set(agent, path)
  return { cwd: String(cwd) }
}
