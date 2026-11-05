import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import { DiffModeEnum, DiffView } from '@git-diff-view/react'
import { generateDiffFile, getLang } from '@git-diff-view/file'
import '@git-diff-view/react/styles/diff-view-pure.css'
import type { ChangeFile, ChangeKind, GitChangeAction, GitDiffResult } from '@shared/types'
import { useDrawerHeight } from './useDrawerHeight'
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
 * 变更清单的三个分组。跟 VS Code 的口径一致：按 `git status` 的 XY 两列判，不看 kind。
 * X 列 = index 相对 HEAD（已暂存），Y 列 = 工作区相对 index（未暂存的改动）。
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
  /** 暂存 / 取消暂存 / 放弃更改 / 删除未跟踪文件；失败原因落到 actError */
  act: (action: GitChangeAction, paths: string[]) => Promise<void>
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
  typechange: 'T'
}

const KIND_TITLE: Record<ChangeKind, string> = {
  modified: '已修改',
  added: '新增（已暂存）',
  deleted: '已删除',
  renamed: '重命名',
  untracked: '新文件（未跟踪）',
  conflicted: '有冲突',
  typechange: '类型变化'
}

function errorText(e: unknown): string {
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

function rememberChangesUi(workDir: string, patch: Partial<ChangesUiState>): void {
  const current = changesUiByDir.get(workDir) ?? { open: false, maximized: false, selected: '' }
  changesUiByDir.set(workDir, { ...current, ...patch })
}

/**
 * 工作目录的 git 变更：主进程按 workDir 推清单（目录监听 + git status），
 * 这里只负责按当前工作目录过滤、选文件、取 diff。
 * 对比模式由调用方持有（存进配置，跨会话与重启都记得）；
 * 打开 / 最大化 / 选中按目录分桶 —— 它们是「这个目录看到哪了」，不该被别的标签顶掉。
 * pollMs > 0 时自己定时重查：主进程只监听有终端在跑的目录，没终端的目录收不到推送。
 */
export function useChanges(
  workDir: string,
  split: boolean,
  setSplit: (split: boolean) => void,
  pollMs = 0
): ChangesSession {
  const [files, setFiles] = useState<ChangeFile[]>([])
  const [open, setOpen] = useState(false)
  const [maximized, setMaximized] = useState(false)
  const [selected, setSelected] = useState('')
  const [diff, setDiff] = useState<GitDiffResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [collapsedGroups, setCollapsedGroups] = useState<Set<ChangeGroupKey>>(new Set())
  const [actError, setActError] = useState('')

  useEffect(() => {
    setFiles([])
    setDiff(null)
    setError('')
    setCollapsed(new Set())
    setCollapsedGroups(new Set())
    setActError('')
    // 恢复这个目录自己的变更栏状态；没看过的目录默认收起
    const saved = workDir ? changesUiByDir.get(workDir) : undefined
    setOpen(saved?.open ?? false)
    setMaximized(saved?.maximized ?? false)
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
  }, [workDir])

  useEffect(() => {
    if (!workDir || pollMs <= 0) return
    const timer = window.setInterval(() => {
      window.clichilds.gitChangesList(workDir).then(setFiles).catch(() => undefined)
    }, pollMs)
    return () => window.clearInterval(timer)
  }, [workDir, pollMs])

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

  const setOpenPersist = (value: boolean): void => {
    setOpen(value)
    if (workDir) rememberChangesUi(workDir, { open: value })
  }
  const setMaximizedPersist = (value: boolean): void => {
    setMaximized(value)
    if (workDir) rememberChangesUi(workDir, { maximized: value })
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

  /**
   * 一次 git 操作。清单不用这里手动改：主进程跑完命令会自己重算并推一份新的。
   * 失败只记录原因（表头显示），不打断面板 —— 单条失败（比如冲突文件放弃不了）不该挡住其它文件。
   */
  const act = async (action: GitChangeAction, paths: string[]): Promise<void> => {
    setActError('')
    const doneLabel =
      action === 'stage' ? '已暂存' : action === 'unstage' ? '已取消暂存' : action === 'discard' ? '已放弃更改' : '已删除文件'
    try {
      const result = await window.clichilds.gitAct({ workDir, action, paths })
      if (!result.ok) {
        // 表头会显示原因，但抽屉收起时看不见，失败必须同时给一条可读提示
        const message = result.error ?? '操作失败'
        setActError(message)
        toastFail(message)
        return
      }
      toastOk(doneLabel)
    } catch (e: unknown) {
      const message = errorText(e)
      setActError(message)
      toastFail(message)
    }
  }

  return {
    workDir,
    files,
    count: files.length,
    open,
    setOpen: setOpenPersist,
    maximized,
    setMaximized: setMaximizedPersist,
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
    act,
    actError,
    reveal
  }
}

/** 状态栏最右侧的变更入口；没有改动时不占位 */
export function ChangesTrigger({ session }: { session: ChangesSession }): JSX.Element | null {
  if (session.count === 0) return null
  return (
    <button
      className="output-trigger status-pill"
      title={`工作目录有 ${session.count} 个文件变动，点击查看变更文件与改动内容`}
      onClick={() => session.setOpen(!session.open)}
    >
      <IconChanges />
      <span className="status-count">{session.count}</span>
    </button>
  )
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

interface TreeNode {
  name: string
  path: string
  dir: boolean
  children: Map<string, TreeNode>
  file?: ChangeFile
}

/** 把扁平路径拼成目录树；目录在前、同层按名字排 */
function buildTree(files: ChangeFile[]): TreeNode {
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

function sortedChildren(node: TreeNode): TreeNode[] {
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
 * 右侧图标按所在分组给：更改 = 放弃 + 暂存，已暂存 = 取消暂存，未跟踪 = 删除 + 暂存。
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
    target: { label: file.path, kind: 'file', relativePath: file.path }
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
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          session.select(file.path)
        }
      }}
    >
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
          title={pending === 'discard' ? '放弃更改' : '删除未跟踪文件'}
          confirmText={pending === 'discard' ? '放弃更改' : '删除文件'}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            void session.act(pending, [file.path])
            setPending(null)
          }}
        >
          {pending === 'discard'
            ? `将丢弃 ${file.path} 在工作区里的改动，恢复到最近一次暂存/提交的内容，此操作不可撤销。`
            : `将从磁盘删除未跟踪文件 ${file.path}（git 里没有它的历史，删了找不回来），此操作不可撤销。`}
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

/**
 * 左侧变更树：先按「更改 / 已暂存 / 未跟踪」分成三个可折叠的小节，节内仍是目录树。
 * 分组与目录树都在 files 变化时才重算，hover 之类的交互不会触发。
 */
export function ChangeTree({ session, width }: { session: ChangesSession; width?: number }): JSX.Element {
  const groups = useMemo(
    () =>
      groupFiles(session.files).map((group) => ({
        key: group.key,
        label: group.label,
        count: group.files.length,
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

  return (
    <nav className="output-list chg-list" style={navStyle}>
      {groups.map((group) => {
        const folded = session.collapsedGroups.has(group.key)
        return (
          <section key={group.key} className="chg-group">
            <button
              className="chg-group-head"
              title={`${group.label} ${group.count} 个文件，点击${folded ? '展开' : '折叠'}`}
              onClick={() => session.toggleGroup(group.key)}
            >
              <span className="chg-arrow">{folded ? '▸' : '▾'}</span>
              <span className="chg-group-name">{group.label}</span>
              <span className="chg-group-count">{group.count}</span>
            </button>
            {folded ? null : renderNodes(session, group.key, group.tree, 0)}
          </section>
        )
      })}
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

/** 右侧对比区：旧/新正文交给组件自己算差异；图片与非文本文件走上面两条支路 */
export function DiffPane({ session, dark }: { session: ChangesSession; dark: boolean }): JSX.Element {
  const file = session.files.find((item) => item.path === session.selected)
  // 对比正文里选中一段也能直接进便签
  const menu = useNoteMenu({ workDir: session.workDir, selectionCopyLabel: '复制选中' })

  // 注意先 init + build：DiffView 拿到 diffFile 后走的是 _getFullBundle/_mergeFullBundle，
  // 没构建过的实例会报 "Invalid bundle data. Try calling the 'initRaw' function before merge / getBundle"。
  const diffFile = useMemo(() => {
    if (!session.diff) return null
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
  }, [session.diff, file?.origPath, dark])

  if (session.error) return <p className="hint" style={{ padding: 24 }}>读取失败：{session.error}</p>
  if (!session.selected) return <p className="hint" style={{ padding: 24 }}>选择左侧文件查看改动</p>
  if (session.loading && !session.diff) return <p className="hint" style={{ padding: 24 }}>读取中…</p>
  if (!session.diff) return <p className="hint" style={{ padding: 24 }}>该文件没有可展示的改动</p>
  if (session.diff.dataUrl) return <ImagePreview diff={session.diff} onContextMenu={menu.onContextMenu} />
  if (session.diff.binary) return <FileFacts diff={session.diff} onContextMenu={menu.onContextMenu} />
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

  // 容器尺寸钳制：确保右侧 Diff 区至少预留 120px 宽度
  const clampedWidth = useMemo(() => {
    if (!containerRef.current) return treeWidth
    const containerW = containerRef.current.clientWidth
    if (containerW <= 0) return treeWidth
    const maxAllowed = Math.max(GIT_TREE_WIDTH_MIN, containerW - 125)
    return Math.min(treeWidth, maxAllowed)
  }, [treeWidth])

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

/** 表头右侧的控制组：视图切换 + 最大化/还原 */
function HeadControls({ session }: { session: ChangesSession }): JSX.Element {
  return (
    <>
      <button
        className="chg-mode"
        title={session.split ? '当前：并排，点击切换为统一视图' : '当前：统一，点击切换为并排视图'}
        onClick={() => session.setSplit(!session.split)}
      >
        {session.split ? <IconSplit /> : <IconUnified />}
      </button>
      <button
        className="chg-mode"
        title={session.maximized ? '还原到下方变更栏' : '整屏查看对比'}
        onClick={() => session.setMaximized(!session.maximized)}
      >
        {session.maximized ? <IconRestore /> : <IconExpand />}
      </button>
    </>
  )
}

/** 底部变更抽屉：左侧变更文件树，右侧 diff；结构对齐输出抽屉 */
export function ChangesDrawer({
  session,
  dark,
  savedHeight,
  onHeight
}: {
  session: ChangesSession
  dark: boolean
  /** 上次拖到的高度（px，来自配置） */
  savedHeight: number
  /** 松手时把最终高度交出去落盘 */
  onHeight: (height: number) => void
}): JSX.Element | null {
  const { height, resize } = useDrawerHeight(savedHeight, 160, 0.8, onHeight)
  if (!session.open || session.maximized) return null

  return (
    <section className="output-drawer changes-drawer" style={{ height }}>
      <div className="output-resizer" onPointerDown={resize} />
      <header className="output-head">
        <b>变更</b>
        <span className="hint">
          {session.count} 个文件
          {session.diff?.truncated ? ' · 正文过长已截断' : ''}
        </span>
        {session.actError ? (
          <span className="chg-act-error" title={session.actError}>
            {session.actError}
          </span>
        ) : null}
        <span className="spacer" />
        <HeadControls session={session} />
        <button className="output-min" onClick={() => session.setOpen(false)} title="收起变更栏">
          —
        </button>
      </header>
      <ChangesViewBody session={session} dark={dark} />
    </section>
  )
}

/** 整屏对比：盖住工作区，树还在，方便连续看多个文件 */
export function ChangesMaxDrawer({ session, dark }: { session: ChangesSession; dark: boolean }): JSX.Element | null {
  if (!session.maximized) return null
  const current = session.files.find((item) => item.path === session.selected)
  return (
    <aside className="changes-max">
      <header className="output-head">
        <b>变更</b>
        <span className="hint" title={session.selected}>
          {current ? `${session.count} 个文件 · ${current.path}` : `${session.count} 个文件`}
        </span>
        {session.actError ? (
          <span className="chg-act-error" title={session.actError}>
            {session.actError}
          </span>
        ) : null}
        <span className="spacer" />
        <HeadControls session={session} />
        <button className="output-min" onClick={() => session.setMaximized(false)} title="还原到下方变更栏">
          —
        </button>
      </header>
      <ChangesViewBody session={session} dark={dark} />
    </aside>
  )
}

/**
 * 变更右侧停靠面板内容组件：
 * 将变更文件树与 diff 对比嵌入右侧面板，支持点选文件、暂存/放弃修改以及整屏放大查看。
 */
export function ChangesDockContent({
  session,
  dark,
  onClose
}: {
  session: ChangesSession
  dark: boolean
  onClose: () => void
}): JSX.Element {
  return (
    <div className="dock-content changes-dock">
      <header className="dock-head changes-dock-head">
        <div className="dock-head-title">
          <IconChanges />
          <b>变更</b>
          <span className="hint">
            {session.count} 个文件{session.diff?.truncated ? ' · 已截断' : ''}
          </span>
        </div>
        {session.actError ? (
          <span className="chg-act-error" title={session.actError}>
            {session.actError}
          </span>
        ) : null}
        <span className="spacer" />
        <HeadControls session={session} />
        <button
          type="button"
          className="dock-tool-btn close"
          onClick={onClose}
          title="收起变更面板"
        >
          ✕
        </button>
      </header>
      <ChangesViewBody session={session} dark={dark} className="changes-dock-body" />
    </div>
  )
}
