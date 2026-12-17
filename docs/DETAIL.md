# 语音终端（Vox）· 细节

## 它解决的问题

DSH 里已经有了会话、Agent、工具、任务。缺的是**一张嘴和一只耳朵**：离开键盘时，
还能把想法说进去、把结果听回来。Vox 不做第二套对话系统，它只做三件事：

1. 把设备送上来的 PCM 变成文本；
2. 把文本放进**某个真实会话**（`sessionController.prompt`）；
3. 订阅这个会话的事件流，把回答按句合成、念回去。

第 2 步是关键：因为进的是真实会话，Agent 的全部工具照常可用。所以"控制 DSH 所有功能"
不是一张需要维护的白名单，而是**会话本来就有的能力**。

## 三层响应

| 层 | 触发 | 延迟 | 覆盖 |
| --- | --- | --- | --- |
| L0 | 固定短句（停、新会话、状态、再说一遍、切换、确认/取消） | <100 ms | 高频、语义唯一 |
| L1 | 其余全部 | 一次模型往返 | 任意工具 |
| L2 | Agent 主动调用控制面工具 | — | 新建会话、切模型、杀任务、设备开口、串口 |

L0 是体验的关键：说"停"却要等模型往返一秒多，人会觉得系统不听话。这些句子误判代价低，
放本机执行；命中不了就交回 Agent。

## 会话怎么选

优先级：网页端当前会话（`POST /device/active`）→ 设备最近选择 → 显式 attach → 设备专用会话。
网页端上报和面板选择都带时间戳，后发生的优先。

专用会话会拿到一段额外的系统提示：回答要短、不要 Markdown、不要念路径、危险操作先说清楚。
这段提示只在语音会话里生效，不会污染你手打的会话。

## 音频：为什么统一 16 kHz

设备端编解码器开机配置一次，之后再也不切采样率。TTS 的原生采样率由 provider 决定
（`deepseek-tts` 是 24 kHz），所以网关侧用 15 抽头 Blackman 窗 sinc 降到 16 kHz。

上一代固件每轮在 16k/24k 之间 `close/open` codec，是"沙沙声"的嫌疑之一；同时固件里的
线性插值降采样挡不住 8 kHz 以上，通带外的能量折叠回来就是沙沙。网关侧的滤波器有宿主
测试可以直接验证频率响应，比在固件里调参便宜。

对照实验：`GET /device/play?path=<16k.wav>` 把本地人声原样推给设备（需先在配置里设 `demoDir`，
且只允许播放该目录下的文件）。如果这段干净、而 TTS 出来的脏，问题在音色或合成；如果这段也脏，
问题在播放通路。

### 两级流式

`observeEvent` 只给"已提交的 assistant 消息"——等 Agent 全部想完才能开口。要边说边出，必须用
`sessionController.follow({ assistantStream: true })` 拿 `text-delta`，把 token 拼成句子，
一句送一次合成。实测：200 字的回答，第一句 12 s 就开合成，整段要 40 s。

### 发送节流

TTS 合成比播放快。一秒合成完几秒音频是常态，一口气灌给设备会撑爆它的环形缓冲。网关按采样率
算播放头，最多领先 `audioLeadMs`（250 ms）推送，多出来的时间直接等待。代价是整轮时长≈音频
时长，收益是设备端不爆音、`turn` 帧正好落在说完的时候。

## 打断

| 动作 | 行为 |
| --- | --- |
| 播报中再按 | 只掐声音（`speechAbort`），不杀 Agent 回合——它可能正在跑任务；新录的这段进队列，回合收尾后再识别 |
| `{t:"abort"}` | 停声音 + `sessionController.cancel`，整个回合结束（队列里的下一句也丢弃） |
| 说"停" | 同 abort，并回一句"好，停了" |

## 安全

DSH 的审批策略可能是 never（需要审批的动作直接拒绝）。语音输入误识别代价高，所以设备来源的
回合额外加一道 `tools.guard`：

1. 命中危险工具（`pwsh` / `bash` / `terminal` / 写文件 / `edit` / `apply_patch` 等）时拦下，把"要做什么"交给
   Agent 念给用户听；
2. 用户说"确认" → 为该工具开 60 秒一次性窗口，并注入一条提示让 Agent 重试；
3. 用户说"取消" → 丢弃。

`guardedTools` 可以覆盖清单，`deviceConfirm: false` 可以整体关掉。

## 串口

串口是**管理口**，不是音频口：枚举端口（标出 VID 303A 的乐鑫设备）、抓 N 秒日志并识别
panic/watchdog/boot loop、透传固件控制台命令。打开 COM 口会让 ESP32 的 DTR/RTS 翻转，
等价于复位一次——这是 USB-Serial-JTAG 的硬件行为，工具说明里写明了。串口工具目前仅支持
Windows（`COMx` + Windows PowerShell）。

## 设备网络运维

设备连上之后所有网络配置都能从网关推下去，不用重烧固件、不用插 USB：

| 接口 | 作用 |
| --- | --- |
| `POST /device/net/wifi` `{ssid, pass}` | 下发 Wi-Fi，设备存下后重启 |
| `POST /device/net/gw` `{host, port}` | 覆盖网关地址（DSH 主机换机/换 IP） |
| `POST /device/net/portal` `{on}` | 开/关配网热点 |
| `POST /device/net/diag` | 让设备重新上报网络状态 |
| `POST /device/panel` `{show: false}` | 从浏览器关掉设备上的面板 |

默认作用在第一个在线设备，带 `"dev": "<设备 id>"` 指定设备。`GET /device/state` 里的
`devices[].net` / `diag` 是设备 `hello` / `diag` 上报的 SSID、IP、RSSI、网关，`hosts` 是本机所有 IPv4。

## 调试入口

- `runtime.log`：插件目录下，记录启动、监听、连接、错误。DSH 的 stdout 常常看不到。
- `GET /device/state`：设备数、绑定关系、语音栈状态。
- `GET /device/selftest`：合成一句再识别回来，不需要麦克风就能验证整条音频链路。

## 运维

| 事情 | 做法 |
| --- | --- |
| 改了代码要生效 | 重启 DSH，或者把入口复制成新文件名 + 换新 patch id |
| 入口模块格式 | 用 `.mjs`；`.js` 在路径挂载下可能被当 CJS，报 `Cannot use import statement outside a module` |
| 换成插件包安装 | 本机 profile 的 `dsh-plugin-aitoearn` 是 `github:` 依赖，离线时 pnpm 会卡在 `git ls-remote`，与 vox 无关 |
| 设备口被占 | `Get-NetTCPConnection -LocalPort 8098`；旧网关要先停 |
