import type { GitLogEntry } from '@shared/types'

interface GraphRow {
  /** 圆点所在列 */
  lane: number
  /** 行顶部进入的活跃列 */
  above: number[]
  /** 从圆点向下延伸到的列（第一个是主线） */
  out: number[]
}

const LANE_COLORS = ['#6aa84f', '#5b9bd5', '#a184d6', '#d0a24c', '#4fbfc0', '#e0779a']
const LANE_GAP = 12
// 与 .git-log-row 的 30px 行高对齐；上下各溢出 1px 盖住行边框，保证相邻行连线不断开
const ROW_HEIGHT = 30
const DOT_RADIUS = 3.4

function laneColor(lane: number): string {
  return LANE_COLORS[lane % LANE_COLORS.length]
}

/**
 * 根据每行父提交计算简化泳道：当前列表从新到旧逐行消费，
 * 每个活跃列记录「正在等待哪条提交」，新分支复用空列，多父提交向右分叉。
 * 只用于视觉连线，分页边界会重新起算，因此不做跨页连续性假设。
 */
export function buildGraph(entries: GitLogEntry[]): {
  rows: GraphRow[]
  columns: number
} {
  const lanes: (string | null)[] = []
  const rows: GraphRow[] = []
  let columns = 1

  const findLane = (hash: string): number => lanes.indexOf(hash)

  const takeLane = (hash: string, avoid: number): number => {
    let index = lanes.findIndex((item, i) => i !== avoid && item === null)
    if (index === -1) {
      lanes.push(null)
      index = lanes.length - 1
    }
    lanes[index] = hash
    return index
  }

  for (const entry of entries) {
    let lane = findLane(entry.hash)
    if (lane === -1) lane = takeLane(entry.hash, -1)

    const above = lanes
      .map((item, index) => (item !== null ? index : -1))
      .filter((index) => index >= 0)

    lanes[lane] = null
    const out: number[] = []
    const parents = entry.parents
    if (parents.length > 0) {
      const first = findLane(parents[0])
      if (first !== -1) {
        out.push(first)
      } else {
        lanes[lane] = parents[0]
        out.push(lane)
      }
      for (const parent of parents.slice(1)) {
        const existing = findLane(parent)
        if (existing !== -1) {
          out.push(existing)
          continue
        }
        out.push(takeLane(parent, lane))
      }
    }

    columns = Math.max(columns, lanes.length)
    rows.push({ lane, above, out })
  }

  return { rows, columns }
}

/** 一行提交左侧的分支连线与节点（PhpStorm 风格的简化泳道） */
export function CommitGraph({
  row,
  columns
}: {
  row: GraphRow
  columns: number
}): JSX.Element {
  const width = Math.max(1, columns) * LANE_GAP
  const middle = ROW_HEIGHT / 2
  const x = (lane: number): number => LANE_GAP / 2 + lane * LANE_GAP

  return (
    <svg
      className="git-log-graph"
      width={width}
      height={ROW_HEIGHT}
      viewBox={`0 0 ${width} ${ROW_HEIGHT}`}
      aria-hidden="true"
    >
      {row.above.map((lane) => {
        if (lane === row.lane) {
          return (
            <line
              key={`in-${lane}`}
              x1={x(lane)}
              y1={0}
              x2={x(lane)}
              y2={middle}
              stroke={laneColor(lane)}
              strokeWidth={1.6}
            />
          )
        }
        return (
          <line
            key={`in-${lane}`}
            x1={x(lane)}
            y1={0}
            x2={x(lane)}
            y2={ROW_HEIGHT}
            stroke={laneColor(lane)}
            strokeWidth={1.6}
          />
        )
      })}
      {row.out.map((lane) => {
        if (lane === row.lane) {
          return (
            <line
              key={`out-${lane}`}
              x1={x(lane)}
              y1={middle}
              x2={x(lane)}
              y2={ROW_HEIGHT}
              stroke={laneColor(lane)}
              strokeWidth={1.6}
            />
          )
        }
        const from = x(row.lane)
        const to = x(lane)
        return (
          <path
            key={`out-${lane}`}
            d={`M ${from} ${middle} C ${from} ${middle + 9}, ${to} ${ROW_HEIGHT - 9}, ${to} ${ROW_HEIGHT}`}
            fill="none"
            stroke={laneColor(lane)}
            strokeWidth={1.6}
          />
        )
      })}
      <circle
        cx={x(row.lane)}
        cy={middle}
        r={DOT_RADIUS}
        fill={laneColor(row.lane)}
        stroke="var(--bg-panel)"
        strokeWidth={1.2}
      />
    </svg>
  )
}