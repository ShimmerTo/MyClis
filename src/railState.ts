import { useEffect, useState } from 'react'
import type { SessionSummary } from '@shared/types'
import type { HistoryCard } from './components/historyCards'

/**
 * 左侧导轨的跨页状态与任务区动作。
 * 导轨同时挂在各个设置页和终端视图里，逐层透传要改一堆组件签名，这里收一份；
 * 都是纯界面状态，不写进配置 —— 重启应用回到展开、不选中任何会话。
 */

let collapsed = false
const collapseSubs = new Set<(v: boolean) => void>()

/** 导轨宽度可以拖：属于「在这台机器上看着舒服」，记 localStorage，不进产品配置 */
const WIDTH_KEY = 'myclis.rail-width'
/** 拖到多窄都得放得下菜单文字与任务名 */
export const RAIL_MIN_W = 160
/** 再宽就把主区挤没了 */
export const RAIL_MAX_W = 420
const RAIL_DEFAULT_W = 200

const clampWidth = (w: number): number => Math.min(RAIL_MAX_W, Math.max(RAIL_MIN_W, Math.round(w)))

let railWidth = ((): number => {
  let width = RAIL_DEFAULT_W
  try {
    const raw = Number(localStorage.getItem(WIDTH_KEY))
    if (Number.isFinite(raw) && raw > 0) {
      // 旧版 160px 过于局促，给历史存有较小宽度的机器平滑迁移到 200px
      width = raw < 180 ? RAIL_DEFAULT_W : clampWidth(raw)
    }
  } catch {
    width = RAIL_DEFAULT_W
  }
  if (typeof document !== 'undefined') {
    document.documentElement.style.setProperty('--rail-w', `${width}px`)
  }
  return width
})()
const widthSubs = new Set<(v: number) => void>()

/** 导轨当前宽度（px） */
export function useRailWidth(): number {
  const [value, setValue] = useState(railWidth)
  useEffect(() => {
    widthSubs.add(setValue)
    return () => {
      widthSubs.delete(setValue)
    }
  }, [])
  return value
}

/** 拖动中只改内存，松手后再落盘（拖动每帧写一次 localStorage 是同步 IO） */
export function setRailWidth(w: number): void {
  const next = clampWidth(w)
  if (next === railWidth) return
  railWidth = next
  if (typeof document !== 'undefined') {
    document.documentElement.style.setProperty('--rail-w', `${next}px`)
  }
  for (const fn of widthSubs) fn(railWidth)
}

export function persistRailWidth(): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(railWidth))
  } catch {
    // 存不下就用默认宽度，不影响本次会话
  }
}

/** 导轨是否收起（收起后只剩一条窄边 + 展开箭头） */
export function useRailCollapsed(): boolean {
  const [value, setValue] = useState(collapsed)
  useEffect(() => {
    collapseSubs.add(setValue)
    return () => {
      collapseSubs.delete(setValue)
    }
  }, [])
  return value
}

export function toggleRailCollapsed(): void {
  collapsed = !collapsed
  for (const fn of collapseSubs) fn(collapsed)
}

let currentSessionId: string | undefined
const sessionSubs = new Set<(v: string | undefined) => void>()

/** 终端里正在看的会话：左侧导轨高亮它 */
export function useRailSessionId(): string | undefined {
  const [value, setValue] = useState(currentSessionId)
  useEffect(() => {
    sessionSubs.add(setValue)
    return () => {
      sessionSubs.delete(setValue)
    }
  }, [])
  return value
}

export function setRailSessionId(id: string | undefined): void {
  if (id === currentSessionId) return
  currentSessionId = id
  for (const fn of sessionSubs) fn(currentSessionId)
}

let currentTaskWorkDir: string | undefined
const taskWorkDirSubs = new Set<(v: string | undefined) => void>()

/** 当前选中的任务所属的工作目录（供导轨与各导航项联动使用） */
export function useCurrentTaskWorkDir(): string | undefined {
  const [value, setValue] = useState(currentTaskWorkDir)
  useEffect(() => {
    taskWorkDirSubs.add(setValue)
    return () => {
      taskWorkDirSubs.delete(setValue)
    }
  }, [])
  return value
}

export function setRailCurrentTaskWorkDir(dir: string | undefined): void {
  if (dir === currentTaskWorkDir) return
  currentTaskWorkDir = dir
  for (const fn of taskWorkDirSubs) fn(currentTaskWorkDir)
}


export interface RailLocateRequest {
  sessionId: string
  seq: number
}

let locateRequest: RailLocateRequest | null = null
const locateSubs = new Set<(v: RailLocateRequest | null) => void>()

/**
 * 请求左侧导轨滚动定位到指定会话任务（单次显式触发）。
 * 遵循原则：只有用户手动点击终端上面的任务、或首次进入会话时才调用，
 * 绝不用于后台输出或定时刷新等被动场景。
 */
export function requestRailLocate(sessionId: string): void {
  locateRequest = { sessionId, seq: Date.now() + Math.random() }
  for (const fn of locateSubs) fn(locateRequest)
}

/** 订阅导轨任务定位请求 */
export function useRailLocateRequest(): RailLocateRequest | null {
  const [value, setValue] = useState(locateRequest)
  useEffect(() => {
    locateSubs.add(setValue)
    return () => {
      locateSubs.delete(setValue)
    }
  }, [])
  return value
}

// 任务区的搜索词、目录展开与分页也是导轨状态，但原来放在 RailTasks 的 useState 里。
// 导轨在 App 的多个渲染分支里各挂一份（启动页 / 设置页 / 终端 / 详情），
// 点任务切分支时整树重挂，useState 归零后默认展开又把配置的启动目录翻开 ——
// 用户刚展开的目录被收起、另一个目录凭空展开。收进模块级后跨分支保留，重启应用才回默认。

let taskQuery = ''
const taskQuerySubs = new Set<(v: string) => void>()

/** 任务区搜索框的值（跨页保留） */
export function useRailTaskQuery(): [string, (v: string) => void] {
  const [value, setValue] = useState(taskQuery)
  useEffect(() => {
    taskQuerySubs.add(setValue)
    return () => {
      taskQuerySubs.delete(setValue)
    }
  }, [])
  return [value, setRailTaskQuery]
}

function setRailTaskQuery(v: string): void {
  if (v === taskQuery) return
  taskQuery = v
  for (const fn of taskQuerySubs) fn(taskQuery)
}

let openDirs = new Set<string>()
const openDirsSubs = new Set<(v: Set<string>) => void>()

/** 展开的目录 key 集（跨页保留；key 由调用方归一） */
export function useRailOpenDirs(): Set<string> {
  const [value, setValue] = useState(openDirs)
  useEffect(() => {
    openDirsSubs.add(setValue)
    return () => {
      openDirsSubs.delete(setValue)
    }
  }, [])
  return value
}

/** 改展开集：update 返回原对象就不广播（各调用方以「无变化返回 old」去重） */
export function updateRailOpenDirs(update: (old: Set<string>) => Set<string>): void {
  const next = update(openDirs)
  if (next === openDirs) return
  openDirs = next
  for (const fn of openDirsSubs) fn(next)
}

let taskLimits: Record<string, number> = {}
const taskLimitSubs = new Set<(v: Record<string, number>) => void>()

/** 每个目录已展示的条数（「加载更多」的进度，跨页保留） */
export function useRailTaskLimits(): Record<string, number> {
  const [value, setValue] = useState(taskLimits)
  useEffect(() => {
    taskLimitSubs.add(setValue)
    return () => {
      taskLimitSubs.delete(setValue)
    }
  }, [])
  return value
}

export function updateRailTaskLimits(update: (old: Record<string, number>) => Record<string, number>): void {
  const next = update(taskLimits)
  if (next === taskLimits) return
  taskLimits = next
  for (const fn of taskLimitSubs) fn(next)
}

/** 手动拖定的目录顺序（归一 key）。与导轨宽度同一类「这台机器看着舒服」的界面偏好，
 *  记 localStorage 不进产品配置 —— 也避开设置页持有整份未保存配置时的互写竞争 */
const ORDER_KEY = 'myclis.rail-dir-order'

let dirOrder: string[] = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem(ORDER_KEY) ?? '[]') as unknown
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
})()
const dirOrderSubs = new Set<(v: string[]) => void>()

/** 手动拖定的目录顺序（跨重启保留） */
export function useRailDirOrder(): string[] {
  const [value, setValue] = useState(dirOrder)
  useEffect(() => {
    dirOrderSubs.add(setValue)
    return () => {
      dirOrderSubs.delete(setValue)
    }
  }, [])
  return value
}

/** 拖动落位：把当前全量顺序固化下来；之后不在表里的目录（新加的）按默认序跟在后面 */
export function setRailDirOrder(keys: string[]): void {
  const next = Array.from(new Set(keys))
  if (next.length === dirOrder.length && next.every((k, i) => k === dirOrder[i])) return
  dirOrder = next
  try {
    localStorage.setItem(ORDER_KEY, JSON.stringify(next))
  } catch {
    // 存不下就只影响本次会话的顺序
  }
  for (const fn of dirOrderSubs) fn(dirOrder)
}

let defaultDirOpened = false

/** 首份配置到达时展开一次启动目录：返回是否首次（已展开过就跳过）。
 *  标记必须放模块级 —— 组件 ref 在整树重挂后归零，会把用户收起的目录再翻开。 */
export function openRailDefaultDir(key: string): boolean {
  if (defaultDirOpened) return false
  defaultDirOpened = true
  if (key) updateRailOpenDirs((old) => (old.has(key) ? old : new Set([...old, key])))
  return true
}

let openTask: (s: SessionSummary) => void = () => {}
let detailTask: (card: HistoryCard) => void = () => {}
/** 目录行「+」点的目录：进新版启动工作台并默认选中它。由 App 注册，跳转与选中也在 App 完成 */
let launchTask: (dir: string) => void = () => {}

/** 任务区的两个出口由 App 注册：进终端由 App 决定开哪个会话，详情也由 App 决定铺在哪 */
export function setRailTaskActions(actions: {
  onOpen: (s: SessionSummary) => void
  onDetail: (card: HistoryCard) => void
}): void {
  openTask = actions.onOpen
  detailTask = actions.onDetail
}

/** 注册目录行「+」的出口：App 切到新版启动工作台并把该目录设为默认选中 */
export function setRailLaunchOpener(fn: (dir: string) => void): void {
  launchTask = fn
}

/** 目录行的 + ：在该目录起新会话（进入新版启动工作台） */
export function openRailLaunch(dir: string): void {
  launchTask(dir)
}

/** 点进行中的任务：打开它的终端并切到对应页卡 */
export function openRailTask(s: SessionSummary): void {
  openTask(s)
}

/** 点历史任务：在主区打开这条会话的详情 */
export function showRailTaskDetail(card: HistoryCard): void {
  detailTask(card)
}
