import { useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type { FocusEvent, ReactNode } from 'react'
import { NOTE_STATUSES } from '@shared/types'
import type { Note, NoteStatus } from '@shared/types'
import { ipcErrorText, markdownImagePath, noteKindLabel, noteStamp, noteStatusLabel, noteTitle } from '../notes'
import { ConfirmDialog } from './ConfirmDialog'
import { MarkdownView } from './MarkdownView'
import { toastOk, toastFail } from './ToastHost'
import { SelectCombo } from './SelectCombo'

/* 图标统一 1px 细线 / 13px 网格，与表头那组同风格 */
function IconEdit(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <path
        d="M11.3 2.7 13.3 4.7 5.9 12.1 3.2 12.8 3.9 10.1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <path d="M9.9 4.1 11.9 6.1" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  )
}

function IconTrash(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <path d="M3.3 4.6h9.4" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      <path d="M6.5 4.6V3.3h3v1.3" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <path
        d="M4.9 4.6l.6 8.1h5l.6-8.1"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function IconSave(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <path
        d="M3.3 8.5 6.3 11.5 12.7 5.1"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function IconCancel(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <path
        d="M4.3 4.3 11.7 11.7M11.7 4.3 4.3 11.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  )
}

function IconCopy(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <rect
        x="5.8"
        y="5.6"
        width="7.6"
        height="7.8"
        rx="1.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path
        d="M10.4 5.6V4.2a1.6 1.6 0 0 0-1.6-1.6H4.2a1.6 1.6 0 0 0-1.6 1.6v4.6a1.6 1.6 0 0 0 1.6 1.6h1.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  )
}

/** 复制文件地址：带折角的文件图示 + 内部线条 */
export function IconCopyPath(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <path
        d="M3.5 2.5h6l3.5 3.5v7.5a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <path d="M9.5 2.5v3.5h3.5" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <path d="M5.5 8h5M5.5 11h3" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

/** 以独立窗口打开：小方框 + 指出去的箭头 */
function IconPopout(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <path
        d="M9.4 2.6h4v4M13.4 2.6 8.2 7.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M12.6 9.6v3.2a1.2 1.2 0 0 1-1.2 1.2H3.6a1.2 1.2 0 0 1-1.2-1.2V6.6a1.2 1.2 0 0 1 1.2-1.2h3.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** 发送到 CLI 执行：与便签页顶部那组「执行」共用同一个三角，两处只有一份图形 */
export function IconRun(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"
      fill="none" stroke="currentColor" strokeWidth="1.2">
      <path d="M5 3.2l7 4.8-7 4.8z" />
    </svg>
  )
}

interface Props {
  note: Note
  leading?: ReactNode
  trailing?: ReactNode
  /** 保存标题（与文本类便签的正文） */
  onSave: (patch: { title: string; content: string }) => Promise<void>
  onRemove: () => void
  /** 拉起新建会话弹窗并预勾选这条便签 */
  onExecute?: () => void
  /** 默认展开正文 */
  defaultOpen?: boolean
  /** 建好就进编辑态（「＋ 新建」用） */
  autoEdit?: boolean
  /** 卡片视图（便签管理页 3 列网格用）；不传保持原有行形态，浮窗与停靠面板不受影响 */
  variant?: 'row' | 'card'
}

/**
 * 一条便签：标题 + 类型 + 状态 + 添加时间一行，展开看正文，可就地编辑。
 * 状态栏浮窗与主菜单管理页共用同一份，避免两处展示口径分叉。
 */
export function NoteItem({ note, leading, trailing, onSave, onRemove, onExecute, defaultOpen, autoEdit, variant = 'row' }: Props): JSX.Element {
  const [open, setOpen] = useState(!!defaultOpen || !!autoEdit)
  const [editing, setEditing] = useState(!!autoEdit)
  const [title, setTitle] = useState(note.title)
  const [content, setContent] = useState(note.content)
  const [confirmRemove, setConfirmRemove] = useState(false)
  /** 正文被清空后失焦：先问「是否保存为空便签」，期间不再触发自动保存 */
  const [confirmEmpty, setConfirmEmpty] = useState(false)

  useEffect(() => {
    if (autoEdit) {
      setEditing(true)
      setOpen(true)
    }
  }, [autoEdit])

  // 列表 / 网格切换时按视图默认态重置展开：列表模式默认展开，网格模式回到折叠预览。
  // 只有管理页传 boolean；浮窗与停靠面板传 undefined，不能影响它们的 autoEdit 或手动展开。
  useEffect(() => {
    if (typeof defaultOpen !== 'boolean') return
    setOpen(defaultOpen || !!autoEdit)
  }, [defaultOpen, autoEdit])

  // 主进程每次变更后整表推送，非编辑态要跟着刷新，否则看到的是旧正文
  useEffect(() => {
    if (editing) return
    setTitle(note.title)
    setContent(note.content)
  }, [note.title, note.content, editing])

  // 正文里的本地图片统一走主进程读成 dataUrl；workDir 只在相对路径时参与补全
  const resolveImage = useMemo(
    () => (src: string) =>
      window.clichilds.notesInlineImage({ src, workDir: note.workDir }).then((result) => result.dataUrl),
    [note.workDir]
  )

  // 点正文进编辑态时光标直接落到内容框；点编辑图标或新建仍从标题开始
  const titleRef = useRef<HTMLInputElement>(null)
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  const focusBody = useRef(false)
  // 点正文进编辑时把光标放到内容末尾：先追加换行，再等 content 落定后定位（受控 textarea 不能只改 DOM）
  const caretToEnd = useRef(false)
  useEffect(() => {
    if (!editing) return
    if (focusBody.current) {
      caretToEnd.current = true
      setContent((c) => (c && !c.endsWith('\n') ? `${c}\n` : c))
      bodyRef.current?.focus()
    } else {
      titleRef.current?.focus()
    }
    focusBody.current = false
  }, [editing])
  useEffect(() => {
    if (!caretToEnd.current) return
    const el = bodyRef.current
    if (!el) return
    el.focus()
    const end = el.value.length
    el.setSelectionRange(end, end)
    caretToEnd.current = false
  }, [editing, content])

  /**
   * 正文点击进编辑：按下时的坐标留着，抬起时位移超过 4px 说明是在拖选文字，
   * 这时不抢编辑；不再用 getSelection().isCollapsed 判断 —— 点过图片/空白后
   * 旧选区可能一直没折叠，会让「只有一张图/一个文件」的便签怎么点都进不去编辑态。
   */
  const bodyPressed = useRef<{ x: number; y: number } | null>(null)
  const noteBodyPress = (event: ReactMouseEvent<HTMLDivElement>): void => {
    bodyPressed.current = { x: event.clientX, y: event.clientY }
  }
  const noteBodyClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    const start = bodyPressed.current
    bodyPressed.current = null
    // detail > 1 = 双击 / 三击在选词选段，位移为 0 但用户意图不是编辑
    if (event.detail > 1) return
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return
    focusBody.current = true
    setEditing(true)
  }

  const saving = useRef(false)
  const [busy, setBusy] = useState(false)
  const save = async (): Promise<void> => {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    try {
      await onSave({ title, content })
      setEditing(false)
      setConfirmEmpty(false)
      toastOk('保存成功')
    } catch (error) {
      toastFail(ipcErrorText(error))
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  const cancel = (): void => {
    setTitle(note.title)
    setContent(note.content)
    setEditing(false)
    setConfirmEmpty(false)
  }

  /**
   * 失焦自动保存：成功不弹提示，失败保留编辑态让用户重试。
   * 与 save() 共用 saving 锁，避免点击保存按钮后的失焦再提交一次。
   */
  const autoSave = async (): Promise<void> => {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    try {
      await onSave({ title, content })
      setEditing(false)
      setConfirmEmpty(false)
    } catch (error) {
      toastFail(ipcErrorText(error))
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  /** 尾部空白只可能是「点正文进编辑」时补的换行，比较时忽略，免得每次点开再点走都写一次库 */
  const trimTail = (value: string): string => value.replace(/\s+$/, '')

  const handleBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (!editing || saving.current || confirmEmpty) return
    // 焦点还在本条便签内部（标题/正文/保存按钮/状态选择）时不自动保存
    const next = event.relatedTarget
    if (next instanceof Node && event.currentTarget.contains(next)) return
    const cleared = note.content.trim() !== '' && content.trim() === ''
    const changed = title !== note.title || trimTail(content) !== trimTail(note.content)
    if (!changed) {
      setEditing(false)
      return
    }
    if (cleared) {
      setConfirmEmpty(true)
      return
    }
    void autoSave()
  }

  const statusSaving = useRef(false)
  const [statusBusy, setStatusBusy] = useState(false)
  const changeStatus = async (next: NoteStatus): Promise<void> => {
    if (statusSaving.current || next === note.status) return
    statusSaving.current = true
    setStatusBusy(true)
    try {
      await window.clichilds.notesUpdate({ id: note.id, status: next })
      if (next === 'done') toastOk('已标记为已完成，默认隐藏；勾选「显示已完成」可查看')
    } catch (error) {
      toastFail(ipcErrorText(error))
    } finally {
      statusSaving.current = false
      setStatusBusy(false)
    }
  }

  const copyContent = (): void => {
    void navigator.clipboard
      .writeText(note.content)
      .then(() => toastOk('已复制这一条的内容'))
      .catch(() => toastFail('复制失败'))
  }

  const copyFilePath = async (): Promise<void> => {
    try {
      const { path } = await window.clichilds.notesExportTempFile({
        title: noteTitle(note),
        content: note.content
      })
      await navigator.clipboard.writeText(path)
      toastOk('已复制文件地址')
    } catch {
      toastFail('复制文件地址失败')
    }
  }

  // 卡片视图：与行视图共用同一套编辑/保存/状态/复制/删除/预览逻辑，只换排布；
  // 行视图（浮窗、停靠面板、启动页）保持在下面原样不动，不受本次改版影响。
  if (variant === 'card') {
    return (
      <div
        className={`note-item note-card ${editing ? 'editing' : ''} ${open || editing ? 'open' : ''} status-${note.status}`}
        onBlur={editing ? handleBlur : undefined}
        onKeyDown={
          editing
            ? (event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  event.stopPropagation()
                  cancel()
                  return
                }
                if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
                  event.preventDefault()
                  event.stopPropagation()
                  if (!event.nativeEvent.isComposing) void save()
                }
              }
            : undefined
        }
      >
        <div className="note-card-body">
          {/* 首行：勾选/拖拽 + 标题（编辑态是输入框），不再有居中的大图标占位区 */}
          <div className="note-card-headline">
            <span className="note-card-leading">{leading}</span>
            {editing ? (
              <div className="note-title-edit-wrap">
                <span className="note-caret" role="button" tabIndex={0} title={open ? '收起正文' : '展开正文'}
                  onClick={(e) => { e.stopPropagation(); setOpen((v) => !v) }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      setOpen((v) => !v)
                    }
                  }}>
                  {open ? '▾' : '▸'}
                </span>
                <input
                  className="note-input note-title-input"
                  ref={titleRef}
                  disabled={busy}
                  value={title}
                  placeholder="标题"
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      e.stopPropagation()
                      void save()
                    } else if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      e.stopPropagation()
                      cancel()
                    } else if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
                      e.preventDefault()
                      e.stopPropagation()
                      if (!e.nativeEvent.isComposing) void save()
                    }
                  }}
                />
              </div>
            ) : (
              <button type="button" className="note-toggle note-card-title" title={open ? '收起正文' : '展开正文'}
                onClick={() => setOpen((v) => !v)}>
                <span className="note-caret">{open ? '▾' : '▸'}</span>
                <span className="note-title">{noteTitle(note)}</span>
              </button>
            )}
          </div>
          {editing ? (
            <div className="note-edit"
              onPaste={(event) => {
                void window.clichilds.notesSaveImage().then((imagePath) => {
                  if (!imagePath) return
                  event.preventDefault()
                  event.stopPropagation()
                  const el = bodyRef.current
                  if (el && document.activeElement === el) {
                    const start = el.selectionStart ?? el.value.length
                    const end = el.selectionEnd ?? el.value.length
                    const val = el.value
                    const before = val.slice(0, start)
                    const after = val.slice(end)
                    const leadSpace = before.length > 0 && !/[\s\n]$/.test(before) ? ' ' : ''
                    const trailSpace = after.length > 0 && !/^[\s\n]/.test(after) ? ' ' : ''
                    const insert = `${leadSpace}${markdownImagePath(imagePath)}${trailSpace}`
                    setContent(before + insert + after)
                    const newPos = start + insert.length
                    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(newPos, newPos) })
                  } else {
                    setContent((prev) => (prev.trim() ? `${prev}\n${markdownImagePath(imagePath)}` : markdownImagePath(imagePath)))
                    requestAnimationFrame(() => { bodyRef.current?.focus() })
                  }
                  toastOk('已保存截图并粘贴路径')
                }).catch(() => undefined)
              }}
              onKeyDown={(event) => {
                if (event.ctrlKey && !event.altKey && event.key.toLowerCase() === 's') {
                  event.preventDefault()
                  event.stopPropagation()
                  if (!event.nativeEvent.isComposing) void save()
                }
              }}
            >
              <textarea className="note-textarea" ref={bodyRef} disabled={busy} value={content}
                placeholder="正文" onChange={(e) => setContent(e.target.value)} />
            </div>
          ) : open ? (
            <div className="note-body note-body-md" role="button" tabIndex={0} title="点击编辑正文"
              onMouseDown={noteBodyPress}
              onClick={noteBodyClick}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                focusBody.current = true
                setEditing(true)
              }}>
              {note.content ? (
                <MarkdownView text={note.content} softBreaks inlineImages resolveImage={resolveImage} zoomable />
              ) : (
                '点击编辑正文'
              )}
            </div>
          ) : (
            <div className="note-card-preview" role="button" tabIndex={0} title="点击展开查看完整内容"
              onClick={() => setOpen(true)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                setOpen(true)
              }}>
              {note.content
                ? <MarkdownView text={note.content} softBreaks inlineImages resolveImage={resolveImage} />
                : '（空便签，点编辑图标写点内容）'}
            </div>
          )}
          {/* 类型标签已去掉；这里只剩「执行关联」，没有就不渲染这一行以免留空白 */}
          {trailing ? <div className="note-card-tags">{trailing}</div> : null}
        </div>

        <div className="note-card-foot">
          <span className="note-date" title={`添加于 ${noteStamp(note.createdAt)}`}>{noteStamp(note.createdAt)}</span>
          <SelectCombo
            className={`note-status ${note.status}`}
            variant="bare"
            value={note.status}
            disabled={statusBusy}
            ariaLabel="便签状态"
            ariaBusy={statusBusy}
            onChange={(val) => void changeStatus(val as NoteStatus)}
            title="选择便签状态"
            options={NOTE_STATUSES.map((status) => ({ value: status, label: noteStatusLabel(status) }))}
          />
          <span className="spacer" />
          <span className="note-actions">
            {editing ? (
              <>
                <button type="button" className="note-act" disabled={busy} onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void save()} title="保存 (Ctrl+S)"><IconSave /></button>
                <button type="button" className="note-act" disabled={busy} onMouseDown={(e) => e.preventDefault()}
                  onClick={cancel} title="放弃修改"><IconCancel /></button>
              </>
            ) : (
              <>
                {onExecute && note.kind !== 'remark' ? (
                  <button type="button" className="note-act" onClick={onExecute} title="发送到 CLI：带到新版启动工作台预勾选这条便签"><IconRun /></button>
                ) : null}
                <button type="button" className="note-act" onClick={copyContent} title="复制这条便签的内容"><IconCopy /></button>
                <button type="button" className="note-act" onClick={() => void copyFilePath()} title="复制文件地址"><IconCopyPath /></button>
                <button
                  type="button"
                  className="note-act"
                  onClick={() => {
                    void window.clichilds.openNoteWindow({
                      noteId: note.id,
                      title: note.title,
                      text: note.content,
                      workDir: note.workDir
                    }).catch((error: unknown) => toastFail(ipcErrorText(error)))
                  }}
                  title="以独立窗口打开这条便签的内容"
                >
                  <IconPopout />
                </button>
                <button
                  type="button"
                  className="note-act"
                  onClick={() => { focusBody.current = false; setEditing(true); setOpen(true) }}
                  title="修改标题与正文"
                >
                  <IconEdit />
                </button>
                <button
                  type="button"
                  className="note-act danger"
                  onClick={() => setConfirmRemove(true)}
                  title="删除这条便签"
                >
                  <IconTrash />
                </button>
              </>
            )}
          </span>
        </div>

        {note.kind === 'remark' && (open || editing) ? <NoteRemarkLink note={note} /> : null}

        {confirmRemove ? (
          <ConfirmDialog title="删除便签" confirmText="删除" onCancel={() => setConfirmRemove(false)}
            onConfirm={() => { setConfirmRemove(false); onRemove() }}>
            将删除「{noteTitle(note)}」这条便签，不可撤销。
          </ConfirmDialog>
        ) : null}
        {confirmEmpty ? (
          <ConfirmDialog title="便签内容已清空" confirmText="保存" cancelText="不保存" confirmVariant="primary"
            onCancel={cancel} onConfirm={() => { setConfirmEmpty(false); void autoSave() }}>
            正文已清空。保存会留下一条空便签；不保存将恢复原来的正文并退出编辑。
          </ConfirmDialog>
        ) : null}
      </div>
    )
  }

  return (
    <div
      className={`note-item ${editing ? 'editing' : ''} ${open || editing ? 'open' : ''} status-${note.status}`}
      onBlur={editing ? handleBlur : undefined}
      onKeyDown={
        editing
          ? (event) => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.stopPropagation()
                cancel()
                return
              }
              if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
                event.preventDefault()
                event.stopPropagation()
                if (!event.nativeEvent.isComposing) void save()
              }
            }
          : undefined
      }
    >
      <div className="note-head">
        {leading}
        {editing ? (
          <div className="note-title-edit-wrap">
            <span
              className="note-caret"
              role="button"
              tabIndex={0}
              title={open ? '收起正文' : '展开正文'}
              onClick={(e) => {
                e.stopPropagation()
                setOpen((v) => !v)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  setOpen((v) => !v)
                }
              }}
            >
              {open ? '▾' : '▸'}
            </span>
            <input
              className="note-input note-title-input"
              ref={titleRef}
              disabled={busy}
              value={title}
              placeholder="标题"
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  e.stopPropagation()
                  void save()
                } else if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  e.stopPropagation()
                  cancel()
                } else if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
                  e.preventDefault()
                  e.stopPropagation()
                  if (!e.nativeEvent.isComposing) void save()
                }
              }}
            />
          </div>
        ) : (
          <button
            type="button"
            className="note-toggle"
            title={open ? '收起正文' : '展开正文'}
            onClick={() => setOpen((v) => !v)}
          >
            <span className="note-caret">{open ? '▾' : '▸'}</span>
            <span className="note-title">{noteTitle(note)}</span>
          </button>
        )}
        <span className={`note-kind ${note.kind}`}>{noteKindLabel(note.kind)}</span>
        <SelectCombo
          className={`note-status ${note.status}`}
          variant="bare"
          value={note.status}
          disabled={statusBusy}
          ariaLabel="便签状态"
          ariaBusy={statusBusy}
          onChange={(val) => void changeStatus(val as NoteStatus)}
          title="选择便签状态"
          options={NOTE_STATUSES.map((status) => ({
            value: status,
            label: noteStatusLabel(status)
          }))}
        />
        {trailing}
        <span className="note-time" title={`添加于 ${noteStamp(note.createdAt)}`}>
          {noteStamp(note.createdAt)}
        </span>
        {/* 图标按钮靠右：无边框、只在悬停时给底色 */}
        <span className="note-actions">
          {editing ? (
            <>
              <button type="button" className="note-act" disabled={busy} onMouseDown={(e) => e.preventDefault()}
                onClick={() => void save()} title="保存 (Ctrl+S)">
                <IconSave />
              </button>
              <button type="button" className="note-act" disabled={busy} onMouseDown={(e) => e.preventDefault()}
                onClick={cancel} title="放弃修改">
                <IconCancel />
              </button>
            </>
          ) : (
            <>
              {onExecute && note.kind !== 'remark' ? (
                <button
                  type="button"
                  className="note-act"
                  onClick={onExecute}
                  title="发送到 CLI：带到新版启动工作台预勾选这条便签"
                >
                  <IconRun />
                </button>
              ) : null}
              <button type="button" className="note-act" onClick={copyContent} title="复制这条便签的内容">
                <IconCopy />
              </button>
              <button type="button" className="note-act" onClick={() => void copyFilePath()} title="复制文件地址">
                <IconCopyPath />
              </button>
              <button
                type="button"
                className="note-act"
                onClick={() => {
                  // 以独立窗口打开已有便签：传入完整便签身份，独立窗口保存时原地更新原便签
                  void window.clichilds.openNoteWindow({
                    noteId: note.id,
                    title: note.title,
                    text: note.content,
                    workDir: note.workDir
                  }).catch((error: unknown) => toastFail(ipcErrorText(error)))
                }}
                title="以独立窗口打开这条便签的内容"
              >
                <IconPopout />
              </button>
              <button
                type="button"
                className="note-act"
                onClick={() => {
                  focusBody.current = false
                  setEditing(true)
                  setOpen(true)
                }}
                title="修改标题与正文"
              >
                <IconEdit />
              </button>
              <button
                type="button"
                className="note-act danger"
                onClick={() => setConfirmRemove(true)}
                title="删除这条便签"
              >
                <IconTrash />
              </button>
            </>
          )}
        </span>
      </div>

      {editing ? (
        <div className="note-edit"
          onPaste={(event) => {
            void window.clichilds.notesSaveImage().then((imagePath) => {
              if (!imagePath) return
              event.preventDefault()
              event.stopPropagation()
              const el = bodyRef.current
              if (el && document.activeElement === el) {
                const start = el.selectionStart ?? el.value.length
                const end = el.selectionEnd ?? el.value.length
                const val = el.value
                const before = val.slice(0, start)
                const after = val.slice(end)
                const leadSpace = before.length > 0 && !/[\s\n]$/.test(before) ? ' ' : ''
                const trailSpace = after.length > 0 && !/^[\s\n]/.test(after) ? ' ' : ''
                const insert = `${leadSpace}${markdownImagePath(imagePath)}${trailSpace}`
                setContent(before + insert + after)
                const newPos = start + insert.length
                requestAnimationFrame(() => {
                  el.focus()
                  el.setSelectionRange(newPos, newPos)
                })
              } else {
                setContent((prev) => (prev.trim() ? `${prev}\n${markdownImagePath(imagePath)}` : markdownImagePath(imagePath)))
                requestAnimationFrame(() => {
                  bodyRef.current?.focus()
                })
              }
              toastOk('已保存截图并粘贴路径')
            }).catch(() => undefined)
          }}
          onKeyDown={(event) => {
            if (event.ctrlKey && !event.altKey && event.key.toLowerCase() === 's') {
              event.preventDefault()
              event.stopPropagation()
              if (!event.nativeEvent.isComposing) void save()
            }
          }}
        >
          {/* 高度由 CSS 按内容算（.note-textarea 的 field-sizing），所以不设 rows */}
          <textarea
            className="note-textarea"
            ref={bodyRef}
            disabled={busy}
            value={content}
            placeholder="正文"
            onChange={(e) => setContent(e.target.value)}
          />
        </div>
      ) : open ? (
        <div className="note-body note-body-md" role="button" tabIndex={0} title="点击编辑正文"
          onMouseDown={noteBodyPress}
          onClick={noteBodyClick}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            focusBody.current = true
            setEditing(true)
          }}>
          {note.content ? (
            <MarkdownView text={note.content} softBreaks inlineImages resolveImage={resolveImage} zoomable />
          ) : (
            '点击编辑正文'
          )}
        </div>
      ) : null}

      {note.kind === 'remark' && (open || editing) ? <NoteRemarkLink note={note} /> : null}

      {confirmRemove ? (
        <ConfirmDialog
          title="删除便签"
          confirmText="删除"
          onCancel={() => setConfirmRemove(false)}
          onConfirm={() => {
            setConfirmRemove(false)
            onRemove()
          }}
        >
          将删除「{noteTitle(note)}」这条便签，不可撤销。
        </ConfirmDialog>
      ) : null}
      {confirmEmpty ? (
        <ConfirmDialog
          title="便签内容已清空"
          confirmText="保存"
          cancelText="不保存"
          confirmVariant="primary"
          onCancel={cancel}
          onConfirm={() => {
            setConfirmEmpty(false)
            void autoSave()
          }}
        >
          正文已清空。保存会留下一条空便签；不保存将恢复原来的正文并退出编辑。
        </ConfirmDialog>
      ) : null}
    </div>
  )
}

/**
 * 备注便签关联的产出文档：一行展示产物名，点开用系统程序打开（网址走浏览器），
 * 文件类再给一个「在资源管理器中定位」。路径都由主进程按便签 id 取，渲染层不自拼。
 */
function NoteRemarkLink({ note }: { note: Note }): JSX.Element | null {
  if (note.kind !== 'remark' || !note.remark) return null
  const target = note.remark
  const isUrl = target.media === 'url' || /^https?:\/\//i.test(target.path)
  const open = (reveal: boolean): void => {
    if (isUrl) {
      void window.clichilds.externalOpen(target.path).catch((error: unknown) => toastFail(ipcErrorText(error)))
      return
    }
    void window.clichilds
      .notesOpenFile({ noteId: note.id, reveal })
      .catch((error: unknown) => toastFail(ipcErrorText(error)))
  }
  return (
    <div className="note-remark-link">
      <span className="note-remark-tag">{isUrl ? '关联网址' : '关联产出'}</span>
      <button type="button" className="note-remark-target" title={target.path} onClick={() => open(false)}>
        {target.label}
      </button>
      <span className="spacer" />
      {!isUrl ? (
        <button type="button" onClick={() => open(true)} title="在资源管理器中定位该文件">
          定位文件
        </button>
      ) : null}
    </div>
  )
}
