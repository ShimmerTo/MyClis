import { useEffect, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { hasUnseenUpdate, saveConfig, useSettings, useUpdateState } from '../store'
import type { AppConfig } from '@shared/types'
import { dirBase, dirKey, ipcErrorText, sameDir } from '../notes'
import {
  persistRailWidth,
  setRailWidth,
  toggleRailCollapsed,
  updateRailOpenDirs,
  useRailCollapsed,
  useRailWidth
} from '../railState'
import { RailTasks } from './RailTasks'
import { toast } from './ToastHost'
import '../theme/ssh-host.css'

const brandIcon = new URL('../../build/icon.png', import.meta.url).href

/** 有新版本且用户还没看过时，在「设置」导航项上点一个红点 */
const UPDATE_VIEW: View = 'ui'

/** 路由：welcome 只在首次使用（无任何配置）时出现，不进侧栏；launch 是初始主页但不进菜单，入口在目录行的 + */
export type View = 'welcome' | 'launch' | 'dirs' | 'run' | 'notes' | 'ui' | 'commands' | 'ssh' | 'database' | 'computer'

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
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M8 2.6v10.8M2.6 8h10.8" />
  </svg>
)

const NAV: { view: View; label: string; icon: JSX.Element }[] = [
  {
    view: 'dirs',
    label: '目录',
    icon: navIcon(
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    )
  },
  {
    view: 'run',
    label: 'CLI',
    icon: navIcon(
      <>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="m7 9 3 3-3 3M13 15h4" />
      </>
    )
  },
  {
    view: 'notes',
    label: '便签',
    icon: navIcon(
      <>
        <path d="M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11l5-5V5a2 2 0 0 0-2-2z" />
        <path d="M15 21v-4a2 2 0 0 1 2-2h4" />
      </>
    )
  },
  {
    view: 'ssh',
    label: 'SSH',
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
    view: 'commands',
    label: '命令',
    icon: navIcon(<path d="M13 2 4.5 13.5h6L11 22l8.5-11.5h-6L13 2z" />)
  },
  {
    view: 'computer',
    label: 'AI电脑控制',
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
    view: 'ui',
    label: '设置',
    icon: navIcon(
      <>
        <path d="M20 7h-9M14 17H5" />
        <circle cx="17" cy="17" r="3" />
        <circle cx="7" cy="7" r="3" />
      </>
    )
  }
]

/** 菜单行尾的新建便签按钮：终端页的入口撤走后，这是唯一开便签窗口的地方 */
const openNoteWindow = (): void => {
  void window.clichilds.openNoteWindow().catch((error: unknown) => toast(ipcErrorText(error)))
}

interface Props {
  view: View
  onNav: (v: View) => void
  title: string
  desc: string
  chips?: ReactNode
  /** 标题行右侧的操作按钮，与 h1 水平并排垂直居中展示 */
  titleAction?: ReactNode
  /** 页头右侧的操作按钮区，排在 chips 后面 */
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
  const dot = hasUnseenUpdate(update) ? UPDATE_VIEW : undefined
  const collapsed = useRailCollapsed()
  const width = useRailWidth()

  /** 菜单行尾的新建目录按钮：选择本地文件夹加入工作目录 */
  const handleAddDir = async (): Promise<void> => {
    try {
      const picked = await window.clichilds.dirPick()
      if (!picked) return
      const current = cfg ?? (await window.clichilds.configGet())
      if (current.workDirs.some((d) => sameDir(d, picked))) {
        toast('该工作目录已在列表中')
        return
      }
      const nextDirs = [...current.workDirs, picked]
      const nextLaunchDirs = current.launch.workDirs.filter((d) => nextDirs.includes(d))
      const next: AppConfig = {
        ...current,
        workDirs: nextDirs,
        launch: {
          ...current.launch,
          workDir: current.launch.workDir || picked,
          workDirs: nextLaunchDirs.length ? nextLaunchDirs : [picked]
        }
      }
      await saveConfig(next)
      updateRailOpenDirs((old) => new Set([...old, dirKey(picked)]))
      toast(`已添加工作目录：${dirBase(picked)}`)
    } catch (error: unknown) {
      toast(ipcErrorText(error))
    }
  }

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
          {NAV.map((n) => (
            <div key={n.view} className="shell-nav-item">
              <button
                className={`${props.view === n.view ? 'active' : ''}${dot === n.view ? ' has-dot' : ''}`}
                onClick={() => props.onNav(n.view)}
                aria-current={props.view === n.view ? 'page' : undefined}
                aria-label={dot === n.view ? `${n.label}（有新版本）` : undefined}
              >
                {n.icon}
                <span className="shell-nav-label">{n.label}</span>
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
        </nav>
        <RailTasks />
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
            <div className="shell-header-title">
              <h1>{props.title}</h1>
              {props.titleAction}
            </div>
            {props.desc ? <p className="sub">{props.desc}</p> : null}
          </div>
          <div className="spacer" />
          {props.chips}
          {props.actions}
        </header>
        <div className="shell-pane">{props.children}</div>
      </div>
    </div>
  )
}

export function Chips(props: { items: { text: string; ok?: boolean }[] }): JSX.Element {
  return (
    <div className="chips">
      {props.items.map((c) => (
        <span key={c.text} className={`chip ${c.ok ? 'ok' : ''}`}>
          {c.text}
        </span>
      ))}
    </div>
  )
}

/**
 * 自绘窗口顶部栏：无分割线，左侧 Logo 与名字，右侧最小化、最大化/还原、关闭按钮；
 * 中间空白与整栏支持窗口拖动，双击空白处切换最大化/还原。
 */
export function WindowBar(): JSX.Element {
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
