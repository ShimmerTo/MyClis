import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
// eslint-disable-next-line import/default
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { OutputArtifact, OutputBundle } from '@shared/types'
import { ipcErrorText } from '../notes'
import { useNotes } from '../store'
import { useDrawerHeight } from './useDrawerHeight'
import { useNoteMenu } from './NoteContextMenu'
import { toastOk, toastFail } from './ToastHost'
import { UrlPreview } from './UrlPreview'

interface PreviewContent {
  media: 'markdown' | 'image' | 'video' | 'url'
  text?: string
  dataUrl?: string
  /** 视频的播放地址：主进程自定义协议，渲染层不碰本地路径 */
  url?: string
}

export interface OutputItem {
  bundle: OutputBundle
  artifact: OutputArtifact
}

/** 备注编辑框的挂载状态：minimized 只收起编辑框，草稿还在 */
export interface OutputRemarkState {
  artifactId: string
  minimized: boolean
}

/** 一个会话（标签）的输出栏 UI 状态：切标签各自保留，互不顶掉 */
interface OutputUiState {
  open: boolean
  maximized: boolean
  selected: string
  remark: OutputRemarkState | null
}

/** 输出栏状态按会话分桶：A 任务打开的产出浮窗，切到 B 再切回来不该被隐藏 */
const outputUiBySession = new Map<string, OutputUiState>()

function rememberUi(sessionId: string, patch: Partial<OutputUiState>): void {
  const current = outputUiBySession.get(sessionId) ?? { open: false, maximized: false, selected: '', remark: null }
  outputUiBySession.set(sessionId, { ...current, ...patch })
}

/** 标签被关闭（会话结束）时清掉它那份输出栏状态，避免跨会话累积 */
export function forgetOutputSession(sessionId: string): void {
  outputUiBySession.delete(sessionId)
}

/** 未保存的备注草稿，按产物路径记：最小化、切换产物、收起抽屉都不丢，保存或放弃才清 */
const remarkDrafts = new Map<string, string>()

export interface OutputSession {
  sessionId: string | null
  bundles: OutputBundle[]
  items: OutputItem[]
  active?: OutputItem
  content: PreviewContent | null
  open: boolean
  /** 只更新入口计数，不再自动弹底部抽屉 */
  setOpen: (open: boolean) => void
  maximized: boolean
  setMaximized: (maximized: boolean) => void
  select: (artifactId: string) => void
  /** 备注编辑框：给哪个产物开的、是否收起 */
  remark: OutputRemarkState | null
  /** 打开某产物的备注编辑框（并把选中切到它，预览区就是被备注的文档） */
  openRemark: (artifactId: string) => void
  minimizeRemark: () => void
  closeRemark: () => void
  docCount: number
  urlCount: number
  hasOutputs: boolean
}

/**
 * 输出文件的状态挂在工作台里：三处 UI 共用一份。
 * autoOpen = 设置里的开关：CLI 一发布产出就展开抽屉并定位到它；关掉只更新计数。
 * 打开 / 最大化 / 选中 / 备注框都按会话分桶 —— 它们是「这个任务看到哪了」，不属于全局。
 */
export function useOutputSession(sessionId: string | null, autoOpen = true, initialMaximized = false): OutputSession {
  const [bundles, setBundles] = useState<OutputBundle[]>([])
  const [open, setOpen] = useState(false)
  // 应用级全局默认：无会话记录的新浮窗按上次是否最大化开局；运行内切会话仍按 Map 恢复
  const [maximized, setMaximized] = useState(initialMaximized)
  const [selected, setSelected] = useState('')
  const [remark, setRemark] = useState<OutputRemarkState | null>(null)
  const [content, setContent] = useState<PreviewContent | null>(null)
  // 开关值只在新产出到达的那一刻读一次：改设置不该重建订阅、更不该把已开的抽屉收起来
  const autoOpenRef = useRef(autoOpen)
  useEffect(() => {
    autoOpenRef.current = autoOpen
  }, [autoOpen])
  const items = useMemo(
    () => bundles.flatMap((bundle) => bundle.artifacts.map((artifact) => ({ bundle, artifact }))),
    [bundles]
  )
  const active = items.find((item) => item.artifact.id === selected) ?? items[0]
  const docCount = useMemo(() => items.filter((item) => item.artifact.media !== 'url').length, [items])
  const urlCount = useMemo(() => items.filter((item) => item.artifact.media === 'url').length, [items])

  // 切会话：恢复这个标签自己的输出栏状态；没有记录就从头来
  useEffect(() => {
    setBundles([])
    const saved = sessionId ? outputUiBySession.get(sessionId) : undefined
    setOpen(saved?.open ?? false)
    // Map（本次运行内）优先，无记录时消费一次全局默认
    setMaximized(saved?.maximized ?? initialMaximized)
    setSelected(saved?.selected ?? '')
    setRemark(saved?.remark ?? null)
    if (!sessionId) return
    let alive = true
    window.clichilds
      .outputList(sessionId)
      .then((list) => {
        if (!alive) return
        setBundles(list)
        // 上次选中的产物还在就接着选中；不在了（列表刷新）回到最新一组的第一项
        if (saved?.selected && list.some((b) => b.artifacts.some((a) => a.id === saved.selected))) return
        const fallback = list.at(-1)?.artifacts[0]?.id ?? ''
        setSelected(fallback)
        rememberUi(sessionId, { selected: fallback })
      })
      .catch(() => undefined)
    const off = window.clichilds.onOutputsChanged((payload) => {
      if (!alive || payload.sessionId !== sessionId) return
      setBundles(payload.bundles)
      // 新产出永远把选中顶到最新一组的第一项，这是「定位这个文档」的关键；
      // 弹不弹抽屉则由设置开关决定。
      const newest = payload.bundles.at(-1)?.artifacts[0]?.id
      if (newest) {
        setSelected(newest)
        rememberUi(sessionId, { selected: newest })
      }
      if (autoOpenRef.current) {
        setOpen(true)
        rememberUi(sessionId, { open: true })
      }
    })
    return () => {
      alive = false
      off()
    }
  }, [sessionId])

  useEffect(() => {
    let alive = true
    if (!sessionId || !active) {
      setContent(null)
      return () => { alive = false }
    }
    window.clichilds
      .outputRead({ sessionId, artifactId: active.artifact.id })
      .then((value) => alive && setContent(value))
      .catch(() => alive && setContent({ media: 'markdown', text: '输出文件已被移动、删除或无法读取。' }))
    return () => { alive = false }
  }, [sessionId, active?.artifact.id])

  const setOpenPersist = (value: boolean): void => {
    setOpen(value)
    if (sessionId) rememberUi(sessionId, { open: value })
  }
  const setMaximizedPersist = (value: boolean): void => {
    setMaximized(value)
    if (sessionId) rememberUi(sessionId, { maximized: value })
  }
  const select = (artifactId: string): void => {
    setSelected(artifactId)
    if (sessionId) rememberUi(sessionId, { selected: artifactId })
  }
  const openRemark = (artifactId: string): void => {
    const next = { artifactId, minimized: false }
    setSelected(artifactId)
    setRemark(next)
    if (sessionId) rememberUi(sessionId, { selected: artifactId, remark: next })
  }
  const minimizeRemark = (): void => {
    if (!remark) return
    const next = { ...remark, minimized: true }
    setRemark(next)
    if (sessionId) rememberUi(sessionId, { remark: next })
  }
  const closeRemark = (): void => {
    setRemark(null)
    if (sessionId) rememberUi(sessionId, { remark: null })
  }

  return {
    sessionId,
    bundles,
    items,
    active,
    content,
    open,
    setOpen: setOpenPersist,
    maximized,
    setMaximized: setMaximizedPersist,
    select,
    remark,
    openRemark,
    minimizeRemark,
    closeRemark,
    docCount,
    urlCount,
    hasOutputs: items.length > 0
  }
}

/** 状态栏最右侧的输出入口；没有输出文件时不占位。计数用「图标 + 数字」，与变更入口同口径 */
export function OutputTrigger({ session }: { session: OutputSession }): JSX.Element | null {
  if (!session.hasOutputs) return null
  const parts: string[] = []
  if (session.docCount > 0) parts.push(`${session.docCount} 个文档`)
  if (session.urlCount > 0) parts.push(`${session.urlCount} 个网址`)
  return (
    <button
      className="output-trigger status-pill"
      title={`查看 CLI 产出的${parts.join(' · ')}`}
      onClick={() => session.setOpen(!session.open)}
    >
      {session.docCount > 0 ? (
        <>
          <IconDoc />
          <span className="status-count">{session.docCount}</span>
        </>
      ) : null}
      {session.urlCount > 0 ? (
        <>
          {session.docCount > 0 ? <span className="status-sep">·</span> : null}
          <IconLink />
          <span className="status-count">{session.urlCount}</span>
        </>
      ) : null}
    </button>
  )
}

/** 产出文档图标 */
export function IconDoc(): JSX.Element {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3.5 2.5h6.6l2.4 2.4v8.6H3.5z" />
      <path d="M10 2.6v2.6h2.5" />
      <path d="M5.8 7.6h4.4M5.8 10h3" />
    </svg>
  )
}

function IconLink(): JSX.Element {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="8" cy="8" r="6.1" strokeWidth="1.1" />
      <path d="M1.9 8h12.2M8 1.9c1.9 1.9 1.9 10.3 0 12.2M8 1.9c-1.9 1.9-1.9 10.3 0 12.2" strokeWidth="0.9" />
    </svg>
  )
}

/** 行内折叠操作（三个点）：竖排三个圆点 */
function IconDots(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <circle cx="8" cy="3.6" r="1.25" fill="currentColor" />
      <circle cx="8" cy="8" r="1.25" fill="currentColor" />
      <circle cx="8" cy="12.4" r="1.25" fill="currentColor" />
    </svg>
  )
}

/** 最大化：四角向外的箭头（与变更抽屉同一份图形口径） */
function IconExpand(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" fill="none" stroke="currentColor" strokeWidth="1" />
    </svg>
  )
}

/** 还原：四角向内的箭头 */
function IconRestore(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5" fill="none" stroke="currentColor" strokeWidth="1" />
    </svg>
  )
}

function Empty({ art }: { art: OutputItem }): JSX.Element {
  return (
    <div className="output-preview">
      <p className="hint" style={{ padding: 48, textAlign: 'center' }}>
        不可预览：{art.artifact.media === 'url' ? '不支持内联预览的网址' : '文件已不可读或不支持的格式'}
      </p>
    </div>
  )
}

/** 列表第一行的类型标记：文档 / 图片 / 视频 / 网址 */
const MEDIA_ICON: Record<OutputArtifact['media'], string> = {
  markdown: '≡',
  image: '▧',
  video: '▶',
  url: '🌐'
}

/** 列表第二行：产生该产物的 CLI 名与模型；模型没配就显示「默认」 */
function producerLine(bundle: OutputBundle): string {
  return `${bundle.producer.cliLabel} - ${bundle.producer.model ?? '默认'}`
}

const TIME_OPTS: Intl.DateTimeFormatOptions = {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
}

/** 该产物发布时间：列表里单独一行展示，悬停看完整时间 */
function publishedAt(bundle: OutputBundle): string {
  return new Date(bundle.createdAt).toLocaleString('zh-CN', TIME_OPTS)
}

/**
 * 产出列表的一行。单独抽成组件是为了让每行都能用自己的右键菜单
 * （hooks 不能写在 map 里）：产物路径已是绝对路径，直接存，不再过 pathResolve。
 */
function OutputRow({
  session,
  bundle,
  artifact
}: {
  session: OutputSession
  bundle: OutputBundle
  artifact: OutputArtifact
}): JSX.Element {
  const menu = useNoteMenu({
    workDir: bundle.workDir,
    target: {
      label: artifact.label,
      content: artifact.path
    }
  })
  const active = artifact.id === session.active?.artifact.id
  const rowRef = useRef<HTMLDivElement>(null)
  // 自动定位：新产出被选中后把这一行滚进可视区（已在视野内时 nearest 不会动）
  useEffect(() => {
    if (active) rowRef.current?.scrollIntoView({ block: 'nearest' })
  }, [active])
  return (
    <div
      ref={rowRef}
      className={`output-item ${active ? 'active' : ''}`}
      onContextMenu={menu.onContextMenu}
    >
      <button
        className="output-pick"
        onClick={() => session.select(artifact.id)}
        title={artifact.path}
      >
        <span>
          {bundle.source === 'reviewer' && <em className="output-src" title="子 CLI 输出">子</em>}
          {MEDIA_ICON[artifact.media]} {artifact.label}
        </span>
        <small>{producerLine(bundle)}</small>
        <small className="output-time" title={new Date(bundle.createdAt).toLocaleString()}>{publishedAt(bundle)}</small>
      </button>
      <OutputRowMenu session={session} artifact={artifact} />
      {menu.menu}
    </div>
  )
}

/**
 * 行右侧的折叠操作（三个点）：打开所在文件夹 / 复制文件地址 / 备注。
 * 弹层 portal 到 body 并按按钮右缘对齐 —— 左侧列表自身可滚动，内联定位会被裁掉。
 */
function OutputRowMenu({
  session,
  artifact
}: {
  session: OutputSession
  artifact: OutputArtifact
}): JSX.Element {
  const [pop, setPop] = useState<{ right: number; top: number } | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!pop) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setPop(null)
    }
    const onDown = (event: MouseEvent): void => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (trigger.current?.contains(target) || target.closest('.output-row-menu')) return
      setPop(null)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [pop])

  const isUrl = artifact.media === 'url'
  const copyPath = (): void => {
    void navigator.clipboard
      .writeText(artifact.path)
      .then(() => toastOk(isUrl ? '已复制网址' : '已复制文件地址'))
      .catch(() => toastFail('复制失败'))
  }
  const openLocation = (): void => {
    if (isUrl) {
      void window.clichilds.externalOpen(artifact.path)
      return
    }
    void window.clichilds
      .outputReveal({ sessionId: session.sessionId ?? '', artifactId: artifact.id })
      .catch((error: unknown) => toastFail(ipcErrorText(error)))
  }

  return (
    <>
      <button
        ref={trigger}
        className="output-row-act"
        title="更多操作"
        onClick={(e) => {
          e.stopPropagation()
          if (pop) {
            setPop(null)
            return
          }
          const box = trigger.current?.getBoundingClientRect()
          if (!box) return
          setPop({ right: window.innerWidth - box.right, top: box.bottom + 4 })
        }}
      >
        <IconDots />
      </button>
      {pop
        ? createPortal(
            <div
              className="notes-menu output-row-menu"
              style={{ right: pop.right, top: pop.top }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <button type="button" onClick={openLocation}>
                {isUrl ? '在浏览器中打开' : '打开所在文件夹'}
              </button>
              <button type="button" onClick={copyPath}>
                {isUrl ? '复制网址' : '复制文件地址'}
              </button>
              <button type="button" onClick={() => {
                setPop(null)
                session.openRemark(artifact.id)
              }}>
                备注
              </button>
            </div>,
            document.body
          )
        : null}
    </>
  )
}

/**
 * 查看栏底部的备注编辑框：跟着会话的 remark 状态走，产物已不在列表里就不显示。
 * 内容存成该产物工作目录下的「备注」类便签，按产物路径关联。
 */
function OutputRemarkEditor({ session }: { session: OutputSession }): JSX.Element | null {
  const remark = session.remark
  if (!remark || remark.minimized) return null
  const item = session.items.find((entry) => entry.artifact.id === remark.artifactId)
  if (!item) return null
  return (
    <RemarkEditor key={item.artifact.id} session={session} bundle={item.bundle} artifact={item.artifact} />
  )
}

/**
 * 备注编辑框：顶栏（产物名 备注 · 复制内容 · 复制文件地址 · 最小化 · 关闭）+ 正文区。
 * Ctrl+S 保存；有关闭确认的是「未保存修改」，三选一（保存并关闭 / 不保存 / 取消）。
 */
function RemarkEditor({
  session,
  bundle,
  artifact
}: {
  session: OutputSession
  bundle: OutputBundle
  artifact: OutputArtifact
}): JSX.Element {
  const notes = useNotes()
  // 备注便签按产物路径关联：同一份产物无论在哪个会话里发布，备注都是同一份
  const existing = notes.find((note) => note.kind === 'remark' && note.remark?.path === artifact.path)
  const noteIdRef = useRef<string | null>(existing?.id ?? null)
  const [text, setText] = useState(() => remarkDrafts.get(artifact.path) ?? existing?.content ?? '')
  const [savedText, setSavedText] = useState(() => existing?.content ?? '')
  const [busy, setBusy] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const dirty = text !== savedText

  // 打开就落光标：备注框是从「备注」菜单点开的，用户下一步就是写
  useEffect(() => {
    areaRef.current?.focus()
  }, [])

  const onText = (value: string): void => {
    setText(value)
    remarkDrafts.set(artifact.path, value)
  }

  const save = async (): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    try {
      // 保存时再查一次：底部抽屉与最大化抽屉可能同时挂着同一个产物的编辑框，
      // 或者备注已在别处建好 —— 查到就转为更新，避免同一产物出现两条备注。
      const found = notes.find((note) => note.kind === 'remark' && note.remark?.path === artifact.path)
      if (noteIdRef.current) {
        await window.clichilds.notesUpdate({ id: noteIdRef.current, content: text })
      } else if (found) {
        await window.clichilds.notesUpdate({ id: found.id, content: text })
        noteIdRef.current = found.id
      } else {
        const note = await window.clichilds.notesAdd({
          workDir: bundle.workDir,
          kind: 'remark',
          content: text,
          title: `${artifact.label} 备注`,
          remark: { path: artifact.path, label: artifact.label, media: artifact.media }
        })
        noteIdRef.current = note.id
      }
      setSavedText(text)
      remarkDrafts.delete(artifact.path)
      toastOk('备注已保存')
      return true
    } catch (error) {
      const message = ipcErrorText(error)
      // 备注便签在别处被删了：清掉引用，下一次保存重新建一条
      if (noteIdRef.current && message.includes('不存在')) noteIdRef.current = null
      toastFail(message)
      return false
    } finally {
      setBusy(false)
    }
  }

  const requestClose = (): void => {
    if (dirty) {
      setConfirmClose(true)
      return
    }
    session.closeRemark()
  }

  return (
    <section
      className="output-remark"
      onKeyDown={(event) => {
        if (event.ctrlKey && !event.altKey && event.key.toLowerCase() === 's') {
          event.preventDefault()
          event.stopPropagation()
          if (!event.nativeEvent.isComposing) void save()
        }
      }}
    >
      <header className="output-remark-head">
        <b className="output-remark-title" title={`${artifact.label} 备注`}>
          {artifact.label} 备注
        </b>
        {dirty ? <span className="output-remark-dirty">未保存</span> : null}
        <span className="spacer" />
        <button type="button" onClick={() => {
          void navigator.clipboard
            .writeText(text)
            .then(() => toastOk('已复制备注内容'))
            .catch(() => toastFail('复制失败'))
        }}>复制内容</button>
        <button type="button" onClick={() => {
          void navigator.clipboard
            .writeText(artifact.path)
            .then(() => toastOk(artifact.media === 'url' ? '已复制网址' : '已复制文件地址'))
            .catch(() => toastFail('复制失败'))
        }}>复制文件地址</button>
        <button type="button" className="output-remark-min" onClick={session.minimizeRemark} title="最小化（草稿保留，点行内「备注」可展开）">
          —
        </button>
        <button type="button" className="output-remark-min" onClick={requestClose} title="关闭">
          ✕
        </button>
      </header>
      <textarea
        ref={areaRef}
        className="output-remark-area"
        value={text}
        disabled={busy}
        placeholder="记录这份产出的备注…（Ctrl+S 保存）"
        onChange={(e) => onText(e.target.value)}
      />
      {confirmClose
        ? createPortal(
            <div
              className="picker-overlay"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget) setConfirmClose(false)
              }}
            >
              <div className="picker-panel confirm" role="dialog" aria-modal="true" aria-label="关闭备注">
                <div className="picker-head">
                  <h2>备注尚未保存</h2>
                </div>
                <p className="hint">
                  「{artifact.label}」的备注有未保存的修改。
                </p>
                <div className="picker-foot">
                  <span className="spacer" />
                  <button onClick={() => setConfirmClose(false)}>取消</button>
                  <button onClick={() => {
                    remarkDrafts.delete(artifact.path)
                    session.closeRemark()
                  }}>不保存</button>
                  <button
                    className="primary"
                    onClick={() => {
                      void save().then((ok) => {
                        if (ok) session.closeRemark()
                      })
                    }}
                  >
                    保存并关闭
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )
        : null}
    </section>
  )
}

/** 左侧产出列表（搜索框 + 行）：底部抽屉与整屏抽屉共用同一份 */
function OutputListNav({ session }: { session: OutputSession }): JSX.Element {
  const [query, setQuery] = useState('')
  const keyword = query.trim().toLowerCase()
  const visible = keyword
    ? session.items.filter(({ bundle, artifact }) => {
        const haystack = `${artifact.label}\n${artifact.path}\n${producerLine(bundle)}`.toLowerCase()
        return haystack.includes(keyword)
      })
    : session.items
  return (
    <nav className="output-list">
      <div className="output-search">
        <input
          type="search"
          placeholder="搜索输出…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {visible.map(({ bundle, artifact }) => (
        <OutputRow key={artifact.id} session={session} bundle={bundle} artifact={artifact} />
      ))}
      {visible.length === 0 && <p className="hint output-search-empty">没有匹配的输出</p>}
    </nav>
  )
}

/** 底部输出抽屉：左侧文件列表，右侧预览（可带备注编辑框），标题栏右侧 最大化 + 收起 */
export function OutputDrawer({
  session,
  savedHeight,
  onHeight
}: {
  session: OutputSession
  /** 上次拖到的高度（px，来自配置） */
  savedHeight: number
  /** 松手时把最终高度交出去落盘 */
  onHeight: (height: number) => void
}): JSX.Element | null {
  const { height, resize } = useDrawerHeight(savedHeight, 180, 0.7, onHeight)
  const previewMenu = useNoteMenu({
    workDir: session.active?.bundle.workDir,
    selectionCopyLabel: '复制选中'
  })
  if (!session.open || !session.active || session.maximized) return null

  return (
    <section className="output-drawer" style={{ height }}>
      <div className="output-resizer" onPointerDown={resize} />
      <header className="output-head">
        <b>输出</b>
        <span className="hint">{session.bundles.length} 组 · {session.docCount} 文档{session.urlCount > 0 ? ` · ${session.urlCount} 网址` : ''}</span>
        <span className="spacer" />
        <button className="output-min" onClick={() => session.setMaximized(true)} title="整屏查看当前文档">
          <IconExpand />
        </button>
        <button className="output-min" onClick={() => session.setOpen(false)} title="收起输出栏">
          —
        </button>
      </header>
      <div className="output-body">
        <OutputListNav session={session} />
        <div className="output-preview-col">
          <article className="output-preview" onContextMenu={previewMenu.onContextMenu}>
            <PreviewContentArea session={session} />
          </article>
          <OutputRemarkEditor session={session} />
        </div>
        {previewMenu.menu}
      </div>
    </section>
  )
}

/** 整屏抽屉：盖住工作区、高度撑满（与变更浮窗同一布局），左侧列表还在，可连续换文档看；标题栏右侧 备注 + 还原 + 关闭 */
export function OutputMaxDrawer({
  session,
  onClose
}: {
  session: OutputSession
  /** 「—」整体收起；工作台里传入它，顺带清理停靠面板状态 */
  onClose?: () => void
}): JSX.Element | null {
  const previewMenu = useNoteMenu({
    workDir: session.active?.bundle.workDir,
    selectionCopyLabel: '复制选中'
  })
  if (!session.maximized || !session.active) return null
  const active = session.active
  return (
    <aside className="output-max">
      <header className="output-head">
        <b>输出</b>
        <span className="hint" title={active.artifact.path}>
          {active.artifact.label} · {producerLine(active.bundle)}
        </span>
        <span className="spacer" />
        <button className="output-min" onClick={() => session.openRemark(active.artifact.id)} title="为当前文档写备注">
          备注
        </button>
        <button className="output-min" onClick={() => session.setMaximized(false)} title="还原到下方输出栏">
          <IconRestore />
        </button>
        <button
          className="output-min"
          onClick={() => {
            if (onClose) {
              onClose()
              return
            }
            session.setMaximized(false)
            session.setOpen(false)
          }}
          title="关闭输出浮窗"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </header>
      <div className="output-body">
        <OutputListNav session={session} />
        <div className="output-preview-col">
          <article className="output-preview" onContextMenu={previewMenu.onContextMenu}>
            <PreviewContentArea session={session} />
          </article>
          <OutputRemarkEditor session={session} />
        </div>
        {previewMenu.menu}
      </div>
    </aside>
  )
}

function PreviewContentArea({ session }: { session: OutputSession }): JSX.Element {
  const content = session.content
  const active = session.active
  const [zoom, setZoom] = useState<{ src: string; alt: string } | null>(null)
  if (!content || !active) return <div className="hint" style={{ padding: 24 }}>读取中…</div>
  const lightbox = zoom ? <ImageZoom key={zoom.src} src={zoom.src} alt={zoom.alt} onClose={() => setZoom(null)} /> : null

  if (content.media === 'url') {
    const url = content.text ?? active.artifact.path
    if (!url) return <Empty art={active} />
    return <UrlPreview url={url} title={active.artifact.label} />
  }

  // 视频走主进程的流式协议：地址里只有 artifactId，字节不经过 IPC
  if (content.media === 'video') {
    if (!content.url) return <Empty art={active} />
    return (
      <div className="output-video">
        <video src={content.url} controls preload="metadata" />
      </div>
    )
  }

  if (content.media === 'image' && content.dataUrl) {
    const src = content.dataUrl
    return (
      <>
        <img
          className="output-zoomable"
          src={src}
          alt={active.artifact.label}
          title="点击放大"
          onClick={() => setZoom({ src, alt: active.artifact.label })}
        />
        {lightbox}
      </>
    )
  }

  return (
    <>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={{
          a: ({ href, children }) => (
            <a href={href} onClick={(e) => {
              e.preventDefault()
              if (href && /^https?:\/\//i.test(href)) void window.clichilds.externalOpen(href)
            }}>{children}</a>
          ),
          img: ({ src, alt }) => (
            <MdImage
              sessionId={session.sessionId ?? ''}
              artifactId={active.artifact.id}
              src={src}
              alt={alt}
              onZoom={(url) => setZoom({ src: url, alt: alt ?? active.artifact.label })}
            />
          )
        }}
      >
        {content.text ?? '读取中…'}
      </ReactMarkdown>
      {lightbox}
    </>
  )
}

/** 点开的图片：覆盖整窗，滚轮缩放、拖动平移、双击复位，点空白处或按 Esc 关闭 */
function ImageZoom({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }): JSX.Element {
  /** scale 为倍数，x/y 是拖动平移量 */
  const [zoom, setZoom] = useState({ scale: 1, x: 0, y: 0 })
  const boxRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // 滚轮缩放必须用原生监听：React 的 wheel 是 passive，preventDefault 不生效会连带滚动外层
  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12
      setZoom((prev) => {
        const next = Math.min(8, Math.max(0.2, prev.scale * factor))
        // 回到 1 倍以内就顺手归位，避免缩小时图片漂出视野
        return next <= 1 ? { scale: next, x: 0, y: 0 } : { ...prev, scale: next }
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  return (
    <div className="image-zoom" ref={boxRef} title="点击空白处关闭" onClick={onClose}>
      <div
        className="image-zoom-content"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => {
          if (e.button !== 0 || zoom.scale <= 1) return
          e.currentTarget.setPointerCapture(e.pointerId)
          dragRef.current = { x: e.clientX, y: e.clientY }
        }}
        onPointerMove={(e) => {
          const start = dragRef.current
          if (!start) return
          const dx = e.clientX - start.x
          const dy = e.clientY - start.y
          dragRef.current = { x: e.clientX, y: e.clientY }
          setZoom((prev) => ({ ...prev, x: prev.x + dx, y: prev.y + dy }))
        }}
        onPointerUp={() => {
          dragRef.current = null
        }}
        onPointerCancel={() => {
          dragRef.current = null
        }}
        onDoubleClick={() => setZoom({ scale: 1, x: 0, y: 0 })}
      >
        <img
          src={src}
          alt={alt}
          className="image-zoom-img"
          style={{
            transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`,
            cursor: zoom.scale > 1 ? 'grab' : 'zoom-out'
          }}
          draggable={false}
        />
        <div className="image-zoom-hint">
          {Math.round(zoom.scale * 100)}% · 滚轮缩放 · 拖动平移 · 双击复位
        </div>
      </div>
    </div>
  )
}

/** Markdown 内的图片经主进程做工作目录边界校验后返回 data URL，renderer 不碰 file:// */
function MdImage(props: {
  sessionId: string
  artifactId: string
  src?: string
  alt?: string
  onZoom: (url: string) => void
}): JSX.Element {
  const [state, setState] = useState<{ url?: string; error?: string }>({})
  useEffect(() => {
    let alive = true
    if (!props.artifactId || !props.src) {
      setState({ error: '缺少图片路径' })
      return () => { alive = false }
    }
    setState({})
    window.clichilds.outputAsset({ sessionId: props.sessionId, artifactId: props.artifactId, src: props.src })
      .then((value) => alive && setState({ url: value.dataUrl }))
      .catch((e: unknown) => {
        if (!alive) return
        const message = (e instanceof Error ? e.message : String(e))
          .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
        setState({ error: message })
      })
    return () => { alive = false }
  }, [props.sessionId, props.artifactId, props.src])
  if (state.url) {
    const url = state.url
    return (
      <img
        className="output-zoomable"
        src={url}
        alt={props.alt ?? ''}
        title="点击放大"
        onClick={() => props.onZoom(url)}
      />
    )
  }
  return (
    <span className="md-image-hint">
      [图片：{props.alt || props.src || '未知'}{state.error ? ` · ${state.error}` : ' 解析中…'}]
    </span>
  )
}

/**
 * 产出右侧停靠面板内容组件：
 * 将产出文档列表与预览区嵌入右侧面板，支持搜索、选择文档、编辑备注以及整屏查看。
 */
export function OutputDockContent({
  session,
  onClose
}: {
  session: OutputSession
  onClose: () => void
}): JSX.Element {
  const previewMenu = useNoteMenu({
    workDir: session.active?.bundle.workDir,
    selectionCopyLabel: '复制选中'
  })

  return (
    <div className="dock-content output-dock">
      <header className="dock-head output-dock-head">
        <div className="dock-head-title">
          <IconDoc />
          <b>输出</b>
          <span className="hint">
            {session.bundles.length} 组 · {session.docCount} 文档{session.urlCount > 0 ? ` · ${session.urlCount} 网址` : ''}
          </span>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="dock-tool-btn"
          onClick={() => session.setMaximized(true)}
          disabled={!session.active}
          title="整屏查看当前文档"
        >
          <IconExpand />
        </button>
        <button
          type="button"
          className="dock-tool-btn close"
          onClick={onClose}
          title="收起输出面板"
        >
          ✕
        </button>
      </header>
      <div className="output-body output-dock-body">
        <OutputListNav session={session} />
        {session.active && (
          <div className="output-preview-col">
            <article className="output-preview" onContextMenu={previewMenu.onContextMenu}>
              <PreviewContentArea session={session} />
            </article>
            <OutputRemarkEditor session={session} />
          </div>
        )}
        {previewMenu.menu}
      </div>
    </div>
  )
}
