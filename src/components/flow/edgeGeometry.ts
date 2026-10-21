import type { FlowBranch, FlowNodeKind } from '@shared/types'

/** 与节点卡片宽度、端口高度保持一致：画布、运行画布、连线端点共用 */
export const FLOW_NODE_WIDTH = 224
export const FLOW_NODE_HEIGHT = 88
export const FLOW_PORT_Y = 44
/** 判断节点的两个输出端口：通过在上、不通过在下 */
export const FLOW_PASS_PORT_Y = 28
export const FLOW_FAIL_PORT_Y = 60

export function outputPortY(kind: FlowNodeKind, branch?: FlowBranch): number {
  if (kind !== 'judge') return FLOW_PORT_Y
  return branch === 'fail' ? FLOW_FAIL_PORT_Y : FLOW_PASS_PORT_Y
}

export interface FlowEdgeGeometry {
  d: string
  labelX: number
  labelY: number
}

/** 连线避让用的节点矩形：运行画布会用卡片真实高度，编辑器用固定高度兜底 */
export interface FlowEdgeObstacle {
  x: number
  y: number
  width?: number
  height?: number
}

/** 连线端点所属节点：id/kind 供调用方对齐与端口计算；避让时源/目标同样计入障碍带 */
export interface FlowEdgeNode extends FlowEdgeObstacle {
  id: string
  kind?: FlowNodeKind
}

/** 回边绕行线与卡片之间保留的空隙 */
const BACKWARD_CLEARANCE = 56
/** 画布上边界：上方绕不开时改走下方 */
const CANVAS_TOP = 24

/**
 * 连线路径：正向走普通贝塞尔；反向（目标在源节点左侧，典型是判断不通过回边）
 * 统计横跨路径区间内所有节点的高度，从整个障碍带的上方或下方绕过去，
 * 再沿目标左侧的卡位间隙垂直进入端口，避免线从卡片底下穿过。
 */
export function curvePath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  obstacles: FlowEdgeObstacle[] = []
): FlowEdgeGeometry {
  const backward = x2 < x1 - 4
  if (!backward) {
    const dx = Math.max(48, Math.abs(x2 - x1) * 0.5)
    return {
      d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
      labelX: (x1 + x2) / 2,
      labelY: (y1 + y2) / 2
    }
  }

  const left = Math.min(x1, x2)
  const right = Math.max(x1, x2)
  let top = Math.min(y1, y2)
  let bottom = Math.max(y1, y2)
  for (const item of obstacles) {
    const width = item.width ?? FLOW_NODE_WIDTH
    const height = item.height ?? FLOW_NODE_HEIGHT
    // 只避让横跨回边区间的节点；区间外的卡片不影响绕行高度
    if (item.x + width < left || item.x > right) continue
    top = Math.min(top, item.y)
    bottom = Math.max(bottom, item.y + height)
  }

  // 目标在上方（或同一行）时优先向上绕，否则向下；上方空间不够再退回下方
  const aboveY = top - BACKWARD_CLEARANCE
  const detourY =
    y2 <= y1 && aboveY >= CANVAS_TOP ? aboveY : bottom + BACKWARD_CLEARANCE
  const midX = (x1 + x2) / 2
  const bulge = Math.max(72, Math.min(180, Math.abs(x1 - x2) * 0.35))
  // 目标左侧的卡位间隙：加大节点间距后这里不会压在相邻卡片上；不越过画布左边界
  const entryX = Math.max(0, x2 - BACKWARD_CLEARANCE)

  return {
    d:
      `M ${x1} ${y1} ` +
      `C ${x1 + bulge} ${y1}, ${x1 + bulge} ${detourY}, ${x1} ${detourY} ` +
      `L ${entryX} ${detourY} ` +
      `C ${entryX} ${detourY}, ${entryX} ${y2}, ${x2} ${y2}`,
    labelX: midX,
    labelY: detourY
  }
}

/** 节点之间的连线：源端口按判断分支取 y，目标端口固定在节点左中 */
export function edgeGeometry(
  from: FlowEdgeNode,
  to: FlowEdgeNode,
  branch?: FlowBranch,
  nodes: FlowEdgeNode[] = []
): FlowEdgeGeometry {
  // 源与目标也计入障碍带：绕行线以整张卡片的高度为基准，端口比卡片低时也不会横穿自身
  const obstacles = nodes.map((node) => ({ x: node.x, y: node.y, width: node.width, height: node.height }))
  return curvePath(
    from.x + FLOW_NODE_WIDTH,
    from.y + outputPortY(from.kind ?? 'cli', branch),
    to.x,
    to.y + FLOW_PORT_Y,
    obstacles
  )
}
