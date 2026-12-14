import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GitLogEntry, GitPatchFile } from '@shared/types'
import { ConfirmDialog } from '../ConfirmDialog'
import { toastFail, toastOk } from '../ToastHost'
import type { GitSession } from './useGitSession'
import { errorText, formatLogDate, relativeTime } from './gitUtils'

const PAGE_SIZE = 50

/** 补丁正文预览最多渲染这么多字符，超出交给浏览器自己截断显示 */
const PREVIEW_CHARS = 40_000

/** 右键菜单的落点：贴着指针，靠近右/下边缘时往里收 */
function menuPosition(event: { clientX: number; clientY: number }): { left: number; top: number } {
  const left = Math.min(event.clientX, window.innerWidth - 200)
  const top = Math.min(event.clientY, window.innerHeight - 120)
  return { left: Math.max(8, left), top: Math.max(8, top) }
}

/** 补丁文件大小 */
function sizeText(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/**
 * 补丁页：左侧是当前分支的提交，右侧是补丁目录里的补丁文件。
 * 打补丁：Ctrl+左键逐条多选、Shift+左键区间选择、右键单条直接生成；生成的文件落到
 * <仓库根>/.clichilds/patches/。应用补丁走 git apply（只改工作区，不产生提交）；删除补丁不可恢复，先确认。
 */
export function PatchPane({ session }: { session: GitSession }): JSX.Element {
  const workDir = session.workDir
  const [commits, setCommits] = useState<GitLogEntry[]>([])
  const [page, setPage] = useState(1)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const anchor = useRef(-1)

  const [patches, setPatches] = useState<GitPatchFile[]>([])
  const [patchError, setPatchError] = useState('')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [preview, setPreview] = useState<{ name: string; text: string; truncated?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<string[] | null>(null)
  const [menu, setMenu] = useState<{ hash: string; left: number; top: number } | null>(null)
  const seq = useRef(0)

  const loadCommits = useCallback(
    (target: number, append: boolean): void => {
      if (!workDir) return
      const token = ++seq.current
      setLoading(true)
      setError('')
      window.clichilds
        .gitLog({ workDir, scope: 'current', page: target, pageSize: PAGE_SIZE })
        .then((result) => {
          if (token !== seq.current) return
          setCommits((old) => (append ? [...old, ...result.entries] : result.entries))
          setHasMore(result.hasMore)
          setPage(target)
        })
        .catch((e: unknown) => {
          if (token !== seq.current) return
          setError(errorText(e))
        })
        .finally(() => {
          if (token === seq.current) setLoading(false)
        })
    },
    [workDir]
  )

  const loadPatches = useCallback((): void => {
    if (!workDir) return
    window.clichilds
      .gitPatchList(workDir)
      .then((list) => {
        setPatches(list)
        setPatchError('')
        // 勾选里可能残留已被删除的补丁
        setPicked((old) => {
          if (old.size === 0) return old
          const alive = new Set(list.map((item) => item.name))
          const next = new Set([...old].filter((name) => alive.has(name)))
          return next.size === old.size ? old : next
        })
      })
      .catch((e: unknown) => setPatchError(errorText(e)))
  }, [workDir])

  // 换目录或提交成功后重拉提交列表；补丁清单只在挂载与增删后重拉
  useEffect(() => {
    setCommits([])
    setSelected(new Set())
    anchor.current = -1
    setPage(1)
    setPreview(null)
    loadCommits(1, false)
  }, [loadCommits, session.logTick])

  useEffect(() => {
    setPicked(new Set())
    loadPatches()
  }, [loadPatches])

  // 右键菜单：Esc / 点外面收起
  useEffect(() => {
    if (!menu) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenu(null)
    }
    const onDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof HTMLElement && target.closest('.git-patch-menu')) return
      setMenu(null)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [menu])

  const selectedCommits = useMemo(
    () => commits.filter((commit) => selected.has(commit.hash)),
    [commits, selected]
  )

  /** 左键选择：Shift 区间、Ctrl 逐条切换、都不按就是单选 */
  const onRowClick = (index: number, event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): void => {
    const hash = commits[index]?.hash
    if (!hash) return
    if (event.shiftKey && anchor.current >= 0) {
      const from = Math.min(anchor.current, index)
      const to = Math.max(anchor.current, index)
      setSelected(new Set(commits.slice(from, to + 1).map((commit) => commit.hash)))
      return
    }
    if (event.ctrlKey || event.metaKey) {
      setSelected((old) => {
        const next = new Set(old)
        if (next.has(hash)) next.delete(hash)
        else next.add(hash)
        return next
      })
      anchor.current = index
      return
    }
    setSelected(new Set([hash]))
    anchor.current = index
  }

  const createPatches = async (hashes: string[]): Promise<void> => {
    if (!workDir || hashes.length === 0) return
    setBusy(true)
    try {
      const result = await window.clichilds.gitPatchCreate({ workDir, hashes })
      if (!result.ok) {
        toastFail(result.error ?? '生成补丁失败')
      } else {
        toastOk(`已生成 ${result.files?.length ?? hashes.length} 个补丁`)
      }
      loadPatches()
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const applyPatch = async (name: string): Promise<void> => {
    if (!workDir) return
    setBusy(true)
    try {
      const result = await window.clichilds.gitPatchApply({ workDir, name })
      if (!result.ok) {
        toastFail(result.error ?? '应用补丁失败')
        return
      }
      toastOk(`已应用 ${name} 到工作区`)
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const deletePatches = async (names: string[]): Promise<void> => {
    if (!workDir || names.length === 0) return
    setBusy(true)
    try {
      const result = await window.clichilds.gitPatchDelete({ workDir, names })
      if (!result.ok) toastFail(result.error ?? '删除补丁失败')
      else toastOk(`已删除 ${names.length} 个补丁`)
      if (preview && names.includes(preview.name)) setPreview(null)
      setPicked(new Set())
      loadPatches()
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const openPreview = async (name: string): Promise<void> => {
    if (!workDir) return
    try {
      const result = await window.clichilds.gitPatchRead({ workDir, name })
      if (!result.ok || result.text === undefined) {
        toastFail(result.error ?? '读取补丁失败')
        return
      }
      setPreview({ name, text: result.text.slice(0, PREVIEW_CHARS), truncated: result.truncated })
    } catch (e) {
      toastFail(errorText(e))
    }
  }

  const togglePicked = (name: string): void => {
    setPicked((old) => {
      const next = new Set(old)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  return (
    <div className="git-patch-pane">
      <section className="git-patch-col">
        <header className="git-patch-head">
          <b>提交</b>
          <span className="git-patch-hint">Ctrl+左键多选 · Shift+左键区间 · 右键单条</span>
          <span className="spacer" />
          <button
            type="button"
            className="git-commit-btn"
            disabled={selectedCommits.length === 0 || busy}
            title={selectedCommits.length === 0 ? '先选择提交' : `为所选 ${selectedCommits.length} 个提交生成补丁`}
            onClick={() => void createPatches(selectedCommits.map((commit) => commit.hash))}
          >
            打补丁{selectedCommits.length > 0 ? `（${selectedCommits.length}）` : ''}
          </button>
          <button
            type="button"
            className="git-commit-btn"
            disabled={selected.size === 0}
            onClick={() => {
              setSelected(new Set())
              anchor.current = -1
            }}
          >
            清空选择
          </button>
        </header>
        <div className="git-patch-list">
          {error ? <p className="hint">读取提交失败：{error}</p> : null}
          {!error && commits.length === 0 && !loading ? <p className="hint">当前分支还没有提交</p> : null}
          {commits.map((commit, index) => (
            <div
              key={commit.hash}
              className={`git-patch-row${selected.has(commit.hash) ? ' on' : ''}`}
              role="button"
              tabIndex={0}
              title={`${commit.subject}\n${commit.author} · ${formatLogDate(commit.date)}\n左键选择，Ctrl+左键多选，Shift+左键区间，右键生成补丁`}
              onClick={(event) => onRowClick(index, event)}
              onContextMenu={(event) => {
                event.preventDefault()
                const at = menuPosition(event)
                setMenu({ hash: commit.hash, left: at.left, top: at.top })
              }}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onRowClick(index, event)
                }
              }}
            >
              <span className="git-push-hash">{commit.shortHash}</span>
              <span className="git-push-subject">{commit.subject}</span>
              <span className="git-push-meta" title={`${commit.author} · ${formatLogDate(commit.date)}`}>
                {relativeTime(commit.date)}
              </span>
            </div>
          ))}
          {loading ? <p className="hint">读取中…</p> : null}
          {hasMore && !loading ? (
            <button type="button" className="git-commit-btn git-patch-more" onClick={() => loadCommits(page + 1, true)}>
              加载更多
            </button>
          ) : null}
        </div>
      </section>

      <section className="git-patch-col">
        <header className="git-patch-head">
          <b>补丁</b>
          <span className="git-patch-hint">.clichilds/patches</span>
          <span className="spacer" />
          <button
            type="button"
            className="git-commit-btn danger"
            disabled={picked.size === 0 || busy}
            title={picked.size === 0 ? '先勾选要删除的补丁' : `删除所选 ${picked.size} 个补丁`}
            onClick={() => setPendingDelete([...picked])}
          >
            删除所选{picked.size > 0 ? `（${picked.size}）` : ''}
          </button>
          <button type="button" className="git-commit-btn" onClick={loadPatches} disabled={busy}>
            刷新
          </button>
        </header>
        <div className="git-patch-list">
          {patchError ? <p className="hint">读取补丁失败：{patchError}</p> : null}
          {!patchError && patches.length === 0 ? (
            <p className="hint">还没有补丁，在左侧选好提交后点「打补丁」</p>
          ) : null}
          {patches.map((patch) => (
            <div
              key={patch.name}
              className={`git-patch-row${picked.has(patch.name) ? ' on' : ''}${preview?.name === patch.name ? ' preview' : ''}`}
              role="button"
              tabIndex={0}
              title={patch.subject ? `${patch.name}\n${patch.subject}` : patch.name}
              onClick={() => void openPreview(patch.name)}
              onKeyDown={(event) => {
                // 焦点在行内勾选框 / 按钮上时回车与空格归它们自己
                if (event.target !== event.currentTarget) return
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  void openPreview(patch.name)
                }
              }}
            >
              <input
                type="checkbox"
                checked={picked.has(patch.name)}
                aria-label={`选择 ${patch.name}`}
                onClick={(event) => event.stopPropagation()}
                onChange={() => togglePicked(patch.name)}
              />
              <span className="git-push-subject">{patch.subject || patch.name}</span>
              <span className="git-push-meta">
                {sizeText(patch.size)} · {relativeTime(patch.mtime)}
              </span>
              <span className="git-patch-ops">
                <button
                  type="button"
                  className="git-commit-btn"
                  disabled={busy}
                  title="把补丁应用到工作区（git apply，不产生提交）"
                  onClick={(event) => {
                    event.stopPropagation()
                    void applyPatch(patch.name)
                  }}
                >
                  应用
                </button>
                <button
                  type="button"
                  className="git-commit-btn danger"
                  disabled={busy}
                  title="删除这个补丁文件（不可恢复）"
                  onClick={(event) => {
                    event.stopPropagation()
                    setPendingDelete([patch.name])
                  }}
                >
                  删除
                </button>
              </span>
            </div>
          ))}
        </div>
        {preview ? (
          <div className="git-patch-preview">
            <header className="git-patch-head">
              <b>{preview.name}</b>
              {preview.truncated ? <span className="git-patch-hint">文件较大，仅展示前面部分</span> : null}
              <span className="spacer" />
              <button type="button" className="git-commit-btn" onClick={() => setPreview(null)}>
                关闭预览
              </button>
            </header>
            <pre className="git-patch-pre">{preview.text}</pre>
          </div>
        ) : null}
      </section>

      {menu
        ? createPortal(
            <div className="notes-menu git-patch-menu" style={{ left: menu.left, top: menu.top }}>
              <button
                type="button"
                onClick={() => {
                  const hash = menu.hash
                  setMenu(null)
                  void createPatches([hash])
                }}
              >
                <span>为这条提交生成补丁</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const hash = menu.hash
                  setMenu(null)
                  setSelected((old) => {
                    const next = new Set(old)
                    if (next.has(hash)) next.delete(hash)
                    else next.add(hash)
                    return next
                  })
                }}
              >
                <span>加入 / 移出选择</span>
              </button>
            </div>,
            document.body
          )
        : null}

      {pendingDelete ? (
        <ConfirmDialog
          title="删除补丁"
          confirmText="删除补丁"
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            const names = pendingDelete
            setPendingDelete(null)
            void deletePatches(names)
          }}
        >
          将从 .clichilds/patches 里删除 {pendingDelete.length} 个补丁文件（{pendingDelete.slice(0, 5).join('、')}
          {pendingDelete.length > 5 ? ' 等' : ''}），删掉后无法恢复。
        </ConfirmDialog>
      ) : null}
    </div>
  )
}
