import type { FlowNode, FlowNodeKind, FlowNodeStatus } from '@shared/types'
import { judgeMaxRuns, referencesOf } from '@shared/flow'
import { FLOW_NODE_HEIGHT } from './edgeGeometry'
import { entryFirstLine } from './entryPrompt'

/** 节点类型的中文名：卡片徽标与右侧详情共用 */
export const KIND_NAMES: Record<FlowNodeKind, string> = {
  start: '开始',
  cli: 'CLI 执行',
  judge: '判断',
  confirm: '用户确认',
  summary: '总结',
  end: '结束'
}

/** 节点运行状态的中文名：卡片脚注与详情共用 */
export const STATUS_LABELS: Record<FlowNodeStatus, string> = {
  idle: '未开始',
  running: '执行中',
  awaiting_user: '等待确认',
  done: '已完成',
  failed: '失败',
  skipped: '已跳过'
}

/** 格式化耗时 */
export function formatDuration(startedAt?: number, endedAt?: number): string {
  if (!startedAt) return ''
  const end = endedAt || Date.now()
  const sec = Math.max(1, Math.round((end - startedAt) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  return `${min}m ${remSec}s`
}

/** 轮次时间：只到分钟，侧栏一行放得下 */
export function formatRoundTime(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 显示器区的高度预算：与 theme.css 里 `.flow-run-node-monitors` 的 max-height 保持一致。
 * 量到真实高度前先按这个估算，避免首帧把下层节点压在卡片底下；
 * 产出文档 chips 与实时显示器会同时把卡片撑高，这里一并计入。
 */
export const MONITORS_MAX_HEIGHT = 340
export const CHIP_ROW_HEIGHT = 19

/** 卡片因实时显示器变高后，同列节点之间的最小纵向间距 */
export const NODE_GAP_Y = 16

export function estimateCardHeight(monitorCount: number, docCount: number): number {
  let height = FLOW_NODE_HEIGHT
  if (monitorCount > 0) {
    height += 6 + Math.min(MONITORS_MAX_HEIGHT, monitorCount * 70 + Math.max(0, monitorCount - 1) * 5)
    height += 4 + CHIP_ROW_HEIGHT
  }
  if (docCount > 0) height += 4 + Math.min(96, docCount * CHIP_ROW_HEIGHT)
  return height
}

/** 节点正文的默认说明：运行态还没有进展文案时，用节点配置本身概括这一步 */
export function defaultNodeSummary(node: FlowNode, entry?: { text?: string; task?: string }): string {
  if (node.kind === 'start') {
    const first = entryFirstLine(entry?.text)
    if (first) return `${clipText(first, 40)} · 查看完整入口`
    const task = entry?.task?.trim()
    if (task) return `${clipText(task, 40)} · 查看完整入口`
    return '未记录入口提示词'
  }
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
