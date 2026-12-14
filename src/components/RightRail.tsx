import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import type { DockExpandMode, DockPanelKey, Note } from '@shared/types'
import { DOCK_WIDTH_DEFAULT, DOCK_WIDTH_MAX, DOCK_WIDTH_MIN } from '@shared/types'
import { useNotes } from '../store'
import { dirBase, ipcErrorText, notesForDir } from '../notes'
import { toastFail } from './ToastHost'
import { focusTerminal } from '../terminalPool'
import { NoteIcon, NotesDockContent } from './NotesPanel'
import { IconChanges } from './ChangesDrawer'
import { GitDockContent } from './git/GitHosts'
import type { GitSession } from './git/useGitSession'
import { IconDoc, OutputDockContent } from './OutputDrawer'
import type { OutputSession } from './OutputDrawer'
import { ExplorerDockContent } from './explorer/ExplorerDrawer'
import { IconExplorer } from './explorer/ExplorerTrigger'
import type { useExplorer } from './explorer/useExplorer'
import { SshDockContent, SshStatusTrigger } from '../ssh'
import { DatabaseBadge, DatabaseDockContent, DatabaseStatusTrigger } from '../database/DatabaseHost'

export interface RightRailProps {
  /** 当前主会话终端 ID */
  mainId: string
  /** 当前活动工作目录 */
  workDir: string
  /** 当前任务所属目录（<工作目录>/.clichilds/<会话 id>）；纯终端页卡等没有任务目录时为空，不显示入口 */
  taskDir?: string
  /** 当前展开的停靠面板，null 为全部收起 */
  activeDock: DockPanelKey | null
  /** 切换指定面板展开/收起 */
  onToggleDock: (key: DockPanelKey) => void
  /** 持久化的停靠面板宽度（px） */
  dockWidth: number
  /** 面板宽度调节结束后的持久化回调 */
  onDockWidthChange: (width: number) => void
  /** 终端侧边栏页面展开方式：inline=内嵌入页面，drawer=抽屉浮窗 */
  dockExpandMode?: DockExpandMode
  /** 画布支持类型 */
  supportedCanvas?: 'flow' | 'team' | 'term' | null
  /** 是否正在显示编排画布 */
  showFlowCanvas?: boolean
  /** 是否正在显示团队画布 */
  showTeamCanvas?: boolean
  /** 画布模式切换 */
  onToggleCanvas?: (mode?: 'flow' | 'team' | 'term') => void
  /** 子 CLI 入口控件插槽 */
  childClisSlot?: ReactNode
  /** 「发送到 CLI」便签触发回调 */
  onExecuteNote?: (note: Note) => void
  /** 变更会话状态 */
  changesSession: GitSession
  /** 当前是否深色主题 */
  dark: boolean
  /** 输出产出会话状态 */
  outputSession: OutputSession
  /** 资源管理器会话状态 */
  explorerSession: ReturnType<typeof useExplorer>
}

/**
 * 右侧竖排工具栏与停靠面板容器组件：
 * 参考 JetBrains 布局，在窗口右侧常驻竖排图标条，点击展开可拖拽宽度的单面板，
 * 集中承载画布切换、子任务列表、便签、变更、产出、资源管理器及 SSH/DB 工具入口。
 */
export function RightRail({
  mainId,
  workDir,
  taskDir,
  activeDock,
  onToggleDock,
  dockWidth,
  onDockWidthChange,
  dockExpandMode,
  supportedCanvas,
  showFlowCanvas,
  showTeamCanvas,
  onToggleCanvas,
  childClisSlot,
  onExecuteNote,
  changesSession,
  dark,
  outputSession,
  explorerSession
}: RightRailProps): JSX.Element {
  const notes = useNotes()
  const mineNotes = useMemo(() => notesForDir(notes, workDir), [notes, workDir])
  const openNotesCount = useMemo(() => mineNotes.filter((n) => n.status !== 'done').length, [mineNotes])
  const isDrawer = dockExpandMode === 'drawer'
  const dockPanelRef = useRef<HTMLDivElement | null>(null)
  // 整屏遮挡层已经盖住整个工作区：再渲染同一面板的停靠内容只会重复构建树与 diff。
  // 三个面板同判据：整屏记忆为 true 但面板实际收起（open=false）时浮窗并不显示，停靠内容必须回来，否则右栏空白
  const dockCoveredByMax =
    (activeDock === 'explorer' && explorerSession.open && explorerSession.maximized) ||
    (activeDock === 'changes' && changesSession.open && changesSession.maximized) ||
    (activeDock === 'output' && outputSession.maximized && !!outputSession.active)

  // 拖动过程中使用局部宽度状态，保证高帧率平滑缩放，松手时再持久化落盘
  const [liveWidth, setLiveWidth] = useState(() => {
    return Math.max(DOCK_WIDTH_MIN, Math.min(DOCK_WIDTH_MAX, dockWidth || DOCK_WIDTH_DEFAULT))
  })

  useEffect(() => {
    if (dockWidth) {
      setLiveWidth(Math.max(DOCK_WIDTH_MIN, Math.min(DOCK_WIDTH_MAX, dockWidth)))
    }
  }, [dockWidth])

  // 窗口变窄时把 liveWidth 夹回新的上限（只夹显示，不要强制写盘）
  useEffect(() => {
    const handleResize = (): void => {
      const reserveLeft = isDrawer ? 80 : 300
      const maxAllowed = Math.max(DOCK_WIDTH_MIN, Math.min(DOCK_WIDTH_MAX, window.innerWidth - 44 - reserveLeft))
      setLiveWidth((w) => (w > maxAllowed ? maxAllowed : w))
    }
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [isDrawer])

  // 关闭面板时若是便签面板，把焦点归还给主终端，维持原交互体验
  const handleCloseDock = useCallback((key: DockPanelKey) => {
    onToggleDock(key)
    if (key === 'notes' && mainId) {
      focusTerminal(mainId)
    }
  }, [onToggleDock, mainId])

  // 抽屉浮窗模式：点击外部空白区域自动收起
  useEffect(() => {
    if (!activeDock || !isDrawer) return

    const handlePointerDown = (e: PointerEvent): void => {
      const target = e.target as HTMLElement | null
      if (!target) return
      // 排除浮窗自身
      if (dockPanelRef.current?.contains(target) || target.closest('.dock-panel')) return
      // 排除右侧固定工具栏及按钮（触发按钮自身），防止先关后开永远打不开
      if (target.closest('.right-rail-bar, .right-rail-btn, .right-rail-slot')) return
      // 排除浮窗内触发的二级全局弹窗/菜单
      if (target.closest('.confirm-overlay, .confirm-modal, .notes-menu, .output-row-menu, .chg-more-menu')) return
      // 整屏面板（变更 / 输出）是停靠面板的全屏态，但它渲染在 .dock-panel 之外；
      // 不排除的话点左侧文件、预览区或「还原」按钮都会先被当成点面板外，直接把整个面板收起
      if (target.closest('.changes-max, .output-max, .explorer-max')) return
      handleCloseDock(activeDock)
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
    }
  }, [activeDock, isDrawer, handleCloseDock])

  // Esc：整屏时只退出整屏，未整屏时抽屉模式下才收起面板。
  // 内嵌模式没有点外收起，但整屏仍要能用 Esc 还原。
  // 判据必须与各整屏组件自身的可见性一致：maximized 会被全局记忆点亮，
  // 面板明明收起着却按它去还原，会把右栏切到一个用户没在看的面板。
  useEffect(() => {
    const changesMaxVisible = changesSession.open && changesSession.maximized
    const outputMaxVisible = outputSession.maximized && !!outputSession.active
    const explorerMaxVisible = explorerSession.open && explorerSession.maximized
    const anyMaximized = changesMaxVisible || outputMaxVisible || explorerMaxVisible
    if (!anyMaximized && (!activeDock || !isDrawer)) return

    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // 若焦点在输入框/文本域内，优先给输入组件处理，不连带收起抽屉
      const tag = (document.activeElement?.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea') return
      // 若有打开的确认弹窗或二级菜单，优先让其关闭
      if (document.querySelector('.confirm-overlay, .notes-menu, .output-row-menu, .chg-more-menu')) return
      if (changesMaxVisible) {
        changesSession.setMaximized(false)
        return
      }
      if (outputMaxVisible) {
        outputSession.setMaximized(false)
        return
      }
      if (explorerMaxVisible) {
        explorerSession.setMaximized(false)
        return
      }
      if (activeDock) handleCloseDock(activeDock)
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [activeDock, isDrawer, handleCloseDock, changesSession, outputSession, explorerSession])

  const handleResizeStart = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = liveWidth
    let currentWidth = startWidth

    const onPointerMove = (e: PointerEvent): void => {
      // 鼠标向左拖动时 delta 为正，面板宽度增大
      const delta = startX - e.clientX
      // 抽屉浮窗模式不挤压左侧终端，预留 80px 边缘即可；内嵌模式保留 300px 终端空间
      const reserveLeft = isDrawer ? 80 : 300
      const maxAllowed = Math.max(DOCK_WIDTH_MIN, Math.min(DOCK_WIDTH_MAX, window.innerWidth - 44 - reserveLeft))
      const next = Math.round(Math.min(maxAllowed, Math.max(DOCK_WIDTH_MIN, startWidth + delta)))
      currentWidth = next
      setLiveWidth(next)
    }

    const finishDrag = (): void => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', finishDrag)
      window.removeEventListener('blur', finishDrag)
      document.body.classList.remove('dock-resizing')
      onDockWidthChange(currentWidth)
    }

    document.body.classList.add('dock-resizing')
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', finishDrag)
    window.addEventListener('blur', finishDrag)
  }

  return (
    <aside className={`right-rail${isDrawer ? ' is-drawer' : ''}`}>
      {/* 停靠面板：同一时间只展开一个；该面板正在整屏时不重复渲染 */}
      {activeDock && !dockCoveredByMax && (
        <div className="dock-panel" ref={dockPanelRef} style={{ width: `${liveWidth}px` }}>
          <div
            className="dock-resizer"
            onPointerDown={handleResizeStart}
            title="拖动调整面板宽度"
          />
          {activeDock === 'notes' && (
            <NotesDockContent
              workDir={workDir}
              termId={mainId}
              onClose={() => handleCloseDock('notes')}
              onExecuteNote={onExecuteNote}
            />
          )}
          {activeDock === 'changes' && (
            <GitDockContent
              session={changesSession}
              dark={dark}
              onClose={() => handleCloseDock('changes')}
            />
          )}
          {activeDock === 'output' && (
            <OutputDockContent
              session={outputSession}
              onClose={() => handleCloseDock('output')}
            />
          )}
          {activeDock === 'explorer' && (
            <ExplorerDockContent
              workDir={workDir}
              session={explorerSession}
              onClose={() => handleCloseDock('explorer')}
            />
          )}
          {activeDock === 'ssh' && (
            <SshDockContent
              workDir={workDir}
              onClose={() => handleCloseDock('ssh')}
            />
          )}
          {activeDock === 'database' && (
            <DatabaseDockContent
              workDir={workDir}
              onClose={() => handleCloseDock('database')}
            />
          )}
        </div>
      )}

      {/* 竖排固定工具条 */}
      <div className="right-rail-bar">
        {supportedCanvas === 'flow' && (
          <button
            type="button"
            className={`right-rail-btn ${showFlowCanvas ? 'is-active' : ''}`}
            onClick={() => onToggleCanvas?.('flow')}
            title="切换到 CLI 编排执行视图"
            aria-label="编排画布"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="2" width="4" height="4" rx="1" />
              <rect x="10" y="2" width="4" height="4" rx="1" />
              <rect x="6" y="10" width="4" height="4" rx="1" />
              <path d="M4 6v2a2 2 0 0 0 2 2h2m4-4v2a2 2 0 0 1-2 2" />
            </svg>
          </button>
        )}

        {supportedCanvas === 'team' && (
          <button
            type="button"
            className={`right-rail-btn ${showTeamCanvas ? 'is-active' : ''}`}
            onClick={() => onToggleCanvas?.('team')}
            title="切换到 CLI 团队执行画布"
            aria-label="团队画布"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="5" cy="4" r="2" />
              <circle cx="11" cy="5" r="1.6" />
              <path d="M2 13c0-2 1.4-3.2 3-3.2s3 1.2 3 3.2M8.6 13c.1-1.7 1.1-2.8 2.4-2.8 1.3 0 2.3.9 2.5 2.3" />
            </svg>
          </button>
        )}

        {childClisSlot && (
          <div className="right-rail-slot" title="子任务与终端">
            {childClisSlot}
          </div>
        )}

        <button
          type="button"
          className={`right-rail-btn ${activeDock === 'notes' ? 'is-active' : ''}`}
          onClick={() => onToggleDock('notes')}
          title={`便签：${openNotesCount} 条（${dirBase(workDir)}）`}
          aria-label="便签"
        >
          <NoteIcon />
          {openNotesCount > 0 && <span className="right-rail-badge">{openNotesCount}</span>}
        </button>

        <button
          type="button"
          className={`right-rail-btn ${activeDock === 'changes' ? 'is-active' : ''}`}
          onClick={() => onToggleDock('changes')}
          title={`Git：${changesSession.count} 个文件变动${
            changesSession.conflicts.length > 0 ? ` · ${changesSession.conflicts.length} 个冲突` : ''
          }`}
          aria-label="Git"
        >
          <IconChanges />
          {changesSession.count > 0 && <span className="right-rail-badge">{changesSession.count}</span>}
        </button>

        <button
          type="button"
          className={`right-rail-btn ${activeDock === 'output' ? 'is-active' : ''}`}
          onClick={() => onToggleDock('output')}
          title={`输出：${outputSession.docCount} 个文档${outputSession.urlCount > 0 ? ` · ${outputSession.urlCount} 网址` : ''}`}
          aria-label="输出"
        >
          <IconDoc />
          {outputSession.docCount > 0 && <span className="right-rail-badge">{outputSession.docCount}</span>}
        </button>

        <button
          type="button"
          className={`right-rail-btn ${activeDock === 'explorer' ? 'is-active' : ''}`}
          onClick={() => onToggleDock('explorer')}
          title="项目资源管理器"
          aria-label="项目资源管理器"
        >
          <IconExplorer />
        </button>

        {taskDir ? (
          <button
            type="button"
            className="right-rail-btn"
            onClick={() => {
              void window.clichilds
                .dirOpen(taskDir)
                .catch((e: unknown) => toastFail(`打开任务目录失败：${ipcErrorText(e)}`))
            }}
            title={`在资源管理器中打开任务所属目录：${taskDir}`}
            aria-label="打开任务目录"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
              <path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3L7.6 4.6h3.6A1.2 1.2 0 0 1 12.4 5.8v5.4A1.2 1.2 0 0 1 11.2 12.4H3.2A1.2 1.2 0 0 1 2 11.2z" />
              <path d="M9.9 2.6h3.5v3.5" />
              <path d="M13.4 2.6 9.7 6.3" />
            </svg>
          </button>
        ) : null}

        <div className="right-rail-slot" title="SSH 连接与状态">
          <SshStatusTrigger
            workDir={workDir}
            active={activeDock === 'ssh'}
            onClick={() => onToggleDock('ssh')}
          />
        </div>

        <div className="right-rail-slot" title="Database 关联与管理">
          <DatabaseStatusTrigger
            workDir={workDir}
            active={activeDock === 'database'}
            onClick={() => onToggleDock('database')}
          />
        </div>

        <DatabaseBadge sessionId={mainId} compact />
      </div>
    </aside>
  )
}
