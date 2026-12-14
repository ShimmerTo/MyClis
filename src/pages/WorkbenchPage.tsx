import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import type {
  CliId,
  DockPanelKey,
  HistoryChild,
  Note,
  ReviewerLayout,
  SessionSummary,
  TerminalKind,
  TerminalProgram,
  UiConfig
} from '@shared/types'
import { latestHistoryChildren } from '@shared/children'
import { TranscriptModal } from '../components/TranscriptModal'
import { DOCK_WIDTH_DEFAULT, REVIEWER_LAYOUTS, TERMINALS, UI_ZOOM_DEFAULT } from '@shared/types'
import TerminalView, { TerminalStatus } from '../components/TerminalView'
import ReviewerPanel from '../components/ReviewerPanel'
import BootOverlay from '../components/BootOverlay'
import ToolIcon from '../components/ToolIcon'
import { OutputMaxDrawer, forgetOutputSession, useOutputSession } from '../components/OutputDrawer'
import type { OutputSession } from '../components/OutputDrawer'
import { useChanges } from '../components/ChangesDrawer'
import { useGitSession } from '../components/git/useGitSession'
import type { GitSession } from '../components/git/useGitSession'
import { GitMaxDrawer } from '../components/git/GitHosts'
import { NewTabModal } from '../components/NewTabModal'
import { ExplorerMaxDrawer, useExplorer } from '../components/explorer'
import { RightRail } from '../components/RightRail'
import { toast, toastFail } from '../components/ToastHost'
import { sameDir } from '../notes'
import { focusTerminal } from '../terminalPool'
import { saveConfig, startMainSession, useHistory, useNotes, useSessions, useSettings } from '../store'
import { PHASE_LABEL, isQuestionTool, outputState, runTime, shellLabel } from '../display'
import { sessionPermission } from '@shared/profile'
import { ApprovalPendingBadge } from '../ssh'
import { mountSshTerminal } from '../ssh/terminalPool'
import { setSshUi, useSshStore } from '../ssh/store'
import { useDatabase } from '../database/store'
import { clearDismissedSessionEnd, dismissSessionEnd, isSessionEndDot, useSessionEndTick } from '../sessionEndState'
import { requestRailLocate } from '../railState'
import { sessionTaskDir } from '../sessionDir'
import { FlowRunner, TeamRunner } from '../components/flow'

interface Props {
  workDir: string
  cli: TerminalProgram
  profileId?: string
  /** 纯终端页卡的显示名（如 PowerShell） */
  plainLabel?: string
  /** 复用在跑的会话（从启动页任务面板点进来时有值） */
  sessionId?: string
  /** 恢复某条历史会话（有值 = 新建 pty，但让 CLI resume 那个原生会话） */
  resumeSessionId?: string
  /** 启动就绪后自动投递的初始提示词（「用其他 CLI 继续」时带入） */
  initialPrompt?: string
  /** 编排任务名：便签启动时结构化传入，历史列表不显示通用表头 */
  flowTask?: string
  /** 初始提示词所含便签：启动时关联到主会话 */
  noteIds?: string[]
  /** 勾选的便签里有不属于主工作目录的（便签页跨目录带入） */
  allowCrossDirNotes?: boolean
  /** 子项目目录：不在其中执行，只写进提示词并在任务栏并列展示 */
  extraWorkDirs?: string[]
  /** CLI 编排流程 id（非空表示编排会话） */
  flowId?: string
  /** CLI 团队 id（非空表示团队会话） */
  teamId?: string
  onBack: () => void
  /** 当前页卡对应的主会话变了（切页卡 / 新会话就绪）：左侧导轨据此定位并选中它 */
  onMainSessionChange?: (sessionId: string) => void
}

const DEFAULT_UI: UiConfig = {
  reviewerLayout: 'pane',
  horizontalWidthMode: 'fixed',
  horizontalWidth: 480,
  verticalHeightMode: 'equal',
  verticalHeight: 320,
  paneColumns: 2,
  workbenchMode: 'tabs',
  // 与主进程 schema 的默认值保持一致
  outputDrawerHeight: 324,
  changesDrawerHeight: 378,
  dockWidth: DOCK_WIDTH_DEFAULT,
  dockPanel: null,
  dockExpandMode: 'inline',
  diffMode: 'unified',
  statusBarMode: 'always',
  autoOpenOutput: true,
  floatMaximized: false,
  zoom: UI_ZOOM_DEFAULT
}

/** 横向模式每个子终端的最小宽度：右栏放不下这么多格就向左挤压主终端（主终端保留 240px，见 .wb-body.horizontal .wb-main） */
const CHILD_MIN_W = 150
/** 窗格模式最多两排：装不下就自动加列，绝不出现第三排 */
const PANE_MAX_ROWS = 2
/**
 * Git 面板可见期间的变更清单兜底轮询：主进程的目录监听负责事件推送，
 * 这个间隔只兜住监听漏事件（WSL / 网络盘 / 监听失效）的情况
 */
const CHANGES_POLL_MS = 10_000

const dirBase = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p
const hiddenBySession = new Map<string, Set<string>>()
/** 一种展示形式下的拖动结果：右栏宽度 + 横向模式逐格拖出来的宽度 */
interface LayoutSizing {
  sideWidth: number
  childWidths: Record<string, number>
}
const DEFAULT_SIDE_W = 480
/**
 * 拖动后的宽度只属于当前主会话的 UI 状态：切页回来保留，不写进配置。
 * 按展示形式分桶 —— 纵向拖出来的右栏宽度不该被横向/窗格拿去用，切形式各用各的。
 */
const layoutBySession = new Map<string, Partial<Record<ReviewerLayout, LayoutSizing>>>()
type CanvasMode = 'flow' | 'team' | 'term'
/** 编排 / 团队会话的展示模式：画布或终端，按会话 id 记忆 */
const canvasModeBySession = new Map<string, CanvasMode>()

/** 标签最小描述：会话刚启动、还没出现在会话列表时也要能画出标签本身 */
interface TabDesc {
  id: string
  workDir: string
  /** 'shell' = 手动开的终端页卡（PowerShell / WSL / SSH），不参与 CLI 会话逻辑 */
  cli: CliId | 'shell'
  profileId?: string
  /** 纯终端页卡的显示名（SSH·连接名 / Shell 名）；CLI 会话不用它 */
  plainLabel?: string
  /** 托管 SSH 终端页卡：值是 SSH 服务的 terminalId，主区渲染远程终端视图而非 pty */
  sshTerminalId?: string
  /** CLI 编排流程 id */
  flowId?: string
  /** CLI 团队 id */
  teamId?: string
  /** 已在会话列表里见过一次：只有“确认过的”标签才会因为会话消失而被摘掉 */
  confirmed?: boolean
}
/** 标签顺序与描述跨页面返回保留；终端本身由 terminalPool 常驻，不受标签增删影响 */
const tabOrder: string[] = []
const tabDesc = new Map<string, TabDesc>()
function rememberTab(d: TabDesc): void {
  tabDesc.set(d.id, d)
  if (!tabOrder.includes(d.id)) tabOrder.push(d.id)
}
function forgetTab(id: string): void {
  const i = tabOrder.indexOf(id)
  if (i >= 0) tabOrder.splice(i, 1)
  tabDesc.delete(id)
  hiddenBySession.delete(id)
  layoutBySession.delete(id)
  canvasModeBySession.delete(id)
  forgetOutputSession(id)
}

/**
 * 执行页：浏览器式多标签。每个在跑的主 CLI 会话是一个标签，
 * 标签栏常驻顶部；「+」弹选择器新建，标签的 × 结束并关闭该会话。
 */
export default function WorkbenchPage({
  workDir,
  cli,
  profileId,
  plainLabel,
  sessionId,
  resumeSessionId,
  initialPrompt,
  flowTask,
  noteIds,
  allowCrossDirNotes,
  extraWorkDirs,
  flowId,
  teamId,
  onBack,
  onMainSessionChange
}: Props): JSX.Element {
  const [mainId, setMainId] = useState<string | null>(sessionId ?? null)
  // 切页卡要把「在看哪条会话」报上去：左侧导轨选中它、必要时展开它所在的目录
  useEffect(() => {
    if (mainId) onMainSessionChange?.(mainId)
  }, [mainId, onMainSessionChange])
  const [error, setError] = useState('')
  const [sideWidth, setSideWidth] = useState(DEFAULT_SIDE_W)
  const [childWidths, setChildWidths] = useState<Record<string, number>>({})
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(sessionId ? hiddenBySession.get(sessionId) : []))
  const [tabTick, setTabTick] = useState(0)
  useSessionEndTick()
  /** 「静默」判定的当前时间：输出停了之后主进程不再推会话，靠本地定时器驱动重算 */
  const [now, setNow] = useState(() => Date.now())
  const [pickOpen, setPickOpen] = useState(false)
  /** 「发送到 CLI」预选：保留便签的目录、勾选与上次执行档案 */
  const [pickNote, setPickNote] = useState<Note | null>(null)
  const [closingId, setClosingId] = useState<string | null>(null)
  const [gitBranch, setGitBranch] = useState<string | null>(null)
  const [stripErr, setStripErr] = useState('')
  /** 用户主动选择看原始输出的终端（error 阶段不再盖加载层） */
  const [revealed, setRevealed] = useState<string[]>([])
  /** 是否已经拉起过/接过第一个会话；没拉起前不能因为「列表为空」就回启动页 */
  const startedRef = useRef(false)

  const { cfg, setCfg, clis } = useSettings()
  const sessions = useSessions()
  const history = useHistory()

  // 启动或投递失败时加载层已挡住终端，再补一条 toast，收起面板后也能看到原因。
  // 每个终端只报一次，恢复运行后清掉记录，允许下一次失败再次提示。
  const failedNotified = useRef<Set<string>>(new Set())
  useEffect(() => {
    for (const term of sessions) {
      if (term.runtime.phase !== 'error') {
        failedNotified.current.delete(term.id)
        continue
      }
      if (failedNotified.current.has(term.id)) continue
      failedNotified.current.add(term.id)
      const label = term.manualName || term.title || term.profileLabel || term.cli
      toastFail(term.runtime.message || `${label} 启动失败`)
    }
  }, [sessions])
  const [historyChild, setHistoryChild] = useState<HistoryChild | null>(null)
  const [resumingChild, setResumingChild] = useState(false)
  // 同步锁拦住同一帧的连点；异步恢复结果不能打开到用户后来切换的主标签上。
  const childResumePending = useRef(false)
  const currentMainId = useRef<string | null | undefined>(mainId)
  useEffect(() => {
    currentMainId.current = mainId
    // undefined 表示已卸载；null 仅表示当前没有主标签，仍需清理恢复状态。
    return () => { currentMainId.current = undefined }
  }, [mainId])
  const { snapshot: sshSnapshot } = useSshStore()
  const { snapshot: dbSnapshot } = useDatabase()
  const notes = useNotes()
  const ui = cfg?.ui ?? DEFAULT_UI
  const output = useOutputSession(mainId, ui.autoOpenOutput !== false, ui.floatMaximized === true)
  // SSH 页卡的存活跟着 SSH 快照走：远程终端被关掉（连接断开/别处关闭）就摘掉对应标签
  useEffect(() => {
    if (!sshSnapshot) return
    const live = new Set(sshSnapshot.terminals.map((t) => t.id))
    let changed = false
    for (const id of [...tabOrder]) {
      const cur = tabDesc.get(id)
      if (!cur?.sshTerminalId || live.has(cur.sshTerminalId)) continue
      forgetTab(id)
      changed = true
    }
    if (changed) setTabTick((v) => v + 1)
  }, [sshSnapshot])
  /** 终端打开模式：页卡（常驻）/ 隐藏式卡片（鼠标移到顶部弹悬浮卡片） */
  const tabsMode = (ui.workbenchMode ?? 'tabs') !== 'hover'
  /** UI 偏好（抽屉高度、对比模式）改一次就落盘：下次启动会话时按上次的来 */
  const patchUi = (patch: Partial<UiConfig>): void => {
    if (!cfg) return
    const next = { ...cfg, ui: { ...cfg.ui, ...patch } }
    setCfg(next)
    void saveConfig(next).catch(() => undefined)
  }

  // 当前这组宽度属于哪种展示形式：null = 刚挂载还没按配置归位，此时不能回写，免得污染别的桶
  const ownedLayout = useRef<ReviewerLayout | null>(null)
  const layout = (cfg?.ui ?? DEFAULT_UI).reviewerLayout
  /** 读某个主会话在某种展示形式下的拖动结果 */
  const sizingOf = (id: string, kind: ReviewerLayout): LayoutSizing => {
    const saved = layoutBySession.get(id)?.[kind]
    return { sideWidth: saved?.sideWidth ?? DEFAULT_SIDE_W, childWidths: saved?.childWidths ?? {} }
  }
  /** 拖动结果回写：只写当前展示形式那一桶 */
  const rememberSizing = (id: string, kind: ReviewerLayout, sizing: LayoutSizing): void => {
    layoutBySession.set(id, { ...layoutBySession.get(id), [kind]: sizing })
  }

  useEffect(() => {
    if (!mainId || ownedLayout.current === null) return
    rememberSizing(mainId, ownedLayout.current, { sideWidth, childWidths })
  }, [mainId, sideWidth, childWidths])

  // 换展示形式 / 换主会话：换成那一桶自己的宽度（挂载时也会归位一次）
  useEffect(() => {
    if (!mainId) return
    ownedLayout.current = layout
    const saved = sizingOf(mainId, layout)
    setSideWidth(saved.sideWidth)
    setChildWidths(saved.childWidths)
  }, [mainId, layout])

  const main = sessions.find((s) => s.id === mainId)
  const mains = sessions.filter((s) => s.role === 'main')
  const activeWorkDir = main?.workDir ?? workDir
  // 任务目录跟着主会话身份走：纯终端页卡没有 workspaceSessionId，入口自动隐藏
  const taskDir = sessionTaskDir(activeWorkDir, main?.workspaceSessionId)
  /**
   * 画布归属只看「当前页卡自己的身份」：会话快照 > 页卡登记 > 启动参数。
   * flowId / teamId 是工作台启动入参，只对进入工作台时那一个会话成立，
   * 切页卡后绝不能拿旧入参给别的会话套画布。
   */
  const tabInfo = tabDesc.get(mainId ?? '')
  const launchOwnsCanvas = mainId !== null && mainId === sessionId
  const currentFlowId = main?.flowId || tabInfo?.flowId || (launchOwnsCanvas ? flowId : undefined)
  const currentTeamId = main?.teamId || tabInfo?.teamId || (launchOwnsCanvas ? teamId : undefined)
  // 单一优先级判据：编排优先于团队；状态栏按钮显隐与画布渲染共用它
  const supportedCanvas: CanvasMode = currentFlowId ? 'flow' : currentTeamId ? 'team' : 'term'
  const rememberedCanvas = mainId ? canvasModeBySession.get(mainId) : undefined
  const canvasMode: CanvasMode =
    mainId && supportedCanvas !== 'term' && rememberedCanvas !== 'term' ? supportedCanvas : 'term'
  const showFlowCanvas = canvasMode === 'flow'
  const showTeamCanvas = canvasMode === 'team'
  const toggleCanvasMode = (mode?: CanvasMode): void => {
    if (!mainId) return
    const next = mode ?? (canvasMode === 'term' ? supportedCanvas : 'term')
    canvasModeBySession.set(mainId, next)
    setTabTick((v) => v + 1)
  }
  const [activeDock, setActiveDock] = useState<DockPanelKey | null>(() => ui.dockPanel ?? null)
  // Git 面板真实可见：停靠栏选中 changes，且右栏没有被 SSH 页卡挤掉（与 RightRail 的渲染条件同判据）。
  // 不能用 useChanges 内部的 open —— 重启恢复 dockPanel、或切到没打开过的目录时 open=false 但面板是显示的
  const gitPanelVisible = Boolean(mainId) && !tabInfo?.sshTerminalId && activeDock === 'changes'
  // 变更清单跟着当前标签的工作目录走：面板可见时由本页持有主进程监听引用（与终端共存），
  // pollMs 只在可见期间作为漏事件的低频兜底
  const changes = useChanges(
    activeWorkDir,
    ui.diffMode === 'split',
    (v) => patchUi({ diffMode: v ? 'split' : 'unified' }),
    CHANGES_POLL_MS,
    true,
    ui.floatMaximized === true,
    gitPanelVisible
  )
  const git = useGitSession(changes)
  const explorer = useExplorer(activeWorkDir, ui.floatMaximized === true)

  // 当新产出发布且配置为自动展开时，联动展开停靠面板中的输出栏
  useEffect(() => {
    if (output.open && activeDock !== 'output') {
      setActiveDock('output')
    }
  }, [output.open])

  // 当终端点击路径或任务文档定位触发资源管理器打开时，联动切到停靠面板中的 explorer
  useEffect(() => {
    if (explorer.open && activeDock !== 'explorer') {
      setActiveDock('explorer')
    }
  }, [explorer.open, activeDock])

  const toggleDock = (key: DockPanelKey): void => {
    const next = activeDock === key ? null : key
    setActiveDock(next)
    changes.setOpen(next === 'changes')
    output.setOpen(next === 'output')
    explorer.setOpen(next === 'explorer')
    patchUi({ dockPanel: next })
  }
  // 整屏变更的「—」是整体收起：只关面板，保留整屏态；下次打开按同样的整屏方式回来
  // 不能复用 toggleDock —— 停靠面板被输出/资源管理器自动切走时，
  // toggle 会把 activeDock 切回 changes 并关掉别的面板，整屏反而关不掉
  const closeChangesPanel = (): void => {
    changes.setOpen(false)
    if (activeDock === 'changes') {
      setActiveDock(null)
      patchUi({ dockPanel: null })
    }
  }
  // 退出整屏必须落回可见的停靠面板（例如整屏期间停靠面板被别的面板顶掉），
  // 只把 maximized 置回 false 的话右侧可能什么都不显示，看起来跟把浮窗关掉了一样
  const changesSession: GitSession = {
    ...git,
    setMaximized: (value: boolean): void => {
      changes.setMaximized(value)
      // 仅用户主动点最大化/还原按钮写回全局默认（程序化收起走未包装的 setMaximized，不写）
      patchUi({ floatMaximized: value })
      if (!value && activeDock !== 'changes') {
        setActiveDock('changes')
        patchUi({ dockPanel: 'changes' })
      }
    }
  }
  // 输出整屏同理：还原后要落回可见的输出停靠面板
  const outputSession: OutputSession = {
    ...output,
    setMaximized: (value: boolean): void => {
      output.setMaximized(value)
      // 仅用户主动点最大化/还原按钮写回全局默认
      patchUi({ floatMaximized: value })
      if (!value && activeDock !== 'output') {
        setActiveDock('output')
        patchUi({ dockPanel: 'output' })
      }
    }
  }
  // 整屏「✕」是整体关闭：走未包装的 setMaximized，避免先切到停靠面板又立刻被收掉
  const closeOutputPanel = (): void => {
    output.setMaximized(false)
    output.setOpen(false)
    if (activeDock === 'output') {
      setActiveDock(null)
      patchUi({ dockPanel: null })
    }
  }
  // 资源管理器整屏同理：还原后落回可见的停靠面板，并写回全局最大化记忆
  const explorerSession = {
    ...explorer,
    setMaximized: (value: boolean): void => {
      explorer.setMaximized(value)
      patchUi({ floatMaximized: value })
      if (value) {
        // 停靠面板可能由持久化的 activeDock 直接恢复（open 初值是 false），
        // 只置 maximized 会让整屏的渲染条件不成立，按钮看起来完全没反应
        if (!explorer.open) explorer.setOpen(true)
        return
      }
      if (activeDock !== 'explorer') {
        setActiveDock('explorer')
        patchUi({ dockPanel: 'explorer' })
      }
    }
  }
  // 整屏「✕」是整体关闭：清掉整屏态与打开态，停靠面板一并收起
  const closeExplorerPanel = (): void => {
    explorer.setMaximized(false)
    explorer.setOpen(false)
    if (activeDock === 'explorer') {
      setActiveDock(null)
      patchUi({ dockPanel: null })
    }
  }
  // 当工作目录变化时异步查 Git 分支（不必阻塞）
  useEffect(() => {
    setGitBranch(null)
    window.clichilds.gitBranch(activeWorkDir).then(setGitBranch).catch(() => null)
  }, [activeWorkDir])

  // 切换分支 / 合并 / 拉取后主进程会推一次变更清单，顺带把状态栏分支名刷新
  useEffect(() => {
    if (!activeWorkDir) return
    let alive = true
    const off = window.clichilds.onGitChanges((payload) => {
      if (!alive || payload.workDir !== activeWorkDir) return
      window.clichilds
        .gitBranch(activeWorkDir)
        .then((branch) => {
          if (alive) setGitBranch(branch)
        })
        .catch(() => undefined)
    })
    return () => {
      alive = false
      off()
    }
  }, [activeWorkDir])

  // 页卡「静默加粗」需要自己走时钟：终端不输出时没有任何会话推送，只有定时器能推动重算
  useEffect(() => {
    if (!tabsMode) return
    const timer = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(timer)
  }, [tabsMode])

  // 子任务终端挂在主会话下；手动开的纯 shell 是独立页卡，不进子终端区
  const children = sessions
    .filter((s) => s.role === 'child' && (mainId ? s.parentTermId === mainId : s.workDir === activeWorkDir))
    .sort((a, b) => a.startedAt - b.startedAt || (a.index ?? 0) - (b.index ?? 0))
  const historicalChildren = latestHistoryChildren(history.find((record) => record.sessionId === mainId)?.children ?? [])
    .filter((child) => !children.some((live) => live.id === child.termId ||
      (!!child.nativeSessionId && live.cli === child.cli && live.nativeSessionId === child.nativeSessionId)))
  const visibleChildren = children.filter((child) => !hidden.has(child.id))
  /** 全局还在跑的子终端与手动终端数：主会话都结束后，靠它判断要不要留在执行页 */
  const runningChildren = sessions.filter((s) => s.role !== 'main').length

  const setHiddenIds = (next: Set<string>): void => {
    setHidden(next)
    if (mainId) hiddenBySession.set(mainId, new Set(next))
  }

  /**
   * 返回进入工作台前的那个页面（由 App 保留的 view 决定）。主会话、子任务与手动开的
   * 终端页卡都留在后台继续跑 —— 页卡跨页面保留，回来还有入口能点回去。
   */
  const goBack = (): void => {
    onBack()
  }

  /** 切换标签：布局与隐藏集合按各自会话恢复，终端本身常驻不重建；
   *  from = 刚被关掉的标签，不再把它的布局写回去 */
  const activate = (id: string, from?: string): void => {
    dismissSessionEnd(id)
    if (id === mainId) return
    const prev = from ?? mainId
    if (prev && prev !== id && tabOrder.includes(prev)) {
      // 旧标签的宽度写回它当时用的那种展示形式，别把纵向拖的宽度算到窗格头上
      if (ownedLayout.current) rememberSizing(prev, ownedLayout.current, { sideWidth, childWidths })
      hiddenBySession.set(prev, new Set(hidden))
    }
    setMainId(id)
    setHistoryChild(null)
    // 新标签按**当前**展示形式取它自己那一桶
    const saved = sizingOf(id, layout)
    ownedLayout.current = layout
    setSideWidth(saved.sideWidth)
    setChildWidths(saved.childWidths)
    setHidden(new Set(hiddenBySession.get(id) ?? []))
  }

  // 启动入口：从启动页进来（新建 / 复用 / 恢复）只负责第一个标签
  useEffect(() => {
    if (sessionId) {
      startedRef.current = true
      rememberTab({
        id: sessionId,
        workDir,
        cli,
        profileId,
        plainLabel: plainLabel ?? (cli === 'shell' ? 'PowerShell' : undefined),
        flowId,
        teamId,
        confirmed: true
      })
      setMainId(sessionId)
      setTabTick((v) => v + 1)
      requestRailLocate(sessionId)
      return
    }
    if (!profileId) {
      setError('缺少主 CLI 设置')
      return
    }
    let alive = true
    startMainSession({ workDir, profileId, resumeSessionId, initialPrompt, flowTask, noteIds, allowCrossDirNotes, extraWorkDirs, flowId, teamId })
      .then((id) => {
        if (!alive) return
        startedRef.current = true
        rememberTab({ id, workDir, cli, profileId, flowId, teamId })
        setMainId(id)
        setTabTick((v) => v + 1)
        requestRailLocate(id)
      })
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)))
    // 离开本页不再杀终端：会话留在后台，启动页任务面板可继续进入
    return () => {
      alive = false
    }
  }, [workDir, profileId, sessionId, resumeSessionId, initialPrompt, flowTask, noteIds, allowCrossDirNotes, extraWorkDirs, flowId, teamId, cli, plainLabel])

  // 后台还在跑的主会话也补成标签，并对齐目录/档案；手动开的终端页卡一并补齐；已退出的摘掉
  useEffect(() => {
    let changed = false
    const alive = new Set<string>()
    for (const s of sessions) {
      if (s.role === 'shell') {
        // 纯终端页卡：标签由发起处先登记，这里等会话列表确认它真的活着
        alive.add(s.id)
        const cur = tabDesc.get(s.id)
        const plain = s.profileLabel ?? shellLabel(s.shell)
        if (!cur) {
          rememberTab({ id: s.id, workDir: s.workDir, cli: 'shell', plainLabel: plain, confirmed: true })
          changed = true
        } else if (!cur.confirmed || cur.workDir !== s.workDir || cur.plainLabel !== plain) {
          tabDesc.set(s.id, {
            id: s.id,
            workDir: s.workDir,
            cli: 'shell',
            plainLabel: plain,
            confirmed: true
          })
          changed = true
        }
        continue
      }
      if (s.role !== 'main') continue
      alive.add(s.id)
      const cur = tabDesc.get(s.id)
      if (!cur) {
        rememberTab({
          id: s.id,
          workDir: s.workDir,
          cli: s.cli,
          profileId: s.profileId,
          flowId: s.flowId,
          teamId: s.teamId,
          confirmed: true
        })
        changed = true
      } else if (
        !cur.confirmed ||
        cur.workDir !== s.workDir ||
        cur.cli !== s.cli ||
        cur.flowId !== s.flowId ||
        cur.teamId !== s.teamId
      ) {
        tabDesc.set(s.id, {
          id: s.id,
          workDir: s.workDir,
          cli: s.cli,
          profileId: s.profileId ?? cur.profileId,
          flowId: s.flowId ?? cur.flowId,
          teamId: s.teamId ?? cur.teamId,
          confirmed: true
        })
        changed = true
      }
    }
    for (const id of [...tabOrder]) {
      if (alive.has(id)) continue
      const cur = tabDesc.get(id)
      // 还没被会话列表确认过的标签先留着：工作台刚挂载时列表可能是空的（或缓存未命中），
      // 此时摘标签会把刚点进来的会话直接弹回启动页
      if (!cur || !cur.confirmed) continue
      // SSH 页卡不在 pty 会话列表里，它的存活由 SSH 快照的 terminals 决定，不在这里摘
      if (cur.sshTerminalId) continue
      forgetTab(id)
      changed = true
    }
    if (changed) setTabTick((v) => v + 1)
  }, [sessions])

  // 当前标签的会话自己退出了（异常退出 / 别处结束）：切到相邻标签；一个主会话都不剩时交给下面的兜底
  useEffect(() => {
    if (!mainId || tabOrder.includes(mainId)) return
    const next = tabOrder[0] ?? null
    if (next) activate(next)
    else setMainId(null)
  }, [tabTick, mainId])

  // 只有确认没有任何会话（主 CLI 或子终端）在跑时才回启动页，
  // 否则关掉一个标签就被弹回启动页，或后台还有子终端在跑时会误判成「全结束」
  useEffect(() => {
    if (!startedRef.current || mainId || tabOrder.length > 0 || sessions.length > 0) return
    onBack()
  }, [sessions, mainId, tabTick])

  /** 结束一个标签：杀掉它的主终端与其名下子终端，再关闭标签；SSH 页卡关的是远程终端 */
  const closeTab = (id: string): void => {
    const desc = tabDesc.get(id)
    if (desc?.sshTerminalId) {
      void window.clichilds.ssh.terminalClose(desc.sshTerminalId).catch(() => undefined)
    } else {
      window.clichilds.termKill(id)
    }
    const idx = tabOrder.indexOf(id)
    forgetTab(id)
    clearDismissedSessionEnd(id)
    setClosingId(null)
    if (id === mainId) {
      const next = tabOrder[idx] ?? tabOrder[idx - 1] ?? tabOrder[0] ?? null
      if (next) {
        activate(next, id)
        requestRailLocate(next)
      } else {
        setMainId(null)
      }
    }
    setTabTick((v) => v + 1)
  }

  /** 「+」新建标签：拉起新主会话并切过去；勾选的便签作为首条消息投递 */
  const startNewTab = async (
    dir: string,
    pid: string,
    cliId: CliId,
    initialPrompt?: string,
    noteIds?: string[],
    _flowId?: string,
    _teamId?: string,
    flowTask?: string
  ): Promise<void> => {
    const id = await startMainSession({ workDir: dir, profileId: pid, fresh: true, initialPrompt, flowTask, noteIds })
    rememberTab({ id, workDir: dir, cli: cliId, profileId: pid })
    activate(id)
    requestRailLocate(id)
    setTabTick((v) => v + 1)
    setPickOpen(false)
    setPickNote(null)
  }

  const beginDrag = (
    event: ReactPointerEvent<HTMLElement>,
    update: (deltaX: number) => void
  ): void => {
    event.preventDefault()
    const startX = event.clientX
    const move = (e: PointerEvent): void => update(e.clientX - startX)
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      document.body.classList.remove('pane-dragging')
    }
    document.body.classList.add('pane-dragging')
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up, { once: true })
  }

  const closeChild = (id: string): void => {
    window.clichilds.termKill(id)
  }

  /** 重开一个子终端：主进程先杀掉旧进程再按同一任务拉起新终端；失败（台账已不在）在顶部条上报出 */
  const restartChild = (id: string): void => {
    setStripErr('')
    window.clichilds
      .termRestart(id)
      .catch((e: unknown) => setStripErr(e instanceof Error ? e.message : String(e)))
  }

  /** 状态栏弹层里点一个子终端：取消隐藏并聚焦；本来可见的就滚到可视区 */
  const openChild = (id: string): void => {
    setHidden((old) => {
      if (!old.has(id)) return old
      const next = new Set(old)
      next.delete(id)
      if (mainId) hiddenBySession.set(mainId, new Set(next))
      return next
    })
    // 取消隐藏要等新面板挂载、xterm 重新 attach 完，聚焦才有落点
    window.setTimeout(() => {
      if (currentMainId.current !== mainId) return
      focusTerminal(id)
      document.querySelector(`[data-child-id="${id}"]`)?.scrollIntoView({ block: 'nearest' })
    }, 0)
  }

  /** 历史项直接恢复原生子终端；绝不走重投旧任务的 termRestart。 */
  const resumeHistoryChild = (child: HistoryChild): void => {
    const live = children.find((s) => s.role === 'child' && (s.id === child.termId ||
      (!!child.nativeSessionId && s.cli === child.cli && s.nativeSessionId === child.nativeSessionId)))
    if (live) {
      setHistoryChild(null)
      openChild(live.id)
      return
    }
    if (!mainId || childResumePending.current) return
    const parentId = mainId
    childResumePending.current = true
    setResumingChild(true)
    setStripErr('')
    void window.clichilds.childResume(parentId, child.termId)
      .then(({ termId }) => {
        if (currentMainId.current !== parentId) return
        setHistoryChild(null)
        openChild(termId)
      })
      .catch((e: unknown) => {
        console.error('恢复历史子 CLI 失败', e)
        if (currentMainId.current !== parentId) return
        setStripErr(`恢复子 CLI 失败：${e instanceof Error ? e.message : String(e)}`)
        // 恢复失败仍可读原对话，并保留重试入口。
        setHistoryChild(child)
      })
      .finally(() => {
        childResumePending.current = false
        if (currentMainId.current !== undefined) setResumingChild(false)
      })
  }

  /** 用系统原生终端窗口打开一份同样的：失败（终端已结束、Shell 缺失）在顶部条上报出来 */
  const openExternal = (id: string): void => {
    setStripErr('')
    window.clichilds
      .termOpenExternal(id)
      .catch((e: unknown) => setStripErr(e instanceof Error ? e.message : String(e)))
  }

  /** 开一个纯终端页卡（PowerShell / WSL），不参与 CLI 会话逻辑 */
  const openShellTab = (kind?: TerminalKind): void => {
    setStripErr('')
    window.clichilds
      .termOpenShell(activeWorkDir, kind)
      .then((id) => {
        rememberTab({ id, workDir: activeWorkDir, cli: 'shell', plainLabel: shellLabel(kind ?? cfg?.terminal ?? 'powershell') })
        activate(id)
        requestRailLocate(id)
        setTabTick((v) => v + 1)
      })
      .catch((e: unknown) => setStripErr(e instanceof Error ? e.message : String(e)))
  }

  /**
   * 用已配置的 SSH 连接开一个终端页卡：复用 SSH 管理的托管终端（密码/私钥在连接配置里自动认证，
   * 不再让用户在终端里手敲密码）。需要输密码或确认指纹时先弹对应对话框，连上后自动开终端；
   * 已有「本机手动」的已连接 runtime 直接复用，不重复建连接。
   */
  const openSshTab = (connection: { id: string; name: string }): void => {
    setStripErr('')
    void (async () => {
      const snapshot = await window.clichilds.ssh.getSnapshot()
      const human = snapshot.connections.filter((runtime) => runtime.connectionId === connection.id && !runtime.scopeId)
      let runtimeId = human.find((runtime) => runtime.state === 'connected')?.id
      if (!runtimeId) {
        const info = await window.clichilds.ssh.connect({ connectionId: connection.id })
        if (info.state === 'failed') throw new Error(info.error?.message ?? '连接失败，请检查地址、端口和登录方式')
        if (info.state === 'connected') {
          runtimeId = info.id
        } else {
          // 停在等密码/等指纹：把对应挑战弹出来（SshGlobalHost 渲染），完成后这里接着开终端
          const latest = await window.clichilds.ssh.getSnapshot()
          const challenge = latest.challenges.find((item) => item.connectionId === connection.id)
          if (challenge) {
            setSshUi({ challengeId: challenge.id })
            toast(`正在等待「${connection.name}」完成登录，连上后自动打开终端`)
          }
          const settled = await waitSshConnected(connection.id, 60_000)
          if (settled === 'failed') throw new Error('连接失败，请到 SSH 页面查看原因')
          if (settled !== 'connected') return
          runtimeId = settled
        }
      }
      const terminal = await window.clichilds.ssh.terminalOpen(runtimeId)
      const id = `ssh-${connection.id}-${Date.now()}`
      rememberTab({ id, workDir: activeWorkDir, cli: 'shell', plainLabel: `SSH·${connection.name}`, sshTerminalId: terminal.id })
      activate(id)
      requestRailLocate(id)
      setTabTick((v) => v + 1)
    })().catch((e: unknown) => setStripErr(`SSH 连接失败：${e instanceof Error ? e.message : String(e)}`))
  }

  const doneCount = children.filter((child) => child.done).length
  const mainLabel = main?.profileLabel ?? cli
  const isPlainMain = tabDesc.get(mainId ?? '')?.cli === 'shell' || main?.cli === 'shell' || main?.role === 'shell'
  // 主终端在 CLI 就绪前先显示加载层：此时不挂载 xterm，启动命令行不会出现在界面里。纯终端页卡无需遮罩。
  const mainConcealed =
    !isPlainMain &&
    !!main &&
    (main.runtime.phase === 'booting' ||
      main.runtime.phase === 'delivering' ||
      (main.runtime.phase === 'error' && !revealed.includes(main.id)))
  const horizontal = layout === 'horizontal'
  const pane = layout === 'pane'
  const paneColumns = Math.round(ui.paneColumns)
  // 窗格：最多两排。设定列数装不下就自动加列（5 个且列数 2 → 上 3 下 2），最后一排不满时占满整排
  const paneRows = ((): SessionSummary[][] => {
    if (!pane || visibleChildren.length === 0) return []
    const rows = Math.min(PANE_MAX_ROWS, Math.max(1, Math.ceil(visibleChildren.length / paneColumns)))
    const first = Math.ceil(visibleChildren.length / rows)
    // 只有一格时第二排是空的：必须扔掉，否则空排会白占一半高度
    return [visibleChildren.slice(0, first), visibleChildren.slice(first)].filter((row) => row.length > 0)
  })()
  /** 窗格实际占的列数：右栏最小宽度按最宽的一排算 */
  const paneRowColumns = paneRows[0]?.length ?? 0
  // 横向 / 窗格：右栏至少要放得下「每格 150px」；不够就靠这个 min-width 把主终端往左挤，绝不出现右栏内的横向滚动条
  const sideStyle: CSSProperties = {
    width: `${sideWidth}px`,
    ...(horizontal || pane
      ? {
          minWidth: `${Math.max(
            320,
            (horizontal ? visibleChildren.length : paneRowColumns) * CHILD_MIN_W
          )}px`
        }
      : {})
  }
  // 横向：每格最小 150px；设定宽度（或手动拖出来的宽度）只当上限，右栏放不下时各格一起收窄
  // 纵向：均分高度，或按设定高度定死（超出由右栏滚动）
  const panelStyle = (id: string): CSSProperties | undefined => {
    if (horizontal) {
      const max = childWidths[id] ?? (ui.horizontalWidthMode === 'fixed' ? ui.horizontalWidth : null)
      const base: CSSProperties = { flex: '1 1 0', minWidth: `${CHILD_MIN_W}px` }
      return max ? { ...base, maxWidth: `${max}px` } : base
    }
    if (layout === 'vertical' && ui.verticalHeightMode === 'fixed') {
      return { flex: '0 0 auto', height: `${Math.round(ui.verticalHeight)}px`, minHeight: 0 }
    }
    return undefined
  }

  /** 一个子终端卡片：三种布局共用同一份，只有外层容器决定它怎么排 */
  const renderChild = (child: SessionSummary): JSX.Element => (
    <ReviewerPanel
      key={child.id}
      info={child}
      done={!!child.done}
      resultFile={child.resultFile}
      style={panelStyle(child.id)}
      onClose={closeChild}
      onRestart={restartChild}
      onOpenExternal={openExternal}
      onMinimize={(id) => {
        const next = new Set(hidden)
        next.add(id)
        setHiddenIds(next)
      }}
      onResizeStart={horizontal ? (event, id) => {
        // equal 模式下没有存过宽度，就以面板当前实际宽度为起点，拖完这一格改成固定宽度
        const box = event.currentTarget.parentElement?.getBoundingClientRect()
        const start = childWidths[id] ?? box?.width ?? ui.horizontalWidth
        beginDrag(event, (delta) => setChildWidths((old) => ({
          ...old,
          [id]: Math.max(CHILD_MIN_W, Math.min(1600, start + delta))
        })))
      } : undefined}
    />
  )

  const tabs = tabOrder
    .map((id) => ({ id, desc: tabDesc.get(id), info: sessions.find((s) => s.id === id) }))
    .filter((t): t is { id: string; desc: TabDesc; info: SessionSummary | undefined } => !!t.desc)
  const closingDesc = closingId ? tabDesc.get(closingId) : undefined
  const closingChildren = closingId
    ? sessions.filter((s) => s.role === 'child' && s.parentTermId === closingId)
    : []
  // 「发送到 CLI」的便签目录可能已不在配置里（孤儿目录）：补进选择列表，否则预选目录选不中
  const pickDirs = ((): string[] => {
    const list = cfg?.workDirs.filter((d) => d.trim()) ?? []
    if (!pickNote) return list
    return list.some((d) => sameDir(d, pickNote.workDir)) ? list : [pickNote.workDir, ...list]
  })()
  const noteProfile = cfg?.cliConfigs.find((profile) => profile.id === pickNote?.execution?.profileId &&
    clis.some((status) => status.id === profile.cli && status.installed))

  return (
    <div className={`workbench ${tabsMode ? 'tabs-mode' : 'hover-mode'}`}>
      {tabsMode && (
      <div className="wb-tabstrip">
        <div className="wb-tabs">
          {tabs.map((t) => {
            const plain = t.desc.cli === 'shell' || t.info?.cli === 'shell' || t.info?.role === 'shell'
            const label = plain
              ? t.info?.profileLabel ?? t.desc.plainLabel ?? '终端'
              : t.info?.profileLabel ?? t.desc.cli
            const phase = t.info?.runtime.phase ?? (plain ? 'ready' : 'booting')
            const sshApprovals = plain ? [] : sshSnapshot?.requests.filter((request) => request.sessionId === t.id && request.state === 'pending_approval') ?? []
            const dbApprovals = plain ? [] : dbSnapshot?.requests.filter((request) => request.sessionId === t.id && request.state === 'pending_approval') ?? []
            const approvalTotal = sshApprovals.length + dbApprovals.length
            const busy = !plain && (phase === 'delivering' || phase === 'running')
            // 干活中（投递/运行）却 30 秒没输出：页卡文字加粗；启动中与已完成不算；纯终端不加粗
            const quiet = !plain && !!t.info && busy && now - t.info.lastOutputAt >= 30_000
            // 只要干活中（投递/运行）或编排还有节点在推进，始终显示转圈/贪吃蛇指示器；纯终端绝不转圈
            const spinning = busy || (!plain && !!t.info?.flowRunning)
            const detail = t.info
              ? `${PHASE_LABEL[phase]} · 已运行 ${runTime(t.info.startedAt)} · ${outputState(t.info.lastOutputAt)}`
              : '正在启动…'
            const permission = t.info && !plain ? sessionPermission(clis, t.info.cli, t.info.permissionMode) : null
            const endDot = isSessionEndDot(t.info)
            return (
              <div
                key={t.id}
                className={`wb-tab ${t.id === mainId ? 'on' : ''} ${phase === 'error' ? 'bad' : ''} ${quiet ? 'quiet' : ''}`}
                role="button"
                tabIndex={0}
                title={`${label} · ${t.desc.workDir}\n${detail}${
                  permission ? `\n运行权限：${permission.label}${permission.dangerous ? '（高危）' : ''}` : ''
                }\n点 × 结束该标签的终端并关闭`}
                onClick={() => {
                  dismissSessionEnd(t.id, t.info?.runtime.sessionEndedAt)
                  activate(t.id)
                  requestRailLocate(t.id)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    dismissSessionEnd(t.id, t.info?.runtime.sessionEndedAt)
                    activate(t.id)
                    requestRailLocate(t.id)
                  }
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) setClosingId(t.id)
                }}
              >
                {approvalTotal > 0 ? (
                  <ApprovalPendingBadge
                    sessionId={t.id}
                    className="wb-tab-approval"
                    title={`SSH / Database 待审核 ${approvalTotal} 条，点击处理`}
                    onActivate={() => {
                      dismissSessionEnd(t.id, t.info?.runtime.sessionEndedAt)
                      activate(t.id)
                      requestRailLocate(t.id)
                    }}
                  />
                ) : !plain && spinning ? (
                  t.info?.runtime.hookTool ? (
                    <ToolIcon
                      spin
                      size={12}
                      className="wb-tab-tool"
                      kind={isQuestionTool(t.info.runtime.hookTool.tool) ? 'question' : 'tool'}
                      title={`${isQuestionTool(t.info.runtime.hookTool.tool) ? '提问' : '执行工具'} ${t.info.runtime.hookTool.tool}${t.info.runtime.hookTool.detail ? ` · ${t.info.runtime.hookTool.detail}` : ''}`}
                    />
                  ) : (
                    <svg className="wb-tab-snake" viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
                      <rect className="wb-tab-snake-base" x="1" y="1" width="12" height="12" rx="2" pathLength={100} />
                      <rect className="wb-tab-snake-run" x="1" y="1" width="12" height="12" rx="2" pathLength={100} />
                    </svg>
                  )
                ) : endDot ? (
                  <span className="wb-tab-end-dot" aria-hidden="true" title="CLI 会话已结束" />
                ) : null}
                <span className="wb-tab-text">
                  <b>{plain ? label : dirBase(t.desc.workDir)}</b>
                </span>
                <button
                  className="wb-tab-close"
                  title="结束该标签的终端并关闭标签"
                  onClick={(e) => {
                    e.stopPropagation()
                    setClosingId(t.id)
                  }}
                >
                  ✕
                </button>
              </div>
            )
          })}
        </div>
        <TerminalMenu
          title={`新增：新建标签（选工作目录与主 CLI）、终端页卡（定位到 ${activeWorkDir}）、SSH 连接；移入展开菜单`}
          defaultKind={cfg?.terminal ?? 'powershell'}
          buttonClass="wb-term"
          onOpen={openShellTab}
          onOpenSsh={openSshTab}
          sshConnections={sshSnapshot?.config.connections ?? []}
          onNewTab={() => {
            setPickNote(null)
            setPickOpen(true)
          }}
        >
          <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false">
            <path
              d="M8 3.4v9.2M3.4 8h9.2"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
        </TerminalMenu>
        {/* 标签右侧的空白：整条标题栏的可拖动区（标签自身是 no-drag） */}
        <span className="wb-tabs-fill" />
        {stripErr ? (
          <span className="wb-strip-err" title={stripErr}>
            {stripErr}
          </span>
        ) : null}
        {children.length > 0 && (
          <LayoutSwitch layout={layout} onPick={(next) => patchUi({ reviewerLayout: next })} />
        )}
      </div>
      )}

      {/* 非页卡模式下面没有页卡栏，补一条与页卡栏同高的空白：
          悬浮工具栏要靠它让开顶部（窗口标题栏由外层那条通用标题栏充当） */}
      {!tabsMode && <div className="wb-titlebar-space" />}

      {!tabsMode && (
        <div className="wb-topzone">
          <div className="wb-toolbar">
            <div className="wb-row">
              <span className="wb-info">
                {mainLabel} · {activeWorkDir}
              </span>
              <span className="spacer" />
              {children.length > 0 && (
                <span className="hint">
                  {doneCount}/{children.length} 子任务完成
                </span>
              )}
              <span className="hint" title="CLI 界面接管鼠标时，按住 Shift 拖拽才走终端选择（松手即复制）；右键唤出菜单">
                Shift+拖拽 选择（选中即复制） · 右键 菜单 · Ctrl+C / Ctrl+V
              </span>
              {stripErr ? (
                <span className="wb-strip-err" title={stripErr}>
                  {stripErr}
                </span>
              ) : null}
              <TerminalMenu
                title={`新开一个终端页卡并定位到 ${activeWorkDir}，移入可选择 Shell`}
                defaultKind={cfg?.terminal ?? 'powershell'}
                onOpen={openShellTab}
              >
                终端
              </TerminalMenu>
              {children.length > 0 && (
                <LayoutSwitch layout={layout} onPick={(next) => patchUi({ reviewerLayout: next })} />
              )}
              <button onClick={() => mainId && setClosingId(mainId)} title="结束当前标签的会话并关闭标签">
                结束会话
              </button>
              <button
                onClick={() => {
                  setPickNote(null)
                  setPickOpen(true)
                }}
                title="新建一个主 CLI 会话"
              >
                ＋ 新会话
              </button>
            </div>
            <MainsCards
              mains={mains}
              mainId={mainId}
              onSwitch={(id) => {
                activate(id)
                requestRailLocate(id)
              }}
            />
          </div>
        </div>
      )}

      {error ? (
        <div className="workbench-placeholder">
          <p className="error">{error}</p>
          <button onClick={onBack}>← 返回设置</button>
        </div>
      ) : (
        <>
        <div className="wb-workspace">
          <div className="wb-center">
            {showFlowCanvas && mainId && (
              <div className="wb-flow-view">
                {/* key 跟着会话走：换任务时重建，选中态从 FlowRunner 里按会话存的记忆恢复 */}
                <FlowRunner
                  key={mainId}
                  sessionId={mainId}
                  mainSession={main}
                  sessions={sessions}
                  onSwitchToTerminal={() => toggleCanvasMode('term')}
                />
              </div>
            )}
            {showTeamCanvas && mainId && (
              <div className="wb-flow-view">
                {/* 团队画布：团长 + 每个被调用的子 CLI 一个节点，实时连线和终端预览 */}
                <TeamRunner
                  key={mainId}
                  sessionId={mainId}
                  mainSession={main}
                  children={children}
                  historyChildren={historicalChildren}
                  teamName={cfg?.teams?.find((team) => team.id === currentTeamId)?.name}
                  onSwitchToTerminal={() => toggleCanvasMode('term')}
                />
              </div>
            )}
            {/* 画布模式下卸载终端视图：终端实例留在池子里，抽屉复用同一 termId 时不会抢 DOM */}
            {!showFlowCanvas && !showTeamCanvas && (
            <div className={`wb-body${horizontal ? ' horizontal' : ''}${pane ? ' pane' : ''}`}>
              <div className="wb-main">
                {mainId && tabDesc.get(mainId)?.sshTerminalId ? (
                  <SshTerminalPane terminalId={tabDesc.get(mainId)!.sshTerminalId!} />
                ) : mainId && (main || isPlainMain) ? (
                  mainConcealed && main ? (
                    <BootOverlay
                      info={main}
                      label={mainLabel}
                      onShowTerminal={() => setRevealed((old) => [...old, mainId])}
                      onRetryPrompt={() => window.clichilds.termRetryPrompt(mainId)}
                    />
                  ) : (
                    <TerminalView termId={mainId} workDir={activeWorkDir} />
                  )
                ) : tabOrder.length === 0 && runningChildren > 0 ? (
                  <div className="workbench-placeholder">
                    <p>没有运行中的主 CLI</p>
                    <p className="hint">还有 {runningChildren} 个子终端或手动终端在执行，全部结束后会自动返回来时的页面。</p>
                    <button onClick={goBack}>← 返回</button>
                  </div>
                ) : (
                  <div className="term-boot">
                    <span className="term-boot-spin" />
                    <span className="term-boot-title">正在启动 {mainLabel}</span>
                    <span className="term-boot-msg">终端初始化中…</span>
                  </div>
                )}
              </div>
              {visibleChildren.length > 0 && (
                <div
                  className="pane-resizer main"
                  onPointerDown={(event) => {
                    const start = sideWidth
                    beginDrag(event, (delta) => setSideWidth(Math.max(300, Math.min(window.innerWidth * 0.78, start - delta))))
                  }}
                />
              )}
              {visibleChildren.length > 0 && (
                <div className={`wb-side${horizontal ? ' horizontal' : ''}${pane ? ' pane' : ''}`} style={sideStyle}>
                  {/* 窗格：最多两排，每排自己均分宽度，两排各占一半高度 */}
                  {pane
                    ? paneRows.map((row) => (
                        <div className="pane-row" key={row[0]?.id ?? 'pane-row'}>
                          {row.map(renderChild)}
                        </div>
                      ))
                    : visibleChildren.map(renderChild)}
                </div>
              )}
            </div>
            )}
          </div>

          {mainId && !tabDesc.get(mainId)?.sshTerminalId ? (
            <RightRail
              mainId={mainId}
              workDir={activeWorkDir}
              taskDir={taskDir}
              activeDock={activeDock}
              onToggleDock={toggleDock}
              dockWidth={ui.dockWidth ?? DOCK_WIDTH_DEFAULT}
              onDockWidthChange={(w) => patchUi({ dockWidth: w })}
              dockExpandMode={ui.dockExpandMode ?? 'inline'}
              supportedCanvas={supportedCanvas}
              showFlowCanvas={showFlowCanvas}
              showTeamCanvas={showTeamCanvas}
              onToggleCanvas={toggleCanvasMode}
              childClisSlot={
                <ChildClisTrigger
                  key={mainId}
                  children={children}
                  history={historicalChildren}
                  hidden={hidden}
                  resuming={resumingChild}
                  onOpen={openChild}
                  onHistory={resumeHistoryChild}
                />
              }
              onExecuteNote={(note) => {
                setPickNote(note)
                setPickOpen(true)
              }}
              changesSession={changesSession}
              dark={cfg?.theme === 'dark'}
              outputSession={outputSession}
              explorerSession={explorerSession}
            />
          ) : null}
        </div>
        {mainId ? (
          <GitMaxDrawer
            session={changesSession}
            dark={cfg?.theme === 'dark'}
            onClose={closeChangesPanel}
          />
        ) : null}
        {mainId ? <OutputMaxDrawer session={outputSession} onClose={closeOutputPanel} /> : null}
        {/* SSH 页卡不挂 RightRail，整屏浮窗也一并卸掉，避免盖在 SSH 终端上且 Esc 失效 */}
        {mainId && !tabDesc.get(mainId)?.sshTerminalId ? (
          <ExplorerMaxDrawer workDir={activeWorkDir} session={explorerSession} onClose={closeExplorerPanel} />
        ) : null}
        {/* 状态栏压在整个窗口最底部：操作类图标已移到右侧竖排工具栏，状态栏只留左侧/中间状态 */}
        {mainId && !tabDesc.get(mainId)?.sshTerminalId ? (
          <TerminalStatus
            info={main}
            gitBranch={gitBranch}
          />
        ) : null}
        </>
      )}

      {historyChild && mainId && (
        <TranscriptModal
          key={`${mainId}-${historyChild.termId}`}
          title="历史子 CLI"
          subtitle={stripErr || '继续只恢复原对话，不会自动重跑旧任务；主 CLI 可继续向它下发新任务。'}
          tabs={[{ key: historyChild.termId, label: historyChild.profileLabel ?? historyChild.cli, cli: historyChild.cli,
            nativeSessionId: historyChild.nativeSessionId, cwd: activeWorkDir, done: historyChild.done }]}
          taskDir={taskDir}
          onClose={() => setHistoryChild(null)}
          resumeDisabledReason={resumingChild ? '正在恢复…' : undefined}
          onResume={() => resumeHistoryChild(historyChild)}
        />
      )}

      {pickOpen && cfg && (
        <NewTabModal
          workDirs={pickDirs}
          profiles={cfg.cliConfigs}
          clis={clis}
          allowNotes
          notes={notes}
          initialNoteIds={pickNote ? [pickNote.id] : undefined}
          defaultWorkDir={pickNote?.workDir ?? activeWorkDir}
          defaultProfileId={noteProfile?.id ?? main?.profileId ?? profileId ?? cfg.launch.mainCliId ?? ''}
          onStart={startNewTab}
          onClose={() => {
            setPickOpen(false)
            setPickNote(null)
          }}
        />
      )}

      {closingId && (
        <div
          className="picker-overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setClosingId(null)
          }}
        >
          <div className="picker-panel confirm" role="dialog" aria-modal="true" aria-label="关闭标签">
            <div className="picker-head">
              <h2>结束并关闭标签</h2>
              <span className="spacer" />
              <span className="hint">
                {closingDesc
                  ? closingDesc.cli === 'shell'
                    ? closingDesc.plainLabel ?? '终端'
                    : dirBase(closingDesc.workDir)
                  : ''}
              </span>
            </div>
            <p className="hint">
              {closingDesc?.cli === 'shell'
                ? '将关闭这个终端页卡并结束其中的终端进程（Shell / SSH 连接一并断开）。'
                : `将结束该标签的主终端${
                    closingChildren.length > 0 ? `与 ${closingChildren.length} 个子终端` : ''
                  }进程，正在运行的任务会立即中断。`}
            </p>
            <div className="picker-foot">
              <span className="spacer" />
              <button onClick={() => setClosingId(null)}>取消</button>
              <button className="primary" onClick={() => closingId && closeTab(closingId)}>
                结束并关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 轮询 SSH 快照，等某条连接的「本机手动」runtime 到达终态：
 * connected 返回 runtimeId；failed 返回 'failed'；超时返回 'timeout'。
 * 只做等待不改状态 —— 认证对话框由 SshGlobalHost 按 challengeId 弹出。
 */
async function waitSshConnected(connectionId: string, timeoutMs: number): Promise<string | 'failed' | 'timeout'> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 800))
    try {
      const snapshot = await window.clichilds.ssh.getSnapshot()
      const states = snapshot.connections
        .filter((runtime) => runtime.connectionId === connectionId && !runtime.scopeId)
        .map((runtime) => runtime.state)
      if (states.includes('connected')) {
        return snapshot.connections.find(
          (runtime) => runtime.connectionId === connectionId && !runtime.scopeId && runtime.state === 'connected'
        )!.id
      }
      if (states.length > 0 && states.every((state) => state === 'failed' || state === 'disconnected')) return 'failed'
    } catch {
      // 快照暂时拿不到（服务忙）就继续等，直到超时
    }
    if (Date.now() >= deadline) return 'timeout'
  }
}

/**
 * 顶部「＋」按钮（最后一个标签右侧）：点本体用配置默认 Shell 新开一个终端页卡，
 * 移入向下弹「新建标签」、各 Shell 与 SSH 连接（SSH 再往右弹二级菜单）；
 * 弹出层靠 CSS :hover / :focus-within 控制，移出即收起。
 */
function TerminalMenu(props: {
  title: string
  /** 点按钮本体时用的 Shell（配置里的默认值） */
  defaultKind: TerminalKind
  /** 图标版（页卡栏）要带 .wb-term；文字版不用 */
  buttonClass?: string
  children: ReactNode
  onOpen: (kind: TerminalKind) => void
  /** 弹层首项「新建标签」：拉起新建标签弹窗（选工作目录与主 CLI） */
  onNewTab?: () => void
  /** 传了才显示 SSH 项；二级菜单列出已配置的连接 */
  sshConnections?: { id: string; name: string; host?: string; username?: string }[]
  /** 点某个 SSH 连接：开一个连到它的终端页卡 */
  onOpenSsh?: (connection: { id: string; name: string }) => void
}): JSX.Element {
  return (
    <div className="term-menu">
      <button className={props.buttonClass} onClick={() => props.onOpen(props.defaultKind)} title={props.title}>
        {props.children}
      </button>
      <div className="term-menu-pop">
        {props.onNewTab ? (
          <button
            className="term-menu-newtab"
            onClick={props.onNewTab}
            title="新建标签：选工作目录与主 CLI，开一个新的工作台标签"
          >
            新建标签
          </button>
        ) : null}
        {TERMINALS.map((t) => (
          <button key={t.id} onClick={() => props.onOpen(t.id)} title={`用 ${t.label} 开一个终端页卡`}>
            {t.label}
          </button>
        ))}
        {props.sshConnections && props.onOpenSsh ? (
          <div className="term-submenu">
            <button className="term-submenu-title" title="移入展开已配置的 SSH 连接">
              SSH
              <span className="term-submenu-arrow" aria-hidden="true">›</span>
            </button>
            <div className="term-submenu-pop">
              {props.sshConnections.length === 0 ? (
                <span className="term-submenu-empty">还没有配置 SSH 连接</span>
              ) : (
                props.sshConnections.map((c) => (
                  <button
                    key={c.id}
                    onClick={() => props.onOpenSsh?.(c)}
                    title={c.username && c.host ? `连接 ${c.username}@${c.host}` : '打开这个 SSH 连接'}
                  >
                    {c.name}
                  </button>
                ))
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/**
 * SSH 终端页卡的主区视图：复用 SSH 管理的托管终端（远程 shell，自动认证），
 * 终端不在 pty 会话列表里，没有主 CLI 会话状态可跟。
 */
function SshTerminalPane({ terminalId }: { terminalId: string }): JSX.Element {
  const container = useRef<HTMLDivElement>(null)
  const [failure, setFailure] = useState('')
  useEffect(() => {
    if (!container.current) return
    try {
      setFailure('')
      return mountSshTerminal(terminalId, container.current)
    } catch (cause: unknown) {
      setFailure(cause instanceof Error ? cause.message : String(cause))
    }
  }, [terminalId])
  return (
    <div className="wb-ssh-pane">
      {failure ? <p className="wb-strip-err">{failure}</p> : null}
      <div className="wb-ssh-term" ref={container} />
    </div>
  )
}

/** 三种展示形式的图标：纵向上下两条 / 横向左右两条 / 窗格四宫格 */
const LAYOUT_ICON: Record<ReviewerLayout, JSX.Element> = {
  vertical: (
    <>
      <rect x="2.5" y="2.5" width="9" height="4" rx="1" />
      <rect x="2.5" y="7.5" width="9" height="4" rx="1" />
    </>
  ),
  horizontal: (
    <>
      <rect x="2.5" y="2.5" width="4" height="9" rx="1" />
      <rect x="7.5" y="2.5" width="4" height="9" rx="1" />
    </>
  ),
  pane: (
    <>
      <rect x="2" y="2" width="5" height="5" rx="1" />
      <rect x="8" y="2" width="5" height="5" rx="1" />
      <rect x="2" y="8" width="5" height="5" rx="1" />
      <rect x="8" y="8" width="5" height="5" rx="1" />
    </>
  )
}

/**
 * 右上角（页卡栏最右 / 悬浮工具栏右侧）的展示形式切换：与设置页写同一份配置，
 * 只在有子终端时出现 —— 没有子终端时右栏本身不渲染，给了按钮也看不出变化。
 */
function LayoutSwitch(props: { layout: ReviewerLayout; onPick: (layout: ReviewerLayout) => void }): JSX.Element {
  return (
    <div className="seg wb-layout" role="group" aria-label="子 CLI 窗口展示形式">
      {REVIEWER_LAYOUTS.map((item) => (
        <button
          key={item.id}
          className={props.layout === item.id ? 'on' : ''}
          aria-pressed={props.layout === item.id}
          aria-label={item.label}
          title={`${item.label}${props.layout === item.id ? '（当前）' : ''}`}
          onClick={() => props.onPick(item.id)}
        >
          <svg viewBox="0 0 14 14" width="13" height="13" fill="currentColor" aria-hidden="true" focusable="false">
            {LAYOUT_ICON[item.id]}
          </svg>
        </button>
      ))}
    </div>
  )
}

/**
 * 隐藏式卡片模式：鼠标移到窗口顶部才弹出的悬浮卡片。
 * 每张卡片一行目录+档案名、一行运行状态、最多两行问题。
 */
function MainsCards(props: {
  mains: SessionSummary[]
  mainId: string | null
  onSwitch: (id: string) => void
}): JSX.Element {
  const [, tick] = useState(0)
  // 状态行含「已运行 / 输出中」这类随时间变化的内容，自己走表
  useEffect(() => {
    const timer = setInterval(() => tick((v) => v + 1), 1000)
    return () => clearInterval(timer)
  }, [])
  return (
    <div className="wb-row wb-mains">
      <span className="hint">运行中的主 CLI</span>
      {props.mains.map((m) => {
        // hook 上报的是「这一轮正在做的事」，比开会话时的第一句话更贴近当前状态
        const problem = m.runtime.hookPrompt?.trim() || m.initialQuery?.trim()
        const approval = m.runtime.hookApproval
        const endDot = isSessionEndDot(m)
        return (
          <button
            key={m.id}
            className={`wb-mcard ${m.id === props.mainId ? 'on' : ''} ${m.runtime.phase === 'error' ? 'bad' : ''}`}
            onClick={() => {
              dismissSessionEnd(m.id, m.runtime.sessionEndedAt)
              props.onSwitch(m.id)
            }}
            title={`${m.profileLabel ?? m.cli} · ${m.workDir}`}
          >
            <span className="wb-mcard-head">
              <span className={`status-dot ${endDot ? 'error' : m.runtime.phase}`} />
              {m.flowRunning && (
                <svg className="wb-tab-snake" viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
                  <rect className="wb-tab-snake-base" x="1" y="1" width="12" height="12" rx="2" pathLength={100} />
                  <rect className="wb-tab-snake-run" x="1" y="1" width="12" height="12" rx="2" pathLength={100} />
                </svg>
              )}
              <span className="wb-mcard-name">
                <b>{dirBase(m.workDir)}</b>
                <span className="wb-mcard-label"> · {m.profileLabel ?? m.cli}</span>
              </span>
            </span>
            <span className="wb-mcard-state" title={m.runtime.message}>
              {PHASE_LABEL[m.runtime.phase]} · 已运行 {runTime(m.startedAt)} · {outputState(m.lastOutputAt)}
            </span>
            {approval ? (
              <span className="wb-mcard-query warn" title={approval.detail}>
                {approval.kind === 'question' ? '待选择' : '待审批'} · {approval.tool}
                {approval.detail ? ` · ${approval.detail}` : ''}
              </span>
            ) : null}
            {problem || m.runtime.message ? (
              <span className="wb-mcard-query" title={problem ?? m.runtime.message}>
                {problem ?? m.runtime.message}
              </span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

const CHILD_TASK_LABEL = { design: '方案校验', write: '代码编写', review: '代码检查', custom: '自定义命令', team: '团队任务' } as const

/**
 * 状态栏上的子 CLI 入口：图标 + 存活与历史去重总数，点击向上弹出本会话的全部子终端。
 * 顶部不再单开一栏放隐藏的终端 —— 状态栏在所有进入工作台的路径上都有
 * （点卡片进入、历史「继续」、用其他 CLI 继续），入口自然跟着在。
 * 浮层 portal 到 body：状态栏是 overflow:hidden，留在里面会被裁掉。
 */
function ChildClisTrigger(props: {
  children: SessionSummary[]
  history: HistoryChild[]
  hidden: Set<string>
  resuming: boolean
  onOpen: (id: string) => void
  onHistory: (child: HistoryChild) => void
}): JSX.Element | null {
  const { clis } = useSettings()
  const [pop, setPop] = useState<{ right: number; bottom: number } | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const hiddenCount = props.children.filter((child) => props.hidden.has(child.id)).length
  const totalCount = props.children.length + props.history.length
  const close = (): void => setPop(null)

  useEffect(() => {
    if (!pop) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close()
    }
    const onDown = (event: MouseEvent): void => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (trigger.current?.contains(target) || target.closest('.child-clis-pop')) return
      close()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [pop])

  if (props.children.length === 0 && props.history.length === 0) return null

  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="child-clis-trigger"
        aria-label={`子 CLI，共 ${totalCount} 个`}
        aria-busy={props.resuming}
        title={`子 CLI：当前 ${props.children.length} 个，历史 ${props.history.length} 个${hiddenCount > 0 ? `，其中 ${hiddenCount} 个已最小化` : ''}；${props.resuming ? '正在恢复历史子终端…' : '点开查看全部'}`}
        onClick={() => {
          if (pop) {
            close()
            return
          }
          const box = trigger.current?.getBoundingClientRect()
          if (!box) return
          setPop({
            right: window.innerWidth - box.left + 6,
            bottom: Math.max(12, Math.min(window.innerHeight - 80, window.innerHeight - box.bottom))
          })
        }}
      >
        <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
          <rect
            x="1.7"
            y="2.8"
            width="12.6"
            height="10.4"
            rx="1.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
          />
          <path
            d="M4.4 6.5 6.6 8.4 4.4 10.3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M8.4 10.4h3.2" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
        <span className="child-clis-count">{totalCount}</span>
      </button>
      {pop
        ? createPortal(
            <div className="child-clis-pop" style={{ right: pop.right, bottom: pop.bottom }}>
              <span className="hint">子 CLI · 点一项打开</span>
              {props.children.map((child) => {
                const permission = sessionPermission(clis, child.cli, child.permissionMode)
                return (
                <button
                  key={child.id}
                  type="button"
                  className={`child-clis-item ${child.runtime.phase}`}
                  title={child.runtime.message}
                  onClick={() => {
                    props.onOpen(child.id)
                    close()
                  }}
                >
                  <span className={`status-dot ${child.runtime.phase}`} />
                  <span className="child-clis-name">
                    {child.role === 'shell' ? shellLabel(child.shell) : child.profileLabel ?? child.cli}
                  </span>
                  <span className="child-clis-kind">
                    {child.role === 'shell' || !child.taskKind
                      ? ''
                      : `${CHILD_TASK_LABEL[child.taskKind]} #${child.index ?? 1}`}
                  </span>
                  {permission ? (
                    <span
                      className={`child-clis-perm${permission.dangerous ? ' dangerous' : ''}`}
                      title={`运行权限：${permission.label}${permission.description ? ` · ${permission.description}` : ''}`}
                    >
                      {permission.label}
                    </span>
                  ) : null}
                  <span className="spacer" />
                  <span className="child-clis-phase">{child.runtime.approval ? '待审批' : PHASE_LABEL[child.runtime.phase]}</span>
                  {props.hidden.has(child.id) ? <span className="child-clis-tag">已隐藏</span> : null}
                </button>
                )
              })}
              {props.history.length > 0 && (
                <span className="hint">{props.resuming ? '正在恢复历史子终端…' : '历史子 CLI · 点一项恢复原生终端'}</span>
              )}
              {props.history.map((child) => (
                <button key={child.termId} type="button" className="child-clis-item"
                  disabled={props.resuming}
                  title="恢复原对话，不会重投旧任务；失败时可查看详情"
                  onClick={() => { props.onHistory(child); close() }}>
                  <span className={`status-dot ${child.done ? 'done' : 'ready'}`} />
                  <span className="child-clis-name">{child.profileLabel ?? child.cli}</span>
                  <span className="child-clis-kind">{child.taskKind ? CHILD_TASK_LABEL[child.taskKind] : ''}</span>
                  <span className="spacer" />
                  <span className="child-clis-phase">{child.done ? '历史 · 已完成' : '历史 · 已中断'}</span>
                </button>
              ))}
            </div>,
            document.body
          )
        : null}
    </>
  )
}
