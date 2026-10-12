import type { CliId } from '../../shared/types'
import { canonWorkDir, sameWorkDir } from '../cli/env'
import { getAdapter } from '../cli/registry'
import type { CliAdapter } from '../cli/types'
import { readHeadLines, sessionHeadOf, sessionIdOfFile, walkSessionFiles } from './sessionFiles'

const TICK_FAST = 2000
const TICK_SLOW = 10_000
const FAST_DURATION = 30_000
/** 单个终端观测的最长周期（4小时），兼顾长期交互与防止挂机数天后误认领 */
const MAX_WATCH_DURATION = 4 * 60 * 60 * 1000
/** 允许 CLI 的时钟/落盘比我们的 startedAt 略早一点 */
const SLACK = 2000

/** 已被认领的 transcript 路径，永久排除 */
const claimed = new Set<string>()

export interface NativeIdWatch {
  stop(): void
}

interface ActiveWatch {
  cli: CliId
  workDir: string
  home: string
  startedAt: number
  onFound: (nativeSessionId: string) => void
  createdAt: number
}

const activeWatches = new Set<ActiveWatch>()
let timer: NodeJS.Timeout | null = null
let pendingDelay = 0

function checkTimer(): void {
  if (activeWatches.size === 0) {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    pendingDelay = 0
    return
  }
  scheduleTick()
}

function scheduleTick(): void {
  if (activeWatches.size === 0) {
    timer = null
    pendingDelay = 0
    return
  }
  const now = Date.now()
  const hasFresh = Array.from(activeWatches).some((w) => now - w.createdAt < FAST_DURATION)
  const delay = hasFresh ? TICK_FAST : TICK_SLOW

  if (timer) {
    // 若当前计划的延迟已经等于或优于目标延迟，无需重排
    if (pendingDelay <= delay) return
    // 若有新加入的 fresh watcher 需由慢档（10s）切回快档（2s），重设定时器
    clearTimeout(timer)
    timer = null
  }

  pendingDelay = delay
  timer = setTimeout(() => {
    timer = null
    pendingDelay = 0
    void scanActive()
      .catch((err: unknown) => console.error('原生会话观测扫描失败', err))
      .finally(() => checkTimer())
  }, delay)
  timer.unref?.()
}

/**
 * 一轮观测扫描。
 * 异步之后不再是「一次 tick 里原子跑完」：必须加闸门，否则上一次还没落完地、下一轮又进来，
 * 两个并发扫描都可能对同一个文件认领（claimed 的判据是「第一个看到且未被认领的」）。
 */
let scanning = false

async function scanActive(): Promise<void> {
  if (scanning) return
  scanning = true
  try {
    await scanActiveOnce()
  } finally {
    scanning = false
  }
}

async function scanActiveOnce(): Promise<void> {
  const now = Date.now()
  for (const w of activeWatches) {
    if (now - w.createdAt > MAX_WATCH_DURATION) {
      activeWatches.delete(w)
    }
  }
  if (activeWatches.size === 0) return
  // 按 adapter 和 home 分组，避免重复遍历目录与重复解析索引
  const groups = new Map<string, { adapter: CliAdapter; home: string; watches: ActiveWatch[] }>()
  for (const w of activeWatches) {
    const adapter = getAdapter(w.cli)
    if (!adapter?.readSessionHead || adapter.sessionIdArgs) continue
    const key = `${w.cli}|${w.home}`
    let g = groups.get(key)
    if (!g) {
      g = { adapter, home: w.home, watches: [] }
      groups.set(key, g)
    }
    g.watches.push(w)
  }

  for (const { adapter, home, watches } of groups.values()) {
    const minStartedAt = Math.min(...watches.map((w) => w.startedAt))
    // 最新生成的文件优先处理，搭配就近时间差配对，杜绝倒置
    const candidates = (await walkSessionFiles(adapter, home, minStartedAt - SLACK))
      .files.filter((f) => !claimed.has(f.file))
      .sort((a, b) => b.mtime - a.mtime)

    if (candidates.length === 0) continue

    const index = adapter.readSessionIndex?.(home)

    for (const candidate of candidates) {
      const id = sessionIdOfFile(adapter, candidate.file)
      if (!id) continue
      // 文件可能还在写，头部读不到 cwd 就本轮先跳过，下一轮再看
      const head = sessionHeadOf(adapter, id, await readHeadLines(candidate.file), index)
      if (!head?.cwd) continue

      const fileTime = head.startedAt ?? candidate.mtime

      // 找出匹配该工作目录且启动时间早于文件产生时间的活跃 watcher
      const matching = watches.filter(
        (w) =>
          activeWatches.has(w) &&
          sameWorkDir(head.cwd, canonWorkDir(w.workDir)) &&
          w.startedAt - SLACK <= fileTime
      )

      if (matching.length === 0) continue

      // 从候选 watcher 中选择与文件产生时间绝对差最小的那个，杜绝并发颠倒
      matching.sort((a, b) => Math.abs(fileTime - a.startedAt) - Math.abs(fileTime - b.startedAt))
      const winner = matching[0]

      claimed.add(candidate.file)
      activeWatches.delete(winner)
      try {
        winner.onFound(id)
      } catch (err) {
        console.error('认领原生会话回调失败', err)
      }
    }
  }
}

/**
 * 观测「哪个 CLI 自己新建了一条会话」，用于 codex / agy 这种没有预分配 session id 的 CLI。
 * 在终端存活期内持续检测（启动前 30s 高频，之后降为低频巡检）。
 */
export function watchNativeSession(o: {
  cli: CliId
  workDir: string
  home: string
  startedAt: number
  onFound: (nativeSessionId: string) => void
}): NativeIdWatch {
  const adapter = getAdapter(o.cli)
  const watch: ActiveWatch = {
    cli: o.cli,
    workDir: o.workDir,
    home: o.home,
    startedAt: o.startedAt,
    onFound: o.onFound,
    createdAt: Date.now()
  }
  if (!adapter?.readSessionHead || adapter.sessionIdArgs) {
    return { stop: () => {} }
  }
  activeWatches.add(watch)
  // 新挂一个就立刻扫一遍：能认领到就不用等下一个 tick
  void scanActive().catch((err: unknown) => console.error('scanActive 执行异常', err))
  checkTimer()

  return {
    stop: () => {
      activeWatches.delete(watch)
      checkTimer()
    }
  }
}
