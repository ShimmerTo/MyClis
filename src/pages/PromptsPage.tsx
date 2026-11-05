import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, UIEvent as ReactUIEvent } from 'react'
import { createPortal } from 'react-dom'
import { PROMPT_HISTORY_MAX_VERSIONS, PROMPT_HISTORY_MERGE_WINDOW_MS, PROMPT_OPTIMIZE_MAX_RUNNING } from '@shared/types'
import type { PromptHistoryContent, PromptHistoryEntry, PromptInfo, PromptOptimizeJob, PromptTag } from '@shared/types'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { ModalFrame } from '../components/approval'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { MarkdownView } from '../components/MarkdownView'
import { PromptOptimizePendingModal, PromptOptimizeProfileModal } from '../components/PromptOptimizeModals'
import { toast, toastOk, toastFail } from '../components/ToastHost'
import { ipcErrorText } from '../notes'
import { refreshPromptOptimizeReadyCount, useSettings } from '../store'

interface Props {
  onNav: (v: View) => void
}

const MD_EXT = /\.md$/i
const AUTOSAVE_DELAY = 700
/** 分栏同步滚动：程序性写入对侧后这段时间内忽略对侧 scroll，防止两边互相追着跑 */
const SCROLL_SYNC_LOCK_MS = 150
/** 历史合并窗口按分钟展示，文案与主进程留档策略共用同一常量 */
const HISTORY_MERGE_MINUTES = Math.round(PROMPT_HISTORY_MERGE_WINDOW_MS / 60000)

/** 知识编辑器的三种形态：纯预览、编辑+预览分栏、纯编辑 */
type EditorMode = 'preview' | 'split' | 'edit'

/** 未保存切换的目标：切换标签筛选，或切换具体文档 */
type PendingSwitch = { kind: 'tag'; next: string } | { kind: 'doc'; next: string }

/** 「未打标签」筛选值：与标签 id 不会冲突 */
const UNTAGGED_FILTER = '__untagged__'

/** 列表展示名：去掉 .md 后缀，扩展名单独用徽标显示 */
function promptTitle(name: string): string {
  return name.replace(MD_EXT, '')
}

/** 一份知识是否命中当前筛选：空串 = 全部，UNTAGGED_FILTER = 未打标签，其余按标签 id */
function matchesFilter(item: PromptInfo, filter: string): boolean {
  if (!filter) return true
  if (filter === UNTAGGED_FILTER) return item.tags.length === 0
  return item.tags.some((tag) => tag.id === filter)
}

/** 统一按名称排序，保存 / 新建 / 重命名后保持列表稳定 */
function sortPrompts(items: PromptInfo[]): PromptInfo[] {
  return [...items].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
}

/** 文件大小按 UTF-8 字节数展示 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

/** 列表修改时间只展示到分钟，减少噪音 */
function formatTime(ms: number): string {
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
}

/** 历史版本时间精确到秒，跨年补年份；同一天的多个版本才能区分开 */
function formatHistoryTime(ms: number): string {
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('zh-CN', {
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  })
}

type SaveStatus = 'idle' | 'loading' | 'saving' | 'saved' | 'error'

interface CopyMenuProps {
  item: PromptInfo
  /** 复制内容进行中：禁用菜单项避免并发读盘 */
  busy: boolean
  onCopyPath: (item: PromptInfo) => void
  onCopyContent: (item: PromptInfo) => void
}

/**
 * 行内复制菜单：portal 到 body + fixed 定位，复用 .notes-menu 皮肤。
 * 列表在 .prompts-list-scroll 里滚动，内联绝对定位会被裁剪，只能挂到 body；
 * 滚动（capture）、外部点击、Esc 均可关闭，Esc 关闭后焦点回到触发按钮。
 */
function CopyMenu(props: CopyMenuProps): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useEffect(() => {
    if (!pos) return
    const close = (): void => setPos(null)
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setPos(null)
      // 菜单已卸载，但触发按钮还在列表里，焦点必须还回去
      requestAnimationFrame(() => triggerRef.current?.focus())
    }
    const onDown = (event: MouseEvent): void => {
      if (menuRef.current?.contains(event.target as Node)) return
      // 触发按钮交给 onClick 的 toggle 处理；这里先关会让 click 看到 null 又把菜单打开
      if (triggerRef.current?.contains(event.target as Node)) return
      close()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    // 任意容器滚动都会让 fixed 菜单与按钮脱位，直接关闭
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('scroll', close, true)
    }
  }, [pos])

  // 渲染后按实际尺寸做右侧与底部越界 clamp
  useEffect(() => {
    if (!pos) return
    const box = menuRef.current?.getBoundingClientRect()
    if (!box) return
    const left = Math.max(8, Math.min(pos.left, window.innerWidth - box.width - 8))
    const top = Math.max(8, Math.min(pos.top, window.innerHeight - box.height - 8))
    if (left !== pos.left || top !== pos.top) setPos({ left, top })
  }, [pos])

  // 打开后把焦点送进菜单：键盘用户无需绕整页 Tab 才能操作
  const open = pos !== null
  useEffect(() => {
    if (!open) return
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
  }, [open])

  // 菜单项执行后收起菜单并把焦点还给触发按钮（标准菜单语义）
  const closeAndRefocus = (): void => {
    setPos(null)
    requestAnimationFrame(() => triggerRef.current?.focus())
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="prompts-row-icon"
        aria-label={`复制「${promptTitle(props.item.name)}」的地址或内容`}
        aria-haspopup="menu"
        aria-expanded={pos !== null}
        title="复制地址或内容"
        onClick={() => {
          if (pos) {
            setPos(null)
            return
          }
          const box = triggerRef.current?.getBoundingClientRect()
          if (!box) return
          setPos({ left: box.left, top: box.bottom + 4 })
        }}
      >
        <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M5.5 2.5h6a1 1 0 0 1 1 1v8M3.5 5.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      </button>
      {pos &&
        createPortal(
          <div
            ref={menuRef}
            className="notes-menu prompts-copy-menu"
            role="menu"
            aria-label="复制"
            style={{ left: pos.left, top: pos.top }}
          >
            <button type="button" role="menuitem" onClick={() => { closeAndRefocus(); props.onCopyPath(props.item) }}>
              复制文件地址
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={props.busy}
              onClick={() => { closeAndRefocus(); props.onCopyContent(props.item) }}
            >
              {props.busy ? '读取中…' : '复制内容'}
            </button>
          </div>,
          document.body
        )}
    </>
  )
}

/**
 * 知识库：顶部按标签切换，下方直接浏览与编辑 Markdown 知识文档。
 * 编排的 CLI 执行 / 判断节点按名称引用，执行时自动把全文内联进任务。
 * 所有改动自动保存到应用数据目录的 prompts/ 下。
 */
export default function PromptsPage({ onNav }: Props): JSX.Element {
  const [items, setItems] = useState<PromptInfo[]>([])
  const [tags, setTags] = useState<PromptTag[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [content, setContent] = useState('')
  const [savedContent, setSavedContent] = useState('')
  const [status, setStatus] = useState<SaveStatus>('idle')
  const [error, setError] = useState('')
  // 自动保存成功后左侧条目闪一圈描边；token 保证同名连续保存也能重启动画
  const [savedFlash, setSavedFlash] = useState<{ name: string; token: number } | null>(null)
  const flashTimerRef = useRef<number | null>(null)
  // 读取失败时禁止编辑：否则空编辑器会诱使用户输入，自动保存再整文件覆盖原正文
  const [readFailed, setReadFailed] = useState(false)

  // 标签筛选：tagFilter 决定展示哪个标签下的文档，空表示全部知识，UNTAGGED_FILTER 表示未打标签
  const [tagFilter, setTagFilter] = useState('')

  const [creating, setCreating] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createTagIds, setCreateTagIds] = useState<string[]>([])
  const [createError, setCreateError] = useState('')
  const [createBusy, setCreateBusy] = useState(false)

  // 标签管理：新建 / 改名共用一个小弹窗，删除走 ConfirmDialog
  const [tagEdit, setTagEdit] = useState<{ mode: 'create' } | { mode: 'rename'; tag: PromptTag } | null>(null)
  const [tagName, setTagName] = useState('')
  const [tagError, setTagError] = useState('')
  const [tagBusy, setTagBusy] = useState(false)
  const [pendingTagDelete, setPendingTagDelete] = useState<string | null>(null)

  // 单篇知识的标签勾选弹窗
  const [tagPickerOpen, setTagPickerOpen] = useState(false)
  const [tagPickerSelected, setTagPickerSelected] = useState<string[]>([])
  const [tagPickerNewName, setTagPickerNewName] = useState('')
  const [tagPickerError, setTagPickerError] = useState('')
  const [tagPickerBusy, setTagPickerBusy] = useState(false)

  // 搜索：名称+正文防抖（约250ms）请求，序号ref防竞态，失败回退为仅按名称本地过滤
  const [search, setSearch] = useState('')
  const [searchHits, setSearchHits] = useState<string[] | null>(null)
  const [searchFailed, setSearchFailed] = useState(false)
  const [searching, setSearching] = useState(false)
  const searchSeqRef = useRef(0)
  const searchTimerRef = useRef<number | null>(null)
  const [mode, setMode] = useState<EditorMode>('preview')

  const [renaming, setRenaming] = useState(false)
  const [renameName, setRenameName] = useState('')
  const [renameError, setRenameError] = useState('')
  const [renameBusy, setRenameBusy] = useState(false)

  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  // 保存失败后的出口：放弃未落盘修改
  const [pendingAbandon, setPendingAbandon] = useState(false)
  // 切换标签或文档时的未保存拦截三选确认
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(null)
  const [switchBusy, setSwitchBusy] = useState(false)
  // 首屏单次自动打开第一篇文档
  const didInitOpenRef = useRef(false)

  // 历史版本弹窗：按当前知识读取，选中版本先预览；恢复前就地二次确认
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyName, setHistoryName] = useState('')
  const [historyEntries, setHistoryEntries] = useState<PromptHistoryEntry[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [historySelected, setHistorySelected] = useState('')
  const [historyPreview, setHistoryPreview] = useState<PromptHistoryContent | null>(null)
  const [historyPreviewLoading, setHistoryPreviewLoading] = useState(false)
  const [historyRestoring, setHistoryRestoring] = useState(false)
  const [historyArmed, setHistoryArmed] = useState('')

  // 格式优化：任务列表由 IPC 广播驱动，弹窗开关只存目标名，避免多处持有过期 job 快照
  const [optJobs, setOptJobs] = useState<PromptOptimizeJob[]>([])
  const [optimizeTarget, setOptimizeTarget] = useState<string | null>(null)
  const [pendingOpen, setPendingOpen] = useState(false)
  const [initialJobId, setInitialJobId] = useState<string | null>(null)
  const [armedDiscardId, setArmedDiscardId] = useState<string | null>(null)
  const [armedApplyId, setArmedApplyId] = useState<string | null>(null)
  const [copyContentBusy, setCopyContentBusy] = useState(false)
  // 页面挂载时刻：只有其后完成的任务才弹「已生成优化草稿」，避免进页就被历史任务刷屏
  const mountAtRef = useRef(0)
  // 已 toast 过的 ready 任务：ref 去重兼容 StrictMode 双挂载与事件先于首次 list 返回
  const readyNotifiedRef = useRef<Set<string>>(new Set())

  const { cfg, clis } = useSettings()

  const selectedRef = useRef<string | null>(null)
  const contentRef = useRef('')
  const savedContentRef = useRef('')
  const readFailedRef = useRef(false)
  const timerRef = useRef<number | null>(null)
  const pendingRef = useRef<{ name: string; content: string } | null>(null)
  const saveChainRef = useRef<Promise<void>>(Promise.resolve())
  const loadSeqRef = useRef(0)
  // 历史版本列表 / 预览的请求序号：关闭弹窗或切换知识后，在途响应一律作废
  const historySeqRef = useRef(0)
  const historyListSeqRef = useRef(0)

  // 分栏同步滚动：两侧各持一个滚动容器，程序写入对侧时记时间戳，避免来回抖动
  const editorScrollRef = useRef<HTMLTextAreaElement>(null)
  const previewScrollRef = useRef<HTMLDivElement>(null)
  const scrollLockRef = useRef<{ el: HTMLElement | null; at: number }>({ el: null, at: 0 })
  const scrollRafRef = useRef<number | null>(null)
  const scrollPairRef = useRef<{ src: HTMLElement; dst: HTMLElement } | null>(null)

  // 连续保存的 toast 节流（约 1500ms），窗口内连续自动保存合并为一条，避免刷屏
  const lastSaveToastAtRef = useRef(0)
  const saveToastTimerRef = useRef<number | null>(null)
  const lastSavedNameRef = useRef('')

  const notifySaveSuccess = useCallback((name: string) => {
    const now = Date.now()
    const elapsed = now - lastSaveToastAtRef.current
    lastSavedNameRef.current = name

    if (elapsed >= 1500) {
      if (saveToastTimerRef.current !== null) {
        window.clearTimeout(saveToastTimerRef.current)
        saveToastTimerRef.current = null
      }
      lastSaveToastAtRef.current = now
      toastOk(`已保存「${promptTitle(name)}」`)
    } else if (saveToastTimerRef.current === null) {
      saveToastTimerRef.current = window.setTimeout(() => {
        saveToastTimerRef.current = null
        lastSaveToastAtRef.current = Date.now()
        toastOk(`已保存「${promptTitle(lastSavedNameRef.current)}」`)
      }, 1500 - elapsed)
    }
  }, [])

  /** 串行保存，避免快速输入时旧请求后落盘把新内容覆盖 */
  const runSave = useCallback((job: { name: string; content: string }): Promise<boolean> => {
    if (selectedRef.current === job.name) {
      setStatus('saving')
      setError('')
    }
    const task = saveChainRef.current
      .then(() => window.clichilds.promptSave(job))
      .then((saved) => {
        setItems((prev) =>
          sortPrompts(
            prev.map((item) =>
              item.name === job.name
                ? { ...item, size: new TextEncoder().encode(saved.content).length, updatedAt: saved.updatedAt }
                : item
            )
          )
        )
        // 保存成功后闪一下左侧对应条目：连续保存时换 token 重建动画节点，动画从头再跑
        const token = Date.now()
        setSavedFlash({ name: job.name, token })
        if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
        flashTimerRef.current = window.setTimeout(() => {
          setSavedFlash(null)
          flashTimerRef.current = null
        }, 1600)
        if (selectedRef.current === job.name) {
          // 记录磁盘上的真实内容，供 flushPending 判断是否还有未落盘改动
          savedContentRef.current = job.content
          setSavedContent(job.content)
          if (contentRef.current === job.content) {
            setStatus('saved')
          } else {
            // 保存期间又输入了新内容：保持未保存态，等下一轮防抖继续写
            setStatus('idle')
          }
        }
        notifySaveSuccess(job.name)
        return true
      })
      .catch((err: unknown) => {
        if (selectedRef.current === job.name) {
          setStatus('error')
          setError(`保存失败：${ipcErrorText(err)}`)
        }
        toastFail(`保存知识失败：${ipcErrorText(err)}`)
        return false
      })
    saveChainRef.current = task.then(() => undefined)
    return task
  }, [])

  /**
   * 立即写下当前所有未落盘改动，并等待队列清空；返回 false 表示保存失败，调用方应放弃切换/改名。
   * 以编辑器当前内容与 savedContentRef 比对（而不是只认防抖 pending），
   * 这样自动保存失败后，Ctrl+S、切换、新建、改名都能重新尝试同一份内容。
   */
  const flushPending = useCallback(async (): Promise<boolean> => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    pendingRef.current = null
    // 先等已发出的写入落盘，再决定是否还需要补写
    await saveChainRef.current
    const name = selectedRef.current
    if (!name || readFailedRef.current) return true
    const current = contentRef.current
    if (current === savedContentRef.current) return true
    return runSave({ name, content: current })
  }, [runSave])

  /** 放弃当前未落盘修改：恢复到最后一次成功保存的内容（保存失败后的出口） */
  const discardChanges = (): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    pendingRef.current = null
    contentRef.current = savedContentRef.current
    setContent(savedContentRef.current)
    setError('')
    setStatus('saved')
  }

  /** 关闭历史弹窗并作废所有在途列表/预览请求，避免旧响应写进下一次弹窗 */
  const closeHistory = (): void => {
    historyListSeqRef.current += 1
    historySeqRef.current += 1
    setHistoryOpen(false)
    setHistoryEntries([])
    setHistorySelected('')
    setHistoryPreview(null)
    setHistoryPreviewLoading(false)
    setHistoryError('')
    setHistoryArmed('')
    setHistoryLoading(false)
  }

  /** 清空当前编辑态：删除成功或确认文件已不在磁盘上时调用 */
  const clearEditor = (): void => {
    selectedRef.current = null
    contentRef.current = ''
    savedContentRef.current = ''
    readFailedRef.current = false
    setSelected(null)
    setContent('')
    setSavedContent('')
    setReadFailed(false)
    setStatus('idle')
    setError('')
    setRenaming(false)
    closeHistory()
  }

  const openPrompt = useCallback(async (name: string): Promise<void> => {
    const seq = ++loadSeqRef.current
    closeHistory()
    setStatus('loading')
    setError('')
    try {
      const file = await window.clichilds.promptRead(name)
      if (loadSeqRef.current !== seq) return
      selectedRef.current = file.name
      contentRef.current = file.content
      savedContentRef.current = file.content
      readFailedRef.current = false
      setSelected(file.name)
      setContent(file.content)
      setSavedContent(file.content)
      setReadFailed(false)
      setStatus('saved')
    } catch (err) {
      if (loadSeqRef.current !== seq) return
      // 读取失败时保留选中项只用于展示错误与重试，禁止编辑，避免覆盖仍可能存在但暂时读不到的原文件
      selectedRef.current = name
      contentRef.current = ''
      savedContentRef.current = ''
      readFailedRef.current = true
      setSelected(name)
      setContent('')
      setSavedContent('')
      setReadFailed(true)
      setStatus('error')
      setError(`读取失败：${ipcErrorText(err)}`)
    }
  }, [])

  useEffect(() => {
    let alive = true
    void Promise.all([window.clichilds.promptList(), window.clichilds.promptTagList()])
      .then(([list, tagList]) => {
        if (!alive) return
        setItems(sortPrompts(list))
        setTags(tagList)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setLoading(false)
        setLoadError(`读取知识列表失败：${ipcErrorText(err)}`)
      })
    return () => {
      alive = false
    }
  }, [])

  // 首屏加载完成后自动打开第一篇文档（单次执行，禁止监听 tagFilter 反复打开）
  useEffect(() => {
    if (didInitOpenRef.current) return
    if (loading || loadError || items.length === 0) return
    didInitOpenRef.current = true
    if (selectedRef.current !== null) return
    const first = items.find((item) => matchesFilter(item, tagFilter))
    if (first) {
      void openPrompt(first.name)
    }
  }, [loading, loadError, items, openPrompt])

  // 离开页面时补写最后一个未落盘版本：复用与切换一致的判据（保存失败的改动也要补写），
  // 并排进同一条串行链，避免与在飞写入并发导致旧内容后落盘覆盖新内容。
  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      pendingRef.current = null
      const name = selectedRef.current
      if (!name || readFailedRef.current) return
      const current = contentRef.current
      if (current === savedContentRef.current) return
      saveChainRef.current = saveChainRef.current
        .then(() => window.clichilds.promptSave({ name, content: current }))
        .then(() => undefined)
        .catch(() => undefined)
    },
    []
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void flushPending()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [flushPending])

  // 保存闪光、保存toast与搜索防抖定时器跟着页面卸载一起收掉，避免对已卸载组件 setState 或残留异步动作
  useEffect(() => () => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
    if (saveToastTimerRef.current !== null) window.clearTimeout(saveToastTimerRef.current)
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current)
  }, [])

  // 优化任务订阅：首次 list 兜底 + 变更广播；窗口未 ready 时事件可能丢失，以 list 为准
  useEffect(() => {
    mountAtRef.current = Date.now()
    let alive = true
    // 广播载荷已是完整列表：一旦先到，首次 list 的旧快照就不能再覆盖它
    let gotEvent = false
    const off = window.clichilds.onPromptOptimizeChanged((jobs) => {
      if (!alive) return
      gotEvent = true
      setOptJobs(jobs)
      for (const job of jobs) {
        if (job.status !== 'ready') continue
        if (!(job.finishedAt ?? 0) || job.finishedAt! <= mountAtRef.current) continue
        if (readyNotifiedRef.current.has(job.id)) continue
        readyNotifiedRef.current.add(job.id)
        toastOk(`「${promptTitle(job.promptName)}」已生成优化草稿，待确认`)
      }
    })
    void window.clichilds
      .promptOptimizeList()
      .then((jobs) => {
        if (alive && !gotEvent) setOptJobs(jobs)
      })
      .catch(() => undefined)
    return () => {
      alive = false
      off()
    }
  }, [])

  const readyJobs = useMemo(() => optJobs.filter((job) => job.status === 'ready'), [optJobs])
  const readyCount = readyJobs.length

  /** 行内「格式优化」入口：同知识文档在跑直接拦截，全局满 3 个给中文 toast，否则开选 CLI 弹窗 */
  const startOptimizeFor = (name: string): void => {
    if (optJobs.some((job) => job.status === 'running' && job.promptName === name)) return
    const running = optJobs.filter((job) => job.status === 'running').length
    if (running >= PROMPT_OPTIMIZE_MAX_RUNNING) {
      toast(`已有 ${running} 个优化任务在运行，最多同时 ${PROMPT_OPTIMIZE_MAX_RUNNING} 个，请等待完成后再发起`)
      return
    }
    setOptimizeTarget(name)
  }

  /** 选完档案后下发任务；广播会把 running 推回列表 */
  const submitOptimizeStart = async (name: string, profileId: string): Promise<void> => {
    try {
      await window.clichilds.promptOptimizeStart({ name, profileId })
      setOptimizeTarget(null)
      toastOk(`已提交「${promptTitle(name)}」的格式优化任务`)
    } catch (err) {
      toastFail(`发起优化失败：${ipcErrorText(err)}`)
    }
  }

  /** 确认覆盖：先补写编辑器未落盘内容，再按任务应用；stale 走 force */
  const applyOptimize = async (job: PromptOptimizeJob, force: boolean): Promise<void> => {
    const ok = await flushPending()
    if (!ok) {
      toastFail('当前修改尚未保存成功，已取消覆盖')
      return
    }
    try {
      const result = await window.clichilds.promptOptimizeApply({ id: job.id, force })
      if (result.missing) {
        toastFail(`「${promptTitle(job.promptName)}」已被删除或改名，无法应用`)
        void window.clichilds
          .promptOptimizeList()
          .then(setOptJobs)
          .catch(() => undefined)
        return
      }
      if (result.stale) {
        toast('原知识文档在优化后又被修改，请再次确认覆盖')
        // stale 分支后端不广播：重拉列表会顺带刷新 stale 标记，弹窗随即可升级为强制覆盖
        void window.clichilds
          .promptOptimizeList()
          .then(setOptJobs)
          .catch(() => undefined)
        return
      }
      if (!result.saved) {
        toastFail('原知识文档未能更新，请稍后重试')
        return
      }
      const saved = result.saved
      setItems((prev) =>
        sortPrompts(
          prev.map((item) =>
            item.name === job.promptName
              ? {
                  ...item,
                  path: saved.path ?? item.path,
                  size: new TextEncoder().encode(saved.content).length,
                  updatedAt: saved.updatedAt
                }
              : item
          )
        )
      )
      if (selectedRef.current === job.promptName) await openPrompt(job.promptName)
      toastOk(`已用优化结果覆盖「${promptTitle(job.promptName)}」，原文已留作历史版本`)
      void refreshPromptOptimizeReadyCount()
    } catch (err) {
      toastFail(`应用优化结果失败：${ipcErrorText(err)}`)
    }
  }

  /** 取消并丢弃 / 丢弃：只清理优化草稿，不动原知识文档 */
  const discardOptimize = async (job: PromptOptimizeJob): Promise<void> => {
    try {
      await window.clichilds.promptOptimizeDiscard(job.id)
      toastOk(`已丢弃「${promptTitle(job.promptName)}」的优化草稿，原知识文档未改动`)
      const list = await window.clichilds.promptOptimizeList()
      setOptJobs(list)
      void refreshPromptOptimizeReadyCount()
    } catch (err) {
      toastFail(`丢弃优化任务失败：${ipcErrorText(err)}`)
    }
  }

  /** 复制磁盘上的真实绝对路径 */
  const copyPromptPath = async (item: PromptInfo): Promise<void> => {
    try {
      await navigator.clipboard.writeText(item.path)
      toastOk('已复制文件地址')
    } catch {
      toastFail('复制失败')
    }
  }

  /** 复制内容统一走 promptRead 取磁盘正文，不混用编辑器未保存内容 */
  const copyPromptContent = async (item: PromptInfo): Promise<void> => {
    setCopyContentBusy(true)
    try {
      const file = await window.clichilds.promptRead(item.name)
      await navigator.clipboard.writeText(file.content)
      toastOk('已复制内容')
    } catch {
      toastFail('复制失败')
    } finally {
      setCopyContentBusy(false)
    }
  }

  /** 清空搜索框与在途搜索请求：切换标签或新建后保证列表完整可见 */
  const resetSearch = useCallback((): void => {
    setSearch('')
    setSearchHits(null)
    setSearchFailed(false)
    setSearching(false)
    searchSeqRef.current += 1
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current)
      searchTimerRef.current = null
    }
  }, [])

  const handleContentChange = (value: string): void => {
    if (readFailedRef.current) return
    contentRef.current = value
    setContent(value)
    setError('')
    const name = selectedRef.current
    if (!name) return
    pendingRef.current = { name, content: value }
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      const job = pendingRef.current
      pendingRef.current = null
      if (job) void runSave(job)
    }, AUTOSAVE_DELAY)
  }

  const selectPrompt = async (name: string): Promise<void> => {
    if (name === selectedRef.current) return
    const dirty = selectedRef.current !== null && contentRef.current !== savedContentRef.current && !readFailedRef.current
    if (dirty) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      pendingRef.current = null
      setPendingSwitch({ kind: 'doc', next: name })
      return
    }
    setRenaming(false)
    setRenameError('')
    await openPrompt(name)
  }

  /** 读取历史版本正文；连续点选多个版本时只认最后一次返回 */
  const previewHistory = async (name: string, id: string): Promise<void> => {
    const seq = ++historySeqRef.current
    setHistorySelected(id)
    setHistoryArmed('')
    setHistoryError('')
    setHistoryPreviewLoading(true)
    try {
      const preview = await window.clichilds.promptHistoryRead({ name, id })
      if (historySeqRef.current !== seq) return
      setHistoryPreview(preview)
    } catch (err) {
      if (historySeqRef.current !== seq) return
      setHistoryPreview(null)
      setHistoryError(`读取历史版本失败：${ipcErrorText(err)}`)
    } finally {
      if (historySeqRef.current === seq) setHistoryPreviewLoading(false)
    }
  }

  /** 打开历史版本弹窗：列出最近版本并默认预览最新一版 */
  const openHistory = async (): Promise<void> => {
    const name = selectedRef.current
    if (!name) return
    closeHistory()
    const listSeq = ++historyListSeqRef.current
    setHistoryOpen(true)
    setHistoryName(name)
    setHistoryLoading(true)
    try {
      const list = await window.clichilds.promptHistoryList(name)
      if (historyListSeqRef.current !== listSeq || selectedRef.current !== name) return
      setHistoryEntries(list)
      if (list.length > 0) await previewHistory(name, list[0].id)
    } catch (err) {
      if (historyListSeqRef.current !== listSeq || selectedRef.current !== name) return
      setHistoryError(`读取历史版本失败：${ipcErrorText(err)}`)
    } finally {
      if (historyListSeqRef.current === listSeq) setHistoryLoading(false)
    }
  }

  /**
   * 恢复到选中版本：先把当前编辑内容补写落盘（会被留成一条历史），
   * 保存失败就取消恢复，避免静默丢掉用户还没写入磁盘的修改。
   */
  const restoreHistory = async (): Promise<void> => {
    const name = selectedRef.current
    const id = historySelected
    if (!name || !id || historyRestoring) return
    setHistoryRestoring(true)
    setHistoryError('')
    try {
      const ok = await flushPending()
      if (!ok) {
        setHistoryError('当前修改尚未保存成功，已取消恢复')
        return
      }
      const restored = await window.clichilds.promptHistoryRestore({ name, id })
      selectedRef.current = restored.name
      contentRef.current = restored.content
      savedContentRef.current = restored.content
      readFailedRef.current = false
      setSelected(restored.name)
      setContent(restored.content)
      setSavedContent(restored.content)
      setReadFailed(false)
      setStatus('saved')
      setError('')
      const savedAt = historyPreview?.id === id ? historyPreview.savedAt : 0
      closeHistory()
      setItems((prev) =>
        sortPrompts(
          prev.map((item) =>
            item.name === restored.name
              ? {
                  ...item,
                  size: new TextEncoder().encode(restored.content).length,
                  updatedAt: restored.updatedAt
                }
              : item
          )
        )
      )
      toastOk(savedAt ? `已恢复到 ${formatHistoryTime(savedAt)} 的历史版本` : '已恢复到历史版本')
    } catch (err) {
      setHistoryError(`恢复失败：${ipcErrorText(err)}`)
    } finally {
      setHistoryRestoring(false)
    }
  }

  const startCreate = (): void => {
    setCreating(true)
    setCreateName('')
    setCreateTagIds(tagFilter && tagFilter !== UNTAGGED_FILTER ? [tagFilter] : [])
    setCreateError('')
  }

  const submitCreate = async (): Promise<void> => {
    const name = createName.trim()
    if (!name) {
      setCreateError('请输入知识名称')
      return
    }
    setCreateBusy(true)
    const ok = await flushPending()
    if (!ok) {
      setCreateBusy(false)
      return
    }
    try {
      const created = await window.clichilds.promptCreate({ name, tagIds: createTagIds })
      // 列表一律重拉：标签归属由主进程合并产出，渲染层不手工拼条目
      const reloaded = await reloadItems()
      setCreating(false)
      setCreateName('')
      setCreateTagIds([])
      setCreateError('')
      setMode('preview')
      const createdInfo = reloaded.find((item) => item.name === created.name)
      if (tagFilter && (!createdInfo || !matchesFilter(createdInfo, tagFilter))) {
        setTagFilter('')
      }
      resetSearch()
      await openPrompt(created.name)
      toastOk(
        created.warning
          ? `已创建知识「${promptTitle(created.name)}」，但${created.warning}`
          : `已创建知识「${promptTitle(created.name)}」`
      )
    } catch (err) {
      setCreateError(ipcErrorText(err))
    } finally {
      setCreateBusy(false)
    }
  }

  const startRename = (): void => {
    if (!selectedRef.current) return
    setRenameName(promptTitle(selectedRef.current))
    setRenameError('')
    setRenaming(true)
  }

  const submitRename = async (): Promise<void> => {
    const from = selectedRef.current
    if (!from) return
    const to = renameName.trim()
    if (!to) {
      setRenameError('请输入新的知识名称')
      return
    }
    setRenameBusy(true)
    const ok = await flushPending()
    if (!ok) {
      setRenameBusy(false)
      return
    }
    try {
      const renamed = await window.clichilds.promptRename({ from, to })
      await reloadItems()
      selectedRef.current = renamed.name
      contentRef.current = renamed.content
      savedContentRef.current = renamed.content
      readFailedRef.current = false
      setSelected(renamed.name)
      setContent(renamed.content)
      setSavedContent(renamed.content)
      setReadFailed(false)
      setStatus('saved')
      setError('')
      setRenaming(false)
      setRenameError('')
      // 文件已改名成功，但标签归属可能没迁过去：必须提示，否则看起来像标签凭空消失
      if (renamed.warning) toast(`已重命名为「${promptTitle(renamed.name)}」，但${renamed.warning}`)
    } catch (err) {
      setRenameError(ipcErrorText(err))
    } finally {
      setRenameBusy(false)
    }
  }

  const confirmDelete = async (): Promise<void> => {
    const name = pendingDelete
    if (!name) return
    if (pendingRef.current?.name === name) pendingRef.current = null
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setPendingDelete(null)
    try {
      // 先等已发出的保存落盘，再删文件，避免删除后又被队列里的旧写入重建
      await saveChainRef.current
      const deleted = await window.clichilds.promptDelete(name)
      const next = items.filter((item) => item.name !== name)
      setItems(next)
      if (selectedRef.current === name) {
        clearEditor()
        // 只在当前可见列表里挑下一篇：否则编辑器会打开搜索或标签过滤后看不到的文档
        const nextVisible = visibleItems.filter((item) => item.name !== name)
        if (nextVisible.length > 0) await openPrompt(nextVisible[0].name)
      }
      toastOk(
        deleted?.warning
          ? `已删除知识「${promptTitle(name)}」，但${deleted.warning}`
          : `已删除知识「${promptTitle(name)}」`
      )
    } catch (err) {
      // 文件可能已被外部删除：删除目标其实已经达成，清理列表与编辑态，别让用户困在失败态
      const stillExists = await window.clichilds
        .promptList()
        .then((list) => list.some((item) => item.name === name))
        .catch(() => true)
      if (!stillExists) {
        const next = items.filter((item) => item.name !== name)
        setItems(next)
        if (selectedRef.current === name) {
          clearEditor()
          const nextVisible = visibleItems.filter((item) => item.name !== name)
          if (nextVisible.length > 0) await openPrompt(nextVisible[0].name)
        }
        toast(`「${promptTitle(name)}」已不在磁盘上，已清理列表与编辑区`)
        return
      }
      toastFail(`删除知识失败：${ipcErrorText(err)}`)
    }
  }

  // 搜索名称+正文防抖（约 250ms），用序号 ref 丢弃过期响应，结果与当前分类 filteredItems 求交并保持磁盘顺序
  useEffect(() => {
    const trimmed = search.trim()
    if (!trimmed) {
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current)
        searchTimerRef.current = null
      }
      searchSeqRef.current += 1
      setSearching(false)
      setSearchHits(null)
      setSearchFailed(false)
      return
    }

    setSearching(true)
    const seq = ++searchSeqRef.current

    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current)
    }

    searchTimerRef.current = window.setTimeout(async () => {
      try {
        const hits = await window.clichilds.promptSearch(search)
        if (searchSeqRef.current === seq) {
          setSearchHits(hits)
          setSearchFailed(false)
          setSearching(false)
        }
      } catch (err) {
        if (searchSeqRef.current === seq) {
          setSearchHits(null)
          setSearchFailed(true)
          setSearching(false)
          toastFail(`搜索知识失败：${ipcErrorText(err)}`)
        }
      }
    }, 250)

    return () => {
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current)
        searchTimerRef.current = null
      }
    }
  }, [search])

  // 当前标签筛选下的文档；搜索再在其上收窄，只影响视图，不重排也不改磁盘顺序
  const filteredItems = useMemo(() => items.filter((item) => matchesFilter(item, tagFilter)), [items, tagFilter])
  const visibleItems = useMemo(() => {
    const trimmed = search.trim()
    if (!trimmed) return filteredItems
    if (searchFailed) {
      const keyword = trimmed.replace(MD_EXT, '').trim().toLowerCase()
      if (!keyword) return filteredItems
      return filteredItems.filter((item) => item.name.toLowerCase().includes(keyword))
    }
    if (searchHits === null) {
      const keyword = trimmed.replace(MD_EXT, '').trim().toLowerCase()
      if (!keyword) return filteredItems
      return filteredItems.filter((item) => item.name.toLowerCase().includes(keyword))
    }
    const hitSet = new Set(searchHits)
    return filteredItems.filter((item) => hitSet.has(item.name))
  }, [filteredItems, search, searchHits, searchFailed])
  const selectedInfo = useMemo(() => items.find((item) => item.name === selected) ?? null, [items, selected])

  /** 每个标签下的文档数（含 0 篇的空标签），首页卡片与筛选标题共用 */
  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const tag of tags) counts.set(tag.id, 0)
    for (const item of items) {
      for (const tag of item.tags) counts.set(tag.id, (counts.get(tag.id) ?? 0) + 1)
    }
    return counts
  }, [tags, items])
  const untaggedCount = useMemo(() => items.filter((item) => item.tags.length === 0).length, [items])

  /** 当前文档视图的标题：全部 / 未打标签 / 某个标签（标签被删后回退成全部） */
  const filterLabel =
    tagFilter === ''
      ? '全部知识'
      : tagFilter === UNTAGGED_FILTER
        ? '未打标签'
        : (tags.find((tag) => tag.id === tagFilter)?.name ?? '全部知识')

  /** 重新拉一次列表：创建 / 改名 / 改标签后统一走它，渲染层不手工拼 PromptInfo */
  const reloadItems = useCallback(async (): Promise<PromptInfo[]> => {
    const list = sortPrompts(await window.clichilds.promptList())
    setItems(list)
    return list
  }, [])

  /** 重新拉一次标签表：标签增删改后首页统计与勾选弹窗同步刷新 */
  const reloadTags = useCallback(async (): Promise<PromptTag[]> => {
    const list = await window.clichilds.promptTagList()
    setTags(list)
    return list
  }, [])

  /** 执行分类切换：更新筛选、重置搜索态，若当前选中文档不在新筛选下则打开第一篇或清空编辑器 */
  const applyFilter = useCallback((next: string): void => {
    setTagFilter(next)
    resetSearch()
    const currentName = selectedRef.current
    const currentItem = currentName ? items.find((item) => item.name === currentName) : null
    if (currentItem && matchesFilter(currentItem, next)) {
      return
    }
    const nextVisible = items.filter((item) => matchesFilter(item, next))
    if (nextVisible.length > 0) {
      void openPrompt(nextVisible[0].name)
    } else {
      clearEditor()
    }
  }, [items, openPrompt, resetSearch])

  /** 切换标签筛选：若有未保存修改则冻结自动保存并弹三选确认，否则直接切换 */
  const switchFilter = (next: string): void => {
    if (tagFilter === next) return
    const dirty = selectedRef.current !== null && contentRef.current !== savedContentRef.current && !readFailedRef.current
    if (dirty) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      pendingRef.current = null
      setPendingSwitch({ kind: 'tag', next })
      return
    }
    applyFilter(next)
  }

  /** 三选弹窗：保存并切换 */
  const confirmSwitchSave = async (): Promise<void> => {
    if (!pendingSwitch || switchBusy) return
    setSwitchBusy(true)
    const ok = await flushPending()
    if (!ok) {
      setSwitchBusy(false)
      setPendingSwitch(null)
      return
    }
    const target = pendingSwitch
    setSwitchBusy(false)
    setPendingSwitch(null)
    if (target.kind === 'tag') {
      applyFilter(target.next)
    } else {
      setRenaming(false)
      setRenameError('')
      await openPrompt(target.next)
    }
  }

  /** 三选弹窗：不保存并切换 */
  const confirmSwitchDiscard = (): void => {
    if (!pendingSwitch || switchBusy) return
    const target = pendingSwitch
    setPendingSwitch(null)
    discardChanges()
    if (target.kind === 'tag') {
      applyFilter(target.next)
    } else {
      setRenaming(false)
      setRenameError('')
      void openPrompt(target.next)
    }
  }

  /** 三选弹窗：取消切换，重新挂载自动保存 */
  const cancelSwitch = (): void => {
    if (switchBusy) return
    setPendingSwitch(null)
    const name = selectedRef.current
    if (name && contentRef.current !== savedContentRef.current && !readFailedRef.current) {
      pendingRef.current = { name, content: contentRef.current }
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        const job = pendingRef.current
        pendingRef.current = null
        if (job && job.content !== savedContentRef.current) void runSave(job)
      }, AUTOSAVE_DELAY)
    }
  }

  /** 打开标签新建 / 改名弹窗 */
  const openTagCreate = (): void => {
    setTagEdit({ mode: 'create' })
    setTagName('')
    setTagError('')
  }
  const openTagRename = (tag: PromptTag): void => {
    setTagEdit({ mode: 'rename', tag })
    setTagName(tag.name)
    setTagError('')
  }
  const closeTagEditor = (): void => {
    if (tagBusy) return
    setTagEdit(null)
    setTagName('')
    setTagError('')
  }

  /** 保存标签新建 / 改名：成功后同时刷新标签表与文档列表（文档条目内嵌标签名） */
  const submitTagEditor = async (): Promise<void> => {
    const name = tagName.trim()
    if (!tagEdit) return
    if (!name) {
      setTagError('请输入标签名称')
      return
    }
    setTagBusy(true)
    setTagError('')
    try {
      if (tagEdit.mode === 'create') {
        const created = await window.clichilds.promptTagCreate(name)
        await Promise.all([reloadTags(), reloadItems()])
        toastOk(`已创建标签「${created.name}」`)
      } else {
        const renamed = await window.clichilds.promptTagRename({ id: tagEdit.tag.id, name })
        await Promise.all([reloadTags(), reloadItems()])
        toastOk(`已重命名为「${renamed.name}」`)
      }
      setTagEdit(null)
      setTagName('')
    } catch (err) {
      setTagError(ipcErrorText(err))
    } finally {
      setTagBusy(false)
    }
  }

  /** 删除标签：所有文档上的该标签一并移除，文档文件本身保留 */
  const confirmTagDelete = async (): Promise<void> => {
    const id = pendingTagDelete
    if (!id) return
    const name = tags.find((tag) => tag.id === id)?.name ?? '标签'
    setPendingTagDelete(null)
    try {
      await window.clichilds.promptTagDelete(id)
      await Promise.all([reloadTags(), reloadItems()])
      if (tagFilter === id) {
        setTagFilter('')
      }
      toastOk(`已删除标签「${name}」，相关文档变为未打标签`)
    } catch (err) {
      toastFail(`删除标签失败：${ipcErrorText(err)}`)
    }
  }

  /** 打开当前文档的标签勾选弹窗，默认勾选磁盘上的已有归属 */
  const openTagPicker = (): void => {
    if (!selectedRef.current) return
    const current = items.find((item) => item.name === selectedRef.current)
    setTagPickerSelected(current?.tags.map((tag) => tag.id) ?? [])
    setTagPickerNewName('')
    setTagPickerError('')
    setTagPickerOpen(true)
  }
  const closeTagPicker = (): void => {
    if (tagPickerBusy) return
    setTagPickerOpen(false)
    setTagPickerError('')
    setTagPickerNewName('')
  }
  const togglePickerTag = (id: string): void => {
    setTagPickerSelected((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
  }

  /** 在勾选弹窗里顺手新建标签：建完自动勾选，不关闭弹窗 */
  const createTagInPicker = async (): Promise<void> => {
    const name = tagPickerNewName.trim()
    if (!name || tagPickerBusy) return
    setTagPickerBusy(true)
    setTagPickerError('')
    try {
      const tag = await window.clichilds.promptTagCreate(name)
      await reloadTags()
      setTagPickerSelected((prev) => [...prev, tag.id])
      setTagPickerNewName('')
    } catch (err) {
      setTagPickerError(ipcErrorText(err))
    } finally {
      setTagPickerBusy(false)
    }
  }

  /** 保存文档标签：后端返回合并后的完整条目，就地替换这一项 */
  const submitTagPicker = async (): Promise<void> => {
    const name = selectedRef.current
    if (!name || tagPickerBusy) return
    setTagPickerBusy(true)
    setTagPickerError('')
    try {
      const updated = await window.clichilds.promptSetTags({ name, tagIds: tagPickerSelected })
      setItems((prev) => sortPrompts(prev.map((item) => (item.name === updated.name ? updated : item))))
      setTagPickerOpen(false)
      toastOk(updated.tags.length > 0 ? `已更新标签：${updated.tags.map((tag) => tag.name).join('、')}` : '已清除全部标签')
      // 当前筛选下该文档已不匹配时回退到全部知识，避免编辑器停留在列表里看不到的文档
      if (tagFilter && !matchesFilter(updated, tagFilter)) {
        setTagFilter('')
      }
    } catch (err) {
      setTagPickerError(ipcErrorText(err))
    } finally {
      setTagPickerBusy(false)
    }
  }

  /** 新建弹窗里勾选初始标签 */
  const toggleCreateTag = (id: string): void => {
    setCreateTagIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
  }

  /** 分栏同步滚动：同一帧只处理一次，程序性写入对侧后短暂忽略对侧事件 */
  const queueScrollSync = useCallback((src: HTMLElement | null, dst: HTMLElement | null): void => {
    if (!src || !dst) return
    scrollPairRef.current = { src, dst }
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      const pair = scrollPairRef.current
      scrollPairRef.current = null
      if (!pair) return
      const { src: s, dst: d } = pair
      const ratio = Math.min(1, Math.max(0, s.scrollTop / Math.max(1, s.scrollHeight - s.clientHeight)))
      scrollLockRef.current = { el: d, at: performance.now() }
      d.scrollTop = ratio * Math.max(0, d.scrollHeight - d.clientHeight)
    })
  }, [])

  /** 用户主动手势先清锁，保证下一次滚动跟手 */
  const clearScrollLock = useCallback((): void => {
    scrollLockRef.current = { el: null, at: 0 }
  }, [])

  const onEditorScroll = useCallback(
    (event: ReactUIEvent<HTMLTextAreaElement>): void => {
      const src = event.currentTarget
      const lock = scrollLockRef.current
      if (lock.el === src && performance.now() - lock.at < SCROLL_SYNC_LOCK_MS) return
      queueScrollSync(src, previewScrollRef.current)
    },
    [queueScrollSync]
  )

  const onPreviewScroll = useCallback(
    (event: ReactUIEvent<HTMLDivElement>): void => {
      const src = event.currentTarget
      const lock = scrollLockRef.current
      if (lock.el === src && performance.now() - lock.at < SCROLL_SYNC_LOCK_MS) return
      queueScrollSync(src, editorScrollRef.current)
    },
    [queueScrollSync]
  )

  // 卸载时取消未执行的合帧回调
  useEffect(
    () => () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current)
    },
    []
  )

  /** 预览区双击切到分栏：落在链接上不切换，并清掉双击顺带产生的选区 */
  const handlePreviewDoubleClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if ((event.target as HTMLElement).closest('a, button')) return
    window.getSelection()?.removeAllRanges()
    setMode('split')
  }

  const dirty = selected !== null && content !== savedContent
  const statusText =
    status === 'loading'
      ? '读取中…'
      : status === 'saving'
        ? '保存中…'
        : status === 'error'
          ? '出错'
          : dirty
            ? '有未保存修改，稍后自动保存'
            : status === 'saved'
              ? '已保存'
              : ''

  return (
    <>
      <AppShell
        view="knowledge"
        onNav={onNav}
        title="知识库"
        desc="集中维护 Markdown 知识文档，顶部按标签切换，下方直接浏览与编辑文档。编排的 CLI 执行 / 判断节点按名称引用，执行时自动把全文内联进任务。"
        actions={
          <button
            type="button"
            className="secondary prompts-create-btn"
            onClick={startCreate}
            disabled={creating}
          >
            + 新建知识
          </button>
        }
      >
        <div className="prompts-page">
          <section className="prompts-home">
            {readyJobs.length > 0 && (
              <div className="prompts-pending-banner">
                <div className="prompts-pending-banner-head">
                  <span className="prompts-pending-banner-title">
                    <span className="prompts-pending-dot" aria-hidden="true" />
                    待确认优化草稿 ({readyJobs.length})
                  </span>
                  <span className="prompts-pending-banner-hint">
                    CLI 已生成格式优化草稿，可点击对比预览或直接应用覆盖原知识文档
                  </span>
                </div>
                <div className="prompts-pending-cards">
                  {readyJobs.map((job) => {
                    const isArmed = armedDiscardId === job.id
                    return (
                      <div key={job.id} className="prompts-pending-card">
                        <div className="prompts-pending-card-info">
                          <span className="prompts-pending-card-name" title={promptTitle(job.promptName)}>
                            {promptTitle(job.promptName)}
                          </span>
                          <span className="prompts-pending-card-meta">
                            {job.profileLabel || job.cli}
                            {job.finishedAt ? ` · ${new Date(job.finishedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : ''}
                            {job.stale && <span className="prompts-pending-card-tag is-stale">原文已改动</span>}
                          </span>
                        </div>
                        <div className="prompts-pending-card-actions">
                          <button
                            type="button"
                            className="secondary prompts-pending-btn-sm"
                            onClick={() => {
                              setInitialJobId(job.id)
                              setPendingOpen(true)
                            }}
                          >
                            对比预览
                          </button>
                          {job.stale ? (
                            <button
                              type="button"
                              className="secondary prompts-pending-btn-sm is-stale-warn"
                              title="原文在优化后已被改动，请在对比弹窗中核对后再决定是否强制覆盖"
                              onClick={() => {
                                setInitialJobId(job.id)
                                setPendingOpen(true)
                                toast('原文已改动，请在对比弹窗中核对修改后再决定是否强制覆盖')
                              }}
                            >
                              改动对比覆盖
                            </button>
                          ) : armedApplyId === job.id ? (
                            <span className="prompts-pending-armed is-apply">
                              <span className="prompts-pending-armed-tip">确认覆盖原文档？（原文将归档为历史版本）</span>
                              <button
                                type="button"
                                className="primary prompts-pending-btn-sm"
                                onClick={() => {
                                  setArmedApplyId(null)
                                  void applyOptimize(job, false)
                                }}
                              >
                                确定
                              </button>
                              <button
                                type="button"
                                className="secondary prompts-pending-btn-sm"
                                onClick={() => setArmedApplyId(null)}
                              >
                                取消
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="primary prompts-pending-btn-sm"
                              onClick={() => {
                                setArmedDiscardId(null)
                                setArmedApplyId(job.id)
                              }}
                            >
                              应用覆盖
                            </button>
                          )}
                          {isArmed ? (
                            <span className="prompts-pending-armed">
                              <span className="prompts-pending-armed-tip">确定丢弃草稿？（不影响原知识文档）</span>
                              <button
                                type="button"
                                className="danger prompts-pending-btn-sm"
                                onClick={() => {
                                  setArmedDiscardId(null)
                                  void discardOptimize(job)
                                }}
                              >
                                确定
                              </button>
                              <button
                                type="button"
                                className="secondary prompts-pending-btn-sm"
                                onClick={() => setArmedDiscardId(null)}
                              >
                                取消
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="secondary prompts-pending-btn-sm"
                              onClick={() => {
                                setArmedApplyId(null)
                                setArmedDiscardId(job.id)
                              }}
                            >
                              丢弃
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
            <div className="prompts-home-head">
              <div className="prompts-home-title">
                <h2>标签总览</h2>
                <p>
                  共 {items.length} 篇知识 · {tags.length} 个标签 · {untaggedCount} 篇未打标签
                </p>
              </div>
              <div className="prompts-home-actions">
                <button type="button" className="secondary" onClick={openTagCreate}>
                  + 新建标签
                </button>
              </div>
            </div>
            {loading ? (
              <div className="prompts-list-empty">加载中…</div>
            ) : loadError ? (
              <div className="prompts-list-empty">{loadError}</div>
            ) : (
              <>
                <div className="prompts-tag-grid">
                  <button
                    type="button"
                    className={`prompts-tag-card is-all${tagFilter === '' ? ' is-active' : ''}`}
                    aria-pressed={tagFilter === ''}
                    onClick={() => void switchFilter('')}
                  >
                    <span className="prompts-tag-card-name">全部知识</span>
                    <span className="prompts-tag-card-count">{items.length}</span>
                    <span className="prompts-tag-card-hint">篇文档 · 点击查看</span>
                  </button>
                  {tags.map((tag) => (
                    <div key={tag.id} className={`prompts-tag-card${tagFilter === tag.id ? ' is-active' : ''}`}>
                      <button
                        type="button"
                        className="prompts-tag-card-main"
                        aria-pressed={tagFilter === tag.id}
                        onClick={() => void switchFilter(tag.id)}
                      >
                        <span className="prompts-tag-card-name" title={tag.name}>
                          {tag.name}
                        </span>
                        <span className="prompts-tag-card-count">{tagCounts.get(tag.id) ?? 0}</span>
                        <span className="prompts-tag-card-hint">篇文档 · 点击查看</span>
                      </button>
                      <div className="prompts-tag-card-actions">
                        <button
                          type="button"
                          className="prompts-row-icon"
                          title="重命名标签"
                          aria-label={`重命名标签「${tag.name}」`}
                          onClick={(e) => {
                            e.stopPropagation()
                            openTagRename(tag)
                          }}
                        >
                          <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                            <path d="M11.3 2.4a1.4 1.4 0 0 1 2 2L5 12.7 2.5 13.5l.8-2.5 8-8.6Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          className="prompts-row-icon"
                          title="删除标签"
                          aria-label={`删除标签「${tag.name}」`}
                          onClick={(e) => {
                            e.stopPropagation()
                            setPendingTagDelete(tag.id)
                          }}
                        >
                          <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                            <path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M4.8 4.5l.5 8h5.4l.5-8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  ))}
                  <button
                    type="button"
                    className={`prompts-tag-card is-untagged${tagFilter === UNTAGGED_FILTER ? ' is-active' : ''}`}
                    aria-pressed={tagFilter === UNTAGGED_FILTER}
                    onClick={() => void switchFilter(UNTAGGED_FILTER)}
                  >
                    <span className="prompts-tag-card-name">未打标签</span>
                    <span className="prompts-tag-card-count">{untaggedCount}</span>
                    <span className="prompts-tag-card-hint">篇文档 · 点击查看</span>
                  </button>
                </div>
              </>
            )}
          </section>

          <div className="prompts-workspace">
            <aside className="prompts-list">
              <div className="prompts-list-head">
                <span className="prompts-list-title" title={filterLabel}>
                  {filterLabel}
                </span>
                <span className="prompts-count">{searching ? '搜索中…' : visibleItems.length}</span>
              </div>
            <div className="prompts-search">
              <input
                className="prompts-name-input"
                placeholder="搜索名称或正文，空格分隔多个关键词"
                spellCheck={false}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="搜索名称或正文，空格分隔多个关键词"
              />
            </div>
            <div className="prompts-list-scroll">
              {loading ? (
                <div className="prompts-list-empty">加载中…</div>
              ) : loadError ? (
                <div className="prompts-list-empty">{loadError}</div>
              ) : items.length === 0 ? (
                <div className="prompts-list-empty">还没有知识</div>
              ) : visibleItems.length === 0 ? (
                <div className="prompts-list-empty">{searching ? '搜索中…' : '没有匹配的知识'}</div>
              ) : (
                visibleItems.map((item) => {
                  const running = optJobs.some((job) => job.status === 'running' && job.promptName === item.name)
                  return (
                    <div key={item.name} className={`prompts-list-item${selected === item.name ? ' active' : ''}`}>
                      {savedFlash?.name === item.name && (
                        <span key={savedFlash.token} className="prompts-save-snake" aria-hidden="true" />
                      )}
                      <button
                        type="button"
                        className="prompts-list-main"
                        title={item.name}
                        onClick={() => void selectPrompt(item.name)}
                      >
                        <span className="prompts-list-name">{promptTitle(item.name)}</span>
                        <span className="prompts-list-ext">MD</span>
                        <span className="prompts-list-meta">
                          {item.tags.length > 0 && (
                            <span className="prompts-row-tags">
                              {item.tags.slice(0, 2).map((tag) => (
                                <span key={tag.id} className="prompts-tag-chip">
                                  {tag.name}
                                </span>
                              ))}
                              {item.tags.length > 2 && (
                                <span className="prompts-tag-chip is-more">+{item.tags.length - 2}</span>
                              )}
                            </span>
                          )}
                          {formatSize(item.size)} · {formatTime(item.updatedAt)}
                        </span>
                      </button>
                      <div className="prompts-list-actions">
                        <CopyMenu
                          item={item}
                          busy={copyContentBusy}
                          onCopyPath={(target) => void copyPromptPath(target)}
                          onCopyContent={(target) => void copyPromptContent(target)}
                        />
                        <button
                          type="button"
                          className="prompts-row-icon prompts-row-optimize"
                          aria-label={`优化「${promptTitle(item.name)}」的格式`}
                          title={running ? '优化中' : '格式优化'}
                          disabled={running}
                          onClick={() => startOptimizeFor(item.name)}
                        >
                          <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                            <path d="M8 2.5 9.1 5.6 12.2 6.7 9.1 7.8 8 10.9 6.9 7.8 3.8 6.7 6.9 5.6 8 2.5Z" fill="currentColor" />
                            <path d="M12.4 10.6l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6.6-1.6Z" fill="currentColor" opacity=".7" transform="scale(0.72) translate(5.4 3.4)" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </aside>

          <section className="prompts-editor">
            {selected ? (
              <>
                <header className="prompts-editor-head">
                  <div className="prompts-editor-title">
                    {renaming ? (
                      <div className="prompts-rename">
                        <input
                          autoFocus
                          className="prompts-name-input"
                          value={renameName}
                          spellCheck={false}
                          disabled={renameBusy}
                          onChange={(e) => {
                            setRenameName(e.target.value)
                            setRenameError('')
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void submitRename()
                            else if (e.key === 'Escape' && !renameBusy) setRenaming(false)
                          }}
                        />
                        <span className="prompts-rename-ext">.md</span>
                        <button type="button" className="secondary" onClick={() => void submitRename()} disabled={renameBusy}>
                          {renameBusy ? '保存中…' : '确定'}
                        </button>
                        <button type="button" className="secondary" onClick={() => setRenaming(false)} disabled={renameBusy}>
                          取消
                        </button>
                      </div>
                    ) : (
                      <>
                        <span className="prompts-editor-name">{promptTitle(selected)}</span>
                        <span className="prompts-editor-ext">.md</span>
                        {selectedInfo && selectedInfo.tags.length > 0 && (
                          <span className="prompts-editor-tags">
                            {selectedInfo.tags.map((tag) => (
                              <span key={tag.id} className="prompts-tag-chip">
                                {tag.name}
                              </span>
                            ))}
                          </span>
                        )}
                      </>
                    )}
                    {!renaming && statusText && (
                      <span className={`prompts-save-state is-${status}${dirty ? ' is-dirty' : ''}`}>{statusText}</span>
                    )}
                  </div>
                  {!renaming && (
                    <div className="prompts-editor-actions">
                      <div className="prompts-mode-switch" role="group" aria-label="编辑器模式">
                        {(
                          [
                            ['preview', '预览'],
                            ['split', '分栏'],
                            ['edit', '编辑']
                          ] as const
                        ).map(([value, label]) => (
                          <button
                            key={value}
                            type="button"
                            className={`prompts-mode-btn${mode === value ? ' is-active' : ''}`}
                            aria-pressed={mode === value}
                            onClick={() => setMode(value)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="secondary"
                        onClick={openTagPicker}
                        disabled={readFailed}
                        title="给这份知识打标签"
                      >
                        标签
                        {selectedInfo && selectedInfo.tags.length > 0 ? ` ${selectedInfo.tags.length}` : ''}
                      </button>
                      <button type="button" className="secondary" onClick={() => void openHistory()} disabled={!selected}>
                        历史
                      </button>
                      <button type="button" className="secondary" onClick={startRename}>
                        重命名
                      </button>
                      <button type="button" className="danger" onClick={() => setPendingDelete(selected)}>
                        删除
                      </button>
                    </div>
                  )}
                </header>
                {renameError && <div className="prompts-error">{renameError}</div>}
                {renaming && !renameError && (
                  <div className="prompts-hint">改名不会自动更新编排节点里对旧文件名的引用，保存后请到编排里重新选择。</div>
                )}
                {error && (
                  <div className="prompts-error prompts-error-action">
                    <span>{error}</span>
                    {readFailed && selected && (
                      <button type="button" className="secondary" onClick={() => void openPrompt(selected)}>
                        重试读取
                      </button>
                    )}
                    {!readFailed && status === 'error' && (
                      <>
                        <button type="button" className="secondary" onClick={() => void flushPending()}>
                          重试保存
                        </button>
                        <button type="button" className="secondary" onClick={() => setPendingAbandon(true)}>
                          放弃修改
                        </button>
                      </>
                    )}
                  </div>
                )}
                <div className={`prompts-editor-body is-${mode}`}>
                  {mode !== 'preview' && (
                    <div className="prompts-pane">
                      <div className="prompts-pane-title">
                        <span>编辑</span>
                        <span className="prompts-pane-meta">{content.length} 字符 · Ctrl+S 立即保存</span>
                      </div>
                      <textarea
                        ref={editorScrollRef}
                        className="prompts-textarea"
                        placeholder={readFailed ? '读取失败，已禁止编辑；请先重试读取' : '在这里写 Markdown 知识…'}
                        spellCheck={false}
                        value={content}
                        disabled={readFailed}
                        onChange={(e) => handleContentChange(e.target.value)}
                        onScroll={onEditorScroll}
                        onPointerDown={clearScrollLock}
                        onWheel={clearScrollLock}
                      />
                    </div>
                  )}
                  {mode !== 'edit' && (
                    <div className="prompts-pane">
                      <div className="prompts-pane-title">
                        <span>预览</span>
                        <span className="prompts-pane-meta">
                          {mode === 'preview' ? 'Markdown · 双击进入分栏' : 'Markdown · 与左栏同步滚动'}
                        </span>
                      </div>
                      <div
                        ref={previewScrollRef}
                        className="prompts-preview memory-md-preview"
                        onScroll={onPreviewScroll}
                        onPointerDown={clearScrollLock}
                        onWheel={clearScrollLock}
                        onDoubleClick={handlePreviewDoubleClick}
                        title={mode === 'preview' ? '双击切换到编辑 + 预览分栏' : undefined}
                      >
                        {content.trim() ? (
                          <MarkdownView text={content} />
                        ) : (
                          <p className="prompts-preview-empty">在编辑区输入 Markdown，这里会实时预览。</p>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="prompts-empty">
                <div className="prompts-empty-title">
                  {loadError
                    ? '无法加载知识'
                    : items.length === 0
                      ? '还没有知识'
                      : filteredItems.length === 0
                        ? `「${filterLabel}」下还没有文档`
                        : '选择一篇知识开始编辑'}
                </div>
                <p>
                  {loadError
                    ? loadError
                    : items.length === 0
                      ? '新建一份 Markdown 知识，之后在 CLI 编排的 CLI 执行节点或判断节点里按名称引用；执行时应用会自动读取全文并随任务下发。'
                      : filteredItems.length === 0
                        ? '可以给已有文档打上这个标签，或直接新建一篇并勾选它。'
                        : '从左侧列表选择一篇知识查看与编辑。'}
                </p>
                {!loadError && (
                  <button type="button" className="secondary" onClick={startCreate}>
                    + 新建知识
                  </button>
                )}
              </div>
            )}
          </section>
          </div>
        </div>
      </AppShell>

      {creating && (
        <ModalFrame
          title="新建知识"
          className="knowledge-create-modal"
          backdropClose
          onClose={() => {
            if (!createBusy) setCreating(false)
          }}
        >
          <div className="prompts-create">
            <label className="prompts-create-field">
              <span>名称</span>
              <input
                autoFocus
                className="prompts-name-input"
                placeholder="名称，例如：代码评审规范"
                spellCheck={false}
                value={createName}
                disabled={createBusy}
                onChange={(e) => {
                  setCreateName(e.target.value)
                  setCreateError('')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void submitCreate()
                }}
              />
            </label>
            <div className="prompts-create-hint">自动补 .md，只允许单层文件名</div>
            <div className="prompts-create-field">
              <span>标签</span>
              {tags.length === 0 ? (
                <div className="prompts-create-hint">还没有标签，可创建后到编辑器里添加</div>
              ) : (
                <div className="prompts-tag-choices">
                  {tags.map((tag) => {
                    const on = createTagIds.includes(tag.id)
                    return (
                      <button
                        key={tag.id}
                        type="button"
                        className={`prompts-tag-choice${on ? ' on' : ''}`}
                        aria-pressed={on}
                        disabled={createBusy}
                        onClick={() => toggleCreateTag(tag.id)}
                      >
                        {tag.name}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
            <div className="prompts-create-hint">标签只做分类，不改变知识文件的存储位置</div>
            {createError && <div className="prompts-inline-error">{createError}</div>}
            <div className="prompts-create-actions">
              <button type="button" className="primary" onClick={() => void submitCreate()} disabled={createBusy}>
                {createBusy ? '创建中…' : '创建'}
              </button>
              <button type="button" className="secondary" onClick={() => setCreating(false)} disabled={createBusy}>
                取消
              </button>
            </div>
          </div>
        </ModalFrame>
      )}

      {tagEdit && (
        <ModalFrame
          title={tagEdit.mode === 'create' ? '新建标签' : '重命名标签'}
          className="prompt-tag-edit-modal"
          backdropClose
          onClose={closeTagEditor}
        >
          <div className="prompts-create">
            <label className="prompts-create-field">
              <span>标签名称</span>
              <input
                autoFocus
                className="prompts-name-input"
                placeholder="标签名称，例如：接口规范"
                spellCheck={false}
                value={tagName}
                disabled={tagBusy}
                onChange={(e) => {
                  setTagName(e.target.value)
                  setTagError('')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void submitTagEditor()
                }}
              />
            </label>
            <div className="prompts-create-hint">最长 24 个字符，不能重名；改名不会影响文档内容</div>
            {tagError && <div className="prompts-inline-error">{tagError}</div>}
            <div className="prompts-create-actions">
              <button type="button" className="primary" onClick={() => void submitTagEditor()} disabled={tagBusy}>
                {tagBusy ? '保存中…' : '保存'}
              </button>
              <button type="button" className="secondary" onClick={closeTagEditor} disabled={tagBusy}>
                取消
              </button>
            </div>
          </div>
        </ModalFrame>
      )}

      {tagPickerOpen && selected && (
        <ModalFrame
          title={`${promptTitle(selected)} · 标签`}
          className="prompt-tag-picker-modal"
          backdropClose
          onClose={closeTagPicker}
        >
          <div className="prompt-tag-picker">
            <div className="prompt-tag-picker-list">
              {tags.length === 0 ? (
                <div className="prompts-list-empty">还没有标签，可在下方直接新建。</div>
              ) : (
                tags.map((tag) => (
                  <label key={tag.id} className="prompt-tag-option">
                    <input
                      type="checkbox"
                      checked={tagPickerSelected.includes(tag.id)}
                      disabled={tagPickerBusy}
                      onChange={() => togglePickerTag(tag.id)}
                    />
                    <span>{tag.name}</span>
                  </label>
                ))
              )}
            </div>
            <div className="prompt-tag-create">
              <input
                className="prompts-name-input"
                placeholder="新建标签名称"
                spellCheck={false}
                value={tagPickerNewName}
                disabled={tagPickerBusy}
                onChange={(e) => {
                  setTagPickerNewName(e.target.value)
                  setTagPickerError('')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void createTagInPicker()
                }}
              />
              <button
                type="button"
                className="secondary"
                onClick={() => void createTagInPicker()}
                disabled={tagPickerBusy || !tagPickerNewName.trim()}
              >
                新建
              </button>
            </div>
            {tagPickerError && <div className="prompts-inline-error">{tagPickerError}</div>}
            <div className="prompts-create-hint">勾选多个标签即可同时归类；清空勾选会变为未打标签</div>
            <div className="prompts-create-actions">
              <button type="button" className="primary" onClick={() => void submitTagPicker()} disabled={tagPickerBusy}>
                {tagPickerBusy ? '保存中…' : '保存'}
              </button>
              <button type="button" className="secondary" onClick={closeTagPicker} disabled={tagPickerBusy}>
                取消
              </button>
            </div>
          </div>
        </ModalFrame>
      )}

      {pendingTagDelete && (
        <ConfirmDialog
          title="删除标签"
          confirmText="删除标签"
          onCancel={() => setPendingTagDelete(null)}
          onConfirm={() => void confirmTagDelete()}
        >
          将删除标签「{tags.find((tag) => tag.id === pendingTagDelete)?.name ?? ''}」。
          该标签下 {tagCounts.get(pendingTagDelete) ?? 0} 篇文档会变为未打标签，文档文件本身不会删除。
        </ConfirmDialog>
      )}

      {pendingDelete && (
        <ConfirmDialog
          title="删除知识"
          confirmText="删除"
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => void confirmDelete()}
        >
          将删除「{promptTitle(pendingDelete)}.md」，文件会从数据目录中移除且不可恢复。
          已经引用它的编排节点在执行时会因找不到知识而失败，请在删除前确认没有节点仍在使用。
        </ConfirmDialog>
      )}

      {pendingAbandon && (
        <ConfirmDialog
          title="放弃未保存的修改？"
          confirmText="放弃修改"
          onCancel={() => setPendingAbandon(false)}
          onConfirm={() => {
            setPendingAbandon(false)
            discardChanges()
          }}
        >
          这些修改还没有成功写入磁盘（{error || '保存失败'}）。放弃后会恢复到最后一次保存成功的内容，无法撤销。
        </ConfirmDialog>
      )}

      {pendingSwitch && (
        <ModalFrame
          title="有未保存的修改"
          className="prompt-switch-modal"
          backdropClose
          onClose={() => {
            if (!switchBusy) cancelSwitch()
          }}
        >
          <div className="prompt-switch-confirm">
            <p>
              当前知识文档「{promptTitle(selected ?? '')}」有尚未保存的修改，切换后将离开当前编辑。
            </p>
            <div className="prompt-switch-actions">
              <button
                type="button"
                className="primary"
                disabled={switchBusy}
                onClick={() => void confirmSwitchSave()}
              >
                {switchBusy ? '保存中…' : '保存并切换'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={switchBusy}
                onClick={confirmSwitchDiscard}
              >
                不保存并切换
              </button>
              <button
                type="button"
                className="secondary"
                disabled={switchBusy}
                onClick={cancelSwitch}
              >
                取消
              </button>
            </div>
          </div>
        </ModalFrame>
      )}

      {historyOpen && (
        <ModalFrame
          title={`${promptTitle(historyName)} · 历史版本`}
          className="prompt-history-modal"
          backdropClose
          onClose={closeHistory}
        >
          <div className="prompt-history">
            <div className="prompt-history-list">
              <div className="prompt-history-caption">
                {historyLoading
                  ? '读取中…'
                  : `最近 ${historyEntries.length} 个版本 · 最多保留 ${PROMPT_HISTORY_MAX_VERSIONS} 个 · ${HISTORY_MERGE_MINUTES} 分钟内的连续保存会合并`}
              </div>
              {historyLoading ? (
                <div className="prompts-list-empty">读取中…</div>
              ) : historyError && historyEntries.length === 0 ? (
                <div className="prompts-inline-error">{historyError}</div>
              ) : historyEntries.length === 0 ? (
                <div className="prompts-list-empty">
                  还没有历史版本；开始编辑前的版本会在首次保存时留档，{HISTORY_MERGE_MINUTES} 分钟内的连续自动保存会合并为一条。
                </div>
              ) : (
                historyEntries.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    className={`prompt-history-item${historySelected === entry.id ? ' on' : ''}`}
                    disabled={historyRestoring}
                    onClick={() => void previewHistory(historyName, entry.id)}
                  >
                    <span>{formatHistoryTime(entry.savedAt)}</span>
                    <span className="prompt-history-size">{formatSize(entry.size)}</span>
                  </button>
                ))
              )}
            </div>
            <div className="prompt-history-preview">
              {historyPreviewLoading ? (
                <div className="prompts-list-empty">读取中…</div>
              ) : historyPreview ? (
                <>
                  <div className="prompt-history-preview-head">
                    <span>
                      {formatHistoryTime(historyPreview.savedAt)} · {formatSize(historyPreview.size)}
                    </span>
                    {historyArmed === historyPreview.id ? (
                      <span className="prompt-history-confirm">
                        <span>恢复会覆盖当前内容，当前版本会先留作一条历史。</span>
                        <button
                          type="button"
                          className="primary"
                          disabled={historyRestoring}
                          onClick={() => void restoreHistory()}
                        >
                          {historyRestoring ? '恢复中…' : '确认恢复'}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          disabled={historyRestoring}
                          onClick={() => setHistoryArmed('')}
                        >
                          取消
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="secondary"
                        disabled={historyRestoring}
                        onClick={() => setHistoryArmed(historyPreview.id)}
                      >
                        恢复此版本
                      </button>
                    )}
                  </div>
                  {historyError && <div className="prompts-inline-error">{historyError}</div>}
                  {historyPreview.content ? (
                    <div className="prompt-history-content" tabIndex={0}>
                      <MarkdownView text={historyPreview.content} />
                    </div>
                  ) : (
                    <div className="prompt-history-content" tabIndex={0}>
                      <span className="prompts-preview-empty">（这一版正文为空）</span>
                    </div>
                  )}
                </>
              ) : (
                <div className="prompts-list-empty">{historyError || '选择左侧历史版本查看内容'}</div>
              )}
            </div>
          </div>
        </ModalFrame>
      )}

      {pendingOpen && (
        <PromptOptimizePendingModal
          onClose={() => {
            setPendingOpen(false)
            setInitialJobId(null)
          }}
          jobs={optJobs}
          initialJobId={initialJobId}
          onApply={applyOptimize}
          onDiscard={discardOptimize}
        />
      )}

      {optimizeTarget && (
        <PromptOptimizeProfileModal
          promptName={optimizeTarget}
          profiles={cfg?.cliConfigs ?? []}
          clis={clis}
          onClose={() => setOptimizeTarget(null)}
          onStart={(profileId) => submitOptimizeStart(optimizeTarget, profileId)}
        />
      )}
    </>
  )
}
