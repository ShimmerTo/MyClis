import type { ScheduleRepeat, ScheduledTask } from './types'

/** 页面与调度器共用的重复方式清单：顺序即界面顺序 */
export const SCHEDULE_REPEATS: { id: ScheduleRepeat; label: string; hint: string }[] = [
  { id: 'once', label: '一次性', hint: '只在指定日期与时刻运行一次' },
  { id: 'daily', label: '每天', hint: '每天在指定时刻运行' },
  { id: 'weekly', label: '每周', hint: '每周在指定星期与时刻运行' },
  { id: 'monthly', label: '每月', hint: '每月在指定日期与时刻运行' }
]

/** 星期标签：索引与 Date.getDay() 一致，0 = 周日 */
export const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 只取调度需要的字段，页面里的草稿也能直接拿来算下一次时间 */
export type ScheduleTiming = Pick<ScheduledTask, 'repeat' | 'runAt' | 'time' | 'weekday' | 'monthDay'>

/** 把 HH:mm:ss（或 HH:mm）解析成当日秒数；格式或范围不合法返回 null */
export function parseClock(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  const seconds = Number(match[3] ?? 0)
  if (hours > 23 || minutes > 59 || seconds > 59) return null
  return hours * 3600 + minutes * 60 + seconds
}

/** 把当日秒数格式化成 HH:mm:ss */
export function formatClock(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':')
}

/** 把 epoch ms 转成 datetime-local 需要的本地格式 YYYY-MM-DDTHH:mm:ss */
export function localInputOf(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 把本地 datetime-local 字符串解析成 epoch ms；非法日期（如 2 月 31 日）返回 null */
export function parseLocalInput(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (!match) return null
  const [year, month, day, hours, minutes, seconds] = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6] ?? 0)
  ]
  if (hours > 23 || minutes > 59 || seconds > 59) return null
  const date = new Date(year, month - 1, day, hours, minutes, seconds, 0)
  // new Date 会把 2 月 31 日自动进位成 3 月；回读不一致就当非法输入
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null
  }
  return date.getTime()
}

/** 把 epoch ms 格式化成 YYYY-MM-DD HH:mm:ss；null 显示占位符 */
export function formatRunAt(ts: number | null, empty = '—'): string {
  if (ts === null || !Number.isFinite(ts)) return empty
  return localInputOf(ts).replace('T', ' ')
}

/**
 * 全部任务里最近一次实际触发的时间（epoch ms）；没有任何触发记录返回 null。
 * 「最近触发」只看历史记录，与任务当前是否启用无关。
 */
export function latestRunAt(tasks: readonly Pick<ScheduledTask, 'lastRunAt'>[]): number | null {
  let latest: number | null = null
  for (const task of tasks) {
    const ts = task.lastRunAt
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) continue
    if (latest === null || ts > latest) latest = ts
  }
  return latest
}

/**
 * 菜单导轨窄处用的紧凑时间：与 now 同一年只到分（MM-DD HH:mm），跨年补上年份。
 * 空值与非法值返回空字符串，调用方据此不渲染任何占位。
 */
export function formatRunAtShort(ts: number | null, now = Date.now()): string {
  if (ts === null || !Number.isFinite(ts)) return ''
  const full = localInputOf(ts).replace('T', ' ') // YYYY-MM-DD HH:mm:ss
  if (localInputOf(now).slice(0, 4) !== full.slice(0, 4)) return full.slice(0, 16) // YYYY-MM-DD HH:mm
  return full.slice(5, 16) // MM-DD HH:mm
}

/**
 * 计算严格晚于 after 的下一次触发时间。
 * 一次性任务只返回未来的那个时间点（已过期返回 null）；
 * 周期任务按每天 / 每周 / 每月规则向前找，跳过已经过去的时刻。
 */
export function nextRunAt(task: ScheduleTiming, after: number): number | null {
  if (task.repeat === 'once') {
    const ts = parseLocalInput(task.runAt)
    return ts !== null && ts > after ? ts : null
  }
  const seconds = parseClock(task.time)
  if (seconds === null) return null
  const base = new Date(after)
  const atDay = (year: number, month: number, day: number): Date => {
    const date = new Date(year, month, day, 0, 0, 0, 0)
    date.setSeconds(seconds)
    return date
  }
  if (task.repeat === 'daily') {
    const candidate = atDay(base.getFullYear(), base.getMonth(), base.getDate())
    if (candidate.getTime() <= after) candidate.setDate(candidate.getDate() + 1)
    return candidate.getTime()
  }
  if (task.repeat === 'weekly') {
    const weekday = Math.min(6, Math.max(0, Math.round(task.weekday)))
    const candidate = atDay(base.getFullYear(), base.getMonth(), base.getDate())
    const delta = (weekday - candidate.getDay() + 7) % 7
    candidate.setDate(candidate.getDate() + delta)
    if (candidate.getTime() <= after) candidate.setDate(candidate.getDate() + 7)
    return candidate.getTime()
  }
  const monthDay = Math.min(31, Math.max(1, Math.round(task.monthDay)))
  const atMonth = (year: number, month: number): Date => {
    // 当月没有 31 号时按最后一天执行，不把任务静默跳过
    const lastDay = new Date(year, month + 1, 0).getDate()
    return atDay(year, month, Math.min(monthDay, lastDay))
  }
  let candidate = atMonth(base.getFullYear(), base.getMonth())
  if (candidate.getTime() <= after) {
    candidate = atMonth(base.getFullYear(), base.getMonth() + 1)
  }
  return candidate.getTime()
}

/** 生成一条能直接展示在任务卡上的计划说明 */
export function describeSchedule(task: ScheduleTiming): string {
  if (task.repeat === 'once') {
    const ts = parseLocalInput(task.runAt)
    return ts === null ? '一次性 · 时间无效' : `一次性 · ${formatRunAt(ts)}`
  }
  const seconds = parseClock(task.time)
  const time = seconds === null ? task.time || '—' : formatClock(seconds)
  if (task.repeat === 'daily') return `每天 ${time}`
  if (task.repeat === 'weekly') {
    const weekday = Math.min(6, Math.max(0, Math.round(task.weekday)))
    return `每${WEEKDAY_LABELS[weekday]} ${time}`
  }
  const monthDay = Math.min(31, Math.max(1, Math.round(task.monthDay)))
  return `每月 ${monthDay} 日 ${time}`
}
