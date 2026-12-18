# dsh-vox · DSH 语音终端

[English](README.md) | **中文**

> 让一颗 ESP32 语音芯片成为 [DeepSeek Harness](https://github.com/deepseek-ai) 的耳朵和嘴：按住说话、松手就答，还能用语音操控 DSH 的全部能力。

[![License: MIT](https://img.shields.io/badge/License-MIT-3b82f6.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.3.0--rc.3-111827.svg)](https://github.com/deepseek-ai)
[![Platform](https://img.shields.io/badge/device-ESP32--C3-16a34a.svg)](#硬件)

![设备三屏预览](docs/images/screens.png)

---

## 这是什么

`dsh-vox` 是一个 DeepSeek Harness 插件（Host 插件 + Web 客户端组件）。它把一台 ESP32 语音终端接进 DSH：

- **语音对话**：按住 OK 说话 → 设备把 16 kHz PCM 推到插件 → 插件调 DSH 内置语音识别 → 把文字交给当前会话的 Agent → 回答边生成边合成语音、边回传播放；
- **免提唤醒**：开启后设备持续上行，插件做能量分段并匹配唤醒词（`你好DSH` / `嗨DSH` / `你好大肥鱼` / `嗨大肥鱼`）；
- **面板操作**：设备屏幕上是 DSH 的菜单树——工作区、会话、后台任务、定时计划，全部可以按键进入；
- **DSH 全能力**：插件把 DSH 的工作区、会话、任务、定时计划、模型切换、串口、语音识别都暴露成工具，语音说一句就能调用；
- **图片下发**：任何会话里上传的图片会被压成黑白点阵推给设备显示（彩色受芯片内存限制未启用）；
- **主界面状态**：DSH 网页输入框下方常驻一行 `ESP32-C3 · 待命`，点开能看到工作区、会话、语音就绪状态。

## 架构

![架构图](docs/images/architecture.svg)

链路很短：

```
麦克风 → ES8311 → ESP32-C3 → WebSocket(8098) → dsh-vox 插件 → DSH Agent → TTS → WebSocket → 喇叭
```

插件本身不跑模型：语音识别、语音合成、对话都走 DSH 自己的服务；插件只负责协议、分段、状态机和设备 UI。

## 功能

| 功能 | 说明 |
|---|---|
| 按住说话 | OK 按下开始、松手结束；设备端自动重试控制帧，避免"发送失败" |
| 语音问答 | 识别 → 会话 → 流式回答 → 边生成边合成语音 |
| 免提唤醒 | 持续上行 + 能量分段 + 唤醒词匹配 |
| 设备面板 | 工作区 / 会话 / 后台任务 / 定时计划，6 行一屏，长按翻页 |
| 会话绑定 | 选中会话后设备就绑定过去，之后说话都进那个会话 |
| 图片显示 | 会话里上传的图片自动压成 120×90 黑白点阵下发 |
| 状态行 | 主界面输入框下显示芯片名、状态、最后活动时间 |
| 网络运维 | 在 `/device` 面板里换 Wi-Fi、改网关地址、开配网热点、拉设备诊断，不用重烧固件 |
| 语音工具 | `dsh_status`、`dsh_sessions`、`dsh_workspaces`、`dsh_jobs`、`dsh_schedules`、`dsh_model`、`device_say`、`device_serial` |

## 主界面状态行

![状态行](docs/images/status.png)

输入框下方一行，绿点表示芯片在线；点一下展开工作区、会话、语音就绪情况、免提开关和最近回执时间。每 2 秒刷新。

## 设备端

![设备面板](docs/images/device-panel.png)

- 240×320 ST7789 屏，深色主题与 DSH 欢迎页一致；
- 顶部是 DSH 鱼标 + 当前工作区；
- 中间是待机鲸鱼动画（112×63 画布，显示时 2 倍放大）；
- 长按 UP 打开面板，OK 进入/选择，长按 OK 返回/关闭；
- 底部提示：`按住 OK 说话 · 长按 UP 面板`。

## 快速开始

### 1. 准备

- 一台 ESP32-C3 语音终端（本项目固件为专用固件，未开源，见下文「关于固件」）；
- 一个可用的 DeepSeek Harness 安装；
- 设备与 DSH 主机在同一局域网。

### 2. 安装插件

把本仓库放到本机任意目录，然后在 DSH 的 **设置 → 插件** 里安装这个本地 bundle（它带有 `cordis.patch.yml` 和 `dsh.bundle` 声明），或者用插件管理器安装该目录。

也可以不克隆，直接从 release 安装：

```bash
# 跟随 main 最新提交
dsh plugin add github:WmjXiaoJun/dsh-vox

# 或者用 release 附件里的打包文件（版本固定）
dsh plugin add https://github.com/WmjXiaoJun/dsh-vox/releases/download/v0.11.0/dsh-vox-0.11.0.tgz
```

本插件**尚未发布到 npm registry**，请用上面两种形式之一（两者底层都走 pnpm，在 profile 里直接 `pnpm add <spec>` 效果相同）。

安装后在插件列表里会看到 **dsh-vox**，同时 DSH 网页输入框下方会出现状态行。

### 3. 配置

插件默认在 `0.0.0.0:8098` 起设备网关（DSH 自带的 web 服务只绑 `127.0.0.1`，设备连不进来，所以单独起一个）。

最少需要确认：

```yaml
path: /device/ws        # 设备 WS 路径
devicePort: 8098        # 设备网关端口
token: ''               # 可选：设备共享密钥（共用局域网建议设置）
language: zh            # zh | en：en 把设备菜单、提示、播报和浏览器状态切到英文
voice:
  mode: builtin         # 用 DSH 自带的 STT / TTS
handsFree: true         # 免提
wakeWords:
  - 你好DSH
  - 嗨DSH
# 浏览器跨源/WS Origin 白名单；空 = 只允许 loopback 和同主机名
allowOrigins: []
# /device/play 的 WAV 目录；空 = 关闭该接口
demoDir: ''
# 附件自动转图；需要 tools/send_image.py
imageForward: false
```

把 `language` 设为 `en` 后，网关自己的语音界面会切成英文：设备面板的标题/提示、播报回话与快捷指令、会话标题前缀（Voice Terminal），以及浏览器里的状态行和 `/device` 设备页。默认唤醒词变为 "hey DSH" / "hi DSH"（以及 "hey DeepSeek"），应答变为 "I'm here."；快捷指令也支持 stop、new chat、status、replay、switch to session 2、switch to Cesium 等英文说法。保持 `language: zh` 就是中文默认。

### 4. 连接设备

设备固件里把网关地址配成：

```
ws://<DSH 主机局域网 IP>:8098/device/ws?dev=<设备名>
```

连上后 DSH 主界面状态行变绿，设备进入待命，鲸鱼开始跳。

## 网络运维

浏览器打开 `http://<主机>:8098/device`（网关自带的状态页）。除了设备列表，页面上还显示设备的
SSID、IP、信号强度和它正指向的网关，以及本机所有可用的 IPv4 地址。两组表单直接把配置推给在线设备：

- **换 Wi-Fi** — `POST /device/net/wifi` `{ssid, pass}`，设备存下后自动重启；
- **换网关** — `POST /device/net/gw` `{host, port}`，DSH 主机换机器/换 IP 时用；
- **配网热点** — `POST /device/net/portal` `{on}`，开/关设备的配网 AP；
- **诊断** — `POST /device/net/diag`，让设备重新上报一次网络状态。

四个接口默认作用在第一个在线设备上，带 `"dev": "<设备 id>"` 可以指定设备。页面上的
`POST /device/panel` 传 `{show: false}` 还能从浏览器直接关掉设备上的面板。

## 按键

| 操作 | 行为 |
|---|---|
| 按住 OK | 说话；松手后识别、回答、播报 |
| 长按 UP | 打开面板（工作区 / 会话 / 任务 / 计划） |
| 面板内 UP/DOWN 短按 | 移动选择 |
| 面板内 UP/DOWN 长按 | 上一屏 / 下一页 |
| 面板内 OK 短按 | 进入选中的项 |
| 面板内长按 OK | 返回上一级 / 关闭面板 |
| 图片显示时按 OK | 关闭图片，回到鲸鱼 |

## 语音能力

语音识别和合成使用 DSH 内置服务（`speechToText` / `textToSpeech`，需要 DSH ≥ 0.3.0-rc.3 并启用语音包）。
没有 `textToSpeech` 时回合仍会执行、设备仍能收到流式文本，但不会有声音。插件只负责：

- 16 kHz、16 位、单声道 PCM 收流；
- 说话人松手后判定一句话结束；
- 把识别文本交给绑定的会话；
- 把回答按句子切分、逐句合成、按顺序回传设备；
- 下行 PCM 按 **≤4 KB 一帧**发送——整段音频一帧打过去会撑爆固件的接收缓冲，每次重连还漏一块堆；
- 播报时按 OK 可以打断。

## 关于图片

设备端内存只有十几 KB 可用，所以：

- 图片会压成 **120×90 1-bit 黑白点阵**（1350 字节）下发；
- 显示时放大 2 倍，约 224×126；
- 插件会拒绝在设备忙（说话/思考/录音）时推图，避免和 TTS 音频抢通道；
- **彩色未启用**：彩色画布要多 7 KB，会把语音上行挤断（实测：彩色时采集堆剩 9.9 KB，音频断流；灰度时 26.8 KB，正常）。

附件自动转图默认关闭（`imageForward: false`），因为它依赖 `tools/send_image.py`——这个脚本不在本仓库/本包里。
可以直接 `POST /device/image` 显式推图，或者把转换脚本补上再打开该选项。

## 协议（设备 ↔ 插件）

文本帧 JSON：

| `t` | 方向 | 说明 |
|---|---|---|
| `hello` | 插件→设备 | 连接确认、能力、当前绑定；设备上报的 `hello` 可带 `ssid` / `ip` / `rssi` / `gw` / `port` |
| `state` | 插件→设备 | idle / listening / thinking / speaking / error |
| `listen` | 设备→插件 | 开始录音 |
| `eou` | 设备→插件 | 说完了 |
| `tts` | 插件→设备 | 后面跟二进制 PCM 音频 |
| `menu` / `pick` | 双向 | 面板列表与选择 |
| `workspace` | 插件→设备 | 当前工作区 |
| `hf` | 双向 | 免提开关 |
| `image` | 插件→设备 | 分块图片像素 |
| `wifi` | 插件→设备 | 新的 Wi-Fi 账号密码，设备存下后重启 |
| `gw` | 插件→设备 | 覆盖网关地址 `host` / `port` |
| `portal` | 插件→设备 | 开（`on: true`）/ 关配网热点 |
| `diag` / `diag` | 双向 | 插件索取网络状态 / 设备上报（字段同 `hello`） |
| `ack` | 设备→插件 | 回执（如 image 已显示） |

二进制帧：设备→插件为 PCM 上行，插件→设备为 TTS 音频或图片分块。

## 安全与隐私

- 语音数据只在本地局域网内传输，插件不向第三方发送音频；
- 识别与合成使用你本机配置的 DSH 语音服务；
- 可设置 `token`，设备连接时校验；共用局域网建议一定要设。设了 token 后打开面板用
  `http://<主机>:8098/device?token=<token>`（主界面状态行走白名单 Origin，不需要带 token）；
- HTTP CORS / WS Origin 只放行 loopback 或同主机名（反向代理用 `allowOrigins` 加白名单）；
  所有写操作要求 `application/json`；
- `/device/play` 默认关闭，只有配置了 `demoDir` 才允许播放该目录下的 WAV；
- 插件会读取 DSH 的工作区、会话、任务、模型信息用于语音播报，不会上传。

## 常见问题

**设备连不上？**
确认 `devicePort` 没被占用、防火墙放行 8098、设备与主机同网段；DSH 的 3080 只绑本机，不能给设备用。

**面板一直"读取中"？**
旧固件在发送锁被占时会静默丢帧；插件侧会对 180 秒无数据的连接做健康检查，设备侧已加重试。

**说话没反应？**
看主界面状态行是否显示"在听/思考中"。展开详情如果显示「播报未就绪」，说明宿主没有
`textToSpeech` 服务——回合仍会执行、文本仍会下发，但没有声音。TTS 需要 DSH ≥ 0.3.0-rc.3 并启用语音包。

**能显示彩色吗？**
不能，见「关于图片」；这是芯片内存的硬约束。

**换 Wi-Fi 或换主机了怎么办？**
打开 `http://<主机>:8098/device`，用页面上的「下发 Wi-Fi」和「下发网关」，不用重烧、不用插线。

## 关于固件

本仓库只包含 DSH 插件。设备固件（ESP-IDF 5.5、LVGL 9、ST7789、ES8311）**暂不开源**；插件通过公开的 WebSocket 协议与固件通信，协议见上文，任何人都可以按协议实现自己的设备端。

## 目录

```
.
├── vox40.mjs            # 插件 Host 入口（协议、面板、工具、路由）
├── client.js            # Web 客户端：主界面状态行
├── lib/                 # 语音、控制、工作区、串口、唤醒等模块
├── lib/dashboard.html   # /device 设备面板页
├── locale/              # 中英文案
├── test/                # node:test 回归测试（`npm test`）
├── docs/DETAIL.md       # 插件详情页文档
└── cordis.patch.yml     # bundle 声明
```

## 开发

```bash
npm test          # node:test 回归测试（audio / wake / intent / control / ws）
```

测试只覆盖纯函数，不需要 DSH 或设备。

## License

MIT
