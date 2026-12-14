import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type { GitBranchInfo, GitBranches } from '@shared/types'
import { toastFail, toastOk } from '../ToastHost'
import { errorText } from './gitUtils'

interface BranchNode {
  name: string
  path: string
  dir: boolean
  children: Map<string, BranchNode>
  branch?: GitBranchInfo
  group?: 'local' | 'remote'
}

interface MenuState {
  x: number
  y: number
  node: BranchNode
}

type DialogState =
  | { type: 'create'; base: string; value: string }
  | { type: 'create-switch'; base: string; value: string }
  | { type: 'rename'; from: string; value: string }
  | { type: 'delete'; name: string }
  | { type: 'stash-switch'; name: string; remote: boolean }

/** 置顶分支按工作目录分开存在 localStorage：{ [workDir]: string[] } */
const BRANCH_PIN_KEY = 'clichilds.gitPinnedBranches'

function loadPinned(workDir: string): string[] {
  try {
    const raw = localStorage.getItem(BRANCH_PIN_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return []
    const list = (parsed as Record<string, unknown>)[workDir]
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function savePinned(workDir: string, names: string[]): void {
  try {
    const raw = localStorage.getItem(BRANCH_PIN_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    const map = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    map[workDir] = names
    localStorage.setItem(BRANCH_PIN_KEY, JSON.stringify(map))
  } catch {
    // 忽略存储不可用
  }
}

/** 过滤后的分支拼成树：本地/远程各一棵，按 / 分层；搜索命中保留祖先，置顶分支不重复出现在树里 */
function buildTrees(branches: GitBranches | null, query: string, pinned: Set<string>): BranchNode[] {
  if (!branches) return []
  const needle = query.trim().toLowerCase()
  const groups: { key: 'local' | 'remote'; label: string; list: GitBranchInfo[] }[] = [
    { key: 'local', label: '本地', list: branches.local },
    { key: 'remote', label: '远程', list: branches.remote }
  ]
  return groups.map((group) => {
    const root: BranchNode = {
      name: group.label,
      path: `group:${group.key}`,
      dir: true,
      children: new Map(),
      group: group.key
    }
    for (const branch of group.list) {
      if (pinned.has(branch.name)) continue
      if (needle && !branch.name.toLowerCase().includes(needle)) continue
      const parts = branch.name.split('/')
      let node = root
      parts.forEach((part, index) => {
        const isLeaf = index === parts.length - 1
        let next = node.children.get(part)
        if (!next) {
          next = {
            name: part,
            path: `${node.path}/${part}`,
            dir: !isLeaf,
            children: new Map()
          }
          node.children.set(part, next)
        }
        if (isLeaf) {
          next.branch = branch
          next.dir = false
        }
        node = next
      })
    }
    return root
  })
}

function sortedChildren(node: BranchNode): BranchNode[] {
  return [...node.children.values()].sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

function countLeaves(node: BranchNode): number {
  if (!node.dir) return 1
  let count = 0
  for (const child of node.children.values()) count += countLeaves(child)
  return count
}

/**
 * 日志页左侧分支树：本地/远程分组、按 / 分层，搜索过滤。
 * 点击分支才让父级加载该分支的提交；右键做复制、重命名、新建（可只建或建完切换）与 fetch。
 * 远程分支只读（不能重命名），但可作起点新建本地分支，也可合并进当前分支。
 * 新建分支时远端有同名分支就指向该远程分支并建立追踪，而不是基于来源分支。
 * 每条分支行最左侧悬停显示五角星：点击置顶到列表顶部，再点取消。
 */
export function BranchPane({
  workDir,
  branches,
  loading,
  error,
  selected,
  onSelect,
  onRefresh,
  onRenamed,
  onSwitched,
  onCompare
}: {
  workDir: string
  branches: GitBranches | null
  loading: boolean
  error: string
  selected: string
  onSelect: (ref: string) => void
  /** 分支数据变化后由父级重新拉取 */
  onRefresh: () => void
  /** 重命名完成后同步父级选中值 */
  onRenamed: (from: string, to: string) => void
  /** 切换分支成功后同步父级选中值并刷新列表 */
  onSwitched: (name: string) => void
  /** 打开与当前分支的对比窗口 */
  onCompare: (name: string) => void
}): JSX.Element {
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [busy, setBusy] = useState(false)
  const [pinned, setPinned] = useState<string[]>(() => loadPinned(workDir))
  const menuRef = useRef<HTMLDivElement | null>(null)

  // 组件常驻时切换工作目录：置顶清单跟随目录切换
  useEffect(() => {
    setPinned(loadPinned(workDir))
  }, [workDir])

  const pinnedSet = useMemo(() => new Set(pinned), [pinned])
  const trees = useMemo(() => buildTrees(branches, query, pinnedSet), [branches, query, pinnedSet])
  const searching = query.trim().length > 0

  const togglePin = (name: string): void => {
    setPinned((old) => {
      const next = old.includes(name) ? old.filter((item) => item !== name) : [...old, name]
      savePinned(workDir, next)
      return next
    })
  }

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
    // 菜单自身可滚动（项多时），内部滚动不能把菜单关掉
    const onScroll = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && menuRef.current?.contains(target)) return
      setMenu(null)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [menu])

  const dialogOpen = dialog !== null
  useEffect(() => {
    if (!dialogOpen) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopImmediatePropagation()
      event.preventDefault()
      setDialog(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [dialogOpen])

  const toggleDir = (path: string): void => {
    setCollapsed((old) => {
      const next = new Set(old)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const openMenu = (event: ReactMouseEvent, node: BranchNode): void => {
    event.preventDefault()
    event.stopPropagation()
    // 菜单最宽约 340px，横向同样留出 8px 边距，避免窄窗口下向右溢出
    const x = Math.max(8, Math.min(event.clientX, window.innerWidth - 348))
    // 菜单最高约 440px（CSS max-height），按它留出空间，避免底部菜单项落到窗口外
    const y = Math.max(8, Math.min(event.clientY, window.innerHeight - 448))
    setMenu({ x, y, node })
  }

  const copyName = async (name: string): Promise<void> => {
    setMenu(null)
    try {
      await navigator.clipboard.writeText(name)
      toastOk('已复制分支名')
    } catch {
      toastFail('复制失败')
    }
  }

  const doFetch = async (): Promise<void> => {
    setMenu(null)
    if (busy) return
    setBusy(true)
    try {
      const result = await window.clichilds.gitFetch(workDir)
      if (!result.ok) {
        toastFail(result.error ?? 'fetch 失败')
        return
      }
      toastOk('已获取远程更新')
      onRefresh()
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  /** 切换分支：本地直接切，远程自动建跟踪分支；有本地改动挡住时弹窗询问是否暂存后切换 */
  const doSwitch = async (name: string, remote: boolean, stashFirst = false): Promise<void> => {
    setMenu(null)
    if (busy) return
    setBusy(true)
    try {
      const result = await window.clichilds.gitBranchSwitch({ workDir, name, remote, stashFirst })
      if (!result.ok) {
        if (result.needsStash) {
          setDialog({ type: 'stash-switch', name, remote })
          return
        }
        toastFail(result.error ?? '切换失败')
        if (result.stashWarning) toastFail(result.stashWarning)
        return
      }
      toastOk(`已切换到 ${result.branch ?? name}`)
      if (result.stashWarning) toastFail(result.stashWarning)
      setDialog(null)
      onSwitched(result.branch ?? name)
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  /** 删除本地分支：只做安全删除，未合并分支由后端拒绝 */
  const doDelete = async (name: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const result = await window.clichilds.gitBranchDelete({ workDir, name })
      if (!result.ok) {
        toastFail(result.error ?? '删除失败')
        return
      }
      toastOk(`已删除分支 ${name}`)
      setDialog(null)
      onRefresh()
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const doMerge = async (name: string): Promise<void> => {
    setMenu(null)
    if (busy) return
    setBusy(true)
    try {
      const result = await window.clichilds.gitBranchMerge({ workDir, name })
      if (!result.ok) {
        toastFail(result.error ?? '合并失败')
        onRefresh()
        return
      }
      toastOk(`已把 ${name} 合并到当前分支`)
      onRefresh()
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const doPush = async (name: string): Promise<void> => {
    setMenu(null)
    if (busy) return
    setBusy(true)
    try {
      const result = await window.clichilds.gitBranchPush({ workDir, name })
      if (!result.ok) {
        toastFail(result.error ?? '推送失败')
        return
      }
      toastOk(`已推送到 ${result.upstream ?? '远端'}`)
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const doPull = async (): Promise<void> => {
    setMenu(null)
    if (busy) return
    setBusy(true)
    try {
      const result = await window.clichilds.gitBranchPull(workDir)
      if (!result.ok) {
        toastFail(result.error ?? '拉取失败')
        onRefresh()
        return
      }
      toastOk('已拉取远程更新')
      onRefresh()
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const openCreate = (base: string): void => {
    setMenu(null)
    setDialog({ type: 'create', base, value: '' })
  }

  const openCreateSwitch = (base: string): void => {
    setMenu(null)
    setDialog({ type: 'create-switch', base, value: '' })
  }

  const openRename = (from: string): void => {
    setMenu(null)
    setDialog({ type: 'rename', from, value: from })
  }

  const openDelete = (name: string): void => {
    setMenu(null)
    setDialog({ type: 'delete', name })
  }

  const openCompare = (name: string): void => {
    setMenu(null)
    onCompare(name)
  }

  const submitDialog = async (): Promise<void> => {
    if (!dialog || busy) return
    if (dialog.type === 'delete') {
      await doDelete(dialog.name)
      return
    }
    if (dialog.type === 'stash-switch') {
      await doSwitch(dialog.name, dialog.remote, true)
      return
    }
    const value = dialog.value.trim()
    if (!value) {
      toastFail('分支名不能为空')
      return
    }
    setBusy(true)
    try {
      const result =
        dialog.type === 'create'
          ? await window.clichilds.gitBranchCreate({
              workDir,
              name: value,
              base: dialog.base
            })
          : dialog.type === 'create-switch'
            ? await window.clichilds.gitBranchCreateSwitch({
                workDir,
                name: value,
                base: dialog.base
              })
            : await window.clichilds.gitBranchRename({
                workDir,
                from: dialog.from,
                to: value
              })
      if (!result.ok) {
        toastFail(result.error ?? '操作失败')
        return
      }
      if (dialog.type === 'rename') {
        toastOk(`已重命名为 ${value}`)
        if (result.branch) onRenamed(dialog.from, result.branch)
        setDialog(null)
        onRefresh()
        return
      }
      const followNote = result.upstream ? `（已跟踪远端 ${result.upstream}）` : ''
      setDialog(null)
      if (dialog.type === 'create-switch') {
        toastOk(`已创建并切换到 ${value}${followNote}`)
        onSwitched(value)
      } else {
        toastOk(`已创建分支 ${value}${followNote}`)
        onRefresh()
      }
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  /** 一条分支行：最左侧五角星置顶（悬停显示），后面是状态点与名字 */
  const renderLeaf = (branch: GitBranchInfo, label: string, depth: number): JSX.Element => {
    const active = branch.name === selected
    const isPinned = pinnedSet.has(branch.name)
    return (
      <button
        key={`${branch.remote ? 'remote' : 'local'}:${branch.name}`}
        type="button"
        className={`git-branch-row leaf${active ? ' on' : ''}${branch.current ? ' current' : ''}`}
        style={{ paddingLeft: `${6 + depth * 12}px` }}
        title={`${branch.name}${branch.current ? ' · 当前分支' : ''}${
          branch.upstream ? ` · 上游 ${branch.upstream}` : ''
        }`}
        onClick={() => onSelect(branch.name)}
        onContextMenu={(e) =>
          openMenu(e, {
            name: branch.name,
            path: `branch:${branch.name}`,
            dir: false,
            children: new Map(),
            branch
          })
        }
      >
        <span
          className={`git-branch-star${isPinned ? ' on' : ''}`}
          title={isPinned ? `取消置顶 ${branch.name}` : `置顶 ${branch.name}`}
          aria-label={isPinned ? `取消置顶 ${branch.name}` : `置顶 ${branch.name}`}
          onClick={(e) => {
            e.stopPropagation()
            togglePin(branch.name)
          }}
        >
          <svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor" aria-hidden="true">
            <path d="M8 1.6l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.4l-3.8 2 .7-4.3-3.1-3 4.3-.6L8 1.6z" />
          </svg>
        </span>
        <span className={`git-branch-dot${branch.current ? ' current' : ''}`} />
        <span className="git-branch-name">{label}</span>
      </button>
    )
  }

  const renderNode = (node: BranchNode, depth: number): JSX.Element[] => {
    const pad = { paddingLeft: `${6 + depth * 12}px` }
    if (node.group) {
      const folded = collapsed.has(node.path) && !searching
      const count = countLeaves(node)
      return [
        <button
          key={node.path}
          type="button"
          className="git-branch-row group"
          style={pad}
          title={`${node.name}分支 ${count} 个`}
          onClick={() => toggleDir(node.path)}
          onContextMenu={(e) => openMenu(e, node)}
        >
          <span className="chg-arrow">{folded ? '▸' : '▾'}</span>
          <span className="git-branch-name">{node.name}</span>
          <span className="git-branch-count">{count}</span>
        </button>,
        ...(folded ? [] : sortedChildren(node).map((child) => renderNode(child, depth + 1)).flat())
      ]
    }
    if (node.dir) {
      const folded = collapsed.has(node.path) && !searching
      return [
        <button
          key={node.path}
          type="button"
          className="git-branch-row dir"
          style={pad}
          title={node.path}
          onClick={() => toggleDir(node.path)}
          onContextMenu={(e) => openMenu(e, node)}
        >
          <span className="chg-arrow">{folded ? '▸' : '▾'}</span>
          <span className="git-branch-name">{node.name}</span>
        </button>,
        ...(folded ? [] : sortedChildren(node).map((child) => renderNode(child, depth + 1)).flat())
      ]
    }
    const branch = node.branch
    if (!branch) return []
    return [renderLeaf(branch, node.name, depth)]
  }

  const menuNode = menu?.node
  const menuBranch = menuNode?.branch
  const menuIsRemote = Boolean(menuBranch?.remote)
  const menuBase = menuBranch?.name ?? branches?.current ?? selected

  const headBranch: GitBranchInfo | null = branches?.current
    ? branches.local.find((item) => item.name === branches.current) ?? {
        name: branches.current,
        current: true
      }
    : null
  const headVisible =
    headBranch !== null &&
    (!searching || headBranch.name.toLowerCase().includes(query.trim().toLowerCase()))

  // 置顶区：已置顶且仍存在的分支，按置顶顺序排列；搜索时同样按关键词过滤
  const pinnedBranches = useMemo(() => {
    if (!branches) return []
    const needle = query.trim().toLowerCase()
    const all = [...branches.local, ...branches.remote]
    const result: GitBranchInfo[] = []
    for (const name of pinned) {
      const branch = all.find((item) => item.name === name)
      if (!branch) continue
      if (needle && !branch.name.toLowerCase().includes(needle)) continue
      result.push(branch)
    }
    return result
  }, [branches, pinned, query])

  return (
    <div className="git-branch-pane">
      <div className="git-branch-head">
        <input
          className="git-branch-search"
          value={query}
          placeholder="搜索分支"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              setQuery('')
            }
          }}
        />
        <button
          type="button"
          className="git-log-icon"
          title="获取远程更新（fetch --all --prune）"
          disabled={busy}
          onClick={() => void doFetch()}
        >
          {busy ? '…' : 'Fetch'}
        </button>
      </div>
      <div className="git-branch-scroll">
        {loading && !branches ? (
          <p className="hint git-branch-empty">读取分支…</p>
        ) : error ? (
          <div className="git-branch-empty">
            <p className="hint">读取失败：{error}</p>
            <button type="button" className="git-log-retry" onClick={onRefresh}>
              重试
            </button>
          </div>
        ) : !branches || (branches.local.length === 0 && branches.remote.length === 0) ? (
          <p className="hint git-branch-empty">没有可选分支</p>
        ) : (
          <>
            {headVisible && headBranch ? (
              <div className="git-branch-group">
                <button
                  type="button"
                  className={`git-branch-row leaf head${headBranch.name === selected ? ' on' : ''}`}
                  title={`HEAD -> ${headBranch.name}（点击查看该分支提交）`}
                  onClick={() => onSelect(headBranch.name)}
                  onContextMenu={(e) =>
                    openMenu(e, {
                      name: 'HEAD',
                      path: `head:${headBranch.name}`,
                      dir: false,
                      children: new Map(),
                      branch: headBranch
                    })
                  }
                >
                  <span className="git-branch-dot current" />
                  <span className="git-branch-name">
                    HEAD（{headBranch.name}）
                  </span>
                </button>
              </div>
            ) : null}
            {pinnedBranches.length > 0 ? (
              <div className="git-branch-group">
                {pinnedBranches.map((branch) => renderLeaf(branch, branch.name, 0))}
              </div>
            ) : null}
            {trees.map((tree) =>
              tree.children.size === 0 && searching ? null : (
                <div key={tree.path} className="git-branch-group">
                  {renderNode(tree, 0)}
                </div>
              )
            )}
          </>
        )}
      </div>

      {menu && menuNode
        ? createPortal(
            <div
              ref={menuRef}
              className="notes-menu git-branch-menu"
              style={{ left: menu.x, top: menu.y }}
              onMouseDown={(e) => e.stopPropagation()}
            >
              {menuBranch ? (
                <>
                  {!menuBranch.current ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void doSwitch(menuBranch.name, menuIsRemote)}
                    >
                      {menuIsRemote ? '切换到此分支（建本地跟踪分支）' : '切换到此分支'}
                    </button>
                  ) : null}
                  {!menuBranch.current ? (
                    <button type="button" disabled={busy} onClick={() => void doMerge(menuBranch.name)}>
                      合并到当前分支
                    </button>
                  ) : null}
                  {!menuBranch.current ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => openCompare(menuBranch.name)}
                    >
                      与当前分支对比
                    </button>
                  ) : null}
                  <button type="button" disabled={busy} onClick={() => openCreate(menuBranch.name)}>
                    新建分支（不切换）
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => openCreateSwitch(menuBranch.name)}
                  >
                    新建并切换到新分支
                  </button>
                  {!menuIsRemote ? (
                    <button type="button" disabled={busy} onClick={() => void doPush(menuBranch.name)}>
                      推送分支
                    </button>
                  ) : null}
                  {!menuIsRemote && menuBranch.current ? (
                    <button type="button" disabled={busy} onClick={() => void doPull()}>
                      拉取远程更新
                    </button>
                  ) : null}
                  {!menuIsRemote ? (
                    <button type="button" disabled={busy} onClick={() => openRename(menuBranch.name)}>
                      重命名分支
                    </button>
                  ) : null}
                  {!menuIsRemote && !menuBranch.current ? (
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() => openDelete(menuBranch.name)}
                    >
                      删除分支
                    </button>
                  ) : null}
                  <button type="button" onClick={() => void copyName(menuBranch.name)}>
                    复制分支名
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busy || !menuBase}
                    onClick={() => openCreate(menuBase ?? '')}
                  >
                    新建分支（不切换）
                  </button>
                  <button
                    type="button"
                    disabled={busy || !menuBase}
                    onClick={() => openCreateSwitch(menuBase ?? '')}
                  >
                    新建并切换到新分支
                  </button>
                  <button type="button" disabled={busy} onClick={() => void doPull()}>
                    拉取当前分支更新
                  </button>
                </>
              )}
              <button type="button" disabled={busy} onClick={() => void doFetch()}>
                Fetch 远程更新
              </button>
            </div>,
            document.body
          )
        : null}

      {dialog ? (
        <div
          className="git-dialog-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setDialog(null)
          }}
        >
          <div className="git-dialog" role="dialog" aria-modal="true" aria-label="分支操作">
            <b>
              {dialog.type === 'create'
                ? '新建分支'
                : dialog.type === 'create-switch'
                  ? '新建并切换分支'
                  : dialog.type === 'rename'
                    ? '重命名分支'
                    : dialog.type === 'delete'
                      ? '删除分支'
                      : '切换分支'}
            </b>
            <p className="hint">
              {dialog.type === 'create'
                ? `基于 ${dialog.base || '当前分支'} 创建，只建分支，不会切换工作区；远端已有同名分支时直接指向该远端分支并建立跟踪（同名判定基于上次 Fetch 结果）`
                : dialog.type === 'create-switch'
                  ? `创建后立即切换到新分支；远端已有同名分支时直接指向该远端分支并建立跟踪，否则基于 ${dialog.base || '当前分支'} 创建（同名判定基于上次 Fetch 结果）`
                  : dialog.type === 'rename'
                    ? `把 ${dialog.from} 改名；如果它是当前分支，HEAD 会跟随`
                    : dialog.type === 'delete'
                      ? `将删除本地分支 ${dialog.name}。已合并的提交不会丢失；未合并的分支会被阻止删除。分支删除后无法通过界面撤销（可通过 git reflog 找回）。`
                      : `当前有未提交的改动，无法直接切换到 ${dialog.name}。可以先暂存（git stash）这些改动，切换成功后再自动恢复；恢复时若发生冲突，改动会保留在 stash 中。`}
            </p>
            {dialog.type === 'create' || dialog.type === 'create-switch' || dialog.type === 'rename' ? (
              <input
                autoFocus
                className="git-dialog-input"
                value={dialog.value}
                placeholder={dialog.type === 'rename' ? '新的分支名' : '新分支名'}
                spellCheck={false}
                onChange={(e) => setDialog({ ...dialog, value: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void submitDialog()
                  }
                }}
              />
            ) : null}
            <div className="git-dialog-foot">
              <span className="spacer" />
              <button type="button" onClick={() => setDialog(null)}>
                取消
              </button>
              <button
                type="button"
                className={dialog.type === 'delete' ? 'danger' : 'primary'}
                disabled={busy}
                onClick={() => void submitDialog()}
              >
                {busy
                  ? '处理中…'
                  : dialog.type === 'stash-switch'
                    ? '暂存后切换'
                    : dialog.type === 'delete'
                      ? '删除'
                      : '确定'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}