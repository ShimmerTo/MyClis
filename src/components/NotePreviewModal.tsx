import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Note } from '@shared/types'
import { MarkdownView } from './MarkdownView'
import { toastOk, toastFail } from './ToastHost'
import { ipcErrorText, isImagePath, noteStamp, noteStatusLabel } from '../notes'

/** 弹窗只认 Esc：捕获阶段截断，避免同一次按键把底下的启动页浮层一起关掉 */
function useEscClose(onClose: () => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // 正文里的图片放大层自己处理 Esc：让它先收起来，别一次把整个弹窗关掉
      if (document.querySelector('.md-image-zoom')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])
}

/** 便签预览：Markdown（含图片）完整渲染，并提供编辑 / 复制两条常用操作 */
export function NotePreviewModal(props: {
  note: Note
  onClose: () => void
  /** 编辑 = 打开独立便签窗口，保存后原地更新这条便签 */
  onEdit: () => void
}): JSX.Element {
  const { note, onClose } = props
  useEscClose(onClose)
  const resolveImage = useMemo(
    () => (src: string) => window.clichilds.notesInlineImage({ src, workDir: note.workDir }).then((result) => result.dataUrl),
    [note.workDir]
  )
  const copy = (): void => {
    void navigator.clipboard
      .writeText(note.content)
      .then(() => toastOk('已复制这条便签的内容'))
      .catch(() => toastFail('复制失败'))
  }
  return createPortal(
    <div className="picker-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="picker-panel note-preview-modal" role="dialog" aria-modal="true" aria-label="便签预览">
        <div className="picker-head">
          <h2>{note.title || '未命名便签'}</h2>
          <span className="spacer" />
          <button type="button" onClick={onClose} aria-label="关闭">✕</button>
        </div>
        <div className="note-preview-meta">
          <span className={`note-status ${note.status}`}>{noteStatusLabel(note.status)}</span>
          <span className="hint">添加于 {noteStamp(note.createdAt)}</span>
        </div>
        <div className="note-preview-body">
          {note.content.trim()
            ? <MarkdownView text={note.content} softBreaks inlineImages resolveImage={resolveImage} zoomable />
            : <span className="hint">（空便签）</span>}
        </div>
        <div className="picker-foot">
          <button type="button" onClick={copy}>复制内容</button>
          <span className="spacer" />
          <button type="button" onClick={onClose}>关闭</button>
          <button type="button" className="primary" onClick={props.onEdit}>编辑</button>
        </div>
      </div>
    </div>,
    document.body
  )
}

/** 附件预览：图片直接出大图，其它文件给出完整路径并支持复制 */
export function AttachmentPreviewModal(props: {
  path: string
  workDir: string
  onClose: () => void
}): JSX.Element {
  const { path, workDir, onClose } = props
  useEscClose(onClose)
  const image = isImagePath(path)
  const [url, setUrl] = useState<string | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!image) return
    let alive = true
    window.clichilds
      .notesInlineImage({ src: path, workDir })
      // 读不到图片时主进程是正常返回 reason，不会 reject：必须在这里判空，否则永远停在「正在读取」
      .then((result) => {
        if (!alive) return
        if (result.dataUrl) setUrl(result.dataUrl)
        else setFailed(true)
      })
      .catch(() => { if (alive) setFailed(true) })
    return () => { alive = false }
  }, [image, path, workDir])
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path
  const copyPath = (): void => {
    void navigator.clipboard
      .writeText(path)
      .then(() => toastOk('已复制文件路径'))
      .catch(() => toastFail('复制失败'))
  }
  return createPortal(
    <div className="picker-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="picker-panel attach-preview-modal" role="dialog" aria-modal="true" aria-label="附件预览">
        <div className="picker-head">
          <h2 title={path}>{name}</h2>
          <span className="spacer" />
          <button type="button" onClick={onClose} aria-label="关闭">✕</button>
        </div>
        <div className="attach-preview-body">
          {image ? (
            url
              ? <img src={url} alt={name} />
              : <span className="hint">{failed ? '无法读取这张图片' : '正在读取图片…'}</span>
          ) : (
            <div className="attach-preview-file">
              <div className="attach-preview-file-name">{name}</div>
              <div className="attach-preview-file-path" title={path}>{path}</div>
              <span className="hint">执行时这条路径会随便签一起交给 CLI</span>
            </div>
          )}
        </div>
        <div className="picker-foot">
          <button type="button" onClick={copyPath}>复制路径</button>
          <span className="spacer" />
          <button type="button" className="primary" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>,
    document.body
  )
}
