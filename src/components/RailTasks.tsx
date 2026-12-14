import { useEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_NOTES_DIR, type SessionSummary } from '@shared/types'
import { isQuestionTool, taskName, taskNameFull } from '../display'
import { dirKey, ipcErrorText, sameDir } from '../notes'
import { consumeNoteSessionTarget, useNoteSessionTarget } from '../noteSessionNavigation'
import {
  openRailDefaultDir,
  openRailLaunch,
  openRailTask,
  setRailDirOrder,
  showRailTaskDetail,
  updateRailOpenDirs,
  updateRailTaskLimits,
  useRailDirOrder,
  useRailLocateRequest,
  useRailOpenDirs,
  useRailSessionId,
  useRailTaskLimits,
  useRailTaskQuery
} from '../railState'
import { useDiscovered, useHistory, useSessions, useSettings } from '../store'
import { toastFail } from './ToastHost'
import { ConfirmDialog } from './ConfirmDialog'
import ToolIcon from './ToolIcon'
import { buildHistoryCards, cardName, dirBase } from './historyCards'
import type { HistoryCard } from './historyCards'
import { clearDismissedSessionEnd, dismissSessionEnd, isSessionEndDot, useSessionEndTick } from '../sessionEndState'

/** 每个工作目录一次展示多少条：再多就走「加载更多」 */
const PAGE = 6

/** 一个工作目录下的任务：在跑的会话排在前面，历史会话跟在后面 */
interface Group {
  dir: string
  running: SessionSummary[]
  cards: HistoryCard[]
}

const runningName = (s: SessionSummary): string => taskName(s, dirBase(s.workDir)).text

/**
 * 停在等你操作：问号 = 提问工具在等你选，盾牌 = 权限确认在等你批准。
 * 这一位必须比「在不在跑」更优先 —— CLI 卡在你这边时它既不转圈也不输出，
 * 只看阶段会画成一个静态点，跟「已就绪」完全一样。
 */
const WaitIcon = ({ s }: { s: SessionSummary }): JSX.Element => {
  const approval = s.runtime.hookApproval
  const ask = approval?.kind === 'question'
  const tool = approval?.tool?.trim() || (ask ? '提问' : '权限')
  const detail = approval?.detail?.trim()
  const title = `${ask ? '待选择' : '待审批'} · ${tool}${detail ? ` · ${detail}` : ''}`
  return (
    <svg
      className={ask ? 'rail-wait ask' : 'rail-wait approval'}
      viewBox="0 0 16 16"
      width={11}
      height={11}
      aria-hidden="true"
      focusable="false"
    >
      <title>{title}</title>
      {ask ? (
        <>
          <circle cx="8" cy="8" r="6.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M6.3 6.2a1.8 1.8 0 1 1 2.4 1.7c-.5.2-.7.6-.7 1.1v.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <circle cx="8" cy="11.4" r="0.85" fill="currentColor" />
        </>
      ) : (
        <path
          d="M8 2.1 13 3.6v4.1c0 3-2.1 5-5 6.2-2.9-1.2-5-3.2-5-6.2V3.6z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  )
}

/**
 * 会话还在不在干活：停在等你操作时先画待选择/待审批，启动/投递/运行中亮绿点
 * （工具执行时换成工具图标），就绪等待输入、已出结果、会话已结束都落成静态点 ——
 * pty 活着不等于在跑。
 */
const TaskIcon = ({ s, now }: { s: SessionSummary; now?: number }): JSX.Element => {
  if (isSessionEndDot(s)) {
    return <span className="rail-dot end-dot" aria-hidden="true" title="CLI 会话已结束" />
  }
  const phase = s.runtime.phase
  // 编排会话的主 CLI 可能只是调度宿主（自身 phase 为 ready），节点在跑时任务名照样要转圈
  const busy = phase === 'booting' || phase === 'delivering' || phase === 'running' || s.flowRunning === true
  if (busy && s.runtime.hookTool) {
    return (
      <ToolIcon
        spin
        size={11}
        className="rail-tool"
        kind={isQuestionTool(s.runtime.hookTool.tool) ? 'question' : 'tool'}
        title={`${isQuestionTool(s.runtime.hookTool.tool) ? '提问' : '执行工具'} ${s.runtime.hookTool.tool}${s.runtime.hookTool.detail ? ` · ${s.runtime.hookTool.detail}` : ''}`}
      />
    )
  }
  if (s.runtime.hookApproval) return <WaitIcon s={s} />
  if (!busy) return <span className="rail-dot" aria-hidden="true" />
  return <span className="rail-live" aria-hidden="true" />
}

/** 目录创建时间缓存（key 为 dirKey）：创建时间不会变，进程内查一次就够 */
let birthCache: Record<string, number> = {}

/** 各目录在磁盘上的创建时间：默认排序依据。渲染层摸不到 fs，走主进程只读 IPC */
function useDirBirthtimes(dirs: string[]): Record<string, number> {
  const [times, setTimes] = useState(birthCache)
  const sig = [...new Set(dirs.map(dirKey))].sort().join('\n')
  useEffect(() => {
    const byKey = new Map(dirs.map((d) => [dirKey(d), d]))
    const missing = [...byKey.keys()].filter((k) => !(k in birthCache))
    if (missing.length === 0) return
    let alive = true
    window.clichilds
      .dirTimes(missing.map((k) => byKey.get(k) as string))
      .then((res) => {
        for (const [dir, t] of Object.entries(res)) birthCache[dirKey(dir)] = t
        // 查不到的也记 0：不记的话每次渲染都会当「还没查」再发一次 IPC
        for (const k of missing) if (!(k in birthCache)) birthCache[k] = 0
        if (alive) setTimes({ ...birthCache })
      })
      .catch(() => {
        for (const k of missing) if (!(k in birthCache)) birthCache[k] = 0
        if (alive) setTimes({ ...birthCache })
      })
    return () => {
      alive = false
    }
    // 目录集用签名比较：dirs 数组每次渲染都是新建的，直接进依赖会每帧重查
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig])
  return times
}

/**
 * 行尾的删除按钮：平时不占视觉，鼠标移到任务行上才浮出；
 * 点击只负责把目标交给上层，真正的删除要过二次确认。
 */
const RowDelete = ({ title, onPick }: { title: string; onPick: () => void }): JSX.Element => (
  <button
    type="button"
    className="rail-task-del"
    title={title}
    aria-label={title}
    onClick={onPick}
  >
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  </button>
)

/** 行尾的改名按钮：与删除同样只在鼠标移到行上时浮出，排在删除左侧 */
const RowRename = ({ title, onPick }: { title: string; onPick: () => void }): JSX.Element => (
  <button
    type="button"
    className="rail-task-rename"
    title={title}
    aria-label={title}
    onClick={onPick}
  >
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  </button>
)

/**
 * 行内改名：回车或点到别处提交，Esc 放弃。
 * 失焦与回车可能连着触发（回车后输入框随之失焦），用 settled 保证只提交一次。
 */
const RowRenameInput = ({
  initial,
  onDone
}: {
  initial: string
  onDone: (name: string | null) => void
}): JSX.Element => {
  const [value, setValue] = useState(initial)
  const settled = useRef(false)
  const finish = (next: string | null): void => {
    if (settled.current) return
    settled.current = true
    onDone(next)
  }
  return (
    <input
      className="rail-task-input"
      autoFocus
      value={value}
      spellCheck={false}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(value.trim() || null)
        else if (e.key === 'Escape') finish(null)
      }}
    />
  )
}

/**
 * 左侧导轨下半部分：按工作目录列出在跑的任务与历史会话。
 * 目录默认收起，只展开当前工作目录；每组一次 6 条，点「加载更多」再翻一页。
 */
export function RailTasks(): JSX.Element {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 2000)
    return () => clearInterval(timer)
  }, [])
  const { cfg, loadError } = useSettings()
  const currentSessionId = useRailSessionId()
  const sessions = useSessions()
  const history = useHistory()
  const discovered = useDiscovered({ limit: 240 })
  const [query, setQuery] = useRailTaskQuery()
  /** 展开的目录；默认只展开当前工作目录。放模块级：导轨跨页整树重挂，useState 会丢 */
  const openDirs = useRailOpenDirs()
  /** 每个目录已展示的条数，缺省即第一页 */
  const limits = useRailTaskLimits()
  /** 拖动排序：源行半透明、目标行上下缘亮线示意落点（目标行上/下半 = 插到它前/后面） */
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<{ key: string; after: boolean } | null>(null)
  /** 待二次确认的删除目标：结束在跑会话 / 移除历史记录都是不可逆操作 */
  const [pendingDelete, setPendingDelete] = useState<
    { kind: 'running'; s: SessionSummary } | { kind: 'history'; card: HistoryCard } | null
  >(null)
  /** 正在行内改名的那一行：rowKey 只用来定位行，sessionId 才是改名目标 */
  const [renaming, setRenaming] = useState<{ rowKey: string; sessionId: string } | null>(null)
  const noteTarget = useNoteSessionTarget()
  const handledNote = useRef(0)
  const locateReq = useRailLocateRequest()
  const handledLocateSeq = useRef(0)
  const pendingLocateSessionId = useRef<string | null>(null)
  const list = useRef<HTMLDivElement>(null)
  useSessionEndTick()

  const cards = useMemo(
    () => buildHistoryCards(history, discovered.sessions, sessions),
    [history, discovered.sessions, sessions]
  )

  // 配置是异步来的：拿到第一份就把当前工作目录展开一次，之后完全交给用户
  useEffect(() => {
    if (!cfg) return
    openRailDefaultDir(dirKey(cfg.launch.workDir.trim()))
  }, [cfg])

  /** 便签里「定位到会话」：在跑的直接进终端，已结束的打开它的详情 */
  useEffect(() => {
    if (!noteTarget || handledNote.current === noteTarget.seq) return
    const running = sessions.find(
      (s) => s.role === 'main' && (s.workspaceSessionId ?? s.id) === noteTarget.workspaceSessionId
    )
    if (running) {
      handledNote.current = noteTarget.seq
      consumeNoteSessionTarget(noteTarget.seq)
      openRailTask(running)
      return
    }
    // 首帧历史还没回来，不能这时判成「记录已不可用」
    if (discovered.loading || history.length === 0) return
    const card = cards.find(
      (item) => item.role === 'main' &&
        (item.record?.workspaceSessionId ?? item.record?.sessionId) === noteTarget.workspaceSessionId
    )
    handledNote.current = noteTarget.seq
    consumeNoteSessionTarget(noteTarget.seq)
    if (!card) {
      toastFail('关联会话记录已不可用')
      return
    }
    updateRailOpenDirs((old) => new Set([...old, ...[card.cwd, ...(card.extraWorkDirs ?? [])].map(dirKey)]))
    showRailTaskDetail(card)
    // 只在便签定位目标变化时跑；回调是父组件的内联函数，进依赖会每帧重跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteTarget, sessions, history, cards, discovered.loading])

  const dirOrder = useRailDirOrder()

  /** 只按当前配置里仍存在的工作目录分组：已移除目录的历史会话不再在左侧立一个组 */
  const allowedDirs = useMemo(
    () =>
      new Set(
        (cfg?.workDirs ?? [])
          .filter((dir) => dir.trim() && !sameDir(dir, DEFAULT_NOTES_DIR))
          .map(dirKey)
      ),
    [cfg?.workDirs]
  )

  /** 各目录下的任务归组（不排序）：排序要等创建时间回来，拆成两步 */
  const built = useMemo<Group[]>(() => {
    const needle = query.trim().toLowerCase()
    const byDir = new Map<string, Group>()
    const touch = (dir: string): Group | null => {
      const key = dirKey(dir)
      if (!allowedDirs.has(key)) return null
      const found = byDir.get(key)
      if (found) return found
      const group: Group = { dir, running: [], cards: [] }
      byDir.set(key, group)
      return group
    }
    for (const s of sessions) {
      // 手动开的纯 shell 不算任务；子终端挂在它的主会话下，不单独占一行
      if (s.role !== 'main' || s.cli === 'shell') continue
      const name = runningName(s)
      if (needle && !name.toLowerCase().includes(needle)) continue
      // 子项目目录下也列同一条会话：点开是同一个终端，不另起一个
      for (const dir of [s.workDir, ...(s.extraWorkDirs ?? [])]) touch(dir)?.running.push(s)
    }
    for (const card of cards) {
      // 任务栏只列本应用记录的主会话：子任务会话从主会话的详情里看；
      // 各 CLI 会话目录里回填出来的外部会话（直接在终端里跑的 CLI 测试，含临时目录里的）
      // 不占任务行，它们带来的目录（如 Temp）也不该在导轨立一个组。
      // 还在跑的不重复列：上面「进行中」区已经有它
      if (card.role !== 'main' || card.live) continue
      const name = cardName(card)
      if (needle && !name.toLowerCase().includes(needle)) continue
      for (const dir of [card.cwd, ...(card.extraWorkDirs ?? [])]) touch(dir)?.cards.push(card)
    }
    // 配置里的工作目录也各占一行：还没有任务的目录得能看到行尾的 + 才起新会话
    // （启动菜单撤掉后，这里就是这些目录的起会话入口）。搜索时不掺和，免得空目录把结果冲散
    if (!needle) {
      for (const dir of cfg?.workDirs ?? []) {
        if (dir.trim() && !sameDir(dir, DEFAULT_NOTES_DIR)) touch(dir)
      }
    }
    const list = [...byDir.values()]
    for (const group of list) {
      group.running.sort((a, b) => b.startedAt - a.startedAt)
      group.cards.sort((a, b) => b.startedAt - a.startedAt)
    }
    return list
  }, [sessions, cards, query, cfg, allowedDirs])

  const dirTimes = useDirBirthtimes(built.map((g) => g.dir))

  const groups = useMemo<Group[]>(() => {
    // 手动拖定的顺序优先（每次拖动固化全量顺序）；不在表里的目录按创建时间倒序跟在后面
    const rank = (dir: string): number => {
      const i = dirOrder.indexOf(dirKey(dir))
      return i === -1 ? Number.MAX_SAFE_INTEGER : i
    }
    return [...built].sort((a, b) => {
      const ra = rank(a.dir)
      const rb = rank(b.dir)
      if (ra !== rb) return ra - rb
      return (dirTimes[dirKey(b.dir)] ?? 0) - (dirTimes[dirKey(a.dir)] ?? 0)
    })
  }, [built, dirOrder, dirTimes])

  /**
   * 响应来自顶部的显式定位请求（用户手动点击终端上面的任务 / 首次进入会话）：
   * 1. 自动展开目标会话所属的目录（若尚未展开）；
   * 2. 在 DOM 就绪后将其 scrollIntoView，单次消费后立即清空 pending 状态；
   * 3. 绝不被 groups、openDirs、后台输出或定时器反复触发，彻底杜绝回弹。
   */
  useEffect(() => {
    if (!locateReq || handledLocateSeq.current === locateReq.seq) return
    handledLocateSeq.current = locateReq.seq
    const targetId = locateReq.sessionId
    const target = sessions.find((s) => s.id === targetId)
    if (target) {
      updateRailOpenDirs((old) => {
        const keys = [target.workDir, ...(target.extraWorkDirs ?? [])].map(dirKey)
        return keys.every((key) => old.has(key)) ? old : new Set([...old, ...keys])
      })
    }
    pendingLocateSessionId.current = targetId

    // 若当前 DOM 已经挂载该元素（目录本就是展开状态），直接滚动并消费
    const el = list.current?.querySelector(`[data-task-id="${targetId}"]`) ?? list.current?.querySelector('.rail-task.on')
    if (el) {
      el.scrollIntoView({ block: 'nearest' })
      pendingLocateSessionId.current = null
    }
  }, [locateReq, sessions])

  // 若目标元素刚因为目录展开而在下一轮渲染挂载，完成滚动后立即消费清空
  useEffect(() => {
    const targetId = pendingLocateSessionId.current
    if (!targetId) return
    const el = list.current?.querySelector(`[data-task-id="${targetId}"]`) ?? list.current?.querySelector('.rail-task.on')
    if (el) {
      el.scrollIntoView({ block: 'nearest' })
      pendingLocateSessionId.current = null
    }
  }, [groups, openDirs])

  const searching = query.trim().length > 0
  const toggle = (dir: string): void => {
    const key = dirKey(dir)
    updateRailOpenDirs((old) => {
      const next = new Set(old)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  /** 改名交主进程落盘：成功后靠 sessionsChanged / historyChanged 把新名字广播回来 */
  const submitRename = (sessionId: string, name: string | null): void => {
    setRenaming(null)
    if (!name || !sessionId) return
    void window.clichilds
      .sessionRename({ sessionId, name })
      .catch((error: unknown) => toastFail(ipcErrorText(error)))
  }

  return (
    <div className="rail-tasks">
      <div className="rail-tasks-head">
        <div className="rail-tasks-search-wrap">
          <svg
            className="rail-tasks-search-icon"
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            className="rail-tasks-search-input"
            placeholder="搜索任务…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <button
          type="button"
          className="rail-tasks-refresh-btn"
          onClick={discovered.refresh}
          title="重新扫描各 CLI 的会话目录"
        >
          刷新
        </button>
      </div>
      {loadError ? <div className="rail-tasks-empty error">任务列表加载失败：{loadError}</div> : null}
      <div className="rail-tasks-title">工作区</div>
      <div className="rail-tasks-body" ref={list}>
        {groups.length === 0 ? (
          <div className="rail-tasks-empty">
            {searching ? '没有匹配的任务' : '还没有工作目录 —— 到左侧「目录」页添加，之后在这里点行尾的 + 起新会话'}
          </div>
        ) : null}
        {groups.map((group) => {
          const key = dirKey(group.dir)
          const open = searching || openDirs.has(key)
          const total = group.running.length + group.cards.length
          const limit = limits[key] ?? PAGE
          const shownRunning = group.running.slice(0, limit)
          const shownCards = group.cards.slice(0, Math.max(0, limit - shownRunning.length))
          return (
            <div key={group.dir} className="rail-dir">
              {/* 行尾的任务数与「+」叠在同一块地：平时露数字，鼠标移到整行才换成 +（点 + 起会话）。
                  整行可拖动排序：搜索时列表是过滤子集，此时拖动会把残缺顺序固化下来，禁掉 */}
              <div
                className={`rail-dir-head${dragKey === key ? ' dragging' : ''}${
                  dropAt?.key === key ? (dropAt.after ? ' drop-after' : ' drop-before') : ''
                }`}
                title={group.dir}
                draggable={!searching}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('text/plain', key)
                  setDragKey(key)
                }}
                onDragEnd={() => {
                  setDragKey(null)
                  setDropAt(null)
                }}
                onDragOver={(e) => {
                  if (!dragKey || dragKey === key) return
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                  const rect = e.currentTarget.getBoundingClientRect()
                  const after = e.clientY > rect.top + rect.height / 2
                  setDropAt((old) =>
                    old?.key === key && old.after === after ? old : { key, after }
                  )
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  const from = dragKey
                  const rect = e.currentTarget.getBoundingClientRect()
                  const after = e.clientY > rect.top + rect.height / 2
                  setDragKey(null)
                  setDropAt(null)
                  if (!from || from === key) return
                  const moved = groups.find((g) => dirKey(g.dir) === from)
                  const rest = groups.filter((g) => dirKey(g.dir) !== from)
                  const idx = rest.findIndex((g) => dirKey(g.dir) === key)
                  if (!moved || idx === -1) return
                  const at = after ? idx + 1 : idx
                  setRailDirOrder(
                    [...rest.slice(0, at), moved, ...rest.slice(at)].map((g) => dirKey(g.dir))
                  )
                }}
              >
                <button
                  type="button"
                  className="rail-dir-toggle"
                  onClick={() => toggle(group.dir)}
                  aria-expanded={open}
                >
                  <svg
                    className={`rail-dir-arrow${open ? ' open' : ''}`}
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="m9 6 6 6-6 6" />
                  </svg>
                  <svg
                    className="rail-dir-icon"
                    width="15"
                    height="15"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M2 4.5h4.2l1.3 1.5H14v7H2z" />
                  </svg>
                  <span className="rail-dir-name">{dirBase(group.dir)}</span>
                </button>
                <span className="rail-dir-tail">
                  <span className="rail-dir-count">{total}</span>
                  <button
                    type="button"
                    className="rail-dir-add"
                    title={`在 ${group.dir} 新建会话`}
                    aria-label={`在 ${group.dir} 新建会话`}
                    onClick={() => openRailLaunch(group.dir)}
                  >
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      aria-hidden="true"
                    >
                      <path d="M8 3.4v9.2M3.4 8h9.2" />
                    </svg>
                  </button>
                </span>
              </div>
              {open ? (
                <>
                  {shownRunning.map((s) => (
                    <div key={s.id} className="rail-task-row">
                      {renaming?.rowKey === `run:${s.id}` ? (
                        <RowRenameInput
                          initial={taskNameFull(s, dirBase(s.workDir))}
                          onDone={(name) => submitRename(s.id, name)}
                        />
                      ) : (
                        <>
                          <button
                            type="button"
                            data-task-id={s.id}
                            className={`rail-task running${currentSessionId === s.id ? ' on' : ''}`}
                            title={`${runningName(s)}\n${s.workDir}`}
                            onClick={() => {
                              dismissSessionEnd(s.id, s.runtime.sessionEndedAt)
                              openRailTask(s)
                            }}
                          >
                            <TaskIcon s={s} now={now} />
                            <span className="rail-task-name">{runningName(s)}</span>
                          </button>
                          <RowRename
                            title="改名"
                            onPick={() => setRenaming({ rowKey: `run:${s.id}`, sessionId: s.id })}
                          />
                          <RowDelete
                            title="结束会话"
                            onPick={() => setPendingDelete({ kind: 'running', s })}
                          />
                        </>
                      )}
                    </div>
                  ))}
                  {shownCards.map((card) => (
                    <div key={card.key} className="rail-task-row">
                      {renaming?.rowKey === `his:${card.key}` ? (
                        <RowRenameInput
                          initial={taskNameFull(card, dirBase(card.cwd))}
                          onDone={(name) => submitRename(card.record?.sessionId ?? '', name)}
                        />
                      ) : (
                        <>
                          <button
                            type="button"
                            data-task-id={card.record?.sessionId}
                            className="rail-task history"
                            title={`${cardName(card)}\n${card.cwd}`}
                            onClick={() => showRailTaskDetail(card)}
                          >
                            <span className="rail-dot" aria-hidden="true" />
                            <span className="rail-task-name">{cardName(card)}</span>
                          </button>
                          {card.record ? (
                            <>
                              <RowRename
                                title="改名"
                                onPick={() =>
                                  setRenaming({ rowKey: `his:${card.key}`, sessionId: card.record?.sessionId ?? '' })
                                }
                              />
                              <RowDelete
                                title="从历史移除"
                                onPick={() => setPendingDelete({ kind: 'history', card })}
                              />
                            </>
                          ) : null}
                        </>
                      )}
                    </div>
                  ))}
                  {total > limit ? (
                    <button
                      type="button"
                      className="rail-more"
                      onClick={() => updateRailTaskLimits((old) => ({ ...old, [key]: limit + PAGE }))}
                    >
                      加载更多
                    </button>
                  ) : null}
                </>
              ) : null}
            </div>
          )
        })}
      </div>
      {pendingDelete ? (
        <ConfirmDialog
          title={pendingDelete.kind === 'running' ? '结束会话' : '移除历史会话'}
          confirmText={pendingDelete.kind === 'running' ? '结束' : '移除'}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            if (pendingDelete.kind === 'running') {
              // 结束在跑会话 = 杀终端（主进程会连带它名下的子终端），对话记录留在历史里
              clearDismissedSessionEnd(pendingDelete.s.id)
              window.clichilds.termKill(pendingDelete.s.id)
            } else {
              const id = pendingDelete.card.record?.sessionId
              if (id) {
                void window.clichilds
                  .historyDelete(id)
                  .catch((error: unknown) => toastFail(ipcErrorText(error)))
              }
            }
            setPendingDelete(null)
          }}
        >
          {pendingDelete.kind === 'running' ? (
            <>
              将结束还在运行的「{runningName(pendingDelete.s)}」，并关闭它的终端与名下子终端；
              对话记录会留在历史里，之后仍可从历史里打开它的详情。
            </>
          ) : (
            <>
              将把「{cardName(pendingDelete.card)}」从历史列表里移除，之后不再显示
              （CLI 自己的会话文件不受影响，但这里记录的子任务关联会一起消失）。
            </>
          )}
        </ConfirmDialog>
      ) : null}
    </div>
  )
}
