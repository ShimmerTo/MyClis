import { useEffect, useState } from 'react'
import type { CliId, SessionSummary, TerminalProgram } from '@shared/types'
import LauncherPage from './pages/LauncherPage'
import NotesPage from './pages/NotesPage'
import SettingsPage from './pages/SettingsPage'
import SshPage from './pages/SshPage'
import DatabasePage from './database/DatabasePage'
import ComputerPage from './pages/ComputerPage'
import { DatabaseHost } from './database/DatabaseHost'
import WelcomePage from './pages/WelcomePage'
import WorkbenchPage from './pages/WorkbenchPage'
import { applyTheme, useSettings } from './store'
import { ErrorBoundary } from './components/ErrorBoundary'
import { ShellRail, WindowBar } from './components/AppShell'
import { toast, ToastHost } from './components/ToastHost'
import { ipcErrorText } from './notes'
import { NewTabModal } from './components/NewTabModal'
import { LaunchModal } from './components/LaunchModal'
import { TranscriptModal } from './components/TranscriptModal'
import type { TranscriptTab } from './components/TranscriptModal'
import NoteEditorPage from './pages/NoteEditorPage'
import type { View } from './components/AppShell'
import { SshGlobalHost } from './ssh'
import { NOTE_SESSION_EVENT } from './noteSessionNavigation'
import { useLocalNoteSelection } from './noteSelection'
import { buildHandoffText, handoffPrompt } from './handoff'
import { ConfirmDialog } from './components/ConfirmDialog'
import {
  cardName,
  cliLabel,
  dirBase,
  reasonOf,
  span,
  tabsOf,
  targetOf
} from './components/historyCards'
import type { HistoryCard } from './components/historyCards'
import { setRailLaunchOpener, setRailSessionId, setRailTaskActions } from './railState'

interface Active {
  /** 空 = 进入时新建会话；有值 = 复用在跑的会话 */
  sessionId?: string
  workDir: string
  cli: TerminalProgram
  profileId?: string
  /** 纯终端页卡的显示名（如 PowerShell） */
  plainLabel?: string
  /** 要恢复的 CLI 原生 session id（省略 = 新会话） */
  resumeSessionId?: string
  initialPrompt?: string
  noteIds?: string[]
  /** 子项目目录：不在其中执行，只把绝对路径写进提示词并在任务栏并列展示 */
  extraWorkDirs?: string[]
}

/** 便签窗口与主窗口同一份 index.html，靠 hash 区分（主进程开窗口时带 #/note） */
function isNoteWindow(): boolean {
  return window.location.hash === '#/note'
}

export default function App(): JSX.Element {
  const noteWindow = isNoteWindow()
  useLocalNoteSelection()
  const { cfg, clis } = useSettings()
  const [view, setView] = useState<View | null>(null)
  const [active, setActive] = useState<Active | null>(null)
  const [approvalTarget, setApprovalTarget] = useState<{ sessionId: string; container: HTMLDivElement } | null>(null)
  /** 左侧导轨点开的历史会话：铺在主区看正文 */
  const [detail, setDetail] = useState<HistoryCard | null>(null)
  /** 「用其他 CLI 继续」：待交接的会话页签，非空时弹选择器 */
  const [handoff, setHandoff] = useState<TranscriptTab | null>(null)
  /** 待二次确认的移除目标：历史记录没了就找不回来 */
  const [pendingRemove, setPendingRemove] = useState<HistoryCard | null>(null)
  /** 目录行「+」打开的启动弹窗：值为发起的目录，null = 关着 */
  const [launchDir, setLaunchDir] = useState<string | null>(null)

  useEffect(() => {
    if (noteWindow) return
    void window.clichilds.configGet().then((c) => {
      applyTheme(c.theme)
      setView(c.workDirs.some((d) => d.trim()) ? 'launch' : 'welcome')
    })
  }, [noteWindow])

  // 便签窗口里「发送到 CLI 执行」拉起的会话：主进程推过来，直接打开那个终端
  useEffect(() => {
    if (noteWindow) return
    return window.clichilds.onSessionFocus(({ sessionId, workDir, cli, profileId }) => {
      setActive({ sessionId, workDir, cli, profileId })
    })
  }, [noteWindow])

  useEffect(() => {
    const show = (): void => {
      setActive(null)
      setView('notes')
    }
    window.addEventListener(NOTE_SESSION_EVENT, show)
    return () => window.removeEventListener(NOTE_SESSION_EVENT, show)
  }, [])

  const openSession = (s: SessionSummary): void => {
    // 手动开的纯 shell 没有 CLI 会话可回，任务卡也不列它
    if (s.cli === 'shell') return
    // 从详情里进终端就把详情收掉，别在退出终端后又冒出来
    setDetail(null)
    setActive({ sessionId: s.id, workDir: s.workDir, cli: s.cli, profileId: s.profileId })
  }
  const launchSession = (
    workDir: string,
    profileId: string,
    cli: CliId,
    initialPrompt?: string,
    noteIds?: string[],
    extraWorkDirs?: string[]
  ): void => setActive({ workDir, profileId, cli, initialPrompt, noteIds, extraWorkDirs })
  const resumeSession = (workDir: string, profileId: string, cli: CliId, nativeSessionId: string): void =>
    setActive({ workDir, profileId, cli, resumeSessionId: nativeSessionId })

  // 左侧导轨的任务区隔了好几层组件：动作与「当前在看哪个会话」走模块级状态，不逐层透传。
  // 两个出口只用到 setState，注册一次就够
  useEffect(() => {
    setRailTaskActions({
      onOpen: openSession,
      // 详情占的是主区：在终端里点历史任务就先退出终端视图（终端本身不杀）
      onDetail: (card) => {
        setActive(null)
        setDetail(card)
      }
    })
  }, [])
  useEffect(() => {
    setRailSessionId(active?.sessionId)
  }, [active?.sessionId])

  // 目录行的 + ：弹启动弹窗并默认选中那个目录。启动菜单撤掉后，这是各目录起会话的入口
  useEffect(() => {
    setRailLaunchOpener((dir) => setLaunchDir(dir))
  }, [])

  /** 详情面板里「继续此会话」：仍然要按 CLI 档案与终端环境判一次能不能恢复 */
  const resumeDetail = (): void => {
    if (!detail || !cfg) return
    const profile = targetOf(detail, cfg, clis)
    const reason = reasonOf(detail, profile, clis, cfg.terminal)
    if (reason || !profile || !detail.nativeSessionId) return
    setDetail(null)
    resumeSession(detail.cwd, profile.id, profile.cli, detail.nativeSessionId)
  }

  /**
   * 「用其他 CLI 继续」：先把被交接会话的问答整理成 txt 落盘，
   * 再用选定的目录/CLI 开一个新会话，并把「当前任务完成的历史记录：<path>，请继续完成」投进去。
   */
  const continueWith = async (dir: string, pid: string, cliId: CliId): Promise<void> => {
    const tab = handoff
    if (!tab?.nativeSessionId) throw new Error('这条会话没记录原生 session id，读不到正文')
    const page = await window.clichilds.transcriptRead({
      cli: tab.cli,
      nativeSessionId: tab.nativeSessionId,
      cwd: tab.cwd
    })
    const text = buildHandoffText(
      { label: tab.label, cli: tab.cli, cwd: tab.cwd, nativeSessionId: tab.nativeSessionId },
      page
    )
    const { path } = await window.clichilds.handoffWrite({
      name: `${tab.label}-${tab.cwd ? dirBase(tab.cwd) : 'session'}`,
      text
    })
    launchSession(dir, pid, cliId, handoffPrompt(path))
    setHandoff(null)
  }

  /** 从目录卡片点击终端图标：直接在此目录下开一个 PowerShell 纯终端页卡，并切进终端页 */
  const openDirTerminal = async (dir: string): Promise<void> => {
    try {
      const id = await window.clichilds.termOpenShell(dir, 'powershell')
      setDetail(null)
      setActive({
        sessionId: id,
        workDir: dir,
        cli: 'shell',
        plainLabel: 'PowerShell'
      })
    } catch (error: unknown) {
      toast(ipcErrorText(error))
    }
  }

  const page = active ? (
    // 终端视图：左侧导轨常驻（任务区里点任务即可切换会话），右侧整幅是终端
    <>
      <ShellRail view={view ?? 'launch'} onNav={(v) => { setActive(null); setView(v) }} />
      <WorkbenchPage
        workDir={active.workDir}
        cli={active.cli}
        profileId={active.profileId}
        plainLabel={active.plainLabel}
        sessionId={active.sessionId}
        resumeSessionId={active.resumeSessionId}
        initialPrompt={active.initialPrompt}
        noteIds={active.noteIds}
        extraWorkDirs={active.extraWorkDirs}
        onApprovalTargetChange={setApprovalTarget}
        onMainSessionChange={(id) => setRailSessionId(id || undefined)}
        onBack={() => {
          // 只退出工作台：view 还停在进入前点的那页（启动/便签/SSH/…），返回就回到那页，不固定回启动页
          setActive(null)
        }}
      />
    </>
  ) : detail && cfg ? (
    // 历史会话详情：主区铺正文，左侧导轨继续留着切别的任务
    <>
      <ShellRail view={view ?? 'launch'} onNav={(v) => { setDetail(null); setView(v) }} />
      <div className="shell-pane is-flush">
        <TranscriptModal
          inline
          title={cardName(detail)}
          subtitle={`${cliLabel(detail.cli, clis)} · ${detail.model || '默认'} · ${span(detail.startedAt, detail.endedAt)}`}
          tabs={tabsOf(detail, clis)}
          onResume={detail.role === 'main' ? resumeDetail : undefined}
          resumeDisabledReason={
            detail.role === 'child'
              ? '子任务会话不支持继续'
              : reasonOf(detail, targetOf(detail, cfg, clis), clis, cfg.terminal)
          }
          onContinueOther={(t) => {
            setDetail(null)
            setHandoff(t)
          }}
          onRemove={detail.record ? () => setPendingRemove(detail) : undefined}
          onClose={() => setDetail(null)}
        />
      </div>
    </>
  ) : !view ? (
    <div className="boot">加载中…</div>
  ) : view === 'welcome' ? (
    <WelcomePage onDone={() => setView('launch')} onSettings={() => setView('run')} />
  ) : view === 'launch' ? (
    <LauncherPage onNav={setView} onLaunch={launchSession} />
  ) : view === 'notes' ? (
    <NotesPage onNav={setView} />
  ) : view === 'ssh' ? (
    <SshPage onNav={setView} />
  ) : view === 'database' ? (
    <DatabasePage onNav={setView} />
  ) : view === 'computer' ? (
    <ComputerPage onNav={setView} />
  ) : (
    <SettingsPage view={view} onNav={setView} onOpenTerminal={openDirTerminal} />
  )
  // 便签窗口只有编辑这一件事：不带标题栏、侧栏和各类全局宿主
  if (noteWindow) {
    return (
      <div className="app-root">
        <div className="app-page">
          <ErrorBoundary label="便签窗口"><NoteEditorPage /></ErrorBoundary>
        </div>
        <ToastHost />
      </div>
    )
  }

  return (
    <div className="app-root">
      {/* 顶部标题栏常驻：终端页也保留它（页卡栏在它下面），窗口到处都能拖 */}
      <WindowBar />
      <div className="app-page">
        <ErrorBoundary label="当前页面">{page}</ErrorBoundary>
      </div>
      {pendingRemove && (
        <ConfirmDialog
          title="移除历史会话"
          confirmText="移除"
          onCancel={() => setPendingRemove(null)}
          onConfirm={() => {
            void window.clichilds.historyDelete(pendingRemove.record?.sessionId ?? '').catch(() => undefined)
            setPendingRemove(null)
            setDetail(null)
          }}
        >
          将把「{cardName(pendingRemove)}」从历史列表里移除，之后不再显示
          （CLI 自己的会话文件不受影响，但这里记录的子任务关联会一起消失）。
        </ConfirmDialog>
      )}
      {handoff && cfg && (
        <NewTabModal
          title="用其他 CLI 继续"
          hint={`把「${handoff.label}」的提问与回复整理成 txt，再用新 CLI 接着做`}
          submitLabel="交接并启动"
          workDirs={cfg.workDirs.filter((d) => d.trim())}
          profiles={cfg.cliConfigs}
          clis={clis}
          defaultWorkDir={handoff.cwd ?? cfg.launch.workDir}
          defaultProfileId={cfg.launch.mainCliId}
          onStart={continueWith}
          onClose={() => setHandoff(null)}
        />
      )}
      {launchDir && cfg && (
        <LaunchModal
          defaultDir={launchDir}
          onClose={() => setLaunchDir(null)}
          onNav={(v) => {
            // 弹窗里的「管理 / 编辑配置」跳页：与导轨导航同样先退出终端与详情
            setLaunchDir(null)
            setActive(null)
            setDetail(null)
            setView(v)
          }}
          onLaunch={(workDir, profileId, cli, initialPrompt, noteIds, extraWorkDirs) => {
            launchSession(workDir, profileId, cli, initialPrompt, noteIds, extraWorkDirs)
            setLaunchDir(null)
          }}
        />
      )}
      <ToastHost />
      <ErrorBoundary label="Database 待处理面板">
        <DatabaseHost activeSessionId={active ? approvalTarget?.sessionId : undefined} inlineContainer={active ? approvalTarget?.container : null} />
      </ErrorBoundary>
      <ErrorBoundary label="SSH 待处理面板">
        <SshGlobalHost
          activeSessionId={active ? approvalTarget?.sessionId : undefined}
          inlineContainer={active ? approvalTarget?.container : null}
        />
      </ErrorBoundary>
    </div>
  )
}
