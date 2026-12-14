import { Terminal } from '@xterm/xterm'
import type { ILink, ILinkProvider } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { DEFAULT_NOTES_DIR } from '@shared/types'
import type { ThemeKind } from '@shared/types'
import { dirBase } from './notes'
import { toast, toastFail } from './components/ToastHost'
import { requestExplorerOpen } from './components/explorer'
import '@xterm/xterm/css/xterm.css'

interface TermTheme {
  background: string
  foreground: string
  selectionBackground: string
  selectionInactiveBackground?: string
  cursor: string
  cursorAccent: string
}

const FALLBACK: Record<ThemeKind, TermTheme> = {
  paper: {
    background: '#ffffff',
    foreground: '#1f2328',
    selectionBackground: '#b6d7ff',
    selectionInactiveBackground: '#dbeafe',
    cursor: '#1f2328',
    cursorAccent: '#ffffff'
  },
  light: {
    background: '#f3f7f1',
    foreground: '#1b261b',
    selectionBackground: '#c3dcbe',
    selectionInactiveBackground: '#dce8da',
    cursor: '#1b261b',
    cursorAccent: '#f3f7f1'
  },
  dark: {
    background: '#1b1c1f',
    foreground: '#e6e6e8',
    selectionBackground: '#30598f',
    selectionInactiveBackground: '#233959',
    cursor: '#f0f3f6',
    cursorAccent: '#1b1c1f'
  }
}

/** 终端配色跟随皮肤变量（改一处三份皮肤同时生效） */
function cssTheme(): TermTheme {
  const kind = (document.documentElement.dataset.theme ?? 'dark') as ThemeKind
  const fb = FALLBACK[kind] ?? FALLBACK.dark
  const cs = getComputedStyle(document.documentElement)
  const v = (name: string, fallback: string): string => cs.getPropertyValue(name).trim() || fallback
  return {
    background: v('--term-bg', fb.background),
    foreground: v('--text', fb.foreground),
    selectionBackground: v('--term-selection', fb.selectionBackground),
    selectionInactiveBackground: fb.selectionInactiveBackground,
    cursor: v('--term-cursor', fb.cursor),
    cursorAccent: v('--term-cursor-accent', fb.cursorAccent)
  }
}

async function copyText(text: string): Promise<void> {
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.focus()
    ta.setSelectionRange(0, text.length)
    ;(document as unknown as { execCommand: (cmd: string) => boolean }).execCommand('copy')
    ta.remove()
  }
}

interface Pooled {
  id: string
  term: Terminal
  fit: FitAddon
  host: HTMLDivElement
  /** 最近一次成功发给主进程的 pty 尺寸：没变化就不重发 */
  sent?: { cols: number; rows: number }
  dispose: () => void
}

/**
 * 终端实例池：xterm 不随 React 组件销毁，切页/切会话只把它的 DOM 搬进搬出。
 * 这样返回同一个终端时滚动回看、正在跑的输出都还在，只有会话真的退出才销毁。
 */
const pool = new Map<string, Pooled>()
/**
 * 搬走时的视口位置。host 离开文档后浏览器会把 `.xterm-viewport` 的 scrollTop 归零，
 * xterm 会当成「用户滚到顶部」，再搬回来就停在最老的一屏——所以离开前记下、回来后还原。
 */
const scrollMemo = new Map<string, { line: number; atBottom: boolean }>()

/** 终端所属工作目录映射表 */
const termWorkDirs = new Map<string, string>()

/** 记录终端绑定的工作目录，供点击文件链接时定位使用 */
export function bindTerminalWorkDir(termId: string, workDir: string): void {
  if (termId && workDir) termWorkDirs.set(termId, workDir)
}

/** 获取终端绑定的工作目录 */
export function getTerminalWorkDir(termId: string): string | undefined {
  return termWorkDirs.get(termId)
}

/** 计算字符串在终端 cell 网格中的列宽（中文字符与全角占 2 列） */
function stringCellWidth(str: string): number {
  let w = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code >= 0x20 && code <= 0x7e) {
      w += 1
    } else if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6)
    ) {
      w += 2
    } else {
      w += 1
    }
  }
  return w
}

/** 终端文本链接与文件路径匹配正则（支持可选 @ 引用前缀，如 @.clichilds/... 或 @src/...） */
const FILE_LINK_REGEX =
  /(https?:\/\/[^\s<>'"`()]+)|(@?(?:[a-zA-Z]:[\\/]|(?:\.{1,2}[\\/])|(?:\.[\w\-]+[\\/])|[\\/])[\w\u4e00-\u9fa5\-./\\]+)|(@?[\w\u4e00-\u9fa5\-./\\]+\.(?:markdown|jsonc|jpeg|webm|yaml|html|json|docx|diff|webp|less|scss|bash|java|patch|log|txt|xml|svg|sql|tsx|jsx|mp4|mkv|png|jpg|gif|yml|ps1|bat|cmd|py|go|rs|sh|ts|js|md)(?::\d+(?::\d+)?)?)/gi

/** 路径续接字符：折行断点两侧能拼回去的都落在这个集合里（含中文路径支持与点扩展名） */
const PATH_TAIL = /[\w\u4e00-\u9fa5.\-/\\@:]*$/
const PATH_HEAD = /^(?:\.[a-zA-Z0-9]+|[\w\u4e00-\u9fa5.\-/\\@:]+)/
const LEAD_TRIM = /^[，。？！；：“”‘’（）《》【】\s'"`(]+/

/**
 * 终端里的路径被 TUI 硬折行切断时，点击拿到的是半截（只剩开头或只剩尾巴）。
 * 这里把相邻物理行的路径片段接回去，得到几份「可能完整的写法」，交给主进程按真实文件验证：
 * 验证失败的候选会被逐个跳过，所以宁可多拼一种，也不让用户点了没反应。
 */
function pathAlternates(term: Terminal, lineIdx: number, clean: string): string[] {
  const lineAt = (idx: number): string => {
    const line = idx >= 0 ? term.buffer.active.getLine(idx) : null
    return line ? line.translateToString(true).trim() : ''
  }
  const prevTail = PATH_TAIL.exec(lineAt(lineIdx - 1))?.[0] ?? ''
  const nextHead = PATH_HEAD.exec(lineAt(lineIdx + 1))?.[0] ?? ''

  const cleanHasSlash = /[\\/]/.test(clean)
  const tailHasSlash = /[\\/]/.test(prevTail)
  const headHasSlash = /[\\/]/.test(nextHead)

  // 下一行可拼：断在目录内部（下一行带斜杠），或断在文件名/扩展名处（当前行是路径前缀且下一行是扩展名或文件名）
  const nextIsExt = /^\.[a-zA-Z0-9]+$/.test(nextHead)
  const nextHasExt = /\.[a-zA-Z0-9]+$/.test(nextHead)
  const cleanEndsSlash = /[\\/]$/.test(clean)
  const headOk =
    nextHead.length >= 1 &&
    (headHasSlash || (cleanHasSlash && (nextIsExt || cleanEndsSlash || nextHasExt)))

  // 上一行可拼：上一行作为路径前缀必须自身含有路径斜杠，且当前行不是独立的绝对/前缀路径（避免把上一行中文粘进来）
  const cleanIsAbsolute = /^([a-zA-Z]:[\\/]|@|\/mnt\/|\/)/.test(clean)
  const tailOk = tailHasSlash && prevTail.length >= 2 && !cleanIsAbsolute

  const out: string[] = []
  if (headOk) out.push(clean + nextHead)
  if (tailOk) out.push(prevTail + clean)
  if (tailOk && headOk) out.push(prevTail + clean + nextHead)
  return out.filter((candidate) => /[\\/]/.test(candidate) && candidate.length <= 512)
}

let exitHooked = false

function hookExit(): void {
  if (exitHooked) return
  exitHooked = true
  window.clichilds.onTermExit((p) => disposeTerminal(p.id))
}

/**
 * 宿主挂载回 DOM 树后强制校准字符尺寸并撑开滚动条。
 * 事故复盘：终端移出 DOM 期间积攒了长文本（如 agy cli 执行完毕），detached 状态下
 * 行高测量与 .xterm-scroll-area 样式高度计算全部失效（高度为 0）；切回 DOM 时若容器
 * 像素尺寸未变，FitAddon 判定行列数相同直接跳过 resize，导致 xterm 核心的 _afterResize
 * 与 viewport.syncScrollArea(!0) 永远不执行，整页无滚动条、上面内容看不见；
 * 只有手动放大缩小字号强迫触发 resize 才能恢复。
 * 这里在挂载后主动调用 measure 与 reset+syncScrollArea，使滚动条高度自愈。
 */
function syncViewport(entry: Pooled): void {
  if (!entry.host.isConnected) return
  const core = (entry.term as unknown as { _core?: {
    _charSizeService?: { measure: () => void }
    viewport?: { reset: () => void; syncScrollArea: (force?: boolean) => void }
  } })._core
  if (core) {
    try {
      core._charSizeService?.measure()
      core.viewport?.reset()
      core.viewport?.syncScrollArea(true)
    } catch {
      // 容错兜底
    }
  }
}

function fitNow(entry: Pooled): void {
  if (!entry.host.isConnected || entry.host.clientWidth < 20 || entry.host.clientHeight < 20) return
  try {
    entry.fit.fit()
  } catch {
    return
  }
  // 即使 fit 未改变行列数（如切页回来像素相同），也必须同步一次视口高度，确保 .xterm-scroll-area 正常撑开
  syncViewport(entry)
  // ResizeObserver 与挂载后的 rAF 会对同一尺寸各触发一次；ConPTY 收到 resize 即使尺寸相同
  // 也可能要求 CLI 整屏重画。这里把重复通知挡掉，避免无意义的闪屏。
  const { cols, rows } = entry.term
  if (entry.sent && entry.sent.cols === cols && entry.sent.rows === rows) return
  entry.sent = { cols, rows }
  window.clichilds.termResize(entry.id, cols, rows)
}

function create(termId: string): Pooled {
  const host = document.createElement('div')
  host.className = 'terminal-host'
  const term = new Terminal({
    fontFamily: "'Cascadia Mono', 'Cascadia Code', Consolas, 'Microsoft YaHei UI', 'Microsoft YaHei', monospace",
    fontSize: 13,
    // Winc 行高=字号×20/13≈20px；xterm 行高=floor(ceil(字体框高×DPR)×lineHeight)，
    // 1.33 是按整窗界面缩放联动的，不再假设固定 1.1 倍（默认 100%）
    lineHeight: 1.33,
    cursorBlink: true,
    cursorStyle: 'block',
    cursorInactiveStyle: 'block',
    cursorWidth: 2,
    scrollback: 8000,
    rightClickSelectsWord: true,
    theme: cssTheme()
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.open(host)

  // 注册文件路径与超链接识别提供器（支持长路径跨折行识别，点击打开资源管理器或网址）
  const linkProvider = term.registerLinkProvider({
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
      const currentIdx = bufferLineNumber - 1
      const line = term.buffer.active.getLine(currentIdx)
      if (!line) {
        callback(undefined)
        return
      }

      // 向上寻找逻辑行的起始物理行（若被折行）
      let startIdx = currentIdx
      while (startIdx > 0) {
        const prev = term.buffer.active.getLine(startIdx)
        if (prev && prev.isWrapped) {
          startIdx--
        } else {
          break
        }
      }

      // 向下寻找逻辑行的结束物理行（若被折行）
      let endIdx = currentIdx
      const totalLines = term.buffer.active.length
      while (endIdx + 1 < totalLines) {
        const next = term.buffer.active.getLine(endIdx + 1)
        if (next && next.isWrapped) {
          endIdx++
        } else {
          break
        }
      }

      // 组装逻辑行文本片段映射表
      interface LinePart {
        lineIndex: number
        str: string
        strStart: number
        strEnd: number
      }
      const parts: LinePart[] = []
      let logicalStr = ''
      for (let idx = startIdx; idx <= endIdx; idx++) {
        const l = term.buffer.active.getLine(idx)
        const s = l ? l.translateToString(true) : ''
        const strStart = logicalStr.length
        logicalStr += s
        parts.push({
          lineIndex: idx,
          str: s,
          strStart,
          strEnd: logicalStr.length
        })
      }

      if (!logicalStr.trim()) {
        callback(undefined)
        return
      }

      const currentPart = parts.find((p) => p.lineIndex === currentIdx)
      if (!currentPart || !currentPart.str) {
        callback(undefined)
        return
      }

      FILE_LINK_REGEX.lastIndex = 0
      const links: ILink[] = []
      let match: RegExpExecArray | null

      while ((match = FILE_LINK_REGEX.exec(logicalStr)) !== null) {
        const raw = match[0]
        let clean = raw.replace(/[，。？！；：“”‘’（）《》【】\s'"`)]+$/, '')
        clean = clean.replace(/^[，。？！；：“”‘’（）《》【】\s'"`(]+/, '')
        if (!clean) continue

        // 起始列按「原始命中里被剥掉的开头」直接算，别用 indexOf：
        // 命中跨折行或重复出现时 indexOf 会退化成 0，链接区间就和文字对不上了
        const leadLen = LEAD_TRIM.exec(raw)?.[0].length ?? 0
        const matchStart = match.index + leadLen
        const matchEnd = matchStart + clean.length

        // 仅处理覆盖了当前物理行的链接部分
        if (matchEnd <= currentPart.strStart || matchStart >= currentPart.strEnd) {
          continue
        }

        const subStart = Math.max(0, matchStart - currentPart.strStart)
        const subEnd = Math.min(currentPart.str.length, matchEnd - currentPart.strStart)
        if (subEnd <= subStart) continue

        const startX = stringCellWidth(currentPart.str.slice(0, subStart)) + 1
        const endX = Math.max(startX, stringCellWidth(currentPart.str.slice(0, subEnd)))

        links.push({
          text: clean,
          range: {
            start: { x: startX, y: bufferLineNumber },
            end: { x: endX, y: bufferLineNumber }
          },
          decorations: { pointerCursor: true, underline: true },
          activate(_event: MouseEvent) {
            if (/^https?:\/\//i.test(clean)) {
              void window.clichilds.externalOpen(clean)
              return
            }
            // 工作目录取自绑定到这个终端的会话；为空时资源管理器会退回它自己的根目录，
            // 失败提示统一由 locateAndSelect 给（面板一定存在，这里再判断等于死代码）
            const targetPath = clean.replace(/^@+/, '')
            requestExplorerOpen(
              termWorkDirs.get(termId) || '',
              targetPath,
              pathAlternates(term, currentIdx, targetPath)
            )
          }
        })
      }

      callback(links.length > 0 ? links : undefined)
    }
  })

  const onData = term.onData((data) => window.clichilds.termWrite(termId, data))
  const offData = window.clichilds.onTermData((p) => {
    if (p.id === termId) term.write(p.data)
  })
  // 先接上实时流，再补回放断连期间的输出（顺序反了会丢或重复）
  window.clichilds
    .termAttach(termId)
    .then((buf) => {
      if (buf) {
        term.write(buf, () => {
          const current = pool.get(termId)
          if (current) {
            syncViewport(current)
            const m = scrollMemo.get(termId)
            if (m?.atBottom) current.term.scrollToBottom()
            pinViewport(current, m)
          }
        })
      }
    })
    .catch(() => undefined)

  const insertPaste = async (text: string): Promise<void> => {
    try {
      const paths = await window.clichilds.pasteFiles()
      if (pool.get(termId)?.term !== term) return
      if (paths.length > 0) {
        term.paste(paths.map((path) => `"${path}"`).join(' '))
        return
      }
    } catch {
      toastFail('读取剪贴板文件或图片失败')
    }
    if (text && pool.get(termId)?.term === term) term.paste(text)
  }

  // 右键菜单「粘贴」没有 DOM 事件可用，只能自己读剪贴板
  const pasteFromClipboard = async (): Promise<void> => {
    let text = ''
    try {
      text = await navigator.clipboard.readText()
    } catch {
      // 读不到文本时仍可读取文件路径或截图。
    }
    await insertPaste(text)
  }

  // 粘贴统一由原生 paste 事件接管：xterm 的 custom key handler 返回 false 只表示
  // 「我不处理」，不会阻止浏览器默认动作——它自己挂在 textarea 上的监听还会再插一遍，
  // 于是同一段文本粘出两份。这里在 host 捕获阶段先一步按下事件（preventDefault +
  // stopImmediatePropagation 双保险），文本也从事件里同步取；开头再看一眼 defaultPrevented，
  // 保证即便出现重复监听，同一次粘贴也只插入一份。
  const onPaste = (e: ClipboardEvent): void => {
    if (e.defaultPrevented) return
    e.preventDefault()
    e.stopImmediatePropagation()
    void insertPaste(e.clipboardData?.getData('text/plain') ?? '')
  }
  host.addEventListener('paste', onPaste, true)

  /**
   * 回看状态（视口不在最新一屏）下接管方向键与回车。
   * 事故复盘：qoder 的弹窗里 ↑/↓ = 移动选中项。用户滚上去读方案、再按 ↓ 想「滚下来」时，
   * 方向键进了弹窗，选中项悄悄变成第 2 项（以 Goal 执行），回车就提交了一个没看见的选项。
   * 所以视口不在底部时：方向键只滚本地回看（同主流终端），一次按住期间也不放手——
   * 滚到底后继续按住的方向键不会漏进弹窗；回车则先跳回最新画面并提示，再按一次才发出。
   */
  let arrowHold = false
  term.attachCustomKeyEventHandler((e) => {
    if (!e.ctrlKey && !e.altKey && !e.metaKey) {
      if (e.type === 'keyup') {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') arrowHold = false
        return true
      }
      if (e.type === 'keydown' && !e.isComposing) {
        // Shift+Tab 不在这里接管：xterm 5.5 自身会发出 ESC[Z 并 preventDefault，
        // Qoder CLI 1.1.81 实测能收到并切换权限模式（YOLO → Auto Mode）。
        // 再补一层只是等价重写，反而会掩盖「焦点没进终端」这类真正原因。
        const buffer = term.buffer.active
        const offBottom = buffer.viewportY < buffer.baseY
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          // 带 Shift 的是 CLI 自己的滚动键（qoder: Shift+↑/↓），不在这里拦
          if (arrowHold || (!e.shiftKey && offBottom)) {
            arrowHold = true
            e.preventDefault()
            e.stopImmediatePropagation()
            term.scrollLines(e.key === 'ArrowUp' ? -1 : 1)
            return false
          }
          return true
        }
        if (e.key === 'Enter' && !e.shiftKey && offBottom) {
          e.preventDefault()
          e.stopImmediatePropagation()
          term.scrollToBottom()
          toast('已回到最新画面：滚动回看时回车不会直接发出，看清后再按一次')
          return false
        }
      }
    }
    if (e.type !== 'keydown' || !e.ctrlKey || e.altKey) return true
    const k = e.key.toLowerCase()
    // 自己接管的键要 preventDefault，否则浏览器默认的 copy/paste 会和这里叠加成两份
    // 唯一的例外是粘贴：插入交给上面的 paste 监听，这里只拦下发给 CLI 的 ^V
    if (((k === 'c' && term.hasSelection()) || (k === 'insert' && !e.shiftKey))) {
      e.preventDefault()
      e.stopImmediatePropagation()
      void copyText(term.getSelection())
      return false
    }
    if (k === 'c' && e.shiftKey) {
      e.preventDefault()
      e.stopImmediatePropagation()
      void copyText(term.getSelection())
      return false
    }
    if (k === 'v' || (k === 'insert' && e.shiftKey)) {
      return false
    }
    if (k === 'a' && e.shiftKey) {
      e.preventDefault()
      e.stopImmediatePropagation()
      term.selectAll()
      return false
    }
    return true
  })

  // 焦点丢掉时会漏掉 keyup，按住状态在这里兜底清零，否则方向键会一直被当成回看滚动
  const onBlur = (): void => {
    arrowHold = false
  }
  term.textarea?.addEventListener('blur', onBlur)

  /**
   * Ctrl+滚轮直接调本终端字号：上滚 +1、下滚 -1，区间与右键菜单的「字号放大/缩小」一致（10–24）。
   * 注册在滚轮失灵修复之前并掐断事件：失灵修复只管「向下滚」，Ctrl 组合先在这里消化掉，
   * 两者不会同一次滚动里都触发。preventDefault 同时挡掉浏览器的整页视觉缩放。
   */
  const onWheelZoom = (e: WheelEvent): void => {
    if (!e.ctrlKey || e.deltaY === 0) return
    e.preventDefault()
    e.stopImmediatePropagation()
    const size = term.options.fontSize ?? 13
    const next = Math.min(24, Math.max(10, size + (e.deltaY < 0 ? 1 : -1)))
    if (next === size) return
    term.options.fontSize = next
    fitNow(entry)
  }
  host.addEventListener('wheel', onWheelZoom, { capture: true, passive: false })

  /**
   * 滚轮修复：DOM 滚动条已顶到最大、但 xterm 内部视口还没到底时，滚轮下滑会彻底失灵。
   * xterm 的 handleWheel 走 DOM scrollTop：write 被浏览器钳在最大值上就不会产生 scroll 事件，
   * 内部 ydisp 一动不动；而这层错位没有自愈时机（静态画面没有 syncScrollArea 触发器），
   * 于是滚轮「往下滚不动」，只能靠右侧「滚动到最底部」按钮（它走内部 API，绕开 DOM）。
   * 事故复盘：qoder 弹窗里用户滚上去读方案，滚轮再也回不到最新一屏。
   * 这里在捕获阶段只接管这一种情形（主缓冲、无鼠标上报、向下、内部未到底、DOM 已到底）：
   * 走和按钮同一条路（内部 scrollToBottom + 钉视口），其余滚轮行为一律不碰。
   */
  const onWheelStuck = (e: WheelEvent): void => {
    if (e.deltaY <= 0 || e.shiftKey) return
    const buffer = term.buffer.active
    if (buffer.type !== 'normal' || buffer.viewportY >= buffer.baseY) return
    if (term.modes.mouseTrackingMode !== 'none') return
    const vp = viewportOf(entry)
    if (!vp) return
    if (vp.scrollTop < vp.scrollHeight - vp.clientHeight - 1) return
    e.preventDefault()
    e.stopImmediatePropagation()
    term.scrollToBottom()
    pinViewport(entry)
  }
  host.addEventListener('wheel', onWheelStuck, { capture: true, passive: false })

  // TUI（codex / qoder / codebuddy）会接管鼠标，此时按住 Shift 拖拽才走终端选择
  const onMouseUp = (): void => {
    const sel = term.getSelection()
    if (sel) void copyText(sel)
  }
  host.addEventListener('mouseup', onMouseUp)

  /**
   * 右键前的选区快照。xterm 开了 rightClickSelectsWord：右键点在选区外会把选区改写成
   * 光标下的一个词，而且它的 contextmenu 监听挂在子节点上、先于宿主监听执行。
   * 所以只能在 mousedown 的捕获阶段先把选区记下来，菜单动作只消费这份快照，
   * 否则「加入便签」会静默取到一段不是用户选的文本。
   */
  let rightClickSelection = ''
  const onMouseDown = (e: MouseEvent): void => {
    if (e.button === 2) {
      rightClickSelection = term.getSelection()
    } else {
      term.focus()
    }
  }
  host.addEventListener('mousedown', onMouseDown, true)

  const onContextMenu = (e: MouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    // 原生右键菜单：终端复制一般要靠鼠标选中，这里同时给出键盘入口
    window.clichilds.showTermMenu({ id: termId, hasSelection: !!rightClickSelection.trim() })
  }
  host.addEventListener('contextmenu', onContextMenu)

  const offMenu = window.clichilds.onTermMenuAction((p) => {
    if (p.id !== termId) return
    term.focus()
    if (p.action === 'copy') void copyText(term.getSelection())
    if (p.action === 'paste') void pasteFromClipboard()
    if (p.action === 'selectAll') term.selectAll()
    if (p.action === 'clear') term.clear()
    if (p.action === 'saveNote') {
      const text = rightClickSelection
      rightClickSelection = ''
      if (!text.trim()) return
      void window.clichilds
        .openNoteWindow({ text, workDir: p.workDir })
        .catch((e: unknown) => toastFail(e instanceof Error ? e.message : String(e)))
    }
    if (p.action === 'zoomIn' || p.action === 'zoomOut') {
      const size = term.options.fontSize ?? 13
      term.options.fontSize = Math.min(24, Math.max(10, size + (p.action === 'zoomIn' ? 1 : -1)))
      fitNow(entry)
    }
  })

  const ro = new ResizeObserver(() => fitNow(entry))
  ro.observe(host)

  const mo = new MutationObserver(() => {
    term.options.theme = cssTheme()
  })
  mo.observe(document.documentElement, { attributeFilter: ['data-theme'] })

  const entry: Pooled = { id: termId, term, fit, host, dispose: () => undefined }
  entry.dispose = () => {
    ro.disconnect()
    mo.disconnect()
    host.removeEventListener('mouseup', onMouseUp)
    host.removeEventListener('mousedown', onMouseDown, true)
    host.removeEventListener('contextmenu', onContextMenu)
    host.removeEventListener('paste', onPaste, true)
    host.removeEventListener('wheel', onWheelZoom, true)
    host.removeEventListener('wheel', onWheelStuck, true)
    term.textarea?.removeEventListener('blur', onBlur)
    onData.dispose()
    offData()
    offMenu()
    linkProvider.dispose()
    termWorkDirs.delete(termId)
    window.clichilds.termDetach(termId)
    term.dispose()
  }
  return entry
}

/** xterm 的滚动视口元素：DOM 上的 scrollTop 才是真正决定画面停在哪一屏的东西 */
function viewportOf(entry: Pooled): HTMLElement | null {
  return entry.host.querySelector<HTMLElement>('.xterm-viewport')
}

/**
 * 把视口钉到 memo 记录的位置。
 * xterm 的 scrollToBottom() / scrollToLine() 只改内部的 ydisp，且目标位置与 ydisp 相同时
 * scrollLines(0) 直接 return（空操作）；而宿主搬出文档时浏览器会把 .xterm-viewport 的
 * scrollTop 清零。两件事凑一起，本来停在最底部的终端搬回来反而停在最老的一屏，
 * 所以这里在 xterm 内部状态之外，把 DOM 的 scrollTop 也显式顶到对应位置。
 */
function pinViewport(entry: Pooled, memo?: { line: number; atBottom: boolean }): void {
  const vp = viewportOf(entry)
  if (!vp) return
  const lines = entry.term.buffer.active.length
  // 兜底检测：若缓冲区行数明显超出一屏，但视口滚动高未撑开，主动触发一次视口高度强制重置
  if (lines > entry.term.rows && vp.scrollHeight <= vp.clientHeight + 1) {
    syncViewport(entry)
  }
  const bottom = Math.max(0, vp.scrollHeight - vp.clientHeight)
  // 行高没暴露，用「滚动区总高 ÷ 缓冲区行数」反推；误差只会让还原位置差几个像素
  const top =
    !memo || memo.atBottom || lines <= 0
      ? bottom
      : Math.round((memo.line * vp.scrollHeight) / lines)
  if (Math.abs(vp.scrollTop - top) < 1) return
  vp.scrollTop = top
}

export function terminalSelectionAt(target: Element): string {
  for (const entry of pool.values()) {
    if (entry.host.isConnected && entry.host.contains(target)) return entry.term.getSelection()
  }
  return ''
}

/** 把该会话的终端搬进容器；实例还在就直接复用，等于原地保留画面 */
export function attachTerminal(termId: string, container: HTMLElement): void {
  hookExit()
  let entry = pool.get(termId)
  if (!entry) {
    entry = create(termId)
    pool.set(termId, entry)
  }
  const memo = scrollMemo.get(termId)
  scrollMemo.delete(termId)
  if (entry.host.parentElement !== container) container.appendChild(entry.host)
  requestAnimationFrame(() => {
    if (entry.host.parentElement !== container) return
    fitNow(entry)
    syncViewport(entry)
    // 还原必须排在 fit 之后：行高与 scrollTop 都是在这一步重算的
    if (memo?.atBottom) entry.term.scrollToBottom()
    else if (memo) entry.term.scrollToLine(memo.line)
    pinViewport(entry, memo)
    entry.term.focus()
  })
}

/** 滚动条顶部浮出的图标：滚到最顶 */
export function scrollTerminalToTop(termId: string): void {
  const entry = pool.get(termId)
  if (!entry) return
  entry.term.scrollToTop()
  pinViewport(entry, { line: 0, atBottom: false })
  entry.term.focus()
}

/** 滚动条底部浮出的图标：滚到最底 */
export function scrollTerminalToBottom(termId: string): void {
  const entry = pool.get(termId)
  if (!entry) return
  entry.term.scrollToBottom()
  pinViewport(entry)
  entry.term.focus()
}

/** 让某个终端重新拿到键盘焦点：便签浮窗关闭后要把焦点还给终端，否则敲键盘没反应 */
export function focusTerminal(termId: string): void {
  pool.get(termId)?.term.focus()
}

/** 只是把 DOM 搬走，实例与主进程的实时流都不断 */
export function detachTerminal(termId: string): void {
  const entry = pool.get(termId)
  if (!entry) return
  const buffer = entry.term.buffer.active
  scrollMemo.set(termId, { line: buffer.viewportY, atBottom: buffer.viewportY >= buffer.baseY })
  entry.host.remove()
}

/** 会话真的退出时才销毁 */
export function disposeTerminal(termId: string): void {
  const entry = pool.get(termId)
  scrollMemo.delete(termId)
  if (!entry) return
  pool.delete(termId)
  entry.host.remove()
  entry.dispose()
}
