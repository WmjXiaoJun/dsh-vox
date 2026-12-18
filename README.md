# dsh-vox · Voice Terminal for DeepSeek Harness

> Turn an ESP32 voice chip into the ears and mouth of [DeepSeek Harness](https://github.com/deepseek-ai): hold to talk, release to hear the answer — and control everything DSH can do with your voice.

**English** | [中文](README.zh.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-3b82f6.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.3.0--rc.3-111827.svg)](https://github.com/deepseek-ai)
[![Platform](https://img.shields.io/badge/device-ESP32--C3-16a34a.svg)](#hardware)

![Device preview](docs/images/screens.png)

---

## What it is

`dsh-vox` is a DeepSeek Harness plugin (host plugin + web client widget). It connects an ESP32 voice terminal to DSH:

- **Voice conversation** — hold OK to talk; the device streams 16 kHz PCM to the plugin, the plugin runs DSH's speech-to-text, sends the text to the bound session's agent, and streams the reply back as synthesized speech while it is still being generated.
- **Hands-free wake words** — when enabled the device streams continuously; the plugin segments audio by energy and matches wake words (`你好DSH`, `嗨DSH`, `你好大肥鱼`, `嗨大肥鱼`).
- **On-device menu** — workspaces, sessions, background jobs and scheduled plans are all reachable from the device screen.
- **Full DSH control** — the plugin exposes workspaces, sessions, jobs, schedules, model switching, serial console and speech as tools, so a sentence can drive them.
- **Image push** — images uploaded in any session are compressed to a 1-bit bitmap and shown on the device (color is disabled due to chip memory).
- **Status line** — a persistent `ESP32-C3 · idle` row under the DSH composer; click it for workspace, session, speech readiness and the last acknowledgement.

## Architecture

![Architecture](docs/images/architecture.svg)

The path is short:

```
microphone → ES8311 → ESP32-C3 → WebSocket (8098) → dsh-vox plugin → DSH agent → TTS → WebSocket → speaker
```

The plugin runs no models of its own: recognition, synthesis and conversation all use DSH services. The plugin owns the protocol, segmentation, state machine and device UI.

## Features

| Feature | Description |
|---|---|
| Push-to-talk | OK down starts capture, release ends it; the firmware retries control frames to avoid "send failed" |
| Voice Q&A | Recognition → session → streaming reply → sentence-by-sentence speech |
| Hands-free | Continuous uplink with energy segmentation and wake-word matching |
| Device menu | Workspaces / sessions / jobs / schedules, six rows per page, long-press to page |
| Session binding | Picking a session binds the device to it; later speech goes there |
| Image display | Session images are compressed to a 120×90 1-bit bitmap and pushed |
| Status line | Chip name, state and last-activity time under the composer |
| Network ops | Change Wi-Fi, move the gateway address, open the provisioning hotspot and pull device diagnostics from the `/device` page — no reflash |
| Voice tools | `dsh_status`, `dsh_sessions`, `dsh_workspaces`, `dsh_jobs`, `dsh_schedules`, `dsh_model`, `device_say`, `device_serial` |

## Status line

![Status line](docs/images/status.png)

One row under the composer. A green dot means the chip is online. Click it to expand the workspace, session, speech readiness, hands-free state and the last acknowledgement time. Refreshes every 2 seconds.

## Device

![Device panel](docs/images/device-panel.png)

- 240×320 ST7789 display, dark theme matching the DSH welcome screen;
- DSH fish logo and the current workspace at the top;
- The idle breaching-whale animation (112×63 canvas, scaled 2× when displayed);
- Long-press UP opens the menu; OK enters/selects; long-press OK goes back/closes;
- Bottom hint: `hold OK to talk · long-press UP for menu`.

## Quick start

### 1. Requirements

- An ESP32-C3 voice terminal (the reference firmware is proprietary and not part of this repository — see *About the firmware*);
- A working DeepSeek Harness installation;
- Device and DSH host on the same LAN.

### 2. Install the plugin

Place this repository anywhere on the host, then install it as a local bundle from **Settings → Plugins** in DSH (it ships `cordis.patch.yml` and a `dsh.bundle` manifest), or install the directory with the plugin manager.

Or install without cloning, straight from the release:

```bash
# latest commit on main
dsh plugin add github:WmjXiaoJun/dsh-vox

# or the packaged tarball attached to the release
dsh plugin add https://github.com/WmjXiaoJun/dsh-vox/releases/download/v0.11.0/dsh-vox-0.11.0.tgz
```

The plugin is not published to the npm registry yet — use one of the two forms above (both resolve through pnpm, so a plain `pnpm add <spec>` in the profile works too).

After installation you will see **dsh-vox** in the plugin list and the status line under the DSH composer.

### 3. Configure

By default the plugin starts a device gateway on `0.0.0.0:8098` (DSH's own web server binds `127.0.0.1` only, so devices cannot reach it — hence the separate gateway).

Minimum configuration:

```yaml
path: /device/ws        # device WebSocket path
devicePort: 8098        # device gateway port
token: ''               # optional shared secret (recommended on a shared LAN)
language: zh            # zh | en — en switches device menus, prompts, replies and the browser status to English
voice:
  mode: builtin         # use DSH's built-in STT / TTS
handsFree: true
wakeWords:
  - 你好DSH
  - 嗨DSH
# browser CORS/WS origin allowlist; empty = loopback + the same host only
allowOrigins: []
# /device/play WAV directory; empty = endpoint disabled
demoDir: ''
# attachment -> device image forwarding; needs tools/send_image.py
imageForward: false
```

With `language: en` the gateway's own voice UI is English: device panel titles/hints, spoken replies and quick commands, the session title prefix ("Voice Terminal"), and the status line / `/device` page in the browser. Default wake words become `hey DSH` / `hi DSH` (and "hey DeepSeek"), the wake reply becomes "I'm here.", and the fast commands include stop, new chat, status, replay, "switch to session 2" and "switch to Cesium". Leave `language: zh` for the Chinese defaults.

### 4. Connect the device

Point the device gateway at the host:

```
ws://<host LAN IP>:8098/device/ws?dev=<device name>
```

Once connected the status line turns green and the device idles with the whale animation.

## Network ops

Open `http://<host>:8098/device` (the status page the gateway serves). Besides the device list it shows
the device's SSID, IP, RSSI and the gateway it is pointed at, plus every local IPv4 the device could use.
Two forms push configuration straight to the online device:

- **Wi-Fi** — `POST /device/net/wifi` `{ssid, pass}`; the device stores it and reboots;
- **Gateway** — `POST /device/net/gw` `{host, port}`; use it when the DSH host moves;
- **Provisioning hotspot** — `POST /device/net/portal` `{on}` opens/closes the config AP;
- **Diagnostics** — `POST /device/net/diag` asks the device to report its network state again.

All four act on the first online device; add `"dev": "<device id>"` to target a specific one. The page
also offers `POST /device/panel` with `{show: false}` to close the on-device menu from the browser.

## Controls

| Action | Behavior |
|---|---|
| Hold OK | Talk; release to recognize, answer and speak |
| Long-press UP | Open the menu (workspaces / sessions / jobs / schedules) |
| Menu UP/DOWN short | Move selection |
| Menu UP/DOWN long | Previous / next page |
| Menu OK short | Enter the selected item |
| Menu long-press OK | Go back / close the menu |
| OK while an image is shown | Dismiss the image and return to the whale |

## Speech

Recognition and synthesis use DSH's built-in `speechToText` / `textToSpeech` services (DSH ≥ 0.3.0-rc.3 with
the speech bundles enabled). Without `textToSpeech` the turn still runs and the device receives the
streamed text, but nothing is spoken. The plugin only:

- receives 16 kHz, 16-bit, mono PCM;
- decides when an utterance ends on release;
- passes the transcript to the bound session;
- splits the reply into sentences, synthesizes each and streams them in order;
- frames downlink PCM at ≤4 KB per WebSocket message — the firmware's receive buffer overflows (and
  leaks heap on every reconnect) if a whole utterance arrives as one frame;
- lets OK interrupt playback.

## About images

The device has only a few tens of KB of free RAM, so:

- images are compressed to a **120×90 1-bit bitmap** (1350 bytes) and pushed as chunks;
- displayed at 2× scale, about 224×126;
- the plugin refuses to push images while the device is busy (listening/thinking/speaking) to avoid competing with TTS audio;
- **color is disabled**: an RGB565 canvas costs 7 KB more and starves the audio uplink (measured: 9.9 KB free heap and the uplink dies with color; 26.8 KB free heap and 324,800 bytes uploaded with grayscale).

Automatic forwarding of attachments is off by default (`imageForward: false`) because it needs
`tools/send_image.py`, which is not part of this repository/packaged tarball. Push an image explicitly
with `POST /device/image` (JSON body, `content-type: application/json`) or add the converter and enable
the option.

## Protocol (device ↔ plugin)

Text frames are JSON:

| `t` | Direction | Meaning |
|---|---|---|
| `hello` | plugin → device | connection confirmation, capabilities, binding; the device's `hello` may carry `ssid` / `ip` / `rssi` / `gw` / `port` |
| `state` | plugin → device | idle / listening / thinking / speaking / error |
| `listen` | device → plugin | start recording |
| `eou` | device → plugin | end of utterance |
| `tts` | plugin → device | followed by binary PCM |
| `menu` / `pick` | both | menu list and selection |
| `workspace` | plugin → device | current workspace |
| `hf` | both | hands-free toggle |
| `image` | plugin → device | chunked image pixels |
| `wifi` | plugin → device | new Wi-Fi credentials; the device stores them and reboots |
| `gw` | plugin → device | gateway `host` / `port` override |
| `portal` | plugin → device | open (`on: true`) or close the provisioning hotspot |
| `diag` / `diag` | both | ask for network state / the device's report (same fields as `hello`) |
| `ack` | device → plugin | acknowledgement (e.g. image shown) |

Binary frames carry PCM uplink from the device and TTS audio or image chunks downlink.

## Security and privacy

- Audio stays on the local LAN; the plugin sends it to no third party;
- recognition and synthesis use the DSH speech services configured on your host;
- an optional `token` authenticates devices — set one on any shared LAN; with a token, open the panel at
  `http://<host>:8098/device?token=<token>` (the composer status line keeps working through the allowed origin);
- HTTP CORS and WebSocket upgrades only accept loopback or the same host name (`allowOrigins` for a
  reverse-proxied DSH); mutating HTTP calls require `application/json`;
- `/device/play` is disabled unless `demoDir` points at a directory of test WAVs;
- the plugin reads workspaces, sessions, jobs and model information only to speak them back, and never uploads it.

## FAQ

**The device cannot connect.**
Check that `devicePort` is free, the firewall allows 8098, and both hosts are on the same subnet. DSH's own 3080 binds localhost and cannot serve devices.

**The menu sticks on "loading".**
Older firmware silently dropped frames while the send lock was held. The plugin health-checks connections idle for 180 seconds, and the firmware now retries control frames.

**Speaking does nothing.**
Check the status line: it should show listening/thinking. If the details row says `播报未就绪` (TTS not ready),
the host has no `textToSpeech` service; the turn still streams text but cannot speak. TTS needs DSH ≥ 0.3.0-rc.3
with the speech bundles enabled.

**Can it show color?**
No — see *About images*. This is a hard memory constraint of the chip.

**How do I move it to another Wi-Fi or another host?**
Open `http://<host>:8098/device` and use the Wi-Fi / gateway forms — see *Network ops*. No reflash, no
USB cable.

## About the firmware

This repository contains the DSH plugin only. The device firmware (ESP-IDF 5.5, LVGL 9, ST7789, ES8311) is proprietary and not open source. The plugin talks to the firmware over the public WebSocket protocol above, so anyone can implement their own device side.

## Layout

```
.
├── vox40.mjs            # host entry (protocol, menu, tools, routes)
├── client.js            # web client: status line
├── lib/                 # speech, control, workspaces, serial, wake modules
├── lib/dashboard.html   # /device status page
├── locale/              # zh / en strings
├── test/                # node:test regression suite (`npm test`)
├── docs/DETAIL.md       # plugin detail document
└── cordis.patch.yml     # bundle manifest
```

## Development

```bash
npm test          # node:test regression suite (audio / wake / intent / control / ws)
```

The tests are pure functions only — no DSH or device required.

## License

MIT
