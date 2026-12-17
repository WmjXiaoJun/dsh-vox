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
      // JobRegistry/JobView 的字段就是 status；旧版 jobController 可能是 state。
      status: String(j.status || j.state || 'unknown'),
      kind: j.kind ? String(j.kind) : '',
      startedAt: j.startedAt || j.createdAt || 0,
    }
  }

  /** 宿主内部的 JobRegistry：同步 list/kill，是控制面该用的那一层。 */
  function jobRegistry() {
    const reg = ctx.get('jobs')
    return reg && typeof reg.list === 'function' ? reg : null
  }

  function jobsList(caller) {
    const reg = jobRegistry()
    if (reg) {
      try {
        // JobRegistry 的可见性按会话隔离：不传 caller 只能看到无主任务，
        // 所以调用方要把当前会话 id 传进来，否则"后台任务"永远是 0 个。
        const list = reg.list(caller)
        return (Array.isArray(list) ? list : []).map(jobView).filter(Boolean)
      } catch (err) {
        log('jobs list failed: ' + (err && err.message ? err.message : err))
        return []
      }
    }
    // 兼容旧版：jobController.list 是 Remote 异步流，取不到同步快照，只能返回空。
    // 这里保留 fallback 只是为了让缺 jobs 服务的宿主不炸，不再假装能列任务。
    return []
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

  /** 统计全部可见会话数（status 里报"现在有几个会话"不能拿截断后的 8 条充数）。 */
  async function countSessions() {
    const ctrl = sc()
    if (!ctrl) return 0
    const value = await ctrl.list({}, signalOf())
    const items = (value && value.items) || []
    const hidden = archivedIds()
    return items.filter((s) => !hidden.has(String(s.sessionId))).length
  }

  /**
   * 一次快照。设备要"现在几个任务"，Agent 要上下文，GUI 要渲染，都用这一份。
   * attached 由调用方注入，因为"投送到设备的是哪个会话"是设备侧的绑定关系。
   */
  async function snapshot(extra = {}, caller) {
    const [list, totalSessions] = await Promise.all([
      sessions(8).catch(() => []),
      countSessions().catch(() => 0),
    ])
    return {
      ok: true,
      time: Date.now(),
      sessions: list,
      totalSessions: totalSessions || list.length,
      jobs: jobsList(caller),
      model: modelInfo(),
      ...extra,
    }
  }

  async function newSession(cwdOverride, agentPreset) {
    const ctrl = sc()
    if (!ctrl) throw new Error('sessionController 不可用')
    let cwd = cwdOverride
    if (!cwd) {
      const wd = ctx.get('workingDirectory')
      cwd = wd && wd.defaultDirectory ? wd.defaultDirectory : undefined
    }
    // agentPreset 之前是死配置：SessionCreateRequest 支持它，但这里一直没传。
    const created = await ctrl.create({ cwd, ...(agentPreset ? { agentPreset } : {}) })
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

  function killJob(jobId, sessionId) {
    const reg = jobRegistry()
    if (reg && typeof reg.kill === 'function') {
      let job = null
      try { job = (reg.list(sessionId) || []).find((j) => String(j.id) === String(jobId)) || null } catch {}
      if (!job) throw new Error('任务不存在: ' + jobId)
      // caller 传 owner 才能通过 registry 的 owner fence；无主任务传 undefined 即可。
      return reg.kill(job.id, job.owner)
    }
    const svc = jobs()
    if (!svc) throw new Error('jobController / jobs 服务不可用')
    if (typeof svc.kill !== 'function') throw new Error('任务服务不支持 kill')
    return svc.kill({ jobId, sessionId })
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

  return { sessions, countSessions, jobsList, modelInfo, modelCatalog, snapshot, newSession, rename, cancelTurn, killJob, setModel, titlesOf, archivedIds }
}
