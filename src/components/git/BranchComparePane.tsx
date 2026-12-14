import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GitCompareFileContent, GitCompareList, GitMergeChunk } from '@shared/types'
import { ConfirmDialog } from '../ConfirmDialog'
import { toastFail, toastOk } from '../ToastHost'
import { errorText, STATUS_BADGE, STATUS_TITLE } from './gitUtils'

type ChoiceKind = 'left' | 'right' | 'both' | 'manual'

interface Choice {
  kind: ChoiceKind
  lines: string[]
}

interface Editing {
  index: number
  text: string
}

/**
 * 分支对比窗口：左侧文件清单 + 三栏合并视图（左 = 当前分支，中 = 结果，右 = 对比分支）。
 * 逐块采取左侧/右侧/两边都要，中间实时拼结果；可把结果写回工作区（不自动暂存）。
 * 数据来自 merge-base 的三方内容，与冲突页共用 merge3 算法。
 */
export function BranchComparePane({
  workDir,
  right,
  current,
  onClose,
  onApplied
}: {
  workDir: string
  right: string
  /** 当前分支短名，仅用于标题展示 */
  current: string | null
  onClose: () => void
  /** 结果写入工作区后通知父级刷新 */
  onApplied: () => void
}): JSX.Element {
  const [list, setList] = useState<GitCompareList | null>(null)
  const [listError, setListError] = useState('')
  const [loadingList, setLoadingList] = useState(true)
  const [file, setFile] = useState('')
  const [content, setContent] = useState<GitCompareFileContent | null>(null)
  const [fileError, setFileError] = useState('')
  const [loadingFile, setLoadingFile] = useState(false)
  const [choices, setChoices] = useState<(Choice | null)[]>([])
  const [active, setActive] = useState(0)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [applying, setApplying] = useState(false)
  const [pendingApply, setPendingApply] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState(false)
  const blockRefs = useRef<Record<number, HTMLDivElement | null>>({})
  const leftRef = useRef<HTMLDivElement | null>(null)
  const midRef = useRef<HTMLDivElement | null>(null)
  const rightRef = useRef<HTMLDivElement | null>(null)
  const syncing = useRef(false)
  const editingRef = useRef<Editing | null>(null)
  const pendingRef = useRef(false)
  const applyLock = useRef(false)
  const editingOpen = editing !== null

  useEffect(() => {
    editingRef.current = editing
  }, [editing])

  useEffect(() => {
    pendingRef.current = pendingApply !== null || pendingDelete
  }, [pendingApply, pendingDelete])

  // Esc 只关最内层：编辑弹窗 / 应用确认打开时不关整个对比窗口
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (editingRef.current || pendingRef.current) return
      event.stopImmediatePropagation()
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  // 编辑弹窗的 Esc 必须在捕获阶段吃掉，避免连带关掉对比窗口与整屏
  useEffect(() => {
    if (!editingOpen) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopImmediatePropagation()
      event.preventDefault()
      setEditing(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [editingOpen])

  useEffect(() => {
    let alive = true
    setLoadingList(true)
    setListError('')
    setList(null)
    setFile('')
    window.clichilds
      .gitCompareBranchList({ workDir, right })
      .then((result) => {
        if (!alive) return
        setList(result)
        setFile(result.files[0]?.path ?? '')
      })
      .catch((e: unknown) => {
        if (alive) setListError(errorText(e))
      })
      .finally(() => {
        if (alive) setLoadingList(false)
      })
    return () => {
      alive = false
    }
  }, [workDir, right])

  useEffect(() => {
    if (!file) {
      setContent(null)
      setChoices([])
      return
    }
    let alive = true
    setLoadingFile(true)
    setFileError('')
    setContent(null)
    setChoices([])
    setPendingApply(null)
    setPendingDelete(false)
    window.clichilds
      .gitCompareBranchFile({ workDir, right, path: file })
      .then((data) => {
        if (!alive) return
        setContent(data)
        setChoices((data.chunks ?? []).map(() => null))
        setActive(0)
      })
      .catch((e: unknown) => {
        if (alive) setFileError(errorText(e))
      })
      .finally(() => {
        if (alive) setLoadingFile(false)
      })
    return () => {
      alive = false
    }
  }, [workDir, right, file])

  const chunks = useMemo<GitMergeChunk[]>(() => content?.chunks ?? [], [content])
  const conflictIndexes = useMemo(
    () => chunks.map((chunk, index) => ({ chunk, index })).filter((item) => item.chunk.kind === 'conflict'),
    [chunks]
  )
  const missing = conflictIndexes.filter((item) => !choices[item.index]).length
  const activeConflict = conflictIndexes[active]

  const resultStart = useMemo(() => {
    const starts: number[] = []
    let line = 1
    chunks.forEach((chunk, index) => {
      starts[index] = line
      const count =
        chunk.kind === 'stable' ? chunk.resultLines.length : choices[index]?.lines.length ?? 1
      line += count
    })
    return starts
  }, [chunks, choices])

  const choose = (index: number, kind: ChoiceKind): void => {
    const chunk = chunks[index]
    if (!chunk) return
    const lines =
      kind === 'left'
        ? chunk.oursLines
        : kind === 'right'
          ? chunk.theirsLines
          : [...chunk.oursLines, ...chunk.theirsLines]
    setChoices((old) => {
      const next = [...old]
      next[index] = { kind, lines }
      return next
    })
  }

  const clearChoice = (index: number): void => {
    setChoices((old) => {
      const next = [...old]
      next[index] = null
      return next
    })
  }

  const chooseAll = (kind: 'left' | 'right'): void => {
    setChoices((old) => {
      const next = [...old]
      for (const item of conflictIndexes) {
        next[item.index] = {
          kind,
          lines: kind === 'left' ? item.chunk.oursLines : item.chunk.theirsLines
        }
      }
      return next
    })
  }

  const jump = (delta: number): void => {
    if (conflictIndexes.length === 0) return
    const next = Math.min(conflictIndexes.length - 1, Math.max(0, active + delta))
    setActive(next)
    blockRefs.current[conflictIndexes[next].index]?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }

  const openEdit = (index: number): void => {
    const chunk = chunks[index]
    if (!chunk) return
    const currentChoice = choices[index]
    setEditing({ index, text: (currentChoice?.lines ?? chunk.oursLines).join('\n') })
  }

  const commitEdit = (): void => {
    if (!editing) return
    const lines = editing.text.split('\n')
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    setChoices((old) => {
      const next = [...old]
      next[editing.index] = { kind: 'manual', lines }
      return next
    })
    setEditing(null)
  }

  const syncFrom =
    (source: 'left' | 'mid' | 'right') =>
    (event: React.UIEvent<HTMLDivElement>): void => {
      if (syncing.current) return
      const el = event.currentTarget
      const max = el.scrollHeight - el.clientHeight
      const ratio = max > 0 ? el.scrollTop / max : 0
      syncing.current = true
      const targets = [
        { key: 'left', ref: leftRef },
        { key: 'mid', ref: midRef },
        { key: 'right', ref: rightRef }
      ]
      for (const target of targets) {
        if (target.key === source) continue
        const other = target.ref.current
        if (other) other.scrollTop = ratio * Math.max(0, other.scrollHeight - other.clientHeight)
      }
      requestAnimationFrame(() => {
        syncing.current = false
      })
    }

  const buildText = (): string | null => {
    if (!content?.chunks || content.chunks.length === 0 || missing > 0) return null
    const lines: string[] = []
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]
      if (chunk.kind === 'stable') {
        lines.push(...chunk.resultLines)
        continue
      }
      const choice = choices[index]
      if (!choice) return null
      lines.push(...choice.lines)
    }
    const text = lines.join('\n')
    return content.trailingNewline && lines.length > 0 ? `${text}\n` : text
  }

  const applyResult = async (): Promise<void> => {
    if (!content) return
    if (pendingApply === null && !pendingDelete) return
    // 连点确认时 state 还未提交，用 ref 锁防止重复写回
    if (applyLock.current) return
    applyLock.current = true
    setApplying(true)
    try {
      const result = await window.clichilds.gitCompareApply({
        workDir,
        right,
        path: content.path,
        content: pendingApply ?? '',
        delete: pendingDelete
      })
      if (!result.ok) {
        toastFail(result.error ?? '写入失败')
        return
      }
      toastOk(pendingDelete ? `已从工作区删除 ${content.path}` : `已把合并结果写入 ${content.path}`)
      setPendingApply(null)
      setPendingDelete(false)
      onApplied()
    } catch (e) {
      toastFail(errorText(e))
    } finally {
      applyLock.current = false
      setApplying(false)
    }
  }

  const rowsOf = (chunk: GitMergeChunk, index: number): number => {
    const choice = choices[index]
    const mid =
      chunk.kind === 'stable' ? chunk.resultLines.length : choice ? choice.lines.length : 1
    return Math.max(chunk.oursLines.length, mid, chunk.theirsLines.length, 1)
  }

  const renderColumn = (side: 'left' | 'mid' | 'right'): JSX.Element => {
    const ref = side === 'left' ? leftRef : side === 'mid' ? midRef : rightRef
    return (
      <div
        className={`git-merge-scroll ${side}`}
        ref={ref}
        onScroll={syncFrom(side)}
      >
        {chunks.map((chunk, index) => {
          const choice = choices[index]
          const isConflict = chunk.kind === 'conflict'
          const lines =
            side === 'left'
              ? chunk.oursLines
              : side === 'right'
                ? chunk.theirsLines
                : chunk.kind === 'stable'
                  ? chunk.resultLines
                  : choice?.lines ?? []
          const rows = rowsOf(chunk, index)
          const conflictNo = conflictIndexes.findIndex((item) => item.index === index) + 1
          return (
            <div
              key={index}
              ref={
                isConflict && side === 'mid'
                  ? (el) => {
                      blockRefs.current[index] = el
                    }
                  : undefined
              }
              className={`git-merge-block ${chunk.kind}${
                isConflict ? (choice ? ' resolved' : ' pending') : ''
              }${isConflict && conflictNo - 1 === active ? ' active' : ''}`}
              onClick={isConflict ? () => setActive(conflictNo - 1) : undefined}
            >
              {Array.from({ length: rows }).map((_, row) => {
                const text = lines[row]
                const placeholder = side === 'mid' && isConflict && !choice && row === 0
                const lineNo =
                  side === 'left'
                    ? chunk.oursStart + row + 1
                    : side === 'right'
                      ? chunk.theirsStart + row + 1
                      : resultStart[index] + row
                return (
                  <div className="git-merge-row" key={row}>
                    <span className="git-merge-no">
                      {text === undefined && !placeholder ? '' : lineNo}
                    </span>
                    <span className={`git-merge-text${placeholder ? ' placeholder' : ''}`}>
                      {placeholder ? '待选择：点击上方按钮采用左侧或右侧' : text ?? ''}
                    </span>
                  </div>
                )
              })}
            </div>
          )
        })}
      </div>
    )
  }

  const leftMissing = content?.left === null
  const rightMissing = content?.right === null
  const leftName = list?.left ?? current ?? 'HEAD'

  const modeHint = content
    ? content.binary
      ? '二进制文件不支持在窗口内合并或写回，请在终端处理。'
      : content.truncated
        ? '文件较大，不在窗口里逐块合并，只能整体采用一侧。'
        : leftMissing
          ? '当前分支没有这个文件：可以采用右侧版本写入工作区。'
          : rightMissing
            ? content.status === 'deleted'
              ? '对比分支删除了这个文件：可以采用右侧删除，或用左侧版本恢复。'
              : '对比分支版本无法在窗口内读取（文件过大或不可读），只能采用左侧版本。'
            : !content.chunks || content.chunks.length === 0
              ? '两个版本没有可逐块合并的文本差异，可以整体采用一侧。'
              : '该文件没有可逐块合并的三方内容，只能整体采用一侧。'
    : ''

  const pickWhole = (side: 'left' | 'right'): void => {
    if (!content) return
    const text = side === 'left' ? content.left : content.right
    if (text === null) {
      toastFail(side === 'left' ? '当前分支没有这个文件' : '对比分支没有这个文件')
      return
    }
    setPendingApply(text)
  }

  const editor = content ? (
    content.chunks && content.chunks.length > 0 ? (
      <div className="git-merge-editor">
        <div className="git-merge-toolbar">
          <span className="git-merge-counter">
            冲突块 {conflictIndexes.length === 0 ? 0 : active + 1}/{conflictIndexes.length}
          </span>
          <button
            type="button"
            disabled={active <= 0 || conflictIndexes.length === 0}
            onClick={() => jump(-1)}
          >
            ‹ 上一处
          </button>
          <button
            type="button"
            disabled={active >= conflictIndexes.length - 1 || conflictIndexes.length === 0}
            onClick={() => jump(1)}
          >
            下一处 ›
          </button>
          <span className="git-merge-sep" />
          <button
            type="button"
            disabled={!activeConflict || applying}
            onClick={() => activeConflict && choose(activeConflict.index, 'left')}
          >
            采用左侧（当前分支）
          </button>
          <button
            type="button"
            disabled={!activeConflict || applying}
            onClick={() => activeConflict && choose(activeConflict.index, 'right')}
          >
            采用右侧（对比分支）
          </button>
          <button
            type="button"
            disabled={!activeConflict || applying}
            onClick={() => activeConflict && choose(activeConflict.index, 'both')}
          >
            两边都要
          </button>
          <button
            type="button"
            disabled={!activeConflict || applying}
            onClick={() => activeConflict && openEdit(activeConflict.index)}
          >
            编辑此块
          </button>
          {activeConflict && choices[activeConflict.index] ? (
            <button
              type="button"
              disabled={applying}
              onClick={() => clearChoice(activeConflict.index)}
            >
              撤销此块
            </button>
          ) : null}
          <button type="button" disabled={applying} onClick={() => chooseAll('left')}>
            全部用左侧
          </button>
          <button type="button" disabled={applying} onClick={() => chooseAll('right')}>
            全部用右侧
          </button>
          <span className="spacer" />
          <span className={`git-merge-remaining${missing > 0 ? ' warn' : ''}`}>
            {missing > 0 ? `还有 ${missing} 处未选择` : '已全部选择'}
          </span>
          <button
            type="button"
            className="primary"
            disabled={applying || missing > 0}
            onClick={() => {
              const text = buildText()
              if (text === null) return
              setPendingApply(text)
            }}
          >
            应用结果到工作区
          </button>
        </div>
        <div className="git-merge-heads">
          <span>左侧：{leftName}</span>
          <span>结果预览</span>
          <span>右侧：{right}</span>
        </div>
        <div className="git-merge-cols">
          {renderColumn('left')}
          {renderColumn('mid')}
          {renderColumn('right')}
        </div>
      </div>
    ) : (
      <div className="git-merge-mode">
        <p className="hint">{modeHint}</p>
        <div className="git-merge-mode-actions">
          <button
            type="button"
            disabled={applying || leftMissing || content.binary}
            onClick={() => pickWhole('left')}
          >
            用左侧版本（{leftName}）
          </button>
          <button
            type="button"
            disabled={applying || rightMissing || content.binary}
            onClick={() => pickWhole('right')}
          >
            用右侧版本（{right}）
          </button>
          {content.status === 'deleted' && !content.binary ? (
            <button
              type="button"
              className="danger"
              disabled={applying}
              onClick={() => setPendingDelete(true)}
            >
              采用右侧：删除此文件
            </button>
          ) : null}
        </div>
      </div>
    )
  ) : null

  return (
    <>
      {createPortal(
        <div
          className="git-compare-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) onClose()
          }}
        >
          <div className="git-compare-window" role="dialog" aria-modal="true" aria-label="分支对比">
            <header className="git-compare-head">
              <b>分支对比</b>
              <span className="hint">
                {leftName} ↔ {right}
              </span>
              <span className="spacer" />
              <button type="button" className="git-compare-close" onClick={onClose} title="关闭对比窗口（Esc）">
                ✕
              </button>
            </header>
            <div className="git-compare-body">
              <div className="git-compare-files">
                {loadingList ? (
                  <p className="hint git-compare-empty">读取差异清单…</p>
                ) : listError ? (
                  <p className="hint git-compare-empty">读取失败：{listError}</p>
                ) : !list || list.files.length === 0 ? (
                  <p className="hint git-compare-empty">两个分支没有差异</p>
                ) : (
                  list.files.map((item) => (
                    <button
                      key={`${item.origPath ?? ''}:${item.path}`}
                      type="button"
                      className={`git-log-file${item.path === file ? ' on' : ''}`}
                      title={STATUS_TITLE[item.status]}
                      onClick={() => setFile(item.path)}
                    >
                      <span className={`chg-badge ${item.status}`}>{STATUS_BADGE[item.status]}</span>
                      <span className="git-log-file-path">
                        {item.status === 'renamed' || item.status === 'copied'
                          ? `${item.origPath} → ${item.path}`
                          : item.path}
                      </span>
                    </button>
                  ))
                )}
              </div>
              <div className="git-compare-main">
                {fileError ? (
                  <p className="hint git-compare-empty">读取失败：{fileError}</p>
                ) : !file ? (
                  <p className="hint git-compare-empty">选择左侧文件查看差异</p>
                ) : loadingFile && !content ? (
                  <p className="hint git-compare-empty">读取中…</p>
                ) : (
                  editor
                )}
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {editing ? (
        <div
          className="git-merge-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setEditing(null)
          }}
        >
          <div className="git-merge-edit" role="dialog" aria-modal="true" aria-label="编辑差异块">
            <b>编辑差异块</b>
            <textarea
              autoFocus
              value={editing.text}
              spellCheck={false}
              onChange={(e) => setEditing({ index: editing.index, text: e.target.value })}
            />
            <div className="git-merge-edit-foot">
              <span className="spacer" />
              <button type="button" onClick={() => setEditing(null)}>
                取消
              </button>
              <button type="button" className="primary" onClick={commitEdit}>
                确定
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {(pendingApply !== null || pendingDelete) && content ? (
        <ConfirmDialog
          title={pendingDelete ? '采用对比分支的删除' : '应用对比结果'}
          confirmText={applying ? '处理中…' : pendingDelete ? '删除文件' : '覆盖到工作区'}
          onCancel={() => {
            setPendingApply(null)
            setPendingDelete(false)
          }}
          onConfirm={() => {
            if (!applying) void applyResult()
          }}
        >
          {pendingDelete
            ? `对比分支已删除 ${content.path}。确认后将从工作区删除该文件，不会自动暂存或提交；工作区里的未提交内容可用 git checkout 恢复。`
            : `将把合并结果写入工作区的 ${content.path}，不会自动暂存或提交；工作区里该文件原有的未提交改动会被覆盖。`}
        </ConfirmDialog>
      ) : null}
    </>
  )
}
