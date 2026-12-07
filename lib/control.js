// DSH 控制面：把"不是工具"的那些能力（新建会话、切模型、杀任务）收成一组普通函数。
//
// 语音回合本身已经能用到全部工具；这里补的是 Agent 没法通过工具表达的控制动作，
// 以及设备/GUI 都需要的状态快照。

export function createControl(ctx, log) {
  const sc = () => ctx.get('sessionController')
  const query = () => ctx.get('sessionQuery')
  const jobs = () => ctx.get('jobController')
  const defaultModel = () => ctx.get('agentDefaultModel')

  // 已归档的会话不应该再出现在面板/列表里：网页端归档后会话仍留在存储中。
  const archivedIds = () => {
    const out = new Set()
    try {
      const reg = ctx.get('workspaceRegistry') || ctx.workspaceRegistry
      const ids = reg && reg.archivedSessionIds
      if (ids) for (const id of ids) out.add(String(id))
    } catch {}
    return out
  }

  const signalOf = () => new AbortController().signal

  async function titlesOf(ids) {
    const out = new Map()
    try {
      const q = query()
      if (q && typeof q.readTitleSnapshots === 'function') {
        const list = await q.readTitleSnapshots(ids)
        for (const item of Array.isArray(list) ? list : []) {
          if (!item) continue
          // 形状：{ sessionId, status, value: { session, title?: { title } } }
          if (item.status && item.status !== 'fulfilled') continue
          const value = item.value || item
          const id = (value.session && value.session.id) || value.sessionId || item.sessionId
          const title = (value.title && value.title.title) || value.title || item.title || ''
          if (id) out.set(String(id), String(title || ''))
        }
      }
    } catch (err) {
      log('readTitleSnapshots failed: ' + (err && err.message ? err.message : err))
    }
    return out
  }

  /** 最近的会话（按活动时间倒序）。 */
  async function sessions(limit = 8) {
    const ctrl = sc()
    if (!ctrl) return []
    const value = await ctrl.list({}, signalOf())
    const items = (value && value.items) || []
    const hidden = archivedIds()
    const recent = items
      .filter((s) => !hidden.has(String(s.sessionId)))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, limit)
    const titles = await titlesOf(recent.map((s) => s.sessionId))
    return recent.map((s) => ({
      id: String(s.sessionId),
      title: String(titles.get(String(s.sessionId)) || '').slice(0, 40),
      running: !!s.running,
      updatedAt: s.updatedAt || 0,
      // blank = 还没输入过内容的空会话；面板里过滤掉，cwd 用来按工作区筛选。
      blank: !!s.blank,
      cwd: s.cwd || '',
    }))
  }

  function jobView(j) {
    if (!j) return null
    const id = j.id || j.jobId || j.job
    if (!id) return null
    return {
      id: String(id),
      label: String(j.label || j.title || j.kind || j.name || '任务'),
      status: String(j.status || j.state || 'unknown'),
      startedAt: j.startedAt || j.createdAt || 0,
    }
  }

  function jobsList() {
    const svc = jobs()
    if (!svc) return []
    try {
      const list = svc.list()
      return (Array.isArray(list) ? list : []).map(jobView).filter(Boolean)
    } catch (err) {
      log('jobs list failed: ' + (err && err.message ? err.message : err))
      return []
    }
  }

  function modelInfo() {
    try {
      const svc = defaultModel()
      if (svc && typeof svc.currentSelection === 'function') {
        const sel = svc.currentSelection()
        return { provider: sel.provider, model: sel.model, reasoningEffort: sel.reasoningEffort }
      }
    } catch (err) {
      log('currentSelection failed: ' + (err && err.message ? err.message : err))
    }
    return null
  }

  async function modelCatalog() {
    const ctrl = sc()
    if (!ctrl || typeof ctrl.modelCatalog !== 'function') return null
    return ctrl.modelCatalog()
  }

  /**
   * 一次快照。设备要"现在几个任务"，Agent 要上下文，GUI 要渲染，都用这一份。
   * attached 由调用方注入，因为"投送到设备的是哪个会话"是设备侧的绑定关系。
   */
  async function snapshot(extra = {}) {
    const [list] = await Promise.all([sessions(8).catch(() => [])])
    return {
      ok: true,
      time: Date.now(),
      sessions: list,
      totalSessions: list.length,
      jobs: jobsList(),
      model: modelInfo(),
      ...extra,
    }
  }

  async function newSession(cwdOverride) {
    const ctrl = sc()
    if (!ctrl) throw new Error('sessionController 不可用')
    let cwd = cwdOverride
    if (!cwd) {
      const wd = ctx.get('workingDirectory')
      cwd = wd && wd.defaultDirectory ? wd.defaultDirectory : undefined
    }
    const created = await ctrl.create({ cwd })
    const id = created && (created.sessionId || (created.agent && created.agent.sessionId))
    if (!id) throw new Error('新建会话失败')
    return String(id)
  }

  async function rename(sessionId, title) {
    const ctrl = sc()
    if (!ctrl) throw new Error('sessionController 不可用')
    const out = await ctrl.rename({ sessionId, title })
    return out && out.title ? out.title : title
  }

  function cancelTurn(sessionId) {
    const ctrl = sc()
    if (!ctrl) return false
    try { ctrl.cancel({ sessionId }); return true } catch (err) { log('cancel failed: ' + err.message); return false }
  }

  function killJob(jobId) {
    const svc = jobs()
    if (!svc) throw new Error('jobController 不可用')
    return svc.kill(jobId)
  }

  async function setModel(provider, model, sessionId) {
    if (sessionId) {
      const ctrl = sc()
      if (!ctrl) throw new Error('sessionController 不可用')
      const out = await ctrl.selectModel({ sessionId, provider, model })
      return out && out.selected ? out.selected : { provider, model }
    }
    const svc = defaultModel()
    if (!svc) throw new Error('agentDefaultModel 不可用')
    const current = svc.currentSelection()
    const next = { ...current, provider, model }
    await svc.saveSelection(next)
    return next
  }

  return { sessions, jobsList, modelInfo, modelCatalog, snapshot, newSession, rename, cancelTurn, killJob, setModel, titlesOf, archivedIds }
}
