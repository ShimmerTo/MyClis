import type { FlowBubble } from '@shared/types'

/** 画布坐标系下的矩形（与节点配置里的 x/y 同一套单位） */
export interface BubbleRect {
  x: number
  y: number
  w: number
  h: number
}

/** 气泡固定宽度：FlowRunner 根节点以这个常量写入 --flow-bubble-width，CSS 只留兜底值 */
export const BUBBLE_WIDTH = 216
/** 同组气泡之间的纵向间距 */
export const BUBBLE_GAP = 8
/** 气泡与节点卡片之间保留的通道 */
export const BUBBLE_MARGIN = 28
/** 「还有 N 条」折叠入口的高度估算 */
export const BUBBLE_FOLD_HEIGHT = 26
/** 画布上每个节点保留的终态气泡条数；pending 气泡不受此限制 */
export const BUBBLE_KEEP_RECENT = 4
/**
 * 带气泡的列要给右侧留出的净空：气泡宽 + 两侧通道。
 * 列距不足时气泡只能压在相邻列节点上，运行视图会据此在本地把列撑宽。
 */
export const BUBBLE_BAND_WIDTH = BUBBLE_WIDTH + BUBBLE_MARGIN * 2
/** 落点与已放气泡相撞时，最多向下试挪几次 */
const NUDGE_STEPS = 8

/**
 * 滚轮是否应该由局部滚动区自己消费：内容确实可滚、还没滚到手势方向的边界、
 * 且不是 Ctrl/⌘ 缩放。两处滚动区（节点显示器 / 产出文档）共用，
 * 其余情况一律放行给画布，避免局部滚动区变成画布平移与缩放的死区。
 */
export function shouldConsumeWheel(
  event: { ctrlKey: boolean; metaKey: boolean; deltaY: number },
  el: HTMLElement | null
): boolean {
  if (event.ctrlKey || event.metaKey) return false
  if (!el || el.scrollHeight <= el.clientHeight) return false
  const atTop = el.scrollTop <= 0
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1
  return !((event.deltaY < 0 && atTop) || (event.deltaY > 0 && atBottom))
}

/** 两个矩形重叠的面积；不相交时为 0 */
export function overlapArea(a: BubbleRect, b: BubbleRect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? w * h : 0
}

/** 量到真实高度前的气泡估算：卡片是两行封顶的摘要，避免首帧按 0 高度摆放 */
export function estimateBubbleHeight(bubble: FlowBubble): number {
  // 气泡正文宽约 198px，摘要最多两行；正文完整内容只在右栏属性栏展示
  const lines = Math.min(2, Math.max(1, Math.ceil(bubble.text.length / 18)))
  let height = 38 + lines * 16
  if (bubble.kind === 'confirm' && bubble.status === 'pending') height += 50
  else if (bubble.kind === 'hint' && bubble.status === 'pending') height += 22
  // hint 失效后不展示「已失效」行，只有 confirm 的终态需要预留提示行
  if (bubble.status === 'answered' || bubble.status === 'dismissed' ||
    (bubble.status === 'stale' && bubble.kind !== 'hint')) height += 18
  return height
}

/** 多个矩形的并集包围盒；空数组返回 null */
export function unionBounds(rects: BubbleRect[]): BubbleRect | null {
  if (rects.length === 0) return null
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const rect of rects) {
    minX = Math.min(minX, rect.x)
    minY = Math.min(minY, rect.y)
    maxX = Math.max(maxX, rect.x + rect.w)
    maxY = Math.max(maxY, rect.y + rect.h)
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

/**
 * 可视区（画布坐标）：stage 变换是 translate(pan) scale(zoom) 且 origin 为 0 0，
 * 把容器像素矩形反算回画布坐标，气泡落点才能判断是否会被 overflow:hidden 裁掉。
 */
export function visibleCanvasRect(
  pan: { x: number; y: number },
  zoom: number,
  width: number,
  height: number
): BubbleRect {
  const scale = zoom || 1
  return { x: -pan.x / scale, y: -pan.y / scale, w: width / scale, h: height / scale }
}

/** 矩形是否完全落在可视区内：判断新气泡会不会被画布裁掉 */
export function rectInside(rect: BubbleRect, view: BubbleRect): boolean {
  return (
    rect.x >= view.x &&
    rect.y >= view.y &&
    rect.x + rect.w <= view.x + view.w &&
    rect.y + rect.h <= view.y + view.h
  )
}

export interface BubbleAnchorOptions {
  /** 全图最右侧的独立气泡道，避免多列布局时左右都被相邻节点占满 */
  laneX?: number
  /**
   * 节点卡片矩形：候选与任一节点重叠即不可选（所有候选都压节点时才退回按面积挑最轻的）。
   * 列距不足时宁可落到可视区外一点的独立气泡道，也不能把节点盖住。
   */
  nodes?: BubbleRect[]
}

/** 候选压到节点时向下试挪，直到让开已放气泡为止 */
function nudgeBelow(rect: BubbleRect, bubbles: BubbleRect[], nodes: BubbleRect[]): BubbleRect {
  let y = rect.y
  for (let step = 0; step < NUDGE_STEPS; step += 1) {
    const current: BubbleRect = { ...rect, y }
    const hit = bubbles.find((bubble) => overlapArea(current, bubble) > 0)
    if (!hit) return current
    const nextY = hit.y + hit.h + BUBBLE_GAP
    const next: BubbleRect = { ...rect, y: nextY }
    if (nodes.some((node) => overlapArea(next, node) > 0)) return current
    y = nextY
  }
  return { ...rect, y }
}

/**
 * 给一组气泡挑落点：先试节点正下方的空走廊，再试右侧/独立气泡道，最后才用左侧与上方。
 * 打分 = 候选次序 + 与已放气泡的重叠面积；
 * 与节点卡片重叠的候选直接淘汰，保证同一列有多行节点时气泡不会压住任何一张卡片。
 * 坐标统一钳到画布原点右侧，避免把气泡摆到负坐标被 overflow:hidden 裁掉。
 *
 * 落点**只看画布坐标**，不再参与任何视口判断：把屏幕视口带进来会让同一个气泡
 * 在「节点进出视口 / 视口边缘」之间换锚点，平移与缩放时气泡就会在画布上乱跑。
 */
export function pickBubbleAnchor(
  node: BubbleRect,
  height: number,
  obstacles: BubbleRect[],
  options: BubbleAnchorOptions = {}
): { x: number; y: number } {
  const right = node.x + node.w + BUBBLE_MARGIN
  const left = node.x - BUBBLE_MARGIN - BUBBLE_WIDTH
  const below = node.y + node.h + BUBBLE_MARGIN
  const above = node.y - BUBBLE_MARGIN - height
  const centerY = node.y + node.h / 2 - height / 2
  const centerX = node.x + node.w / 2 - BUBBLE_WIDTH / 2
  const laneX = options.laneX ?? right
  const candidates: { x: number; y: number }[] = [
    { x: node.x, y: below },
    { x: centerX, y: below },
    { x: right, y: node.y },
    { x: right, y: centerY },
    { x: right, y: below },
    { x: laneX, y: node.y },
    { x: laneX, y: centerY },
    { x: laneX, y: below }
  ]
  candidates.push(
    { x: left, y: node.y },
    { x: left, y: centerY },
    { x: node.x, y: above },
    { x: centerX, y: above }
  )
  const nodes = options.nodes ?? []

  let best: BubbleRect | null = null
  let bestScore = Number.POSITIVE_INFINITY
  let fallback: BubbleRect | null = null
  let fallbackScore = Number.POSITIVE_INFINITY
  for (let index = 0; index < candidates.length; index += 1) {
    const rect: BubbleRect = {
      x: Math.max(0, candidates[index].x),
      y: Math.max(0, candidates[index].y),
      w: BUBBLE_WIDTH,
      h: height
    }
    let score = index * 0.4
    for (const obstacle of obstacles) score += overlapArea(rect, obstacle)
    if (score < fallbackScore) {
      fallbackScore = score
      fallback = rect
    }
    // 允许贴边接触（面积 0），只淘汰真正压住卡片的候选
    if (nodes.some((item) => overlapArea(rect, item) > 0)) continue
    if (score < bestScore) {
      bestScore = score
      best = rect
    }
  }
  const chosen = best ?? fallback ?? { x: right, y: below, w: BUBBLE_WIDTH, h: height }
  const settled = nudgeBelow(chosen, obstacles, nodes)
  return { x: settled.x, y: settled.y }
}

/**
 * 运行视图的列间距补偿：带气泡的列与右侧相邻列之间至少留出 BUBBLE_BAND_WIDTH，
 * 否则气泡只能压到相邻列节点上（编排默认列距 320，净空仅 96）。
 * 与视觉布局同口径：横向重叠超过半个卡片宽度就算同一列，避免 ±1px 的节点被当成两列撑开。
 * 返回「列左边界 → 右移量」，只用于本地视图，不回写编排配置。
 */
export function bubbleColumnShifts(
  columns: { x: number; hasBubbles: boolean }[],
  nodeWidth: number
): Map<number, number> {
  const sorted = [...columns].sort((a, b) => a.x - b.x)
  const shifts = new Map<number, number>()
  let shift = 0
  let index = 0
  while (index < sorted.length) {
    const startX = sorted[index].x
    const group: number[] = []
    let hasBubbles = false
    let maxX = startX
    while (index < sorted.length && sorted[index].x - startX < nodeWidth / 2) {
      group.push(sorted[index].x)
      maxX = Math.max(maxX, sorted[index].x)
      hasBubbles = hasBubbles || sorted[index].hasBubbles
      index += 1
    }
    for (const x of group) shifts.set(x, shift)
    const nextX = index < sorted.length ? sorted[index].x : undefined
    if (!hasBubbles || nextX === undefined) continue
    const clearance = nextX - maxX - nodeWidth
    if (clearance < BUBBLE_BAND_WIDTH) shift += BUBBLE_BAND_WIDTH - clearance
  }
  return shifts
}

/**
 * 取某个 x 所属列的补偿量：按「与列首相差不到半个卡片宽度就算同一列」就近归并。
 * 不能直接用 `shifts.get(Math.round(x))`：节点被拖动后 x 不再等于列首，精确匹配会落空、
 * 补偿量瞬间变 0，卡片在松手那一刻跳回原始列。
 */
export function columnShiftAt(shifts: Map<number, number>, x: number, nodeWidth: number): number {
  let bestKey: number | null = null
  let bestDist = Number.POSITIVE_INFINITY
  for (const key of shifts.keys()) {
    const dist = Math.abs(key - x)
    if (dist >= nodeWidth / 2) continue
    if (dist < bestDist) {
      bestDist = dist
      bestKey = key
    }
  }
  return bestKey === null ? 0 : shifts.get(bestKey) ?? 0
}

/** 气泡与节点的连线：按相对方位取最近的边，水平/垂直各拉一条贝塞尔 */
export function bubbleLinkPath(
  node: BubbleRect,
  bubble: BubbleRect
): { d: string; sx: number; sy: number } {
  const nodeCx = node.x + node.w / 2
  const nodeCy = node.y + node.h / 2
  const bubbleCx = bubble.x + bubble.w / 2
  const bubbleCy = bubble.y + bubble.h / 2
  const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))
  let sx: number
  let sy: number
  let ex: number
  let ey: number
  const horizontal = Math.abs(bubbleCx - nodeCx) >= Math.abs(bubbleCy - nodeCy)
  if (horizontal) {
    const dir = bubbleCx >= nodeCx ? 1 : -1
    sx = dir > 0 ? node.x + node.w : node.x
    sy = clamp(bubbleCy, node.y + 12, node.y + node.h - 12)
    ex = dir > 0 ? bubble.x : bubble.x + bubble.w
    ey = bubbleCy
  } else {
    const dir = bubbleCy >= nodeCy ? 1 : -1
    sy = dir > 0 ? node.y + node.h : node.y
    sx = clamp(bubbleCx, node.x + 12, node.x + node.w - 12)
    ey = dir > 0 ? bubble.y : bubble.y + bubble.h
    ex = bubbleCx
  }
  const bend = Math.max(18, Math.min(72, Math.abs(horizontal ? ex - sx : ey - sy) * 0.55))
  const d = horizontal
    ? `M ${sx} ${sy} C ${sx + (ex >= sx ? bend : -bend)} ${sy}, ${ex - (ex >= sx ? bend : -bend)} ${ey}, ${ex} ${ey}`
    : `M ${sx} ${sy} C ${sx} ${sy + (ey >= sy ? bend : -bend)}, ${ex} ${ey - (ey >= sy ? bend : -bend)}, ${ex} ${ey}`
  return { d, sx, sy }
}

/** 画布上的一个气泡：位置是最终画布坐标，manual 表示用户拖过、不再参与自动避让 */
export interface BubblePlacement extends BubbleRect {
  bubble: FlowBubble
  manual: boolean
}

/** 「还有 N 条」折叠入口 */
export interface BubbleFold extends BubbleRect {
  nodeId: string
  count: number
}

/**
 * 拖动期间冻结的组内状态：位置保持拖动开始时的坐标不动，只有被拖的那条跟手。
 * 没有它，每帧写入的手动坐标会让该气泡退出自动排布，同组其余气泡整组重算锚点、逐帧跳位。
 */
export interface BubbleDragFreeze {
  /** 正在拖动的气泡 id */
  bubbleId: string
  /** 拖动开始时组内各气泡的画布坐标 */
  items: Record<string, { x: number; y: number }>
  /** 拖动开始时折叠入口的画布坐标 */
  fold?: { x: number; y: number }
}

export interface BubbleGroupInput {
  nodeId: string
  node: BubbleRect
  /** 该节点的气泡，已按 createdAt 升序 */
  bubbles: FlowBubble[]
  /** 已量到的真实高度；量到前按估算 */
  heights: Record<string, number>
  /** 用户手动摆过的画布绝对坐标 */
  manual: Record<string, { x: number; y: number }>
  /** 其它分组已经摆好的气泡：软避让，重叠只是扣分 */
  obstacles: BubbleRect[]
  /** 节点卡片：硬约束，候选压到卡片即淘汰 */
  nodes?: BubbleRect[]
  laneX?: number
  keepRecent?: number
  /** 正在拖动本组气泡时的冻结快照；有值时整组位置冻结 */
  dragFreeze?: BubbleDragFreeze
}

export interface BubbleGroupResult {
  items: BubblePlacement[]
  fold: BubbleFold | null
  /** 本组占用的矩形，调用方要并入后续分组的障碍集 */
  occupied: BubbleRect[]
  /** 手动坐标被节点压住、已降级为自动摆放的气泡 id：调用方要清掉它们的手动坐标 */
  escaped: string[]
}

/**
 * 摆一组气泡：pending 全部保留、终态只留最近 keepRecent 条，其余折叠；
 * 手动摆过的气泡固定在自己的绝对坐标，只把从未拖过的气泡按空位自动排布。
 * 手动坐标一旦与任一节点卡片重叠就作废（节点长高或被挪动后必须重新避让），
 * 这条规则是「拖过气泡就永远不再遮节点」的关键，不能只在静态布局里避让。
 * 拖动中整组冻结：被拖气泡按实时坐标跟手，其余气泡与折叠入口沿用拖动开始前的坐标。
 */
export function layoutBubbleGroup(input: BubbleGroupInput): BubbleGroupResult {
  const keepRecent = input.keepRecent ?? BUBBLE_KEEP_RECENT
  const pending = input.bubbles.filter((bubble) => bubble.status === 'pending')
  const settled = input.bubbles.filter((bubble) => bubble.status !== 'pending')
  const keptIds = new Set([...pending, ...settled.slice(-keepRecent)].map((bubble) => bubble.id))
  const kept = input.bubbles.filter((bubble) => keptIds.has(bubble.id))
  const folded = input.bubbles.length - kept.length

  const heightOf = (bubble: FlowBubble): number =>
    input.heights[bubble.id] ?? estimateBubbleHeight(bubble)
  const manualRectOf = (bubble: FlowBubble): BubbleRect | null => {
    const position = input.manual[bubble.id]
    return position ? { x: position.x, y: position.y, w: BUBBLE_WIDTH, h: heightOf(bubble) } : null
  }
  const nodeRects = input.nodes ?? []
  const escaped: string[] = []
  const auto: FlowBubble[] = []
  const pinned: FlowBubble[] = []
  for (const bubble of kept) {
    const rect = manualRectOf(bubble)
    if (!rect) {
      auto.push(bubble)
      continue
    }
    if (nodeRects.some((node) => overlapArea(rect, node) > 0)) {
      // 手动位置已经被节点压住：退回自动摆放，并让调用方把手动坐标删掉
      escaped.push(bubble.id)
      auto.push(bubble)
      continue
    }
    pinned.push(bubble)
  }

  const pinnedRects: BubbleRect[] = pinned.map((bubble) => manualRectOf(bubble) as BubbleRect)

  const autoHeight =
    auto.reduce((sum, bubble) => sum + heightOf(bubble), 0) + BUBBLE_GAP * Math.max(0, auto.length - 1)
  const anchorHeight = auto.length > 0 ? autoHeight : BUBBLE_FOLD_HEIGHT
  const anchor = pickBubbleAnchor(input.node, anchorHeight, [...input.obstacles, ...pinnedRects], {
    laneX: input.laneX,
    nodes: input.nodes
  })

  const autoItems = new Map<string, BubblePlacement>()
  let cursorY = anchor.y
  for (const bubble of auto) {
    const height = heightOf(bubble)
    autoItems.set(bubble.id, {
      bubble,
      manual: false,
      x: anchor.x,
      y: cursorY,
      w: BUBBLE_WIDTH,
      h: height
    })
    cursorY += height + BUBBLE_GAP
  }

  const computedFold: BubbleFold | null =
    folded > 0
      ? {
          nodeId: input.nodeId,
          count: folded,
          x: anchor.x,
          y: auto.length > 0 ? cursorY : anchor.y,
          w: BUBBLE_WIDTH,
          h: BUBBLE_FOLD_HEIGHT
        }
      : null

  // 拖动中：整组位置冻结，只有正在拖的气泡跟手；基准用拖动开始快照，占位也用快照，
  // 这样其它分组的避让不会跟着指针一起动。
  const freeze = input.dragFreeze
  if (freeze && kept.some((bubble) => bubble.id === freeze.bubbleId)) {
    const frozenItems: BubblePlacement[] = kept.map((bubble) => {
      const height = heightOf(bubble)
      const snapshot = freeze.items[bubble.id]
      if (bubble.id === freeze.bubbleId) {
        const live = input.manual[bubble.id] ?? snapshot ?? { x: 0, y: 0 }
        return {
          bubble,
          manual: true,
          x: Math.max(0, live.x),
          y: Math.max(0, live.y),
          w: BUBBLE_WIDTH,
          h: height
        }
      }
      const position = snapshot ?? input.manual[bubble.id] ?? { x: input.node.x, y: input.node.y }
      return { bubble, manual: true, x: position.x, y: position.y, w: BUBBLE_WIDTH, h: height }
    })
    const foldBase = freeze.fold ?? (frozenItems[0] ? { x: frozenItems[0].x, y: frozenItems[0].y } : { x: input.node.x, y: input.node.y })
    const frozenFold: BubbleFold | null =
      folded > 0
        ? {
            nodeId: input.nodeId,
            count: folded,
            x: foldBase.x,
            y: foldBase.y,
            w: BUBBLE_WIDTH,
            h: BUBBLE_FOLD_HEIGHT
          }
        : null
    const occupied: BubbleRect[] = frozenItems.map((item) => {
      const snapshot = freeze.items[item.bubble.id] ?? item
      return { x: snapshot.x, y: snapshot.y, w: BUBBLE_WIDTH, h: item.h }
    })
    if (frozenFold) occupied.push({ x: frozenFold.x, y: frozenFold.y, w: frozenFold.w, h: frozenFold.h })
    return { items: frozenItems, fold: frozenFold, occupied, escaped: [] }
  }

  const items = kept.map((bubble) => {
    const autoItem = autoItems.get(bubble.id)
    if (autoItem) return autoItem
    const position = input.manual[bubble.id]
    return {
      bubble,
      manual: true,
      x: position.x,
      y: position.y,
      w: BUBBLE_WIDTH,
      h: heightOf(bubble)
    }
  })

  const occupied: BubbleRect[] = items.map(({ x, y, w, h }) => ({ x, y, w, h }))
  if (computedFold) occupied.push({ x: computedFold.x, y: computedFold.y, w: computedFold.w, h: computedFold.h })
  return { items, fold: computedFold, occupied, escaped }
}
