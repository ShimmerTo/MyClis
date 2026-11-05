import { latestHistoryChildren } from '@shared/children'
import { shellLabel, taskName } from '../display'
import type { TranscriptTab } from './TranscriptModal'
import type {
  AppConfig,
  CliConfig,
  CliId,
  CliStatus,
  DiscoveredSession,
  HistoryChild,
  HistoryRecord,
  SessionSummary,
  TerminalKind
} from '@shared/types'

/** 一条历史会话：本应用启动过的记录、它的子任务，以及从各 CLI 会话目录回填的会话，统一成这一种形状 */
export interface HistoryCard {
  key: string
  cli: CliId
  cwd: string
  /** 同时归属的其它工作目录（子项目）：任务栏里每个目录下都列同一个会话 */
  extraWorkDirs?: string[]
  /** 应用自己的 pty id：SSH 待审批按它归属 */
  ptyId?: string
  nativeSessionId?: string
  startedAt: number
  endedAt?: number
  /** 会话启动时实际使用的模型，回填的 CLI 自有会话读不到就是「默认」 */
  model?: string
  title?: string
  initialQuery?: string
  /** 编排会话下发任务的首行：主 CLI 不接收正文，卡片名称靠它保住任务名 */
  flowTask?: string
  /** 手动改过的会话名称（/myclis-rename），显示时压过 CLI 标题与首问 */
  manualName?: string
  mine: boolean
  record?: HistoryRecord
  child?: HistoryChild
  role?: 'main' | 'child'
  /** 会话跑在 PowerShell 还是 WSL 里；旧记录没记这一项，一律按 PowerShell 处理 */
  shell: TerminalKind
  live: boolean
  dirMissing: boolean
}

export const dirBase = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p

export const sameDir = (a: string, b: string): boolean =>
  a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase()

const TIME_OPTS: Intl.DateTimeFormatOptions = {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
}

export const stampTime = (ts?: number): string =>
  ts ? new Date(ts).toLocaleString('zh-CN', TIME_OPTS) : ''

const fullTime = (ts?: number): string => (ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '')

export const span = (from: number, to?: number): string => `${stampTime(from)} – ${to ? stampTime(to) : '…'}`

/** 卡片上的时间做了短格式，hover 时给完整时间 */
export const metaTitle = (from: number, to?: number): string =>
  `创建 ${fullTime(from)}${to ? `\n结束 ${fullTime(to)}` : ''}`

export function cliLabel(cli: CliId, clis: CliStatus[]): string {
  return clis.find((c) => c.id === cli)?.label ?? cli
}

export function cardLabel(card: HistoryCard, clis: CliStatus[]): string {
  return card.child?.profileLabel ?? card.record?.profileLabel ?? cliLabel(card.cli, clis)
}

/** 列表里显示的那一行：手动改过的名称优先，其次 CLI 自己起的标题，没有就取首条提问，再没有就用目录名兜底 */
export function cardName(card: HistoryCard): string {
  return taskName(card, dirBase(card.cwd)).text
}

/**
 * 把历史记录、回填会话与存活会话合成一张卡片表。
 * 活着的会话以存活快照为准：回填扫描跑得早，标题与模型都不如它新。
 */
export function buildHistoryCards(
  history: HistoryRecord[],
  discovered: DiscoveredSession[],
  sessions: SessionSummary[]
): HistoryCard[] {
  const list: HistoryCard[] = []
  const seenNative = new Set<string>()
  const discoveredByNative = new Map(discovered.map((item) => [`${item.cli}|${item.nativeSessionId}`, item]))
  const runningByNative = new Map(
    sessions.filter((s) => s.nativeSessionId).map((s) => [`${s.cli}|${s.nativeSessionId}`, s])
  )
  const runningById = new Map(sessions.map((s) => [s.id, s]))
  const liveNative = new Set(sessions.map((s) => s.nativeSessionId).filter((x): x is string => !!x))
  for (const record of history) {
    if (record.nativeSessionId) seenNative.add(`${record.cli}|${record.nativeSessionId}`)
    const found = record.nativeSessionId ? discoveredByNative.get(`${record.cli}|${record.nativeSessionId}`) : undefined
    const running = runningById.get(record.sessionId) ??
      (record.nativeSessionId ? runningByNative.get(`${record.cli}|${record.nativeSessionId}`) : undefined)
    const live = !!running || liveNative.has(record.nativeSessionId ?? '')
    list.push({
      key: `h-${record.sessionId}`,
      cli: record.cli,
      cwd: record.workDir,
      extraWorkDirs: running?.extraWorkDirs ?? record.extraWorkDirs,
      ptyId: record.sessionId,
      nativeSessionId: record.nativeSessionId,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      model: running?.model ?? record.model,
      title: running?.title ?? record.title ?? found?.title,
      initialQuery: running?.initialQuery ?? record.initialQuery ?? found?.initialQuery,
      flowTask: running?.flowTask ?? record.flowTask,
      manualName: running?.manualName ?? record.manualName,
      mine: true,
      record,
      role: 'main',
      shell: record.shell ?? 'powershell',
      live,
      dirMissing: record.dirMissing ?? false
    })
    for (const child of latestHistoryChildren(record.children)) {
      if (child.nativeSessionId) seenNative.add(`${child.cli}|${child.nativeSessionId}`)
      const childFound = child.nativeSessionId ? discoveredByNative.get(`${child.cli}|${child.nativeSessionId}`) : undefined
      const childRunning = runningById.get(child.termId) ??
        (child.nativeSessionId ? runningByNative.get(`${child.cli}|${child.nativeSessionId}`) : undefined)
      const childLive = !!childRunning || liveNative.has(child.nativeSessionId ?? '')
      list.push({
        key: `hc-${child.termId}`,
        cli: child.cli,
        cwd: record.workDir,
        ptyId: child.termId,
        nativeSessionId: child.nativeSessionId,
        startedAt: child.startedAt,
        endedAt: child.endedAt,
        model: childRunning?.model ?? child.model,
        title: childRunning?.title ?? child.title ?? childFound?.title,
        initialQuery: childRunning?.initialQuery ?? child.initialQuery ?? childFound?.initialQuery,
        mine: true,
        record,
        child,
        role: 'child',
        // 子终端跟主会话同一个终端环境
        shell: record.shell ?? 'powershell',
        live: childLive,
        dirMissing: record.dirMissing ?? false
      })
    }
  }
  for (const found of discovered) {
    if (seenNative.has(`${found.cli}|${found.nativeSessionId}`)) continue
    const running = runningByNative.get(`${found.cli}|${found.nativeSessionId}`)
    list.push({
      key: `d-${found.cli}-${found.nativeSessionId}`,
      cli: found.cli,
      cwd: found.cwd,
      nativeSessionId: found.nativeSessionId,
      startedAt: found.startedAt,
      model: running?.model,
      title: running?.title ?? found.title,
      initialQuery: found.initialQuery,
      mine: found.mine,
      shell: found.shell ?? 'powershell',
      live: liveNative.has(found.nativeSessionId),
      dirMissing: found.dirMissing
    })
  }
  return list
}

/**
 * 恢复用哪个档案：继续会话时必须以此会话原本的 CLI (card.cli) 启动。
 * 1. 优先使用原本记录的档案（若其存在且 CLI 与 card.cli 一致且已安装）；
 * 2. 否则自动回退到与 card.cli 匹配且已安装的可用档案（优先匹配同模型，其次首个可用项）；
 * 3. 绝不跨 CLI 错配其它不相干的 CLI 档案。
 */
export function targetOf(
  card: HistoryCard,
  cfg: AppConfig,
  clis: CliStatus[]
): CliConfig | undefined {
  const own = card.child?.profileId ?? card.record?.profileId
  const candidateClis = clis.filter((c) => c.id === card.cli && c.installed)
  if (candidateClis.length === 0) return undefined

  // 1. 若原始记录的 profileId 仍存在，且 CLI 严格等于会话原本的 card.cli，优先使用
  if (own !== undefined) {
    const orig = cfg.cliConfigs.find((p) => p.id === own && p.cli === card.cli)
    if (orig) return orig
  }

  // 2. 原始档案不存在或 CLI 不一致时，回退选择同 CLI 的其它已安装档案
  // 优先匹配相同模型的档案，其次取第一个同 CLI 档案
  const sameCliProfiles = cfg.cliConfigs.filter((p) => p.cli === card.cli)
  if (card.model) {
    const sameModel = sameCliProfiles.find((p) => p.model === card.model)
    if (sameModel) return sameModel
  }
  return sameCliProfiles[0]
}

/** 能不能继续、不能的话为什么 */
export function reasonOf(
  card: HistoryCard,
  target: CliConfig | undefined,
  clis: CliStatus[],
  terminal: TerminalKind
): string {
  if (card.role === 'child') return '子任务会话不支持继续'
  if (card.live) return '这条会话还在运行'
  // resume 只能用当前终端起进程：WSL 里的会话拿 PowerShell 起会找不到那条对话
  if (card.shell !== terminal) {
    return `这条会话在 ${shellLabel(card.shell)} 里创建，先把终端切到 ${shellLabel(card.shell)} 才能继续`
  }
  if (!card.nativeSessionId) return '未记录原生 session id'
  if (card.dirMissing) return '工作目录已不存在'
  if (!target) {
    const installed = clis.some((c) => c.id === card.cli && c.installed)
    if (!installed) return `未检测到该会话原本的 CLI (${cliLabel(card.cli, clis)})，无法恢复`
    return `没有找到可用于 ${cliLabel(card.cli, clis)} 的配置档案，请在设置中添加`
  }
  return ''
}

/** 详情面板的页签：主 CLI 一条，每个子 CLI 一条 */
export function tabsOf(card: HistoryCard, clis: CliStatus[]): TranscriptTab[] {
  if (card.child) {
    return [{
      key: card.child.termId,
      label: card.child.profileLabel ?? cliLabel(card.child.cli, clis),
      cli: card.child.cli,
      nativeSessionId: card.child.nativeSessionId,
      cwd: card.cwd,
      shell: card.shell,
      wslDistro: card.record?.wslDistro,
      done: card.child.done
    }]
  }
  const tabs: TranscriptTab[] = [
    {
      key: 'main',
      label: cardLabel(card, clis),
      cli: card.cli,
      nativeSessionId: card.nativeSessionId,
      cwd: card.cwd,
      shell: card.shell,
      wslDistro: card.record?.wslDistro
    }
  ]
  for (const child of latestHistoryChildren(card.record?.children ?? [])) {
    const label = child.profileLabel ?? cliLabel(child.cli, clis)
    tabs.push({
      key: child.termId,
      label: `${child.index ? `${child.index}. ` : ''}${label}`,
      cli: child.cli,
      nativeSessionId: child.nativeSessionId,
      cwd: card.cwd,
      // 子终端与主会话同终端环境
      shell: card.shell,
      wslDistro: card.record?.wslDistro,
      done: child.done
    })
  }
  return tabs
}
