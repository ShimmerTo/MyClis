import { BrowserWindow, app } from 'electron'
import { join } from 'path'
import { CH } from '../../shared/types'
import type { ThemeKind } from '../../shared/types'
import { loadConfig } from '../config/store'

/** 渲染层靠这个 hash 认出自己是便签窗口（与主窗口同一份 index.html） */
const HASH = '/note'

/** 与 theme.css 各皮肤的 --bg 对齐，避免窗口刚建时闪一下错底色 */
const THEME_BG: Record<ThemeKind, string> = { paper: '#f5f6f8', light: '#e9efe0', dark: '#1b1c1f' }

let win: BrowserWindow | null = null
/** 「固定在前台」的选择：窗口每次都是新建的，开关状态留在模块里带过去 */
let pinned = false
/** 页面还没把草稿取走之前先攒在这里：窗口刚建就去推正文，页面还没订阅，那段内容会丢 */
let pending = ''
/** 页面已经取过一次草稿，之后的正文可以直接推 */
let ready = false

function load(target: BrowserWindow): void {
  const dev = process.env['ELECTRON_RENDERER_URL']
  if (dev) void target.loadURL(`${dev}#${HASH}`)
  else void target.loadFile(join(__dirname, '../renderer/index.html'), { hash: HASH })
}

function flush(): void {
  if (!ready || !pending || !win || win.isDestroyed()) return
  win.webContents.send(CH.noteWindowDraft, { text: pending })
  pending = ''
}

/**
 * 打开（或复用）便签窗口。带正文时：窗口已开 = 追加到当前草稿末尾，没开 = 用这段正文起一条新草稿。
 * 窗口用系统标题栏，右上角 ✕ 直接关掉 —— 关掉即丢弃没保存的改动。
 */
export function openNoteWindow(text?: string): void {
  if (text && text.trim()) pending = pending ? `${pending}\n${text}` : text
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
    width: 660,
    height: 560,
    minWidth: 420,
    minHeight: 320,
    backgroundColor: THEME_BG[theme] ?? THEME_BG.paper,
    title: '便签',
    icon: join(app.getAppPath(), 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  // 与主窗口同款兜底：没有地址栏和菜单，被导航顶掉就回不来了
  win.webContents.on('will-navigate', (event, url) => {
    const dev = process.env['ELECTRON_RENDERER_URL']
    if (dev && url.startsWith(dev)) return
    if (url.startsWith('clichilds-note:')) return
    event.preventDefault()
  })
  win.on('closed', () => {
    win = null
    ready = false
    pending = ''
  })
  if (pinned) win.setAlwaysOnTop(true)
  load(win)
}

/** 便签窗口「固定在前台」开关；窗口没开也记住，下次打开就生效 */
export function setNoteWindowPinned(next: boolean): boolean {
  pinned = next
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(pinned)
  return pinned
}

/** 便签窗口加载完主动取走攒着的草稿；取走即清空，重复调用拿到空串 */
export function takeNoteDraft(): { text: string } {
  ready = true
  const text = pending
  pending = ''
  return { text }
}

/** 退出应用时收掉：不让它挡着退出流程 */
export function disposeNoteWindow(): void {
  if (!win || win.isDestroyed()) return
  win.destroy()
  win = null
  ready = false
  pending = ''
}
