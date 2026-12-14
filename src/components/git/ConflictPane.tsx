import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GitConflictContent, GitConflictFile, GitResolveSide } from '@shared/types'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { buildTree, sortedChildren, errorText } from '../ChangesDrawer'
import { ConfirmDialog } from '../ConfirmDialog'
import { toastFail, toastOk } from '../ToastHost'
import type { GitSession } from './useGitSession'
import { conflictBadge, conflictLabel } from './gitUtils'
import { MergeEditor } from './MergeEditor'
import { useTreeWidthResize } from './useTreeWidthResize'

interface ResolvePlan {
  paths: string[]
  side: GitResolveSide
  target: string
  isDir: boolean
  /** 来自「双方已删除」独立分区的批量删除 */
  deleted?: boolean
}

interface MenuState {
  x: number
  y: number
  path: string
  isDir: boolean
  /** 双方已删除的独立分区 / 其中某个文件：菜单只给批量删除 */
  deleted: boolean
}

const MERGE_STATE_LABEL: Record<'merge' | 'rebase' | 'cherry-pick' | 'revert', string> = {
  merge: '正在合并（merge）',
  rebase: '正在变基（rebase）',
  'cherry-pick': '正在拣选（cherry-pick）',
  revert: '正在回滚（revert）'
}

/**
 * 冲突页：左侧按目录树列出可合并冲突，右键目录或文件可直接采用一侧；
 * 右侧是三栏合并编辑器。双方均已删除单独成区，右键批量删除并标记已解决，
 * 不混进普通规则目录的批量操作里。
 */
export function ConflictPane({ session }: { session: GitSession }): JSX.Element {
  const conflicts = session.conflicts
  /** 双方均已删除：没有可合并内容，单独成区批量处理 */
  const deletedFiles = useMemo(
    () => conflicts.filter((file) => file.conflictKind === 'both-deleted'),
    [conflicts]
  )
  /** 目录树只放可合并的冲突，普通目录的右键批量不会带上双方已删除 */
  const liveFiles = useMemo(
    () => conflicts.filter((file) => file.conflictKind !== 'both-deleted'),
    [conflicts]
  )
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [deletedOpen, setDeletedOpen] = useState(true)
  const [selected, setSelected] = useState('')
  const [content, setContent] = useState<GitConflictContent | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [plan, setPlan] = useState<ResolvePlan | null>(null)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const { containerRef, width, startResize } = useTreeWidthResize()

  const tree = useMemo(() => buildTree(liveFiles), [liveFiles])

  // 选中的文件被解决 / 换页后自动落到第一个冲突：优先可合并的文件，只有全是双方已删除时才落到删除区
  useEffect(() => {
    if (conflicts.length === 0) {
      setSelected('')
      setContent(null)
      return
    }
    if (!conflicts.some((file) => file.path === selected)) {
      setSelected((liveFiles[0] ?? conflicts[0]).path)
    }
  }, [conflicts, liveFiles, selected])

  const loadContent = useCallback((): (() => void) | undefined => {
    if (!selected) {
      setContent(null)
      setError('')
      return undefined
    }
    let alive = true
    // 切换文件时先清掉旧内容：否则加载期间仍渲染上一个文件的编辑器，保存可能作用到旧文件
    setContent(null)
    setLoading(true)
    setError('')
    window.clichilds
      .gitConflictContent({ workDir: session.workDir, path: selected })
      .then((value) => {
        if (alive) setContent(value)
      })
      .catch((e: unknown) => {
        if (!alive) return
        setContent(null)
        setError(errorText(e))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [selected, session.workDir])

  useEffect(() => loadContent(), [loadContent])

  // 右键菜单：点菜单本体不关闭（否则按钮 click 丢失），Esc 只关菜单
  useEffect(() => {
    if (!menu) return
    const onDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node && menuRef.current?.contains(target)) return
      setMenu(null)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setMenu(null)
    }
    const onScroll = (): void => setMenu(null)
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [menu])

  const toggleDir = (path: string): void => {
    setCollapsed((old) => {
      const next = new Set(old)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const openMenu = (event: ReactMouseEvent, path: string, isDir: boolean, deleted = false): void => {
    event.preventDefault()
    event.stopPropagation()
    const x = Math.min(event.clientX, window.innerWidth - 220)
    const y = Math.min(event.clientY, window.innerHeight - 230)
    setMenu({ x, y, path, isDir, deleted })
  }

  /** 目录展开为该目录下可合并的冲突文件；双方已删除只走独立分区，主进程会再按真实清单过滤一次 */
  const pathsOf = (path: string, isDir: boolean): string[] => {
    if (!isDir) return liveFiles.some((file) => file.path === path) ? [path] : []
    return liveFiles
      .filter((file) => file.path === path || file.path.startsWith(`${path}/`))
      .map((file) => file.path)
  }

  const requestResolve = (
    paths: string[],
    side: GitResolveSide,
    target: string,
    isDir: boolean,
    deleted = false
  ): void => {
    setMenu(null)
    if (paths.length === 0) return
    setPlan({ paths, side, target, isDir, deleted })
  }

  /** 普通文件 / 目录：采用一侧或标记已解决 */
  const requestResolveNode = (path: string, isDir: boolean, side: GitResolveSide): void => {
    requestResolve(pathsOf(path, isDir), side, path, isDir)
  }

  /** 双方已删除：单个文件或整个分区批量 git rm */
  const requestResolveDeleted = (path?: string): void => {
    const paths = path ? [path] : deletedFiles.map((file) => file.path)
    requestResolve(paths, 'mark', path ?? '双方已删除', true, true)
  }

  const runResolve = async (): Promise<void> => {
    const current = plan
    if (!current) return
    setPlan(null)
    setBusy(true)
    try {
      const result = await window.clichilds.gitConflictResolve({
        workDir: session.workDir,
        paths: current.paths,
        side: current.side
      })
      if (result.done.length > 0) toastOk(`已处理 ${result.done.length} 个冲突文件`)
      if (result.skipped?.length) {
        toastOk(`已跳过 ${result.skipped.length} 个无需选边的冲突（双方已删除请到独立分区批量删除）`)
      }
      if (result.failed.length > 0) {
        toastFail(`${result.failed.length} 个文件处理失败：${result.failed[0].error}`)
      }
      session.noteConflictsChanged()
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const handleDone = (resolved: boolean): void => {
    // 标记已解决后保持当前选中，等主进程推送新清单时再自动切到下一个冲突；
    // 立刻清空会让 effect 重新选中刚解决的文件并报「不在冲突清单里」
    if (!resolved) loadContent()
  }

  const renderNodes = (node: ReturnType<typeof buildTree>, depth: number): JSX.Element[] =>
    sortedChildren(node).flatMap((child) => {
      const pad = { paddingLeft: `${8 + depth * 14}px` }
      if (child.dir) {
        const folded = collapsed.has(child.path)
        return [
          <button
            key={`d:${child.path}`}
            type="button"
            className="chg-row dir git-conflict-row"
            style={pad}
            title={child.path}
            onClick={() => toggleDir(child.path)}
            onContextMenu={(e) => openMenu(e, child.path, true)}
          >
            <span className="chg-arrow">{folded ? '▸' : '▾'}</span>
            <span className="chg-name">{child.name}</span>
          </button>,
          ...(folded ? [] : renderNodes(child, depth + 1))
        ]
      }
      const file = child.file as GitConflictFile | undefined
      if (!file) return []
      return [
        <div
          key={`f:${child.path}`}
          className={`chg-row file git-conflict-row${file.path === selected ? ' on' : ''}`}
          style={pad}
          role="button"
          tabIndex={0}
          title={`${conflictLabel(file.conflictKind)} · ${file.path}`}
          onClick={() => {
            setMenu(null)
            setSelected(file.path)
          }}
          onContextMenu={(e) => openMenu(e, file.path, false)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              setMenu(null)
              setSelected(file.path)
            }
          }}
        >
          <span className="chg-badge conflicted">{conflictBadge(file.conflictKind)}</span>
          <span className="chg-name">{child.name}</span>
          <span className="git-conflict-kind">{conflictLabel(file.conflictKind)}</span>
        </div>
      ]
    })

  /** 双方已删除独立分区：右键分区头或单个文件都能批量删除并标记已解决 */
  const renderDeletedSection = (): JSX.Element | null => {
    if (deletedFiles.length === 0) return null
    return (
      <div className="git-conflict-deleted">
        <button
          type="button"
          className="chg-row dir git-conflict-row git-conflict-deleted-head"
          style={{ paddingLeft: '8px' }}
          title="双方均已删除：右键批量删除并标记已解决"
          onClick={() => setDeletedOpen((open) => !open)}
          onContextMenu={(e) => openMenu(e, '双方已删除', true, true)}
        >
          <span className="chg-arrow">{deletedOpen ? '▾' : '▸'}</span>
          <span className="chg-name">双方已删除</span>
          <span className="git-conflict-kind">{deletedFiles.length} 个</span>
        </button>
        {deletedOpen
          ? deletedFiles.map((file) => (
              <div
                key={`dd:${file.path}`}
                className={`chg-row file git-conflict-row${file.path === selected ? ' on' : ''}`}
                style={{ paddingLeft: '22px' }}
                role="button"
                tabIndex={0}
                title={`${file.path}（双方均已删除）`}
                onClick={() => {
                  setMenu(null)
                  setSelected(file.path)
                }}
                onContextMenu={(e) => openMenu(e, file.path, false, true)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setMenu(null)
                    setSelected(file.path)
                  }
                }}
              >
                <span className="chg-badge bothDeleted">{conflictBadge(file.conflictKind)}</span>
                <span className="chg-name">{file.path}</span>
              </div>
            ))
          : null}
      </div>
    )
  }

  const mergeState = session.mergeState
  const banner =
    mergeState && mergeState.state === 'none' && conflicts.length === 0 ? null : mergeState ? (
      <div className="git-merge-banner">
        {mergeState.state === 'none'
          ? `有 ${conflicts.length} 个未解决的冲突（没有进行中的合并或变基）`
          : `${MERGE_STATE_LABEL[mergeState.state]} · ${conflicts.length} 个冲突`}
        {mergeState.state === 'rebase' ? (
          <span className="git-merge-banner-note">变基中左右两侧按 git 的 ours/theirs 语义显示</span>
        ) : null}
      </div>
    ) : null

  return (
    <div className="git-conflict-pane">
      {banner}
      <div className="git-conflict-body" ref={containerRef}>
        <div className="git-conflict-tree" style={{ width: `${width}px`, flex: `0 0 ${width}px` }}>
          {conflicts.length === 0 ? (
            <p className="hint git-conflict-empty">当前没有冲突</p>
          ) : (
            <>
              {renderNodes(tree, 0)}
              {renderDeletedSection()}
            </>
          )}
        </div>
        <div
          className="chg-tree-resizer"
          onPointerDown={startResize}
          title="拖动调整树结构栏宽度"
        />
        <div className="git-conflict-editor">
          {loading && !content ? (
            <p className="hint git-conflict-empty">读取冲突内容…</p>
          ) : error ? (
            <div className="git-conflict-empty">
              <p className="hint">读取失败：{error}</p>
              <button type="button" onClick={loadContent}>
                重试
              </button>
            </div>
          ) : content ? (
            <MergeEditor session={session} content={content} onDone={handleDone} />
          ) : (
            <p className="hint git-conflict-empty">
              {conflicts.length === 0 ? '冲突通常出现在合并、变基或拣选之后' : '选择左侧冲突文件查看对比'}
            </p>
          )}
        </div>
      </div>

      {menu
        ? createPortal(
            <div
              ref={menuRef}
              className="notes-menu git-conflict-menu"
              style={{ left: menu.x, top: menu.y }}
              onMouseDown={(e) => e.stopPropagation()}
            >
              {menu.deleted ? (
                <button type="button" disabled={busy} onClick={() => requestResolveDeleted(menu.isDir ? undefined : menu.path)}>
                  {menu.isDir ? `批量删除这 ${deletedFiles.length} 个文件` : '删除并标记已解决'}
                </button>
              ) : (
                <>
                  {!menu.isDir ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSelected(menu.path)
                        setMenu(null)
                      }}
                    >
                      查看冲突对比
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => requestResolveNode(menu.path, menu.isDir, 'ours')}
                  >
                    {session.mergeState?.state === 'rebase' ? '使用上游（ours）' : '使用我的（当前分支）'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => requestResolveNode(menu.path, menu.isDir, 'theirs')}
                  >
                    {session.mergeState?.state === 'rebase' ? '使用本次提交（theirs）' : '使用他们的（传入修改）'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => requestResolveNode(menu.path, menu.isDir, 'mark')}
                  >
                    标记为已解决
                  </button>
                  {!menu.isDir ? (
                    <button
                      type="button"
                      onClick={() => {
                        session.reveal(menu.path)
                        setMenu(null)
                      }}
                    >
                      在资源管理器中打开
                    </button>
                  ) : null}
                </>
              )}
            </div>,
            document.body
          )
        : null}

      {plan ? (
        <ConfirmDialog
          title={
            plan.deleted
              ? plan.paths.length > 1
                ? '批量删除双方已删除的冲突'
                : '删除双方已删除的冲突'
              : plan.side === 'ours'
                ? '使用我的版本'
                : plan.side === 'theirs'
                  ? '使用他们的版本'
                  : '标记为已解决'
          }
          confirmText={plan.deleted ? '删除并标记已解决' : plan.side === 'mark' ? '标记已解决' : '覆盖并解决'}
          onCancel={() => setPlan(null)}
          onConfirm={() => void runResolve()}
        >
          {plan.deleted
            ? `将把 ${plan.paths.length} 个双方均已删除的冲突从索引中移除（git rm）。这些文件在双方本来都不存在，不影响工作区里其它文件。`
            : plan.side === 'mark'
              ? `将把${plan.isDir ? `目录 ${plan.target} 下的` : ''} ${plan.paths.length} 个冲突文件标记为已解决（git add），不改变工作区内容。`
              : `将用${plan.side === 'ours' ? '我的' : '他们的'}版本覆盖${plan.isDir ? `目录 ${plan.target} 下的` : ''} ${plan.paths.length} 个冲突文件的工作区内容（删除类冲突会按语义保持删除），并标记为已解决。${plan.isDir ? '双方已删除会自动跳过，请在「双方已删除」分区批量删除。' : ''}`}
        </ConfirmDialog>
      ) : null}
    </div>
  )
}