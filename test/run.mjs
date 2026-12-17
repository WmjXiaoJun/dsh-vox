// 单进程跑全部测试：node:test 的 --test 模式会为每个文件 spawn 子进程，
// 在某些受限环境（Windows 沙箱/无管道权限）里会直接 EPERM。这里顺序 import，
// 测试仍由 node:test 统一收集和报告。
import './audio.test.mjs'
import './wake.test.mjs'
import './intent.test.mjs'
import './control.test.mjs'
import './ws.test.mjs'
