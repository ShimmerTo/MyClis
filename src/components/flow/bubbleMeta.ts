import type { FlowBubble, FlowBubbleKind, FlowBubbleStatus, FlowNodeRun } from '@shared/types'

/** 气泡类型的中文名：画布徽标、右栏记录与气泡属性栏共用 */
export const BUBBLE_KIND_LABELS: Record<FlowBubbleKind, string> = {
  confirm: '待确认',
  hint: '提示'
}

/** 气泡状态的中文名：属性栏与徽标共用，避免各处各写一套 */
export const BUBBLE_STATUS_LABELS: Record<FlowBubbleStatus, string> = {
  pending: '待应答',
  answered: '已确认',
  dismissed: '已驳回',
  stale: '已失效'
}

/**
 * 气泡状态文案：hint 是单向告知，不需要确认，也不该出现「已失效 / 已驳回」；
 * 用户点过「知道了」后显示「已知悉」，其余阶段统一按「提示」展示。
 */
export function bubbleStatusLabel(bubble: FlowBubble): string {
  if (bubble.kind === 'hint') {
    return bubble.status === 'answered' || bubble.status === 'dismissed' ? '已知悉' : BUBBLE_KIND_LABELS.hint
  }
  return BUBBLE_STATUS_LABELS[bubble.status]
}

/** 失效原因的人话版本：后端只回枚举，具体措辞统一在前端收口 */
export const BUBBLE_STALE_REASONS: Record<string, string> = {
  'node-ended': '节点已结束',
  interrupted: '编排已中断',
  'session-closed': '会话已关闭',
  expired: '等待超时失效',
  unknown: '原因不明'
}

/** 表格分隔行：`|---|:--:|` 这类只有竖线、横线与冒号的行 */
const TABLE_DIVIDER = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/

/** 去掉行内标记：图片/链接取文字、表格竖线换空格、行内代码与强调符去掉 */
function cleanSummaryInline(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_match, alt: string) => (alt ? `图片：${alt}` : '图片'))
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\|/g, ' ')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 气泡正文的纯文本摘要：画布卡片与右栏紧凑记录共用。
 * 丢弃代码围栏行与表格分隔行，围栏内的内容按普通文本保留，
 * 再去掉标题、引用、列表等行首标记，最后压成一行并截断到 limit 个码点。
 */
export function plainBubbleSummary(text: string, limit = 60): string {
  if (!text) return ''
  const parts: string[] = []
  let inFence = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (/^```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (!inFence && TABLE_DIVIDER.test(line)) continue
    const stripped = line
      .replace(/^#{1,6}\s*/, '')
      .replace(/^>\s?/, '')
      .replace(/^([-*+]|\d+\.)\s+/, '')
    const cleaned = cleanSummaryInline(stripped)
    if (cleaned) parts.push(cleaned)
  }
  const summary = parts.join(' ')
  if (!summary) return ''
  const chars = [...summary]
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : summary
}

/**
 * 气泡是否属于「本轮 / 最后一轮」：运行中的节点是最新一轮，已结束的节点是最后一轮。
 * 最新轮的气泡用不透明实底，只有被重试淘汰的历史轮次才淡出。
 * 旧归档的 attempt 是可选的：缺字段时按最新轮处理，否则历史记录会全部变灰；
 * stale 气泡即使属于最后一轮也保持弱化（它已经不可能被应答）。
 */
export function isLatestRoundBubble(bubble: FlowBubble, run?: FlowNodeRun): boolean {
  if (bubble.status === 'stale') return false
  const latest = run?.attempts ?? 0
  if (!latest) return true
  if (bubble.attempt === undefined) return true
  return bubble.attempt >= latest
}

/** 气泡时间：属性栏需要看到秒级，画布上不展示时间 */
export function formatBubbleTime(at?: number): string {
  if (!at) return '—'
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
