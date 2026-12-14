import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import { DiffModeEnum, DiffView } from '@git-diff-view/react'
import { generateDiffFile, getLang } from '@git-diff-view/file'
import '@git-diff-view/react/styles/diff-view-pure.css'
import type { ChangeFile, ChangeKind, GitChangeAction, GitDiffResult } from '@shared/types'
import { isConflictPair } from '@shared/git'
import { useNoteMenu } from './NoteContextMenu'
import { ConfirmDialog } from './ConfirmDialog'
import { toastFail, toastOk } from './ToastHost'
import {
  GIT_TREE_WIDTH_MAX,
  GIT_TREE_WIDTH_MIN,
  persistGitTreeWidth,
  setGitTreeWidth,
  useGitTreeWidth
} from '../gitTreeState'

/**
 * 提交页的变更分组。跟 VS Code 的口径一致：按 `git status` 的 XY 两列判；
 * X 列 = index 相对 HEAD（已暂存），Y 列 = 工作区相对 index（未暂存的改动）。
 * 冲突类（UU/AA/AU/UA/DU/UD/DD）全部归冲突页，这里不再出现。
 */
export type ChangeGroupKey = 'changes' | 'staged' | 'untracked'

/** 一个分组：标题 + 该组的文件清单 */
interface ChangeGroup {
  key: ChangeGroupKey
  label: string
  files: ChangeFile[]
}

/** 变更清单面板的状态挂在工作台里：状态栏入口与抽屉共用一份 */
export interface ChangesSession {
  /** 当前监听的工作目录；变更清单里的 path 是仓库根相对，解析绝对路径要用它 */
  workDir: string
  files: ChangeFile[]
  count: number
  open: boolean
  setOpen: (open: boolean) => void
  /** 整屏展示对比（盖住工作区，左侧树仍在，方便继续换文件） */
  maximized: boolean
  setMaximized: (maximized: boolean) => void
  /** 当前视图是否允许整屏；目录页是常显的整页视图，不需要再套一层整屏 */
  maximizable: boolean
  selected: string
  select: (path: string) => void
  diff: GitDiffResult | null
  loading: boolean
  error: string
  /** false = 统一视图，true = 并排 */
  split: boolean
  setSplit: (split: boolean) => void
  /** 折叠的目录路径集合 */
  collapsed: Set<string>
  toggleDir: (path: string) => void
  /** 折叠的分组（更改 / 已暂存 / 未跟踪） */
  collapsedGroups: Set<ChangeGroupKey>
  toggleGroup: (key: ChangeGroupKey) => void
  /** 批量操作勾选的文件路径（全局一份，跨分组按路径去重） */
  checked: Set<string>
  toggleChecked: (path: string) => void
  setCheckedMany: (paths: string[], checked: boolean) => void
  /** 暂存 / 取消暂存 / 放弃更改 / 删除未跟踪文件 / git rm；失败原因落到 actError，返回是否成功 */
  act: (action: GitChangeAction, paths: string[]) => Promise<boolean>
  /** 上一次 git 操作失败的原因；空串表示没有 */
  actError: string
  /** 在资源管理器里定位该文件 */
  reveal: (path: string) => void
}

/**
 * 分组判定：`??` 是未跟踪，X 列非空即已暂存，Y 列非空即工作区还有改动。
 * `MM` 这类两边都动了的文件会同时进「已暂存」和「更改」两组 —— 两组动作互不干扰：
 * 取消暂存只动 index，放弃更改只动工作区，合起来才是完整的一对操作。
 */
function groupFiles(files: ChangeFile[]): ChangeGroup[] {
  const changes: ChangeFile[] = []
  const staged: ChangeFile[] = []
  const untracked: ChangeFile[] = []
  for (const file of files) {
    // 冲突条目只在冲突页处理，提交页不展示，避免误把冲突文件暂存进提交
    if (isConflictPair(file.x, file.y)) continue
    if (file.x === '?' || file.y === '?') {
      untracked.push(file)
      continue
    }
    if (file.x !== ' ') staged.push(file)
    if (file.y !== ' ') changes.push(file)
  }
  // 空组不占位：大多数时候工作区只有一组，多一个空标题纯占地方
  const groups: ChangeGroup[] = [
    { key: 'changes', label: '更改', files: changes },
    { key: 'staged', label: '已暂存', files: staged },
    { key: 'untracked', label: '未跟踪', files: untracked }
  ]
  return groups.filter((group) => group.files.length > 0)
}

const BADGE: Record<ChangeKind, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  untracked: 'U',
  conflicted: 'C',
  bothDeleted: 'D',
  typechange: 'T'
}

const KIND_TITLE: Record<ChangeKind, string> = {
  modified: '已修改',
  added: '新增（已暂存）',
  deleted: '已删除',
  renamed: '重命名',
  untracked: '新文件（未跟踪）',
  conflicted: '有冲突',
  bothDeleted: '双方均已删除',
  typechange: '类型变化'
}

export function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i,
    ''
  )
}

/** 一个工作目录的变更栏 UI 状态：切标签（换目录）各自保留，回到这个目录时接着上次的看 */
interface ChangesUiState {
  open: boolean
  maximized: boolean
  selected: string
}

const changesUiByDir = new Map<string, ChangesUiState>()

/** 每个目录的变更栏状态（含整屏态），只活在本次会话里，与 open 一样不跨重启 */
function rememberChangesUi(workDir: string, patch: Partial<ChangesUiState>): void {
  const current = changesUiByDir.get(workDir) ?? {
    open: false,
    maximized: false,
    selected: ''
  }
  changesUiByDir.set(workDir, { ...current, ...patch })
}

/**
 * 工作目录的 git 变更：主进程按 workDir 推清单（目录监听 + git status），
 * 这里只负责按当前工作目录过滤、选文件、取 diff。
 * 对比模式由调用方持有（存进配置，跨会话与重启都记得）；
 * 打开 / 最大化 / 选中按目录分桶 —— 它们是「这个目录看到哪了」，不该被别的标签顶掉。
 * pollMs > 0 时面板可见期间定时重查：监听在个别文件系统上会漏事件，用它兜底；
 * 面板隐藏时不轮询也不订阅，靠窗口重新聚焦时补一次。
 */
export function useChanges(
  workDir: string,
  split: boolean,
  setSplit: (split: boolean) => void,
  pollMs = 0,
  allowMaximize = true,
  /** 应用级全局默认：无目录记录的新浮窗按上次是否最大化开局 */
  initialMaximized = false,
  /** 宿主给出的真实可见性（目录页常显 / 停靠面板选中 / 整屏）：可见即订阅主进程监听 */
  visible = false
): ChangesSession {
  const [files, setFiles] = useState<ChangeFile[]>([])
  const [open, setOpen] = useState(false)
  const [maximized, setMaximized] = useState(allowMaximize && initialMaximized)
  const [selected, setSelected] = useState('')
  const [diff, setDiff] = useState<GitDiffResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [collapsedGroups, setCollapsedGroups] = useState<Set<ChangeGroupKey>>(new Set())
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [actError, setActError] = useState('')

  useEffect(() => {
    setFiles([])
    setDiff(null)
    setError('')
    setCollapsed(new Set())
    setCollapsedGroups(new Set())
    setChecked(new Set())
    setActError('')
    // 恢复这个目录自己的变更栏状态；没看过的目录默认收起。
    // 整屏只在本会话内记忆，关闭面板时会被复位，重启后不会自己回到整屏
    const saved = workDir ? changesUiByDir.get(workDir) : undefined
    setOpen(saved?.open ?? false)
    // Map（本次运行内）优先，无记录时消费一次全局默认；allowMaximize=false 的目录页仍强制非整屏
    setMaximized(allowMaximize && (saved?.maximized ?? initialMaximized))
    setSelected(saved?.selected ?? '')
    if (!workDir) return
    let alive = true
    window.clichilds
      .gitChangesList(workDir)
      .then((list) => alive && setFiles(list))
      .catch(() => undefined)
    const off = window.clichilds.onGitChanges((payload) => {
      if (alive && payload.workDir === workDir) setFiles(payload.files)
    })
    return () => {
      alive = false
      off()
    }
  }, [workDir, allowMaximize])

  // 只有真的看得见时才订阅主进程的目录监听。停靠栏选中时，若整屏记忆为 true，
  // 停靠面板会被整屏覆盖（RightRail 的 dockCoveredByMax），只有整屏实际显示（open）才算可见；
  // 整屏必须与 GitMaxDrawer 的显示条件一致（maximized && open），收起后 open=false 不能再只认 maximized
  const maxShown = allowMaximize && maximized
  const watchActive = (visible && !maxShown) || (open && maxShown)

  useEffect(() => {
    if (!workDir || !watchActive) return
    void window.clichilds.gitChangesWatch(workDir).catch(() => undefined)
    return () => {
      void window.clichilds.gitChangesUnwatch(workDir).catch(() => undefined)
    }
  }, [workDir, watchActive])

  // 窗口重新回到前台时请主进程重算一次：面板没开着、或监听在个别文件系统上漏了事件，
  // 从外部提交完切回来也能立刻看到新清单。清单只经 git:changes 推送进入，避免与推送乱序覆盖
  useEffect(() => {
    if (!workDir) return
    const refresh = (): void => {
      void window.clichilds.gitChangesRefresh(workDir).catch(() => undefined)
    }
    const onVisible = (): void => {
      if (!document.hidden) refresh()
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [workDir])

  useEffect(() => {
    if (!workDir || pollMs <= 0 || !watchActive) return
    const timer = window.setInterval(() => {
      // 窗口在后台时不重算，切回来由上面的 focus 补拉兜住
      if (document.hidden) return
      void window.clichilds.gitChangesRefresh(workDir).catch(() => undefined)
    }, pollMs)
    return () => window.clearInterval(timer)
  }, [workDir, pollMs, watchActive])

  // 选中的文件不在清单里（改回原样 / 被提交 / 换目录后旧选择失效）就不取正文，免得看到过期 diff
  useEffect(() => {
    if (!selected || !files.some((file) => file.path === selected)) {
      setDiff(null)
      return
    }
    let alive = true
    const file = files.find((item) => item.path === selected)
    setLoading(true)
    setError('')
    window.clichilds
      .gitDiff({ workDir, path: selected, origPath: file?.origPath })
      .then((result) => alive && setDiff(result))
      .catch((e: unknown) => {
        if (!alive) return
        setDiff(null)
        setError(errorText(e))
      })
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
  }, [workDir, selected, files])

  // 文件被提交 / 放弃 / 删除后，勾选里可能残留已不存在的路径，及时清掉
  useEffect(() => {
    setChecked((old) => {
      if (old.size === 0) return old
      const alive = new Set(files.map((file) => file.path))
      const next = new Set([...old].filter((path) => alive.has(path)))
      return next.size === old.size ? old : next
    })
  }, [files])

  const setOpenPersist = (value: boolean): void => {
    setOpen(value)
    // 收起只记「不可见」，保留 maximized：用户最小化后再打开应回到之前的整屏状态
    if (workDir) rememberChangesUi(workDir, value ? { open: true } : { open: false })
  }
  const setMaximizedPersist = (value: boolean): void => {
    setMaximized(value)
    if (workDir) rememberChangesUi(workDir, { maximized: value })
    // 最大化必须看得见面板：目录页没有独立打开入口，靠这条兜住
    if (value) setOpenPersist(true)
  }

  const select = (path: string): void => {
    setSelected(path)
    setOpen(true)
    if (workDir) rememberChangesUi(workDir, { selected: path, open: true })
  }

  const toggleDir = (path: string): void => {
    setCollapsed((old) => {
      const next = new Set(old)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const reveal = (path: string): void => {
    void window.clichilds.gitReveal({ workDir, path }).catch(() => undefined)
  }

  const toggleGroup = (key: ChangeGroupKey): void => {
    setCollapsedGroups((old) => {
      const next = new Set(old)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const toggleChecked = (path: string): void => {
    setChecked((old) => {
      const next = new Set(old)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const setCheckedMany = (paths: string[], on: boolean): void => {
    setChecked((old) => {
      const next = new Set(old)
      for (const path of paths) {
        if (on) next.add(path)
        else next.delete(path)
      }
      return next
    })
  }

  /**
   * 一次 git 操作。清单不用这里手动改：主进程跑完命令会自己重算并推一份新的。
   * 失败只记录原因（表头显示），不打断面板 —— 单条失败（比如冲突文件放弃不了）不该挡住其它文件。
   */
  const act = async (action: GitChangeAction, paths: string[]): Promise<boolean> => {
    setActError('')
    const doneLabel =
      action === 'stage'
        ? '已暂存'
        : action === 'unstage'
          ? '已取消暂存'
          : action === 'discard'
            ? '已放弃更改'
            : action === 'rm'
              ? '已 git rm'
              : '已删除文件'
    try {
      const result = await window.clichilds.gitAct({ workDir, action, paths })
      if (!result.ok) {
        // 表头会显示原因，但抽屉收起时看不见，失败必须同时给一条可读提示
        const message = result.error ?? '操作失败'
        setActError(message)
        toastFail(message)
        return false
      }
      toastOk(doneLabel)
      return true
    } catch (e: unknown) {
      const message = errorText(e)
      setActError(message)
      toastFail(message)
      return false
    }
  }

  return {
    workDir,
    files,
    count: files.length,
    open,
    setOpen: setOpenPersist,
    maximized: allowMaximize && maximized,
    setMaximized: allowMaximize ? setMaximizedPersist : () => undefined,
    maximizable: allowMaximize,
    selected,
    select,
    diff,
    loading,
    error,
    split,
    setSplit,
    collapsed,
    toggleDir,
    collapsedGroups,
    toggleGroup,
    checked,
    toggleChecked,
    setCheckedMany,
    act,
    actError,
    reveal
  }
}

/* ---------------- 图标：统一细线 1px / 16px 网格，跟表头那组同风格 ---------------- */

/** 状态栏变更入口：git 标志（菱形外框 + 主干与分支三个节点）；目录卡片的改动入口复用同一个 */
export function IconChanges(): JSX.Element {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M8 1.3 14.7 8 8 14.7 1.3 8Z" />
      <path d="M6.2 6.1v3.7" />
      <path d="M10.2 7.6v.6a1.9 1.9 0 0 1-1.9 1.9h-.7" />
      <circle cx="6.2" cy="5.1" r="1" />
      <circle cx="6.2" cy="10.9" r="1" />
      <circle cx="10.2" cy="6.5" r="1" />
    </svg>
  )
}

function IconSplit(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth="1">
        <rect x="2.5" y="3.5" width="11" height="9" rx="1" />
        <path d="M8 3.5v9" />
      </g>
    </svg>
  )
}

function IconUnified(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" fill="none" stroke="currentColor" strokeWidth="1" />
    </svg>
  )
}

/** 最大化：四角向外的箭头 */
function IconExpand(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" fill="none" stroke="currentColor" strokeWidth="1" />
    </svg>
  )
}

/** 还原：四角向内的箭头 */
function IconRestore(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5" fill="none" stroke="currentColor" strokeWidth="1" />
    </svg>
  )
}

/** 在资源管理器中打开：文件夹轮廓 */
function IconFolder(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path
        d="M2.5 12.5V4.5h4l1.3 1.8h5.7v6.2z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** 暂存：加号 —— 把工作区改动放进 index */
function IconStage(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path d="M3.5 8h9M8 3.5v9" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

/** 取消暂存：减号 —— 把改动从 index 退回工作区 */
function IconUnstage(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path d="M3.5 8h9" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

/** 放弃更改：向左回绕的撤销箭头 */
function IconDiscard(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6.4 3.4 3.2 6.6l3.2 3.2" />
        <path d="M3.2 6.6h5.3a3.4 3.4 0 0 1 0 6.8H4.8" />
      </g>
    </svg>
  )
}

/** 删除未跟踪文件：垃圾桶 */
function IconTrash(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3.4 4.3h9.2" />
        <path d="M6.4 4.3V2.9h3.2v1.4" />
        <path d="M4.7 4.3l.6 8.8h5.4l.6-8.8" />
      </g>
    </svg>
  )
}

/** 更多操作：水平三点 */
function IconDots(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="currentColor">
      <circle cx="3" cy="8" r="1.5" />
      <circle cx="8" cy="8" r="1.5" />
      <circle cx="13" cy="8" r="1.5" />
    </svg>
  )
}

export interface TreeNode {
  name: string
  path: string
  dir: boolean
  children: Map<string, TreeNode>
  file?: ChangeFile
}

/** 把扁平路径拼成目录树；目录在前、同层按名字排 */
export function buildTree(files: ChangeFile[]): TreeNode {
  const root: TreeNode = { name: '', path: '', dir: true, children: new Map() }
  for (const file of files) {
    const parts = file.path.split('/')
    let node = root
    parts.forEach((part, index) => {
      const isFile = index === parts.length - 1
      let next = node.children.get(part)
      if (!next) {
        next = { name: part, path: parts.slice(0, index + 1).join('/'), dir: !isFile, children: new Map() }
        node.children.set(part, next)
      }
      if (isFile) next.file = file
      node = next
    })
  }
  return root
}

export function sortedChildren(node: TreeNode): TreeNode[] {
  return [...node.children.values()].sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

/**
 * 一个变更文件行。单独抽成组件是为了让每行都有自己的右键菜单与确认弹窗（hooks 不能写在 map 里）：
 * 「复制路径」与「加入便签」都要绝对路径，而清单里的 path 是仓库根相对，
 * 只能交给主进程解析（工作目录可能是仓库的子目录，渲染层拼不出正确的根）。
 *
 * 右侧图标按所在分组给：更改 = 放弃 + 暂存，已暂存 = 取消暂存，未跟踪 = 删除 + 暂存，
 * 双方均已删除 = git rm。
 * 放弃与删除不可逆，先弹 ConfirmDialog；暂存 / 取消暂存只动 index，点了就直接做。
 */
function ChangeFileRow({
  session,
  group,
  file,
  name,
  pad,
  active
}: {
  session: ChangesSession
  group: ChangeGroupKey
  file: ChangeFile
  name: string
  pad: CSSProperties
  active: boolean
}): JSX.Element {
  const menu = useNoteMenu({
    workDir: session.workDir,
    target: { label: file.path, relativePath: file.path }
  })
  const [pending, setPending] = useState<GitChangeAction | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<{ right: number; top: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const toggleMenu = (e: ReactMouseEvent): void => {
    e.stopPropagation()
    if (menuOpen) {
      setMenuOpen(false)
      return
    }
    const box = triggerRef.current?.getBoundingClientRect()
    if (!box) return
    const spaceBelow = window.innerHeight - box.bottom
    if (spaceBelow < 180) {
      setMenuPos({ right: window.innerWidth - box.right, top: Math.max(10, box.top - 160) })
    } else {
      setMenuPos({ right: window.innerWidth - box.right, top: box.bottom + 4 })
    }
    setMenuOpen(true)
  }

  useEffect(() => {
    if (!menuOpen) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    const onDown = (event: MouseEvent): void => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (triggerRef.current?.contains(target) || target.closest('.chg-more-menu')) return
      setMenuOpen(false)
    }
    const onScroll = (): void => {
      setMenuOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [menuOpen])

  return (
    <div
      className={`chg-row file ${active ? 'on' : ''} ${menuOpen ? 'menu-open' : ''}`}
      style={pad}
      role="button"
      tabIndex={0}
      title={`${KIND_TITLE[file.kind]} · ${file.path}（git: ${file.x}${file.y}）`}
      onClick={() => session.select(file.path)}
      onContextMenu={(e) => {
        setMenuOpen(false)
        menu.onContextMenu(e)
      }}
      onKeyDown={(e) => {
        // 焦点在行内勾选框 / 更多按钮上时，回车与空格归它们自己，不能被整行抢走
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          session.select(file.path)
        }
      }}
    >
      <input
        type="checkbox"
        className="chg-check"
        checked={session.checked.has(file.path)}
        aria-label={session.checked.has(file.path) ? `取消选择 ${file.path}` : `选择 ${file.path}`}
        title={session.checked.has(file.path) ? '取消选择' : '选择此文件（用于批量操作）'}
        onClick={(e) => e.stopPropagation()}
        onChange={() => session.toggleChecked(file.path)}
      />
      <span className={`chg-badge ${file.kind}`}>{BADGE[file.kind]}</span>
      <span className="chg-name">{name}</span>
      <span className="chg-actions">
        <button
          ref={triggerRef}
          className="chg-act chg-more-btn"
          title="更多操作"
          onClick={toggleMenu}
        >
          <IconDots />
        </button>
      </span>
      {menuOpen && menuPos && createPortal(
        <div
          className="notes-menu chg-more-menu"
          style={{ right: menuPos.right, top: menuPos.top }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {group === 'changes' && (
            <>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  setMenuOpen(false)
                  void session.act('stage', [file.path])
                }}
              >
                <IconStage />
                <span>暂存此文件</span>
              </button>
              <button
                type="button"
                className="danger"
                onClick={(e) => {
                  e.stopPropagation()
                  setMenuOpen(false)
                  setPending('discard')
                }}
              >
                <IconDiscard />
                <span>放弃更改</span>
              </button>
            </>
          )}
          {group === 'staged' && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                setMenuOpen(false)
                void session.act('unstage', [file.path])
              }}
            >
              <IconUnstage />
              <span>取消暂存</span>
            </button>
          )}
          {group === 'untracked' && (
            <>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  setMenuOpen(false)
                  void session.act('stage', [file.path])
                }}
              >
                <IconStage />
                <span>暂存此文件</span>
              </button>
              <button
                type="button"
                className="danger"
                onClick={(e) => {
                  e.stopPropagation()
                  setMenuOpen(false)
                  setPending('remove')
                }}
              >
                <IconTrash />
                <span>删除此文件</span>
              </button>
            </>
          )}
          {session.maximizable && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                setMenuOpen(false)
                session.select(file.path)
                session.setMaximized(true)
              }}
            >
              <IconExpand />
              <span>整屏查看对比</span>
            </button>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              setMenuOpen(false)
              session.reveal(file.path)
            }}
          >
            <IconFolder />
            <span>在资源管理器中打开</span>
          </button>
        </div>,
        document.body
      )}
      {menu.menu}
      {pending ? (
        <ConfirmDialog
          title={pending === 'discard' ? '放弃更改' : pending === 'remove' ? '删除未跟踪文件' : 'git rm 文件'}
          confirmText={pending === 'discard' ? '放弃更改' : pending === 'remove' ? '删除文件' : 'git rm'}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            void session.act(pending, [file.path])
            setPending(null)
          }}
        >
          {pending === 'discard'
            ? `将丢弃 ${file.path} 在工作区里的改动，恢复到最近一次暂存/提交的内容，此操作不可撤销。`
            : pending === 'remove'
              ? `将从磁盘删除未跟踪文件 ${file.path}（git 里没有它的历史，删了找不回来），此操作不可撤销。`
              : `将把 ${file.path} 从索引中移除，解除「双方均已删除」的未合并条目；此操作只影响索引，重命名/重命名这类冲突的另一侧条目（AU/UA）需要单独处理。`}
        </ConfirmDialog>
      ) : null}
    </div>
  )
}

/** 组内的一棵子树：目录可折叠，文件行 hover 露出该组允许的操作 */
function renderNodes(session: ChangesSession, group: ChangeGroupKey, node: TreeNode, depth: number): JSX.Element[] {
  return sortedChildren(node).flatMap((child) => {
    const pad = { paddingLeft: `${8 + depth * 14}px` }
    if (child.dir) {
      const folded = session.collapsed.has(child.path)
      return [
        <button
          key={`d:${group}:${child.path}`}
          className="chg-row dir"
          style={pad}
          title={child.path}
          onClick={() => session.toggleDir(child.path)}
        >
          <span className="chg-arrow">{folded ? '▸' : '▾'}</span>
          <span className="chg-name">{child.name}</span>
        </button>,
        ...(folded ? [] : renderNodes(session, group, child, depth + 1))
      ]
    }
    const file = child.file
    // 文件节点一定带 file（buildTree 在最后一段上赋的），没有就说明树被改坏了
    if (!file) return []
    return [
      <ChangeFileRow
        // 同一路径可能同时属于「更改」与「已暂存」（MM），key 必须带上分组
        key={`f:${group}:${child.path}`}
        session={session}
        group={group}
        file={file}
        name={child.name}
        pad={pad}
        active={file.path === session.selected}
      />
    ]
  })
}

/** 分组批量操作：label 用于 tooltip，confirm 存在时先弹二次确认 */
interface BatchAction {
  action: GitChangeAction
  label: string
  icon: JSX.Element
  danger?: boolean
  confirm?: {
    title: string
    confirmText: string
    body: (paths: string[]) => string
  }
}

/** 确认弹窗里列出将被处理的路径：最多 8 个，多的一起报总数 */
function listPaths(paths: string[]): string {
  const head = paths.slice(0, 8)
  return paths.length > head.length ? `${head.join('、')} 等 ${paths.length} 个文件` : head.join('、')
}

/** 每个分组能做的批量动作；作用范围由调用处决定（勾选了就只处理勾选项） */
const BATCH_ACTIONS: Record<ChangeGroupKey, BatchAction[]> = {
  changes: [
    { action: 'stage', label: '暂存', icon: <IconStage /> },
    {
      action: 'discard',
      label: '放弃更改',
      icon: <IconDiscard />,
      danger: true,
      confirm: {
        title: '放弃所选更改',
        confirmText: '放弃更改',
        body: (paths) =>
          `将丢弃 ${paths.length} 个文件在工作区里的改动（${listPaths(paths)}），恢复到最近一次暂存/提交的内容，此操作不可撤销。`
      }
    }
  ],
  staged: [{ action: 'unstage', label: '取消暂存', icon: <IconUnstage /> }],
  untracked: [
    { action: 'stage', label: '暂存', icon: <IconStage /> },
    {
      action: 'remove',
      label: '删除文件',
      icon: <IconTrash />,
      danger: true,
      confirm: {
        title: '删除未跟踪文件',
        confirmText: '删除文件',
        body: (paths) =>
          `将从磁盘删除 ${paths.length} 个未跟踪文件（${listPaths(paths)}），git 里没有它们的历史，删了找不回来，此操作不可撤销。`
      }
    }
  ]
}

/** 已确认的批量操作：文案在点击时定稿，弹窗里直接展示 */
interface BatchConfirm {
  action: GitChangeAction
  paths: string[]
  title: string
  confirmText: string
  body: string
}

/**
 * 左侧变更树：先按「更改 / 已暂存 / 未跟踪」分成可折叠的小节，节内仍是目录树。
 * 冲突条目只在冲突页处理；分组与目录树都在 files 变化时才重算，hover 之类的交互不会触发。
 */
export function ChangeTree({ session, width }: { session: ChangesSession; width?: number }): JSX.Element {
  const [batchConfirm, setBatchConfirm] = useState<BatchConfirm | null>(null)
  const groups = useMemo(
    () =>
      groupFiles(session.files).map((group) => ({
        key: group.key,
        label: group.label,
        count: group.files.length,
        files: group.files,
        tree: buildTree(group.files)
      })),
    [session.files]
  )

  const navStyle = width ? { width: `${width}px`, flex: `0 0 ${width}px` } : undefined

  if (session.count === 0) {
    return (
      <nav className="output-list chg-list" style={navStyle}>
        <p className="hint" style={{ padding: 12 }}>
          工作目录暂无改动
        </p>
      </nav>
    )
  }

  // 只有冲突时也不在提交页列条目，提示去冲突页处理
  if (groups.length === 0) {
    return (
      <nav className="output-list chg-list" style={navStyle}>
        <p className="hint" style={{ padding: 12 }}>
          没有可提交的改动，冲突文件请在「冲突」页处理
        </p>
      </nav>
    )
  }

  /** 执行批量动作；成功后把处理过的勾选清掉，避免文件换组后还挂着旧勾选 */
  const runBatch = async (action: GitChangeAction, paths: string[]): Promise<void> => {
    const ok = await session.act(action, paths)
    if (ok) session.setCheckedMany(paths, false)
  }

  /** 勾选了就只处理勾选项，没勾选退回整组；不可逆动作先弹确认 */
  const triggerBatch = (plan: BatchAction, files: ChangeFile[]): void => {
    const picked = files.filter((file) => session.checked.has(file.path)).map((file) => file.path)
    const paths = picked.length > 0 ? picked : files.map((file) => file.path)
    if (paths.length === 0) return
    if (!plan.confirm) {
      void runBatch(plan.action, paths)
      return
    }
    setBatchConfirm({
      action: plan.action,
      paths,
      title: plan.confirm.title,
      confirmText: plan.confirm.confirmText,
      body: plan.confirm.body(paths)
    })
  }

  return (
    <nav className="output-list chg-list" style={navStyle}>
      {groups.map((group) => {
        const folded = session.collapsedGroups.has(group.key)
        const paths = group.files.map((file) => file.path)
        const picked = paths.filter((path) => session.checked.has(path)).length
        const allChecked = paths.length > 0 && picked === paths.length
        return (
          <section key={group.key} className="chg-group">
            <div className="chg-group-head">
              <input
                type="checkbox"
                className="chg-check"
                checked={allChecked}
                aria-label={`全选 ${group.label}`}
                ref={(el): void => {
                  if (el) el.indeterminate = picked > 0 && !allChecked
                }}
                title={`${picked > 0 ? `已选 ${picked} 个，` : ''}点击${allChecked ? '取消全选' : '全选本组'}`}
                onChange={() => session.setCheckedMany(paths, !allChecked)}
              />
              <button
                className="chg-group-toggle"
                title={`${group.label} ${group.count} 个文件，点击${folded ? '展开' : '折叠'}`}
                onClick={() => session.toggleGroup(group.key)}
              >
                <span className="chg-arrow">{folded ? '▸' : '▾'}</span>
                <span className="chg-group-name">{group.label}</span>
                <span className="chg-group-count">{group.count}</span>
              </button>
              <span className="chg-group-ops">
                {BATCH_ACTIONS[group.key].map((plan) => {
                  const count = picked > 0 ? picked : paths.length
                  return (
                    <button
                      key={`${plan.action}:${plan.label}`}
                      type="button"
                      className={`chg-act${plan.danger ? ' danger' : ''}`}
                      title={`${plan.label}${picked > 0 ? `所选 ${count} 个` : `整组 ${count} 个`}`}
                      onClick={() => triggerBatch(plan, group.files)}
                    >
                      {plan.icon}
                    </button>
                  )
                })}
              </span>
            </div>
            {folded ? null : renderNodes(session, group.key, group.tree, 0)}
          </section>
        )
      })}
      {batchConfirm ? (
        <ConfirmDialog
          title={batchConfirm.title}
          confirmText={batchConfirm.confirmText}
          onCancel={() => setBatchConfirm(null)}
          onConfirm={() => {
            const pending = batchConfirm
            setBatchConfirm(null)
            void runBatch(pending.action, pending.paths)
          }}
        >
          {batchConfirm.body}
        </ConfirmDialog>
      ) : null}
    </nav>
  )
}

/** 字节数按量级给人类可读值；读不到（文件已删除且 HEAD 里也没有）给 — */
function sizeText(bytes?: number): string {
  if (bytes === undefined) return '—'
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/** 图片：内容栏直接画出来，底部一行挂绝对路径与大小 */
function ImagePreview({
  diff,
  onContextMenu
}: {
  diff: GitDiffResult
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void
}): JSX.Element {
  const path = diff.absolutePath ?? diff.path
  return (
    <article className="output-preview chg-preview chg-image" onContextMenu={onContextMenu}>
      <img src={diff.dataUrl} alt={diff.path} />
      <div className="chg-fact-foot">
        <span className="chg-fact-val" title={path}>{path}</span>
        <span>{sizeText(diff.size)}</span>
      </div>
    </article>
  )
}

/**
 * 其它不可展示的文件（zip / tar.gz / 可执行文件…）：给绝对路径与大小；
 * 可执行的再补一行 git 记录的权限位 —— Windows 的 stat 恒为 100666，可执行标记只有 git 在记。
 */
function FileFacts({
  diff,
  onContextMenu
}: {
  diff: GitDiffResult
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void
}): JSX.Element {
  const path = diff.absolutePath ?? diff.path
  return (
    <article className="output-preview chg-preview chg-facts" onContextMenu={onContextMenu}>
      <p className="hint">二进制文件，不显示差异</p>
      <div className="chg-fact">
        <span className="chg-fact-key">绝对路径</span>
        <span className="chg-fact-val" title={path}>{path}</span>
      </div>
      <div className="chg-fact">
        <span className="chg-fact-key">大小</span>
        <span className="chg-fact-val">{sizeText(diff.size)}</span>
      </div>
      {diff.mode === '100755' ? (
        <div className="chg-fact">
          <span className="chg-fact-key">权限</span>
          <span className="chg-fact-val">{diff.mode} · 可执行</span>
        </div>
      ) : null}
    </article>
  )
}

/**
 * 新文件 / 已删除文件的纯文本预览：整文件只有一个方向的变化，
 * 再走逐行 diff 会把每一行都涂成绿色/红色，观感极差；这里只给行号与正文。
 */
function PlainFilePane({
  text,
  title,
  truncated,
  onContextMenu
}: {
  text: string
  title: string
  truncated?: boolean
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void
}): JSX.Element {
  const lines = text.split('\n')
  // 文末换行会多切出一个空串，不算真实行
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return (
    <article className="output-preview chg-preview" onContextMenu={onContextMenu}>
      <div className="chg-plain-head">
        <span className="chg-plain-title">{title}</span>
        <span className="chg-plain-count">{lines.length} 行</span>
        {truncated ? <span className="chg-plain-note">文件较大，仅展示前面部分</span> : null}
      </div>
      <div className="chg-plain-body">
        {lines.length === 0 ? (
          <p className="chg-plain-empty">文件内容为空</p>
        ) : (
          <pre className="chg-plain-pre">
            {lines.map((line, index) => (
              <span className="chg-plain-line" key={index}>
                <span className="chg-plain-no" aria-hidden="true">{index + 1}</span>
                <span className="chg-plain-text">{line || ' '}</span>
              </span>
            ))}
          </pre>
        )}
      </div>
    </article>
  )
}

/** 右侧对比区：旧/新正文交给组件自己算差异；图片与非文本文件走上面两条支路 */
export function DiffPane({ session, dark }: { session: ChangesSession; dark: boolean }): JSX.Element {
  const file = session.files.find((item) => item.path === session.selected)
  // 对比正文里选中一段也能直接进便签
  const menu = useNoteMenu({ workDir: session.workDir, selectionCopyLabel: '复制选中' })
  // 整文件新增/删除不做逐行 diff：按 git 状态判定，避免「内容被清空」被误当成「文件已删除」
  const kind = file?.kind
  const plainMode = session.diff
    ? !session.diff.binary && !session.diff.dataUrl
      ? kind === 'added' || kind === 'untracked'
        ? 'added'
        : kind === 'deleted' || kind === 'bothDeleted'
          ? 'deleted'
          : null
      : null
    : null

  // 注意先 init + build：DiffView 拿到 diffFile 后走的是 _getFullBundle/_mergeFullBundle，
  // 没构建过的实例会报 "Invalid bundle data. Try calling the 'initRaw' function before merge / getBundle"。
  const diffFile = useMemo(() => {
    if (!session.diff || plainMode) return null
    const lang = getLang(session.diff.path)
    const generated = generateDiffFile(
      file?.origPath ?? session.diff.path,
      session.diff.oldText,
      session.diff.path,
      session.diff.newText,
      lang,
      lang
    )
    generated.initTheme(dark ? 'dark' : 'light')
    generated.init()
    generated.buildSplitDiffLines()
    generated.buildUnifiedDiffLines()
    return generated
  }, [session.diff, file?.origPath, dark, plainMode])

  if (session.error) return <p className="hint" style={{ padding: 24 }}>读取失败：{session.error}</p>
  if (!session.selected) return <p className="hint" style={{ padding: 24 }}>选择左侧文件查看改动</p>
  if (session.loading && !session.diff) return <p className="hint" style={{ padding: 24 }}>读取中…</p>
  if (!session.diff) return <p className="hint" style={{ padding: 24 }}>该文件没有可展示的改动</p>
  if (session.diff.dataUrl) return <ImagePreview diff={session.diff} onContextMenu={menu.onContextMenu} />
  if (session.diff.binary) return <FileFacts diff={session.diff} onContextMenu={menu.onContextMenu} />

  if (plainMode) {
    const isAdded = plainMode === 'added'
    return (
      <>
        <PlainFilePane
          text={isAdded ? session.diff.newText : session.diff.oldText}
          title={isAdded ? '新文件全文' : '文件已删除 · 显示删除前内容'}
          truncated={session.diff.truncated}
          onContextMenu={menu.onContextMenu}
        />
        {menu.menu}
      </>
    )
  }

  if (!diffFile) return <p className="hint" style={{ padding: 24 }}>该文件没有可展示的改动</p>

  return (
    <>
      <article className="output-preview chg-preview" onContextMenu={menu.onContextMenu}>
        <DiffView
          diffFile={diffFile}
          diffViewMode={session.split ? DiffModeEnum.Split : DiffModeEnum.Unified}
          diffViewTheme={dark ? 'dark' : 'light'}
          diffViewHighlight
          diffViewFontSize={12}
        />
      </article>
      {menu.menu}
    </>
  )
}

/**
 * 变更主体区域共享容器组件：
 * 包含左侧变更树、垂直可拖拽 resizer 分隔条、以及右侧 Diff 对比视图；
 * 自动同步共享树宽记忆并根据当前容器宽度动态钳制，保证右侧 Diff 区可用。
 */
export function ChangesViewBody({
  session,
  dark,
  className
}: {
  session: ChangesSession
  dark: boolean
  className?: string
}): JSX.Element {
  const treeWidth = useGitTreeWidth()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [actualWidth, setActualWidth] = useState(treeWidth)
  const [containerWidth, setContainerWidth] = useState(0)

  // 停靠面板、整屏、还原后的首帧容器宽都不同：持续量宽，树宽才能跟着重新钳制。
  // 只看 treeWidth 的话，首次挂载（ref 尚为 null）会直接用记忆值把 Diff 区挤没
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    setContainerWidth(el.clientWidth)
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width
      if (next !== undefined) setContainerWidth(next)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // 容器尺寸钳制：确保右侧 Diff 区至少预留 120px 宽度
  const clampedWidth = useMemo(() => {
    if (containerWidth <= 0) return treeWidth
    const maxAllowed = Math.max(GIT_TREE_WIDTH_MIN, containerWidth - 125)
    return Math.min(treeWidth, maxAllowed)
  }, [treeWidth, containerWidth])

  useEffect(() => {
    setActualWidth(clampedWidth)
  }, [clampedWidth])

  const handleResizeStart = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = actualWidth
    let currentWidth = startWidth

    const onPointerMove = (e: PointerEvent): void => {
      const delta = e.clientX - startX
      const containerW = containerRef.current?.clientWidth ?? 1000
      const maxAllowed = Math.max(GIT_TREE_WIDTH_MIN, Math.min(GIT_TREE_WIDTH_MAX, containerW - 125))
      const next = Math.round(Math.min(maxAllowed, Math.max(GIT_TREE_WIDTH_MIN, startWidth + delta)))
      currentWidth = next
      setActualWidth(next)
      setGitTreeWidth(next)
    }

    const finishDrag = (): void => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', finishDrag)
      window.removeEventListener('blur', finishDrag)
      document.body.classList.remove('dock-resizing')
      persistGitTreeWidth(currentWidth)
    }

    document.body.classList.add('dock-resizing')
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', finishDrag)
    window.addEventListener('blur', finishDrag)
  }

  return (
    <div className={`output-body ${className ?? ''}`} ref={containerRef}>
      <ChangeTree session={session} width={actualWidth} />
      <div
        className="chg-tree-resizer"
        onPointerDown={handleResizeStart}
        title="拖动调整树结构栏宽度"
      />
      <DiffPane session={session} dark={dark} />
    </div>
  )
}

/**
 * 表头右侧的控制组：视图切换 + 最大化/还原。
 * withSplit=false 时只保留最大化/还原 —— 日志与冲突页有各自的视图控件，
 * 但整屏/还原按钮与页卡无关，切页后必须继续可见。
 */
export function HeadControls({
  session,
  withSplit = true
}: {
  session: ChangesSession
  withSplit?: boolean
}): JSX.Element {
  return (
    <>
      {withSplit ? (
        <button
          className="chg-mode"
          title={session.split ? '当前：并排，点击切换为统一视图' : '当前：统一，点击切换为并排视图'}
          onClick={() => session.setSplit(!session.split)}
        >
          {session.split ? <IconSplit /> : <IconUnified />}
        </button>
      ) : null}
      {session.maximizable && (
        <button
          className="chg-mode"
          title={session.maximized ? '还原到下方 Git 窗口' : '整屏查看对比'}
          onClick={() => session.setMaximized(!session.maximized)}
        >
          {session.maximized ? <IconRestore /> : <IconExpand />}
        </button>
      )}
    </>
  )
}

