import test from 'node:test'
import assert from 'node:assert/strict'

import { createControl } from '../lib/control.js'

const noopLog = () => {}

test('jobsList 走宿主的 jobs registry，并把 caller 传进去', () => {
  const rows = [
    { id: 'job-1', kind: 'bash', label: 'npm test', status: 'running', owner: 's1' },
    { id: 'job-2', kind: 'bash', label: 'build', status: 'running' },
  ]
  const seen = []
  const ctx = {
    get(name) {
      if (name === 'jobs') {
        return {
          list: (caller) => {
            seen.push(caller)
            return rows.filter((j) => !j.owner || j.owner === caller)
          },
        }
      }
      return undefined
    },
  }
  const control = createControl(ctx, noopLog)
  // 无 caller：只能看到无主任务
  assert.deepEqual(control.jobsList().map((j) => j.id), ['job-2'])
  // 传了会话：能看到自己的任务 + 无主任务
  assert.deepEqual(control.jobsList('s1').map((j) => j.id), ['job-1', 'job-2'])
  assert.deepEqual(seen, [undefined, 's1'])
})

test('没有 jobs 服务时返回空数组而不是抛错', () => {
  const control = createControl({ get: () => undefined }, noopLog)
  assert.deepEqual(control.jobsList(), [])
})

test('killJob 用 registry 的 owner 作为 caller 过 owner fence', () => {
  const calls = []
  const rows = [
    { id: 'job-1', label: 'x', status: 'running', owner: 's1' },
    { id: 'job-2', label: 'y', status: 'running', owner: 's2' },
  ]
  const ctx = {
    get(name) {
      if (name === 'jobs') {
        return {
          list: (caller) => rows.filter((j) => !j.owner || j.owner === caller),
          kill: (id, caller) => { calls.push([id, caller]); return 'requested' },
        }
      }
      return undefined
    },
  }
  const control = createControl(ctx, noopLog)
  assert.equal(control.killJob('job-1', 's1'), 'requested')
  assert.deepEqual(calls, [['job-1', 's1']])
  // 别的会话的任务不可见；没传 caller 时自己的任务也看不到
  assert.throws(() => control.killJob('job-2', 's1'), /任务不存在/)
  assert.throws(() => control.killJob('job-1'), /任务不存在/)
  assert.throws(() => control.killJob('missing', 's1'), /任务不存在/)
})

test('snapshot 把 caller 传给 jobs（否则后台任务永远为 0）', async () => {
  const ctx = {
    get(name) {
      if (name === 'jobs') {
        return {
          list: (caller) => (caller === 's1'
            ? [{ id: 'job-1', kind: 'bash', label: 'npm test', status: 'running', owner: 's1' }]
            : []),
        }
      }
      if (name === 'sessionController') return { list: async () => ({ items: [] }) }
      return undefined
    },
  }
  const control = createControl(ctx, noopLog)
  const withCaller = await control.snapshot({}, 's1')
  const withoutCaller = await control.snapshot({})
  assert.equal(withCaller.jobs.length, 1)
  assert.equal(withoutCaller.jobs.length, 0)
})

test('countSessions 排除归档会话', () => {
  const ctx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          list: async () => ({
            items: [
              { sessionId: 'a', updatedAt: 2, running: false, blank: false, cwd: 'D:\\a' },
              { sessionId: 'b', updatedAt: 1, running: false, blank: false, cwd: 'D:\\b' },
            ],
          }),
        }
      }
      if (name === 'workspaceRegistry') return { archivedSessionIds: ['b'] }
      return undefined
    },
  }
  const control = createControl(ctx, noopLog)
  return control.countSessions().then((n) => assert.equal(n, 1))
})
