import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  FlowConfig,
  FlowControlAction,
  FlowNode,
  FlowNodeKind,
  FlowNodeRun,
  FlowNodeStatus,
  FlowRunState,
  SessionSummary
} from '@shared/types'
import { judgeMaxRuns, referencesOf } from '@shared/flow'
import { profileFullLabel } from '@shared/profile'
import { toast } from '../ToastHost'
import { useSettings } from '../../store'
import { PHASE_LABEL, isQuestionTool } from '../../display'
import ToolIcon from '../ToolIcon'
import TerminalView from '../TerminalView'
import { FlowArrowDefs, arrowId } from './FlowArrowDefs'
import { edgeGeometry, FLOW_NODE_HEIGHT, FLOW_NODE_WIDTH } from './edgeGeometry'

interface FlowRunnerProps {
  sessionId: string
  mainSession?: SessionSummary
  /** 存活终端快照：按 runId 过滤出选中节点拉起的执行终端 */
  sessions: SessionSummary[]
  onSwitchToTerminal?: () => void
  /** 历史会话：运行上下文已卸载，按工作目录读归档运行记录并只读展示 */
  archive?: { workDir: string; workspaceSessionId: string }
  onExit?: () => void
  /** 归档缺失/损坏：没有画布可回放时切回对话正文，避免历史详情成为死路 */
  onShowTranscript?: () => void
}

/** 卡片因实时显示器变高后，同列节点之间的最小纵向间距 */
const NODE_GAP_Y = 16

/**
 * 显示器区的高度预算：与 theme.css 里 `.flow-run-node-monitors` 的 max-height 保持一致。
 * 量到真实高度前先按这个估算，避免首帧把下层节点压在卡片底下；
 * 产出文档 chips 与实时显示器会同时把卡片撑高，这里一并计入。
 */
const MONITORS_MAX_HEIGHT = 340
const CHIP_ROW_HEIGHT = 19
function estimateCardHeight(monitorCount: number, docCount: number): number {
  let height = FLOW_NODE_HEIGHT
  if (monitorCount > 0) {
    height += 6 + Math.min(MONITORS_MAX_HEIGHT, monitorCount * 70 + Math.max(0, monitorCount - 1) * 5)
    height += 4 + CHIP_ROW_HEIGHT
  }
  if (docCount > 0) height += 4 + Math.min(96, docCount * CHIP_ROW_HEIGHT)
  return height
}

/** 卡片内实时显示器的轮询间隔：比会话快照更快，又不会给主进程添太多负担 */
const LIVE_POLL_MS = 900

const KIND_NAMES: Record<FlowNodeKind, string> = {
  start: '开始',
  cli: 'CLI 执行',
  judge: '判断',
  confirm: '用户确认',
  summary: '总结',
  end: '结束'
}

const STATUS_LABELS: Record<FlowNodeStatus, string> = {
  idle: '未开始',
  running: '执行中',
  awaiting_user: '等待确认',
  done: '已完成',
  failed: '失败',
  skipped: '已跳过'
}

/** 格式化耗时 */
function formatDuration(startedAt?: number, endedAt?: number): string {
  if (!startedAt) return ''
  const end = endedAt || Date.now()
  const sec = Math.max(1, Math.round((end - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  return `${min}m ${remSec}s`
}

/** 运行态没有快照、配置里也找不到这张图时的兜底：按执行顺序排成一条水平链 */
function buildFallbackFlow(state: FlowRunState): FlowConfig {
  const order = state.order ?? []
  const nodes: FlowNode[] = order.map((id, idx) => {
    const last = order.length - 1
    const kind: FlowNodeKind = idx === 0 ? 'start' : idx === last ? 'end' : 'cli'
    return {
      id,
      kind,
      title: kind === 'start' ? '开始' : kind === 'end' ? '结束' : id,
      x: 64 + idx * 360,
      y: 120
    }
  })
  return {
    id: state.flowId,
    name: state.flowName,
    nodes,
    edges: order.slice(0, -1).map((id, idx) => ({
      id: `edge-${idx}`,
      from: id,
      to: order[idx + 1],
      rank: 1
    })),
    updatedAt: state.startedAt
  }
}

/** 节点正文的默认说明：运行态还没有进展文案时，用节点配置本身概括这一步 */
function defaultNodeSummary(node: FlowNode): string {
  if (node.kind === 'start') return '流程入口'
  if (node.kind === 'end') return '流程结束'
  if (node.kind === 'confirm') return node.confirm?.question || '等待用户确认'
  if (node.kind === 'summary') return node.summary?.prompt || '总结与归档'
  if (node.kind === 'judge') {
    const limit = judgeMaxRuns(node.judge)
    const refs = referencesOf(node).length
    return `按提示词判定 · 最多 ${limit} 次${refs > 0 ? ` · 引用 ${refs} 份产出` : ''}`
  }
  const count = node.cli?.targets?.length ?? 0
  const mode = node.cli?.readOnly ? '只读检查' : '允许改动'
  return count > 0 ? `${count} 个 CLI · ${mode}` : '未配置执行目标'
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

interface RunNodeCardProps {
  node: FlowNode
  run?: FlowNodeRun
  step: number
  isCurrent: boolean
  isSelected: boolean
  /** 归档里残留的 running/awaiting_user：保留状态但不播实时动画 */
  stale: boolean
  /** 该节点正在执行的子终端与各自的输出尾部：有几个 CLI 就画几个实时显示器 */
  monitors?: { term: SessionSummary; tail: string }[]
  /** 避让后的实际位置：显示器把卡片撑高时下层节点会下推 */
  x: number
  y: number
  /** 卡片真实高度回传：fitView / 居中 / 连线都按真实高度计算 */
  onMeasure: (id: string, height: number) => void
  onSelect: (id: string) => void
  /** 点击正在执行的 CLI：选中该节点并打开对应终端的右侧抽屉 */
  onOpenTerminal: (nodeId: string, termId: string) => void
  /** 点击产出文档名：用系统默认程序打开该文件 */
  onOpenDoc: (path: string) => void
}

/** 执行画布上的节点卡片：只读展示状态，点击后在右侧查看详情 */
const RunNodeCard = memo(function RunNodeCard({
  node,
  run,
  step,
  isCurrent,
  isSelected,
  stale,
  monitors,
  x,
  y,
  onMeasure,
  onSelect,
  onOpenTerminal,
  onOpenDoc
}: RunNodeCardProps): JSX.Element {
  const status = run?.status ?? 'idle'
  const live = status === 'running' && !stale
  const body = run?.error ?? run?.message ?? defaultNodeSummary(node)
  const resultFiles = run?.resultFiles ?? []
  const duration = formatDuration(run?.startedAt, run?.endedAt)
  const judgeLimit = node.kind === 'judge' ? judgeMaxRuns(node.judge) : 0
  const cardRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef(onMeasure)
  measureRef.current = onMeasure

  // 显示器数量变化会让卡片变高：把真实高度报给画布，别再用固定的 88px 猜
  useEffect(() => {
    const el = cardRef.current
    if (!el) return
    const report = (): void => measureRef.current(node.id, el.offsetHeight)
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [node.id])

  return (
    <div
      ref={cardRef}
      className={`flow-run-node status-${status} ${isCurrent ? 'is-current' : ''} ${isSelected ? 'is-selected' : ''} ${stale ? 'is-stale' : ''}`}
      style={{ left: x, top: y }}
      title={`${node.title} · ${STATUS_LABELS[status]}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        onSelect(node.id)
      }}
    >
      <div className="flow-run-node-head">
        <span className={`flow-node-badge kind-${node.kind}`}>{KIND_NAMES[node.kind]}</span>
        <span className="flow-node-title" title={node.title}>
          {node.title}
        </span>
        {step > 0 && <span className="flow-run-node-seq">#{step}</span>}
      </div>

      <div className={`flow-run-node-body ${run?.error ? 'is-error' : ''}`} title={body}>
        {body}
      </div>

      {monitors && monitors.length > 0 && (
        <div
          className="flow-run-node-monitors"
          // 显示器多到超出上限时自己滚动；滚到头再把手势交还画布平移
          onWheel={(e) => {
            const el = e.currentTarget
            if (el.scrollHeight <= el.clientHeight) return
            const atTop = el.scrollTop <= 0
            const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1
            if ((e.deltaY < 0 && atTop) || (e.deltaY > 0 && atBottom)) return
            e.stopPropagation()
          }}
        >
          {monitors.map(({ term, tail }) => {
            const hook = term.runtime.hookTool
            const approval = term.runtime.hookApproval
            const tool = approval?.tool ?? hook?.tool
            const detail = approval?.detail ?? hook?.detail
            const state = approval
              ? approval.kind === 'question'
                ? '等待选择'
                : '等待授权'
              : hook?.tool ?? PHASE_LABEL[term.runtime.phase] ?? term.runtime.phase
            return (
              <div
                className="flow-run-monitor is-clickable"
                key={term.id}
                role="button"
                tabIndex={0}
                title={`点击打开「${term.profileLabel ?? term.cli}」的执行终端`}
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenTerminal(node.id, term.id)
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return
                  e.preventDefault()
                  e.stopPropagation()
                  onOpenTerminal(node.id, term.id)
                }}
              >
                <div className="flow-run-monitor-head">
                  {tool ? (
                    <ToolIcon
                      className="flow-run-monitor-icon"
                      spin={!approval}
                      kind={isQuestionTool(tool) ? 'question' : 'tool'}
                      title={`${approval ? '等待处理' : '执行工具'} ${tool}${detail ? ` · ${detail}` : ''}`}
                    />
                  ) : (
                    <span className={`status-dot ${term.runtime.phase}`} />
                  )}
                  <span className="flow-run-monitor-name" title={term.profileLabel ?? term.cli}>
                    {term.profileLabel ?? term.cli}
                  </span>
                  <span className={`flow-run-monitor-state ${approval ? 'is-waiting' : ''}`} title={state}>
                    {state}
                  </span>
                </div>
                <div className="flow-run-monitor-tail">{tail || term.runtime.message || '等待输出…'}</div>
              </div>
            )
          })}
        </div>
      )}

      {monitors && monitors.length > 0 && (
        <div className="flow-run-node-chips">
          {monitors.map(({ term }) => (
            <button
              key={term.id}
              type="button"
              className="flow-run-node-chip is-term"
              title={`打开「${term.profileLabel ?? term.cli}」的执行终端`}
              onClick={(e) => {
                e.stopPropagation()
                onOpenTerminal(node.id, term.id)
              }}
            >
              <span className="flow-run-node-chip-icon" aria-hidden="true">⌨</span>
              <span className="flow-run-node-chip-text">{term.profileLabel ?? term.cli}</span>
            </button>
          ))}
        </div>
      )}

      {resultFiles.length > 0 && (
        <div
          className="flow-run-node-chips is-docs"
          // 文档多时自己滚动；滚到头再把手势交还画布平移
          onWheel={(e) => {
            const el = e.currentTarget
            if (el.scrollHeight <= el.clientHeight) return
            const atTop = el.scrollTop <= 0
            const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1
            if ((e.deltaY < 0 && atTop) || (e.deltaY > 0 && atBottom)) return
            e.stopPropagation()
          }}
        >
          {resultFiles.map((file) => (
            <button
              key={file}
              type="button"
              className="flow-run-node-chip is-doc"
              title={`打开产出文档：${file}`}
              onClick={(e) => {
                e.stopPropagation()
                onOpenDoc(file)
              }}
            >
              <span className="flow-run-node-chip-icon" aria-hidden="true">📄</span>
              <span className="flow-run-node-chip-text">{file.split(/[\\/]/).pop() || file}</span>
            </button>
          ))}
        </div>
      )}

      <div className="flow-run-node-foot">
        <span className={`flow-runner-node-badge status-${status}`}>{STATUS_LABELS[status]}</span>
        {node.kind === 'judge' && (run?.judgeRuns ?? 0) > 0 && (
          <span
            className={`flow-run-judge-count ${live ? 'is-live' : ''}`}
            title={`当前判断 ${run?.judgeRuns} / ${judgeLimit} 次`}
          >
            判断 {run?.judgeRuns}/{judgeLimit}
          </span>
        )}
        {run?.judgeVerdict && (
          <span className={`flow-run-verdict is-${run.judgeVerdict}`}>
            {run.judgeVerdict === 'pass' ? '通过' : '不通过'}
          </span>
        )}
        {duration && <span className="flow-runner-node-time">{duration}</span>}
        {isCurrent && live && <span className="flow-run-node-live">当前</span>}
      </div>
    </div>
  )
})

/** 运行页上一个会话的选中态：选中的节点 + 右侧终端抽屉里打开的终端 */
type RunnerSelection = { nodeId: string | null; termId: string | null }

/**
 * 选中态按会话存到模块里，不跟着组件卸载一起丢：
 * 切到别的任务、关掉终端抽屉再回来，仍然停在同一个节点上，不用重新点一次。
 */
const selectionBySession = new Map<string, RunnerSelection>()

function readSelection(sessionId: string): RunnerSelection {
  return selectionBySession.get(sessionId) ?? { nodeId: null, termId: null }
}

function writeSelection(sessionId: string, patch: Partial<RunnerSelection>): void {
  selectionBySession.set(sessionId, { ...readSelection(sessionId), ...patch })
}

export function FlowRunner({
  sessionId,
  mainSession,
  sessions,
  onSwitchToTerminal,
  archive,
  onExit,
  onShowTranscript
}: FlowRunnerProps): JSX.Element {
  const archived = Boolean(archive)
  const [runState, setRunState] = useState<FlowRunState | null>(null)
  const [loading, setLoading] = useState(true)
  const [actionBusy, setActionBusy] = useState(false)
  const [targetBusy, setTargetBusy] = useState(false)
  const [selectedNodeId, setSelectedNodeIdState] = useState<string | null>(() => readSelection(sessionId).nodeId)
  /** 右侧终端抽屉里展示的子终端 id */
  const [drawerTermId, setDrawerTermIdState] = useState<string | null>(() => readSelection(sessionId).termId)
  const setSelectedNodeId = useCallback(
    (id: string | null): void => {
      writeSelection(sessionId, { nodeId: id })
      setSelectedNodeIdState(id)
    },
    [sessionId]
  )
  const setDrawerTermId = useCallback(
    (id: string | null): void => {
      writeSelection(sessionId, { termId: id })
      setDrawerTermIdState(id)
    },
    [sessionId]
  )
  /** 点节点卡片上的 CLI：同时选中节点并打开对应终端的抽屉 */
  const openNodeTerminal = useCallback(
    (nodeId: string, termId: string): void => {
      setSelectedNodeId(nodeId)
      setDrawerTermId(termId)
    },
    [setSelectedNodeId, setDrawerTermId]
  )
  const { cfg, clis } = useSettings()

  // 画布视口
  const containerRef = useRef<HTMLDivElement>(null)
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 20, y: 20 })
  const [zoom, setZoom] = useState(1)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const [isPanning, setIsPanning] = useState(false)
  const panStartRef = useRef<{ startX: number; startY: number; initPanX: number; initPanY: number } | null>(null)

  // 跟随当前节点：节点切换时把视口对过去；用户手动平移后仍保持开关控制
  const [followCurrent, setFollowCurrent] = useState(true)
  const lastFollowedRef = useRef<string | null>(null)

  // 挂载时读取状态并订阅变更
  useEffect(() => {
    let alive = true
    setLoading(true)

    window.clichilds
      .flowRunGet({
        sessionId,
        workDir: archive?.workDir,
        workspaceSessionId: archive?.workspaceSessionId
      })
      .then((state) => {
        if (alive) {
          setRunState(state)
          setLoading(false)
        }
      })
      .catch((err) => {
        if (alive) {
          setLoading(false)
          toast(`读取编排运行状态失败：${err instanceof Error ? err.message : String(err)}`)
        }
      })

    const unsubscribe = window.clichilds.onFlowRunChanged((state) => {
      // 只要匹配该会话就更新（支持 sessionId 或 workspaceSessionId 对齐）
      if (
        state.sessionId === sessionId ||
        (mainSession?.workspaceSessionId && state.workspaceSessionId === mainSession.workspaceSessionId) ||
        (archive?.workspaceSessionId && state.workspaceSessionId === archive.workspaceSessionId)
      ) {
        setRunState(state)
      }
    })

    return () => {
      alive = false
      unsubscribe()
    }
  }, [sessionId, mainSession?.workspaceSessionId, archive?.workDir, archive?.workspaceSessionId])

  // 运行态快照优先；老版本运行态没有快照时退回配置里的当前图，再不行按顺序排一条链
  const graph = useMemo(() => {
    if (!runState) return null
    if (runState.flow) return runState.flow
    const saved = cfg?.flows.find((item) => item.id === runState.flowId)
    return saved ?? buildFallbackFlow(runState)
  }, [runState, cfg?.flows])

  const graphNodes = useMemo(() => {
    const map = new Map<string, FlowNode>()
    for (const node of graph?.nodes ?? []) map.set(node.id, node)
    return map
  }, [graph])

  const currentIdRef = useRef<string | undefined>(undefined)
  currentIdRef.current = runState?.currentNodeId

  // 非开始/结束节点的步号：与引擎执行序列一致
  const stepNumbers = useMemo(() => {
    const map = new Map<string, number>()
    let seq = 0
    for (const id of runState?.order ?? []) {
      const node = graphNodes.get(id)
      if (!node || node.kind === 'start' || node.kind === 'end') continue
      seq += 1
      map.set(id, seq)
    }
    return map
  }, [runState?.order, graphNodes])

  // 整体进度与统计
  const { totalNodes, finishedNodes, currentNodeRun, isRunning, isInterrupted } = useMemo(() => {
    const order = runState?.order ?? []
    const nodes = runState?.nodes ?? {}
    let finished = 0
    let currRun: FlowNodeRun | undefined = undefined

    for (const id of order) {
      const r = nodes[id]
      if (r?.status === 'done' || r?.status === 'skipped') {
        finished += 1
      }
      if (id === runState?.currentNodeId) {
        currRun = r
      }
    }

    // 归档残留的 running 不是实时状态：不转圈、不播当前节点动画
    const running = !runState?.stale && order.some((id) => nodes[id]?.status === 'running')
    const interrupted = Boolean(runState?.interrupted)

    return {
      totalNodes: order.length,
      finishedNodes: finished,
      currentNodeRun: currRun,
      isRunning: running,
      isInterrupted: interrupted
    }
  }, [runState])

  const selectedNode = selectedNodeId ? graphNodes.get(selectedNodeId) ?? null : null
  const selectedRun = selectedNodeId ? runState?.nodes[selectedNodeId] : undefined
  const currentNode = runState?.currentNodeId ? graphNodes.get(runState.currentNodeId) : undefined
  const selectedStatus = (selectedRun?.status ?? 'idle') as FlowNodeStatus

  // 每个 runId 对应的执行终端；选中节点后在右侧属性栏列出明细
  const nodeTerminals = useMemo(() => {
    if (!selectedRun?.runId) return []
    return sessions.filter((term) => term.parentTermId === sessionId && term.runId === selectedRun.runId)
  }, [sessions, selectedRun?.runId, sessionId])

  const nodeRuns = runState?.nodes ?? {}

  // 执行中（含等待确认）节点下仍在跑的终端：每张卡片按 CLI 个数画多个实时显示器
  const liveTermsByNode = useMemo(() => {
    const byRun = new Map<string, SessionSummary[]>()
    for (const term of sessions) {
      if (term.role !== 'child' || !term.runId) continue
      if (term.runtime.phase === 'done' || term.runtime.phase === 'ended' || term.runtime.phase === 'error') continue
      const list = byRun.get(term.runId)
      if (list) list.push(term)
      else byRun.set(term.runId, [term])
    }

    const map = new Map<string, SessionSummary[]>()
    for (const node of graph?.nodes ?? []) {
      const run = nodeRuns[node.id]
      if (!run?.runId || (run.status !== 'running' && run.status !== 'awaiting_user')) continue
      const list = byRun.get(run.runId)
      if (list && list.length > 0) map.set(node.id, [...list].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)))
    }
    return map
  }, [sessions, graph?.nodes, nodeRuns])

  // 轮询这些终端的输出尾部：只问还在跑的会话，节点结束后自动停
  const liveTermKey = useMemo(
    () => [...liveTermsByNode.values()].flat().map((term) => term.id).sort().join(','),
    [liveTermsByNode]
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
        // 预览失败不影响编排主流程，下一轮再试
      }
      if (alive) timer = setTimeout(() => void tick(), LIVE_POLL_MS)
    }
    void tick()
    return () => {
      alive = false
      if (timer !== null) clearTimeout(timer)
    }
  }, [liveTermKey])

  const monitorsByNode = useMemo(() => {
    const map = new Map<string, { term: SessionSummary; tail: string }[]>()
    for (const [nodeId, terms] of liveTermsByNode) {
      map.set(
        nodeId,
        terms.map((term) => ({ term, tail: liveTails[term.id] ?? '' }))
      )
    }
    return map
  }, [liveTermsByNode, liveTails])

  /** 卡片真实高度：ResizeObserver 量到后覆盖估算值 */
  const [cardHeights, setCardHeights] = useState<Record<string, number>>({})
  const cardHeightsRef = useRef(cardHeights)
  const measureCard = useCallback((id: string, height: number): void => {
    const rounded = Math.round(height)
    if (!rounded || cardHeightsRef.current[id] === rounded) return
    const next = { ...cardHeightsRef.current, [id]: rounded }
    cardHeightsRef.current = next
    setCardHeights(next)
  }, [])

  /**
   * 视觉布局：卡片变高后，同一列（横向投影重叠超过一半）里纵向相撞的节点依次下推。
   * 卡片位置、连线端点、fitView 与跟随居中都用这一份坐标，避免各算各的。
   */
  const visualLayout = useMemo(() => {
    const list = [...(graph?.nodes ?? [])].sort((a, b) => a.y - b.y || a.x - b.x)
    const map = new Map<string, { x: number; y: number; height: number }>()
    const placed: { x: number; y: number; height: number }[] = []
    for (const node of list) {
      const run = runState?.nodes[node.id]
      const height =
        cardHeights[node.id] ??
        estimateCardHeight(liveTermsByNode.get(node.id)?.length ?? 0, run?.resultFiles?.length ?? 0)
      let y = node.y
      let moved = true
      while (moved) {
        moved = false
        for (const other of placed) {
          const overlapX = Math.min(node.x + FLOW_NODE_WIDTH, other.x + FLOW_NODE_WIDTH) - Math.max(node.x, other.x)
          if (overlapX <= FLOW_NODE_WIDTH / 2) continue
          if (y < other.y + other.height && y + height > other.y) {
            y = other.y + other.height + NODE_GAP_Y
            moved = true
          }
        }
      }
      const visual = { x: node.x, y, height }
      placed.push(visual)
      map.set(node.id, visual)
    }
    return map
  }, [graph?.nodes, cardHeights, liveTermsByNode, runState])
  const visualLayoutRef = useRef(visualLayout)
  visualLayoutRef.current = visualLayout

  /** 连线避让用的节点矩形：用避让后的真实位置与卡片高度，回边才能绕过撑高的卡片 */
  const edgeNodes = useMemo(
    () =>
      (graph?.nodes ?? []).map((node) => {
        const layout = visualLayout.get(node.id)
        return {
          id: node.id,
          kind: node.kind,
          x: layout?.x ?? node.x,
          y: layout?.y ?? node.y,
          height: layout?.height
        }
      }),
    [graph?.nodes, visualLayout]
  )

  const drawerTerm = drawerTermId ? sessions.find((term) => term.id === drawerTermId) : undefined

  // 抽屉里的终端退出后自动收起，避免留下空面板
  useEffect(() => {
    if (drawerTermId && !sessions.some((term) => term.id === drawerTermId)) setDrawerTermId(null)
  }, [sessions, drawerTermId])

  useEffect(() => {
    if (!drawerTermId) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setDrawerTermId(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawerTermId])

  /** 框住全部节点时的缩放比例（按避让后的真实高度） */
  const fitZoomOf = useCallback((rect: DOMRect): number => {
    const layouts = [...visualLayoutRef.current.values()]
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

  // 视图适配：框住全部节点
  const handleFitView = useCallback(() => {
    const layouts = [...visualLayoutRef.current.values()]
    const rect = containerRef.current?.getBoundingClientRect()
    if (layouts.length === 0 || !rect || rect.width < 80 || rect.height < 80) return

    const minX = Math.min(...layouts.map((n) => n.x))
    const maxX = Math.max(...layouts.map((n) => n.x + FLOW_NODE_WIDTH))
    const minY = Math.min(...layouts.map((n) => n.y))
    const maxY = Math.max(...layouts.map((n) => n.y + n.height))
    const fitZoom = fitZoomOf(rect)
    const centerX = (minX + maxX) / 2
    const centerY = (minY + maxY) / 2
    setZoom(fitZoom)
    setPan({ x: rect.width / 2 - centerX * fitZoom, y: rect.height / 2 - centerY * fitZoom })
  }, [fitZoomOf])

  /**
   * 进入执行页时的初始视角：在整图适配的基础上放大一点（至少 105%），
   * 并把正在执行的节点放到视口中心；没有当前节点时才退回整图适配。
   */
  const frameCurrent = useCallback(() => {
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect || rect.width < 80 || rect.height < 80) return
    const id = currentIdRef.current
    const layout = id ? visualLayoutRef.current.get(id) : undefined
    if (!layout) {
      handleFitView()
      return
    }
    const nextZoom = Math.min(1.2, Math.max(fitZoomOf(rect), 1.05))
    setZoom(nextZoom)
    setPan({
      x: rect.width / 2 - (layout.x + FLOW_NODE_WIDTH / 2) * nextZoom,
      y: rect.height / 2 - (layout.y + layout.height / 2) * nextZoom
    })
  }, [fitZoomOf, handleFitView])

  // 居中到某个节点：保持当前缩放，只调整平移
  const focusNode = useCallback((id: string) => {
    const layout = visualLayoutRef.current.get(id)
    const rect = containerRef.current?.getBoundingClientRect()
    if (!layout || !rect || rect.width < 80 || rect.height < 80) return
    setPan({
      x: rect.width / 2 - (layout.x + FLOW_NODE_WIDTH / 2) * zoomRef.current,
      y: rect.height / 2 - (layout.y + layout.height / 2) * zoomRef.current
    })
  }, [])

  // 切入 / 恢复一张新图时：放大到可读尺寸并居中当前节点
  const flowId = runState?.flowId ?? ''
  useEffect(() => {
    if (!flowId) return
    const raf = requestAnimationFrame(() => {
      frameCurrent()
      lastFollowedRef.current = currentIdRef.current ?? null
    })
    return () => cancelAnimationFrame(raf)
  }, [flowId, frameCurrent])

  // 当前节点切换时自动跟随
  useEffect(() => {
    const id = runState?.currentNodeId
    if (!id || !followCurrent) return
    if (lastFollowedRef.current === id) return
    lastFollowedRef.current = id
    focusNode(id)
  }, [runState?.currentNodeId, followCurrent, focusNode])

  // Ctrl/⌘ + 滚轮缩放，普通滚轮平移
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

  // 空白处拖拽平移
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
      const dx = e.clientX - panStartRef.current.startX
      const dy = e.clientY - panStartRef.current.startY
      setPan({
        x: panStartRef.current.initPanX + dx,
        y: panStartRef.current.initPanY + dy
      })
    },
    [isPanning]
  )

  const handleMouseUp = useCallback(() => {
    if (!isPanning) return
    setIsPanning(false)
    panStartRef.current = null
  }, [isPanning])

  // 执行控制动作
  const handleControl = async (action: FlowControlAction) => {
    if (actionBusy) return
    setActionBusy(true)
    try {
      const next = await window.clichilds.flowControl({ sessionId, action })
      if (next) setRunState(next)
      if (action === 'interrupt') toast('已向编排下达中断指令')
      else if (action === 'resume') toast('已恢复编排执行')
      else if (action === 'skip') toast('已跳过当前节点')
      else if (action === 'retry') toast('正在重试当前节点')
    } catch (err) {
      toast(`控制操作失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setActionBusy(false)
    }
  }

  // 产出文档是本地文件，走编排专用通道（externalOpen 只放行 http/https）
  const openResultFile = useCallback(
    (path: string): void => {
      void window.clichilds
        .flowOpenOutput({
          sessionId,
          path,
          workDir: archive?.workDir,
          workspaceSessionId: archive?.workspaceSessionId
        })
        .catch((err: unknown) => {
          toast(`打开文件失败：${err instanceof Error ? err.message : String(err)}`)
        })
    },
    [sessionId, archive?.workDir, archive?.workspaceSessionId]
  )

  // 运行期换执行 CLI：数量与顺序不变，只替换 profileId
  const changeTargetProfile = async (index: number, profileId: string) => {
    if (!selectedNode?.cli || targetBusy) return
    const profileIds = selectedNode.cli.targets.map((target, i) => (i === index ? profileId : target.profileId))
    setTargetBusy(true)
    try {
      const next = await window.clichilds.flowUpdateNode({ sessionId, nodeId: selectedNode.id, profileIds })
      if (next) setRunState(next)
      toast('已更新执行 CLI')
    } catch (err) {
      toast(`修改执行 CLI 失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setTargetBusy(false)
    }
  }

  if (loading && !runState) {
    return (
      <div className="flow-runner-loading">
        <span className="term-boot-spin" />
        <span className="flow-runner-loading-text">
          {archived ? '正在读取编排运行记录…' : '正在同步编排执行状态…'}
        </span>
      </div>
    )
  }

  if (!runState) {
    return (
      <div className="flow-runner-empty">
        <p>{archived ? '该会话没有可展示的编排运行记录' : '暂无编排执行数据'}</p>
        {archived ? (
          <>
            {onShowTranscript && (
              <button type="button" className="flow-btn-primary" onClick={onShowTranscript}>
                查看对话正文
              </button>
            )}
            {onExit && (
              <button type="button" className="flow-btn" onClick={onExit}>
                关闭详情
              </button>
            )}
          </>
        ) : (
          onSwitchToTerminal && (
            <button type="button" className="flow-btn-primary" onClick={onSwitchToTerminal}>
              查看终端
            </button>
          )
        )}
      </div>
    )
  }

  const nodes = graph?.nodes ?? []
  const stale = Boolean(archived && runState.stale)
  const canInterrupt = isRunning && !isInterrupted && !actionBusy
  const canResume = !actionBusy && (
    isInterrupted ||
    currentNodeRun?.status === 'awaiting_user' ||
    // 旧运行态可能停在「当前节点 idle、也没有任何节点在跑」的停滞态，允许「继续」再推进一次
    (currentNodeRun?.status === 'idle' && !isRunning && !runState.finishedAt)
  )
  const canRetry = !actionBusy && currentNodeRun?.status === 'failed'
  const canSkip = !actionBusy && Boolean(
    isInterrupted || currentNodeRun?.status === 'failed' || currentNodeRun?.status === 'awaiting_user'
  )
  const configLocked = archived || selectedStatus === 'running' || selectedStatus === 'awaiting_user' || targetBusy
  const profiles = cfg?.cliConfigs ?? []
  const selectedJudgeProfile =
    selectedNode?.kind === 'judge'
      ? profiles.find((profile) => profile.id === selectedNode.judge?.profileId)
      : undefined

  return (
    <div className="flow-runner-root">
      {/* 顶部简报条 */}
      <header className="flow-runner-header">
        <div className="flow-runner-header-info">
          <span className="flow-runner-title">
            {isRunning && <RunningSnake />}
            {runState.flowName || graph?.name || 'CLI 编排'}
          </span>
          <span className="flow-runner-sub">
            工作目录：{runState.workDir} · 总耗时：{formatDuration(runState.startedAt, runState.finishedAt)}
            {currentNode && !runState.finishedAt ? ` · ${stale ? '上次停在' : '当前'}：${currentNode.title}` : ''}
            {archived ? (stale ? ' · 上次运行未正常结束（只读）' : ' · 历史记录（只读）') : ''}
          </span>
        </div>
        <div className="flow-runner-header-actions">
          {!archived && runState.awaitingApproval !== undefined && runState.awaitingApproval > 0 && (
            <button
              type="button"
              className="flow-runner-btn-approval"
              onClick={onSwitchToTerminal}
              title="子任务需要工具审批，点击切到终端处理"
            >
              ⚠ 有 {runState.awaitingApproval} 个子任务等待授权
            </button>
          )}
          {!archived && onSwitchToTerminal && (
            <button type="button" className="flow-btn" onClick={onSwitchToTerminal} title="查看正在运行的主终端与子终端">
              查看终端
            </button>
          )}
          {archived && onExit && (
            <button type="button" className="flow-btn" onClick={onExit} title="关闭编排运行记录，返回任务列表">
              关闭详情
            </button>
          )}
        </div>
      </header>

      {/* 画布 + 运行详情 */}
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
          {/* 缩放 / 定位工具条 */}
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
            <button
              type="button"
              className={`flow-canvas-tool-btn ${followCurrent ? 'is-on' : ''}`}
              title={followCurrent ? '已跟随当前节点（点击关闭）' : '跟随当前节点'}
              onClick={() => {
                setFollowCurrent((on) => {
                  if (!on) lastFollowedRef.current = null
                  return !on
                })
              }}
            >
              ◎
            </button>
            {runState.currentNodeId && (
              <button
                type="button"
                className="flow-canvas-tool-btn"
                title="定位当前节点"
                onClick={() => frameCurrent()}
              >
                ⌖
              </button>
            )}
          </div>

          {nodes.length === 0 && <div className="flow-canvas-empty">这张编排没有可展示的节点</div>}

          {/* 画布缩放与平移变换容器 */}
          <div
            className="flow-canvas-stage"
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: '0 0'
            }}
          >
            {/* SVG 连线层 */}
            <svg className="flow-canvas-svg">
              <FlowArrowDefs prefix="flow-run" />
              {(graph?.edges ?? []).map((edge) => {
                const fromNode = graphNodes.get(edge.from)
                const toNode = graphNodes.get(edge.to)
                const fromLayout = visualLayout.get(edge.from)
                const toLayout = visualLayout.get(edge.to)
                if (!fromNode || !toNode || !fromLayout || !toLayout) return null
                const fromStatus = nodeRuns[edge.from]?.status ?? 'idle'
                const edgeState = runState.edgeStates?.[edge.id]
                const edgeStatus =
                  edgeState === 'closed'
                    ? 'is-closed'
                    : fromStatus === 'done' || fromStatus === 'skipped'
                      ? 'is-done'
                      : fromStatus === 'running'
                        ? 'is-active'
                        : fromStatus === 'failed'
                          ? 'is-failed'
                          : ''
                const branchClass = edge.branch ? `is-branch-${edge.branch}` : ''
                const tone =
                  edgeState === 'closed'
                    ? 'closed'
                    : edgeStatus === 'is-active'
                      ? 'accent'
                      : edge.branch === 'pass'
                        ? 'ok'
                        : edge.branch === 'fail'
                          ? 'err'
                          : edgeStatus === 'is-done'
                            ? 'ok'
                            : edgeStatus === 'is-failed'
                              ? 'err'
                              : 'default'
                const geometry = edgeGeometry(
                  { ...fromNode, x: fromLayout.x, y: fromLayout.y, height: fromLayout.height },
                  { ...toNode, x: toLayout.x, y: toLayout.y, height: toLayout.height },
                  edge.branch,
                  edgeNodes
                )
                return (
                  <g key={edge.id} className={`flow-run-edge-group ${branchClass}`}>
                    <path
                      d={geometry.d}
                      className={`flow-edge-path flow-run-edge ${edgeStatus} ${branchClass}`}
                      markerEnd={`url(#${arrowId('flow-run', tone)})`}
                    />
                    {edge.branch && edgeState !== 'closed' && (
                      <text
                        x={geometry.labelX}
                        y={geometry.labelY}
                        className={`flow-run-edge-label is-branch-${edge.branch}`}
                        textAnchor="middle"
                        dominantBaseline="middle"
                      >
                        {edge.branch === 'pass' ? '通过' : '不通过'}
                      </text>
                    )}
                  </g>
                )
              })}
            </svg>

            {/* 节点层 */}
            <div className="flow-nodes-layer">
              {nodes.map((node) => {
                const layout = visualLayout.get(node.id)
                return (
                  <RunNodeCard
                    key={node.id}
                    node={node}
                    run={nodeRuns[node.id]}
                    step={stepNumbers.get(node.id) ?? 0}
                    isCurrent={!stale && node.id === runState.currentNodeId}
                    isSelected={node.id === selectedNodeId}
                    stale={stale}
                    monitors={monitorsByNode.get(node.id)}
                    x={layout?.x ?? node.x}
                    y={layout?.y ?? node.y}
                    onMeasure={measureCard}
                    onSelect={setSelectedNodeId}
                    onOpenTerminal={openNodeTerminal}
                    onOpenDoc={openResultFile}
                  />
                )
              })}
            </div>
          </div>
        </div>

        {/* 右侧运行详情：状态、产出、节点配置与运行控制 */}
        <aside className="flow-inspector flow-runner-inspector">
          {!selectedNode ? (
            <>
              <div className="flow-inspector-head">
                <h3>运行详情</h3>
              </div>
              <p className="flow-inspector-hint">点击画布中的节点，查看它的运行状态、执行终端、节点配置与可执行操作。</p>
              <div className="flow-field-group">
                <label className="flow-field-label">本次进度</label>
                <div className="flow-run-stats">
                  <div className="flow-run-stat">
                    <span className="flow-run-stat-value">{finishedNodes}</span>
                    <span className="flow-run-stat-label">已完成节点</span>
                  </div>
                  <div className="flow-run-stat">
                    <span className="flow-run-stat-value">{Math.max(0, totalNodes - finishedNodes)}</span>
                    <span className="flow-run-stat-label">待推进</span>
                  </div>
                  <div className="flow-run-stat">
                    <span className="flow-run-stat-value">{totalNodes}</span>
                    <span className="flow-run-stat-label">总节点</span>
                  </div>
                </div>
              </div>
              {currentNode && (
                <div className="flow-field-group">
                  <label className="flow-field-label">当前节点</label>
                  <div className="flow-field-static">{currentNode.title}</div>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="flow-inspector-head">
                <h3>{selectedNode.title}</h3>
                <span className={`flow-node-badge kind-${selectedNode.kind}`}>{KIND_NAMES[selectedNode.kind]}</span>
              </div>

              <div className="flow-field-group">
                <label className="flow-field-label">运行状态</label>
                <div className="flow-run-status-row">
                  <span className={`flow-runner-node-badge status-${selectedStatus}`}>
                    {STATUS_LABELS[selectedStatus]}
                  </span>
                  {selectedRun?.startedAt && (
                    <span className="flow-runner-node-time">
                      {formatDuration(selectedRun.startedAt, selectedRun.endedAt)}
                    </span>
                  )}
                </div>
              </div>

              {selectedRun?.message && (
                <div className="flow-field-group">
                  <label className="flow-field-label">进展</label>
                  <div className="flow-runner-node-msg">{selectedRun.message}</div>
                </div>
              )}

              {selectedRun?.error && (
                <div className="flow-runner-node-err">
                  <span className="flow-runner-node-err-title">错误：</span>
                  {selectedRun.error}
                </div>
              )}

              {!selectedRun?.message && !selectedRun?.error && (
                <div className="flow-field-group">
                  <label className="flow-field-label">说明</label>
                  <div className="flow-runner-node-msg">{defaultNodeSummary(selectedNode)}</div>
                </div>
              )}

              {selectedRun?.resultFiles && selectedRun.resultFiles.length > 0 && (
                <div className="flow-field-group">
                  <label className="flow-field-label">产出文档（{selectedRun.resultFiles.length}）</label>
                  <div className="flow-runner-results-list">
                    {selectedRun.resultFiles.map((file) => {
                      const name = file.split(/[\\/]/).pop() || file
                      return (
                        <button
                          key={file}
                          type="button"
                          className="flow-runner-result-tag"
                          onClick={() => openResultFile(file)}
                          title={`点击打开产出文档：${file}`}
                        >
                          📄 {name}
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}

              {selectedRun?.autoResultFiles && selectedRun.autoResultFiles.length > 0 && (
                <div className="flow-field-group">
                  <label className="flow-field-label">
                    运行结果（{selectedRun.autoResultFiles.length}）
                  </label>
                  <div className="flow-runner-results-list">
                    {selectedRun.autoResultFiles.map((file) => {
                      const name = file.split(/[\\/]/).pop() || file
                      return (
                        <button
                          key={file}
                          type="button"
                          className="flow-runner-result-tag"
                          onClick={() => openResultFile(file)}
                          title={`该目标未设置输出文档，这是自动命名的运行结果：${file}`}
                        >
                          📄 {name}
                        </button>
                      )
                    })}
                  </div>
                  <p className="flow-inspector-hint">
                    这些目标没有设置固定产出文档，结果文件按运行自动命名，不能被后续节点引用。
                  </p>
                </div>
              )}

              {/* 节点配置：CLI 执行节点可运行期更换档案，目标数量固定不可删除 */}
              <div className="flow-field-group">
                <label className="flow-field-label">节点配置</label>
                {selectedNode.kind === 'cli' ? (
                  <>
                    <div className="flow-field-static">
                      {selectedNode.cli?.readOnly ? '只读检查，不改业务代码' : '允许改动代码'} ·{' '}
                      {selectedNode.cli?.targets.length ?? 0} 个执行目标
                    </div>
                    {(selectedNode.cli?.targets ?? []).map((target, index) => {
                      const usedByOthers = new Set(
                        (selectedNode.cli?.targets ?? [])
                          .filter((_, i) => i !== index)
                          .map((item) => item.profileId)
                      )
                      const missing = !profiles.some((profile) => profile.id === target.profileId)
                      return (
                        <div className="flow-runner-target" key={target.id}>
                          <div className="flow-runner-target-head">
                            <span className="flow-runner-target-seq">#{index + 1}</span>
                            <select
                              className="flow-runner-target-select"
                              value={target.profileId}
                              disabled={configLocked}
                              title={
                                configLocked
                                  ? archived
                                    ? '历史记录只读，不能更换执行 CLI'
                                    : '节点正在执行，请先中断后再修改'
                                  : '更换该目标使用的 CLI 类型与权限档案'
                              }
                              onChange={(event) => changeTargetProfile(index, event.target.value)}
                            >
                              {missing && <option value={target.profileId}>档案已失效：{target.profileId}</option>}
                              {profiles.map((profile) => (
                                <option
                                  key={profile.id}
                                  value={profile.id}
                                  disabled={usedByOthers.has(profile.id)}
                                >
                                  {profileFullLabel(profile, clis)}
                                  {clis.some((status) => status.id === profile.cli && status.installed) ? '' : '（未安装）'}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="flow-runner-target-prompt">{target.prompt}</div>
                          {target.outputFile && (
                            <div className="flow-runner-target-output">固定产出：{target.outputFile}</div>
                          )}
                        </div>
                      )
                    })}
                    <p className="flow-inspector-hint">
                      下拉里选的是执行该目标的 CLI 类型与权限档案，可直接换成其它 CLI；
                      只能更换档案，不能增加或删除执行目标
                      {configLocked
                        ? archived
                          ? '；历史记录只读，不能更换。'
                          : '；节点执行中不可修改，请先中断。'
                        : '。'}
                    </p>
                    {(referencesOf(selectedNode).length ?? 0) > 0 && (
                      <div className="flow-runner-target-output">
                        引用前序产出 {referencesOf(selectedNode).length} 份，随任务一并交给子 CLI 阅读。
                      </div>
                    )}
                  </>
                ) : selectedNode.kind === 'judge' ? (
                  <>
                    <div className="flow-field-static">
                      按提示词判定 · 最多 {judgeMaxRuns(selectedNode.judge)} 次
                      {selectedRun?.judgeRuns !== undefined
                        ? ` · 当前判断 ${selectedRun.judgeRuns} / ${judgeMaxRuns(selectedNode.judge)} 次`
                        : ''}
                    </div>
                    <div className="flow-runner-target">
                      <div className="flow-runner-target-head">
                        <span className="flow-runner-target-seq">CLI</span>
                        <span className="flow-runner-target-select is-static">
                          {selectedJudgeProfile
                            ? profileFullLabel(selectedJudgeProfile, clis)
                            : selectedNode.judge?.profileId || '未指定判断 CLI'}
                        </span>
                      </div>
                      <div className="flow-runner-target-prompt">
                        {selectedNode.judge?.prompt || '未填写判断提示词'}
                      </div>
                      <div className="flow-runner-target-output">
                        引用前序产出 {referencesOf(selectedNode).length} 份 · 通过 / 不通过两个出口
                      </div>
                    </div>
                    {selectedRun?.judgeVerdict && (
                      <div className="flow-runner-target-output">
                        最近结论：{selectedRun.judgeVerdict === 'pass' ? '通过' : '不通过'}
                      </div>
                    )}
                  </>
                ) : selectedNode.kind === 'confirm' ? (
                  <div className="flow-runner-node-msg">{selectedNode.confirm?.question || '未填写确认文案'}</div>
                ) : selectedNode.kind === 'summary' ? (
                  <div className="flow-runner-node-msg">{selectedNode.summary?.prompt || '未填写总结提示词'}</div>
                ) : (
                  <div className="flow-field-static">流程入口 / 出口节点，没有执行配置</div>
                )}
              </div>

            </>
          )}

          {/* 运行控制：中断 / 继续 / 重试 / 跳过（原底部工具条迁入右侧属性栏）；历史回放不给操作入口 */}
          {!archived && (
            <div className="flow-field-group flow-runner-controls">
              <label className="flow-field-label">运行控制</label>
              <div className="flow-runner-node-actions">
                <button
                  type="button"
                  className="flow-btn flow-btn-sm"
                  disabled={!canInterrupt}
                  onClick={() => handleControl('interrupt')}
                  title="中断编排推进；已拉起的子终端保留"
                >
                  中断
                </button>
                <button
                  type="button"
                  className="flow-btn flow-btn-sm"
                  disabled={!canResume}
                  onClick={() => handleControl('resume')}
                  title="继续执行编排 / 确认当前等待节点"
                >
                  继续
                </button>
                <button
                  type="button"
                  className="flow-btn flow-btn-sm"
                  disabled={!canRetry}
                  onClick={() => handleControl('retry')}
                  title="重试当前失败的节点"
                >
                  重试
                </button>
                <button
                  type="button"
                  className="flow-btn flow-btn-sm"
                  disabled={!canSkip}
                  onClick={() => handleControl('skip')}
                  title="跳过当前节点，进入下一个节点"
                >
                  跳过
                </button>
              </div>
              <div className="flow-runner-progress">
                进度：{finishedNodes} / {totalNodes}
                {currentNodeRun?.status === 'awaiting_user' ? ' · 等待确认' : ''}
              </div>
            </div>
          )}

          {/* 该节点拉起的执行终端固定在右侧栏底部：点击后在上方抽屉里直接操作 */}
          {!archived && selectedNode && (
            <div className="flow-field-group flow-runner-terminals">
              <label className="flow-field-label">执行终端（{nodeTerminals.length}）</label>
              {selectedRun?.runId ? (
                nodeTerminals.length > 0 ? (
                  <div className="flow-runner-terminal-list">
                    {nodeTerminals.map((term) => (
                      <button
                        key={term.id}
                        type="button"
                        className={`flow-runner-terminal ${term.id === drawerTermId ? 'on' : ''}`}
                        onClick={() => setDrawerTermId(term.id)}
                        title={`打开 ${term.profileLabel ?? term.cli} 的终端`}
                      >
                        <span className={`status-dot ${term.runtime.phase}`} />
                        <span className="flow-runner-terminal-name">
                          {term.profileLabel ?? term.cli}
                        </span>
                        <span className="flow-runner-terminal-meta">
                          {PHASE_LABEL[term.runtime.phase] ?? term.runtime.phase}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="flow-inspector-hint">该节点的执行终端已结束，可在「查看终端」里找到历史记录。</div>
                )
              ) : (
                <div className="flow-inspector-hint">节点拉起子任务后，这里会列出它的执行终端。</div>
              )}
              <p className="flow-inspector-hint">
                主终端只负责编排调度与总结，不执行节点任务；节点里每个执行目标都会拉起一个子终端，
                所以「主终端 + 子终端」会同时存在。
              </p>
            </div>
          )}
        </aside>

        {/* 右侧终端抽屉：直接复用工作台的 xterm 视图 */}
        {drawerTerm && (
          <div className="flow-term-drawer" role="dialog" aria-modal="false" aria-label="节点执行终端">
            <div className="flow-term-drawer-head">
              <span className="flow-term-drawer-title">
                <span className={`status-dot ${drawerTerm.runtime.phase}`} />
                <b>{drawerTerm.profileLabel ?? drawerTerm.cli}</b>
                <span className="hint">
                  {drawerTerm.index ? `#${drawerTerm.index} · ` : ''}
                  {PHASE_LABEL[drawerTerm.runtime.phase] ?? drawerTerm.runtime.phase}
                </span>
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
