import { useEffect, useCallback, useState } from 'react'
import type { CliId, SessionSummary, TerminalProgram } from '@shared/types'
import LauncherPage from './pages/LauncherPage'
import NotesPage from './pages/NotesPage'
import SettingsPage from './pages/SettingsPage'
import SshPage from './pages/SshPage'
import DatabasePage from './database/DatabasePage'
import ComputerPage from './pages/ComputerPage'
import MemoryPage from './pages/MemoryPage'
import ScheduledTasksPage from './pages/ScheduledTasksPage'
import PromptsPage from './pages/PromptsPage'
import { DatabaseHost } from './database/DatabaseHost'
import WelcomePage from './pages/WelcomePage'
import WorkbenchPage from './pages/WorkbenchPage'
import { applyTheme, saveConfig, useSessions, useSettings } from './store'
import { ErrorBoundary } from './components/ErrorBoundary'
import { ShellRail, WindowBar } from './components/AppShell'
import { toastFail, ToastHost } from './components/ToastHost'
import { ipcErrorText, sameDir } from './notes'
import { NewTabModal } from './components/NewTabModal'
import { TranscriptModal } from './components/TranscriptModal'
import type { TranscriptTab } from './components/TranscriptModal'
import { FlowRunner, TeamRunner } from './components/flow'
import NoteEditorPage from './pages/NoteEditorPage'
import PromptWindowPage from './pages/PromptWindowPage'
import MobilePage from './pages/MobilePage'
import NotificationPage from './pages/NotificationPage'
import type { View } from './components/AppShell'
import { SshGlobalHost } from './ssh'
import { NOTE_SESSION_EVENT } from './noteSessionNavigation'
import { useLocalNoteSelection } from './noteSelection'
import { buildHandoffText, handoffPrompt } from './handoff'
import { rememberMemoryWorkDir } from './memoryDir'
import { ConfirmDialog } from './components/ConfirmDialog'
import { ApprovalFloatBanner } from './components/approval'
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
import { setRailCurrentTaskWorkDir, setRailLaunchOpener, setRailSessionId, setRailTaskActions } from './railState'
import { sessionTaskDir } from './sessionDir'
import type { LaunchPrefill } from './launchPrefill'

/** 历史回放没有实时子终端：稳定的空数组避免每次渲染都让画布重算节点 */
const NO_LIVE_CHILDREN: SessionSummary[] = []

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
  /** 编排任务名：便签启动时由渲染层结构化计算，避免历史列表显示通用表头 */
  flowTask?: string
  noteIds?: string[]
  /** 勾选的便签里有不属于主工作目录的（便签页跨目录带入） */
  allowCrossDirNotes?: boolean
  /** 子项目目录：不在其中执行，只把绝对路径写进提示词并在任务栏并列展示 */
  extraWorkDirs?: string[]
  /** 编排流程 id（省略 = 普通会话） */
  flowId?: string
  /** CLI 团队 id（省略 = 普通会话） */
  teamId?: string
}

/** 便签窗口与主窗口同一份 index.html，靠 hash 区分（主进程开窗口时带 #/note） */
function isNoteWindow(): boolean {
  return window.location.hash === '#/note'
}

/** 知识库浮窗与主窗口同一份 index.html，靠 hash 区分（主进程开窗口时带 #/prompt） */
function isPromptWindow(): boolean {
  return window.location.hash === '#/prompt'
}

export default function App(): JSX.Element {
  const noteWindow = isNoteWindow()
  const promptWindow = isPromptWindow()
  useLocalNoteSelection()
  const { cfg, clis } = useSettings()
  const [view, setView] = useState<View | null>(null)
  const [active, setActive] = useState<Active | null>(null)
  /** 左侧导轨点开的历史会话：铺在主区看正文 */
  const [detail, setDetail] = useState<HistoryCard | null>(null)
  /** 便签页执行时带到新版启动工作台的预填；工作台读取后清空 */
  const [launchPrefill, setLaunchPrefill] = useState<LaunchPrefill | null>(null)
  /** 编排归档缺失时，用户选择回退到对话正文的会话 id */
  const [transcriptDetailId, setTranscriptDetailId] = useState<string | null>(null)
  /** 「用其他 CLI 继续」：待交接的会话页签，非空时弹选择器 */
  const [handoff, setHandoff] = useState<TranscriptTab | null>(null)
  /** 待二次确认的移除目标：历史记录没了就找不回来 */
  const [pendingRemove, setPendingRemove] = useState<HistoryCard | null>(null)
  /** 已访问过的菜单页：首次进入后常驻，切菜单只隐藏不卸载，选中项/草稿/翻页都保留 */
  const [visitedViews, setVisitedViews] = useState<View[]>([])
  useEffect(() => {
    if (!view) return
    setVisitedViews(prev => (prev.includes(view) ? prev : [...prev, view]))
  }, [view])
  // 当前 view 在 effect 落地前先算进渲染列表，避免首帧空白
  const visited = view && !visitedViews.includes(view) ? [...visitedViews, view] : visitedViews

  useEffect(() => {
    if (noteWindow) return
    void window.clichilds.configGet().then((c) => {
      applyTheme(c.theme, c.palette)
      // 知识库浮窗只需要主题，不进主窗口的启动路由
      if (promptWindow) return
      setView(c.workDirs.some((d) => d.trim()) ? 'launch' : 'welcome')
    })
  }, [noteWindow, promptWindow])

  // 便签窗口里「发送到 CLI 执行」拉起的会话：主进程推过来，直接打开那个终端
  useEffect(() => {
    if (noteWindow || promptWindow) return
    return window.clichilds.onSessionFocus(({ sessionId, workDir, cli, profileId }) => {
      setActive({ sessionId, workDir, cli, profileId })
    })
  }, [noteWindow, promptWindow])

  // 该控制「进入长期记忆页时默认看哪个项目」的记忆目录：所有会话切换入口最终都会改
  // active / detail，这里统一记一笔，记忆页挂载时按它回填。
  useEffect(() => {
    if (noteWindow || promptWindow) return
    const dir = active?.workDir || detail?.cwd
    if (dir) rememberMemoryWorkDir(dir)
  }, [noteWindow, promptWindow, active?.workDir, detail?.cwd])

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
    setActive({ sessionId: s.id, workDir: s.workDir, cli: s.cli, profileId: s.profileId, flowId: s.flowId })
  }
  /** 其它页面（如长期记忆）自行拉起会话后，把它直接带进终端，而不是跳到 CLI 编排页 */
  const openStartedSession = (session: { sessionId: string; workDir: string; profileId: string; cli: CliId }): void => {
    setDetail(null)
    setActive(session)
  }
  const launchSession = (
    workDir: string,
    profileId: string,
    cli: CliId,
    initialPrompt?: string,
    noteIds?: string[],
    extraWorkDirs?: string[],
    flowId?: string,
    teamId?: string,
    flowTask?: string,
    allowCrossDirNotes?: boolean
  ): void => setActive({ workDir, profileId, cli, initialPrompt, noteIds, allowCrossDirNotes, extraWorkDirs, flowId, teamId, flowTask })
  const resumeSession = (
    workDir: string,
    profileId: string,
    cli: CliId,
    nativeSessionId: string,
    flowId?: string,
    teamId?: string
  ): void => setActive({ workDir, profileId, cli, resumeSessionId: nativeSessionId, flowId, teamId })

  // 左侧导轨的任务区隔了好几层组件：动作与「当前在看哪个会话」走模块级状态，不逐层透传。
  // 两个出口只用到 setState，注册一次就够
  useEffect(() => {
    setRailTaskActions({
      onOpen: openSession,
      // 详情占的是主区：在终端里点历史任务就先退出终端视图（终端本身不杀）
      onDetail: (card) => {
        setActive(null)
        // 每次从列表进入都先尝试画布回放；只有归档缺失时才在详情内切换为正文
        setTranscriptDetailId(null)
        setDetail(card)
      }
    })
  }, [])
  useEffect(() => {
    setRailSessionId(active?.sessionId)
    setRailCurrentTaskWorkDir(active?.workDir || detail?.cwd)
  }, [active?.sessionId, active?.workDir, detail?.cwd])

  const sessions = useSessions()
  const [lastActive, setLastActive] = useState<Active | null>(null)

  useEffect(() => {
    if (active) {
      setLastActive(active)
    }
  }, [active])

  const openSessions = sessions.filter((s) => s.role === 'main' || s.role === 'shell')
  const openTerminalsCount = openSessions.length

  const handleToggleTerminal = (): void => {
    // 已经在终端页面时保持当前终端
    if (active) return

    // 如果有正在运行的终端
    if (openSessions.length > 0) {
      // 优先切回上次查看的终端（如果该终端依然存活）
      const canRestoreLast = lastActive?.sessionId && openSessions.some((s) => s.id === lastActive.sessionId)
      if (canRestoreLast && lastActive) {
        setDetail(null)
        setActive(lastActive)
        return
      }
      // 否则切换到列表中最新的一个存活终端
      const target = openSessions[openSessions.length - 1]
      setDetail(null)
      setActive({
        sessionId: target.id,
        workDir: target.workDir,
        cli: target.cli,
        profileId: target.profileId,
        plainLabel: target.profileLabel
      })
      return
    }

    // 没有打开的终端时，切换到启动工作台页面
    setDetail(null)
    setView('launch')
  }

  /** 进入新版启动工作台；带目录时把它设为启动页默认主项目（目录行的 + 与便签执行共用） */
  const openLaunchWorkbench = useCallback((dir?: string): void => {
    setDetail(null)
    setActive(null)
    setView('launch')
    if (!dir || !cfg) return
    // 统一写配置里的原始目录条目：便签侧目录可能只有大小写 / 尾分隔符不同
    const target = cfg.workDirs.find((item) => sameDir(item, dir))
    if (!target) return
    // 已经是唯一选中项就不必再写配置；否则落盘后启动页会跟随后端广播回到该目录
    if (cfg.launch.workDirs.length === 1 && sameDir(cfg.launch.workDirs[0], target)) return
    void saveConfig({ ...cfg, launch: { ...cfg.launch, workDir: target, workDirs: [target] } }).catch(
      (e: unknown) => toastFail(ipcErrorText(e))
    )
  }, [cfg])

  // 目录行的 + ：进入新版启动工作台，并把该目录设为默认选中（不再弹旧版启动表单）
  useEffect(() => {
    setRailLaunchOpener((dir) => openLaunchWorkbench(dir))
  }, [openLaunchWorkbench])

  /** 详情面板里「继续此会话」：仍然要按 CLI 档案与终端环境判一次能不能恢复 */
  const resumeDetail = (): void => {
    if (!detail || !cfg) return
    const profile = targetOf(detail, cfg, clis)
    const reason = reasonOf(detail, profile, clis, cfg.terminal)
    if (reason || !profile || !detail.nativeSessionId) return
    setDetail(null)
    // 恢复时要带上原来的编排/团队配置：引擎靠它们重建运行上下文，配置已被删掉就退回普通会话
    const record = detail.record
    const flowId =
      record?.flowId && cfg.flows.some((flow) => flow.id === record.flowId) ? record.flowId : undefined
    const teamId =
      record?.teamId && cfg.teams.some((team) => team.id === record.teamId) ? record.teamId : undefined
    resumeSession(detail.cwd, profile.id, profile.cli, detail.nativeSessionId, flowId, teamId)
  }

  /** 历史详情里「恢复会话并继续 / 重试」是否可用：不能恢复时把原因透给运行画布，别给点了没反应的按钮 */
  const flowResumeReason = detail && cfg
    ? detail.record?.flowId && !cfg.flows.some((flow) => flow.id === detail.record?.flowId)
      // 恢复会话时引擎按 flowId 找当前配置：编排已被删掉就恢复不出运行上下文，画布会直接退回普通会话
      ? '原编排配置已删除，无法恢复运行上下文'
      : reasonOf(detail, targetOf(detail, cfg, clis), clis, cfg.terminal)
    : ''

  /** 历史详情对应的落盘记录：画布回放的身份与产出都从这里取 */
  const detailRecord = detail?.record
  const detailTeamName = detailRecord?.teamId
    ? cfg?.teams?.find((team) => team.id === detailRecord.teamId)?.name
    : undefined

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
      cwd: tab.cwd,
      shell: tab.shell,
      wslDistro: tab.wslDistro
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
      toastFail(ipcErrorText(error))
    }
  }

  // 覆盖层是否打开：取自状态而不是 JSX 元素真值，常驻页据此判断自己是否真正可见
  const overlayOpen = Boolean(active || (detail && cfg))
  const overlay = active ? (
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
        flowTask={active.flowTask}
        noteIds={active.noteIds}
        allowCrossDirNotes={active.allowCrossDirNotes}
        extraWorkDirs={active.extraWorkDirs}
        flowId={active.flowId}
        teamId={active.teamId}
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
      <div className="shell-pane is-flush is-wide">
        {detail.record?.flowId && detail.role !== 'child' && transcriptDetailId !== detail.record.sessionId ? (
          // 编排会话的历史详情直接回放运行画布：运行上下文已卸载，改读会话目录里的归档。
          // 归档缺失/损坏时由空态回调切到下面的对话正文，不能把详情做成死路。
          <FlowRunner
            key={detail.record.sessionId}
            sessionId={detail.record.sessionId}
            sessions={[]}
            archive={{
              workDir: detail.record.workDir,
              workspaceSessionId: detail.record.workspaceSessionId ?? detail.record.sessionId
            }}
            onExit={() => setDetail(null)}
            onShowTranscript={() => setTranscriptDetailId(detail.record?.sessionId ?? null)}
            // 会话已结束（非实时）且档案/环境允许恢复时，失败节点才有「恢复会话并重试」入口
            onResumeSession={detail.live || flowResumeReason ? undefined : resumeDetail}
            resumeBlockedReason={flowResumeReason || undefined}
          />
        ) : detailRecord?.teamId && detail.role !== 'child' && !detail.live &&
          transcriptDetailId !== detailRecord.sessionId ? (
          // 团队会话的历史详情回放团队画布：运行上下文与终端都已销毁，
          // 只传 history.json 里的记录，节点/连线/产出都按快照重建。
          <TeamRunner
            key={`team-${detailRecord.sessionId}`}
            sessionId={detailRecord.sessionId}
            children={NO_LIVE_CHILDREN}
            historyChildren={detailRecord.children}
            historyMain={detailRecord}
            teamName={detailTeamName}
            onShowTranscript={() => setTranscriptDetailId(detailRecord.sessionId)}
          />
        ) : (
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
            taskDir={
              detail.record && !detail.dirMissing
                ? sessionTaskDir(detail.cwd, detail.record.workspaceSessionId ?? detail.record.sessionId)
                : undefined
            }
            onClose={() => setDetail(null)}
          />
        )}
      </div>
    </>
  ) : null

  /** 菜单页按 view 分别常驻：切菜单只切显隐，页面内部状态不丢 */
  const renderView = (current: View): JSX.Element => {
    if (current === 'welcome') return <WelcomePage onDone={() => setView('launch')} onSettings={() => setView('run')} />
    if (current === 'launch') return <LauncherPage onNav={setView} onLaunch={launchSession} prefill={launchPrefill} onPrefillConsumed={() => setLaunchPrefill(null)} />
    if (current === 'notes') return <NotesPage onNav={setView} onLaunchNotes={(payload) => { setLaunchPrefill(payload); openLaunchWorkbench(payload.workDir) }} />
    if (current === 'ssh') return <SshPage onNav={setView} />
    if (current === 'database') return <DatabasePage onNav={setView} />
    if (current === 'computer') return <ComputerPage onNav={setView} />
    // 常驻页面只有真正可见时才算 active：切菜单回来或关掉终端/详情覆盖层都算重新可见
    if (current === 'memory') return <MemoryPage onNav={setView} onOpenSession={openStartedSession} active={current === view && !overlayOpen} />
    if (current === 'schedules') return <ScheduledTasksPage onNav={setView} />
    if (current === 'knowledge') return <PromptsPage onNav={setView} />
    if (current === 'mobile') return <MobilePage onNav={setView} />
    if (current === 'notify') return <NotificationPage onNav={setView} />
    return <SettingsPage view={current} onNav={setView} onOpenTerminal={openDirTerminal} />
  }

  const page = !view ? (
    <div className="boot">加载中…</div>
  ) : (
    <>
      <div className="app-page-slots" hidden={overlayOpen}>
        {visited.map(current => <div className="app-page-slot" key={current} hidden={current !== view}>{renderView(current)}</div>)}
      </div>
      {overlay && <div className="app-page-slots">{overlay}</div>}
    </>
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

  // 知识库浮窗同样只有编辑这一件事
  if (promptWindow) {
    return (
      <div className="app-root">
        <div className="app-page">
          <ErrorBoundary label="知识库浮窗"><PromptWindowPage /></ErrorBoundary>
        </div>
        <ToastHost />
      </div>
    )
  }

  return (
    <div className="app-root">
      {/* 顶部标题栏常驻：终端页也保留它（页卡栏在它下面），窗口到处都能拖 */}
      {/* 任务图标回到启动页：收起终端视图与历史详情，终端本身不杀，可从任务面板再进 */}
      <WindowBar
        openTerminalsCount={openTerminalsCount}
        isTerminalActive={Boolean(active)}
        onOpenTerminal={handleToggleTerminal}
        onOpenLaunch={() => {
          setActive(null)
          setDetail(null)
          setView('launch')
        }}
      />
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
      <ToastHost />
      <ErrorBoundary label="Database 待处理面板">
        <DatabaseHost />
      </ErrorBoundary>
      <ErrorBoundary label="SSH 待处理面板">
        <SshGlobalHost />
      </ErrorBoundary>
      <ErrorBoundary label="审批浮层横幅">
        <ApprovalFloatBanner />
      </ErrorBoundary>
    </div>
  )
}
