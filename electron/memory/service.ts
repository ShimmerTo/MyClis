// 长期记忆读写与跨会话管理服务
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'fs'
import { basename, join } from 'path'
import type {
  AppConfig,
  MemoryCandidate,
  MemoryCandidateKind,
  MemoryEntry,
  MemoryEntryInput,
  MemoryEntryKind,
  MemoryEntryReplaceResult,
  MemoryEntrySaveResult,
  MemoryFeedbackSource,
  MemoryFeedbackUsage,
  MemoryOverview,
  MemoryScope,
  MemorySearchResult,
  MemorySearchHit,
  MemoryTaskArchiveInfo,
  SessionMemoryRecord,
  SessionMemoryStatus,
  TerminalKind
} from '../../shared/types'
import { taskName } from '../../shared/sessionTitle'
import { writeFileAtomic } from './atomic'
import { addCandidate, findCandidate, listCandidates, updateCandidate, USER_PROFILE_CATEGORIES } from './candidates'
import { searchMemoryFts } from './index'
import { RULE_SOFT_MAX, SNAPSHOT_MAX_CHARS, USER_SOFT_MAX, WARN_PROJECT_CHARS } from './limits'
import { buildMemorySnapshot } from './snapshot'
import {
  ensureMemoryFiles,
  getProjectFolderSlug,
  resolveGlobalMemoryDir,
  resolveProjectMemoryDir,
  resolveProjectMemoryRootDir
} from './paths'
import {
  deleteMemoryEntry,
  ensureMemoryStore,
  exportMemoryMirror,
  findEntryRecord,
  legacyEntriesFromFiles,
  listMemoryEntries,
  recordMemoryUsage,
  renderEntriesMarkdown,
  replaceMemoryEntries,
  upsertMemoryEntry
} from './store'
import type { SessionRegistryFile, TaskSummary } from './types'

/** 读取文件安全文本（不存在或读取出错返回空字符串） */
function readSafe(filePath: string): string {
  try {
    if (!existsSync(filePath)) return ''
    return readFileSync(filePath, 'utf-8')
  } catch {
    return ''
  }
}

/** 读取会话注册表 */
function readRegistry(sessionsDir: string): SessionRegistryFile {
  const file = join(sessionsDir, 'registry.json')
  try {
    if (!existsSync(file)) return { sessions: {} }
    const raw = readFileSync(file, 'utf-8')
    const parsed = JSON.parse(raw) as { sessions?: unknown }
    return {
      sessions: (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object')
        ? (parsed.sessions as Record<string, any>)
        : {}
    }
  } catch {
    return { sessions: {} }
  }
}

/** 写入会话注册表（原子写，避免并发写入留下半截 JSON） */
function writeRegistry(sessionsDir: string, reg: SessionRegistryFile): void {
  const file = join(sessionsDir, 'registry.json')
  writeFileAtomic(file, JSON.stringify(reg, null, 2))
}

/** 记忆文件占用统计：只用于页面展示与告警，不参与写入是否成功的判断 */
function usageOf(
  projectText: string,
  userText: string,
  snapshotChars: number,
  snapshotUserChars: number,
  snapshotTruncated: boolean
) {
  return {
    projectChars: Array.from(projectText).length,
    userChars: Array.from(userText).length,
    warnUser: USER_SOFT_MAX,
    ruleSoftMax: RULE_SOFT_MAX,
    warnProject: WARN_PROJECT_CHARS,
    snapshotMax: SNAPSHOT_MAX_CHARS,
    snapshotChars,
    snapshotGlobalChars: snapshotUserChars,
    snapshotTruncated
  }
}

/**
 * 清洗并合并注册表中的重复会话记录，确保同会话仅保留一条主记录，且终态（summarized/skipped）严格生效
 */
function cleanAndNormalizeRegistry(
  reg: SessionRegistryFile,
  historyRecords?: Array<{
    sessionId: string
    nativeSessionId?: string
    cli?: string
    title?: string
    manualName?: string
    initialQuery?: string
    workDir?: string
  }>,
  workDirKey?: string
): boolean {
  let changed = false
  if (!reg.sessions || typeof reg.sessions !== 'object') {
    reg.sessions = {}
    return true
  }

  // 构建历史关联映射：任一标识 (sessionId / nativeSessionId) -> canonicalId
  const aliasToCanonical = new Map<string, string>()
  const canonicalToHist = new Map<string, {
    sessionId: string
    nativeSessionId?: string
    cli?: string
    title?: string
  }>()

  if (historyRecords) {
    for (const h of historyRecords) {
      if (workDirKey && h.workDir && h.workDir.replace(/\\/g, '/').toLowerCase() !== workDirKey) {
        continue
      }
      const canonical = h.nativeSessionId || h.sessionId
      if (h.sessionId) aliasToCanonical.set(h.sessionId, canonical)
      if (h.nativeSessionId) aliasToCanonical.set(h.nativeSessionId, canonical)
      if (!canonicalToHist.has(canonical)) {
        canonicalToHist.set(canonical, {
          sessionId: h.sessionId,
          nativeSessionId: h.nativeSessionId,
          cli: h.cli,
          // 与会话导轨同一口径：手动名 > CLI 标题 > 首问首行，并去掉注入块
          title: taskName(h, '').text
        })
      }
    }
  }

  // 将 reg.sessions 中的所有条目按 canonical 归组
  const groups = new Map<string, { keys: string[]; items: any[] }>()
  for (const [key, item] of Object.entries(reg.sessions)) {
    if (!item || typeof item !== 'object') {
      delete reg.sessions[key]
      changed = true
      continue
    }

    // 寻找规范 ID
    let canonical = aliasToCanonical.get(key)
    if (!canonical && item.id) canonical = aliasToCanonical.get(item.id)
    if (!canonical && item.nativeSessionId) canonical = aliasToCanonical.get(item.nativeSessionId)
    if (!canonical) canonical = item.nativeSessionId || item.id || key

    const group = groups.get(canonical) || { keys: [], items: [] }
    group.keys.push(key)
    group.items.push(item)
    groups.set(canonical, group)
  }

  // 针对存在多个 key 或 key 不是 canonical 的组进行清洗合并
  for (const [canonical, group] of groups.entries()) {
    const hist = canonicalToHist.get(canonical)
    const primaryKey = canonical

    // 判定合并后的终态：只要任意记录已总结/跳过，终态即生效
    let mergedStatus: SessionMemoryStatus = 'pending'
    if (group.items.some((i) => i.status === 'summarized')) {
      mergedStatus = 'summarized'
    } else if (group.items.some((i) => i.status === 'skipped')) {
      mergedStatus = 'skipped'
    }

    let earliestStart = ''
    let latestEnd: string | undefined = undefined
    let title = hist?.title || ''
    let cli = hist?.cli || ''
    let nativeSessionId = hist?.nativeSessionId || ''
    let summaryFile: string | undefined = undefined
    let transcriptFile: string | undefined = undefined

    for (const item of group.items) {
      if (item.started_at) {
        if (!earliestStart || new Date(item.started_at).getTime() < new Date(earliestStart).getTime()) {
          earliestStart = item.started_at
        }
      }
      if (item.ended_at) {
        if (!latestEnd || new Date(item.ended_at).getTime() > new Date(latestEnd).getTime()) {
          latestEnd = item.ended_at
        }
      }
      if (!title && item.title) title = taskName({ title: item.title }, '').text
      if (!cli && item.cli) cli = item.cli
      if (!nativeSessionId && item.nativeSessionId) nativeSessionId = item.nativeSessionId
      if (!summaryFile && item.summary_file) summaryFile = item.summary_file
      if (!transcriptFile && item.transcriptFile) transcriptFile = item.transcriptFile
    }

    // 若存在多个 key，或者键名非规范主键，清除非法旧键
    const needCleanup = group.keys.length > 1 || group.keys[0] !== primaryKey
    if (needCleanup) {
      for (const k of group.keys) {
        delete reg.sessions[k]
      }
      changed = true
    }

    const mergedItem = {
      id: primaryKey,
      started_at: earliestStart || new Date().toISOString(),
      ended_at: latestEnd,
      status: mergedStatus,
      title: title || primaryKey,
      cli: cli || undefined,
      nativeSessionId: nativeSessionId || primaryKey,
      summary_file: summaryFile,
      transcriptFile
    }

    const existingCurrent = reg.sessions[primaryKey]
    if (!existingCurrent || JSON.stringify(existingCurrent) !== JSON.stringify(mergedItem)) {
      reg.sessions[primaryKey] = mergedItem
      changed = true
    }
  }

  return changed
}

/** 获取生效的长期记忆概览数据，供设置页与状态栏展示 */
export async function getMemoryOverview(
  cfg: AppConfig,
  currentWorkDir?: string,
  historyRecords?: Array<{
    sessionId: string
    nativeSessionId?: string
    workDir: string
    startedAt: number
    endedAt?: number
    title?: string
    initialQuery?: string
    manualName?: string
    cli?: string
    isMemorySummary?: boolean
    /** 编排会话的编排 id，详情页据此回放运行画布 */
    flowId?: string
    /** 编排运行态归属的 workspace session id，用于定位归档目录 */
    workspaceSessionId?: string
    /** 会话跑在哪种终端；读 transcript 时按它解析家目录 */
    shell?: TerminalKind
    /** 会话所在 WSL 发行版 */
    wslDistro?: string
  }>,
  locateTranscript?: (cli: string, nativeSessionId: string) => Promise<string | undefined>
): Promise<MemoryOverview> {
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectRootDir = resolveProjectMemoryRootDir(cfg)
  const workDir = currentWorkDir || cfg.workDirs[0] || ''
  const projectDir = workDir ? resolveProjectMemoryDir(cfg, workDir) : ''

  // 确保基础目录与引导文件初始化
  ensureMemoryFiles(globalDir, projectDir || undefined, workDir)

  // 若传入了历史会话记录，先清洗再增量补全
  if (projectDir) {
    const sessionsDir = join(projectDir, 'sessions')
    const reg = readRegistry(sessionsDir)
    const targetKey = workDir.replace(/\\/g, '/').toLowerCase()

    // 1. 先对现有注册表执行清洗与去重合并，消解分裂脏数据
    let touched = cleanAndNormalizeRegistry(reg, historyRecords, targetKey)

    // 2. 若传入了历史会话记录，自动补全尚未登记过的会话（严格遵循：拿到原生 ID 才初始化为未总结）
    if (historyRecords) {
      for (const rec of historyRecords) {
        if (rec.workDir.replace(/\\/g, '/').toLowerCase() === targetKey) {
          // AI 总结会话自动不记录为待总结
          if (rec.isMemorySummary) continue
          // 仅当拿到原生 ID 时才初始化为未总结
          if (!rec.nativeSessionId) continue
          const canonical = rec.nativeSessionId
          // 全面检查：无论 key 是 canonical、rec.sessionId 还是 rec.nativeSessionId，或内部字段匹配
          const foundKey = Object.keys(reg.sessions).find((k) => {
            if (k === canonical || k === rec.sessionId || (rec.nativeSessionId && k === rec.nativeSessionId)) return true
            const item = reg.sessions[k]
            if (item?.id === rec.sessionId || (rec.nativeSessionId && item?.id === rec.nativeSessionId)) return true
            if (rec.nativeSessionId && item?.nativeSessionId === rec.nativeSessionId) return true
            return false
          })

          if (!foundKey) {
            reg.sessions[canonical] = {
              id: canonical,
              started_at: new Date(rec.startedAt).toISOString(),
              ended_at: rec.endedAt ? new Date(rec.endedAt).toISOString() : undefined,
              status: 'pending',
              title: rec.manualName || rec.title || rec.initialQuery || canonical,
              cli: rec.cli,
              nativeSessionId: rec.nativeSessionId
            }
            touched = true
          } else {
            // 已存在该会话记录，绝不重置 status！仅补充缺少的辅助字段
            const existing = reg.sessions[foundKey]
            if (existing) {
              if (!existing.cli && rec.cli) {
                existing.cli = rec.cli
                touched = true
              }
              if (!existing.nativeSessionId && rec.nativeSessionId) {
                existing.nativeSessionId = rec.nativeSessionId
                touched = true
              }
              if (!existing.title && (rec.manualName || rec.title || rec.initialQuery)) {
                existing.title = rec.manualName || rec.title || rec.initialQuery
                touched = true
              }
            }
          }
        }
      }
    }

    if (touched) {
      writeRegistry(sessionsDir, reg)
    }
  }

  // 库不可用时退回镜像文件解析：页面不能因为原生模块缺失就整块空白
  const storeReady = ensureMemoryStore(globalDir, projectDir || undefined, workDir || undefined)
  const entries = (storeReady ? listMemoryEntries(globalDir, workDir) : undefined)
    ?? legacyEntriesFromFiles(globalDir, projectDir, workDir)
  const projectEntries = entries.filter((entry) => entry.scope === 'project' && entry.kind === 'pitfall')
  const userEntries = entries.filter((entry) => entry.scope === 'global' && entry.kind === 'user')
  const tasksIndex = projectDir ? readSafe(join(projectDir, 'tasks', 'INDEX.md')) : ''
  const taskCount = projectDir ? listTaskArchiveFiles(projectDir).length : 0
  // 复用本次已读到的条目构造快照，避免为了统计再查一遍库
  const snapshot = workDir ? buildMemorySnapshot(cfg, workDir, 'full', entries) : { chars: 0, truncated: false }
  // agy 的 rules 文件只承载画像，页面需要分别给出两个口径，否则用户看到的数字和实际注入对不上
  const userSnapshot = workDir ? buildMemorySnapshot(cfg, workDir, 'user', entries) : { chars: 0 }

  // 收集当前项目的未总结会话（status === 'pending'）、已总结会话（status === 'summarized'）和已跳过会话（status === 'skipped'），并按会话主标识做唯一性去重
  const pendingSessions: SessionMemoryRecord[] = []
  const summarizedSessions: SessionMemoryRecord[] = []
  const skippedSessions: SessionMemoryRecord[] = []
  if (projectDir) {
    const reg = readRegistry(join(projectDir, 'sessions'))
    const seenPendingKeys = new Set<string>()
    const seenSummarizedKeys = new Set<string>()
    const seenSkippedKeys = new Set<string>()

    for (const [id, item] of Object.entries(reg.sessions)) {
      if (!item) continue
      const hist = historyRecords?.find((r) =>
        r.sessionId === id ||
        r.nativeSessionId === id ||
        (item.nativeSessionId && r.nativeSessionId === item.nativeSessionId) ||
        r.sessionId === item.id
      )
      // AI 总结会话自动不展示在会话列表中
      if (hist?.isMemorySummary) continue
      const cli = item.cli || hist?.cli
      const nativeSessionId = item.nativeSessionId || hist?.nativeSessionId || id
      const uniqueKey = hist?.sessionId || nativeSessionId || id

      const transcriptFile = item.transcriptFile
      const record: SessionMemoryRecord = {
        id,
        workDir,
        startedAt: item.started_at || new Date().toISOString(),
        endedAt: item.ended_at,
        status: item.status,
        baseCommit: item.base_commit,
        filesChangedCount: item.files_changed_count,
        summaryFile: item.summary_file || undefined,
        // 注册表 title 会被 CLI 标题覆盖：展示时以历史记录重新解析，手动名与 CLI 标题优先于旧片段
        title: hist ? taskName(hist, item.title || id).text : item.title || id,
        cli,
        nativeSessionId,
        // 编排会话的详情走运行画布：带上 flowId 与归档定位 id，读不到时才退回正文
        flowId: hist?.flowId,
        workspaceSessionId: hist ? (hist.workspaceSessionId ?? hist.sessionId) : undefined,
        transcriptFile,
        shell: hist?.shell,
        wslDistro: hist?.wslDistro
      }

      if (item.status === 'pending') {
        if (!seenPendingKeys.has(uniqueKey)) {
          seenPendingKeys.add(uniqueKey)
          pendingSessions.push(record)
        }
      } else if (item.status === 'summarized') {
        if (!seenSummarizedKeys.has(uniqueKey)) {
          seenSummarizedKeys.add(uniqueKey)
          summarizedSessions.push(record)
        }
      } else if (item.status === 'skipped') {
        if (!seenSkippedKeys.has(uniqueKey)) {
          seenSkippedKeys.add(uniqueKey)
          skippedSessions.push(record)
        }
      }
    }
    // 未总结按时间升序排列（最早创建的排在前面）
    pendingSessions.sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime())
    // 已总结按时间降序排列（最新总结的排在前面）
    summarizedSessions.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
    // 已跳过按时间降序排列（最新跳过的排在前面）
    skippedSessions.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
  }

  return {
    enabled: cfg.memory?.enabled === true,
    storeReady,
    globalDir,
    projectRootDir,
    currentProjectMemoryDir: projectDir,
    projectEntries,
    userEntries,
    tasksIndex,
    taskCount,
    candidates: getMemoryCandidates(cfg, workDir),
    usage: usageOf(
      flatText(projectEntries),
      flatText(userEntries),
      snapshot.chars,
      userSnapshot.chars,
      snapshot.truncated
    ),
    pendingSessions,
    summarizedSessions,
    skippedSessions
  }
}

/** 页面占用统计用的纯条目文本：不含 Markdown 标题，避免空库也算出几十字 */
function flatText(entries: MemoryEntry[]): string {
  return entries.map((entry) => `- ${entry.content}`).join('\n')
}

/** 获取单个工作目录下的未总结会话数 */
export function getDirPendingMemoryCount(
  cfg: AppConfig,
  workDir: string,
  historyRecords?: Array<{
    sessionId: string
    nativeSessionId?: string
    workDir: string
    startedAt: number
    endedAt?: number
    title?: string
    cli?: string
    isMemorySummary?: boolean
  }>
): number {
  if (!workDir) return 0
  const projectDir = resolveProjectMemoryDir(cfg, workDir)
  if (!projectDir) return 0
  const sessionsDir = join(projectDir, 'sessions')
  const reg = readRegistry(sessionsDir)
  const targetKey = workDir.replace(/\\/g, '/').toLowerCase()

  let count = 0
  const seenKeys = new Set<string>()
  for (const [id, item] of Object.entries(reg.sessions)) {
    if (item && item.status === 'pending') {
      const hist = historyRecords?.find((r) =>
        r.sessionId === id ||
        r.nativeSessionId === id ||
        (item.nativeSessionId && r.nativeSessionId === item.nativeSessionId) ||
        r.sessionId === item.id
      )
      if (hist?.isMemorySummary) continue
      const canonical = item.nativeSessionId || hist?.nativeSessionId || id
      const uniqueKey = hist?.sessionId || canonical
      if (!seenKeys.has(uniqueKey)) {
        seenKeys.add(uniqueKey)
        count++
      }
    }
  }

  if (historyRecords) {
    for (const rec of historyRecords) {
      if (rec.isMemorySummary) continue
      if (rec.workDir.replace(/\\/g, '/').toLowerCase() === targetKey && rec.nativeSessionId) {
        const canonical = rec.nativeSessionId
        const inReg = Object.keys(reg.sessions).some((k) => {
          if (k === canonical || k === rec.sessionId) return true
          const item = reg.sessions[k]
          return item?.id === rec.sessionId || item?.nativeSessionId === canonical
        })
        if (!inReg) {
          const uniqueKey = rec.sessionId || canonical
          if (!seenKeys.has(uniqueKey)) {
            seenKeys.add(uniqueKey)
            count++
          }
        }
      }
    }
  }
  return count
}

/** 获取全部已配置工作目录下的未总结会话总数（轻量高效） */
export function getGlobalPendingMemoryCount(
  cfg: AppConfig,
  historyRecords?: Array<{
    sessionId: string
    nativeSessionId?: string
    workDir: string
    startedAt: number
    endedAt?: number
    title?: string
    cli?: string
    isMemorySummary?: boolean
  }>
): number {
  if (!cfg.workDirs || cfg.workDirs.length === 0) return 0

  let total = 0
  for (const workDir of cfg.workDirs) {
    total += getDirPendingMemoryCount(cfg, workDir, historyRecords)
  }
  return total
}


/** 获取提供给 Agent 的热记忆上下文（用户画像、项目防错铁律以及近期任务索引） */
export function getMemoryContext(cfg: AppConfig, workDir: string): {
  ok: boolean
  userProfile: string
  projectPitfalls: string
  tasksIndex: string
  /** 结构化条目：AI 可按 id 引用、编辑或删除 */
  entries: MemoryEntry[]
  globalDir: string
  projectDir: string
} {
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = resolveProjectMemoryDir(cfg, workDir)
  ensureMemoryFiles(globalDir, projectDir, workDir)
  const ready = ensureMemoryStore(globalDir, projectDir, workDir)
  const entries = (ready ? listMemoryEntries(globalDir, workDir) : undefined)
    ?? legacyEntriesFromFiles(globalDir, projectDir, workDir)
  const projectEntries = entries.filter((entry) => entry.scope === 'project' && entry.kind === 'pitfall')
  const userEntries = entries.filter((entry) => entry.scope === 'global' && entry.kind === 'user')

  return {
    ok: true,
    // 快照被截断时，画像只能通过这个端点补看，不能漏
    userProfile: renderEntriesMarkdown(userEntries, 'user'),
    projectPitfalls: renderEntriesMarkdown(projectEntries, 'pitfall'),
    tasksIndex: readSafe(join(projectDir, 'tasks', 'INDEX.md')),
    entries,
    globalDir,
    projectDir
  }
}

/** 按条件列出条目（全局 + 当前项目），供页面与 bridge 读取 */
export function listEntries(
  cfg: AppConfig,
  workDir: string,
  filter?: { scope?: MemoryScope; kind?: MemoryEntryKind }
): MemoryEntry[] {
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = workDir ? resolveProjectMemoryDir(cfg, workDir) : ''
  ensureMemoryFiles(globalDir, projectDir || undefined, workDir || undefined)
  const ready = ensureMemoryStore(globalDir, projectDir || undefined, workDir || undefined)
  const entries = (ready ? listMemoryEntries(globalDir, workDir, filter) : undefined)
    ?? legacyEntriesFromFiles(globalDir, projectDir, workDir)
  if (!filter?.scope && !filter?.kind) return entries
  return entries.filter(
    (entry) =>
      (!filter.scope || entry.scope === filter.scope) && (!filter.kind || entry.kind === filter.kind)
  )
}

/** 单次检索最多返回的条数：它是 AI 的上下文成本，不是索引能力问题 */
const SEARCH_LIMIT = 10
/** 单条命中片段的最大字符数：独立于单条规则长度，避免缩短规则上限后检索片段看不到完整规则 */
const SEARCH_SNIPPET_CHARS = 300

/** 按字符边界截断，避免把中文以外的代理对切成半个字符 */
function clipChars(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`
}

/**
 * 取命中位置所在行作为片段；若上一行是 Markdown 标题则一并带上。
 * 旧实现返回文件前 300 字，任务归档的正文在中下部，命中后 AI 仍然看不到关键信息，还得再读一次文件。
 */
function snippetAt(content: string, index: number): string {
  const lineStart = content.lastIndexOf('\n', index) + 1
  let lineEnd = content.indexOf('\n', index)
  if (lineEnd < 0) lineEnd = content.length

  // 命中行往往只是「- 解决办法：」，再向后带两行才能看到实际内容；
  // 仍受片段长度上限约束，不会把整篇归档塞回上下文。
  for (let i = 0; i < 2; i += 1) {
    const next = content.indexOf('\n', lineEnd + 1)
    if (next < 0) {
      lineEnd = content.length
      break
    }
    lineEnd = next
  }

  let heading = ''
  if (lineStart > 1) {
    const prevEnd = lineStart - 1
    const prevStart = content.lastIndexOf('\n', prevEnd - 1) + 1
    const prev = content.slice(prevStart, prevEnd).trim()
    if (prev.startsWith('#')) heading = prev
  }

  const body = content.slice(lineStart, lineEnd).trim().replace(/\s*\n\s*/g, ' ／ ')
  const text = heading ? `${heading} ／ ${body}` : body
  return clipChars(text, SEARCH_SNIPPET_CHARS)
}

/**
 * 深度检索历史任务详情与防错铁律。
 * 规则/画像直接查条目库（与启动注入同源）：镜像文件在待导入、冲突屏蔽或写失败时可能是旧内容，
 * 不能再拿它当检索数据源。任务归档本身就以文件形态存在，继续走 FTS 索引，索引不可用时退回扫描。
 */
export function searchMemory(cfg: AppConfig, workDir: string, query: string): MemorySearchResult {
  if (!query.trim()) return { engine: 'fts', results: [] }
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = resolveProjectMemoryDir(cfg, workDir)
  // 先把目录和模板准备好，否则索引库没地方建，第一次检索会白降级一次
  ensureMemoryFiles(globalDir, projectDir, workDir)
  const ready = ensureMemoryStore(globalDir, projectDir || undefined, workDir || undefined)
  const q = query.trim().toLowerCase()
  // 1 个字符会命中满屏条目（每条约 300 字），对 AI 是噪音而不是帮助
  if (Array.from(q).length < 2) return { engine: ready ? 'fts' : 'scan', results: [] }
  const results: MemorySearchHit[] = []

  // 1. 防错规则与用户画像：库是唯一数据源；库不可用时才退回解析镜像文件
  const entries = (ready ? listMemoryEntries(globalDir, workDir) : undefined)
    ?? legacyEntriesFromFiles(globalDir, projectDir, workDir)
  const ordered = [...entries].sort((a, b) => (b.usedCount || 0) - (a.usedCount || 0))
  for (const entry of ordered) {
    if (results.length >= SEARCH_LIMIT) break
    const hay = `${entry.category} ${entry.content}`.toLowerCase()
    if (!hay.includes(q)) continue
    const kindLabel = entry.kind === 'user' ? '用户画像' : '防错规则（项目）'
    const file = entry.kind === 'user' ? join(globalDir, 'USER.md') : join(projectDir, 'PITFALLS.md')
    results.push({
      source: `${kindLabel}: ${entry.category}`,
      file,
      matchText: clipChars(`${entry.category}：${entry.content}`, SEARCH_SNIPPET_CHARS),
      kind: entry.kind,
      score: entry.usedCount || 0
    })
  }

  // 2. 任务归档：优先走索引（命中片段 + 相关度），不可用时逐文件扫描
  const indexed = searchMemoryFts(cfg, workDir, query)
  if (indexed) {
    for (const hit of indexed.results) {
      if (results.length >= SEARCH_LIMIT) break
      if (hit.kind !== 'task') continue
      results.push(hit)
    }
    return { engine: 'fts', results }
  }

  const tasksDir = join(projectDir, 'tasks')
  if (existsSync(tasksDir)) {
    try {
      const files = readdirSync(tasksDir).filter((f) => f.endsWith('.md') && f !== 'INDEX.md')
      for (const f of files) {
        if (results.length >= SEARCH_LIMIT) break
        const filePath = join(tasksDir, f)
        const content = readSafe(filePath).replace(/\r\n?/g, '\n')
        const index = content.toLowerCase().indexOf(q)
        if (index >= 0) {
          results.push({
            source: `任务归档: ${f}`,
            file: filePath,
            matchText: snippetAt(content, index),
            kind: 'task'
          })
        }
      }
    } catch {
      // 容错忽略
    }
  }

  return { engine: 'scan', results }
}

/** 条目写入前的目录准备：全局总是初始化，项目按 scope 才初始化 */
function prepareStore(
  cfg: AppConfig,
  workDir: string,
  scope: MemoryScope
): { globalDir: string; projectDir: string; ready: boolean } {
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = scope === 'project' && workDir ? resolveProjectMemoryDir(cfg, workDir) : ''
  ensureMemoryFiles(globalDir, projectDir || undefined, workDir || undefined)
  const ready = ensureMemoryStore(globalDir, projectDir || undefined, workDir || undefined)
  return { globalDir, projectDir, ready }
}

/**
 * 新增或编辑一条记忆；带 id 编辑，不带 id 新增（同分组同正文自动去重）。
 * 不因正文长度或条目数量拒绝写入：只保留空正文、类型、scope/kind、归属与项目层校验。
 */
export function saveMemoryEntry(
  cfg: AppConfig,
  params: { workDir?: string; entry: MemoryEntryInput }
): MemoryEntrySaveResult {
  const entry = params?.entry
  if (!entry || typeof entry !== 'object') {
    return { ok: false, code: 'BAD_REQUEST', message: '缺少条目内容' }
  }
  if (entry.scope !== 'global' && entry.scope !== 'project') {
    return { ok: false, code: 'BAD_REQUEST', message: 'scope 只能是 global 或 project' }
  }
  if (entry.kind !== 'pitfall' && entry.kind !== 'user') {
    return { ok: false, code: 'BAD_REQUEST', message: 'kind 只能是 pitfall 或 user' }
  }
  if (entry.kind === 'user' && entry.scope !== 'global') {
    return { ok: false, code: 'BAD_REQUEST', message: '用户画像只能存在全局层' }
  }
  // 全局规则层已移除：防错规则只能挂在项目下
  if (entry.kind === 'pitfall' && entry.scope === 'global') {
    return { ok: false, code: 'BAD_REQUEST', message: '防错规则只能存在项目层' }
  }
  if (typeof entry.content !== 'string' || !entry.content.trim()) {
    return { ok: false, code: 'BAD_REQUEST', message: '条目正文不能为空' }
  }
  const workDir = (params.workDir || '').trim()
  if (entry.scope === 'project' && !workDir) {
    return { ok: false, code: 'NO_WORKDIR', message: '项目条目缺少 workDir' }
  }
  // 不知道条目的真实归属：有 workDir 就一并准备项目层。
  // 编辑/搬移项目条目时若按「请求里的 scope」准备，项目镜像不会刷新，文件与库会短时不一致。
  const { globalDir, projectDir, ready } = prepareStore(cfg, workDir, workDir ? 'project' : 'global')
  if (!ready) return { ok: false, code: 'MEMORY_WRITE_FAILED', message: '长期记忆库不可用' }
  // 编辑已有条目时校验归属：另一个项目的条目不能被当前目录的请求改写（否则条目会凭空“搬家”）
  if (entry.id) {
    const existing = findEntryRecord(globalDir, entry.id)
    if (!existing) return { ok: false, code: 'NOT_FOUND', message: '条目不存在或已被删除' }
    if (existing.scope === 'project') {
      if (!workDir) return { ok: false, code: 'NO_WORKDIR', message: '编辑项目条目缺少 workDir' }
      if (existing.projectKey !== getProjectFolderSlug(workDir)) {
        return { ok: false, code: 'BAD_REQUEST', message: '该条目属于另一个项目，不能在当前目录编辑' }
      }
    }
  }
  const result = upsertMemoryEntry(globalDir, workDir, entry)
  if (result.ok) exportMemoryMirror(globalDir, projectDir || undefined, workDir || undefined)
  return result
}

/** 删除一条记忆；使用记录一并清理，镜像随即刷新 */
export function removeMemoryEntry(
  cfg: AppConfig,
  params: { workDir?: string; id: string }
): { ok: boolean; message?: string } {
  const id = (params?.id || '').trim()
  if (!id) return { ok: false, message: '缺少条目 id' }
  const workDir = (params?.workDir || '').trim()
  // 不知道条目的 scope：按有 workDir 就一并准备项目层，镜像才能刷新到最新
  const { globalDir, projectDir, ready } = prepareStore(cfg, workDir, workDir ? 'project' : 'global')
  if (!ready) return { ok: false, message: '长期记忆库不可用' }
  // 按 id 删除同样校验归属：项目条目只能由它所属的项目删除
  const existing = findEntryRecord(globalDir, id)
  if (!existing) return { ok: false, message: '条目不存在或已被删除' }
  if (existing.scope === 'project') {
    if (!workDir) return { ok: false, message: '删除项目条目缺少 workDir' }
    if (existing.projectKey !== getProjectFolderSlug(workDir)) {
      return { ok: false, message: '该条目属于另一个项目，不能在当前目录删除' }
    }
  }
  const result = deleteMemoryEntry(globalDir, id)
  if (result.ok) exportMemoryMirror(globalDir, projectDir || undefined, workDir || undefined)
  return result
}

/**
 * 整组替换某个 scope + kind 下的条目（CLI 精简回写用）。
 * 直接覆盖旧条目；空提交/全无效提交/一次删掉过半都需要显式确认。
 */
export function replaceAllMemoryEntries(
  cfg: AppConfig,
  params: {
    workDir?: string
    scope: MemoryScope
    kind: MemoryEntryKind
    entries: MemoryEntryInput[]
    confirmDeleteAll?: boolean
    confirmLargeDelete?: boolean
    /** 精简会话由主进程签发的一次性授权：命中时放行删除过半 */
    largeDeleteAuthorized?: boolean
  }
): MemoryEntryReplaceResult {
  if (params?.scope !== 'global' && params?.scope !== 'project') {
    return { ok: false, count: 0, code: 'BAD_REQUEST', message: 'scope 只能是 global 或 project' }
  }
  if (params?.kind !== 'pitfall' && params?.kind !== 'user') {
    return { ok: false, count: 0, code: 'BAD_REQUEST', message: 'kind 只能是 pitfall 或 user' }
  }
  if (params.kind === 'user' && params.scope !== 'global') {
    return { ok: false, count: 0, code: 'BAD_REQUEST', message: '用户画像只能存在全局层' }
  }
  // 画像必须逐条确认，不允许 AI 一次整组改写或删除
  if (params.kind === 'user') {
    return {
      ok: false,
      count: 0,
      code: 'BAD_REQUEST',
      message: '用户画像不支持整组替换：请在记忆页逐条维护，或提交候选由用户确认'
    }
  }
  // 全局规则层已移除：整组替换只对项目防错规则开放
  if (params.kind === 'pitfall' && params.scope === 'global') {
    return { ok: false, count: 0, code: 'BAD_REQUEST', message: '防错规则只能存在项目层' }
  }
  if (params.scope === 'project' && !(params.workDir || '').trim()) {
    return { ok: false, count: 0, code: 'NO_WORKDIR', message: '项目条目缺少 workDir' }
  }
  if (!Array.isArray(params.entries)) {
    return { ok: false, count: 0, code: 'BAD_REQUEST', message: 'entries 必须是数组' }
  }
  // 条目元素必须是对象：字符串/数字/null 会让正文与分组归一化失去意义，
  // 直接整单拒绝，避免静默跳过导致整组替换少写条目
  if (params.entries.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
    return { ok: false, count: 0, code: 'BAD_REQUEST', message: 'entries 里的条目必须是对象，且 content 为字符串' }
  }
  const workDir = (params.workDir || '').trim()
  const { globalDir, projectDir, ready } = prepareStore(cfg, workDir, params.scope)
  if (!ready) return { ok: false, count: 0, code: 'MEMORY_WRITE_FAILED', message: '长期记忆库不可用' }
  const result = replaceMemoryEntries(
    globalDir,
    workDir,
    params.scope,
    params.kind,
    params.entries.map((entry) => ({ ...entry, scope: params.scope, kind: params.kind })),
    {
      confirmDeleteAll: params.confirmDeleteAll,
      confirmLargeDelete: params.confirmLargeDelete === true || params.largeDeleteAuthorized === true
    }
  )
  if (result.ok) {
    if (params.largeDeleteAuthorized === true) result.largeDeleteAuthorized = true
    exportMemoryMirror(globalDir, projectDir || undefined, workDir || undefined)
  }
  return result
}

/** 规则型条目的便捷写入：候选采纳与旧 bridge 协议共用 */
export function upsertPitfallEntry(
  cfg: AppConfig,
  params: { workDir?: string; category: string; rule: string; scope: MemoryScope }
): MemoryEntrySaveResult {
  if (typeof params?.category !== 'string' || !params.category.trim()) {
    return { ok: false, code: 'BAD_REQUEST', message: '缺少分类' }
  }
  if (typeof params?.rule !== 'string' || !params.rule.trim()) {
    return { ok: false, code: 'BAD_REQUEST', message: '缺少规则正文' }
  }
  return saveMemoryEntry(cfg, {
    workDir: params.workDir,
    entry: { scope: params.scope, kind: 'pitfall', category: params.category, content: params.rule }
  })
}

/** 新增一条候选（bridge /memory/candidate 与总结流程使用） */
export function addMemoryCandidate(
  cfg: AppConfig,
  workDir: string,
  input: {
    kind: MemoryCandidateKind
    scope: 'global' | 'project'
    category?: string
    name?: string
    content: string
    evidence?: string
    sourceSessionId?: string
  }
): { ok: boolean; code?: string; message?: string; candidate?: MemoryCandidate; deduped?: boolean } {
  const globalDir = resolveGlobalMemoryDir(cfg)
  ensureMemoryFiles(globalDir, workDir ? resolveProjectMemoryDir(cfg, workDir) : undefined, workDir)
  return addCandidate(globalDir, workDir ? resolveProjectMemoryDir(cfg, workDir) : '', input)
}

/** 列出全局 + 当前项目的候选 */
export function getMemoryCandidates(cfg: AppConfig, workDir: string): MemoryCandidate[] {
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = workDir ? resolveProjectMemoryDir(cfg, workDir) : ''
  ensureMemoryFiles(globalDir, projectDir || undefined, workDir)
  return listCandidates(globalDir, projectDir)
}

/**
 * 统计待确认候选条数：全局与指定项目合并后仅计 status === 'pending' 的项。
 * 侧边栏 / 菜单红点需要轻量查询，直接复用 getMemoryCandidates，未传 workDir 时只看全局。
 */
export function getPendingCandidateCount(cfg: AppConfig, workDir?: string): number {
  return getMemoryCandidates(cfg, workDir || '').filter((item) => item.status === 'pending').length
}

/**
 * 采纳或忽略候选。
 * 采纳是唯一能让画像进入 USER.md 的路径：AI 只能提交候选，不能直接写画像。
 */
export function resolveMemoryCandidate(
  cfg: AppConfig,
  params: { workDir: string; id: string; action: 'accept' | 'reject' },
  createSkillCommand?: (candidate: MemoryCandidate) => { ok: boolean; code?: string; message?: string }
): { ok: boolean; code?: string; message?: string } {
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = params.workDir ? resolveProjectMemoryDir(cfg, params.workDir) : ''
  ensureMemoryFiles(globalDir, projectDir || undefined, params.workDir)
  const found = findCandidate(globalDir, projectDir, params.id)
  if (!found) return { ok: false, code: 'NOT_FOUND', message: '候选不存在或已被清理' }

  const { candidate, path } = found
  const want: 'accepted' | 'rejected' = params.action === 'accept' ? 'accepted' : 'rejected'
  if (candidate.status === want) return { ok: true }

  if (want === 'accepted') {
    if (candidate.kind === 'user-profile') {
      // 采纳时再校验一次分类：CANDIDATES.json 可能被手改，不能让任意标题写进 USER.md
      const category = (USER_PROFILE_CATEGORIES as readonly string[]).includes(candidate.category ?? '')
        ? candidate.category!
        : '代码与协作偏好'
      const result = saveMemoryEntry(cfg, {
        workDir: params.workDir,
        entry: { scope: 'global', kind: 'user', category, content: candidate.content }
      })
      if (!result.ok) return { ok: false, code: result.code || 'WRITE_FAILED', message: '画像没有写入' }
    } else if (candidate.kind === 'pitfall') {
      const result = upsertPitfallEntry(cfg, {
        workDir: params.workDir,
        category: candidate.category || '其他经验',
        rule: candidate.content,
        // 旧候选池里可能残留 scope=global 的规则候选：规则层已移除，统一落到当前项目
        scope: 'project'
      })
      if (!result.ok) return { ok: false, code: result.code || 'WRITE_FAILED', message: '规则没有写入' }
    } else {
      // 流程候选要落成一条默认关闭的命令，由 ipc 层负责写配置并同步技能
      if (!createSkillCommand) {
        return { ok: false, code: 'KIND_UNSUPPORTED', message: '当前环境不支持创建命令' }
      }
      const created = createSkillCommand(candidate)
      if (!created.ok) return created
    }
  }

  const now = new Date().toISOString()
  const written = updateCandidate(path, {
    ...candidate,
    status: want,
    resolvedAt: now,
    ...(want === 'rejected' ? { rejectedAt: now } : {})
  })
  if (!written) {
    return { ok: false, code: 'POOL_CORRUPTED', message: '候选状态没有写回，请检查 CANDIDATES.json' }
  }
  return { ok: true }
}

/** 更新会话注册表中的状态（如标记为 summarized 或 skipped） */
export function setSessionStatus(
  cfg: AppConfig,
  params: { workDir: string; sessionId: string; status: SessionMemoryStatus; summaryFile?: string },
  historyRecords?: Array<{
    sessionId: string
    nativeSessionId?: string
    cli?: string
    workDir?: string
  }>
): void {
  // 没有工作目录时宁可报错，也不要回落成 slug "project" 在记忆根下建出脏目录
  if (!params.workDir?.trim()) throw new Error('缺少 workDir：无法登记会话状态')
  const projectDir = resolveProjectMemoryDir(cfg, params.workDir)
  ensureMemoryFiles(resolveGlobalMemoryDir(cfg), projectDir, params.workDir)

  const sessionsDir = join(projectDir, 'sessions')
  const reg = readRegistry(sessionsDir)
  const targetKey = params.workDir.replace(/\\/g, '/').toLowerCase()

  // 1. 先行执行清洗与归一化
  cleanAndNormalizeRegistry(reg, historyRecords, targetKey)

  // 2. 收集所有与 params.sessionId 相关联的标识（支持历史记录反查）
  const matchIds = new Set<string>([params.sessionId])
  if (historyRecords) {
    const hist = historyRecords.find(
      (r) => r.sessionId === params.sessionId || r.nativeSessionId === params.sessionId
    )
    if (hist) {
      if (hist.sessionId) matchIds.add(hist.sessionId)
      if (hist.nativeSessionId) matchIds.add(hist.nativeSessionId)
    }
  }

  let updated = false
  for (const [key, item] of Object.entries(reg.sessions)) {
    if (!item) continue
    const matched =
      matchIds.has(key) ||
      matchIds.has(item.id) ||
      (item.nativeSessionId && matchIds.has(item.nativeSessionId))

    if (matched) {
      item.status = params.status
      if (params.summaryFile) {
        item.summary_file = params.summaryFile
      } else if (params.status === 'pending') {
        delete item.summary_file
      }
      updated = true
    }
  }

  // 3. 若在注册表中未命中任何条目，则新建一条以 params.sessionId 为 key 的记录
  if (!updated) {
    reg.sessions[params.sessionId] = {
      id: params.sessionId,
      started_at: new Date().toISOString(),
      status: params.status,
      summary_file: params.status === 'pending' ? undefined : params.summaryFile
    }
  }

  // 4. 更新后再次清洗合并，确保无残留冗余 key
  cleanAndNormalizeRegistry(reg, historyRecords, targetKey)
  writeRegistry(sessionsDir, reg)
}

/** 注册一条进行中、新建或已结束的会话记录到 registry.json（新建默认 status === 'pending'） */
export function registerSession(
  cfg: AppConfig,
  session: {
    id: string
    workDir: string
    startedAt: number
    endedAt?: number
    status?: SessionMemoryStatus
    title?: string
    baseCommit?: string
    filesChangedCount?: number
    cli?: string
    nativeSessionId?: string
  }
): void {
  const projectDir = resolveProjectMemoryDir(cfg, session.workDir)
  ensureMemoryFiles(resolveGlobalMemoryDir(cfg), projectDir, session.workDir)

  const sessionsDir = join(projectDir, 'sessions')
  const reg = readRegistry(sessionsDir)

  // 寻找已有的关联条目，杜绝启动与退出时因 ID 差异分裂成两份
  const matchKey = Object.keys(reg.sessions).find((k) => {
    if (k === session.id || (session.nativeSessionId && k === session.nativeSessionId)) return true
    const item = reg.sessions[k]
    if (item?.id === session.id || (session.nativeSessionId && item?.id === session.nativeSessionId)) return true
    if (session.nativeSessionId && item?.nativeSessionId === session.nativeSessionId) return true
    return false
  })

  const targetKey = matchKey || session.nativeSessionId || session.id
  const existing = reg.sessions[targetKey]

  // 若已有记录且已经总结/跳过，则绝不覆盖其终态
  const finalStatus = (existing && (existing.status === 'summarized' || existing.status === 'skipped'))
    ? existing.status
    : (session.status || existing?.status || 'pending')

  reg.sessions[targetKey] = {
    id: targetKey,
    started_at: existing?.started_at || new Date(session.startedAt).toISOString(),
    ended_at: session.endedAt ? new Date(session.endedAt).toISOString() : existing?.ended_at,
    status: finalStatus,
    base_commit: session.baseCommit || existing?.base_commit,
    files_changed_count: session.filesChangedCount ?? existing?.files_changed_count,
    title: session.title || existing?.title,
    summary_file: existing?.summary_file,
    cli: session.cli || existing?.cli,
    nativeSessionId: session.nativeSessionId || existing?.nativeSessionId
  }
  writeRegistry(sessionsDir, reg)
}

/** 实时更新会话标题或首问展示名 */
export function updateSessionTitle(
  cfg: AppConfig,
  params: { workDir: string; sessionId: string; title: string }
): void {
  const projectDir = resolveProjectMemoryDir(cfg, params.workDir)
  const sessionsDir = join(projectDir, 'sessions')
  const reg = readRegistry(sessionsDir)
  // 注册表 key 可能是历史 sessionId，也可能被规范成 nativeSessionId，必须模糊匹配，
  // 精确查 key 会在 key 分裂时静默失效
  const key = Object.keys(reg.sessions).find((k) => {
    const item = reg.sessions[k]
    return k === params.sessionId ||
      item?.id === params.sessionId ||
      item?.nativeSessionId === params.sessionId
  })
  if (!key) return
  reg.sessions[key].title = params.title
  writeRegistry(sessionsDir, reg)
}

/** 生成单次任务归档 Markdown 并追加更新 tasks/INDEX.md */
export function addTaskArchive(
  cfg: AppConfig,
  workDir: string,
  summary: TaskSummary,
  sessionId?: string,
  historyRecords?: Array<{
    sessionId: string
    nativeSessionId?: string
    cli?: string
    workDir?: string
  }>
): { filePath: string; sessionStatusUpdated: boolean } {
  if (!workDir?.trim()) throw new Error('缺少 workDir：无法归档任务')
  const projectDir = resolveProjectMemoryDir(cfg, workDir)
  ensureMemoryFiles(resolveGlobalMemoryDir(cfg), projectDir, workDir)

  const tasksDir = join(projectDir, 'tasks')
  const today = new Date().toISOString().slice(0, 10)
  const safeSlug = summary.slug.replace(/[^a-zA-Z0-9_\-]/g, '-').toLowerCase()
  const fileName = `${today}_${safeSlug || 'task'}.md`
  const filePath = join(tasksDir, fileName)

  // 1. 生成单次任务归档 Markdown
  const mdContent = `---
session_id: ${sessionId || 'manual'}
date: ${today}
tags: [${summary.tags.join(', ')}]
summary: ${summary.oneLineSummary}
---

# ${summary.oneLineSummary}

## 背景与问题
${summary.background}

## 核心变更
${summary.changes.map((c) => `- ${c}`).join('\n')}

## 关键决策与遗留待办
${summary.decisionsAndTodos}
`
  writeFileAtomic(filePath, mdContent)

  // 2. 追加到 tasks/INDEX.md
  const indexPath = join(tasksDir, 'INDEX.md')
  let indexContent = readSafe(indexPath)
  if (!indexContent.includes('| 日期 | 标签 | 任务摘要 | 详情文件 |')) {
    indexContent = `# 任务归档索引表 (Task Index)\n\n| 日期 | 标签 | 任务摘要 | 详情文件 |\n| :--- | :--- | :--- | :--- |\n`
  }
  const tagList = summary.tags.map((t) => `\`${singleLineCell(t)}\``).join(', ')
  const indexLine = `| ${today} | ${tagList} | ${singleLineCell(summary.oneLineSummary)} | \`tasks/${fileName}\` |\n`
  // 同一会话多轮归档会命中同一个详情文件：先删掉旧索引行再追加，避免 INDEX 出现重复行
  const detailRef = `\`tasks/${fileName}\``
  const keptLines = indexContent.split('\n').filter((line) => !line.includes(detailRef)).join('\n')
  writeFileAtomic(indexPath, keptLines.trimEnd() + '\n' + indexLine)

  // 3. 若有对应 sessionId，自动将其标记为 summarized。
  // 归档文件已经落盘时，状态登记失败不能把整单报成写入失败 —— 否则 bridge 与编排基线会得出相反的结论。
  let sessionStatusUpdated = true
  if (sessionId) {
    try {
      setSessionStatus(
        cfg,
        {
          workDir,
          sessionId,
          status: 'summarized',
          summaryFile: `tasks/${fileName}`
        },
        historyRecords
      )
    } catch {
      sessionStatusUpdated = false
    }
  }

  return { filePath, sessionStatusUpdated }
}

// ---- 任务归档列表与 CLI 精简回写 ----

/** tasks/ 下真正承载归档的文件名（不含 INDEX.md） */
function listTaskArchiveFiles(projectDir: string): string[] {
  const dir = join(projectDir, 'tasks')
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith('.md') && name.toLowerCase() !== 'index.md')
      .sort()
  } catch {
    return []
  }
}

/**
 * 索引表格单元格：AI 生成的摘要可能带回车或竖线，直接拼进表格会把整张表打断。
 */
function singleLineCell(value: string): string {
  const text = value.replace(/\r?\n+/g, ' ').replace(/\|/g, '/').replace(/\s+/g, ' ').trim()
  return text || '-'
}

/** 解析归档的日期、摘要与标签：frontmatter 优先，其次文件名前缀与首个标题 */
function parseTaskMeta(fileName: string, content: string): { date: string; summary: string; tags: string[] } {
  let date = ''
  let summary = ''
  let tags: string[] = []
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)
  if (fm) {
    for (const line of fm[1].split(/\r?\n/)) {
      const match = /^(\w+):\s*(.*)$/.exec(line.trim())
      if (!match) continue
      const key = match[1].toLowerCase()
      const value = match[2].trim()
      if (key === 'date') date = value
      else if (key === 'summary') summary = value
      else if (key === 'tags') {
        tags = value
          .replace(/^\[|\]$/g, '')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      }
    }
  }
  if (!date) {
    const fromName = /^(\d{4}-\d{2}-\d{2})/.exec(fileName)
    date = fromName ? fromName[1] : ''
  }
  if (!summary) {
    const heading = /^#\s+(.+)$/m.exec(content)
    summary = heading ? heading[1].trim() : fileName.replace(/\.md$/i, '')
  }
  return { date: date || '未知日期', summary, tags }
}

/** 列出任务归档摘要，供 CLI 精简前先看规模（不必盲读整目录） */
export function listTaskArchives(cfg: AppConfig, workDir: string): MemoryTaskArchiveInfo[] {
  if (!workDir?.trim()) return []
  const projectDir = resolveProjectMemoryDir(cfg, workDir)
  const tasksDir = join(projectDir, 'tasks')
  const out: MemoryTaskArchiveInfo[] = []
  for (const name of listTaskArchiveFiles(projectDir)) {
    try {
      const full = join(tasksDir, name)
      const content = readSafe(full)
      const meta = parseTaskMeta(name, content)
      out.push({ file: name, date: meta.date, summary: meta.summary, tags: meta.tags, size: statSync(full).size })
    } catch {
      // 单个文件读失败不影响其它归档展示
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date) || a.file.localeCompare(b.file))
}

/** 按文件内容重建 INDEX.md：精简后如果不重建，索引会指向已删除的文件 */
function rebuildTaskIndex(tasksDir: string, files: Map<string, string>): void {
  const rows = [...files.entries()].map(([name, content]) => {
    const meta = parseTaskMeta(name, content)
    return { name, ...meta }
  })
  rows.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name))
  const header = `# 任务归档索引表 (Task Index)\n\n| 日期 | 标签 | 任务摘要 | 详情文件 |\n| :--- | :--- | :--- | :--- |\n`
  const body = rows
    .map((row) => {
      const tags = row.tags.map((tag) => `\`${singleLineCell(tag)}\``).join(', ')
      return `| ${row.date} | ${tags} | ${singleLineCell(row.summary)} | \`tasks/${row.name}\` |`
    })
    .join('\n')
  writeFileAtomic(join(tasksDir, 'INDEX.md'), `${header}${body ? `${body}\n` : ''}`)
}

/**
 * 整组替换任务归档（任务归档的 CLI 精简回写）。
 * 与条目精简分开：归档是文件、没有使用次数，按显式文件名回写并重建 INDEX.md。
 *
 * mode:
 * - replace（缺省）当前整组语义：未提交的旧归档会被删除；
 * - merge 只覆盖/新增提交的文件名，未提交的旧归档保持原样，适合大目录分批精简。
 * replace 的空提交/删掉过半同样要求显式确认。
 */
export function replaceTaskArchives(
  cfg: AppConfig,
  params: {
    workDir?: string
    files: { name: string; content: string }[]
    mode?: 'merge' | 'replace'
    confirmDeleteAll?: boolean
    confirmLargeDelete?: boolean
    /** 精简会话的一次性授权：命中时放行删除过半 */
    largeDeleteAuthorized?: boolean
  }
): {
  ok: boolean
  written?: number
  deleted?: number
  mode?: 'merge' | 'replace'
  largeDeleteAuthorized?: boolean
  message?: string
} {
  const workDir = (params?.workDir || '').trim()
  if (!workDir) return { ok: false, message: '缺少 workDir' }
  if (!Array.isArray(params.files)) return { ok: false, message: 'files 必须是数组' }
  if (params.files.length > 200) return { ok: false, message: '单次最多回写 200 个归档文件' }
  const mode: 'merge' | 'replace' = params.mode === 'merge' ? 'merge' : 'replace'
  const projectDir = resolveProjectMemoryDir(cfg, workDir)
  ensureMemoryFiles(resolveGlobalMemoryDir(cfg), projectDir, workDir)
  const tasksDir = join(projectDir, 'tasks')
  // 目录读不出来时 listTaskArchiveFiles 会静默返回空数组：replace 模式会把「读不到」误判成
  // 「本来就没有旧归档」，随后用提交内容重建 INDEX，把旧归档从索引里抹掉。这里必须先拒绝。
  if (existsSync(tasksDir)) {
    try {
      readdirSync(tasksDir)
    } catch (error) {
      return {
        ok: false,
        message: `任务归档目录暂时无法读取，已取消（${error instanceof Error ? error.message : String(error)}）`
      }
    }
  }
  const oldFiles = listTaskArchiveFiles(projectDir)
  const submitted = new Map<string, string>()
  for (const item of params.files) {
    const name = typeof item?.name === 'string' ? item.name.trim() : ''
    const content = typeof item?.content === 'string' ? item.content : ''
    if (!name || name !== basename(name) || /[\\/:*?"<>|\r\n]/.test(name)) {
      return { ok: false, message: `文件名不合法：${name || '（空）'}` }
    }
    if (!name.toLowerCase().endsWith('.md') || name.toLowerCase() === 'index.md') {
      return { ok: false, message: `文件名必须以 .md 结尾且不能是 INDEX.md：${name}` }
    }
    if (!content.trim()) return { ok: false, message: `文件正文不能为空：${name}` }
    if (Array.from(content).length > 200_000) return { ok: false, message: `文件正文过长（上限 20 万字）：${name}` }
    if (submitted.has(name)) return { ok: false, message: `文件名重复：${name}` }
    submitted.set(name, content)
  }
  if (submitted.size === 0) {
    if (mode === 'merge') {
      return { ok: false, message: 'mode=merge 至少需要提交一个要覆盖或新增的归档文件' }
    }
    if (params.confirmDeleteAll !== true) {
      return {
        ok: false,
        message: `files 为空会删除全部 ${oldFiles.length} 个归档；确需清空请显式传 confirmDeleteAll=true`
      }
    }
  }
  // merge 的完整集合 = 旧归档 + 本次提交；replace 的完整集合 = 本次提交
  const next = new Map<string, string>()
  if (mode === 'merge') {
    for (const name of oldFiles) {
      // readSafe 读失败会退化成空串，重建 INDEX 时该归档的日期与摘要会变成空行，
      // 看起来像「已精简掉」但文件其实还在；宁可整单取消也不写坏索引。
      try {
        next.set(name, readFileSync(join(tasksDir, name), 'utf-8'))
      } catch (error) {
        return {
          ok: false,
          message: `读取旧归档 ${name} 失败，已取消合并：${error instanceof Error ? error.message : String(error)}`
        }
      }
    }
  }
  for (const [name, content] of submitted) next.set(name, content)
  const deleted = mode === 'merge' ? 0 : oldFiles.filter((name) => !submitted.has(name)).length
  const largeDeleteAuthorized = params.largeDeleteAuthorized === true
  // confirmDeleteAll 是「清空整个 tasks 目录」的显式授权，不能再要求额外传 confirmLargeDelete
  const clearingAll = mode === 'replace' && submitted.size === 0 && params.confirmDeleteAll === true
  if (
    deleted > 0 &&
    oldFiles.length > 0 &&
    deleted / oldFiles.length > 0.5 &&
    params.confirmLargeDelete !== true &&
    !largeDeleteAuthorized &&
    !clearingAll
  ) {
    return {
      ok: false,
      message: `本次会删除 ${deleted}/${oldFiles.length} 个归档（超过一半）；确需这样做请显式传 confirmLargeDelete=true`
    }
  }

  try {
    // merge 只写提交的文件，避免为未改动的大文件重复落盘
    for (const [name, content] of submitted) writeFileAtomic(join(tasksDir, name), content)
    if (mode === 'replace') {
      for (const name of oldFiles) {
        if (!submitted.has(name)) unlinkSync(join(tasksDir, name))
      }
    }
    rebuildTaskIndex(tasksDir, next)
    return { ok: true, written: submitted.size, deleted, mode, largeDeleteAuthorized }
  } catch (error) {
    return { ok: false, largeDeleteAuthorized, message: error instanceof Error ? error.message : String(error) }
  }
}

// ---- AI 自主评价反馈（只累计使用次数，不保存评价记录） ----

/** 单次评价最多处理的条目数：防止一次提交携带过多使用项 */
const FEEDBACK_USAGE_MAX = 50
const FEEDBACK_CONTENT_MAX = 500
const FEEDBACK_NOTE_MAX = 100

/** 单条使用记录归一：缺正文的条目直接丢弃，字段长度按展示需要截断 */
function normalizeUsage(raw: unknown): MemoryFeedbackUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  // 旧版 scores 结构里只有 label / example，兼容成「正文 / 说明」，历史记录不至于读不出来
  const item = raw as Partial<MemoryFeedbackUsage> & { label?: unknown; example?: unknown }
  const content =
    typeof item.content === 'string' && item.content.trim()
      ? item.content.trim()
      : typeof item.label === 'string' ? item.label.trim() : ''
  if (!content) return undefined
  const scope: MemoryScope = item.scope === 'project' ? 'project' : 'global'
  const kind: MemoryEntryKind = item.kind === 'user' ? 'user' : 'pitfall'
  const note =
    typeof item.note === 'string' && item.note.trim()
      ? item.note.trim()
      : typeof item.example === 'string' && item.example.trim() ? item.example.trim() : ''
  return {
    entryId: typeof item.entryId === 'string' ? item.entryId.trim() : '',
    scope,
    kind,
    category: typeof item.category === 'string' ? item.category.trim().slice(0, 40) : '',
    content: content.slice(0, FEEDBACK_CONTENT_MAX),
    note: note ? note.slice(0, FEEDBACK_NOTE_MAX) : undefined
  }
}

/** AI 自主评价提交的原始请求体：字段全部来自 bridge，视为外部输入 */
export interface MemoryFeedbackInput {
  workDir?: string
  sessionId?: string
  /** 本轮实际用到的记忆条目；没用到时传空数组 */
  used?: unknown
  /** 来源：自主评价（缺省 self）或会话总结（summary）；两种来源分开保存 */
  source?: unknown
  /** 显式清空该来源在本会话下的旧记录：仅用于纠错，缺省 false */
  overwrite?: unknown
}

export interface MemoryFeedbackSubmitResult {
  ok: boolean
  code?: 'BAD_REQUEST' | 'NO_WORKDIR' | 'MEMORY_WRITE_FAILED'
  message?: string
  /** 本轮命中并计入使用次数的条目数 */
  matchedCount?: number
  /** 本轮提交但没能匹配到条目的数量：AI 应据此修正 content/entryId，而不是反复重试 */
  unmatchedCount?: number
  /** 本轮没有写入新使用记录（used 为空或全不命中），旧记录被保留 */
  usageRetained?: boolean
}

/** 目录等值比较用的规范化键：Windows/WSL 两种斜杠和末尾分隔符都不该影响归属校验 */
function dirKeyOf(dir: string): string {
  return dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 保存一次 AI 自主评价：只累计条目使用次数，不再生成或保存评价记录。
 * 自主总结开启且来源为 self 时，会话仍是 pending 才顺带兜底标记为已总结，避免 AI 漏调状态接口。
 *
 * 使用次数统一按工作区会话 id（resume 后不变）归属：调用方传终端 id 或原生 id 时，
 * 这里用历史记录归一，并把同一会话的其它 id 作为别名一起回收，避免同一段对话被记两份。
 * 同一会话、同一条目、同来源只计一次，重复提交不会累加。
 */
export function addMemoryFeedback(
  cfg: AppConfig,
  input: MemoryFeedbackInput,
  historyRecords?: Array<{
    sessionId: string
    nativeSessionId?: string
    workspaceSessionId?: string
    title?: string
    manualName?: string
    initialQuery?: string
    workDir?: string
  }>
): MemoryFeedbackSubmitResult {
  const workDir = (input.workDir || '').trim()
  if (!workDir) return { ok: false, code: 'NO_WORKDIR', message: '缺少 workDir：使用次数没有写入' }
  const rawSessionId = (input.sessionId || '').trim()
  if (!rawSessionId) return { ok: false, code: 'BAD_REQUEST', message: '缺少 sessionId：使用次数没有写入' }
  if (!Array.isArray(input.used)) {
    return { ok: false, code: 'BAD_REQUEST', message: 'used 必须是数组；本轮没用到记忆就传空数组' }
  }
  const used = input.used
    .map(normalizeUsage)
    .filter((usage): usage is MemoryFeedbackUsage => !!usage)
    .slice(0, FEEDBACK_USAGE_MAX)
  // 来源只认两个值：自主评价（self）与总结（summary）；两种来源分开存，避免互相覆盖
  const source: MemoryFeedbackSource = input.source === 'summary' ? 'summary' : 'self'
  const overwrite = input.overwrite === true

  // 归一：终端 id / 原生 id / 工作区 id 都指向同一段对话；历史的 sessionId 就是终端 id
  const hist = historyRecords?.find(
    (record) =>
      record.sessionId === rawSessionId ||
      record.nativeSessionId === rawSessionId ||
      record.workspaceSessionId === rawSessionId
  )
  if (hist?.workDir && dirKeyOf(hist.workDir) !== dirKeyOf(workDir)) {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      message: '该会话不属于当前工作目录：使用次数没有写入'
    }
  }
  const workspaceSessionId = hist?.workspaceSessionId || hist?.sessionId || rawSessionId
  const sessionAliases = Array.from(
    new Set(
      [rawSessionId, hist?.sessionId, hist?.nativeSessionId, hist?.workspaceSessionId]
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean)
    )
  )

  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = resolveProjectMemoryDir(cfg, workDir)
  ensureMemoryFiles(globalDir, projectDir)
  // 只累计使用次数；库不可用时命中数留空而不是写 0，避免调用方误报「本轮命中 0 条」
  let matchedCount: number | undefined
  let unmatchedCount: number | undefined
  let usageRetained: boolean | undefined
  if (ensureMemoryStore(globalDir, projectDir, workDir)) {
    const usage = recordMemoryUsage(globalDir, workDir, workspaceSessionId, used, sessionAliases, {
      source,
      overwrite
    })
    matchedCount = usage.matched.length
    unmatchedCount = usage.unmatched.length
    usageRetained = usage.retained
  }

  // AI 自主总结兜底：只有会话仍是 pending 时才标记为已总结，避免覆盖 AI 主动判定的 skipped。
  // AI 漏调 /memory/session-status 时用它把会话移出待总结列表；自主总结开关关闭时不生效。
  if (source === 'self' && cfg.memory?.enabled === true && cfg.memory?.feedback?.autoSummary !== false) {
    try {
      const reg = readRegistry(join(projectDir, 'sessions'))
      const inTerminalState = Object.entries(reg.sessions).some(
        ([key, item]) =>
          item &&
          (sessionAliases.includes(key) ||
            sessionAliases.includes(item.id) ||
            (typeof item.nativeSessionId === 'string' && sessionAliases.includes(item.nativeSessionId))) &&
          (item.status === 'summarized' || item.status === 'skipped')
      )
      if (!inTerminalState) {
        // 注册表按终端会话 id 登记，用历史记录反查出的终端 id 才能命中
        setSessionStatus(cfg, { workDir, sessionId: hist?.sessionId || workspaceSessionId, status: 'summarized' }, historyRecords)
      }
    } catch {
      // 兜底失败不影响使用次数上报结果
    }
  }

  return { ok: true, matchedCount, unmatchedCount, usageRetained }
}
