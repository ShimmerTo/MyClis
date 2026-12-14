import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ChatEntry, CliId, TerminalKind, TranscriptPage } from '@shared/types'
import { stripInjected } from '../display'
import { ipcErrorText } from '../notes'
import { MarkdownView } from './MarkdownView'
import { useNoteMenu } from './NoteContextMenu'
import { toastFail } from './ToastHost'

/** 一个可看正文的会话页签：主 CLI 一条，每个子 CLI 一条 */
export interface TranscriptTab {
  key: string
  label: string
  cli: CliId
  nativeSessionId?: string
  cwd?: string
  /** 会话跑在哪种终端；读正文时按它解析家目录 */
  shell?: TerminalKind
  /** 会话所在 WSL 发行版 */
  wslDistro?: string
  done?: boolean
}

interface Props {
  title: string
  subtitle?: string
  tabs: TranscriptTab[]
  onClose: () => void
  onResume?: () => void
  resumeDisabledReason?: string
  /** 「用其他 CLI 继续」：把当前页签的问答整理成 txt，再起一个新 CLI 接着做 */
  onContinueOther?: (tab: TranscriptTab) => void
  /** 移除这条历史记录（不动 CLI 自己的会话文件） */
  onRemove?: () => void
  /** 任务所属目录（<工作目录>/.clichilds/<会话 id>）；没有落盘目录的历史会话传 undefined 时不显示入口 */
  taskDir?: string
  /** 内嵌在主区里展示（不弹蒙层）：左侧导轨点历史任务时用 */
  inline?: boolean
}

const clock = (ts?: number): string =>
  ts ? new Date(ts).toLocaleTimeString('zh-CN', { hour12: false }) : ''

/** 折叠头左侧的小三角：展开时转 90 度 */
const FoldCaret = ({ open }: { open: boolean }): JSX.Element => (
  <svg
    className={`chat-fold-caret${open ? ' open' : ''}`}
    width="10"
    height="10"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M6 3l5 5-5 5" />
  </svg>
)

/** 提问行左侧的小图标 */
const ASK_ICON = (
  <svg
    className="chat-ask-icon"
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M2.5 4.5h11v7.5h-6l-3 2.5v-2.5H2.5z" />
  </svg>
)

/** 一条正文块：单条消息，或连续的工具/系统记录并成的一组 */
interface ChatBlock {
  key: string
  kind: 'user' | 'assistant' | 'reasoning' | 'tools'
  items: { entry: ChatEntry; i: number; text: string }[]
}

/** 把过滤后的条目按顺序排成块：连续的工具与系统记录并成一组，折叠头只露一行 */
function toBlocks(kept: { entry: ChatEntry; i: number; text: string }[]): ChatBlock[] {
  const blocks: ChatBlock[] = []
  for (const item of kept) {
    const kind = item.entry.kind === 'tool' || item.entry.kind === 'system' ? 'tools' : item.entry.kind
    const last = blocks[blocks.length - 1]
    if (kind === 'tools' && last?.kind === 'tools') {
      last.items.push(item)
      continue
    }
    blocks.push({ key: `${kind}-${item.i}`, kind, items: [item] })
  }
  return blocks
}

const sizeText = (bytes: number): string =>
  bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`

/** 用户消息里常见的文本引用：@.clichilds/.../prompts/xxx.md、@src/foo.ts */
const REF_EXTENSIONS =
  'md|markdown|txt|json|jsonc|ya?ml|toml|ini|cfg|conf|log|diff|patch|ts|tsx|js|jsx|mjs|cjs|vue|svelte|py|go|rs|java|kt|kts|swift|cs|cpp|cc|cxx|c|h|hpp|rb|php|sh|bash|zsh|fish|ps1|bat|cmd|sql|css|scss|sass|less|html|htm|xml|gradle|properties'
const REF_REGEX = new RegExp(`@([^\\s@<>"'\`]+\\.(?:${REF_EXTENSIONS}))(?![\\w])`, 'gi')
/** 一条消息最多展开几个引用：再多会把整段历史挤成文档列表 */
const MAX_REFS_PER_MESSAGE = 4

function referencedFiles(text: string): string[] {
  const found: string[] = []
  REF_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = REF_REGEX.exec(text)) !== null) {
    const path = match[1].trim()
    if (!path || found.includes(path)) continue
    found.push(path)
    if (found.length >= MAX_REFS_PER_MESSAGE) break
  }
  return found
}

interface RefReadState {
  status: 'loading' | 'ok' | 'missing'
  text?: string
  truncated?: boolean
}

/** 同一份任务文档常被前后几条消息反复引用：按「工作目录 + 路径」缓存一次读取结果 */
const refCache = new Map<string, Promise<RefReadState>>()

/** WSL 主 CLI 的正文里常见 /mnt/d/... 绝对路径：先换成 Windows 盘符路径，再交给主进程做工作目录校验 */
function normalizeRefPath(path: string): string {
  const wsl = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(path)
  return wsl ? `${wsl[1].toUpperCase()}:/${wsl[2]}` : path
}

function readReferencedFile(workDir: string, path: string): Promise<RefReadState> {
  const target = normalizeRefPath(path)
  const key = `${workDir.toLowerCase()}\u0000${target.toLowerCase()}`
  const cached = refCache.get(key)
  if (cached) return cached
  const request = window.clichilds
    .fsReadFile({ workDir, relativePath: target })
    .then((file): RefReadState => {
      // unsupported 会带「文件不存在」等占位文案，不能当成正文渲染
      const readable = file.media === 'markdown' || file.media === 'code' || file.media === 'text'
      if (readable && typeof file.text === 'string' && file.text.length > 0) {
        return { status: 'ok', text: file.text, truncated: file.truncated }
      }
      return { status: 'missing' }
    })
    .catch((): RefReadState => ({ status: 'missing' }))
  if (refCache.size > 200) refCache.clear()
  refCache.set(key, request)
  return request
}

/**
 * 用户气泡下方的引用正文：消息里写了 @xxx.md 就把文件读出来直接展示。
 * 读取走主进程的 fsReadFile，路径必须落在会话工作目录内；读不到就不占地方。
 */
function ChatRefs({ text, cwd }: { text: string; cwd?: string }): JSX.Element | null {
  const refs = useMemo(() => referencedFiles(text), [text])
  const key = refs.join('\u0000')
  const [states, setStates] = useState<Record<string, RefReadState>>({})
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())

  useEffect(() => {
    if (!cwd || refs.length === 0) {
      setStates({})
      return
    }
    let alive = true
    setStates((old) => {
      const next: Record<string, RefReadState> = {}
      for (const path of refs) next[path] = old[path] ?? { status: 'loading' }
      return next
    })
    for (const path of refs) {
      void readReferencedFile(cwd, path).then((state) => {
        if (alive) setStates((old) => ({ ...old, [path]: state }))
      })
    }
    return () => {
      alive = false
    }
    // refs 的内容由 text 决定，用 key 而不是数组身份当依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, key])

  if (!cwd) return null
  const shown = refs.filter((path) => states[path]?.status === 'ok')
  if (shown.length === 0) return null

  const toggle = (path: string): void =>
    setCollapsed((old) => {
      const next = new Set(old)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  return (
    <div className="chat-refs">
      {shown.map((path) => {
        const state = states[path]
        const folded = collapsed.has(path)
        return (
          <div key={path} className="chat-ref">
            <div className="chat-ref-head">
              <span className="chat-ref-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 1.5h5l3 3v10H4z" />
                  <path d="M9 1.5v3h3" />
                </svg>
              </span>
              <span className="chat-ref-path" title={path}>{path}</span>
              {state?.truncated ? <span className="chat-ref-note">文件过大，仅显示前一段</span> : null}
              <span className="spacer" />
              <button type="button" className="chat-ref-toggle" onClick={() => toggle(path)}>
                {folded ? '展开' : '收起'}
              </button>
            </div>
            {folded ? null : <pre className="chat-ref-body">{state?.text}</pre>}
          </div>
        )
      })}
    </div>
  )
}

/** 会话正文弹窗：切到某个页签才去读它自己的 transcript。 */
export function TranscriptModal(props: Props): JSX.Element {
  const [active, setActive] = useState(props.tabs[0]?.key ?? '')
  const [page, setPage] = useState<TranscriptPage | null>(null)
  const [loading, setLoading] = useState(false)
  /** 思考与工具默认都显示折叠头：正文默认只留提问与 AI 回复，要看明细再点开 */
  const [showTools, setShowTools] = useState(true)
  const [showReasoning, setShowReasoning] = useState(true)
  /** 已展开的思考条目（按原始下标记）；默认空集 = 全部收起 */
  const [openReasoning, setOpenReasoning] = useState<ReadonlySet<number>>(new Set())
  /** 已展开的工具组（按块 key 记） */
  const [openTools, setOpenTools] = useState<ReadonlySet<string>>(new Set())
  const panel = useRef<HTMLDivElement>(null)
  /** 正文滚动区：打开会话先贴到最底部，让最新一条回复直接可见 */
  const bodyRef = useRef<HTMLDivElement>(null)
  const stickBottom = useRef(true)
  const tab = props.tabs.find((item) => item.key === active) ?? props.tabs[0]
  const taskDir = props.taskDir
  // 正文选区右键：便签归属这条会话自己的工作目录（拿不到 cwd 时只保留复制，不给加入便签）
  const noteMenu = useNoteMenu({ workDir: tab?.cwd, selectionCopyLabel: '复制选中' })

  useEffect(() => {
    const opener = document.activeElement
    panel.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') props.onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (opener instanceof HTMLElement) opener.focus()
    }
    // 只挂一次；onClose 只做父组件的 setState，首帧闭包够用
  }, [])

  useEffect(() => {
    let alive = true
    if (!tab?.nativeSessionId) {
      setPage(null)
      setLoading(false)
      return () => {
        alive = false
      }
    }
    setLoading(true)
    setPage(null)
    // 换会话就回到初始态：收起/展开记录是旧会话的
    setOpenReasoning(new Set())
    setOpenTools(new Set())
    window.clichilds
      .transcriptRead({
        cli: tab.cli,
        nativeSessionId: tab.nativeSessionId,
        cwd: tab.cwd,
        shell: tab.shell,
        wslDistro: tab.wslDistro
      })
      .then((p) => alive && setPage(p))
      .catch(() =>
        alive && setPage({ entries: [], truncated: false, totalBytes: 0, reason: 'file-missing' })
      )
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab?.cli, tab?.nativeSessionId, tab?.cwd, tab?.shell, tab?.wslDistro])

  // 布局阶段就贴底，避免正文先出现在顶部再跳下来
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el || !page) return
    // 引用正文与图片是异步补进来的：短暂时间内持续贴近底部，用户一滚动就停
    stickBottom.current = true
    const deadline = performance.now() + 1000
    let raf = 0
    const tick = (): void => {
      if (!stickBottom.current) return
      el.scrollTop = el.scrollHeight
      if (performance.now() < deadline) raf = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(raf)
  }, [page])

  const onBodyScroll = (): void => {
    const el = bodyRef.current
    if (!el) return
    stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 8
  }

  const body = (): JSX.Element => {
    if (!tab?.nativeSessionId) return <div className="chat-empty">未记录该 CLI 的 session id，读不到正文</div>
    if (loading || !page) return <div className="chat-empty">读取中…</div>
    if (page.reason) {
      return (
        <div className="chat-empty">
          {page.reason === 'dir-missing' ? '该 CLI 的会话目录不存在' : '找不到该会话的记录文件'}
          {page.reason === 'file-missing' && page.searched?.length ? (
            <div className="dim">
              <div>已查找以下位置</div>
              {page.searched.map((path) => (
                <div key={path}>{path}</div>
              ))}
            </div>
          ) : page.file ? (
            <div className="dim">{page.file}</div>
          ) : null}
        </div>
      )
    }
    if (page.entries.length === 0) return <div className="chat-empty">这条会话还没有正文</div>
    // 过滤只作用于展示：后端读到的正文始终完整，工具与思考明细靠开关随时放出来
    const kept = page.entries
      // 用户消息里往往挂着 CLI 注入的 system-reminder：那是上下文提示，不是用户写的
      .map((entry, i) => ({ entry, i, text: entry.kind === 'user' ? stripInjected(entry.text) : entry.text }))
      .filter(({ entry, text }) => {
        if (entry.kind === 'user' && !text) return false
        if (!showTools && (entry.kind === 'tool' || entry.kind === 'system')) return false
        if (!showReasoning && entry.kind === 'reasoning') return false
        return true
      })
    if (kept.length === 0) {
      return (
        <div className="chat-empty">
          当前没有可显示的内容 —— 打开右上角「思考 / 工具」可以看到全部记录
        </div>
      )
    }
    const toggleReasoning = (i: number): void =>
      setOpenReasoning((old) => {
        const next = new Set(old)
        if (next.has(i)) next.delete(i)
        else next.add(i)
        return next
      })
    const toggleTools = (key: string): void =>
      setOpenTools((old) => {
        const next = new Set(old)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        return next
      })
    return (
      <>
        {toBlocks(kept).map((block) => {
          if (block.kind === 'user') {
            const { entry, text } = block.items[0]
            return (
              <Fragment key={block.key}>
                <div className="chat-ask" title={clock(entry.ts) || undefined}>
                  {ASK_ICON}
                  <div className="chat-ask-text">{text}</div>
                </div>
                <ChatRefs text={text} cwd={tab?.cwd} />
              </Fragment>
            )
          }
          if (block.kind === 'reasoning') {
            const { i, text } = block.items[0]
            const open = openReasoning.has(i)
            return (
              <div key={block.key} className="chat-think">
                <button
                  type="button"
                  className="chat-fold"
                  onClick={() => toggleReasoning(i)}
                  aria-expanded={open}
                  title={open ? '点击收起' : '点击展开完整思考'}
                >
                  <FoldCaret open={open} />
                  思考
                </button>
                {open ? <div className="chat-think-body">{text}</div> : null}
              </div>
            )
          }
          if (block.kind === 'tools') {
            const open = openTools.has(block.key)
            const toolCount = block.items.filter((item) => item.entry.kind === 'tool').length
            const label = toolCount > 0 ? `执行工具 ${toolCount} 次` : `系统提示 ${block.items.length} 条`
            return (
              <div key={block.key} className="chat-tools">
                <button
                  type="button"
                  className="chat-fold"
                  onClick={() => toggleTools(block.key)}
                  aria-expanded={open}
                  title={open ? '点击收起' : '点击展开明细'}
                >
                  <FoldCaret open={open} />
                  {label}
                </button>
                {open ? (
                  <div className="chat-tool-list">
                    {block.items.map(({ entry, i, text }) => (
                      <div key={i} className="chat-tool-row" title={text}>
                        <span className="chat-tool-ok" aria-hidden="true">
                          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M3.5 8.5l3 3 6-6.5" />
                          </svg>
                        </span>
                        <span className="chat-tool-name">
                          {entry.kind === 'system' ? '系统提示' : entry.name ?? '工具'}
                        </span>
                        <span className="chat-tool-text">{text}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            )
          }
          return <MarkdownView key={block.key} text={block.items[0].text} className="chat-md" />
        })}
        {page.truncated ? <div className="chat-empty dim">只展示了最近的部分正文</div> : null}
      </>
    )
  }

  const content = (
    <div
      className={`picker-panel chat-panel${props.inline ? ' is-inline' : ''}`}
      ref={panel}
      tabIndex={-1}
      role="dialog"
      aria-modal={props.inline ? undefined : 'true'}
      aria-label="会话详情"
    >
      <div className="picker-head">
        <h2>{props.title}</h2>
        <span className="hint">{props.subtitle}</span>
        <span className="spacer" />
        <button
          type="button"
          className={`chat-toggle ${showReasoning ? 'on' : ''}`}
          onClick={() => setShowReasoning(!showReasoning)}
          aria-pressed={showReasoning}
          title="思考：默认收起，点条目展开"
        >
          思考
        </button>
        <button
          type="button"
          className={`chat-toggle ${showTools ? 'on' : ''}`}
          onClick={() => setShowTools(!showTools)}
          aria-pressed={showTools}
          title="工具调用与系统提示：默认只露折叠头，点开看明细"
        >
          工具
        </button>
      </div>
      <div className="chat-tabs">
        {props.tabs.map((item) => (
          <button
            key={item.key}
            type="button"
            className={`chat-tab ${item.key === tab?.key ? 'on' : ''}`}
            onClick={() => setActive(item.key)}
            title={item.nativeSessionId ?? '未记录 session id'}
          >
            {item.label}
            {item.done ? <span className="tag">完成</span> : null}
          </button>
        ))}
      </div>
      <div className="chat-body" ref={bodyRef} onScroll={onBodyScroll} onContextMenu={noteMenu.onContextMenu}>
        {body()}
      </div>
      {noteMenu.menu}
      <div className="picker-foot">
        <span className="hint">
          {tab?.nativeSessionId ? (
            <>
              原生 id {tab.nativeSessionId}
              {page && page.totalBytes > 0 ? ` · ${sizeText(page.totalBytes)}` : ''}
              {tab.cwd ? ` · ${tab.cwd}` : ''}
            </>
          ) : (
            '未记录原生 session id'
          )}
        </span>
        <span className="spacer" />
        {taskDir ? (
          <button
            type="button"
            title={`在资源管理器中打开任务所属目录：${taskDir}`}
            onClick={() => {
              void window.clichilds
                .dirOpen(taskDir)
                .catch((e: unknown) => toastFail(`打开任务目录失败：${ipcErrorText(e)}`))
            }}
          >
            打开任务目录
          </button>
        ) : null}
        {tab?.nativeSessionId ? (
          <button
            type="button"
            title="复制该 CLI 的原生 session id"
            onClick={() => void navigator.clipboard.writeText(tab.nativeSessionId ?? '')}
          >
            复制 id
          </button>
        ) : null}
        {props.onContinueOther && tab?.nativeSessionId ? (
          <button
            type="button"
            title="把这条会话的提问与回复整理成 txt 落盘，再用另一个 CLI 开新会话接着做"
            onClick={() => props.onContinueOther?.(tab)}
          >
            使用其他 CLI 继续
          </button>
        ) : null}
        {props.onRemove ? (
          <button
            type="button"
            className="danger"
            title="从历史列表里移除这条记录（不会删 CLI 自己的会话文件）"
            onClick={props.onRemove}
          >
            移除记录
          </button>
        ) : null}
        {props.onResume || props.resumeDisabledReason ? (
          <button
            type="button"
            className="primary"
            disabled={!props.onResume || !!props.resumeDisabledReason}
            title={props.resumeDisabledReason || '用该 CLI 的原生 resume 继续此会话'}
            onClick={props.onResume}
          >
            继续此会话
          </button>
        ) : null}
      </div>
    </div>
  )

  // 内嵌时不套蒙层：直接占满主区那一栏；弹窗版才 portal 到 body 盖住整个窗口
  if (props.inline) return content
  return createPortal(
    <div
      className="picker-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose()
      }}
    >
      {content}
    </div>,
    document.body
  )
}
