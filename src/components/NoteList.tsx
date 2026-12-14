import { useEffect, useState } from 'react'
import type { Note } from '@shared/types'
import { useHistory, useSessions } from '../store'
import { ipcErrorText } from '../notes'
import { showNoteSession } from '../noteSessionNavigation'
import { PHASE_LABEL } from '../display'
import { NoteItem } from './NoteItem'
import { toast, toastFail } from './ToastHost'

export const NOTE_DRAG_TYPE = 'application/x-myclis-note'

export function NoteList(props: {
  notes: Note[]
  /** 本列表所属工作目录；跨组拖动时作为目标目录，省略则取条目自身的 workDir */
  workDir?: string
  freshId?: string
  onSave: (id: string, patch: { title: string; content: string }) => Promise<void>
  onRemove: (id: string) => void
  onExecute?: (note: Note) => void
  /** 管理页批量选择；不传则保留浮窗原有布局 */
  checkedIds?: ReadonlySet<string>
  onToggleSelection?: (id: string) => void
  /** 管理页跨目录拖动：把其他分组的便签移到本组，beforeId 为落点条目 */
  onMoveToWorkDir?: (id: string, workDir: string, beforeId?: string) => void
  /** 卡片视图（便签管理页 3 列网格用）；不传保持原有行形态 */
  variant?: 'row' | 'card'
  /** 默认展开正文：管理页「列表模式」下让每条便签直接显示内容 */
  defaultOpen?: boolean
}): JSX.Element {
  const sessions = useSessions()
  const history = useHistory()
  const [over, setOver] = useState('')
  const [sorting, setSorting] = useState(false)
  // 拖到其它分组后取消（Esc 或拖到空白处松手）时本列表收不到 dragleave，统一在拖拽结束时清掉落点高亮
  useEffect(() => {
    const clear = (): void => setOver('')
    window.addEventListener('dragend', clear, true)
    window.addEventListener('drop', clear, true)
    return () => {
      window.removeEventListener('dragend', clear, true)
      window.removeEventListener('drop', clear, true)
    }
  }, [])
  return <>{props.notes.map((note) => {
    const link = note.execution
    const session = link ? sessions.find((item) => item.role === 'main' && (item.workspaceSessionId ?? item.id) === link.workspaceSessionId) : undefined
    const record = link ? history.find((item) => (item.workspaceSessionId ?? item.sessionId) === link.workspaceSessionId) : undefined
    const state = session ? session.runtime.approval ? '等待审批' : PHASE_LABEL[session.runtime.phase] : record ? '已结束' : '记录不可用'
    return <div key={note.id} className={`note-sort-row ${props.variant === 'card' ? 'card' : ''} ${over === note.id ? 'drop-target' : ''}`}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(NOTE_DRAG_TYPE)) return
        event.preventDefault(); event.stopPropagation()
        event.dataTransfer.dropEffect = 'move'
        setOver(note.id)
      }}
      onDragLeave={() => setOver('')}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes(NOTE_DRAG_TYPE)) return
        event.preventDefault(); event.stopPropagation(); setOver('')
        const id = event.dataTransfer.getData(NOTE_DRAG_TYPE)
        if (!id || id === note.id || sorting) return
        const from = props.notes.findIndex((item) => item.id === id)
        // 来自其它工作目录的便签：本组没有它，交给管理页做跨组移动
        if (from < 0) {
          props.onMoveToWorkDir?.(id, props.workDir ?? note.workDir, note.id)
          return
        }
        const ids = props.notes.map((item) => item.id)
        const to = ids.indexOf(note.id)
        ids.splice(from, 1); ids.splice(to, 0, id)
        setSorting(true)
        void window.clichilds.notesReorder({ workDir: note.workDir, ids })
          .catch((error: unknown) => toastFail(ipcErrorText(error))).finally(() => setSorting(false))
      }}>
      <NoteItem note={note} autoEdit={props.freshId === note.id} variant={props.variant} defaultOpen={props.defaultOpen}
        leading={<>
          {props.checkedIds && props.onToggleSelection && <input type="checkbox" className="note-select"
            aria-label={`选择便签：${note.title}`} title={note.kind !== 'remark' ? '选择便签' : '备注类便签不可直接执行'}
            checked={note.kind !== 'remark' && props.checkedIds.has(note.id)} disabled={note.kind === 'remark'}
            onClick={(event) => event.stopPropagation()}
            onChange={() => { if (note.kind !== 'remark') props.onToggleSelection?.(note.id) }} />}
          <button type="button" className="note-drag"
            title={props.onMoveToWorkDir ? '拖动排序，或拖到其它工作目录分组归类' : '拖动排序'}
            aria-label={props.onMoveToWorkDir ? '拖动排序或移到其它工作目录' : '拖动排序'} draggable={!sorting}
            onDragStart={(event) => { event.dataTransfer.setData(NOTE_DRAG_TYPE, note.id); event.dataTransfer.effectAllowed = 'move' }}
            onDragEnd={() => setOver('')}>
            <svg width="12" height="16" viewBox="0 0 12 16" aria-hidden="true"><path d="M4 3v1m4-1v1M4 7v1m4-1v1M4 11v1m4-1v1" stroke="currentColor" strokeWidth="2" /></svg>
          </button>
        </>}
        onSave={(patch) => props.onSave(note.id, patch)} onRemove={() => props.onRemove(note.id)}
        onExecute={props.onExecute ? () => props.onExecute?.(note) : undefined}
        trailing={link ? <button type="button" className="note-execution" title={session ? '定位进行中的任务' : record ? '定位历史会话并查看对话' : '关联会话已删除，可重新点击执行'}
          onClick={() => {
            if (!session && !record) { toast('关联会话已删除，可重新点击执行'); return }
            showNoteSession(link.workspaceSessionId)
          }}>{session?.profileLabel ?? record?.profileLabel ?? link.cli} · {state}</button> : undefined} />
    </div>
  })}</>
}
