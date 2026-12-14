import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DEFAULT_NOTES_DIR, NOTE_STATUSES } from '@shared/types'
import type { Note, NoteStatus, WorkDirGroup } from '@shared/types'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { NoteList, NOTE_DRAG_TYPE } from '../components/NoteList'
import { IconRun } from '../components/NoteItem'
import { toast, toastOk, toastFail } from '../components/ToastHost'
import type { LaunchPrefill } from '../launchPrefill'
import {
  buildNotesCopyText, dirBase, dirKey, ipcErrorText, noteStatusLabel, notesForDir,
  readDirOrder, readNotesActiveDir, readStatusFilters, rememberDirOrder, rememberNotesActiveDir,
  rememberStatusFilters, sameDir, sortDirsByOrder,
  statusFilterOf, useNotesShowDone, withStatusFilter
} from '../notes'
import type { NoteStatusFilterMap } from '../notes'
import { useNoteIntake } from '../noteIntake'
import { saveConfig, useNotes, useSettings } from '../store'

interface PendingClear { workDir?: string; count: number; label: string }

/** 目录分组之间互相拖动用的拖拽类型：与便签条目的 NOTE_DRAG_TYPE 分开，两种拖动互不误判 */
const DIR_DRAG_TYPE = 'application/x-myclis-note-dir'
/** 顶部固定页签的显示名：自定义分组不能改成这些名字，否则出现同名页签无法区分 */
const RESERVED_GROUP_NAMES = ['全部', '未分组']

/** 卡片网格 / 列表视图切换：只决定本页怎么摆，记在前端，不进配置 */
const VIEW_MODE_KEY = 'clichilds.notesViewMode'
type NoteViewMode = 'grid' | 'list'
function readViewMode(): NoteViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === 'list' ? 'list' : 'grid'
  } catch {
    return 'grid'
  }
}
function rememberViewMode(value: NoteViewMode): void {
  try {
    localStorage.setItem(VIEW_MODE_KEY, value)
  } catch {
    // 存不下就只在本次页面里生效，不影响功能
  }
}

/** 跨导航保留：搜索词、勾选集合与滚动位置（筛选 / 分组 / 视图本来就走 localStorage）。 */
const pageMemory: { query: string; selected: Set<string>; scrollTop: number } = {
  query: '',
  selected: new Set<string>(),
  scrollTop: 0
}

/** 左侧文件夹 tab 的选择：与视图模式同走 localStorage，重启后分组与文件夹都对得上 */
const ACTIVE_DIR_KEY = 'clichilds.notesActiveDir'
function readActiveDir(): string | null {
  try {
    return localStorage.getItem(ACTIVE_DIR_KEY)
  } catch {
    return null
  }
}
function rememberActiveDir(value: string | null): void {
  try {
    if (value) localStorage.setItem(ACTIVE_DIR_KEY, value)
    else localStorage.removeItem(ACTIVE_DIR_KEY)
  } catch {
    // 存不下就只影响下次进入的默认选中，不阻塞当前操作
  }
}

/** 工具条上的三枚小图标：细线网格，与页面其它图标同风格 */
function ToolbarIcon({ kind }: { kind: 'search' | 'grid' | 'list' }): JSX.Element {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
    {kind === 'search' ? <><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" /></> :
      kind === 'grid' ? <><rect x="2" y="2" width="5" height="5" rx="1" /><rect x="9" y="2" width="5" height="5" rx="1" /><rect x="2" y="9" width="5" height="5" rx="1" /><rect x="9" y="9" width="5" height="5" rx="1" /></> :
        <><path d="M2 4h12M2 8h12M2 12h12" /></>}
  </svg>
}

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
    <button type="button" className="note-act" title="把本目录未处理便签带到启动工作台" aria-label="把本目录未处理便签带到启动工作台" onClick={props.execute}><ActionIcon kind="run" /></button>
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
  /** 卡片网格 / 列表：只换排布与条目形态，拖拽与编辑逻辑不变 */
  viewMode: NoteViewMode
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
    {props.items.length === 0 ? (
      <div className="notes-empty oc-empty">
        <div className="notes-empty-icon" aria-hidden="true">
          <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 3h9l5 5v13H6z" /><path d="M15 3v5h5" /><path d="M9 12h8M9 16h5" />
          </svg>
        </div>
        <div className="notes-empty-title">{props.all.length ? '没有符合筛选条件的便签' : '这个目录下还没有便签'}</div>
        <div className="notes-empty-desc">
          {props.all.length
            ? '顶部状态胶囊里至少勾一个状态，或调整分组与搜索词；右上角「状态」浮层可单独微调本组。'
            : '把待办、结论或临时想法记成便签，之后可以一键交给 CLI 执行。'}
        </div>
        {props.all.length ? null : (
          <button type="button" className="notes-empty-btn" onClick={props.create}>
            <ActionIcon kind="add" />写第一张便签
          </button>
        )}
      </div>
    ) : (
      <div className={`notes-card-grid${props.viewMode === 'list' ? ' as-list' : ''}`}>
        <NoteList notes={props.items} workDir={props.dir} freshId={props.freshId} onSave={props.save} onExecute={props.execute}
          variant={props.viewMode === 'grid' ? 'card' : 'row'}
          defaultOpen={props.viewMode === 'list'}
          checkedIds={props.checkedIds} onToggleSelection={props.onToggleSelection}
          onMoveToWorkDir={props.onMoveNote}
          onRemove={(id) => void window.clichilds.notesRemove(id).then(() => toastOk('已删除便签')).catch((error: unknown) => toastFail(ipcErrorText(error)))} />
      </div>
    )}
  </section>
}

export default function NotesPage({
  onNav,
  onLaunchNotes
}: {
  onNav: (v: View) => void
  /** 把选中的便签带到新版启动工作台，由用户确认目录与 CLI 后再启动 */
  onLaunchNotes: (payload: LaunchPrefill) => void
}): JSX.Element {
  const { cfg } = useSettings()
  const notes = useNotes()
  const [query, setQuery] = useState(pageMemory.query)
  const [showDone, setShowDone] = useNotesShowDone()
  /** 各目录分组的状态筛选：目录 -> 选中状态，改一次就落 localStorage，下次进页按它来 */
  const [filters, setFilters] = useState<NoteStatusFilterMap>(readStatusFilters)
  const [pending, setPending] = useState<PendingClear | null>(null)
  const [freshId, setFreshId] = useState('')
  const [selected, setSelected] = useState<Set<string>>(() => new Set(pageMemory.selected))
  /** 目录分组的排列顺序（拖出来的），只影响这一页的展示 */
  const [dirOrder, setDirOrder] = useState<string[]>(readDirOrder)
  /** 卡片网格 / 列表：切换只换排布，勾选、拖拽、筛选口径都不变 */
  const [viewMode, setViewMode] = useState<NoteViewMode>(readViewMode)
  /** 左侧文件夹 tab：只决定本页显示分组里的哪个文件夹，null = 该分组全部文件夹 */
  const [activeDir, setActiveDir] = useState<string | null>(readActiveDir)
  /** 便签拖到左侧文件夹 tab 上时的高亮目标：文件夹 tab 也是一种「移到这个目录」的落点 */
  const [railDropDir, setRailDropDir] = useState<string | null>(null)
  // 拖拽在 tab 外结束（Esc 取消 / 松手在窗口外）不会触发 tab 自己的 dragleave，统一在全局收掉高亮
  useEffect(() => {
    const clear = (): void => setRailDropDir(null)
    window.addEventListener('dragend', clear, true)
    window.addEventListener('drop', clear, true)
    return () => {
      window.removeEventListener('dragend', clear, true)
      window.removeEventListener('drop', clear, true)
    }
  }, [])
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
  /**
   * 左侧文件夹 tab：分组内切到某个文件夹（null = 该分组全部）。
   * 分组换了以后旧选择可能不在名单里，一律按「全部」算，不额外写回状态。
   */
  const activeDirGroup = useMemo(
    () => (activeDir ? visibleGroups.find((group) => dirKey(group.dir) === activeDir) : undefined),
    [activeDir, visibleGroups]
  )
  const shownGroups = useMemo(
    () => (activeDirGroup ? [activeDirGroup] : visibleGroups),
    [activeDirGroup, visibleGroups]
  )
  const chooseDir = (dir: string | null): void => {
    const next = dir ? dirKey(dir) : null
    setActiveDir(next)
    rememberActiveDir(next)
    pageRef.current?.scrollTo({ top: 0 })
  }
  const chooseGroup = (key: string | null): void => {
    setActiveGroupKey(key)
    // 分组切换后文件夹 tab 回到「全部」：旧分组里的文件夹不在新名单里
    setActiveDir(null)
    rememberActiveDir(null)
    rememberNotesActiveDir(key)
  }

  /** 便签页直接新建空分组：成员目录仍在设置页管理，命名去重与设置页同口径 */
  const [newGroupOpen, setNewGroupOpen] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')
  const [creatingGroup, setCreatingGroup] = useState(false)
  useEffect(() => {
    if (!newGroupOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setNewGroupOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [newGroupOpen])
  const createGroup = async (): Promise<void> => {
    const name = newGroupName.trim()
    if (!name || !cfg || creatingGroup) return
    const groups = cfg.workDirGroups ?? []
    if (RESERVED_GROUP_NAMES.includes(name.toLowerCase())) {
      toastFail('该名称是系统分组保留名称')
      return
    }
    if (groups.some((item) => item.name.trim().toLowerCase() === name.toLowerCase())) {
      toastFail('已有同名分组')
      return
    }
    const group: WorkDirGroup = {
      id: `group-${Date.now().toString(36)}`,
      name,
      dirs: []
    }
    setCreatingGroup(true)
    try {
      await saveConfig({ ...cfg, workDirGroups: [...groups, group] })
      setNewGroupOpen(false)
      setNewGroupName('')
      chooseGroup(group.id)
      toastOk(`已新建分组：${name}`)
    } catch (error: unknown) {
      toastFail(ipcErrorText(error))
    } finally {
      setCreatingGroup(false)
    }
  }
  /** 分组改名：tab 原地变输入框，Enter / 失焦保存，Esc 取消；重名与设置页同口径拦截 */
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const [groupNameDraft, setGroupNameDraft] = useState('')
  const renameSaving = useRef(false)
  const startRenameGroup = (group: WorkDirGroup): void => {
    setEditingGroupId(group.id)
    setGroupNameDraft(group.name)
  }
  const cancelRenameGroup = (): void => {
    setEditingGroupId(null)
    setGroupNameDraft('')
  }
  const finishRenameGroup = async (): Promise<void> => {
    if (!cfg || !editingGroupId || renameSaving.current) return
    const groups = cfg.workDirGroups ?? []
    const group = groups.find((item) => item.id === editingGroupId)
    if (!group) { cancelRenameGroup(); return }
    const name = groupNameDraft.trim()
    // 空名或没改名直接退出，不写盘
    if (!name || name === group.name) { cancelRenameGroup(); return }
    if (RESERVED_GROUP_NAMES.includes(name.toLowerCase())) {
      toastFail('该名称是系统分组保留名称')
      return
    }
    if (groups.some((item) => item.id !== group.id && item.name.trim().toLowerCase() === name.toLowerCase())) {
      toastFail('已有同名分组')
      return
    }
    renameSaving.current = true
    try {
      await saveConfig({ ...cfg, workDirGroups: groups.map((item) => (item.id === group.id ? { ...item, name } : item)) })
      cancelRenameGroup()
      toastOk(`分组已重命名为「${name}」`)
    } catch (error: unknown) {
      toastFail(ipcErrorText(error))
    } finally {
      renameSaving.current = false
    }
  }
  // 备注类便签是产出的附属说明，不参与「发送 CLI」批量执行；
  // 只统计当前分组可见的便签，切换目录后不会把隐藏分组的勾选带进执行列表
  const visibleExecutableNotes = useMemo(
    () => shownGroups.flatMap((group) => group.items.filter((note) => note.kind !== 'remark')),
    [shownGroups]
  )
  const visibleExecutableIds = useMemo(() => new Set(visibleExecutableNotes.map((note) => note.id)), [visibleExecutableNotes])
  const checkedIds = useMemo(() => new Set([...selected].filter((id) => visibleExecutableIds.has(id))), [selected, visibleExecutableIds])

  /**
   * 便签执行统一入口：把所选便签带到新版启动工作台预勾选，
   * 目录与主 CLI 由用户在工作台里确认后再点「执行」，不再弹旧版启动表单。
   * 主项目取第一条归属于配置目录的便签（全局列表按创建时间倒序，最新一条可能落在默认分组）；
   * 落逻辑分组的便签沿用启动页当前选择。
   */
  const launchWithNotes = (ids: string[]): void => {
    const picked = notes.filter((note) => ids.includes(note.id) && note.kind !== 'remark')
    if (!picked.length) {
      toast('没有可执行的便签')
      return
    }
    const workDirs = cfg?.workDirs ?? []
    const owner = picked.find(
      (note) => !sameDir(note.workDir, DEFAULT_NOTES_DIR) && workDirs.some((dir) => sameDir(dir, note.workDir))
    )
    const ownerDir = owner ? workDirs.find((dir) => sameDir(dir, owner.workDir)) ?? '' : ''
    // 勾选已经带入启动工作台：状态与跨页内存一起清掉，返回本页时不会复活成「还要再发一次」
    pageMemory.selected = new Set()
    setSelected(new Set())
    onLaunchNotes({
      noteIds: picked.map((note) => note.id),
      workDir: ownerDir,
      profileId: (owner ?? picked[0]).execution?.profileId
    })
  }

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
  /**
   * 顶部状态胶囊：按设计稿形态，但每枚都是 toggle —— 点一次选中、再点一次取消，可多选。
   * 一次写到所有分组（批量），分组表头原有的浮层仍可单独微调，两者共用同一份 filters。
   */
  const statusSetsOfAll = groups.map((group) => statusFilterOf(filters, group.dir, showDone))
  const statusPillOn = (status: NoteStatus): boolean => statusSetsOfAll.every((set) => set.includes(status))
  const allStatusPillOn = statusSetsOfAll.every((set) => set.length === NOTE_STATUSES.length)
  const toggleStatusForAll = (status: NoteStatus): void => {
    const on = statusPillOn(status)
    setFilters((old) => {
      let next: NoteStatusFilterMap = { ...old }
      for (const group of groups) {
        const current = statusFilterOf(old, group.dir, showDone)
        const value = on
          ? current.filter((item) => item !== status)
          : current.includes(status) ? current : [...current, status]
        next = withStatusFilter(next, group.dir, value)
      }
      rememberStatusFilters(next)
      return next
    })
    // 已完成与浮窗/停靠面板共用「显示已完成」订阅值，勾上/取消时同步，避免两边口径分叉
    if (status === 'done') setShowDone(!on)
  }
  const toggleAllStatus = (): void => {
    setFilters((old) => {
      let next: NoteStatusFilterMap = { ...old }
      for (const group of groups) {
        next = withStatusFilter(next, group.dir, allStatusPillOn ? [] : [...NOTE_STATUSES])
      }
      rememberStatusFilters(next)
      return next
    })
    setShowDone(!allStatusPillOn)
  }

  const executeNote = (note: Note): void => {
    if (note.kind === 'remark') return
    launchWithNotes([note.id])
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
  /** 切菜单回来保留：搜索词与勾选集合写回模块内存（筛选 / 分组 / 视图本来就走 localStorage） */
  useEffect(() => { pageMemory.query = query }, [query])
  useEffect(() => { pageMemory.selected = selected }, [selected])
  /** 列表自身就是滚动容器：离开时记位置，回来等便签渲染后只恢复一次 */
  const restoredScrollRef = useRef(false)
  useEffect(() => {
    if (restoredScrollRef.current || notes.length === 0) return
    const el = pageRef.current
    if (!el) return
    const raf = requestAnimationFrame(() => {
      el.scrollTop = pageMemory.scrollTop
      restoredScrollRef.current = true
    })
    return () => cancelAnimationFrame(raf)
  }, [notes])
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
    launchWithNotes(ids)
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

  return <AppShell view="notes" onNav={onNav} title="便签" desc="记录与管理任务便签；支持按工作目录分组、拖动便签跨目录归类，选中后带到启动工作台执行"
    actions={
      <div className="notes-head-actions">
        <button type="button" className="notes-head-btn" title="复制当前可见文件夹的全部便签"
          onClick={() => copy(shownGroups.flatMap((group) => group.all))}><ActionIcon kind="copy" />复制所有</button>
        <button type="button" className="notes-head-btn" title="把当前可见文件夹里未处理的便签带到新版启动工作台"
          onClick={() => {
            const ids = shownGroups.flatMap((group) => group.items)
              .filter((note) => note.kind !== 'remark' && note.status === 'todo').map((note) => note.id)
            if (!ids.length) { toast('没有待处理的便签'); return }
            launchWithNotes(ids)
          }}><ActionIcon kind="run" />执行未处理</button>
        <button type="button" className="notes-head-btn primary" title="新建一条空便签" onClick={() => create()}><ActionIcon kind="add" />新建便签</button>
      </div>
    }>
    <div className="notes-page" ref={pageRef} onScroll={(event) => { pageMemory.scrollTop = event.currentTarget.scrollTop }}>
      <div className="dir-group-tabs notes-dir-tabs oc-pills" role="tablist" aria-label="按分组切换便签">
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
          const memberHint = members.map((item) => item.dir).join('、') || '该分组还没有工作目录'
          if (editingGroupId === group.id) {
            return (
              <span key={group.id} className="dir-group-tab dir-group-tab-editing">
                <input
                  className="note-input dir-group-name-input"
                  aria-label="分组名称"
                  autoFocus
                  value={groupNameDraft}
                  onChange={(e) => setGroupNameDraft(e.target.value)}
                  onBlur={() => void finishRenameGroup()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      void finishRenameGroup()
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      cancelRenameGroup()
                    }
                  }}
                />
              </span>
            )
          }
          return (
            <button
              key={group.id}
              type="button"
              role="tab"
              title={`${memberHint} · 双击重命名分组`}
              aria-selected={groupKey === group.id}
              className={`dir-group-tab${groupKey === group.id ? ' on' : ''}`}
              onClick={() => chooseGroup(group.id)}
              onDoubleClick={() => startRenameGroup(group)}
            >
              {group.name}
              <span className="dir-group-count">{members.reduce((sum, item) => sum + item.all.length, 0)}</span>
              <span
                role="button"
                tabIndex={0}
                className="dir-group-rename"
                title="重命名分组"
                aria-label="重命名分组"
                onClick={(e) => { e.stopPropagation(); startRenameGroup(group) }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    e.stopPropagation()
                    startRenameGroup(group)
                  }
                }}
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
                  <path d="M11.3 2.7 13.3 4.7 5.9 12.1 3.2 12.8 3.9 10.1z" strokeLinejoin="round" />
                  <path d="M9.9 4.1 11.9 6.1" />
                </svg>
              </span>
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
        <button
          type="button"
          className="dir-group-tab"
          title="新建一个目录分组"
          onClick={() => { setNewGroupName(''); setNewGroupOpen(true) }}
        >
          + 新建分组
        </button>
      </div>
      <div className="notes-toolbar oc-toolbar">
        <div className="notes-toolbar-search">
          <ToolbarIcon kind="search" />
          <input className="note-input notes-search" value={query} placeholder="搜索标题或内容" onChange={(event) => setQuery(event.target.value)} />
        </div>
        <div className="notes-status-pills" role="group" aria-label="按状态筛选（点一次选中，再点一次取消，可多选）">
          <button type="button" className={`notes-status-pill${allStatusPillOn ? ' on' : ''}`} aria-pressed={allStatusPillOn}
            title={allStatusPillOn ? '取消全部状态筛选' : '选中全部状态'} onClick={toggleAllStatus}>全部</button>
          {NOTE_STATUSES.map((status) => (
            <button key={status} type="button" className={`notes-status-pill${statusPillOn(status) ? ' on' : ''}`}
              aria-pressed={statusPillOn(status)} title={`${statusPillOn(status) ? '取消' : '选中'}「${noteStatusLabel(status)}」`}
              onClick={() => toggleStatusForAll(status)}>{noteStatusLabel(status)}</button>
          ))}
        </div>
        <span className="spacer" />
        <div className="notes-view-seg" role="group" aria-label="视图切换">
          <button type="button" className={viewMode === 'grid' ? 'on' : ''} aria-pressed={viewMode === 'grid'}
            title="卡片网格视图" onClick={() => { setViewMode('grid'); rememberViewMode('grid') }}><ToolbarIcon kind="grid" />网格</button>
          <button type="button" className={viewMode === 'list' ? 'on' : ''} aria-pressed={viewMode === 'list'}
            title="列表视图" onClick={() => { setViewMode('list'); rememberViewMode('list') }}><ToolbarIcon kind="list" />列表</button>
        </div>
        <span className="notes-toolbar-vdiv" />
        <button type="button" disabled={checkedIds.size === 0} onClick={() => setSelected(new Set())}>取消选择</button>
        <button type="button" className="primary" disabled={checkedIds.size === 0 || !cfg}
          onClick={() => launchWithNotes(visibleExecutableNotes.filter((note) => checkedIds.has(note.id)).map((note) => note.id))}>已选 {checkedIds.size} 条 · 发送 CLI</button>
      </div>
      {pending && <ConfirmDialog title="清除便签" confirmText="确认清除" onCancel={() => setPending(null)} onConfirm={() => {
        void window.clichilds.notesClear(pending.workDir ? { workDir: pending.workDir } : undefined).then(() => {
          setPending(null); toastOk('已清除便签，原内容已备份')
        }).catch((error: unknown) => toastFail(ipcErrorText(error)))
      }}>将清除 {pending.label} 下全部 {pending.count} 条便签（包含隐藏项），原内容备份为 notes.json.bak。</ConfirmDialog>}
      {/* 分组内文件夹 tab（左侧竖排，与命令管理同款分区导航）：点一下就只看这个文件夹 */}
      <div className={`notes-split oc-cmd-layout${visibleGroups.length > 1 ? ' has-rail' : ''}`}>
        {visibleGroups.length > 1 && (
          <nav className="settings-nav oc-cmd-nav notes-dir-nav" role="tablist" aria-label="按文件夹切换便签">
            <button
              type="button"
              role="tab"
              aria-selected={!activeDirGroup}
              className={!activeDirGroup ? 'on' : ''}
              title="显示本分组下的全部文件夹"
              onClick={() => chooseDir(null)}
            >
              <span className="notes-dir-name">全部文件夹</span>
              <span className="dir-group-count">{visibleGroups.reduce((sum, group) => sum + group.items.length, 0)}</span>
            </button>
            {visibleGroups.map((group) => (
              <button
                key={group.dir}
                type="button"
                role="tab"
                aria-selected={activeDirGroup?.dir === group.dir}
                className={`${activeDirGroup?.dir === group.dir ? 'on' : ''}${railDropDir === group.dir ? ' drop-target' : ''}`}
                title={`${group.dir} · 便签可直接拖到这里归类`}
                onClick={() => chooseDir(group.dir)}
                onDragOver={(event) => {
                  if (!event.dataTransfer.types.includes(NOTE_DRAG_TYPE)) return
                  event.preventDefault()
                  event.dataTransfer.dropEffect = 'move'
                  setRailDropDir(group.dir)
                }}
                onDragLeave={() => setRailDropDir((old) => (old === group.dir ? null : old))}
                onDrop={(event) => {
                  if (!event.dataTransfer.types.includes(NOTE_DRAG_TYPE)) return
                  event.preventDefault()
                  setRailDropDir(null)
                  const id = event.dataTransfer.getData(NOTE_DRAG_TYPE)
                  if (!id.trim()) return
                  // 拖回便签本来就在的文件夹：不调 IPC，否则会把该目录的顺序整体重排
                  const target = notes.find((note) => note.id === id)
                  if (target && sameDir(target.workDir, group.dir)) {
                    toast('这条便签已经在这个文件夹里')
                    return
                  }
                  moveNote(id, group.dir)
                }}
              >
                <span className="notes-dir-name">{dirBase(group.dir)}</span>
                <span className="dir-group-count">{group.items.length}</span>
              </button>
            ))}
          </nav>
        )}
        <div className="oc-cmd-main">
          {shownGroups.map((group) =>
            <NoteGroup key={group.dir} {...group} freshId={freshId} viewMode={viewMode} create={() => create(group.dir)}
              checkedIds={checkedIds} onToggleSelection={toggleSelection}
              filter={group.filter} onToggleStatus={(status) => toggleStatus(group.dir, status)}
              onMoveDir={moveDir} onMoveNote={moveNote}
              copy={() => copy(group.all)} clear={() => clear(group.all, group.dir)} save={save} execute={executeNote}
              executeGroup={() => executeGroup(group.items)} />)}
        </div>
      </div>
    </div>
    {newGroupOpen && createPortal(
      <div className="picker-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setNewGroupOpen(false) }}>
        <div className="picker-panel" role="dialog" aria-modal="true" aria-label="新建分组" style={{ maxWidth: 380 }}>
          <div className="picker-head">
            <h2>新建分组</h2>
            <span className="spacer" />
            <button type="button" onClick={() => setNewGroupOpen(false)} aria-label="关闭">✕</button>
          </div>
          <div style={{ padding: '14px 16px' }}>
            <input
              className="note-input"
              style={{ width: '100%' }}
              autoFocus
              value={newGroupName}
              placeholder="分组名称"
              onChange={(e) => setNewGroupName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void createGroup() }}
            />
          </div>
          <div className="picker-foot">
            <span className="hint">成员目录在设置页管理</span>
            <span className="spacer" />
            <button type="button" onClick={() => setNewGroupOpen(false)}>取消</button>
            <button type="button" className="primary" disabled={!newGroupName.trim() || creatingGroup} onClick={() => void createGroup()}>{creatingGroup ? '创建中…' : '创建'}</button>
          </div>
        </div>
      </div>, document.body)}
  </AppShell>
}
