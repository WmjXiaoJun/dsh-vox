// 串口管理口：设备在 COM 上，但音频不走串口。
//
// 用途只有三个：找得到设备、看得见日志、能透传固件控制台。
// 注意：打开 COM 口会让 ESP32 的 DTR/RTS 翻转，等价于复位一次——这是 USB-Serial-JTAG
// 的硬件行为，不是 bug，工具说明里必须写清楚。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const busy = new Set()

// 这台机器上只有 Windows PowerShell 5.1（没有 pwsh 7），而 DSH 进程的 PATH 里不一定有它。
// 所以按绝对路径找，找不到再退回 PATH。
export function shellExe() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const candidates = [
    process.env.VOX_POWERSHELL,
    join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ]
  for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate
  return 'powershell.exe'
}

function assertWindows() {
  if (process.platform !== 'win32') {
    throw new Error('串口管理目前只支持 Windows（COMx + Windows PowerShell）；当前平台: ' + process.platform)
  }
}

function psRun(script, timeoutMs = 15000) {
  // -EncodedCommand 传 UTF-16LE base64，绕开所有引号/换行转义问题。
  const prologue = "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; "
  const encoded = Buffer.from(prologue + script, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    const child = spawn(shellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true,
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      reject(new Error('串口操作超时（' + Math.round(timeoutMs / 1000) + ' 秒）'))
    }, timeoutMs)
    child.stdout.on('data', (d) => { out += d.toString('utf8') })
    child.stderr.on('data', (d) => { err += d.toString('utf8') })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) reject(new Error((err || out || 'pwsh 退出 ' + code).trim().slice(0, 500)))
      else resolve(out)
    })
  })
}

/** 枚举串口，标出大概率是 ESP32 的那些（VID 303A = 乐鑫）。 */
export async function listPorts() {
  assertWindows()
  const script = `
$rows = @()
foreach ($p in [System.IO.Ports.SerialPort]::GetPortNames()) {
  $dev = Get-CimInstance Win32_PnPEntity -ErrorAction SilentlyContinue | Where-Object { $_.Name -match [regex]::Escape("($p)") } | Select-Object -First 1
  $vid = $null; $pid2 = $null
  if ($dev -and $dev.DeviceID -match 'VID_([0-9A-Fa-f]{4})') { $vid = $matches[1].ToUpper() }
  if ($dev -and $dev.DeviceID -match 'PID_([0-9A-Fa-f]{4})') { $pid2 = $matches[1].ToUpper() }
  $rows += [pscustomobject]@{ port = $p; name = if ($dev) { $dev.Name } else { "" }; vid = $vid; pid = $pid2; esp = ($vid -eq '303A' -or $vid -eq '10C4' -or $vid -eq '1A86') }
}
$rows | ConvertTo-Json -Compress
`
  const out = await psRun(script, 20000)
  const text = out.trim()
  if (!text) return []
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

/**
 * 打开串口做一件事：可选先写一条命令，然后读 seconds 秒，返回原始输出。
 * 同一端口不允许并发打开（Windows 会直接报拒绝访问）。
 */
export async function withPort(port, seconds, command, baud = 115200) {
  assertWindows()
  if (!/^COM\d+$/i.test(String(port || ''))) throw new Error('端口名必须是 COMx，收到: ' + port)
  if (busy.has(port)) throw new Error(port + ' 正被另一个操作占用')
  busy.add(port)
  const wait = Math.max(1, Math.min(30, Number(seconds) || 3))
  // 命令走 base64 传给 PowerShell：命令文本不再拼进双引号字符串，$()/反引号不会被展开。
  const encoded = command ? Buffer.from(String(command), 'utf8').toString('base64') : ''
  const writeLine = encoded
    ? `$cmdB64 = '${encoded}'; $cmd = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($cmdB64)); $sp.Write($cmd + "\`r\`n")`
    : ''
  const script = `
$sp = New-Object System.IO.Ports.SerialPort('${port}', ${baud}, 'None', 8, 'One')
$sp.Encoding = [System.Text.Encoding]::UTF8
$sp.ReadTimeout = 500
$sp.Open()
Start-Sleep -Milliseconds 200
$sp.DiscardInBuffer()
${writeLine}
$sb = New-Object System.Text.StringBuilder
$deadline = (Get-Date).AddSeconds(${wait})
while ((Get-Date) -lt $deadline) {
  try { [void]$sb.Append($sp.ReadExisting()) } catch {}
  Start-Sleep -Milliseconds 100
}
$sp.Close()
[Console]::Out.Write($sb.ToString())
`
  try {
    return await psRun(script, (wait + 12) * 1000)
  } finally {
    busy.delete(port)
  }
}

/** 日志摘要：把一整段 ESP-IDF 日志压成"有没有炸"的结论。 */
export function summarizeLog(text) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean)
  const hit = (re) => lines.filter((l) => re.test(l)).slice(0, 5)
  const panics = hit(/Guru Meditation|panic'ed|assert failed|abort\(\) was called/i)
  const watchdog = hit(/task_wdt|watchdog got triggered|WDT reset/i)
  const bootLoop = hit(/rst:0x|boot: Loaded app|Rebooting/i)
  const errors = hit(/\bE \(\d+\)/).slice(0, 8)
  return {
    lines: lines.length,
    panic: panics,
    watchdog,
    boot: bootLoop.slice(0, 3),
    errors,
    verdict: panics.length ? 'panic' : watchdog.length ? 'watchdog' : errors.length ? 'errors' : 'clean',
    tail: lines.slice(-25).join('\n'),
  }
}
