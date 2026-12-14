import { useEffect, useMemo, useRef, useState } from 'react'
import type { GitConflictContent, GitMergeChunk, GitResolveSide } from '@shared/types'
import { ConfirmDialog } from '../ConfirmDialog'
import { toastFail, toastOk } from '../ToastHost'
import type { GitSession } from './useGitSession'
import { conflictLabel, errorText } from './gitUtils'

type ChoiceKind = 'ours' | 'theirs' | 'both' | 'manual'

interface Choice {
  kind: ChoiceKind
  lines: string[]
}

type ConfirmKind = 'ours' | 'theirs' | 'mark' | 'delete'

interface Editing {
  index: number
  text: string
}

/**
 * 三栏合并编辑器：左我的、中结果、右他们的。
 * 稳定块直接展示；冲突块逐块选择左侧/右侧/两边都要，或弹窗手工编辑。
 * 中栏的结果行由块选择实时拼出来，保存时再把整篇写回工作区。
 */
export function MergeEditor({
  session,
  content,
  onDone
}: {
  session: GitSession
  content: GitConflictContent
  /** resolved=true 表示已 git add，文件应从冲突清单消失 */
  onDone: (resolved: boolean) => void
}): JSX.Element {
  const chunks = useMemo<GitMergeChunk[]>(() => content.chunks ?? [], [content])
  const conflictIndexes = useMemo(
    () => chunks.map((chunk, index) => ({ chunk, index })).filter((item) => item.chunk.kind === 'conflict'),
    [chunks]
  )
  const [choices, setChoices] = useState<(Choice | null)[]>(() => chunks.map(() => null))
  const [active, setActive] = useState(0)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null)
  const blockRefs = useRef<Record<number, HTMLDivElement | null>>({})
  const leftRef = useRef<HTMLDivElement | null>(null)
  const midRef = useRef<HTMLDivElement | null>(null)
  const rightRef = useRef<HTMLDivElement | null>(null)
  const syncing = useRef(false)

  useEffect(() => {
    setChoices(chunks.map(() => null))
    setActive(0)
    setEditing(null)
    setError('')
  }, [content, chunks])

  // 编辑弹窗：Esc 只关它自己（捕获阶段拦下，不连带关整屏窗口）
  const editingOpen = editing !== null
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
      kind === 'ours'
        ? chunk.oursLines
        : kind === 'theirs'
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

  const chooseAll = (kind: 'ours' | 'theirs'): void => {
    setChoices((old) => {
      const next = [...old]
      for (const item of conflictIndexes) {
        next[item.index] = {
          kind,
          lines: kind === 'ours' ? item.chunk.oursLines : item.chunk.theirsLines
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
    const current = choices[index]
    setEditing({ index, text: (current?.lines ?? chunk.oursLines).join('\n') })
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
    if (missing > 0) return null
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

  const save = async (markResolved: boolean): Promise<void> => {
    const text = buildText()
    if (text === null) {
      toastFail('还有冲突块未处理')
      return
    }
    setSaving(true)
    setError('')
    try {
      const result = await window.clichilds.gitConflictSave({
        workDir: session.workDir,
        path: content.path,
        content: text,
        markResolved
      })
      if (!result.ok) {
        const message = result.error ?? '保存失败'
        setError(message)
        toastFail(message)
        return
      }
      toastOk(markResolved ? '已保存并标记为已解决' : '已保存合并结果')
      session.noteConflictsChanged()
      onDone(markResolved)
    } catch (e) {
      const message = errorText(e)
      setError(message)
      toastFail(message)
    } finally {
      setSaving(false)
    }
  }

  const resolveSide = async (side: GitResolveSide): Promise<void> => {
    setSaving(true)
    setError('')
    try {
      const result = await window.clichilds.gitConflictResolve({
        workDir: session.workDir,
        paths: [content.path],
        side
      })
      if (!result.ok) {
        const message = result.failed[0]?.error ?? result.error ?? '操作失败'
        setError(message)
        toastFail(message)
        return
      }
      toastOk('冲突已解决')
      session.noteConflictsChanged()
      onDone(true)
    } catch (e) {
      const message = errorText(e)
      setError(message)
      toastFail(message)
    } finally {
      setSaving(false)
    }
  }

  const deleteSide: GitResolveSide = content.conflictKind === 'deleted-by-us' ? 'ours' : 'theirs'
  // 变基时 git 的 ours 是上游、theirs 是正在重放的提交，表头必须按语义标注
  const rebase = session.mergeState?.state === 'rebase'

  // 文本为 null 且不是截断，说明该侧根本没有这个文件（AU/UA），采用它等于删除
  const oursMissing = content.ours === null && !content.truncated
  const theirsMissing = content.theirs === null && !content.truncated
  const chooseText =
    confirm === 'delete'
      ? `将保持删除 ${content.path}，从索引中移除这条冲突；工作区不会保留该文件。`
      : confirm === 'mark'
        ? `将把 ${content.path} 从索引中移除，解除「双方均已删除」的冲突。`
        : confirm === 'ours'
          ? oursMissing
            ? `我的版本没有 ${content.path}（对方新增了它），采用我的版本等于删除该文件并标记为已解决。`
            : `将用我的版本覆盖 ${content.path} 的工作区内容，并标记为已解决。`
          : theirsMissing
            ? `他们的版本没有 ${content.path}（我方新增了它），采用他们的版本等于删除该文件并标记为已解决。`
            : `将用他们的版本覆盖 ${content.path} 的工作区内容，并标记为已解决。`
  const confirmDialog = confirm ? (
    <ConfirmDialog
      title={
        confirm === 'delete'
          ? '保持删除'
          : confirm === 'mark'
            ? '标记为已解决'
            : confirm === 'ours'
              ? '使用我的版本'
              : '使用他们的版本'
      }
      confirmText={confirm === 'delete' || confirm === 'mark' ? '确认处理' : '覆盖并解决'}
      onCancel={() => setConfirm(null)}
      onConfirm={() => {
        const kind = confirm
        setConfirm(null)
        if (kind === 'delete') void resolveSide(deleteSide)
        else if (kind === 'mark') void resolveSide('mark')
        else if (kind === 'ours') void resolveSide('ours')
        else void resolveSide('theirs')
      }}
    >
      {chooseText}
    </ConfirmDialog>
  ) : null

  const errorLine = error ? (
    <p className="git-merge-error" title={error}>
      {error}
    </p>
  ) : null

  if (content.mode === 'both-deleted') {
    return (
      <div className="git-merge-mode">
        <p className="hint">
          {content.path} 在双方都已删除，只能把这条冲突从索引中移除。
        </p>
        {errorLine}
        <div className="git-merge-mode-actions">
          <button type="button" disabled={saving} onClick={() => setConfirm('mark')}>
            标记为已解决（git rm）
          </button>
        </div>
        {confirmDialog}
      </div>
    )
  }

  if (content.mode === 'delete-side') {
    const oursExists = content.ours !== null
    const theirsExists = content.theirs !== null
    return (
      <div className="git-merge-mode">
        <p className="hint">
          冲突类型：{conflictLabel(content.conflictKind)}。
          {oursExists ? '他们的版本删除了该文件。' : '我的版本删除了该文件。'}
          请选择保留哪一侧，或保持删除。
        </p>
        {errorLine}
        <div className="git-merge-mode-actions">
          {oursExists ? (
            <button type="button" disabled={saving} onClick={() => setConfirm('ours')}>
              保留我的版本
            </button>
          ) : null}
          {theirsExists ? (
            <button type="button" disabled={saving} onClick={() => setConfirm('theirs')}>
              保留他们的版本
            </button>
          ) : null}
          <button type="button" className="danger" disabled={saving} onClick={() => setConfirm('delete')}>
            保持删除（git rm）
          </button>
        </div>
        {confirmDialog}
      </div>
    )
  }

  if (content.mode === 'choose-side') {
    return (
      <div className="git-merge-mode">
        <p className="hint">
          {content.binary
            ? '二进制文件冲突，无法逐块合并，请选择保留哪一侧。'
            : content.truncated
              ? '文件较大，不在界面里逐块合并，请选择保留哪一侧。'
              : '该冲突没有完整的三方内容，请选择保留哪一侧。'}
        </p>
        {errorLine}
        <div className="git-merge-mode-actions">
          <button type="button" disabled={saving} onClick={() => setConfirm('ours')}>
            {oursMissing ? '采用我的版本（删除文件）' : '采用我的版本'}
          </button>
          <button type="button" disabled={saving} onClick={() => setConfirm('theirs')}>
            {theirsMissing ? '采用他们的版本（删除文件）' : '采用他们的版本'}
          </button>
        </div>
        {confirmDialog}
      </div>
    )
  }

  const rowsOf = (chunk: GitMergeChunk, index: number): number => {
    const choice = choices[index]
    const mid =
      chunk.kind === 'stable' ? chunk.resultLines.length : choice ? choice.lines.length : 1
    return Math.max(chunk.oursLines.length, mid, chunk.theirsLines.length, 1)
  }

  const renderColumn = (side: 'ours' | 'mid' | 'theirs'): JSX.Element => {
    const ref = side === 'ours' ? leftRef : side === 'mid' ? midRef : rightRef
    return (
      <div
        className={`git-merge-scroll ${side}`}
        ref={ref}
        onScroll={syncFrom(side === 'ours' ? 'left' : side === 'mid' ? 'mid' : 'right')}
      >
        {chunks.map((chunk, index) => {
          const choice = choices[index]
          const isConflict = chunk.kind === 'conflict'
          const lines =
            side === 'ours'
              ? chunk.oursLines
              : side === 'theirs'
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
                  side === 'ours'
                    ? chunk.oursStart + row + 1
                    : side === 'theirs'
                      ? chunk.theirsStart + row + 1
                      : resultStart[index] + row
                return (
                  <div className="git-merge-row" key={row}>
                    <span className="git-merge-no">{text === undefined && !placeholder ? '' : lineNo}</span>
                    <span className={`git-merge-text${placeholder ? ' placeholder' : ''}`}>
                      {placeholder ? '待解决：选择左侧或右侧版本' : text ?? ''}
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

  return (
    <div className="git-merge-editor">
      <div className="git-merge-toolbar">
        <span className="git-merge-counter">
          冲突 {conflictIndexes.length === 0 ? 0 : active + 1}/{conflictIndexes.length}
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
          disabled={!activeConflict || saving}
          onClick={() => activeConflict && choose(activeConflict.index, 'ours')}
        >
          接受我的
        </button>
        <button
          type="button"
          disabled={!activeConflict || saving}
          onClick={() => activeConflict && choose(activeConflict.index, 'theirs')}
        >
          接受他们的
        </button>
        <button
          type="button"
          disabled={!activeConflict || saving}
          onClick={() => activeConflict && choose(activeConflict.index, 'both')}
        >
          两边都要
        </button>
        <button
          type="button"
          disabled={!activeConflict || saving}
          onClick={() => activeConflict && openEdit(activeConflict.index)}
        >
          编辑此块
        </button>
        {activeConflict && choices[activeConflict.index] ? (
          <button
            type="button"
            disabled={saving}
            onClick={() => clearChoice(activeConflict.index)}
          >
            撤销此块
          </button>
        ) : null}
        <button type="button" disabled={saving} onClick={() => chooseAll('ours')}>
          全部用我的
        </button>
        <button type="button" disabled={saving} onClick={() => chooseAll('theirs')}>
          全部用他们的
        </button>
        <span className="spacer" />
        <span className={`git-merge-remaining${missing > 0 ? ' warn' : ''}`}>
          {missing > 0 ? `还有 ${missing} 处未解决` : '冲突已全部处理'}
        </span>
        <button type="button" disabled={saving || missing > 0} onClick={() => void save(false)}>
          保存结果
        </button>
        <button
          type="button"
          className="primary"
          disabled={saving || missing > 0}
          onClick={() => void save(true)}
        >
          保存并标记已解决
        </button>
      </div>
      {errorLine}
      <div className="git-merge-heads">
        <span>{rebase ? '上游（ours）' : '我的（当前分支）'}</span>
        <span>合并结果</span>
        <span>{rebase ? '本次提交（theirs）' : '他们的（传入修改）'}</span>
      </div>
      <div className="git-merge-cols">
        {renderColumn('ours')}
        {renderColumn('mid')}
        {renderColumn('theirs')}
      </div>

      {editing ? (
        <div
          className="git-merge-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setEditing(null)
          }}
        >
          <div className="git-merge-edit" role="dialog" aria-modal="true" aria-label="编辑冲突块">
            <b>编辑冲突块</b>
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
      {confirmDialog}
    </div>
  )
}