import test from 'node:test'
import assert from 'node:assert/strict'

import { matchIntent, toOrdinal, replyFor } from '../lib/intent.js'
import { matchWorkspace, similarity, lcsRatio } from '../lib/workspaces.js'

test('中文序数解析', () => {
  assert.equal(toOrdinal('2'), 2)
  assert.equal(toOrdinal('二'), 2)
  assert.equal(toOrdinal('十二'), 12)
  assert.equal(toOrdinal('二十'), 20)
  assert.equal(toOrdinal('两'), 2)
  assert.equal(toOrdinal(''), 0)
})

test('L0 常用指令', () => {
  assert.equal(matchIntent('停').kind, 'stop')
  assert.equal(matchIntent('确认').kind, 'confirm')
  assert.equal(matchIntent('取消').kind, 'reject')
  assert.equal(matchIntent('开个新会话').kind, 'newSession')
  assert.equal(matchIntent('再说一遍').kind, 'replay')
  assert.equal(matchIntent('有哪些工作区').kind, 'workspaces')
})

test('切换会话与工作区的优先顺序', () => {
  assert.deepEqual(matchIntent('切到2'), { kind: 'switchSession', index: 1, text: '切到2' })
  assert.deepEqual(matchIntent('切到第2个工作区'), { kind: 'wsSwitch', index: 1, text: '切到第2个工作区' })
  assert.equal(matchIntent('切到 Cesium').kind, 'wsSwitch')
  assert.equal(matchIntent('切到 Cesium').name, 'Cesium')
})

test('普通句子不会被 L0 误吞', () => {
  assert.equal(matchIntent('不要打开那个文件'), null)
  assert.equal(matchIntent('帮我看看这个项目'), null)
})

test('L0 回话非空', () => {
  for (const kind of ['stop', 'confirm', 'reject', 'newSession', 'replay']) {
    assert.ok(replyFor({ kind }).length > 0)
  }
})

test('英文 L0 指令', () => {
  assert.equal(matchIntent('stop', 'en').kind, 'stop')
  assert.equal(matchIntent("What's the status?", 'en').kind, 'status')
  assert.equal(matchIntent('new chat', 'en').kind, 'newSession')
  assert.equal(matchIntent('say that again', 'en').kind, 'replay')
  assert.equal(matchIntent('list workspaces', 'en').kind, 'workspaces')
  assert.equal(matchIntent('which workspace am I in', 'en').kind, 'wsCurrent')
  assert.deepEqual(matchIntent('switch to session 2', 'en'), { kind: 'switchSession', index: 1, text: 'switch to session 2' })
  assert.equal(matchIntent('switch to workspace Cesium', 'en').kind, 'wsSwitch')
  assert.equal(matchIntent('switch to Cesium', 'en').name, 'cesium')
})

test('英文日常回答不会被 L0 截走', () => {
  assert.equal(matchIntent('yes', 'en'), null)
  assert.equal(matchIntent('no', 'en'), null)
  assert.equal(matchIntent('stop the train please', 'en'), null)
  assert.equal(matchIntent('switch the light on', 'en'), null)
})

test('英文 L0 回话与中文默认互不影响', () => {
  assert.equal(replyFor({ kind: 'stop' }, {}, 'en'), 'Okay, stopped.')
  assert.match(replyFor({ kind: 'reject' }, {}, 'en'), /^Okay/)
  assert.equal(replyFor({ kind: 'stop' }), '好，停了。')
})

const WORKSPACES = [
  { id: 'w1', title: 'dsh-vox', path: 'D:\\dsh_plugins\\dsh-vox', sessions: 3 },
  { id: 'w2', title: 'Cesium', path: 'D:\\work\\cesium', sessions: 1 },
  { id: 'w3', title: '固件', path: 'D:\\work\\passport-firmware', sessions: 2 },
]

test('工作区按标题/序号精确匹配', () => {
  assert.equal(matchWorkspace('Cesium', WORKSPACES).workspace.id, 'w2')
  assert.equal(matchWorkspace('第2个', WORKSPACES).workspace.id, 'w2')
  assert.equal(matchWorkspace('dsh-vox', WORKSPACES).workspace.id, 'w1')
  assert.equal(matchWorkspace('不存在的名字', WORKSPACES).workspace, undefined)
})

test('去元音骨架能容忍英文识别错字', () => {
  assert.ok(similarity('p32fty', 'sp32flty') > 0.5)
  assert.ok(lcsRatio('ep32foity', 'esp32folotoy') > 0.6)
})
