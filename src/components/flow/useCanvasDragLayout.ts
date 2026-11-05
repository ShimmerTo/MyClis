import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
import type { FlowBubble, FlowNode, FlowNodeRun, SessionSummary } from '@shared/types'
import { FLOW_NODE_WIDTH } from './edgeGeometry'
import { NODE_GAP_Y, estimateCardHeight } from './nodeMeta'
import {
  BUBBLE_MARGIN,
  bubbleColumnShifts,
  columnShiftAt,
  layoutBubbleGroup
} from './bubbleLayout'
import type { BubbleDragFreeze, BubbleFold, BubblePlacement, BubbleRect } from './bubbleLayout'

/** 节点在画布上的视觉落位：本地避让后的坐标 + 实测高度 */
export interface NodeLayout {
  x: number
  y: number
  height: number
}

export interface CanvasDragLayoutInput {
  nodes: FlowNode[]
  nodeRuns: Record<string, FlowNodeRun>
  /** 仍在跑的子终端：卡片高度随显示器数量增长，避让按实测/估算高度算 */
  liveTermsByNode: Map<string, SessionSummary[]>
  /** 画布上还有可见气泡的节点 */
  bubbleNodeIds: Set<string>
  /** 各节点的可见气泡，已按创建时间升序 */
  bubblesByNode: Map<string, FlowBubble[]>
  hiddenHintIds: Set<string>
  bubbleHeights: Record<string, number>
  /** 换图标识：旧的手动摆放与实测高度失效 */
  resetKey: string
}

export interface CanvasDragLayout {
  visualLayout: Map<string, NodeLayout>
  visualLayoutRef: MutableRefObject<Map<string, NodeLayout>>
  bubbleItems: BubblePlacement[]
  bubbleItemsRef: MutableRefObject<BubblePlacement[]>
  bubbleFolds: BubbleFold[]
  bubbleFoldsRef: MutableRefObject<BubbleFold[]>
  /** 正被拖动的节点：气泡布局要把它从硬障碍里排除，避免每帧重排 */
  draggingNodeId: string | null
  hasManualLayout: boolean
  resetLayout: () => void
  measureCard: (nodeId: string, height: number) => void
  dragNode: (nodeId: string, x: number, y: number) => void
  endNodeDrag: (nodeId: string, x: number, y: number) => void
  dragBubble: (bubbleId: string, x: number, y: number) => void
  endBubbleDrag: (bubbleId: string, x: number, y: number) => void
  /**
   * 与节点矩形重叠、已被降级为自动摆放的手动气泡 id。
   * 调用方要把它们的手动坐标删掉，否则节点挪开后会跳回旧位置。
   */
  escapedManualIds: string[]
}

interface DragShift {
  id: string
  /** 被拖节点所在列在拖动起点的补偿量：整个拖动过程沿用同一份 */
  shift: number
  /** 拖动起点整份列补偿快照：拖动期间其它列的位置完全不变 */
  columns: Map<number, number>
}

/** 钉位节点的列补偿：记补偿量与锚点，列结构变化时按锚点增量跟随 */
interface PinnedShift {
  /** 该节点当前使用的列补偿量 */
  shift: number
  /** 取补偿量用的画布 x（松手时的落点）：同一锚点保证每次增量口径一致 */
  anchor: number
}

/**
 * 画布本地的摆放与拖动：节点偏移、气泡手动坐标、拖动合帧、视觉避让布局与气泡落点。
 *
 * 关键取舍（对应「拖节点时整片画布横向漂移」的缺陷）：
 * 列间距补偿的输入必须冻结。拖动期间沿用拖动起点的整份快照，被拖节点自己只认起点补偿量，
 * 这样其它列逐帧不动、卡片严格贴指针、松手写回的位置也和视觉位置一致。
 */
export function useCanvasDragLayout(input: CanvasDragLayoutInput): CanvasDragLayout {
  const { nodes, nodeRuns, liveTermsByNode, bubbleNodeIds, bubblesByNode, hiddenHintIds, bubbleHeights, resetKey } =
    input

  /** 节点真实高度：ResizeObserver 量到后覆盖估算值 */
  const [cardHeights, setCardHeights] = useState<Record<string, number>>({})
  const cardHeightsRef = useRef(cardHeights)
  cardHeightsRef.current = cardHeights
  const measureCard = useCallback((nodeId: string, height: number): void => {
    const rounded = Math.round(height)
    if (!rounded || cardHeightsRef.current[nodeId] === rounded) return
    const next = { ...cardHeightsRef.current, [nodeId]: rounded }
    cardHeightsRef.current = next
    setCardHeights(next)
  }, [])

  /**
   * 运行页的手动摆放：只作用于当前视图，不写回编排配置。
   * 节点存相对配置位置的偏移（拖过即钉住，不再自动下推）；
   * 气泡存画布绝对坐标。
   */
  const [nodeOffsets, setNodeOffsets] = useState<Record<string, { dx: number; dy: number }>>({})
  const nodeOffsetsRef = useRef(nodeOffsets)
  nodeOffsetsRef.current = nodeOffsets
  const [bubblePositions, setBubblePositions] = useState<Record<string, { x: number; y: number }>>({})
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null)
  /**
   * 钉位节点在拖动起点所在列补偿量：手动摆过的节点位置必须整场稳定。
   * 若每次都按当前 x 重新归列，松手那一刻列结构一变补偿量就跟着变，卡片会横跳半个卡宽。
   * 但补偿量不能永久冻结：气泡出现 / 应答 / 折叠都会改变该列的补偿量，
   * 所以记下锚点，列结构变化时按锚点做同口径增量，拖过的节点和同列未拖过的卡片一起平移。
   */
  const [pinnedShifts, setPinnedShifts] = useState<Record<string, PinnedShift>>({})
  const pinnedShiftsRef = useRef(pinnedShifts)
  pinnedShiftsRef.current = pinnedShifts
  /** 气泡拖动开始时的整组快照：拖动期间同组其它气泡与折叠入口不重排 */
  const [bubbleDragFreeze, setBubbleDragFreeze] = useState<BubbleDragFreeze | null>(null)
  const bubbleDragFreezeRef = useRef<BubbleDragFreeze | null>(null)
  const nodeDragRef = useRef<DragShift | null>(null)
  /** 刚松手的钉位：拖动期间列结构若恰好变过，本次不跟随，让卡片停在指针落点 */
  const justDroppedRef = useRef<string | null>(null)
  /** 当前帧的列补偿：拖动开始时作为快照来源 */
  const columnShiftsRef = useRef<Map<number, number>>(new Map())

  // 拖动按帧合帧：pointermove 再密，每帧也最多提交一次坐标
  const dragFrameRef = useRef(0)
  const pendingNodeDragRef = useRef<{ id: string; x: number; y: number } | null>(null)
  const pendingBubbleDragRef = useRef<{ id: string; x: number; y: number } | null>(null)

  const nodeById = useMemo(() => {
    const map = new Map<string, FlowNode>()
    for (const node of nodes) map.set(node.id, node)
    return map
  }, [nodes])

  const applyNodeDrag = useCallback(
    (id: string, x: number, y: number): void => {
      const node = nodeById.get(id)
      if (!node) return
      // 拖到的 x 是视觉坐标（含列间距补偿），写回配置偏移时要扣掉拖动起点的补偿量
      const shift = nodeDragRef.current?.id === id ? nodeDragRef.current.shift : 0
      setNodeOffsets((prev) => ({ ...prev, [id]: { dx: x - shift - node.x, dy: y - node.y } }))
    },
    [nodeById]
  )

  const flushDrags = useCallback((): void => {
    dragFrameRef.current = 0
    const nodeDrag = pendingNodeDragRef.current
    const bubbleDrag = pendingBubbleDragRef.current
    pendingNodeDragRef.current = null
    pendingBubbleDragRef.current = null
    if (nodeDrag) applyNodeDrag(nodeDrag.id, nodeDrag.x, nodeDrag.y)
    if (bubbleDrag) {
      setBubblePositions((prev) => ({
        ...prev,
        [bubbleDrag.id]: { x: Math.max(0, bubbleDrag.x), y: Math.max(0, bubbleDrag.y) }
      }))
    }
  }, [applyNodeDrag])

  const scheduleDrag = useCallback((): void => {
    if (dragFrameRef.current !== 0) return
    dragFrameRef.current = requestAnimationFrame(flushDrags)
  }, [flushDrags])

  useEffect(() => {
    return () => {
      if (dragFrameRef.current !== 0) cancelAnimationFrame(dragFrameRef.current)
    }
  }, [])

  const dragNode = useCallback(
    (id: string, x: number, y: number): void => {
      if (!nodeDragRef.current || nodeDragRef.current.id !== id) {
        const node = nodeById.get(id)
        const baseX = node ? node.x + (nodeOffsetsRef.current[id]?.dx ?? 0) : x
        // 已经钉住的节点沿用当前补偿量（再拖一次不能把补偿量重置成 0，否则松手会横跳）；
        // 首次拖动按当前所在列取补偿量并钉住
        const pin = pinnedShiftsRef.current[id]
        const shift = pin ? pin.shift : columnShiftAt(columnShiftsRef.current, baseX, FLOW_NODE_WIDTH)
        nodeDragRef.current = {
          id,
          shift,
          columns: new Map(columnShiftsRef.current)
        }
        // 拖动期间列补偿冻结，先把锚点记在起点；松手时再按落点重新锚定
        setPinnedShifts((prev) => (prev[id]?.shift === shift ? prev : { ...prev, [id]: { shift, anchor: baseX } }))
      }
      setDraggingNodeId((prev) => (prev === id ? prev : id))
      pendingNodeDragRef.current = { id, x, y }
      scheduleDrag()
    },
    [nodeById, scheduleDrag]
  )

  const endNodeDrag = useCallback(
    (id: string, x: number, y: number): void => {
      if (dragFrameRef.current !== 0) {
        cancelAnimationFrame(dragFrameRef.current)
        dragFrameRef.current = 0
      }
      // 双指 / 触屏混合手势时可能同时挂着气泡帧：一起落位，别让气泡停在半途
      const bubbleDrag = pendingBubbleDragRef.current
      const nodeDrag = nodeDragRef.current
      pendingNodeDragRef.current = null
      pendingBubbleDragRef.current = null
      applyNodeDrag(id, x, y)
      // 松手后按落点重新锚定：之后列结构变化时按同一锚点算补偿增量，卡片与同列一起平移
      if (nodeDrag && nodeDrag.id === id) {
        justDroppedRef.current = id
        setPinnedShifts((prev) => ({ ...prev, [id]: { shift: nodeDrag.shift, anchor: x - nodeDrag.shift } }))
      }
      if (bubbleDrag) {
        setBubblePositions((prev) => ({
          ...prev,
          [bubbleDrag.id]: { x: Math.max(0, bubbleDrag.x), y: Math.max(0, bubbleDrag.y) }
        }))
      }
      nodeDragRef.current = null
      setDraggingNodeId(null)
    },
    [applyNodeDrag]
  )

  /** 拖动开始快照：同组气泡与折叠入口的当前位置，保证拖动期间整组不重排 */
  const buildBubbleFreeze = useCallback(
    (bubbleId: string): BubbleDragFreeze | null => {
      const target = bubbleItemsRef.current.find((item) => item.bubble.id === bubbleId)
      if (!target) return null
      const nodeId = target.bubble.nodeId
      const items: Record<string, { x: number; y: number }> = {}
      for (const item of bubbleItemsRef.current) {
        if (item.bubble.nodeId !== nodeId) continue
        items[item.bubble.id] = { x: item.x, y: item.y }
      }
      const fold = bubbleFoldsRef.current.find((entry) => entry.nodeId === nodeId)
      return { bubbleId, items, fold: fold ? { x: fold.x, y: fold.y } : undefined }
    },
    []
  )

  const dragBubble = useCallback(
    (bubbleId: string, x: number, y: number): void => {
      if (!bubbleDragFreezeRef.current || bubbleDragFreezeRef.current.bubbleId !== bubbleId) {
        const freeze = buildBubbleFreeze(bubbleId)
        bubbleDragFreezeRef.current = freeze
        if (freeze) setBubbleDragFreeze(freeze)
      }
      pendingBubbleDragRef.current = { id: bubbleId, x, y }
      scheduleDrag()
    },
    [buildBubbleFreeze, scheduleDrag]
  )

  const endBubbleDrag = useCallback((bubbleId: string, x: number, y: number): void => {
    pendingBubbleDragRef.current = null
    const freeze = bubbleDragFreezeRef.current
    bubbleDragFreezeRef.current = null
    setBubbleDragFreeze(null)
    setBubblePositions((prev) => {
      const next = { ...prev }
      // 拖过一条就把同组当前的摆放一起钉住：否则解冻后整组按新障碍重算，
      // 松手瞬间其余气泡会跳位，用户会觉得「拖完就乱」。
      // 钉住只是起点：之后若节点长高压到它们，会自动降级为自动摆放重新避让。
      if (freeze && freeze.bubbleId === bubbleId) {
        for (const [id, position] of Object.entries(freeze.items)) {
          if (!next[id]) next[id] = position
        }
      }
      next[bubbleId] = { x: Math.max(0, x), y: Math.max(0, y) }
      return next
    })
  }, [])

  const resetLayout = useCallback((): void => {
    setNodeOffsets({})
    setBubblePositions({})
    setPinnedShifts({})
    setDraggingNodeId(null)
    nodeDragRef.current = null
    bubbleDragFreezeRef.current = null
    setBubbleDragFreeze(null)
  }, [])

  const hasManualLayout = Object.keys(nodeOffsets).length > 0 || Object.keys(bubblePositions).length > 0

  // 换图后旧的手动摆放与实测高度都不再适用
  const firstResetRef = useRef(true)
  useEffect(() => {
    if (firstResetRef.current) {
      firstResetRef.current = false
      return
    }
    resetLayout()
    cardHeightsRef.current = {}
    setCardHeights({})
  }, [resetKey, resetLayout])

  // 节点被删后同步修剪，避免自动布局的集合只增不减
  useEffect(() => {
    const ids = new Set(nodes.map((node) => node.id))
    setNodeOffsets((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([id]) => ids.has(id)))
      return Object.keys(next).length === Object.keys(prev).length ? prev : next
    })
    setPinnedShifts((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([id]) => ids.has(id)))
      return Object.keys(next).length === Object.keys(prev).length ? prev : next
    })
  }, [nodes])

  // 气泡被裁剪后同步修剪手动坐标，避免集合只增不减
  const bubbleIdsKey = useMemo(() => [...bubblesByNode.values()].flat().map((bubble) => bubble.id).join(','), [bubblesByNode])
  useEffect(() => {
    const alive = new Set(bubbleIdsKey ? bubbleIdsKey.split(',') : [])
    setBubblePositions((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([id]) => alive.has(id)))
      return Object.keys(next).length === Object.keys(prev).length ? prev : next
    })
  }, [bubbleIdsKey])

  const baseX = useCallback(
    (node: FlowNode): number => node.x + (nodeOffsets[node.id]?.dx ?? 0),
    [nodeOffsets]
  )
  const baseY = useCallback(
    (node: FlowNode): number => node.y + (nodeOffsets[node.id]?.dy ?? 0),
    [nodeOffsets]
  )

  /**
   * 列间距补偿：带气泡的列右侧至少留出 BUBBLE_BAND_WIDTH，否则气泡只能压住相邻列卡片。
   * 列结构只按编排里的原始列位置（node.x）计算，不看手动偏移：
   * 否则拖动一个节点就会改写整张图的列间距，其它列在松手那一刻集体跳位。
   * 拖动期间直接返回拖动起点的快照，被拖节点的移动不会改变任何一列的补偿量。
   */
  const columnShifts = useMemo(() => {
    const frozen = nodeDragRef.current
    if (draggingNodeId && frozen) return frozen.columns
    const flags = new Map<number, boolean>()
    for (const node of nodes) {
      const key = Math.round(node.x)
      flags.set(key, (flags.get(key) ?? false) || bubbleNodeIds.has(node.id))
    }
    return bubbleColumnShifts(
      [...flags.entries()].map(([x, hasBubbles]) => ({ x, hasBubbles })),
      FLOW_NODE_WIDTH
    )
  }, [nodes, bubbleNodeIds, draggingNodeId])
  columnShiftsRef.current = columnShifts

  const shiftOf = useCallback(
    (x: number): number => columnShiftAt(columnShifts, x, FLOW_NODE_WIDTH),
    [columnShifts]
  )

  /**
   * 列结构变化（气泡出现 / 应答消失 / 终态折叠）时同步钉位补偿：
   * 若永久钉死拖动起点的补偿量，同列未拖过的卡片会随列平移、拖过的却原地不动，
   * 相对错位最多一条气泡带（BUBBLE_BAND_WIDTH）。这里按各自锚点做同口径增量。
   * 拖动期间 columnShifts 是冻结快照，新旧内容一致，增量恒为 0。
   */
  const prevColumnShiftsRef = useRef<Map<number, number> | null>(null)
  useEffect(() => {
    const prev = prevColumnShiftsRef.current
    prevColumnShiftsRef.current = columnShifts
    const dropped = justDroppedRef.current
    justDroppedRef.current = null
    if (!prev) return
    setPinnedShifts((pins) => {
      let changed = false
      const next: Record<string, PinnedShift> = {}
      for (const [id, pin] of Object.entries(pins)) {
        const before = columnShiftAt(prev, pin.anchor, FLOW_NODE_WIDTH)
        const after = columnShiftAt(columnShifts, pin.anchor, FLOW_NODE_WIDTH)
        if (before === after || id === dropped) {
          next[id] = pin
          continue
        }
        next[id] = { shift: pin.shift + (after - before), anchor: pin.anchor }
        changed = true
      }
      return changed ? next : pins
    })
  }, [columnShifts])
  // 列结构没变时上面的 effect 不会执行：松手标记要单独清掉，避免吞掉下一次真正的补偿变化
  useEffect(() => {
    justDroppedRef.current = null
  }, [draggingNodeId])

  /**
   * 视觉布局：卡片变高后，同一列（横向投影重叠超过一半）里纵向相撞的节点依次下推。
   * 卡片位置、连线端点、fitView 与跟随居中都用这一份坐标，避免各算各的。
   * 拖动中的节点暂时不占位，避免拖着它经过其它卡片时整片画布跟着跳；
   * 它的横向位置只认拖动起点的补偿量，与写回的偏移口径一致。
   */
  const visualLayout = useMemo(() => {
    const map = new Map<string, NodeLayout>()
    const placed: NodeLayout[] = []
    const heightOf = (id: string): number =>
      cardHeights[id] ??
      estimateCardHeight(liveTermsByNode.get(id)?.length ?? 0, nodeRuns[id]?.resultFiles?.length ?? 0)

    const others = nodes.filter((node) => node.id !== draggingNodeId)
    // 被拖过的节点先落位且不再被下推；其余节点按纵向顺序避让已经落位的卡片
    const pinned = others
      .filter((node) => nodeOffsets[node.id])
      .sort((a, b) => baseY(a) - baseY(b) || baseX(a) - baseX(b))
    const free = others.filter((node) => !nodeOffsets[node.id]).sort((a, b) => a.y - b.y || a.x - b.x)

    for (const node of pinned) {
      const rawX = baseX(node)
      // 手动摆过的节点沿用钉位补偿量（随列结构增量更新），位置整场稳定
      const shift = pinnedShifts[node.id]?.shift ?? shiftOf(rawX)
      const visual = { x: rawX + shift, y: baseY(node), height: heightOf(node.id) }
      placed.push(visual)
      map.set(node.id, visual)
    }
    for (const node of free) {
      const x = node.x + shiftOf(node.x)
      const height = heightOf(node.id)
      let y = node.y
      let moved = true
      while (moved) {
        moved = false
        for (const other of placed) {
          const overlapX = Math.min(x + FLOW_NODE_WIDTH, other.x + FLOW_NODE_WIDTH) - Math.max(x, other.x)
          if (overlapX <= FLOW_NODE_WIDTH / 2) continue
          if (y < other.y + other.height && y + height > other.y) {
            y = other.y + other.height + NODE_GAP_Y
            moved = true
          }
        }
      }
      const visual = { x, y, height }
      placed.push(visual)
      map.set(node.id, visual)
    }
    const dragged = draggingNodeId ? nodes.find((node) => node.id === draggingNodeId) : undefined
    if (dragged) {
      const rawX = baseX(dragged)
      const dragShift = nodeDragRef.current?.id === dragged.id ? nodeDragRef.current.shift : shiftOf(rawX)
      map.set(dragged.id, { x: rawX + dragShift, y: baseY(dragged), height: heightOf(dragged.id) })
    }
    return map
  }, [nodes, cardHeights, liveTermsByNode, nodeRuns, nodeOffsets, draggingNodeId, baseX, baseY, shiftOf, pinnedShifts])
  const visualLayoutRef = useRef(visualLayout)
  visualLayoutRef.current = visualLayout

  /**
   * 气泡落点：优先节点正下方的空走廊，再试右侧、独立气泡道与可视区右缘；
   * 手动摆过的气泡固定在画布绝对坐标，但一旦压到任一节点卡片就降级为自动摆放（节点变高 / 被挪动后重新避让）；
   * 终态气泡超过上限时折叠。
   */
  const { bubbleItems, bubbleFolds, escapedManualIds } = useMemo(() => {
    const allNodeRects: { id: string; rect: BubbleRect }[] = nodes
      .map((node) => {
        const layout = visualLayout.get(node.id)
        return layout ? { id: node.id, rect: { x: layout.x, y: layout.y, w: FLOW_NODE_WIDTH, h: layout.height } } : null
      })
      .filter((entry): entry is { id: string; rect: BubbleRect } => entry !== null)
    // 拖动中的节点不作为气泡的硬障碍：否则其它分组的气泡会逐帧追着它跑
    const nodeRects = allNodeRects.filter((entry) => entry.id !== draggingNodeId).map((entry) => entry.rect)
    const laneX = allNodeRects.reduce((right, entry) => Math.max(right, entry.rect.x + entry.rect.w), 0) + BUBBLE_MARGIN

    const isVisible = (bubble: FlowBubble): boolean =>
      !(bubble.kind === 'hint' && bubble.status === 'stale' && hiddenHintIds.has(bubble.id))

    const withBubbles = nodes
      .filter((node) => {
        const layout = visualLayout.get(node.id)
        return Boolean(layout) && (bubblesByNode.get(node.id) ?? []).some(isVisible)
      })
      .sort((a, b) => {
        const la = visualLayout.get(a.id)
        const lb = visualLayout.get(b.id)
        return (la?.y ?? 0) - (lb?.y ?? 0) || (la?.x ?? 0) - (lb?.x ?? 0)
      })

    const placed: BubbleRect[] = []
    const items: BubblePlacement[] = []
    const folds: BubbleFold[] = []
    const escaped: string[] = []
    for (const node of withBubbles) {
      const layout = visualLayout.get(node.id)
      if (!layout) continue
      const list = (bubblesByNode.get(node.id) ?? []).filter(isVisible)
      if (list.length === 0) continue
      const group = layoutBubbleGroup({
        nodeId: node.id,
        node: { x: layout.x, y: layout.y, w: FLOW_NODE_WIDTH, h: layout.height },
        bubbles: list,
        heights: bubbleHeights,
        manual: bubblePositions,
        // 节点卡片是硬障碍（候选压到卡片即淘汰），其它分组的气泡只是软避让
        nodes: nodeRects,
        obstacles: placed,
        laneX,
        dragFreeze: bubbleDragFreeze ?? undefined
      })
      items.push(...group.items)
      escaped.push(...group.escaped)
      if (group.fold) folds.push(group.fold)
      placed.push(...group.occupied)
    }
    return { bubbleItems: items, bubbleFolds: folds, escapedManualIds: escaped }
  }, [
    nodes,
    bubblesByNode,
    visualLayout,
    bubbleHeights,
    bubblePositions,
    hiddenHintIds,
    bubbleDragFreeze,
    draggingNodeId
  ])
  const bubbleItemsRef = useRef(bubbleItems)
  bubbleItemsRef.current = bubbleItems
  const bubbleFoldsRef = useRef(bubbleFolds)
  bubbleFoldsRef.current = bubbleFolds

  // 手动气泡被节点压住降级为自动摆放：把手动坐标删掉，否则节点挪开后会跳回旧位置
  const escapedKey = escapedManualIds.join(',')
  useEffect(() => {
    if (!escapedKey) return
    const drop = new Set(escapedKey.split(','))
    setBubblePositions((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([id]) => !drop.has(id)))
      return Object.keys(next).length === Object.keys(prev).length ? prev : next
    })
  }, [escapedKey])

  return {
    visualLayout,
    visualLayoutRef,
    bubbleItems,
    bubbleItemsRef,
    bubbleFolds,
    bubbleFoldsRef,
    draggingNodeId,
    hasManualLayout,
    resetLayout,
    measureCard,
    dragNode,
    endNodeDrag,
    dragBubble,
    endBubbleDrag,
    escapedManualIds
  }
}
