import { BrowserWindow, screen } from 'electron'

let hudWindow: BrowserWindow | null = null
let hideTimer: ReturnType<typeof setTimeout> | undefined

/** 生成底端悬浮 HUD 的 HTML 字符串 */
function buildHudHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<title>AI 电脑操控提示</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Microsoft YaHei', sans-serif;
  }
  .hud-capsule {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    height: 100%;
    padding: 0 16px;
    background: rgba(18, 20, 26, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.18);
    border-radius: 26px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55), 0 0 15px rgba(56, 189, 248, 0.2);
    color: #f1f5f9;
  }
  .hud-left {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #10b981;
    box-shadow: 0 0 8px #10b981;
    animation: pulse 1.4s ease-in-out infinite;
  }
  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.85); }
  }
  .label {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.5px;
    color: #38bdf8;
  }
  .divider {
    width: 1px;
    height: 14px;
    background: rgba(255, 255, 255, 0.2);
    margin: 0 4px;
  }
  .action-text {
    font-size: 13px;
    color: #ffffff;
    max-width: 250px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .hud-right {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
  }
  .hint-key {
    font-size: 11px;
    color: #94a3b8;
  }
  .stop-btn {
    padding: 4px 12px;
    border: none;
    border-radius: 14px;
    background: #ef4444;
    color: #ffffff;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 2px 6px rgba(239, 68, 68, 0.4);
    transition: background 0.15s ease, transform 0.1s ease;
  }
  .stop-btn:hover {
    background: #dc2626;
  }
  .stop-btn:active {
    transform: scale(0.96);
  }
</style>
</head>
<body>
<div class="hud-capsule">
  <div class="hud-left">
    <div class="dot" id="hud-dot"></div>
    <span class="label">AI操控中</span>
    <div class="divider"></div>
    <span class="action-text" id="action-content">准备执行...</span>
  </div>
  <div class="hud-right">
    <span class="hint-key">左上角(0,0) 或 Ctrl+Alt+Q</span>
    <button class="stop-btn" onclick="window.location.href='myclis-computer://stop'">停止控制</button>
  </div>
</div>
</body>
</html>`
}

/** 确保悬浮提示窗口已创建并正确定位在屏幕居中底部 */
function ensureHudWindow(onStop: () => void): BrowserWindow {
  if (hudWindow && !hudWindow.isDestroyed()) {
    return hudWindow
  }

  const primaryDisplay = screen.getPrimaryDisplay()
  const bounds = primaryDisplay.bounds

  const width = 560
  const height = 52
  // 水平居中，垂直距离屏幕底部约 42px（避开 Windows 任务栏）
  const x = Math.round(bounds.x + (bounds.width - width) / 2)
  const y = Math.round(bounds.y + bounds.height - height - 42)

  hudWindow = new BrowserWindow({
    width,
    height,
    x,
    y,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  })

  // 置顶级别设为最高浮层
  hudWindow.setAlwaysOnTop(true, 'screen-saver')

  // 拦截点击「停止」按钮产生的内部协议导航
  hudWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault()
    if (url.startsWith('myclis-computer://stop')) {
      onStop()
      showStoppedState()
    }
  })

  void hudWindow.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(buildHudHtml())}`
  )

  hudWindow.on('closed', () => {
    hudWindow = null
  })

  return hudWindow
}

/** 显示停止状态红字提示 */
function showStoppedState(): void {
  if (!hudWindow || hudWindow.isDestroyed()) return
  const js = `
    const textEl = document.getElementById('action-content');
    const dotEl = document.getElementById('hud-dot');
    if (textEl) { textEl.textContent = '已强行中止操控'; textEl.style.color = '#ef4444'; }
    if (dotEl) { dotEl.style.background = '#ef4444'; dotEl.style.boxShadow = '0 0 8px #ef4444'; }
  `
  void hudWindow.webContents.executeJavaScript(js).catch(() => undefined)
  if (hideTimer) clearTimeout(hideTimer)
  hideTimer = setTimeout(() => {
    hideHud()
  }, 2500)
}

/**
 * 更新悬浮 HUD 的动作提示并展示
 * @param text 当前正在执行的内容或 AI 意图
 * @param onStop 用户点击悬浮条上「停止控制」按钮时的回调
 */
export function showHudAction(text: string, onStop: () => void): void {
  const win = ensureHudWindow(onStop)

  if (!win.isVisible()) {
    // showInactive 避免抢走当前前台操作应用的输入焦点
    win.showInactive()
  }

  // 过滤并转义单双引号
  const safeText = JSON.stringify(text || '正在执行动作...')
  const js = `
    const textEl = document.getElementById('action-content');
    if (textEl) { textEl.textContent = ${safeText}; textEl.style.color = '#ffffff'; }
  `
  void win.webContents.executeJavaScript(js).catch(() => undefined)

  // 连续 4 秒没有新动作或新状态上报时，自动优雅隐藏
  if (hideTimer) clearTimeout(hideTimer)
  hideTimer = setTimeout(() => {
    hideHud()
  }, 4000)
}

/**
 * 隐藏悬浮 HUD
 */
export function hideHud(): void {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = undefined
  }
  if (hudWindow && !hudWindow.isDestroyed() && hudWindow.isVisible()) {
    hudWindow.hide()
  }
}

/**
 * 销毁悬浮 HUD
 */
export function disposeHud(): void {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = undefined
  }
  if (hudWindow && !hudWindow.isDestroyed()) {
    hudWindow.close()
    hudWindow = null
  }
}
