import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DEFAULT_NOTES_DIR, NOTE_STATUSES } from '@shared/types'
import type { CliId, Note, NoteStatus } from '@shared/types'
import { AppShell, Chips } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { NewTabModal } from '../components/NewTabModal'
import { NoteList, NOTE_DRAG_TYPE } from '../components/NoteList'
import { IconRun } from '../components/NoteItem'
import { toast, toastOk, toastFail } from '../components/ToastHost'
import {
  buildNotesCopyText, dirBase, dirKey, ipcErrorText, noteStatusLabel, notesForDir,
  readDirOrder, readNotesActiveDir, readStatusFilters, rememberDirOrder, rememberNotesActiveDir,
  rememberStatusFilters, sameDir, sortDirsByOrder,
  statusFilterOf, useNotesShowDone, withStatusFilter
} from '../notes'
import type { NoteStatusFilterMap } from '../notes'
import { useNoteIntake } from '../noteIntake'
import { useNotes, useSettings } from '../store'

interface PendingClear { workDir?: string; count: number; label: string }

/** 目录分组之间互相拖动用的拖拽类型：与便签条目的 NOTE_DRAG_TYPE 分开，两种拖动互不误判 */
const DIR_DRAG_TYPE = 'application/x-myclis-note-dir'

function ActionIcon({ kind }: { kind: 'copy' | 'add' | 'run' | 'clear' }): JSX.Element {
  // 「执行」这一枚与便签条目上的执行按钮共用同一份图形，两处永远长一样
  if (kind === 'run') return <IconRun />
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
    {kind === 'copy' ? <><rect x="5" y="5" width="8" height="9" rx="1" /><path d="M10 5V2H2v9h3" /></> :
      kind === 'add' ? <path d="M8 2v12M2 8h12" /> :
        <><path d="M2 4h12M6 4V2h4v2M4 4l1 10h6l1-10M7 6v6M9 6v6" /></>}
  </svg>
}

function NoteActions(props: { create: () => void; copy: () => void; execute: () => void; clear: () => void }): JSX.Element {
  return <span className="notes-group-actions">
    <button type="button" className="note-act" title="复制所有" aria-label="复制所有" onClick={props.copy}><ActionIcon kind="copy" /></button>
    <button type="button" className="note-act" title="新建便签" aria-label="新建便签" onClick={props.create}><ActionIcon kind="add" /></button>
    <button type="button" className="note-act" title="执行本目录未处理便签" aria-label="执行本目录未处理便签" onClick={props.execute}><ActionIcon kind="run" /></button>
    <button type="button" className="note-act danger" title="清除便签" aria-label="清除便签" onClick={props.clear}><ActionIcon kind="clear" /></button>
  </span>
}

/**
 * 卡片右上角的状态筛选：按钮显示当前勾了几档，点开是浮层里的复选框。
 * 浮层 portal 到 body —— 卡片自身 overflow: hidden，内联浮层会被裁掉。
 * 勾选即生效且不收起浮层：多选是一次勾好几个状态的操作，勾选后立刻躲开会逼着反复点开。
 */
/** 浮层的宽度底限：按按钮左缘对齐时，先扣掉它，免得浮层探出窗口右边 */
const STATUS_MENU_W = 160

function StatusFilter(props: { filter: NoteStatus[]; onToggle: (status: NoteStatus) => void }): JSX.Element {
  const [pop, setPop] = useState<{ left: number; top: number } | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!pop) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setPop(null)
    }
    const onDown = (event: MouseEvent): void => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (trigger.current?.contains(target) || target.closest('.notes-status-menu')) return
      setPop(null)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [pop])
  return <>
    <button ref={trigger} type="button" className="notes-status-btn" aria-haspopup="true" aria-expanded={pop !== null}
      title="勾选这个目录要显示的便签状态"
      onClick={() => {
        if (pop) { setPop(null); return }
        const box = trigger.current?.getBoundingClientRect()
        if (!box) return
        // 按按钮左缘往下排：早先按右缘对齐（right: 窗口宽 - 按钮右边缘），浮层比按钮宽出那一段
        // 全部挤到按钮左边，看着像整块偏移出去；贴右摆放的场景左对齐才落在它下面
        setPop({ left: Math.max(8, Math.min(box.left, window.innerWidth - STATUS_MENU_W - 8)), top: box.bottom + 4 })
      }}>
      状态 {props.filter.length}/{NOTE_STATUSES.length}
      <span className="notes-status-caret">▾</span>
    </button>
    {pop && createPortal(
      <div className="notes-menu notes-status-menu" role="group" aria-label="按状态筛选"
        style={{ left: pop.left, top: pop.top }}>
        {NOTE_STATUSES.map((status) => {
          const on = props.filter.includes(status)
          return <label key={status} className={`notes-status-row ${status}${on ? ' on' : ''}`}>
            <input type="checkbox" checked={on} onChange={() => props.onToggle(status)} />
            <span>{noteStatusLabel(status)}</span>
          </label>
        })}
      </div>, document.body)}
  </>
}

function NoteGroup(props: {
  dir: string; items: Note[]; all: Note[]; freshId: string
  create: () => void; copy: () => void; clear: () => void
  /** 整组批量执行：把本组当前可见的未处理便签一起送去选 CLI */
  executeGroup: () => void
  save: (id: string, patch: { title: string; content: string }) => Promise<void>
  execute: (note: Note) => void
  checkedIds: ReadonlySet<string>; onToggleSelection: (id: string) => void
  /** 这个分组当前选中的状态（多选）；没选任何状态 = 一条都不显示 */
  filter: NoteStatus[]; onToggleStatus: (status: NoteStatus) => void
  /** 把 from 这个目录插到本组所在的位置上 */
  onMoveDir: (from: string, to: string) => void
  /** 把其他分组的便签拖进本组 */
  onMoveNote: (id: string, workDir: string, beforeId?: string) => void
}): JSX.Element {
  const intake = useNoteIntake(props.dir)
  const [dragOver, setDragOver] = useState(false)
  // 跨组拖拽在目标分组外结束时不会触发本组 dragleave，拖拽结束后统一收掉整组高亮
  useEffect(() => {
    const clear = (): void => setDragOver(false)
    window.addEventListener('dragend', clear, true)
    window.addEventListener('drop', clear, true)
    return () => {
      window.removeEventListener('dragend', clear, true)
      window.removeEventListener('drop', clear, true)
    }
  }, [])
  const pathHint = sameDir(props.dir, DEFAULT_NOTES_DIR) ? '存储于全局数据目录' : props.dir
  return <section className={`notes-group ${intake.dragging ? 'dragging' : ''} ${dragOver ? 'dir-drop' : ''}`} tabIndex={0}
    onDragOver={(event) => {
      if (event.dataTransfer.types.includes(DIR_DRAG_TYPE)) {
        event.preventDefault(); event.stopPropagation()
        event.dataTransfer.dropEffect = 'move'
        setDragOver(true)
        return
      }
      if (event.dataTransfer.types.includes(NOTE_DRAG_TYPE)) {
        // 落到分组空白处 = 移到本目录顶部；行内落点由 NoteList 自己处理并阻止冒泡
        event.preventDefault(); event.stopPropagation()
        event.dataTransfer.dropEffect = 'move'
        setDragOver(true)
        return
      }
      intake.onDragOver(event)
    }}
    onDragLeave={(event) => {
      // 与 intake.onDragLeave 同口径：只在真正离开整组时收掉高亮，组内子元素之间移动不算
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
      setDragOver(false)
      intake.onDragLeave(event)
    }}
    onDrop={(event) => {
      event.preventDefault(); event.stopPropagation()
      if (event.dataTransfer.types.includes(DIR_DRAG_TYPE)) {
        setDragOver(false)
        const from = event.dataTransfer.getData(DIR_DRAG_TYPE)
        if (from.trim()) props.onMoveDir(from, props.dir)
        return
      }
      if (event.dataTransfer.types.includes(NOTE_DRAG_TYPE)) {
        setDragOver(false)
        const id = event.dataTransfer.getData(NOTE_DRAG_TYPE)
        if (id.trim()) props.onMoveNote(id, props.dir)
        return
      }
      intake.onDrop(event)
    }}
    onPaste={intake.onPaste}>
    <div className="notes-group-head">
      <button type="button" className="notes-group-drag" title="拖动调整目录顺序" aria-label="拖动调整目录顺序"
        draggable onDragStart={(event) => {
          event.dataTransfer.setData(DIR_DRAG_TYPE, props.dir)
          event.dataTransfer.effectAllowed = 'move'
        }} onDragEnd={() => setDragOver(false)}>
        <svg width="12" height="16" viewBox="0 0 12 16" aria-hidden="true"><path d="M4 3v1m4-1v1M4 7v1m4-1v1M4 11v1m4-1v1" stroke="currentColor" strokeWidth="2" /></svg>
      </button>
      <h2 title={pathHint}>{dirBase(props.dir)}</h2>
      <span className="hint notes-group-path" title={pathHint}>{pathHint}</span>
      {/* 行尾这一组整体贴右：表头挤到换行时它仍是完整的一块靠在右边，不会散落到左端 */}
      <span className="notes-group-tail">
        <span className="hint">{props.items.length}/{props.all.length} 条</span>
        <StatusFilter filter={props.filter} onToggle={props.onToggleStatus} />
        <NoteActions create={props.create} copy={props.copy} execute={props.executeGroup} clear={props.clear} />
      </span>
    </div>
    {props.items.length === 0 ? <p className="hint notes-group-empty">{props.all.length ? '没有符合筛选条件的便签 —— 右上角「状态」里至少勾一个状态' : '暂无便签，可新建或将文件拖入此区域'}</p> :
      <NoteList notes={props.items} workDir={props.dir} freshId={props.freshId} onSave={props.save} onExecute={props.execute}
        checkedIds={props.checkedIds} onToggleSelection={props.onToggleSelection}
        onMoveToWorkDir={props.onMoveNote}
        onRemove={(id) => void window.clichilds.notesRemove(id).then(() => toastOk('已删除便签')).catch((error: unknown) => toastFail(ipcErrorText(error)))} />}
  </section>
}

export default function NotesPage({
  onNav,
  onOpenSession
}: {
  onNav: (v: View) => void
  onOpenSession?: (payload: { sessionId: string; workDir: string; cli: CliId; profileId: string }) => void
}): JSX.Element {
  const { cfg, clis } = useSettings()
  const notes = useNotes()
  const [query, setQuery] = useState('')
  const [showDone, setShowDone] = useNotesShowDone()
  /** 各目录分组的状态筛选：目录 -> 选中状态，改一次就落 localStorage，下次进页按它来 */
  const [filters, setFilters] = useState<NoteStatusFilterMap>(readStatusFilters)
  const [pending, setPending] = useState<PendingClear | null>(null)
  const [freshId, setFreshId] = useState('')
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [execute, setExecute] = useState<string[] | null>(null)
  /** 目录分组的排列顺序（拖出来的），只影响这一页的展示 */
  const [dirOrder, setDirOrder] = useState<string[]>(readDirOrder)
  const groups = useMemo(() => {
    const dirs = [DEFAULT_NOTES_DIR]
    for (const dir of [...(cfg?.workDirs ?? []), ...notes.map((note) => note.workDir)]) {
      if (dir.trim() && !dirs.some((item) => sameDir(item, dir))) dirs.push(dir)
    }
    const q = query.trim().toLowerCase()
    // 排序只作用于「本页怎么摆」：工作目录清单本身的顺序不受影响
    return sortDirsByOrder(dirs, dirOrder).map((dir) => {
      const all = notesForDir(notes, dir)
      // 分组自己的状态筛选是唯一口径（原先的「显示已完成」已经并入这里的「已完成」一项）
      const filter = statusFilterOf(filters, dir, showDone)
      return { dir, all, filter, items: all.filter((note) => note.id === freshId || (filter.includes(note.status) &&
        (!q || `${note.title} ${note.content}`.toLowerCase().includes(q)))) }
    })
  }, [cfg?.workDirs, notes, query, showDone, freshId, filters, dirOrder])
  /** 顶部按「分组」切换：全部 / 各分组 / 未分组；存的是分组 id，分组被删后自动落回全部 */
  const noteGroups = cfg?.workDirGroups ?? []
  const [activeGroupKey, setActiveGroupKey] = useState<string | null>(readNotesActiveDir)
  const groupOfDir = useMemo(() => {
    const map = new Map<string, string>()
    for (const group of noteGroups) for (const dir of group.dirs) map.set(dirKey(dir), group.id)
    return map
  }, [noteGroups])
  const groupKey = activeGroupKey !== null && (
    activeGroupKey === 'ungrouped'
      ? groups.some((group) => !groupOfDir.has(dirKey(group.dir)))
      : noteGroups.some((group) => group.id === activeGroupKey)
  )
    ? activeGroupKey
    : null
  const membersOf = (dirs: string[]): typeof groups =>
    groups.filter((group) => dirs.some((dir) => sameDir(dir, group.dir)))
  const visibleGroups = useMemo(() => {
    if (groupKey === null) return groups
    if (groupKey === 'ungrouped') return groups.filter((group) => !groupOfDir.has(dirKey(group.dir)))
    const group = noteGroups.find((item) => item.id === groupKey)
    return group ? membersOf(group.dirs) : groups
  }, [groupKey, groups, groupOfDir, noteGroups])
  const chooseGroup = (key: string | null): void => {
    setActiveGroupKey(key)
    rememberNotesActiveDir(key)
  }
  const workDirs = groups.map((group) => group.dir).filter((dir) => !sameDir(dir, DEFAULT_NOTES_DIR))
  // 备注类便签是产出的附属说明，不参与「发送 CLI」批量执行；
  // 只统计当前分组可见的便签，切换目录后不会把隐藏分组的勾选带进执行列表
  const visibleExecutableNotes = useMemo(
    () => visibleGroups.flatMap((group) => group.items.filter((note) => note.kind !== 'remark')),
    [visibleGroups]
  )
  const visibleExecutableIds = useMemo(() => new Set(visibleExecutableNotes.map((note) => note.id)), [visibleExecutableNotes])
  const checkedIds = useMemo(() => new Set([...selected].filter((id) => visibleExecutableIds.has(id))), [selected, visibleExecutableIds])
  // 执行便签的默认目录按 id 从全量便签反查：这条便签即使被状态筛选隐藏，
  // 也要用它的归属目录，而不是回落到配置里上次的启动目录
  const firstExecuteNote = notes.find((note) => note.id === execute?.[0])

  // 视图变化立即收窄有效选择，并移除旧 ID，避免取消筛选后隐式恢复勾选。
  useEffect(() => {
    setSelected((old) => {
      const next = new Set([...old].filter((id) => visibleExecutableIds.has(id)))
      return next.size === old.size ? old : next
    })
  }, [visibleExecutableIds])

  const toggleSelection = (id: string): void => {
    if (!visibleExecutableIds.has(id)) return
    setSelected((old) => {
      const next = new Set(old)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  /** 勾/取消某个分组的一个状态：立刻落到 localStorage，下次进页就是这个组合 */
  const toggleStatus = (dir: string, status: NoteStatus): void => {
    setFilters((old) => {
      const current = statusFilterOf(old, dir, showDone)
      const next = withStatusFilter(
        old,
        dir,
        current.includes(status)
          ? current.filter((item) => item !== status)
          : [...current, status]
      )
      rememberStatusFilters(next)
      return next
    })
  }
  /**
   * 页顶「显示已完成」与浮窗共用同一个开关：在便签页里它等于给所有分组勾上 / 去掉「已完成」，
   * 两边不各记一套，否则会出现「这里勾了那里没变」。
   */
  const changeShowDone = (value: boolean): void => {
    setShowDone(value)
    setFilters((old) => {
      let next: NoteStatusFilterMap = { ...old }
      for (const group of groups) {
        const current = statusFilterOf(old, group.dir, showDone)
        next = withStatusFilter(
          next,
          group.dir,
          value
            ? (current.includes('done') ? current : [...current, 'done'])
            : current.filter((item) => item !== 'done')
        )
      }
      rememberStatusFilters(next)
      return next
    })
  }
  const executeNote = (note: Note): void => {
    if (note.kind === 'remark') return
    setExecute([note.id])
  }
  /** 便签拖到其它目录：状态、执行关联与创建时间由主进程原样保留 */
  const moveNote = (id: string, workDir: string, beforeId?: string): void => {
    void window.clichilds.notesMove({ id, workDir, beforeId })
      .catch((error: unknown) => toastFail(ipcErrorText(error)))
  }
  /**
   * 拖动便签时的边缘自动滚动。列表自身就是滚动容器（.notes-page），window 滚动不生效；
   * 便签行与分组都会阻止 dragover 冒泡，所以用捕获阶段监听 window，按指针到容器上下边缘的距离
   * 算速度，再用 requestAnimationFrame 持续滚。组内滚动一旦开始，即使指针暂时停住也能继续。
   */
  const pageRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const speed = { value: 0 }
    let raf = 0
    const stop = (): void => {
      speed.value = 0
      if (raf) cancelAnimationFrame(raf)
      raf = 0
    }
    const step = (): void => {
      const el = pageRef.current
      if (!el || !speed.value) {
        raf = 0
        return
      }
      el.scrollTop += speed.value
      raf = requestAnimationFrame(step)
    }
    const onDragOver = (event: DragEvent): void => {
      const el = pageRef.current
      if (!el || !event.dataTransfer?.types.includes(NOTE_DRAG_TYPE)) {
        stop()
        return
      }
      const rect = el.getBoundingClientRect()
      const edge = Math.min(110, rect.height * 0.3)
      let next = 0
      if (event.clientY < rect.top + edge) {
        next = -Math.ceil((rect.top + edge - event.clientY) / 5)
      } else if (event.clientY > rect.bottom - edge) {
        next = Math.ceil((event.clientY - (rect.bottom - edge)) / 5)
      }
      speed.value = Math.max(-24, Math.min(24, next))
      if (speed.value && !raf) raf = requestAnimationFrame(step)
      else if (!speed.value) stop()
    }
    const onEnd = (): void => stop()
    window.addEventListener('dragover', onDragOver, true)
    window.addEventListener('dragend', onEnd, true)
    window.addEventListener('drop', onEnd, true)
    return () => {
      window.removeEventListener('dragover', onDragOver, true)
      window.removeEventListener('dragend', onEnd, true)
      window.removeEventListener('drop', onEnd, true)
      stop()
    }
  }, [])
  /** 拖动分组：把 from 挪到 to 所在的位次，整页的目录顺序一起落 localStorage */
  const moveDir = (from: string, to: string): void => {
    if (sameDir(from, to)) return
    const current = groups.map((group) => group.dir)
    const fromIndex = current.findIndex((dir) => sameDir(dir, from))
    const toIndex = current.findIndex((dir) => sameDir(dir, to))
    if (fromIndex < 0 || toIndex < 0) return
    const next = [...current]
    next.splice(fromIndex, 1)
    next.splice(toIndex, 0, from)
    rememberDirOrder(next)
    setDirOrder(next)
  }
  /** 分组的「执行」按钮：本组有勾选就只发勾选项，没有勾选才发整组；备注类不投给 CLI */
  const executeGroup = (items: Note[]): void => {
    const executable = items.filter((note) => note.kind !== 'remark')
    const checked = executable.filter((note) => checkedIds.has(note.id))
    const ids = (checked.length ? checked : executable).map((note) => note.id)
    if (!ids.length) { toast('该目录没有可执行的便签'); return }
    setExecute(ids)
  }
  const save = async (id: string, patch: { title: string; content: string }): Promise<void> => {
    await window.clichilds.notesUpdate({ id, ...patch })
    setFreshId('')
  }
  const create = (workDir = DEFAULT_NOTES_DIR): void => {
    void window.clichilds.notesAdd({ workDir, kind: 'text', content: '' })
      .then((note) => setFreshId(note.id)).catch((error: unknown) => toastFail(ipcErrorText(error)))
  }
  const copy = (items: Note[]): void => {
    if (!items.length) { toast('没有可复制的便签'); return }
    void navigator.clipboard.writeText(buildNotesCopyText(items))
      .then(() => toastOk(`已复制 ${items.length} 条便签`)).catch(() => toastFail('复制失败'))
  }
  const clear = (items: Note[], workDir?: string): void => {
    if (!items.length) { toast('没有可清除的便签'); return }
    setPending({ workDir, count: items.length, label: workDir ? dirBase(workDir) : '全部工作目录' })
  }

  return <AppShell view="notes" onNav={onNav} title="便签" desc="记录与管理任务便签；支持按工作目录分组、拖动便签跨目录归类与一键发送 CLI 执行"
    titleAction={
      <button type="button" className="shell-title-action" title="打开便签窗口" aria-label="打开便签窗口"
        onClick={() => { void window.clichilds.openNoteWindow().catch((error: unknown) => toastFail(ipcErrorText(error))) }}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.1"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 2h7l3 3v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z" />
          <path d="M10 2v3h3" />
          <path d="M8 7v4M6 9h4" />
        </svg>
      </button>
    }
    chips={<Chips items={[{ text: `便签 ${notes.length}`, ok: notes.length > 0 }, { text: `目录 ${groups.length}`, ok: groups.length > 0 }]} />}>
    <div className="notes-page" ref={pageRef}>
      <div className="dir-group-tabs notes-dir-tabs" role="tablist" aria-label="按分组切换便签">
        <button
          type="button"
          role="tab"
          aria-selected={groupKey === null}
          className={`dir-group-tab${groupKey === null ? ' on' : ''}`}
          onClick={() => chooseGroup(null)}
        >
          全部<span className="dir-group-count">{notes.length}</span>
        </button>
        {noteGroups.map((group) => {
          const members = membersOf(group.dirs)
          return (
            <button
              key={group.id}
              type="button"
              role="tab"
              title={members.map((item) => item.dir).join('、') || '该分组还没有工作目录'}
              aria-selected={groupKey === group.id}
              className={`dir-group-tab${groupKey === group.id ? ' on' : ''}`}
              onClick={() => chooseGroup(group.id)}
            >
              {group.name}<span className="dir-group-count">{members.reduce((sum, item) => sum + item.all.length, 0)}</span>
            </button>
          )
        })}
        {(() => {
          const ungrouped = groups.filter((group) => !groupOfDir.has(dirKey(group.dir)))
          if (ungrouped.length === 0) return null
          return (
            <button
              type="button"
              role="tab"
              title={ungrouped.map((item) => item.dir).join('、')}
              aria-selected={groupKey === 'ungrouped'}
              className={`dir-group-tab${groupKey === 'ungrouped' ? ' on' : ''}`}
              onClick={() => chooseGroup('ungrouped')}
            >
              未分组<span className="dir-group-count">{ungrouped.reduce((sum, item) => sum + item.all.length, 0)}</span>
            </button>
          )
        })()}
      </div>
      <div className="notes-toolbar">
        <input className="note-input notes-search" value={query} placeholder="搜索标题或内容" onChange={(event) => setQuery(event.target.value)} />
        <button type="button" disabled={checkedIds.size === 0} onClick={() => setSelected(new Set())}>取消选择</button>
        <button type="button" className="primary" disabled={checkedIds.size === 0 || !cfg}
          onClick={() => setExecute(visibleExecutableNotes.filter((note) => checkedIds.has(note.id)).map((note) => note.id))}>已选 {checkedIds.size} 条 · 发送 CLI</button>
      </div>
      {pending && <ConfirmDialog title="清除便签" confirmText="确认清除" onCancel={() => setPending(null)} onConfirm={() => {
        void window.clichilds.notesClear(pending.workDir ? { workDir: pending.workDir } : undefined).then(() => {
          setPending(null); toastOk('已清除便签，原内容已备份')
        }).catch((error: unknown) => toastFail(ipcErrorText(error)))
      }}>将清除 {pending.label} 下全部 {pending.count} 条便签（包含隐藏项），原内容备份为 notes.json.bak。</ConfirmDialog>}
      {visibleGroups.map((group) =>
        <NoteGroup key={group.dir} {...group} freshId={freshId} create={() => create(group.dir)}
          checkedIds={checkedIds} onToggleSelection={toggleSelection}
          filter={group.filter} onToggleStatus={(status) => toggleStatus(group.dir, status)}
          onMoveDir={moveDir} onMoveNote={moveNote}
          copy={() => copy(group.all)} clear={() => clear(group.all, group.dir)} save={save} execute={executeNote}
          executeGroup={() => executeGroup(group.items)} />)}
    </div>
    {execute && cfg && <NewTabModal title="执行便签" submitLabel="启动" workDirs={workDirs}
      hint="将所选便签合并为一条任务，在选定工作目录运行；便签保留原归属"
      profiles={cfg.cliConfigs} clis={clis}
      defaultWorkDir={firstExecuteNote && !sameDir(firstExecuteNote.workDir, DEFAULT_NOTES_DIR) ? firstExecuteNote.workDir : ''}
      defaultProfileId={firstExecuteNote?.execution?.profileId ?? cfg.launch.mainCliId}
      notes={visibleExecutableNotes} allowNotes allowCrossDirNotes initialNoteIds={execute}
      allowOrchestration
      onClose={() => setExecute(null)} onStart={async (workDir, profileId, cli, initialPrompt, noteIds, flowId, teamId, flowTask) => {
        if (!noteIds?.length || noteIds.some((id) => !execute.includes(id) || !visibleExecutableIds.has(id))) {
          throw new Error('所选便签已变化，请重新选择')
        }
        if (!workDirs.some((dir) => sameDir(dir, workDir))) throw new Error('请选择真实工作目录')
        const targetCli = cfg.cliConfigs.find((p) => p.id === profileId)?.cli ?? cli
        const { sessionId } = await window.clichilds.sessionStart({
          workDir, profileId, initialPrompt, flowTask, noteIds, allowCrossDirNotes: true, flowId, teamId
        })
        setSelected(new Set())
        setExecute(null)
        toastOk('CLI 已启动')
        onOpenSession?.({ sessionId, workDir, cli: targetCli, profileId })
      }} />}
  </AppShell>
}
