import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  AppConfig,
  CliDetectRequest,
  CliStatus,
  DiscoveredSession,
  DiscoverReq,
  HistoryRecord,
  MobileStatus,
  Note,
  PromptOptimizeJob,
  ScheduledTask,
  SessionSummary,
  ThemeKind,
  ThemePalette,
  UpdateState
} from '@shared/types'

// 模块级缓存：切换页面时直接复用，避免重复 IPC 造成的「加载中…」闪烁
let cfgCache: AppConfig | null = null
let cliCache: CliStatus[] | null = null
const cliSubs = new Set<(clis: CliStatus[]) => void>()

function adoptCliStatuses(statuses: CliStatus[]): void {
  cliCache = statuses
  for (const listener of cliSubs) listener(statuses)
}

export function adoptCliStatus(status: CliStatus): void {
  const existing = cliCache ?? []
  adoptCliStatuses(existing.some((item) => item.id === status.id)
    ? existing.map((item) => item.id === status.id ? status : item)
    : [...existing, status])
}

/**
 * 探测按环境分桶：省略 req 走已保存的配置，设置页换终端/发行版时带未保存的选择探一次，
 * 面板立刻跟随。进行中的请求只有环境相同才复用，否则会把上一个环境的结果当成这次的答案。
 */
let detecting: { key: string; promise: Promise<void> } | null = null
export function refreshCliStatuses(req?: CliDetectRequest): Promise<void> {
  const isForce = req?.force === true
  const key = `${req?.terminal ?? ''}|${req?.wslDistro ?? ''}${isForce ? '|force' : ''}`
  if (!isForce && detecting?.key === key) return detecting.promise
  const promise = window.clichilds
    .cliDetect(req)
    .then(adoptCliStatuses)
    .finally(() => {
      if (detecting?.promise === promise) detecting = null
    })
  detecting = { key, promise }
  return promise
}
/** 存活会话快照缓存：工作台刚挂载时先拿上次快照，不然首帧的空列表会把标签误判成「已退出」 */
let sessionsCache: SessionSummary[] = []
/** 便签缓存：整表推送，切页时直接复用 */
let notesCache: Note[] = []

/** 加载配置 + CLI 检测状态，供启动页与设置页使用 */
export function useSettings() {
  const [cfg, setCfg] = useState<AppConfig | null>(cfgCache)
  const [clis, setClis] = useState<CliStatus[]>(cliCache ?? [])
  const [loadError, setLoadError] = useState<string>('')

  useEffect(() => {
    if (cfgCache && cliCache) return
    let alive = true
    if (!cfgCache) {
      void window.clichilds.configGet().then((c) => {
        if (!alive) return
        cfgCache = c
        setCfg(c)
      }).catch((e: unknown) => alive && setLoadError(String(e)))
    }
    if (!cliCache) {
      void refreshCliStatuses().catch((e: unknown) => alive && setLoadError(String(e)))
    }
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    const fn = (c: AppConfig): void => setCfg(c)
    cfgSubs.add(fn)
    cliSubs.add(setClis)
    const offCli = window.clichilds.onCliStatusChanged((statuses) => {
      adoptCliStatuses(statuses)
    })
    return () => {
      cfgSubs.delete(fn)
      cliSubs.delete(setClis)
      offCli()
    }
  }, [])

  const redetect = useCallback(refreshCliStatuses, [])

  return { cfg, setCfg, clis, redetect, loadError }
}

/** 串行即时写盘，避免连续输入时较旧的 IPC 请求覆盖较新的配置；写盘成功后自动广播最新配置通知各页面与导轨。 */
let saveQueue: Promise<void> = Promise.resolve()
export function saveConfig(cfg: AppConfig): Promise<void> {
  const write = saveQueue.catch(() => undefined).then(async () => {
    const saved = await window.clichilds.configSet(cfg)
    adoptConfig(saved ?? cfg)
  })
  saveQueue = write
  return write
}

export function waitForConfigSaves(): Promise<void> {
  return saveQueue
}

/** 配置缓存更新订阅：主进程侧改了配置并回传新配置时通知各页面 */
const cfgSubs = new Set<(c: AppConfig) => void>()

/** 接受一份「主进程已生效」的配置：只更新缓存并通知，不再回写 IPC */
export function adoptConfig(cfg: AppConfig): void {
  cfgCache = cfg
  for (const fn of cfgSubs) fn(cfg)
}

// StrictMode 下工作台会挂载两次；短暂合并同 (目录, CLI, 恢复目标) 的启动请求，避免重复拉起 pty
let pendingStart: { key: string; promise: Promise<string> } | null = null

export interface StartMainOpts {
  workDir: string
  profileId: string
  /** 要恢复的 CLI 原生 session id；省略 = 新会话 */
  resumeSessionId?: string
  /** 就绪后自动投递的初始提示词（如「用其他 CLI 继续」的交接说明） */
  initialPrompt?: string
  /** 编排任务名：由勾选便签结构化计算，历史列表据此显示真实任务名 */
  flowTask?: string
  noteIds?: string[]
  /** 允许投递不属于主工作目录的便签（便签页跨目录勾选后从启动工作台发起） */
  allowCrossDirNotes?: boolean
  /** 子项目目录：不在其中执行，只把绝对路径写进主 CLI 的提示词 */
  extraWorkDirs?: string[]
  /** CLI 编排流程 id（省略 = 普通会话） */
  flowId?: string
  /** CLI 团队 id（省略 = 普通会话） */
  teamId?: string
  /** 主动新建场景（工作台「+」）：跳过 StrictMode 合并，两个同参会话要各拉一个 pty */
  fresh?: boolean
}

export function startMainSession(opts: StartMainOpts): Promise<string> {
  const { workDir, profileId, resumeSessionId, initialPrompt, flowTask, noteIds, allowCrossDirNotes, extraWorkDirs, flowId, teamId, fresh = false } = opts
  // 子项目组合不同或编排 / 团队不同就是不同的启动请求，不能共用一次拉起
  const key = `${profileId}|${workDir}|${resumeSessionId ?? ''}|${(extraWorkDirs ?? []).join(';')}|${flowId ?? ''}|${teamId ?? ''}|${allowCrossDirNotes ? 'cross' : ''}`
  if (!fresh && pendingStart && pendingStart.key === key) return pendingStart.promise
  const promise = window.clichilds
    .sessionStart({ workDir, profileId, resumeSessionId, initialPrompt, flowTask, noteIds, allowCrossDirNotes, extraWorkDirs, flowId, teamId })
    .then((r) => {
      setTimeout(() => {
        if (pendingStart?.promise === promise) pendingStart = null
      }, 1500)
      return r.sessionId
    })
    .catch((error: unknown) => {
      if (pendingStart?.promise === promise) pendingStart = null
      throw error
    })
  if (!fresh) pendingStart = { key, promise }
  return promise
}

/** 存活 pty 会话快照（启动页任务面板 / 工作台的校验列共用） */
export function useSessions(): SessionSummary[] {
  const [sessions, setSessions] = useState<SessionSummary[]>(sessionsCache)
  useEffect(() => {
    let alive = true
    window.clichilds
      .sessionList()
      .then((list) => {
        sessionsCache = list
        if (alive) setSessions(list)
      })
      .catch(() => undefined)
    const off = window.clichilds.onSessionsChanged((list) => {
      sessionsCache = list
      if (alive) setSessions(list)
    })
    return () => {
      alive = false
      off()
    }
  }, [])
  return sessions
}

/** 跨重启的会话历史；主进程每次变更后整表推送 */
export function useHistory(): HistoryRecord[] {
  const [items, setItems] = useState<HistoryRecord[]>([])
  useEffect(() => {
    let alive = true
    window.clichilds
      .historyList()
      .then((list) => alive && setItems(list))
      .catch(() => undefined)
    const off = window.clichilds.onHistoryChanged((list) => alive && setItems(list))
    return () => {
      alive = false
      off()
    }
  }, [])
  return items
}

/** 便签：主进程每次变更后整表推送，渲染层只读不写 */
export function useNotes(): Note[] {
  const [notes, setNotes] = useState<Note[]>(notesCache)
  useEffect(() => {
    let alive = true
    window.clichilds
      .notesList()
      .then((list) => {
        notesCache = list
        if (alive) setNotes(list)
      })
      .catch(() => undefined)
    const off = window.clichilds.onNotesChanged((list) => {
      notesCache = list
      if (alive) setNotes(list)
    })
    return () => {
      alive = false
      off()
    }
  }, [])
  return notes
}

/** 定时任务整表缓存：菜单导轨与定时任务页共用，切页首帧直接铺上，不闪空列表 */
let scheduleCache: ScheduledTask[] = []
/** 已收到推送的次数：拉取期间主进程推过新表，那份快照就是旧数据，不能当成最新 */
let schedulePushedSeq = 0
/** 共享的在途拉取：导轨与页面同时挂载时只发一次 scheduleList，完成后清空 */
let scheduleLoading: Promise<ScheduledTask[]> | null = null

function fetchScheduledTasks(): Promise<ScheduledTask[]> {
  if (scheduleLoading) return scheduleLoading
  const pushedBefore = schedulePushedSeq
  const promise = window.clichilds
    .scheduleList()
    .then((list) => {
      if (schedulePushedSeq === pushedBefore) scheduleCache = list
      return scheduleCache
    })
    .finally(() => {
      if (scheduleLoading === promise) scheduleLoading = null
    })
  scheduleLoading = promise
  return promise
}

/**
 * 定时任务整表：主进程每次变更后整表推送，渲染层只读不写。
 * 必须先订阅再拉取——拉取结果返回前若已收到推送，就以推送为准，忽略这份可能过期的快照。
 */
export function useScheduledTasks(onError?: (error: unknown) => void): ScheduledTask[] {
  const [tasks, setTasks] = useState<ScheduledTask[]>(scheduleCache)
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  useEffect(() => {
    let alive = true
    let pushed = false
    const off = window.clichilds.onScheduleChanged((list) => {
      pushed = true
      schedulePushedSeq += 1
      scheduleCache = list
      if (alive) setTasks(list)
    })
    void fetchScheduledTasks()
      .then((list) => {
        if (alive && !pushed) setTasks(list)
      })
      .catch((error: unknown) => onErrorRef.current?.(error))
    return () => {
      alive = false
      off()
    }
  }, [])
  return tasks
}

/** 更新状态缓存：设置页与侧栏红点共用，避免各自拉一次 */
let updateCache: UpdateState | null = null

/** 自动更新状态：主进程检测/下载/安装完成后推送 */
export function useUpdateState(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(updateCache)
  useEffect(() => {
    let alive = true
    const adopt = (next: UpdateState): void => {
      updateCache = next
      if (alive) setState(next)
    }
    window.clichilds.updateState().then(adopt).catch(() => undefined)
    const off = window.clichilds.onUpdateChanged(adopt)
    return () => {
      alive = false
      off()
    }
  }, [])
  return state
}

/** 有没有没看过的新版本：红点只认没标记过且还没装上的版本 */
export function hasUnseenUpdate(state: UpdateState | null): boolean {
  if (!state?.latest) return false
  if (!state.packaged) return false
  if (state.phase === 'ready' || state.phase === 'downloading') return false
  return state.latest.version !== state.config.lastDismissedVersion
}

/** 手机端服务状态缓存：首屏主动拉取 + 状态推送共用，避免只靠推送丢首屏红点 */
let mobileStatusCache: MobileStatus | null = null

/** 手机端服务状态（端口占用失败 / 恢复）：「更多」菜单红点用 */
export function useMobileStatus(): MobileStatus | null {
  const [state, setState] = useState<MobileStatus | null>(mobileStatusCache)
  useEffect(() => {
    let alive = true
    const adopt = (next: MobileStatus): void => {
      mobileStatusCache = next
      if (alive) setState(next)
    }
    window.clichilds.mobileInfo().then((info) => adopt({ ok: info.ok, error: info.error })).catch(() => undefined)
    const off = window.clichilds.onMobileStatusChanged(adopt)
    return () => {
      alive = false
      off()
    }
  }, [])
  return state
}

/** 手机端服务是否启动失败：只有明确失败原因才亮红点，用户主动关闭服务不算异常 */
export function hasMobileError(state: MobileStatus | null): boolean {
  return Boolean(state && !state.ok && state.error)
}

/**
 * 回填各 CLI 自己的会话。
 *
 * 每次进入都要扫一遍各 CLI 的会话目录再逐个读文件头，几十毫秒到几秒不等，
 * 而且是在主进程里同步跑的 —— 每次回到主页（右侧栏 remount）都扫一次，会把整段界面按住。
 * 所以整表按请求参数缓存：同一份请求在进程内只扫一次，之后直接复用，只有点刷新才重扫。
 */
let discoveredCache: { key: string; sessions: DiscoveredSession[] } | null = null

export function useDiscovered(req: DiscoverReq): {
  sessions: DiscoveredSession[]
  loading: boolean
  refresh: () => void
} {
  const key = JSON.stringify(req)
  const hit = discoveredCache?.key === key ? discoveredCache.sessions : null
  const [sessions, setSessions] = useState<DiscoveredSession[]>(hit ?? [])
  const [loading, setLoading] = useState(!hit)
  const load = useCallback(() => {
    setLoading(true)
    window.clichilds
      .sessionDiscover(JSON.parse(key) as DiscoverReq)
      .then((list) => {
        discoveredCache = { key, sessions: list }
        setSessions(list)
      })
      .catch(() => setSessions([]))
      .finally(() => setLoading(false))
  }, [key])
  useEffect(() => {
    // 命中缓存就直接铺上：既省掉一次 IPC 往返，列表也不会先空一下再冒出来
    if (hit) return
    load()
  }, [load, hit])
  return { sessions, loading, refresh: load }
}

/** 把皮肤与品牌色一起写到 <html>：两者正交，切换任一项都即时生效 */
export function applyTheme(theme: ThemeKind, palette: ThemePalette): void {
  const root = document.documentElement
  root.dataset.theme = theme
  root.dataset.palette = palette
  syncTitleBarTheme()
}

/**
 * 把当前皮肤的标题栏配色推给主进程：窗口右侧的原生按钮区（Window Controls Overlay）
 * 需要与自绘标题栏底色一致，否则会出现一条色差。颜色直接读 CSS 变量，避免多处维护。
 */
function syncTitleBarTheme(): void {
  try {
    const cs = getComputedStyle(document.documentElement)
    const color = cs.getPropertyValue('--bg-panel').trim()
    const symbolColor = cs.getPropertyValue('--text-dim').trim() || color
    if (!color) return
    window.clichilds.setTitleBarTheme({ color, symbolColor })
  } catch {
    // 旧窗口没有 WCO：忽略
  }
}

/** 已安装的 CLI 列表 */
export function installedClis(clis: CliStatus[]): CliStatus[] {
  return clis.filter((c) => c.installed)
}

/** 全局长期记忆未总结会话计数缓存与订阅 */
let globalPendingMemoryCountCache = 0
const pendingMemoryCountSubs = new Set<(count: number) => void>()

export function refreshGlobalPendingMemoryCount(): Promise<number> {
  return window.clichilds
    .memoryGetGlobalPendingCount()
    .then((count) => {
      globalPendingMemoryCountCache = count
      for (const listener of pendingMemoryCountSubs) listener(count)
      for (const listener of dirPendingCountSubs) listener()
      return count
    })
    .catch(() => globalPendingMemoryCountCache)
}

export function useGlobalPendingMemoryCount(): number {
  const [count, setCount] = useState<number>(globalPendingMemoryCountCache)
  useEffect(() => {
    pendingMemoryCountSubs.add(setCount)
    void refreshGlobalPendingMemoryCount()
    return () => {
      pendingMemoryCountSubs.delete(setCount)
    }
  }, [])
  return count
}

/** 按工作目录长期记忆未总结会话计数缓存与订阅 */
const dirPendingMemoryCountCache = new Map<string, number>()
const dirPendingCountSubs = new Set<() => void>()

export function refreshDirPendingMemoryCount(workDir?: string): Promise<number> {
  if (!workDir) return Promise.resolve(0)
  const normKey = workDir.replace(/\\/g, '/').toLowerCase()
  return window.clichilds
    .memoryGetDirPendingCount(workDir)
    .then((count) => {
      dirPendingMemoryCountCache.set(normKey, count)
      for (const listener of dirPendingCountSubs) listener()
      return count
    })
    .catch(() => dirPendingMemoryCountCache.get(normKey) ?? 0)
}

/** 供导轨与各工作台按当前工作目录感知未总结会话数 */
export function useDirPendingMemoryCount(workDir?: string): number {
  const normKey = workDir ? workDir.replace(/\\/g, '/').toLowerCase() : ''
  const [count, setCount] = useState<number>(() => (normKey ? (dirPendingMemoryCountCache.get(normKey) ?? 0) : 0))

  useEffect(() => {
    if (!workDir) {
      setCount(0)
      return
    }
    const update = (): void => {
      setCount(dirPendingMemoryCountCache.get(normKey) ?? 0)
    }
    dirPendingCountSubs.add(update)
    void refreshDirPendingMemoryCount(workDir)
    return () => {
      dirPendingCountSubs.delete(update)
    }
  }, [workDir, normKey])

  return count
}

/** 长期记忆待确认候选数量缓存与订阅：按归一化工作目录分桶，消除跨项目串扰 */
const pendingCandidateCountCache = new Map<string, number>()
const pendingCandidateCountSubs = new Set<() => void>()

export function refreshPendingCandidateCount(workDir?: string): Promise<number> {
  const normKey = workDir ? workDir.replace(/\\/g, '/').toLowerCase() : ''
  return window.clichilds
    .memoryGetPendingCandidatesCount(workDir)
    .then((count) => {
      pendingCandidateCountCache.set(normKey, count)
      for (const listener of pendingCandidateCountSubs) listener()
      return count
    })
    .catch(() => pendingCandidateCountCache.get(normKey) ?? 0)
}

export function usePendingCandidateCount(workDir?: string): number {
  const normKey = workDir ? workDir.replace(/\\/g, '/').toLowerCase() : ''
  const [count, setCount] = useState<number>(() => (pendingCandidateCountCache.get(normKey) ?? 0))

  useEffect(() => {
    const update = (): void => {
      setCount(pendingCandidateCountCache.get(normKey) ?? 0)
    }
    pendingCandidateCountSubs.add(update)
    void refreshPendingCandidateCount(workDir)
    return () => {
      pendingCandidateCountSubs.delete(update)
    }
  }, [workDir, normKey])

  return count
}

/** 知识库待确认格式优化任务数量缓存与订阅 */
let promptOptimizeReadyCountCache = 0
const promptOptimizeReadyCountSubs = new Set<(count: number) => void>()
let promptOptimizeSubscribed = false

function countReadyJobs(jobs: PromptOptimizeJob[]): number {
  return jobs.filter((job) => job.status === 'ready').length
}

export function refreshPromptOptimizeReadyCount(): Promise<number> {
  return window.clichilds
    .promptOptimizeList()
    .then((jobs) => {
      const count = countReadyJobs(jobs)
      promptOptimizeReadyCountCache = count
      for (const listener of promptOptimizeReadyCountSubs) listener(count)
      return count
    })
    .catch(() => promptOptimizeReadyCountCache)
}

export function usePromptOptimizeReadyCount(): number {
  const [count, setCount] = useState<number>(promptOptimizeReadyCountCache)

  useEffect(() => {
    promptOptimizeReadyCountSubs.add(setCount)
    if (!promptOptimizeSubscribed) {
      promptOptimizeSubscribed = true
      window.clichilds.onPromptOptimizeChanged((jobs) => {
        const next = countReadyJobs(jobs)
        promptOptimizeReadyCountCache = next
        for (const listener of promptOptimizeReadyCountSubs) listener(next)
      })
    }
    void refreshPromptOptimizeReadyCount()
    return () => {
      promptOptimizeReadyCountSubs.delete(setCount)
    }
  }, [])

  return count
}



