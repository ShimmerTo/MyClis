import { BrowserWindow, app } from 'electron'
import { join } from 'path'
import { CH } from '../../shared/types'
import type { ThemeKind } from '../../shared/types'
import { loadConfig } from '../config/store'
import { applyUiZoom } from '../uiZoom'

/** 渲染层靠这个 hash 认出自己是知识库浮窗（与主窗口同一份 index.html） */
const HASH = '/prompt'

/** 与 theme.css 各皮肤的 --bg 对齐，避免窗口刚建时闪一下错底色 */
const THEME_BG: Record<ThemeKind, string> = { paper: '#f5f6f8', light: '#e9efe0', dark: '#1b1c1f' }

let win: BrowserWindow | null = null
/** 页面还没把目标文档取走之前先攒在这里：窗口刚建就推，页面还没订阅，内容会丢 */
let pendingName: string | null = null
/** 页面已经取过一次目标，之后的切换可以直接推 */
let ready = false
/** 关窗已经拦下、正在等页面回执：期间不再重复拦截，超时直接关 */
let closing = false

/** 关窗等待回执的上限：页面崩了或没响应时不能让窗口关不掉 */
const CLOSE_FLUSH_TIMEOUT_MS = 3000
/** 关窗超时兜底定时器 */
let closeTimer: ReturnType<typeof setTimeout> | null = null

/** 回执到达或超时后真正关窗（destroy 不触发 close，不会二次拦截） */
function finishClose(): void {
  closing = false
  if (closeTimer !== null) {
    clearTimeout(closeTimer)
    closeTimer = null
  }
  if (win && !win.isDestroyed()) win.destroy()
}

/** 加载同一份渲染层入口，靠 hash 分流到知识库浮窗页面 */
function load(target: BrowserWindow): void {
  const dev = process.env['ELECTRON_RENDERER_URL']
  if (dev) void target.loadURL(`${dev}#${HASH}`)
  else void target.loadFile(join(__dirname, '../renderer/index.html'), { hash: HASH })
}

/** 页面就绪后把攒着的目标推过去；未就绪时等页面自己来取 */
function flush(): void {
  if (!ready || !pendingName || !win || win.isDestroyed()) return
  // 页面重载中订阅还没建立：先留着，页面挂载后自己会 take
  if (win.webContents.isLoading()) return
  win.webContents.send(CH.promptWindowTarget, pendingName)
  pendingName = null
}

/**
 * 打开（或复用）知识库浮窗。
 * name 为知识文档文件名（含 .md）；窗口已开时切换文档并置前，未开时新建。
 */
export function openPromptWindow(name: string): void {
  const target = name.trim()
  if (!target) return
  pendingName = target

  if (win && !win.isDestroyed()) {
    flush()
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    return
  }

  ready = false
  const theme = loadConfig().theme
  win = new BrowserWindow({
    width: 860,
    height: 640,
    minWidth: 520,
    minHeight: 400,
    backgroundColor: THEME_BG[theme] ?? THEME_BG.paper,
    title: '知识库',
    icon: join(app.getAppPath(), 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  applyUiZoom(win)
  // 与主窗口同款兜底：没有地址栏和菜单，被导航顶掉就回不来了
  win.webContents.on('will-navigate', (event, url) => {
    const dev = process.env['ELECTRON_RENDERER_URL']
    if (dev && url.startsWith(dev)) return
    event.preventDefault()
  })
  // 关窗前先请页面把防抖窗口里的修改写完：直接关会中断异步保存，丢掉最后一段输入
  win.on('close', (event) => {
    const target = win
    if (!target || target.isDestroyed()) return
    // 已经拦下一次、正在等回执：再点关闭也继续等（超时会兜底），不能让窗口提前关掉
    if (closing) {
      event.preventDefault()
      return
    }
    // 页面还没就绪 / 正在加载时没有可写的订阅，直接放行，避免窗口关不掉
    if (!ready || target.webContents.isLoading()) return
    event.preventDefault()
    closing = true
    target.webContents.send(CH.promptWindowFlush)
    closeTimer = setTimeout(finishClose, CLOSE_FLUSH_TIMEOUT_MS)
  })
  win.on('closed', () => {
    win = null
    ready = false
    pendingName = null
    closing = false
    if (closeTimer !== null) {
      clearTimeout(closeTimer)
      closeTimer = null
    }
  })
  load(win)
}

/** 浮窗页面回执「未落盘修改已写完」；只有关窗拦截等待中才需要处理 */
export function notifyPromptWindowFlushed(): void {
  if (closing) finishClose()
}

/** 浮窗页面加载完取走攒着的文档名；StrictMode 会把页面挂载两次，同一目标要能取两次，窗口关闭时才清空 */
export function takePromptWindowTarget(): string | null {
  ready = true
  return pendingName
}

/** 退出应用时收掉：不让它挡着退出流程 */
export function disposePromptWindow(): void {
  if (!win || win.isDestroyed()) return
  win.destroy()
  win = null
  ready = false
  pendingName = null
  closing = false
  if (closeTimer !== null) {
    clearTimeout(closeTimer)
    closeTimer = null
  }
}
