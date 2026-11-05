import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type {
  FlowBubble,
  FlowConfig,
  FlowControlAction,
  FlowNode,
  FlowNodeKind,
  FlowNodeRun,
  FlowNodeStatus,
  FlowRound,
  FlowRunState,
  SessionSummary
} from '@shared/types'
import { toast, toastOk, toastFail } from '../ToastHost'
import { useSettings } from '../../store'
import { PHASE_LABEL } from '../../display'
import TerminalView from '../TerminalView'
import { focusTerminal } from '../../terminalPool'
import { FlowArrowDefs, arrowId } from './FlowArrowDefs'
import { edgeGeometry, FLOW_NODE_WIDTH } from './edgeGeometry'
import { BUBBLE_WIDTH, bubbleLinkPath, rectInside, unionBounds } from './bubbleLayout'
import type { BubbleRect } from './bubbleLayout'
import { BubbleCard } from './BubbleCard'
import { isLatestRoundBubble } from './bubbleMeta'
import RunNodeCard, { RunningSnake } from './RunNodeCard'
import { formatDuration } from './nodeMeta'
import { useEntryPrompt } from './entryPrompt'
import { FlowRunInspector } from './FlowRunInspector'
import {
  readSelection,
  markFlowResumeAction,
  takeFlowResumeAction,
  writeSelection
} from './flowResume'
import type { ArchivedResumeAction } from './flowResume'
import { useCanvasViewport } from './useCanvasViewport'
import { useCanvasDragLayout } from './useCanvasDragLayout'
import type { CanvasDragLayout } from './useCanvasDragLayout'
import { useFlowBubbles } from './useFlowBubbles'
import { useNodeMonitors } from './useNodeMonitors'

// 团队运行页从本模块取入口提示词相关实现，拆分后保持原有导入路径可用
export { EntryPromptView, entryFirstLine, useEntryPrompt } from './entryPrompt'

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
  /** 会话已结束但可恢复：点「恢复会话并重试」时由调用方重新拉起主 CLI 与原对话 */
  onResumeSession?: () => void
  /** 不能恢复的原因（终端环境不符、档案缺失等）：如实展示，避免按钮点了没反应 */
  resumeBlockedReason?: string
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

export function FlowRunner({
  sessionId,
  mainSession,
  sessions,
  onSwitchToTerminal,
  archive,
  onExit,
  onShowTranscript,
  onResumeSession,
  resumeBlockedReason
}: FlowRunnerProps): JSX.Element {
  const [runState, setRunState] = useState<FlowRunState | null>(null)
  /**
   * 归档位只决定「从会话目录读运行记录」；主终端还活着时它仍是实时运行态，
   * 不能按只读渲染，否则历史详情里连重试入口都没有。
   */
  const archived = Boolean(archive) && runState?.live !== true
  const [loading, setLoading] = useState(true)
  const [actionBusy, setActionBusy] = useState(false)
  const [targetBusy, setTargetBusy] = useState(false)
  const [selectedNodeId, setSelectedNodeIdState] = useState<string | null>(() => readSelection(sessionId).nodeId)
  /** 右栏展示的气泡：选中节点与气泡是同一套选中态，气泡被裁剪后自动回退 */
  const [selectedBubbleId, setSelectedBubbleIdState] = useState<string | null>(
    () => readSelection(sessionId).bubbleId ?? null
  )
  /** 右侧终端抽屉里展示的子终端 id */
  const [drawerTermId, setDrawerTermIdState] = useState<string | null>(() => readSelection(sessionId).termId)
  /** 历史详情底栏的产出文档浮层 */
  const [docPanelOpen, setDocPanelOpen] = useState(false)
  const setSelectedNodeId = useCallback(
    (id: string | null): void => {
      // 换节点时把气泡选中一起清掉，右栏才不会停在上一条气泡上
      writeSelection(sessionId, { nodeId: id, bubbleId: null })
      setSelectedNodeIdState(id)
      setSelectedBubbleIdState(null)
    },
    [sessionId]
  )
  const setSelectedBubbleId = useCallback(
    (id: string | null): void => {
      writeSelection(sessionId, { bubbleId: id })
      setSelectedBubbleIdState(id)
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
  /** 点气泡：右栏打开气泡属性栏，同时把所属节点设为选中 */
  const selectBubble = useCallback(
    (bubbleId: string): void => {
      const bubble = (runState?.bubbles ?? []).find((item) => item.id === bubbleId)
      if (!bubble) return
      writeSelection(sessionId, { nodeId: bubble.nodeId, bubbleId })
      setSelectedNodeIdState(bubble.nodeId)
      setSelectedBubbleIdState(bubbleId)
    },
    [sessionId, runState?.bubbles]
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

  // 跟随当前节点：节点切换时把视口对过去；用户手动平移后仍保持开关控制
  const [followCurrent, setFollowCurrent] = useState(true)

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
          toastFail(`读取编排运行状态失败：${err instanceof Error ? err.message : String(err)}`)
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

  /** 恢复会话后的控制动作必须用当前 pty id：历史记录里存的是恢复前的旧 id，只有运行态里的 sessionId 一定可解析 */
  const controlSessionId = runState?.live && runState.sessionId ? runState.sessionId : sessionId

  // 从历史详情点「恢复会话并继续 / 重试」：运行态恢复实时后，把那次动作补上（只消费一次）
  useEffect(() => {
    if (!runState?.live || archived) return
    const pending = takeFlowResumeAction(runState.workspaceSessionId)
    if (!pending) return
    const currentId = runState.currentNodeId
    const currentRun = currentId ? runState.nodes[currentId] : undefined
    // 引擎的继续/重试只作用于当前节点：恢复后当前节点变了就不执行，免得误伤别的节点
    if (pending.nodeId && currentId && pending.nodeId !== currentId) return
    if (pending.action === 'retry' && currentRun?.status !== 'failed') return
    // 「继续」只对可推进的当前节点有意义：没有当前节点时靠 interrupted 标记让引擎重新推进
    if (
      pending.action === 'resume' &&
      currentRun &&
      currentRun.status !== 'idle' &&
      currentRun.status !== 'failed' &&
      currentRun.status !== 'awaiting_user'
    ) {
      return
    }
    void window.clichilds
      .flowControl({ sessionId: runState.sessionId || sessionId, action: pending.action })
      .then((next) => {
        if (next) setRunState(next)
        toastOk(pending.action === 'retry' ? '已恢复编排，正在重试该节点' : '已恢复编排，继续执行')
      })
      .catch((err) => {
        toastFail(
          `恢复后${pending.action === 'retry' ? '重试' : '继续'}失败：${err instanceof Error ? err.message : String(err)}`
        )
      })
  }, [archived, runState, sessionId])

  // 运行态快照优先；老版本运行态没有快照时退回配置里的当前图，再不行按顺序排一条链
  const graph = useMemo(() => {
    if (!runState) return null
    if (runState.flow) return runState.flow
    const saved = cfg?.flows.find((item) => item.id === runState.flowId)
    return saved ?? buildFallbackFlow(runState)
  }, [runState, cfg?.flows])
  const nodes = useMemo(() => graph?.nodes ?? [], [graph?.nodes])

  const graphNodes = useMemo(() => {
    const map = new Map<string, FlowNode>()
    for (const node of nodes) map.set(node.id, node)
    return map
  }, [nodes])

  const nodeIds = useMemo(() => new Set(nodes.map((node) => node.id)), [nodes])

  // 开始节点入口正文：运行态里记着会话目录，历史回放则靠归档定位
  const entryWorkDir = mainSession?.workDir ?? archive?.workDir ?? runState?.workDir
  const entryWsid = mainSession?.workspaceSessionId ?? archive?.workspaceSessionId ?? runState?.workspaceSessionId
  const hasStartNode = useMemo(() => nodes.some((node) => node.kind === 'start'), [nodes])
  const entry = useEntryPrompt(entryWorkDir, entryWsid, 'flow/input.md', hasStartNode)
  const flowTask = mainSession?.flowTask?.trim() || runState?.flowName || ''
  const entryText = entry.state.status === 'ok' ? entry.state.text : undefined

  // 轮次徽章点击后把右栏产出区滚进视野（滚动本身由详情面板自己完成）
  const [roundsFocus, setRoundsFocus] = useState(0)
  const openRounds = useCallback(
    (nodeId: string): void => {
      setSelectedNodeId(nodeId)
      setRoundsFocus((value) => value + 1)
    },
    [setSelectedNodeId]
  )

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
    const nodeRuns = runState?.nodes ?? {}
    let finished = 0
    let currRun: FlowNodeRun | undefined = undefined

    for (const id of order) {
      const r = nodeRuns[id]
      if (r?.status === 'done' || r?.status === 'skipped') {
        finished += 1
      }
      if (id === runState?.currentNodeId) {
        currRun = r
      }
    }

    // 归档残留的 running 不是实时状态：不转圈、不播当前节点动画
    const running = !runState?.stale && order.some((id) => nodeRuns[id]?.status === 'running')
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
  const selectedRounds: FlowRound[] = selectedRun?.rounds ?? []
  const selectedAttempts = selectedRun?.attempts ?? selectedRounds.length
  /** 选中的气泡实时从运行态里查，避免缓存副本在引擎裁剪后变成悬空对象 */
  const selectedBubble = useMemo(
    () =>
      selectedBubbleId
        ? (runState?.bubbles ?? []).find((bubble) => bubble.id === selectedBubbleId) ?? null
        : null,
    [selectedBubbleId, runState?.bubbles]
  )
  const selectedBubbleHoldActive = Boolean(
    selectedBubble && selectedBubble.kind === 'confirm' && runState?.bubbleHoldActive?.includes(selectedBubble.nodeId)
  )
  const selectedBubbleTermAlive = Boolean(
    selectedBubble?.termId && sessions.some((term) => term.id === selectedBubble.termId)
  )

  // 气泡被引擎裁剪（超过记录上限）或换图后，选中的气泡可能已经不存在：自动回退到节点详情
  useEffect(() => {
    if (!selectedBubbleId || !runState) return
    if ((runState.bubbles ?? []).some((bubble) => bubble.id === selectedBubbleId)) return
    setSelectedBubbleIdState(null)
    writeSelection(sessionId, { bubbleId: null })
  }, [selectedBubbleId, runState, sessionId])

  const [bubbleLogOpen, setBubbleLogOpen] = useState(false)

  // 每个 runId 对应的执行终端；选中节点后在右侧属性栏列出明细
  const nodeTerminals = useMemo(() => {
    if (!selectedRun?.runId) return []
    return sessions.filter((term) => term.parentTermId === sessionId && term.runId === selectedRun.runId)
  }, [sessions, selectedRun?.runId, sessionId])

  const nodeRuns = useMemo(() => runState?.nodes ?? {}, [runState?.nodes])

  /** 右栏气泡记录：pending 置顶，其余按创建时间倒序；不截断，引擎总量上限 50 已足够 */
  const { monitorsByNode, liveTermsByNode } = useNodeMonitors({ sessions, nodes, nodeRuns })

  const flowBubbles = useFlowBubbles({
    bubbles: runState?.bubbles,
    nodeIds,
    archived,
    controlSessionId,
    applyRunState: setRunState,
    onError: toastFail,
    resetKey: runState?.flowId ?? ''
  })

  const nodeBubbles = useMemo(() => {
    if (!selectedNodeId) return [] as FlowBubble[]
    const list = flowBubbles.bubblesByNode.get(selectedNodeId) ?? []
    return [...list].sort(
      (a, b) =>
        (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1) || b.createdAt - a.createdAt
    )
  }, [flowBubbles.bubblesByNode, selectedNodeId])

  // 视口与摆放互相需要对方的计算结果：用 ref 打通，getter 永远读最新一份布局
  const layoutStore = useRef<CanvasDragLayout | null>(null)

  const graphBounds = useCallback((): BubbleRect | null => {
    const current = layoutStore.current
    if (!current) return null
    const rects: BubbleRect[] = [...current.visualLayout.values()].map((layout) => ({
      x: layout.x,
      y: layout.y,
      w: FLOW_NODE_WIDTH,
      h: layout.height
    }))
    for (const item of current.bubbleItems) rects.push({ x: item.x, y: item.y, w: item.w, h: item.h })
    for (const fold of current.bubbleFolds) rects.push({ x: fold.x, y: fold.y, w: fold.w, h: fold.h })
    return unionBounds(rects)
  }, [])

  const getNodeRect = useCallback((id: string): BubbleRect | null => {
    const layout = layoutStore.current?.visualLayout.get(id)
    return layout ? { x: layout.x, y: layout.y, w: FLOW_NODE_WIDTH, h: layout.height } : null
  }, [])

  const getPendingBubbles = useCallback((nodeId: string | null): BubbleRect[] => {
    if (!nodeId) return []
    const items = layoutStore.current?.bubbleItems ?? []
    return items
      .filter((item) => item.bubble.nodeId === nodeId && item.bubble.status === 'pending')
      .map((item) => ({ x: item.x, y: item.y, w: item.w, h: item.h }))
  }, [])

  const hasCanvas = Boolean(runState) && !loading
  const flowId = runState?.flowId ?? ''

  const viewport = useCanvasViewport({
    ready: hasCanvas,
    frameKey: flowId,
    currentNodeId: runState?.currentNodeId,
    followCurrent,
    getBounds: graphBounds,
    getNodeRect,
    getPendingBubbles,
    onBlankPress: () => setSelectedNodeId(null)
  })

  const layout = useCanvasDragLayout({
    nodes,
    nodeRuns,
    liveTermsByNode,
    bubbleNodeIds: flowBubbles.bubbleNodeIds,
    bubblesByNode: flowBubbles.bubblesByNode,
    hiddenHintIds: flowBubbles.hiddenHintIds,
    bubbleHeights: flowBubbles.bubbleHeights,
    resetKey: flowId
  })
  layoutStore.current = layout

  const { visualLayout, bubbleItems, bubbleFolds } = layout

  /**
   * 新到的待确认气泡如果落在视口外，主动取景一次：
   * 用户平移到画布别处时，confirm 气泡不能静默出现在看不见的地方。
   * 只在「新出现」时判断，拖动气泡不会把视口拽走。
   */
  const pendingKey = useMemo(
    () =>
      bubbleItems
        .filter((item) => item.bubble.kind === 'confirm' && item.bubble.status === 'pending')
        .map((item) => item.bubble.id)
        .join(','),
    [bubbleItems]
  )
  const seenPendingRef = useRef<Set<string> | null>(null)
  const framePendingNode = viewport.frameNode
  const visibleRectNow = viewport.visibleRectNow
  useEffect(() => {
    const ids = pendingKey ? pendingKey.split(',') : []
    const seen = seenPendingRef.current
    if (!seen) {
      seenPendingRef.current = new Set(ids)
      return
    }
    const fresh = ids.filter((id) => !seen.has(id))
    for (const id of ids) seen.add(id)
    if (fresh.length === 0) return
    const view = visibleRectNow()
    if (!view) return
    const items = layoutStore.current?.bubbleItems ?? []
    const target = items.find((item) => fresh.includes(item.bubble.id) && !rectInside(item, view))
    if (target) framePendingNode(target.bubble.nodeId)
  }, [pendingKey, framePendingNode, visibleRectNow])

  /** 连线避让用的节点矩形：用避让后的真实位置与卡片高度，回边才能绕过撑高的卡片 */
  const edgeNodes = useMemo(
    () =>
      nodes.map((node) => {
        const current = visualLayout.get(node.id)
        return {
          id: node.id,
          kind: node.kind,
          x: current?.x ?? node.x,
          y: current?.y ?? node.y,
          height: current?.height
        }
      }),
    [nodes, visualLayout]
  )

  const drawerTerm = drawerTermId ? sessions.find((term) => term.id === drawerTermId) : undefined

  // 抽屉里的终端退出后自动收起，避免留下空面板
  useEffect(() => {
    if (drawerTermId && !sessions.some((term) => term.id === drawerTermId)) setDrawerTermId(null)
  }, [sessions, drawerTermId])

  // 抽屉打开后把焦点送进终端：xterm 只有 textarea 拿到焦点，才会把 Shift+Tab 等按键交给 CLI
  useEffect(() => {
    if (!drawerTermId) return
    const raf = requestAnimationFrame(() => focusTerminal(drawerTermId))
    return () => cancelAnimationFrame(raf)
  }, [drawerTermId])

  useEffect(() => {
    if (!drawerTermId) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setDrawerTermId(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawerTermId])

  /** 历史详情底栏的产出清单：只收配置了固定产出的文档，与节点卡片上的「产出文档」同口径 */
  const archivedDocs = useMemo(() => {
    if (!archived) return [] as { nodeTitle: string; path: string }[]
    const list: { nodeTitle: string; path: string }[] = []
    const seen = new Set<string>()
    for (const node of nodes) {
      const run = runState?.nodes[node.id]
      for (const file of run?.resultFiles ?? []) {
        if (seen.has(file)) continue
        seen.add(file)
        list.push({ nodeTitle: node.title, path: file })
      }
    }
    return list
  }, [archived, nodes, runState?.nodes])

  const archivedFailed = useMemo(
    () => Object.values(runState?.nodes ?? {}).some((run) => run.status === 'failed'),
    [runState?.nodes]
  )

  /**
   * 归档回放里本次编排还没走完：这类详情不能整页按「只读」锁死，
   * 至少要让用户恢复会话把停止的节点继续/重试。已完整结束的记录仍是纯只读。
   * 注：应用被直接关掉时节点可能停在 running（没走 detach 收尾），也算未走完。
   */
  const archivedIncomplete = useMemo(() => {
    if (!archived || !runState || runState.finishedAt) return false
    return (runState.order ?? []).some((id) => {
      const status = runState.nodes[id]?.status ?? 'idle'
      return status !== 'done' && status !== 'skipped'
    })
  }, [archived, runState])

  // 执行控制动作
  const handleControl = async (action: FlowControlAction) => {
    if (actionBusy) return
    setActionBusy(true)
    try {
      const next = await window.clichilds.flowControl({ sessionId: controlSessionId, action })
      if (next) setRunState(next)
      if (action === 'interrupt') toastOk('已向编排下达中断指令')
      else if (action === 'resume') toastOk('已恢复编排执行')
      else if (action === 'skip') toastOk('已跳过当前节点')
      else if (action === 'retry') toast('正在重试当前节点')
    } catch (err) {
      toastFail(`控制操作失败：${err instanceof Error ? err.message : String(err)}`)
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
          toastFail(`打开文件失败：${err instanceof Error ? err.message : String(err)}`)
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
      const next = await window.clichilds.flowUpdateNode({
        sessionId: controlSessionId,
        nodeId: selectedNode.id,
        profileIds
      })
      if (next) setRunState(next)
      toastOk('已更新执行 CLI')
    } catch (err) {
      toastFail(`修改执行 CLI 失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setTargetBusy(false)
    }
  }

  /**
   * 历史详情里恢复会话并把停下的编排接着跑：恢复原对话是跨页面动作，
   * 先把动作按 workspaceSessionId 记下，实时画布挂载后消费一次。
   * nodeId 传当前待推进节点；「继续」用于推进它，「重试」用于失败节点重新派发。
   */
  const resumeFromArchive = (action: ArchivedResumeAction, nodeId?: string | null): void => {
    if (!onResumeSession) return
    const wsid = archive?.workspaceSessionId ?? runState?.workspaceSessionId
    if (wsid) markFlowResumeAction(wsid, action, nodeId ?? runState?.currentNodeId ?? null)
    onResumeSession()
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

  const stale = Boolean(archived && runState.stale)
  const canInterrupt = isRunning && !isInterrupted && !actionBusy
  const canResume =
    !actionBusy &&
    (isInterrupted ||
      currentNodeRun?.status === 'awaiting_user' ||
      // 旧运行态可能停在「当前节点 idle、也没有任何节点在跑」的停滞态，允许「继续」再推进一次
      (currentNodeRun?.status === 'idle' && !isRunning && !runState.finishedAt))
  const canRetry = !actionBusy && currentNodeRun?.status === 'failed'
  const canSkip =
    !actionBusy &&
    Boolean(isInterrupted || currentNodeRun?.status === 'failed' || currentNodeRun?.status === 'awaiting_user')
  const selectedIsCurrent = Boolean(selectedNode && runState.currentNodeId === selectedNode.id)
  /** 没有恢复入口时要说清楚：是环境不允许，还是当前页面（如记忆页回放）本来就不提供恢复 */
  const resumeUnavailable =
    resumeBlockedReason || '当前页面没有恢复入口，请回到启动页「历史会话」打开这条任务再恢复'
  /**
   * 归档回放里选中节点正好是当前待推进节点时的恢复动作：
   * 失败 → 重试；未收尾的 running / 等待确认 / 未开始 → 继续（恢复时引擎会把残留 running 降级为失败再派发）。
   */
  const archivedAction: ArchivedResumeAction | null =
    archivedIncomplete && selectedIsCurrent
      ? selectedStatus === 'failed'
        ? 'retry'
        : selectedStatus === 'running' || selectedStatus === 'awaiting_user' || selectedStatus === 'idle'
          ? 'resume'
          : null
      : null
  const configLocked = archived || selectedStatus === 'running' || selectedStatus === 'awaiting_user' || targetBusy
  const profiles = cfg?.cliConfigs ?? []
  const selectedJudgeProfile =
    selectedNode?.kind === 'judge'
      ? profiles.find((profile) => profile.id === selectedNode.judge?.profileId)
      : undefined

  return (
    <div
      className={`flow-runner-root${archived ? ' is-archived' : ''}`}
      // 气泡宽度以常量写入 CSS 变量：落点计算与样式只认一个来源，避免两处漂移
      style={{ '--flow-bubble-width': `${BUBBLE_WIDTH}px` } as CSSProperties}
    >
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
            {archived
              ? archivedIncomplete
                ? stale
                  ? ' · 上次运行未正常结束，可恢复继续'
                  : ' · 编排未完成，可恢复继续'
                : ' · 历史记录（只读）'
              : ''}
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
          {/* 历史回放未走完：恢复入口放在顶部主操作位，比藏在状态栏里更容易被发现 */}
          {archived && archivedIncomplete && (
            <button
              type="button"
              className="flow-runner-btn-resume"
              disabled={!onResumeSession}
              onClick={() => resumeFromArchive('resume', runState.currentNodeId ?? null)}
              title={onResumeSession ? '恢复这条编排会话，并从上次停下的节点继续' : resumeUnavailable}
            >
              ▶ 恢复会话并继续
            </button>
          )}
          {onExit && (
            <button type="button" className="flow-btn" onClick={onExit} title="关闭编排运行详情，返回任务列表">
              关闭详情
            </button>
          )}
        </div>
      </header>

      {/* 画布 + 运行详情 */}
      <div className="flow-runner-main">
        <div
          ref={viewport.containerRef}
          className={`flow-canvas-root flow-run-canvas ${viewport.isPanning ? 'is-panning' : ''}`}
          style={{
            backgroundSize: `${16 * viewport.zoom}px ${16 * viewport.zoom}px`,
            backgroundPosition: `${viewport.pan.x}px ${viewport.pan.y}px`
          }}
          {...viewport.panHandlers}
        >
          {/* 缩放 / 定位工具条 */}
          <div className="flow-canvas-toolbar" onMouseDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="flow-canvas-tool-btn"
              title="放大"
              onClick={() => viewport.zoomBy(0.1)}
            >
              +
            </button>
            <span className="flow-canvas-zoom-text">{Math.round(viewport.zoom * 100)}%</span>
            <button
              type="button"
              className="flow-canvas-tool-btn"
              title="缩小"
              onClick={() => viewport.zoomBy(-0.1)}
            >
              -
            </button>
            <button type="button" className="flow-canvas-tool-btn" title="复位 100%" onClick={viewport.resetView}>
              1:1
            </button>
            <button type="button" className="flow-canvas-tool-btn" title="适应视图" onClick={viewport.fitView}>
              ⊡
            </button>
            <button
              type="button"
              className={`flow-canvas-tool-btn ${followCurrent ? 'is-on' : ''}`}
              title={followCurrent ? '已跟随当前节点（点击关闭）' : '跟随当前节点'}
              onClick={() => setFollowCurrent((on) => !on)}
            >
              ◎
            </button>
            {runState.currentNodeId && (
              <button
                type="button"
                className="flow-canvas-tool-btn"
                title="定位当前节点"
                onClick={() => viewport.frameNode()}
              >
                ⌖
              </button>
            )}
            {layout.hasManualLayout && (
              <button
                type="button"
                className="flow-canvas-tool-btn"
                title="重置手动摆放的节点与气泡"
                onClick={layout.resetLayout}
              >
                ⟲
              </button>
            )}
          </div>

          {nodes.length === 0 && <div className="flow-canvas-empty">这张编排没有可展示的节点</div>}

          {/* 画布缩放与平移变换容器 */}
          <div
            className="flow-canvas-stage"
            style={{
              transform: `translate(${viewport.pan.x}px, ${viewport.pan.y}px) scale(${viewport.zoom})`,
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

            {/* 气泡连线层：放在节点层之前，虚线不会压在卡片正文上；
                所有已渲染气泡都画线（终态用 CSS 的弱化虚线），归档回放里也看得到气泡归属 */}
            {bubbleItems.length > 0 && (
              <div className="flow-bubble-links-layer">
                <svg className="flow-bubble-links" aria-hidden="true">
                  {bubbleItems.map((item) => {
                    const current = visualLayout.get(item.bubble.nodeId)
                    if (!current) return null
                    const link = bubbleLinkPath(
                      { x: current.x, y: current.y, w: FLOW_NODE_WIDTH, h: current.height },
                      { x: item.x, y: item.y, w: item.w, h: item.h }
                    )
                    const pending = item.bubble.status === 'pending'
                    const stateClass = pending ? ' is-pending' : ''
                    return (
                      <g key={`link-${item.bubble.id}`}>
                        <path d={link.d} className={`flow-bubble-link is-${item.bubble.kind}${stateClass}`} />
                        <circle
                          cx={link.sx}
                          cy={link.sy}
                          r={2.4}
                          className={`flow-bubble-link-dot is-${item.bubble.kind}${stateClass}`}
                        />
                      </g>
                    )
                  })}
                </svg>
              </div>
            )}

            {/* 节点层 */}
            <div className="flow-nodes-layer">
              {nodes.map((node) => {
                const current = visualLayout.get(node.id)
                return (
                  <RunNodeCard
                    key={node.id}
                    node={node}
                    run={nodeRuns[node.id]}
                    step={stepNumbers.get(node.id) ?? 0}
                    // 归档里残留的当前节点仍要标出来：stale 的卡片由 CSS 去掉呼吸动画，只保留静态高亮
                    isCurrent={node.id === runState.currentNodeId}
                    isSelected={node.id === selectedNodeId}
                    stale={stale}
                    monitors={monitorsByNode.get(node.id)}
                    x={current?.x ?? node.x}
                    y={current?.y ?? node.y}
                    zoom={viewport.zoom}
                    onMeasure={layout.measureCard}
                    onDrag={layout.dragNode}
                    onDragEnd={layout.endNodeDrag}
                    onSelect={setSelectedNodeId}
                    onOpenTerminal={openNodeTerminal}
                    onOpenDoc={openResultFile}
                    onOpenRounds={openRounds}
                    entryText={entryText}
                    entryTask={flowTask}
                  />
                )
              })}
            </div>

            {/* 气泡层：位置已避开节点，可拖动微调；终态超过上限时折叠为「还有 N 条」入口 */}
            {(bubbleItems.length > 0 || bubbleFolds.length > 0) && (
              <div className="flow-bubbles-layer">
                {bubbleItems.map((item) => (
                  <div key={item.bubble.id} className="flow-bubble-anchor" style={{ left: item.x, top: item.y }}>
                    <BubbleCard
                      bubble={item.bubble}
                      archived={archived}
                      holdActive={
                        item.bubble.kind === 'confirm' && Boolean(runState.bubbleHoldActive?.includes(item.bubble.nodeId))
                      }
                      busy={flowBubbles.bubbleBusyId === item.bubble.id}
                      latestRound={isLatestRoundBubble(item.bubble, nodeRuns[item.bubble.nodeId])}
                      selected={selectedBubbleId === item.bubble.id}
                      draggable
                      zoom={viewport.zoom}
                      position={{ x: item.x, y: item.y }}
                      onDrag={(x, y) => layout.dragBubble(item.bubble.id, x, y)}
                      onDragEnd={(x, y) => layout.endBubbleDrag(item.bubble.id, x, y)}
                      onMeasure={flowBubbles.measureBubble}
                      onAnswer={flowBubbles.answerBubble}
                      onSelect={setSelectedNodeId}
                      onSelectBubble={selectBubble}
                      onHide={flowBubbles.hideStaleHint}
                    />
                  </div>
                ))}
                {bubbleFolds.map((fold) => (
                  <div key={`fold-${fold.nodeId}`} className="flow-bubble-anchor" style={{ left: fold.x, top: fold.y }}>
                    <button
                      type="button"
                      className="flow-bubble-fold"
                      title="画布只保留待确认与最近的气泡，点击在右栏查看全部记录"
                      onClick={(e) => {
                        e.stopPropagation()
                        setSelectedNodeId(fold.nodeId)
                        setBubbleLogOpen(true)
                      }}
                    >
                      还有 {fold.count} 条历史气泡 · 查看记录
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <FlowRunInspector
          run={{
            runState,
            archived,
            archivedIncomplete,
            archivedAction,
            resumeUnavailable,
            currentNode,
            currentNodeRun,
            totalNodes,
            finishedNodes,
            canInterrupt,
            canResume,
            canRetry,
            canSkip,
            entry: { ...entry, workDir: entryWorkDir },
            entryText,
            flowTask
          }}
          selection={{
            selectedNode,
            selectedRun,
            selectedStatus,
            selectedRounds,
            selectedAttempts,
            nodeBubbles,
            bubbleLogOpen,
            bubbleBusyId: flowBubbles.bubbleBusyId,
            selectedBubble,
            selectedBubbleHoldActive,
            selectedBubbleTermAlive,
            nodeTerminals,
            drawerTermId,
            roundsFocus
          }}
          actions={{
            onResumeSession,
            resumeFromArchive,
            handleControl,
            changeTargetProfile,
            openResultFile,
            setBubbleLogOpen,
            answerBubble: flowBubbles.answerBubble,
            setSelectedNodeId,
            selectBubble,
            clearBubble: () => setSelectedBubbleId(null),
            hideStaleHint: flowBubbles.hideStaleHint,
            setDrawerTermId
          }}
          profiles={profiles}
          clis={clis}
          selectedJudgeProfile={selectedJudgeProfile}
          configLocked={configLocked}
        />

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

      {/* 历史详情状态栏：和终端状态栏同款，直接给出产出文档入口 */}
      {archived && (
        <div className="terminal-status flow-runner-statusbar">
          <span className={`status-dot ${archivedFailed ? 'error' : runState.finishedAt ? 'done' : 'running'}`} />
          <span>
            {archivedFailed
              ? '编排执行有失败节点'
              : runState.finishedAt
                ? '编排已结束'
                : stale
                  ? '上次运行未结束'
                  : '编排未走完'}
          </span>
          <span>· 已完成 {finishedNodes}/{totalNodes} 节点</span>
          <span className="flow-runner-statusbar-spacer" />
          {archivedDocs.length > 0 ? (
            <button
              type="button"
              className={`status-flow-btn${docPanelOpen ? ' is-on' : ''}`}
              onClick={() => setDocPanelOpen((open) => !open)}
              title="查看本次编排的全部产出文档"
            >
              📄 产出文档 {archivedDocs.length}
            </button>
          ) : (
            <span>· 本次没有产出文档</span>
          )}
          <span>· {archivedIncomplete ? '可恢复继续' : '历史记录（只读）'}</span>
        </div>
      )}

      {/* 产出文档浮层：贴在状态栏上方，点击文件用系统默认程序打开 */}
      {archived && docPanelOpen && archivedDocs.length > 0 && (
        <div className="flow-runner-doc-pop">
          <div className="flow-runner-doc-pop-head">
            <b>产出文档（{archivedDocs.length}）</b>
            <span className="flow-runner-statusbar-spacer" />
            <button type="button" className="status-flow-btn" onClick={() => setDocPanelOpen(false)}>
              关闭
            </button>
          </div>
          <div className="flow-runner-doc-pop-body">
            {archivedDocs.map((doc) => (
              <button
                key={doc.path}
                type="button"
                className="flow-runner-doc-item"
                title={`点击打开：${doc.path}`}
                onClick={() => openResultFile(doc.path)}
              >
                <span className="flow-runner-doc-item-name">📄 {doc.path.split(/[\\/]/).pop() || doc.path}</span>
                <span className="flow-runner-doc-item-node">{doc.nodeTitle}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
