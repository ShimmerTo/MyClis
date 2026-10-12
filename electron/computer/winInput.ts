import { clipboard } from 'electron'
import { execFile } from 'child_process'
import type { ComputerActionParams, ComputerWindowInfo } from './types'

/** 运行 PowerShell 脚本并返回输出字符串 */
function execPowerShell(script: string, timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`PowerShell 执行失败: ${stderr.trim() || error.message}`))
          return
        }
        resolve(stdout.trim())
      }
    )

    child.on('error', (err) => {
      reject(new Error(`无法启动 powershell.exe: ${err.message}`))
    })
  })
}

/** 常用 Win32 鼠标与键盘事件常数定义 */
const WIN32_INPUT_TYPES = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public class Win32Input {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, int dwExtraInfo);

    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;

    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const byte VK_CONTROL = 0x11;
    public const byte VK_V = 0x56;
}
"@
`

/**
 * 移动鼠标到指定屏幕物理坐标
 */
export async function mouseMove(x: number, y: number): Promise<void> {
  const script = `
${WIN32_INPUT_TYPES}
[Win32Input]::SetCursorPos(${Math.round(x)}, ${Math.round(y)})
`
  await execPowerShell(script)
}

/**
 * 模拟鼠标点击（左键、右键或中键，支持双击）
 */
export async function mouseClick(
  x?: number,
  y?: number,
  button: 'left' | 'right' | 'middle' = 'left',
  doubleClick = false
): Promise<void> {
  const moveCode =
    x !== undefined && y !== undefined
      ? `[Win32Input]::SetCursorPos(${Math.round(x)}, ${Math.round(y)})`
      : ''

  let downFlag = '[Win32Input]::MOUSEEVENTF_LEFTDOWN'
  let upFlag = '[Win32Input]::MOUSEEVENTF_LEFTUP'
  if (button === 'right') {
    downFlag = '[Win32Input]::MOUSEEVENTF_RIGHTDOWN'
    upFlag = '[Win32Input]::MOUSEEVENTF_RIGHTUP'
  } else if (button === 'middle') {
    downFlag = '[Win32Input]::MOUSEEVENTF_MIDDLEDOWN'
    upFlag = '[Win32Input]::MOUSEEVENTF_MIDDLEUP'
  }

  const clickBlock = `
[Win32Input]::mouse_event(${downFlag}, 0, 0, 0, 0)
Start-Sleep -Milliseconds 20
[Win32Input]::mouse_event(${upFlag}, 0, 0, 0, 0)
`

  const doubleClickBlock = doubleClick
    ? `
Start-Sleep -Milliseconds 60
${clickBlock}
`
    : ''

  const script = `
${WIN32_INPUT_TYPES}
${moveCode}
${clickBlock}
${doubleClickBlock}
`
  await execPowerShell(script)
}

/**
 * 鼠标拖拽动作：从 start 拖到 end
 */
export async function mouseDrag(
  startX: number,
  startY: number,
  endX: number,
  endY: number
): Promise<void> {
  const script = `
${WIN32_INPUT_TYPES}
[Win32Input]::SetCursorPos(${Math.round(startX)}, ${Math.round(startY)})
Start-Sleep -Milliseconds 40
[Win32Input]::mouse_event([Win32Input]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
Start-Sleep -Milliseconds 60
[Win32Input]::SetCursorPos(${Math.round(endX)}, ${Math.round(endY)})
Start-Sleep -Milliseconds 60
[Win32Input]::mouse_event([Win32Input]::MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
`
  await execPowerShell(script)
}

/**
 * 鼠标滚轮滚动
 */
export async function mouseScroll(delta: number): Promise<void> {
  const amount = Math.round(delta)
  const script = `
${WIN32_INPUT_TYPES}
[Win32Input]::mouse_event([Win32Input]::MOUSEEVENTF_WHEEL, 0, 0, [uint32]${amount}, 0)
`
  await execPowerShell(script)
}

/**
 * 文本输入：支持长文本剪贴板加速与普通击键
 */
export async function typeText(text: string, useClipboard = true): Promise<void> {
  if (!text) return

  // 针对长文本、含有中文或特殊符号的内容，走剪贴板+Ctrl+V粘贴注入，极致稳定
  if (useClipboard || text.length > 5 || /[\u4e00-\u9fa5\r\n\t]/.test(text)) {
    clipboard.writeText(text)
    const pasteScript = `
${WIN32_INPUT_TYPES}
[Win32Input]::keybd_event([Win32Input]::VK_CONTROL, 0, 0, 0)
Start-Sleep -Milliseconds 15
[Win32Input]::keybd_event([Win32Input]::VK_V, 0, 0, 0)
Start-Sleep -Milliseconds 15
[Win32Input]::keybd_event([Win32Input]::VK_V, 0, [Win32Input]::KEYEVENTF_KEYUP, 0)
[Win32Input]::keybd_event([Win32Input]::VK_CONTROL, 0, [Win32Input]::KEYEVENTF_KEYUP, 0)
`
    await execPowerShell(pasteScript)
    return
  }

  // 纯简短英文字符走 SendKeys
  // 转义 SendKeys 特殊字符：+ ^ % ~ ( ) { } [ ]
  const escaped = text.replace(/([+^%~(){}[\]])/g, '{$1}')
  const script = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${escaped.replace(/'/g, "''")}')
`
  await execPowerShell(script)
}

/** 按键名称到 SendKeys 语法的映射表 */
const KEY_MAP: Record<string, string> = {
  enter: '{ENTER}',
  return: '{ENTER}',
  escape: '{ESC}',
  esc: '{ESC}',
  tab: '{TAB}',
  backspace: '{BACKSPACE}',
  delete: '{DELETE}',
  del: '{DELETE}',
  up: '{UP}',
  down: '{DOWN}',
  left: '{LEFT}',
  right: '{RIGHT}',
  home: '{HOME}',
  end: '{END}',
  pageup: '{PGUP}',
  pagedown: '{PGDN}',
  space: ' '
}

/**
 * 模拟按下按键与组合快捷键
 */
export async function pressKey(
  key: string,
  modifiers: ('Control' | 'Shift' | 'Alt' | 'Meta' | 'Win')[] = []
): Promise<void> {
  let combo = ''
  if (modifiers.includes('Control')) combo += '^'
  if (modifiers.includes('Shift')) combo += '+'
  if (modifiers.includes('Alt')) combo += '%'

  const keyLower = key.toLowerCase()
  const mapped = KEY_MAP[keyLower] ?? (key.length === 1 ? key : `{${key.toUpperCase()}}`)
  combo += mapped

  const script = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${combo.replace(/'/g, "''")}')
`
  await execPowerShell(script)
}

/**
 * 查找并置顶激活目标窗口
 */
export async function focusWindow(titleOrExe: string): Promise<boolean> {
  const escaped = titleOrExe.replace(/'/g, "''")
  const script = `
${WIN32_INPUT_TYPES}
$proc = Get-Process | Where-Object {
    ($_.MainWindowTitle -and $_.MainWindowTitle -like '*${escaped}*') -or
    ($_.ProcessName -like '*${escaped}*')
} | Select-Object -First 1

if ($proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) {
    [Win32Input]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null
    Write-Output "OK"
} else {
    Write-Output "NOT_FOUND"
}
`
  const result = await execPowerShell(script)
  return result.includes('OK')
}

/**
 * 枚举桌面当前所有可见窗口
 */
export async function listWindows(): Promise<ComputerWindowInfo[]> {
  const script = `
Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowHandle -ne [IntPtr]::Zero } |
ForEach-Object {
    [PSCustomObject]@{
        handle = $_.MainWindowHandle.ToString()
        title = $_.MainWindowTitle
        processId = $_.Id
        processName = $_.ProcessName
    }
} | ConvertTo-Json -Compress
`
  const output = await execPowerShell(script)
  if (!output) return []
  try {
    const parsed: unknown = JSON.parse(output)
    if (Array.isArray(parsed)) {
      return parsed.map((item: Record<string, unknown>) => ({
        handle: String(item.handle ?? ''),
        title: String(item.title ?? ''),
        processId: Number(item.processId ?? 0),
        processName: String(item.processName ?? '')
      }))
    }
    if (parsed && typeof parsed === 'object') {
      const item = parsed as Record<string, unknown>
      return [
        {
          handle: String(item.handle ?? ''),
          title: String(item.title ?? ''),
          processId: Number(item.processId ?? 0),
          processName: String(item.processName ?? '')
        }
      ]
    }
    return []
  } catch {
    return []
  }
}
