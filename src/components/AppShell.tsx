import { useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import {
  applyTheme,
  hasMobileError,
  hasUnseenUpdate,
  saveConfig,
  useDirPendingMemoryCount,
  usePendingCandidateCount,
  usePromptOptimizeReadyCount,
  useScheduledTasks,
  useSettings,
  useMobileStatus,
  useUpdateState
} from '../store'
import { THEMES } from '@shared/types'
import type { AppConfig, ThemeKind } from '@shared/types'
import { formatRunAt, formatRunAtShort, latestRunAt } from '@shared/schedule'
import { dirBase, dirKey, ipcErrorText, sameDir } from '../notes'
import {
  persistRailWidth,
  setRailWidth,
  toggleRailCollapsed,
  updateRailOpenDirs,
  useCurrentTaskWorkDir,
  useRailCollapsed,
  useRailWidth
} from '../railState'

import { RailTasks } from './RailTasks'
import { toastOk, toastFail } from './ToastHost'
import { ApprovalPendingBadge } from '../ssh/SshBadges'
import '../theme/ssh-host.css'

const brandIcon = new URL('../../build/icon.png', import.meta.url).href

/** 有新版本且用户还没看过时，在「设置」导航项上点一个红点 */
const UPDATE_VIEW: View = 'ui'

/** 路由：welcome 只在首次使用（无任何配置）时出现，不进侧栏；launch 是初始主页但不进菜单，入口在目录行的 + */
export type View = 'welcome' | 'launch' | 'dirs' | 'run' | 'notes' | 'ui' | 'commands' | 'ssh' | 'database' | 'computer' | 'memory' | 'schedules' | 'knowledge' | 'mobile' | 'notify'

const navIcon = (children: ReactNode): JSX.Element => (
  <svg
    className="shell-nav-icon"
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
)

const NOTE_ADD_ICON = (
  <svg
    width="15"
    height="15"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.3"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M8 2.6v10.8M2.6 8h10.8" />
  </svg>
)

/** 底部调色板皮肤切换图标 */
const THEME_PALETTE_ICON = (
  <svg
    width="15"
    height="15"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <circle cx="13.5" cy="6.5" r=".5" fill="currentColor" />
    <circle cx="17.5" cy="10.5" r=".5" fill="currentColor" />
    <circle cx="8.5" cy="7.5" r=".5" fill="currentColor" />
    <circle cx="6.5" cy="12.5" r=".5" fill="currentColor" />
    <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.563-2.512 5.563-5.563C22 6.5 17.5 2 12 2Z" />
  </svg>
)

/** 底部系统设置齿轮图标 */
const SETTINGS_GEAR_ICON = (
  <svg
    width="15"
    height="15"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
)

export interface NavItem {
  view: View
  label: string
  icon: JSX.Element
}

export interface NavGroup {
  id: string
  title?: string
  items: NavItem[]
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: 'workspace',
    items: [
      {
        view: 'dirs',
        label: '工作目录',
        icon: navIcon(
          <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
        )
      },
      {
        view: 'run',
        label: 'CLI 编排',
        icon: navIcon(
          <>
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="m7 9 3 3-3 3M13 15h4" />
          </>
        )
      },
      {
        view: 'notes',
        label: '便签任务',
        icon: navIcon(
          <>
            <path d="M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11l5-5V5a2 2 0 0 0-2-2z" />
            <path d="M15 21v-4a2 2 0 0 1 2-2h4" />
          </>
        )
      }
    ]
  },
  {
    id: 'knowledge',
    items: [
      {
        view: 'memory',
        label: '长期记忆',
        icon: navIcon(
          <>
            <path d="M12 5v14" />
            <path d="M4 7a4 4 0 0 1 8-2 4 4 0 0 1 8 2v12a3 3 0 0 0-8-2 3 3 0 0 0-8 2V7z" />
            <circle cx="8" cy="11" r="1" />
            <circle cx="16" cy="11" r="1" />
          </>
        )
      },
      {
        view: 'knowledge',
        label: '知识库',
        icon: navIcon(
          <>
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <path d="M14 2v6h6M8 13h8M8 17h6" />
          </>
        )
      }
    ]
  }
]

/** 「更多」子菜单：不常驻左侧导航的页面统一收在这里 */
const MORE_ITEMS: NavItem[] = [
  {
    view: 'commands',
    label: '命令管理',
    icon: navIcon(<path d="M13 2 4.5 13.5h6L11 22l8.5-11.5h-6L13 2z" />)
  },
  {
    view: 'ssh',
    label: 'SSH 主机',
    icon: navIcon(
      <>
        <rect x="2" y="3" width="20" height="7" rx="2" />
        <rect x="2" y="14" width="20" height="7" rx="2" />
        <path d="M6 6.5h.01M6 17.5h.01" />
      </>
    )
  },
  {
    view: 'database',
    label: 'Database',
    icon: navIcon(
      <>
        <ellipse cx="12" cy="5" rx="9" ry="3" />
        <path d="M3 5v14a9 3 0 0 0 18 0V5M3 12a9 3 0 0 0 18 0" />
      </>
    )
  },
  {
    view: 'computer',
    label: 'AI 电脑控制',
    icon: navIcon(
      <>
        <rect x="2" y="3" width="20" height="14" rx="2" />
        <line x1="8" y1="21" x2="16" y2="21" />
        <line x1="12" y1="17" x2="12" y2="21" />
        <circle cx="12" cy="10" r="2.5" />
        <path d="M12 5.5v1M12 13.5v1M7.5 10h1M15.5 10h1" />
      </>
    )
  },
  {
    view: 'schedules',
    label: '定时任务',
    icon: navIcon(
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3.2 2" />
      </>
    )
  },
  {
    view: 'mobile',
    label: '手机端',
    icon: navIcon(
      <>
        <rect x="6" y="2" width="12" height="20" rx="2" />
        <line x1="10" y1="18" x2="14" y2="18" />
      </>
    )
  },
  {
    view: 'notify',
    label: '通知',
    icon: navIcon(
      <>
        <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
        <path d="M13.7 21a2 2 0 0 1-3.4 0" />
      </>
    )
  }
]

/** 「更多」是展开组而不是页面：view 用不到，这里只在渲染时切换展开状态 */
const MORE_TOGGLE_ICON = navIcon(
  <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3" />
)

/** 菜单行尾的新建便签按钮：终端页的入口撤走后，这是唯一开便签窗口的地方 */
const openNoteWindow = (): void => {
  void window.clichilds.openNoteWindow().catch((error: unknown) => toastFail(ipcErrorText(error)))
}

interface Props {
  view: View
  onNav: (v: View) => void
  title: string
  desc?: string
  /** 页头右侧的操作按钮区 */
  actions?: ReactNode
  children: ReactNode
}

/**
 * 左侧导轨：收起/展开按钮 + 视图导航 + 按工作目录分组的任务。
 * 终端视图没有自绘标题栏（页卡栏充当标题栏），这时在顶部补一条同高的可拖动条。
 */
export function ShellRail(props: {
  view: View
  onNav: (v: View) => void
}): JSX.Element {
  const { cfg } = useSettings()
  const update = useUpdateState()
  const currentTaskDir = useCurrentTaskWorkDir()
  const targetWorkDir = currentTaskDir || cfg?.launch?.workDir || cfg?.workDirs[0] || ''
  const dirPendingMemoryCount = useDirPendingMemoryCount(targetWorkDir)
  const pendingCandidateCount = usePendingCandidateCount(targetWorkDir)
  const promptOptimizeReadyCount = usePromptOptimizeReadyCount()
  // 定时任务菜单行尾的最近触发时间：与定时任务页共用同一份整表推送
  const tasks = useScheduledTasks()
  const latestRun = latestRunAt(tasks)
  const dot = hasUnseenUpdate(update) ? UPDATE_VIEW : undefined
  const mobileError = hasMobileError(useMobileStatus())
  const [moreOpen, setMoreOpen] = useState(false)
  // 是否属于「更多」子菜单直接由清单推导，新增入口时不会漏改
  const moreActive = MORE_ITEMS.some((item) => item.view === props.view)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 悬停「更多」即向右弹出子菜单：清掉待关定时器，鼠标移向浮层的途中不误关 */
  const openMore = (): void => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
    setMoreOpen(true)
  }
  /** 移出后留一点延迟：给鼠标从按钮走到右侧浮层留出时间 */
  const scheduleCloseMore = (): void => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => setMoreOpen(false), 180)
  }
  useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
  }, [])
  // Esc 收起浮层
  useEffect(() => {
    if (!moreOpen) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMoreOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [moreOpen])

  const collapsed = useRailCollapsed()
  const width = useRailWidth()

  /** 菜单行尾的新建目录按钮：选择本地文件夹加入工作目录 */
  const handleAddDir = async (): Promise<void> => {
    try {
      const picked = await window.clichilds.dirPick()
      if (!picked) return
      const current = cfg ?? (await window.clichilds.configGet())
      if (current.workDirs.some((d) => sameDir(d, picked))) {
        toastFail('该工作目录已在列表中')
        return
      }
      const nextDirs = [...current.workDirs, picked]
      // 新目录置顶为默认选中（主项目），之前选过的目录保留在后面当子项目
      const kept = current.launch.workDirs.filter((d) => nextDirs.includes(d) && !sameDir(d, picked))
      const next: AppConfig = {
        ...current,
        workDirs: nextDirs,
        launch: {
          ...current.launch,
          // 从「工作目录」的 + 进来就是要在新目录开工：直接改成启动页的默认选中
          workDir: picked,
          workDirs: [picked, ...kept]
        }
      }
      await saveConfig(next)
      updateRailOpenDirs((old) => new Set([...old, dirKey(picked)]))
      toastOk(`已添加工作目录：${dirBase(picked)}`)
      props.onNav('launch')
    } catch (error: unknown) {
      toastFail(ipcErrorText(error))
    }
  }

  /** 循环切换下一个皮肤：paper -> light -> dark -> paper */
  const handleToggleTheme = async (): Promise<void> => {
    try {
      const current = cfg ?? (await window.clichilds.configGet())
      const curIdx = THEMES.findIndex((t) => t.id === current.theme)
      const nextItem = THEMES[(curIdx + 1) % THEMES.length]
      applyTheme(nextItem.id, current.palette)
      await saveConfig({ ...current, theme: nextItem.id })
      toastOk(`已切换皮肤：${nextItem.label}`)
    } catch (error: unknown) {
      toastFail(ipcErrorText(error))
    }
  }

  const currentTheme = cfg?.theme ?? 'paper'
  const curThemeIdx = THEMES.findIndex((t) => t.id === currentTheme)
  const currentThemeItem = THEMES[curThemeIdx >= 0 ? curThemeIdx : 0]
  const nextThemeItem = THEMES[(curThemeIdx >= 0 ? curThemeIdx + 1 : 1) % THEMES.length]

  /** 拖右边缘那 6px 调宽度：拖动中只改内存，松手才落盘 */
  const startResize = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = width
    const move = (ev: PointerEvent): void => setRailWidth(startWidth + ev.clientX - startX)
    const finish = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      persistRailWidth()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
  }

  return (
    <aside
      className={`shell-rail${collapsed ? ' is-collapsed' : ''}`}
      style={collapsed ? undefined : { flexBasis: `${width}px` }}
    >
      {!collapsed && (
        <div
          className="shell-rail-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整菜单宽度"
          title="拖动调整菜单宽度"
          onPointerDown={startResize}
        />
      )}
      {/* 暂时注释掉左侧导航栏折叠箭头图标
      <button
        type="button"
        className="shell-rail-toggle"
        aria-label={collapsed ? '展开菜单' : '收起菜单'}
        title={collapsed ? '展开菜单' : '收起菜单'}
        aria-expanded={!collapsed}
        onClick={toggleRailCollapsed}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={collapsed ? 'm10 6 6 6-6 6' : 'm14 6-6 6 6 6'} />
        </svg>
      </button>
      */}
      <div className="shell-rail-body" hidden={collapsed}>
        <nav className="shell-nav">
          {NAV_GROUPS.map((group, groupIndex) => (
            <div key={group.id} className="shell-nav-group">
              {groupIndex > 0 && <div className="shell-nav-divider" />}
              {group.title && <div className="shell-nav-group-title">{group.title}</div>}
              {group.items.map((n) => (
                <div key={n.view} className="shell-nav-item">
                  <button
                    className={`${props.view === n.view ? 'active' : ''}${dot === n.view ? ' has-dot' : ''}`}
                    onClick={() => props.onNav(n.view)}
                    aria-current={props.view === n.view ? 'page' : undefined}
                    aria-label={dot === n.view ? `${n.label}（有新版本）` : undefined}
                  >
                    {n.icon}
                    <span className="shell-nav-label">{n.label}</span>
                    {n.view === 'memory' && dirPendingMemoryCount > 0 && (
                      <span
                        className="shell-nav-badge"
                        title={`${dirBase(targetWorkDir) || '当前项目'} 共有 ${dirPendingMemoryCount} 个待总结会话`}
                      >
                        {dirPendingMemoryCount}
                      </span>
                    )}
                    {n.view === 'memory' && pendingCandidateCount > 0 && (
                      <span
                        className="shell-nav-dot"
                        title={`共有 ${pendingCandidateCount} 个待确认候选`}
                        aria-hidden="true"
                      />
                    )}
                    {n.view === 'knowledge' && promptOptimizeReadyCount > 0 && (
                      <span
                        className="shell-nav-dot"
                        title={`共有 ${promptOptimizeReadyCount} 个待确认优化草稿`}
                        aria-hidden="true"
                      />
                    )}

                    {dot === n.view && <span className="shell-nav-dot" aria-hidden="true" />}
                  </button>
                  {n.view === 'dirs' ? (
                    <button
                      type="button"
                      className="shell-nav-dir-add"
                      title="添加工作目录：选择本地文件夹"
                      aria-label="添加工作目录"
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleAddDir()
                      }}
                    >
                      {NOTE_ADD_ICON}
                    </button>
                  ) : null}
                  {n.view === 'notes' ? (
                    <button
                      type="button"
                      className="shell-nav-note-add"
                      title="新建便签：打开便签窗口写一条"
                      aria-label="新建便签"
                      onClick={(e) => {
                        e.stopPropagation()
                        openNoteWindow()
                      }}
                    >
                      {NOTE_ADD_ICON}
                    </button>
                  ) : null}
                </div>
              ))}
              {groupIndex === NAV_GROUPS.length - 1 ? (
                <div
                  className="shell-more"
                  onPointerEnter={openMore}
                  onPointerLeave={scheduleCloseMore}
                >
                  <div className="shell-nav-item">
                    <button
                      className={`${moreActive ? 'active' : ''}${mobileError ? ' has-dot' : ''}`}
                      aria-expanded={moreOpen}
                      aria-haspopup="menu"
                      onClick={openMore}
                      onFocus={openMore}
                      title={mobileError ? '手机端服务启动失败，请到「手机端」更换端口' : undefined}
                    >
                      {MORE_TOGGLE_ICON}
                      <span className="shell-nav-label">更多</span>
                      <span className={`shell-nav-caret${moreOpen ? ' open' : ''}`} aria-hidden="true">▾</span>
                      {mobileError && <span className="shell-nav-dot" aria-hidden="true" />}
                    </button>
                  </div>
                  {moreOpen ? (
                    <div className="shell-more-flyout" role="menu" onPointerEnter={openMore}>
                      {MORE_ITEMS.map((n) => (
                        <button
                          key={n.view}
                          type="button"
                          role="menuitem"
                          className={`shell-more-flyout-item${props.view === n.view ? ' active' : ''}${n.view === 'mobile' && mobileError ? ' has-dot' : ''}`}
                          onClick={() => { props.onNav(n.view); setMoreOpen(false) }}
                          aria-current={props.view === n.view ? 'page' : undefined}
                        >
                          {n.icon}
                          <span className="shell-nav-label">{n.label}</span>
                          {n.view === 'schedules' && latestRun !== null && (
                            <span className="shell-nav-time" title={`最近触发：${formatRunAt(latestRun)}`}>
                              {formatRunAtShort(latestRun)}
                            </span>
                          )}
                          {n.view === 'mobile' && mobileError && <span className="shell-nav-dot" aria-hidden="true" />}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))}
        </nav>
        <RailTasks />
        <div className="shell-rail-footer">
          <button
            type="button"
            className="shell-rail-footer-btn"
            title={`当前皮肤：${currentThemeItem.label}，点击切换为：${nextThemeItem.label}`}
            aria-label={`当前皮肤：${currentThemeItem.label}，点击切换为：${nextThemeItem.label}`}
            onClick={() => void handleToggleTheme()}
          >
            {THEME_PALETTE_ICON}
          </button>
          <button
            type="button"
            className={`shell-rail-footer-btn${props.view === 'ui' ? ' is-active' : ''}${dot === 'ui' ? ' has-dot' : ''}`}
            title={dot === 'ui' ? '系统设置（有新版本）' : '系统设置'}
            aria-label={dot === 'ui' ? '系统设置（有新版本）' : '系统设置'}
            onClick={() => props.onNav('ui')}
          >
            {SETTINGS_GEAR_ICON}
            {dot === 'ui' && <span className="shell-rail-footer-dot" aria-hidden="true" />}
          </button>
        </div>
      </div>
    </aside>
  )
}

/** 左侧导航栏 + 头部 + 内容（设置页共用外壳） */
export function AppShell(props: Props): JSX.Element {
  return (
    <div className="shell">
      <ShellRail view={props.view} onNav={props.onNav} />

      <div className="shell-main">
        <header className="shell-header">
          <div>
            <h1>{props.title}</h1>
            {props.desc ? <p className="sub">{props.desc}</p> : null}
          </div>
          <div className="spacer" />
          {props.actions}
        </header>
        <div className="shell-pane">{props.children}</div>
      </div>
    </div>
  )
}

export interface WindowBarProps {
  /** 当前已打开的顶级终端数 */
  openTerminalsCount?: number
  /** 当前是否正处于终端页面 */
  isTerminalActive?: boolean
  /** 点击终端图标时的回调 */
  onOpenTerminal?: () => void
  /** 点击任务图标时的回调（打开启动页） */
  onOpenLaunch?: () => void
}

/**
 * 自绘窗口顶部栏：无分割线，左侧 Logo 与名字，右侧最小化、最大化/还原、关闭按钮；
 * 中间空白与整栏支持窗口拖动，双击空白处切换最大化/还原。
 */
export function WindowBar(props?: WindowBarProps): JSX.Element {
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    void window.clichilds.windowIsMaximized().then(setMaximized)
    return window.clichilds.onWindowMaximizedChange(setMaximized)
  }, [])

  const handleMinimize = (): void => {
    void window.clichilds.windowMinimize()
  }

  const handleMaximize = (): void => {
    void window.clichilds.windowMaximize()
  }

  const handleClose = (): void => {
    void window.clichilds.windowClose()
  }

  return (
    <header className="window-bar" onDoubleClick={handleMaximize}>
      <div className="window-bar-brand">
        <img className="brand-mark" src={brandIcon} alt="MyClis" />
        <span className="window-bar-name">MyClis</span>
      </div>
      <div className="window-bar-drag" />
      <div className="window-controls">
        {props?.onOpenLaunch && (
          <button
            type="button"
            className="window-control-btn"
            onClick={(e) => {
              e.stopPropagation()
              props.onOpenLaunch?.()
            }}
            title="启动页"
            aria-label="启动页"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
              <path d="M9 6h11M9 12h11M9 18h11" />
              <path d="m3.5 6 1.2 1.2L7 4.8M3.5 12l1.2 1.2L7 10.8M3.5 18l1.2 1.2L7 16.8" />
            </svg>
          </button>
        )}
        {props?.onOpenTerminal && (
          <span className="window-control-term-wrap">
            <button
              type="button"
              className={`window-control-btn window-control-term${props.isTerminalActive ? ' is-active' : ''}`}
              onClick={(e) => {
                e.stopPropagation()
                props.onOpenTerminal?.()
              }}
              title={
                props.openTerminalsCount && props.openTerminalsCount > 0
                  ? `终端工作台（已打开 ${props.openTerminalsCount} 个终端）`
                  : '终端工作台'
              }
              aria-label="终端工作台"
            >
              <span className="window-control-term-icon-wrap">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <path d="m7 9 3 3-3 3M13 15h4" />
                </svg>
                {typeof props.openTerminalsCount === 'number' && props.openTerminalsCount > 0 ? (
                  <span className="window-control-term-badge">{props.openTerminalsCount}</span>
                ) : null}
              </span>
            </button>
            <ApprovalPendingBadge
              className="window-control-approval"
              onActivate={() => props.onOpenTerminal?.()}
            />
          </span>
        )}
        <button
          type="button"
          className="window-control-btn window-control-min"
          onClick={(e) => {
            e.stopPropagation()
            handleMinimize()
          }}
          title="最小化"
          aria-label="最小化"
        >
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" focusable="false">
            <path d="M0 5h10" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
          </svg>
        </button>
        <button
          type="button"
          className="window-control-btn window-control-max"
          onClick={(e) => {
            e.stopPropagation()
            handleMaximize()
          }}
          title={maximized ? '向下还原' : '最大化'}
          aria-label={maximized ? '向下还原' : '最大化'}
        >
          {maximized ? (
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" focusable="false">
              <path d="M2.5 2.5V0.5h7v7H7.5" fill="none" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" />
              <rect x="0.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" />
            </svg>
          ) : (
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" focusable="false">
              <rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" />
            </svg>
          )}
        </button>
        <button
          type="button"
          className="window-control-btn window-control-close"
          onClick={(e) => {
            e.stopPropagation()
            handleClose()
          }}
          title="关闭"
          aria-label="关闭"
        >
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" focusable="false">
            <path d="M0.5 0.5l9 9M9.5 0.5l-9 9" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
          </svg>
        </button>
      </div>
    </header>
  )
}
