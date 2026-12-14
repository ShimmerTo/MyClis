import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  FlowNodeStatus,
  HistoryChild,
  HistoryRecord,
  SessionSummary,
  TerminalPhase,
  TerminalProgram,
  TriggerKind
} from '@shared/types'
import { PHASE_LABEL, isQuestionTool } from '../../display'
import { toastFail } from '../ToastHost'
import ToolIcon from '../ToolIcon'
import TerminalView from '../TerminalView'
import { FlowArrowDefs, arrowId } from './FlowArrowDefs'
import { edgeGeometry, FLOW_NODE_HEIGHT, FLOW_NODE_WIDTH } from './edgeGeometry'
import { EntryPromptView, entryFirstLine, useEntryPrompt } from './FlowRunner'
import { TaskDocText } from './TaskDocText'

/** 团队运行画布：团长在左，每调用一个子 CLI 就长出一个节点并连线 */
interface TeamRunnerProps {
  sessionId: string
  /** 当前团队会话的主终端；启动过程中可能还没有快照 */
  mainSession?: SessionSummary
  /** 主终端名下仍在会话列表里的子终端（含刚结束的） */
  children: SessionSummary[]
  /** 历史记录里已经结束的子终端：恢复旧会话时补画 */
  historyChildren?: HistoryChild[]
  /** 已结束的团队会话：历史详情回放用，只提供展示字段，不含运行态与终端 */
  historyMain?: TeamHistoryLeader
  /** 团队名称（配置里按 teamId 查到） */
  teamName?: string
  /** 切回终端网格视图 */
  onSwitchToTerminal?: () => void
  /** 历史回放时切回对话正文；实时会话不传，头部不出现该按钮 */
  onShowTranscript?: () => void
}

/** 历史团队会话的团长信息：取自 history.json，只用于展示，没有实时终端 */
export type TeamHistoryLeader = Pick<
  HistoryRecord,
  | 'sessionId'
  | 'workDir'
  | 'workspaceSessionId'
  | 'profileLabel'
  | 'cli'
  | 'model'
  | 'startedAt'
  | 'endedAt'
  | 'initialQuery'
  | 'flowTask'
>

/**
 * 团长视图：实时会话与历史回放统一成同一套字段，节点与属性栏只读它。
 * 区别只有两处：历史没有运行态（phase 固定终态）与实时终端（term 为空）。
 */
interface LeaderView {
  id: string
  workDir?: string
  workspaceSessionId?: string
  cli?: TerminalProgram
  profileLabel?: string
  model?: string
  startedAt?: number
  initialQuery?: string
  flowTask?: string
  phase: TerminalPhase
  message?: string
  /** 最后一次已知活动时间：非运行态的耗时停在这里，不再按 now 继续涨 */
  lastActivityAt?: number
  /** 只有实时会话才有终端引用；历史回放恒为空，避免抽屉指向已销毁的 pty */
  term?: SessionSummary
}

const STATUS_LABELS: Record<FlowNodeStatus, string> = {
  idle: '未开始',
  running: '执行中',
  awaiting_user: '等待确认',
  done: '已完成',
  failed: '失败',
  skipped: '已跳过'
}

/**
 * 终端阶段 -> 节点状态。
 * 只有真在忙（启动、投递、执行）才算「执行中」；CLI 停在输入框是「已就绪」，不是执行中。
 * 团队里的团长不会退出 CLI，跑完一轮只会回到就绪 —— 如果把它当执行中，
 * 任务结束后团长节点会一直转圈、耗时一直涨（用户报告过几百分钟不停）。
 */
function nodeStatusOf(phase: TerminalPhase | undefined): { status: FlowNodeStatus; label: string } {
  if (!phase) return { status: 'idle', label: STATUS_LABELS.idle }
  if (phase === 'error') return { status: 'failed', label: STATUS_LABELS.failed }
  if (phase === 'done') return { status: 'done', label: '已完成' }
  if (phase === 'ended') return { status: 'done', label: '已结束' }
  if (phase === 'ready') return { status: 'idle', label: '已就绪' }
  // 启动与投递仍然算「执行中」（卡片要转圈、耗时要计时），但徽章文案跟监控行对齐，不再一律写执行中
  if (phase === 'booting') return { status: 'running', label: PHASE_LABEL.booting }
  if (phase === 'delivering') return { status: 'running', label: PHASE_LABEL.delivering }
  return { status: 'running', label: STATUS_LABELS.running }
}

const CHILD_TASK_LABEL: Record<TriggerKind, string> = {
  design: '方案校验',
  write: '代码编写',
  review: '代码检查',
  custom: '自定义命令',
  team: '团队任务'
}

/** 开始、团长与子节点三列排布：横向间距与编排画布保持一致 */
const START_X = 64
const LEADER_X = START_X + FLOW_NODE_WIDTH + 152
const CHILD_X = LEADER_X + FLOW_NODE_WIDTH + 152
const START_Y = 72
const NODE_GAP_Y = 24
const LIVE_POLL_MS = 900
/** 合成开始节点的固定 id：不参与团队子节点合并与序号 */
const START_NODE_ID = 'team-start'

/**
 * 格式化耗时。running 决定「没有结束时间」时如何处理：
 * 实时节点按当前时刻持续计时；历史节点没有可靠结束时间就干脆不显示，
 * 否则会把「几百分钟」这种已结束会话的假耗时画出来。
 */
function formatDuration(startedAt?: number, endedAt?: number, running = true): string {
  if (!startedAt) return ''
  if (!endedAt && !running) return ''
  const end = endedAt || Date.now()
  const sec = Math.max(1, Math.round((end - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  return `${min}m ${remSec}s`
}

/** 任务名前的转圈/蛇形指示器：与工作台页卡同一套样式 */
function RunningSnake(): JSX.Element {
  return (
    <svg className="wb-tab-snake" viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
      <rect className="wb-tab-snake-base" x="1" y="1" width="12" height="12" rx="2" pathLength={100} />
      <rect className="wb-tab-snake-run" x="1" y="1" width="12" height="12" rx="2" pathLength={100} />
    </svg>
  )
}

interface TeamNodeData {
  id: string
  leader: boolean
  /** 合成开始节点：只展示入口摘要，不参与团队调度逻辑 */
  isStart?: boolean
  label: string
  seq: number
  status: FlowNodeStatus
  statusLabel: string
  body: string
  detail: string
  startedAt?: number
  endedAt?: number
  /** 仍在会话列表里的终端：有它才能打开抽屉与看实时输出 */
  term?: SessionSummary
}

/** 合并后的团队子节点：仍存活的带 term，已结束的带 history，二者共用同一套序号 */
type TeamChildItem =
  | { key: string; term: SessionSummary; history?: undefined; startedAt: number; index: number }
  | { key: string; term?: undefined; history: HistoryChild; startedAt: number; index: number }

interface TeamNodeCardProps {
  node: TeamNodeData
  x: number
  y: number
  isSelected: boolean
  /** 实时输出尾部：没有运行中的终端时为空 */
  tail?: string
  onMeasure: (id: string, height: number) => void
  onSelect: (id: string) => void
  onOpenTerminal: (node: TeamNodeData) => void
}

/** 团队画布节点：复用运行画布卡片结构与样式，保证与 CLI 编排画布观感一致 */
function TeamNodeCard({
  node,
  x,
  y,
  isSelected,
  tail,
  onMeasure,
  onSelect,
  onOpenTerminal
}: TeamNodeCardProps): JSX.Element {
  const cardRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef(onMeasure)
  measureRef.current = onMeasure

  useEffect(() => {
    const el = cardRef.current
    if (!el) return
    const report = (): void => measureRef.current(node.id, el.offsetHeight)
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [node.id])

  const term = node.term
  const approval = term?.runtime.hookApproval
  const hook = term?.runtime.hookTool
  const tool = approval?.tool ?? hook?.tool
  const toolDetail = approval?.detail ?? hook?.detail
  const monitorState = approval
    ? approval.kind === 'question'
      ? '等待选择'
      : '等待授权'
    : hook?.tool ?? (term ? PHASE_LABEL[term.runtime.phase] ?? term.runtime.phase : '')
  const approvalTitle = approval ? [approval.tool, approval.detail].filter(Boolean).join(' · ') : undefined

  return (
    <div
      ref={cardRef}
      className={`flow-run-node status-${node.status} ${isSelected ? 'is-selected' : ''}`}
      style={{ left: x, top: y }}
      title={`${node.label} · ${node.statusLabel}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        onSelect(node.id)
      }}
    >
      <div className="flow-run-node-head">
        <span className={`flow-node-badge kind-${node.isStart || node.leader ? 'start' : 'cli'}`}>
          {node.isStart ? '开始' : node.leader ? '团长' : '子 CLI'}
        </span>
        <span className="flow-node-title" title={node.label}>
          {node.label}
        </span>
        {approval && (
          <span className="flow-run-node-approval" title={approvalTitle}>
            {approval.kind === 'question' ? '! 待选择' : '! 待审批'}
          </span>
        )}
        {!node.isStart && node.seq > 0 && <span className="flow-run-node-seq">#{node.seq}</span>}
      </div>

      <div className="flow-run-node-body" title={node.detail}>
        {node.body}
      </div>

      {term && (
        <div className="flow-run-node-monitors">
          <div
            className="flow-run-monitor is-clickable"
            role="button"
            tabIndex={0}
            title={`点击打开「${node.label}」的终端`}
            onClick={(e) => {
              e.stopPropagation()
              onOpenTerminal(node)
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return
              e.preventDefault()
              e.stopPropagation()
              onOpenTerminal(node)
            }}
          >
            <div className="flow-run-monitor-head">
              {tool ? (
                <ToolIcon
                  className="flow-run-monitor-icon"
                  spin={!approval}
                  kind={isQuestionTool(tool) ? 'question' : 'tool'}
                  title={`${approval ? '等待处理' : '执行工具'} ${tool}${toolDetail ? ` · ${toolDetail}` : ''}`}
                />
              ) : (
                <span className={`status-dot ${term.runtime.phase}`} />
              )}
              <span className="flow-run-monitor-name" title={node.label}>
                {node.label}
              </span>
              <span className={`flow-run-monitor-state ${approval ? 'is-waiting' : ''}`} title={monitorState}>
                {monitorState}
              </span>
            </div>
            <div className="flow-run-monitor-tail">{tail || term.runtime.message || '等待输出…'}</div>
          </div>
        </div>
      )}

      <div className="flow-run-node-foot">
        <span className={`flow-runner-node-badge status-${node.status}`}>{node.statusLabel}</span>
        {formatDuration(node.startedAt, node.endedAt, node.status === 'running') && (
          <span className="flow-runner-node-time">
            {formatDuration(node.startedAt, node.endedAt, node.status === 'running')}
          </span>
        )}
      </div>
    </div>
  )
}

export function TeamRunner({
  sessionId,
  mainSession,
  children,
  historyChildren,
  historyMain,
  teamName,
  onSwitchToTerminal,
  onShowTranscript
}: TeamRunnerProps): JSX.Element {
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [drawerTermId, setDrawerTermId] = useState<string | null>(null)
  const [isPanning, setIsPanning] = useState(false)
  const [pan, setPan] = useState({ x: 20, y: 20 })
  const [zoom, setZoom] = useState(1)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const containerRef = useRef<HTMLDivElement>(null)
  const panStartRef = useRef<{ startX: number; startY: number; initPanX: number; initPanY: number } | null>(null)
  const [cardHeights, setCardHeights] = useState<Record<string, number>>({})
  const cardHeightsRef = useRef(cardHeights)
  cardHeightsRef.current = cardHeights

  /** 选中节点时自动展开右栏；窄屏也可手动收起 */
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const selectNode = useCallback((id: string): void => {
    setSelectedNodeId(id)
    setInspectorOpen(true)
  }, [])

  /**
   * 历史记录常常只写 done、没写 endedAt（recordDone 与 recordExit 不同步）。
   * 只拿真实记录过的结束时间兜底：团长用「记录 endedAt 或最后一个子节点 endedAt」；
   * 子节点没有 endedAt 就不显示耗时，绝不拿 startedAt 或 now 编一个数字出来。
   */
  const historyEnd = useMemo(() => {
    if (!historyMain) return undefined
    const times = [historyMain.endedAt, ...(historyChildren ?? []).map((child) => child.endedAt)].filter(
      (n): n is number => typeof n === 'number' && n > 0
    )
    return times.length > 0 ? Math.max(...times) : undefined
  }, [historyMain, historyChildren])

  const leader = useMemo<LeaderView | undefined>(() => {
    if (mainSession) {
      return {
        id: mainSession.id,
        workDir: mainSession.workDir,
        workspaceSessionId: mainSession.workspaceSessionId,
        cli: mainSession.cli,
        profileLabel: mainSession.profileLabel,
        model: mainSession.model,
        startedAt: mainSession.startedAt,
        initialQuery: mainSession.initialQuery,
        flowTask: mainSession.flowTask,
        phase: mainSession.runtime.phase,
        message: mainSession.runtime.message,
        lastActivityAt: mainSession.lastOutputAt,
        term: mainSession
      }
    }
    if (!historyMain) return undefined
    return {
      id: historyMain.sessionId,
      workDir: historyMain.workDir,
      // 老记录可能没写 workspaceSessionId：会话目录按 sessionId 命名，兜底后 entry.md 才读得到
      workspaceSessionId: historyMain.workspaceSessionId || historyMain.sessionId,
      cli: historyMain.cli,
      profileLabel: historyMain.profileLabel,
      model: historyMain.model,
      startedAt: historyMain.startedAt,
      initialQuery: historyMain.initialQuery,
      flowTask: historyMain.flowTask,
      phase: 'ended',
      message: '会话已结束，画布按历史记录回放',
      lastActivityAt: historyMain.endedAt ?? historyEnd
    }
  }, [mainSession, historyMain, historyEnd])

  // 团长的实时终端：历史回放没有，属性栏的「打开主终端」据此隐藏
  const leaderTerm = leader?.term

  // 开始节点入口：新建团队读 entry.md，历史会话回退到首问摘要
  const entry = useEntryPrompt(
    leader?.workDir,
    leader?.workspaceSessionId,
    'entry.md',
    Boolean(leader?.workspaceSessionId)
  )
  const entryText = entry.state.status === 'ok' ? entry.state.text : undefined
  const entryFallback = leader?.initialQuery?.trim() ?? ''
  const startNode = useMemo<TeamNodeData>(() => {
    const first = entryFirstLine(entryText) || entryFirstLine(entryFallback)
    const task = leader?.flowTask?.trim()
    const summary = first || task
    return {
      id: START_NODE_ID,
      leader: false,
      isStart: true,
      label: '开始',
      seq: 0,
      status: 'idle',
      statusLabel: '流程入口',
      body: summary
        ? `${summary.length > 40 ? `${summary.slice(0, 40)}…` : summary} · 查看完整入口`
        : '未记录入口提示词',
      detail: entryText || entryFallback || '未记录入口提示词'
    }
  }, [entryText, entryFallback, leader?.flowTask])

  /**
   * 子终端按启动顺序合并排列：只收团队调起的子 CLI。
   * live 与历史记录先合并再排序，并按 termId / 原生 id 去重；
   * 子 CLI 结束后只是从 term 变成 history，不再换位、不再改写序号。
   */
  const orderedChildren = useMemo<TeamChildItem[]>(() => {
    const live = children.filter((term) => term.role === 'child' && term.taskKind === 'team')
    const liveKeys = new Set<string>()
    for (const term of live) {
      liveKeys.add(term.id)
      if (term.nativeSessionId) liveKeys.add(`${term.cli}|${term.nativeSessionId}`)
    }
    const ended = (historyChildren ?? []).filter(
      (child) =>
        child.taskKind === 'team' &&
        !liveKeys.has(child.termId) &&
        !(!!child.nativeSessionId && liveKeys.has(`${child.cli}|${child.nativeSessionId}`))
    )
    // 同一会话 resume 后再次派发会留下多条同原生会话记录：画布只保留最后一次，
    // 否则会画出两个 #1/#2。结果文件仍按原生 id 归并，不在这里丢（见 historyResults）。
    const dedupedEnded: HistoryChild[] = []
    const seenNative = new Set<string>()
    for (let i = ended.length - 1; i >= 0; i--) {
      const child = ended[i]
      const nativeKey = child.nativeSessionId ? `${child.cli}|${child.nativeSessionId}` : ''
      if (nativeKey && seenNative.has(nativeKey)) continue
      if (nativeKey) seenNative.add(nativeKey)
      dedupedEnded.push(child)
    }
    dedupedEnded.reverse()
    const items: TeamChildItem[] = [
      ...live.map((term) => ({
        key: term.id,
        term,
        startedAt: term.startedAt,
        index: term.index ?? 0
      })),
      ...dedupedEnded.map((child) => ({
        key: child.termId,
        history: child,
        startedAt: child.startedAt,
        index: child.index ?? 0
      }))
    ]
    // 同一毫秒启动的并行调用用目标序号与终端 id 兜底，保证排序确定且不随结束变化
    items.sort((a, b) => a.startedAt - b.startedAt || a.index - b.index || a.key.localeCompare(b.key))
    return items
  }, [children, historyChildren])

  const teamNodes = useMemo<TeamNodeData[]>(() => {
    const leaderView = nodeStatusOf(leader?.phase)
    const leaderDetail = leader?.message ?? '主 CLI 负责拆解任务并调度子 CLI'
    const leaderNode: TeamNodeData = {
      id: sessionId,
      leader: true,
      label: leader?.profileLabel ?? leader?.cli ?? '主 CLI',
      seq: 0,
      status: leaderView.status,
      statusLabel: leaderView.label,
      body: `${teamName || 'CLI 团队'} · 已调用 ${orderedChildren.length} 个子 CLI`,
      detail: `${leaderDetail}${leader?.model ? ` · ${leader.model}` : ''}`,
      startedAt: leader?.startedAt,
      // 不在执行时把耗时停在最后一次输出上：否则任务早结束了，卡片上的秒数还在一直涨
      endedAt: leaderView.status === 'running' ? undefined : leader?.lastActivityAt,
      term: leader?.term
    }

    const childNodes: TeamNodeData[] = orderedChildren.map((item, index) => {
      const seq = index + 1
      if (item.term) {
        const term = item.term
        const phase = term.runtime.phase
        const view = nodeStatusOf(phase)
        const taskLabel = term.taskKind ? CHILD_TASK_LABEL[term.taskKind] : '子 CLI 任务'
        const approval = term.runtime.hookApproval
        const hookTool = term.runtime.hookTool
        const body = approval
          ? `${approval.kind === 'question' ? '等待选择' : '等待授权'} · ${approval.tool}`
          : hookTool
            ? `执行 ${hookTool.tool}`
            : term.runtime.message || `${taskLabel} · ${PHASE_LABEL[phase] ?? phase}`
        return {
          id: term.id,
          leader: false,
          label: term.profileLabel ?? term.cli,
          seq,
          status: view.status,
          statusLabel: view.label,
          body,
          detail: [taskLabel, term.initialQuery].filter(Boolean).join(' · '),
          startedAt: term.startedAt,
          endedAt: view.status === 'running' ? undefined : term.lastOutputAt,
          term
        }
      }
      const child = item.history
      const taskLabel = child.taskKind ? CHILD_TASK_LABEL[child.taskKind] : '子 CLI 任务'
      // 中断的历史节点用 skipped（灰色虚线）而不是 idle，避免「未开始」配色配「未完成」文案
      const status: FlowNodeStatus = child.done ? 'done' : 'skipped'
      return {
        id: child.termId,
        leader: false,
        label: child.profileLabel ?? child.cli,
        seq,
        status,
        statusLabel: child.done ? '已完成' : '未完成',
        body: child.title || `${taskLabel} · ${child.done ? '任务已结束' : '上次运行未完成'}`,
        detail: child.initialQuery || taskLabel,
        startedAt: child.startedAt,
        // 历史记录常常只有 done、没有 endedAt：没记录到结束时间就不显示耗时，别编数字
        endedAt: child.endedAt
      }
    })

    return [leaderNode, ...childNodes]
  }, [sessionId, leader, teamName, orderedChildren, historyEnd])

  /** 画布唯一节点来源：布局、连线、适配都按它算，避免开始节点被漏掉 */
  const canvasNodes = useMemo(() => [startNode, ...teamNodes], [startNode, teamNodes])

  const leaderNode = teamNodes[0]
  const leaderId = leaderNode?.id ?? sessionId

  /**
   * 布局：开始节点在团长左侧并与团长同一水平中线，
   * 子 CLI 仍在团长右侧从 START_Y 开始向下纵向排列，
   * 团长在子节点区域纵向居中；无子节点时团长在 START_Y，开始节点与团长水平对齐。
   */
  const layout = useMemo(() => {
    const map = new Map<string, { x: number; y: number; height: number }>()

    // 1. 子节点从 START_Y 开始在右侧纵向排列
    let childY = START_Y
    for (const node of teamNodes) {
      if (node.leader) continue
      const height = cardHeights[node.id] ?? (node.term ? 210 : 110)
      map.set(node.id, { x: CHILD_X, y: childY, height })
      childY += height + NODE_GAP_Y
    }

    // 2. 团长在中间列：在子节点跨度中纵向居中；无子节点时位于 START_Y
    const leaderHeight = cardHeights[leaderId] ?? (leaderNode?.term ? 210 : 120)
    const childLayouts = teamNodes.filter((node) => !node.leader).map((node) => map.get(node.id)!)
    const childTop = childLayouts.length > 0 ? childLayouts[0].y : START_Y
    const childBottom =
      childLayouts.length > 0
        ? childLayouts[childLayouts.length - 1].y + childLayouts[childLayouts.length - 1].height
        : START_Y + leaderHeight
    const leaderY =
      childLayouts.length > 0
        ? Math.max(START_Y, (childTop + childBottom) / 2 - leaderHeight / 2)
        : START_Y
    map.set(leaderId, {
      x: LEADER_X,
      y: Math.round(leaderY),
      height: leaderHeight
    })

    // 3. 开始节点在最左列：与团长保持同一水平中线
    const startHeight = cardHeights[START_NODE_ID] ?? FLOW_NODE_HEIGHT
    const leaderCenterY = leaderY + leaderHeight / 2
    const startY = leaderCenterY - startHeight / 2
    map.set(START_NODE_ID, {
      x: START_X,
      y: Math.round(startY),
      height: startHeight
    })

    return map
  }, [teamNodes, leaderId, leaderNode?.term, cardHeights])

  const layoutRef = useRef(layout)
  layoutRef.current = layout

  const edgeObstacles = useMemo(
    () =>
      canvasNodes.map((node) => {
        const item = layout.get(node.id)
        return {
          id: node.id,
          kind: 'cli' as const,
          x: item?.x ?? START_X,
          y: item?.y ?? START_Y,
          width: FLOW_NODE_WIDTH,
          height: item?.height
        }
      }),
    [canvasNodes, layout]
  )

  const measureCard = useCallback((id: string, height: number): void => {
    const rounded = Math.round(height)
    if (!rounded || cardHeightsRef.current[id] === rounded) return
    const next = { ...cardHeightsRef.current, [id]: rounded }
    cardHeightsRef.current = next
    setCardHeights(next)
  }, [])

  /** 还在跑的终端才拉实时预览：结束的节点停掉轮询 */
  const liveTerms = useMemo(() => {
    const list: SessionSummary[] = []
    for (const node of teamNodes) {
      const term = node.term
      if (!term) continue
      if (term.runtime.phase === 'done' || term.runtime.phase === 'ended' || term.runtime.phase === 'error') continue
      list.push(term)
    }
    return list
  }, [teamNodes])
  const liveTermKey = useMemo(
    () => liveTerms.map((term) => term.id).sort().join(','),
    [liveTerms]
  )
  const [liveTails, setLiveTails] = useState<Record<string, string>>({})

  useEffect(() => {
    if (!liveTermKey) {
      setLiveTails((prev) => (Object.keys(prev).length > 0 ? {} : prev))
      return
    }
    const ids = liveTermKey.split(',')
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const tick = async (): Promise<void> => {
      try {
        const tails = await window.clichilds.termPreview(ids)
        if (!alive) return
        setLiveTails((prev) => {
          const keys = Object.keys(tails)
          const changed =
            keys.length !== Object.keys(prev).length || keys.some((key) => prev[key] !== tails[key])
          return changed ? tails : prev
        })
      } catch {
        // 预览失败不影响团队运行，下一轮再试
      }
      if (alive) timer = setTimeout(() => void tick(), LIVE_POLL_MS)
    }
    void tick()
    return () => {
      alive = false
      if (timer !== null) clearTimeout(timer)
    }
  }, [liveTermKey])

  const drawerTerm = drawerTermId
    ? [mainSession, ...children].find((term) => term?.id === drawerTermId)
    : undefined

  // 抽屉里的终端退出后自动收起，避免留下空面板
  useEffect(() => {
    if (drawerTermId && !drawerTerm) setDrawerTermId(null)
  }, [drawerTermId, drawerTerm])

  useEffect(() => {
    if (!drawerTermId) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setDrawerTermId(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawerTermId])

  const openNodeTerminal = useCallback((node: TeamNodeData): void => {
    if (!node.term) return
    setSelectedNodeId(node.id)
    setDrawerTermId(node.term.id)
    setInspectorOpen(true)
  }, [])

  const selectedNode = selectedNodeId
    ? selectedNodeId === START_NODE_ID
      ? startNode
      : teamNodes.find((node) => node.id === selectedNodeId)
    : undefined
  const selectedItem = useMemo(
    () => orderedChildren.find((item) => item.key === selectedNodeId),
    [orderedChildren, selectedNodeId]
  )
  const selectedHistory = selectedItem?.history
  const selectedTerm = selectedItem?.term

  /** 同一历史子节点可能留下多份结果：默认展示该节点这一次派发的结果，其余按时间倒序 */
  const historyResults = useMemo(() => {
    if (!selectedHistory) return [] as string[]
    const seen = new Set<string>()
    const list: string[] = []
    const push = (file?: string): void => {
      if (file && !seen.has(file)) {
        seen.add(file)
        list.push(file)
      }
    }
    push(selectedHistory.resultFile)
    // 画布节点保留的是最后一次派发，历史结果也按「新→旧」排，默认打开的那份才对得上节点
    const all = historyChildren ?? []
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const child = all[i]
      if (child.taskKind !== 'team') continue
      const same =
        child.termId === selectedHistory.termId ||
        (!!selectedHistory.nativeSessionId && child.nativeSessionId === selectedHistory.nativeSessionId)
      if (!same) continue
      push(child.resultFile)
    }
    return list
  }, [historyChildren, selectedHistory])

  const openOutput = useCallback(
    (file: string): void => {
      // 历史回放没有实时终端，但产出文件仍在会话目录里：目录按 leader 的记录解析
      if (!leader?.workDir) {
        toastFail('缺少会话目录信息，无法打开产出文件')
        return
      }
      void window.clichilds
        .flowOpenOutput({
          sessionId: leader.id,
          workDir: leader.workDir,
          workspaceSessionId: leader.workspaceSessionId,
          path: file
        })
        .catch((err: unknown) => toastFail(`打开文件失败：${err instanceof Error ? err.message : String(err)}`))
    },
    [leader]
  )

  /** 框住全部节点时的缩放比例 */
  const fitZoomOf = useCallback((rect: DOMRect): number => {
    const layouts = [...layoutRef.current.values()]
    if (layouts.length === 0) return 1
    const minX = Math.min(...layouts.map((n) => n.x))
    const maxX = Math.max(...layouts.map((n) => n.x + FLOW_NODE_WIDTH))
    const minY = Math.min(...layouts.map((n) => n.y))
    const maxY = Math.max(...layouts.map((n) => n.y + n.height))
    const padding = 60
    const scaleX = (rect.width - padding * 2) / Math.max(maxX - minX, 100)
    const scaleY = (rect.height - padding * 2) / Math.max(maxY - minY, 100)
    return Math.min(1.2, Math.max(0.5, Number(Math.min(scaleX, scaleY).toFixed(2))))
  }, [])

  const handleFitView = useCallback(() => {
    const layouts = [...layoutRef.current.values()]
    const rect = containerRef.current?.getBoundingClientRect()
    if (layouts.length === 0 || !rect || rect.width < 80 || rect.height < 80) return
    const minX = Math.min(...layouts.map((n) => n.x))
    const maxX = Math.max(...layouts.map((n) => n.x + FLOW_NODE_WIDTH))
    const minY = Math.min(...layouts.map((n) => n.y))
    const maxY = Math.max(...layouts.map((n) => n.y + n.height))
    const fitZoom = fitZoomOf(rect)
    setZoom(fitZoom)
    setPan({
      x: rect.width / 2 - ((minX + maxX) / 2) * fitZoom,
      y: rect.height / 2 - ((minY + maxY) / 2) * fitZoom
    })
  }, [fitZoomOf])

  /**
   * 视图适配的触发键：有序节点 id + 该节点当前是否还持有终端。
   * 只按节点数量判断会漏掉「子 CLI 结束、卡片从带监视器变成历史卡」的高度变化；
   * 用 id 签名后新增与结束都会重新适配，同时不会因实时文字变化反复重置用户视口。
   */
  const fitKey = useMemo(
    () => canvasNodes.map((node) => `${node.id}:${node.term ? 'live' : 'history'}`).join('|'),
    [canvasNodes]
  )
  const fitKeyRef = useRef('')
  useEffect(() => {
    if (!fitKey || fitKeyRef.current === fitKey) return
    fitKeyRef.current = fitKey
    const raf = requestAnimationFrame(() => handleFitView())
    return () => cancelAnimationFrame(raf)
  }, [fitKey, handleFitView])

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      e.preventDefault()
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect) return
      if (e.ctrlKey || e.metaKey) {
        const mouseX = e.clientX - rect.left
        const mouseY = e.clientY - rect.top
        const delta = e.deltaY < 0 ? 0.1 : -0.1
        const nextZoom = Math.min(2.0, Math.max(0.4, Number((zoom + delta).toFixed(2))))
        if (nextZoom !== zoom) {
          const ratio = nextZoom / zoom
          setZoom(nextZoom)
          setPan({
            x: mouseX - (mouseX - pan.x) * ratio,
            y: mouseY - (mouseY - pan.y) * ratio
          })
        }
      } else {
        setPan((prev) => ({ x: prev.x - e.deltaX, y: prev.y - e.deltaY }))
      }
    },
    [zoom, pan]
  )

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest('.flow-run-node') || (e.target as HTMLElement).closest('.flow-canvas-toolbar')) {
        return
      }
      setSelectedNodeId(null)
      setIsPanning(true)
      panStartRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        initPanX: pan.x,
        initPanY: pan.y
      }
    },
    [pan]
  )

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (!isPanning || !panStartRef.current) return
      setPan({
        x: panStartRef.current.initPanX + (e.clientX - panStartRef.current.startX),
        y: panStartRef.current.initPanY + (e.clientY - panStartRef.current.startY)
      })
    },
    [isPanning]
  )

  const handleMouseUp = useCallback(() => {
    if (!isPanning) return
    setIsPanning(false)
    panStartRef.current = null
  }, [isPanning])

  const doneCount = teamNodes.filter((node) => !node.leader && node.status === 'done').length
  const failedCount = teamNodes.filter((node) => !node.leader && node.status === 'failed').length
  // 进行中只数真的在跑的：停在输入框（已就绪）或上次未完成（已跳过）的子节点不能算进去
  const runningCount = teamNodes.filter((node) => !node.leader && node.status === 'running').length
  const childCount = orderedChildren.length
  const leaderRunning = leaderNode?.status === 'running'

  return (
    <div className="flow-runner-root">
      <header className="flow-runner-header">
        <div className="flow-runner-header-info">
          <span className="flow-runner-title">
            {leaderRunning && <RunningSnake />}
            团队：{teamName || 'CLI 团队'}
          </span>
          <span className="flow-runner-sub">
            {leader?.workDir || '工作目录未知'} · 已调用 {childCount} 个子 CLI
            {childCount > 0 ? ` · 完成 ${doneCount}/${childCount}` : ''}
            {failedCount > 0 ? ` · 失败 ${failedCount}` : ''}
            {leader ? ` · ${PHASE_LABEL[leader.phase] ?? leader.phase}` : ''}
          </span>
        </div>
        <div className="flow-runner-header-actions">
          <button
            type="button"
            className={`flow-btn${inspectorOpen ? '' : ' flow-btn-primary'}`}
            onClick={() => setInspectorOpen((open) => !open)}
            title={inspectorOpen ? '收起右侧运行详情' : '展开右侧运行详情'}
          >
            {inspectorOpen ? '收起详情' : '运行详情'}
          </button>
          {onSwitchToTerminal && (
            <button type="button" className="flow-btn" onClick={onSwitchToTerminal} title="查看团长与子 CLI 的终端">
              查看终端
            </button>
          )}
          {onShowTranscript && (
            <button type="button" className="flow-btn" onClick={onShowTranscript} title="切换到对话正文">
              查看对话
            </button>
          )}
        </div>
      </header>

      <div className="flow-runner-main">
        <div
          ref={containerRef}
          className={`flow-canvas-root flow-run-canvas ${isPanning ? 'is-panning' : ''}`}
          style={{
            backgroundSize: `${16 * zoom}px ${16 * zoom}px`,
            backgroundPosition: `${pan.x}px ${pan.y}px`
          }}
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
        >
          <div className="flow-canvas-toolbar" onMouseDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="flow-canvas-tool-btn"
              title="放大"
              onClick={() => setZoom((z) => Math.min(2.0, Number((z + 0.1).toFixed(2))))}
            >
              +
            </button>
            <span className="flow-canvas-zoom-text">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              className="flow-canvas-tool-btn"
              title="缩小"
              onClick={() => setZoom((z) => Math.max(0.4, Number((z - 0.1).toFixed(2))))}
            >
              -
            </button>
            <button
              type="button"
              className="flow-canvas-tool-btn"
              title="复位 100%"
              onClick={() => {
                setZoom(1)
                setPan({ x: 20, y: 20 })
              }}
            >
              1:1
            </button>
            <button type="button" className="flow-canvas-tool-btn" title="适应视图" onClick={handleFitView}>
              ⊡
            </button>
          </div>

          {childCount === 0 && (
            <div className="flow-canvas-empty">
              {historyMain ? '这次团队会话没有记录到子 CLI' : '团长正在拆解任务，调用子 CLI 后会在这里生成节点'}
            </div>
          )}

          <div
            className="flow-canvas-stage"
            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`, transformOrigin: '0 0' }}
          >
            <svg className="flow-canvas-svg">
              <FlowArrowDefs prefix="team-run" />
              {(() => {
                const startLayout = layout.get(START_NODE_ID)
                const leaderLayout = layout.get(leaderId)
                if (!startLayout || !leaderLayout) return null
                const geometry = edgeGeometry(
                  {
                    id: START_NODE_ID,
                    kind: 'start',
                    x: startLayout.x,
                    y: startLayout.y,
                    height: startLayout.height
                  },
                  { id: leaderId, kind: 'cli', x: leaderLayout.x, y: leaderLayout.y, height: leaderLayout.height },
                  undefined,
                  edgeObstacles
                )
                return (
                  <path
                    d={geometry.d}
                    className={`flow-edge-path flow-run-edge ${leader ? 'is-done' : ''}`}
                    markerEnd={`url(#${arrowId('team-run', leader ? 'ok' : 'default')})`}
                  />
                )
              })()}
              {teamNodes.map((node) => {
                if (node.leader) return null
                const from = layout.get(leaderId)
                const to = layout.get(node.id)
                if (!from || !to) return null
                const edgeStatus =
                  node.status === 'running'
                    ? 'is-active'
                    : node.status === 'done'
                      ? 'is-done'
                      : node.status === 'failed'
                        ? 'is-failed'
                        : ''
                const tone =
                  node.status === 'running'
                    ? 'accent'
                    : node.status === 'done'
                      ? 'ok'
                      : node.status === 'failed'
                        ? 'err'
                        : 'default'
                const geometry = edgeGeometry(
                  { id: leaderId, kind: 'cli', x: from.x, y: from.y, height: from.height },
                  { id: node.id, kind: 'cli', x: to.x, y: to.y, height: to.height },
                  undefined,
                  edgeObstacles
                )
                return (
                  <path
                    key={node.id}
                    d={geometry.d}
                    className={`flow-edge-path flow-run-edge ${edgeStatus}`}
                    markerEnd={`url(#${arrowId('team-run', tone)})`}
                  />
                )
              })}
            </svg>

            <div className="flow-nodes-layer">
              {canvasNodes.map((node) => {
                const item = layout.get(node.id)
                if (!item) return null
                const isLive =
                  node.term &&
                  node.term.runtime.phase !== 'done' &&
                  node.term.runtime.phase !== 'ended' &&
                  node.term.runtime.phase !== 'error'
                return (
                  <TeamNodeCard
                    key={node.id}
                    node={node}
                    x={item.x}
                    y={item.y}
                    isSelected={node.id === selectedNodeId}
                    tail={isLive ? liveTails[node.id] : undefined}
                    onMeasure={measureCard}
                    onSelect={selectNode}
                    onOpenTerminal={openNodeTerminal}
                  />
                )
              })}
            </div>
          </div>
        </div>

        {/* 右侧属性栏：开始 / 团长 / 子 CLI 四类节点各自的档案、任务、终端与产出 */}
        {inspectorOpen && (
          <aside className="flow-inspector team-inspector">
            {!selectedNode ? (
              <>
                <div className="flow-inspector-head">
                  <h3>运行详情</h3>
                </div>
                <p className="flow-inspector-hint">
                  点击画布中的节点，查看它拉起的终端、任务与产出文档。
                </p>
                <div className="flow-field-group">
                  <label className="flow-field-label">本次进度</label>
                  <div className="flow-run-stats">
                    <div className="flow-run-stat">
                      <span className="flow-run-stat-value">{doneCount}</span>
                      <span className="flow-run-stat-label">已完成</span>
                    </div>
                    <div className="flow-run-stat">
                      <span className="flow-run-stat-value">
                        {runningCount}
                      </span>
                      <span className="flow-run-stat-label">进行中</span>
                    </div>
                    <div className="flow-run-stat">
                      <span className="flow-run-stat-value">{failedCount}</span>
                      <span className="flow-run-stat-label">失败</span>
                    </div>
                  </div>
                </div>
              </>
            ) : selectedNode.isStart ? (
              <>
                <div className="flow-inspector-head">
                  <h3>{selectedNode.label}</h3>
                  <span className="flow-node-badge kind-start">开始</span>
                </div>
                <div className="flow-field-group">
                  <label className="flow-field-label">入口提示词</label>
                  <EntryPromptView
                    state={entry.state}
                    reload={entry.reload}
                    title={leader?.flowTask || '团队启动提示'}
                    fallbackText={entryFallback}
                    fallbackNote="历史会话仅保留首问摘要"
                    emptyHint="未记录入口提示词"
                    preferFallbackOnError
                    workDir={leader?.workDir}
                  />
                </div>
                <div className="flow-field-group">
                  <label className="flow-field-label">团队</label>
                  <div className="flow-field-static">{teamName || 'CLI 团队'}</div>
                  <div className="flow-field-static">
                    {leader
                      ? `${leader.profileLabel ?? leader.cli ?? '主 CLI'}${leader.model ? ` · ${leader.model}` : ''}`
                      : '缺少主会话信息'}
                  </div>
                  <div className="flow-field-static">
                    启动时间：{leader?.startedAt ? new Date(leader.startedAt).toLocaleString() : '—'}
                  </div>
                </div>
                <p className="flow-inspector-hint">
                  团长收到入口提示词后自主拆解任务，并在画布上逐个拉起子 CLI。
                </p>
              </>
            ) : selectedNode.leader ? (
              <>
                <div className="flow-inspector-head">
                  <h3>团长</h3>
                  <span className={`flow-runner-node-badge status-${selectedNode.status}`}>
                    {selectedNode.statusLabel}
                  </span>
                </div>
                <div className="flow-field-group">
                  <label className="flow-field-label">主 CLI 档案</label>
                  <div className="flow-field-static">{selectedNode.label}</div>
                  <div className="flow-field-static">{leader?.model || '默认模型'}</div>
                </div>
                <div className="flow-field-group">
                  <label className="flow-field-label">任务</label>
                  <TaskDocText
                    className="flow-runner-node-msg"
                    text={leader?.flowTask || leader?.initialQuery || '未记录启动任务'}
                    workDir={leader?.workDir}
                  />
                </div>
                <div className="flow-field-group">
                  <label className="flow-field-label">运行状态</label>
                  <div className="flow-run-status-row">
                    <span className={`flow-runner-node-badge status-${selectedNode.status}`}>
                      {selectedNode.statusLabel}
                    </span>
                    {formatDuration(selectedNode.startedAt, selectedNode.endedAt, selectedNode.status === 'running') && (
                      <span className="flow-runner-node-time">
                        {formatDuration(selectedNode.startedAt, selectedNode.endedAt, selectedNode.status === 'running')}
                      </span>
                    )}
                  </div>
                  {leader?.message && (
                    <div className="flow-runner-node-msg">{leader.message}</div>
                  )}
                </div>
                <div className="flow-field-group">
                  <label className="flow-field-label">执行终端</label>
                  {leaderTerm ? (
                    <button
                      type="button"
                      className="flow-runner-terminal"
                      onClick={() => setDrawerTermId(leaderTerm.id)}
                      title="打开团长终端"
                    >
                      <span className={`status-dot ${leaderTerm.runtime.phase}`} />
                      <span className="flow-runner-terminal-name">打开主终端</span>
                      <span className="flow-runner-terminal-meta">
                        {PHASE_LABEL[leaderTerm.runtime.phase] ?? leaderTerm.runtime.phase}
                      </span>
                    </button>
                  ) : (
                    <div className="flow-inspector-hint">主会话已结束，终端只保留历史记录。</div>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="flow-inspector-head">
                  <h3>{selectedNode.label}</h3>
                  <span className={`flow-runner-node-badge status-${selectedNode.status}`}>
                    {selectedNode.statusLabel}
                  </span>
                </div>
                <div className="flow-field-group">
                  <label className="flow-field-label">子 CLI 档案</label>
                  <div className="flow-field-static">{selectedNode.label}</div>
                  <div className="flow-field-static">
                    {selectedTerm
                      ? `${selectedTerm.taskKind ? CHILD_TASK_LABEL[selectedTerm.taskKind] : '子 CLI 任务'} · ${selectedTerm.model || '默认模型'}`
                      : selectedHistory
                        ? `${selectedHistory.taskKind ? CHILD_TASK_LABEL[selectedHistory.taskKind] : '子 CLI 任务'} · ${selectedHistory.model || '默认模型'}`
                        : '—'}
                  </div>
                </div>
                <div className="flow-field-group">
                  <label className="flow-field-label">任务</label>
                  {/* 任务正文里的 @文档 直接可点：在面板内展开全文，不必再去终端里找路径 */}
                  <TaskDocText
                    className="flow-runner-node-msg"
                    text={selectedTerm?.initialQuery || selectedHistory?.initialQuery || selectedNode.detail}
                    workDir={leader?.workDir}
                  />
                </div>
                <div className="flow-field-group">
                  <label className="flow-field-label">运行状态</label>
                  <div className="flow-run-status-row">
                    <span className={`flow-runner-node-badge status-${selectedNode.status}`}>
                      {selectedNode.statusLabel}
                    </span>
                    {formatDuration(selectedNode.startedAt, selectedNode.endedAt, selectedNode.status === 'running') && (
                      <span className="flow-runner-node-time">
                        {formatDuration(selectedNode.startedAt, selectedNode.endedAt, selectedNode.status === 'running')}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flow-field-group">
                  <label className="flow-field-label">执行终端</label>
                  {selectedTerm ? (
                    <button
                      type="button"
                      className="flow-runner-terminal"
                      onClick={() => setDrawerTermId(selectedTerm.id)}
                      title="打开该子 CLI 的终端"
                    >
                      <span className={`status-dot ${selectedTerm.runtime.phase}`} />
                      <span className="flow-runner-terminal-name">打开终端</span>
                      <span className="flow-runner-terminal-meta">
                        {PHASE_LABEL[selectedTerm.runtime.phase] ?? selectedTerm.runtime.phase}
                      </span>
                    </button>
                  ) : (
                    <div className="flow-inspector-hint">该子会话已结束，终端只保留历史记录。</div>
                  )}
                </div>
                <div className="flow-field-group">
                  <label className="flow-field-label">产出文档</label>
                  {selectedTerm ? (
                    selectedTerm.resultFile ? (
                      selectedTerm.done ? (
                        <button
                          type="button"
                          className="flow-runner-result-tag"
                          onClick={() => openOutput(selectedTerm.resultFile!)}
                          title={`点击打开产出文档：${selectedTerm.resultFile}`}
                        >
                          📄 {selectedTerm.resultFile.split(/[\\/]/).pop() || selectedTerm.resultFile}
                        </button>
                      ) : (
                        <div className="flow-inspector-hint">
                          任务完成后可打开：
                          {selectedTerm.resultFile.split(/[\\/]/).pop() || selectedTerm.resultFile}
                        </div>
                      )
                    ) : (
                      <div className="flow-inspector-hint">该节点未产生结果文件</div>
                    )
                  ) : historyResults.length > 0 ? (
                    <>
                      <div className="flow-runner-results-list">
                        {historyResults.slice(0, 1).map((file) => (
                          <button
                            key={file}
                            type="button"
                            className="flow-runner-result-tag"
                            onClick={() => openOutput(file)}
                            title={`点击打开历史产出：${file}`}
                          >
                            📄 {file.split(/[\\/]/).pop() || file}
                          </button>
                        ))}
                      </div>
                      {historyResults.length > 1 && (
                        <details className="team-history-results">
                          <summary>历史结果 {historyResults.length} 份</summary>
                          <div className="flow-runner-results-list">
                            {historyResults.slice(1).map((file) => (
                              <button
                                key={file}
                                type="button"
                                className="flow-runner-result-tag is-auto"
                                onClick={() => openOutput(file)}
                                title={`点击打开历史产出：${file}`}
                              >
                                📄 {file.split(/[\\/]/).pop() || file}
                              </button>
                            ))}
                          </div>
                        </details>
                      )}
                    </>
                  ) : (
                    <div className="flow-inspector-hint">该节点未产生结果文件</div>
                  )}
                </div>
              </>
            )}
          </aside>
        )}

        {drawerTerm && (
          <div className="flow-term-drawer" role="dialog" aria-modal="false" aria-label="团队执行终端">
            <div className="flow-term-drawer-head">
              <span className="flow-term-drawer-title">
                <span className={`status-dot ${drawerTerm.runtime.phase}`} />
                <b>{drawerTerm.id === sessionId ? '团长' : (drawerTerm.profileLabel ?? drawerTerm.cli)}</b>
                <span className="hint">{PHASE_LABEL[drawerTerm.runtime.phase] ?? drawerTerm.runtime.phase}</span>
              </span>
              <button type="button" className="flow-btn flow-btn-sm" onClick={() => setDrawerTermId(null)}>
                关闭
              </button>
            </div>
            <div className="flow-term-drawer-body">
              <TerminalView termId={drawerTerm.id} workDir={drawerTerm.workDir} />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
