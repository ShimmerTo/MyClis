// 长期记忆读写与跨会话管理服务
import { createHash } from 'crypto'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import type {
  AppConfig,
  MemoryCandidate,
  MemoryCandidateKind,
  MemoryOverview,
  MemorySaveResult,
  MemorySearchResult,
  SessionMemoryRecord,
  SessionMemoryStatus
} from '../../shared/types'
import { taskName } from '../../shared/sessionTitle'
import { writeFileAtomic } from './atomic'
import { addCandidate, findCandidate, listCandidates, updateCandidate, USER_PROFILE_CATEGORIES } from './candidates'
import { searchMemoryFts } from './index'
import { RULE_SOFT_MAX, SNAPSHOT_MAX_CHARS, USER_SOFT_MAX, WARN_GLOBAL_CHARS, WARN_PROJECT_CHARS } from './limits'
import { buildMemorySnapshot } from './snapshot'
import {
  ensureMemoryFiles,
  resolveGlobalMemoryDir,
  resolveProjectMemoryDir,
  resolveProjectMemoryRootDir
} from './paths'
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

/** 内容版本号：用于页面与 AI 同时修改时的冲突判断 */
function versionOf(text: string): string {
  return createHash('sha1').update(text, 'utf-8').digest('hex')
}

/** 记忆文件占用统计：只用于页面展示与告警，不参与写入是否成功的判断 */
function usageOf(
  globalText: string,
  projectText: string,
  userText: string,
  snapshotChars: number,
  snapshotGlobalChars: number,
  snapshotTruncated: boolean
) {
  return {
    globalChars: Array.from(globalText).length,
    projectChars: Array.from(projectText).length,
    userChars: Array.from(userText).length,
    warnUser: USER_SOFT_MAX,
    ruleSoftMax: RULE_SOFT_MAX,
    warnGlobal: WARN_GLOBAL_CHARS,
    warnProject: WARN_PROJECT_CHARS,
    snapshotMax: SNAPSHOT_MAX_CHARS,
    snapshotChars,
    snapshotGlobalChars,
    snapshotTruncated
  }
}

/**
 * 规则写入的入参校验。
 * bridge 的请求体来自 AI，字段缺失时必须回可读错误；直接 undefined.trim() 会变成 500，
 * 让调用方以为「服务挂了」而不是「参数写错了」。
 */
function validatePitfallParams(params: {
  workDir?: string
  category: string
  rule: string
  scope: 'global' | 'project'
}): { ok: true } | { ok: false; code: 'BAD_REQUEST' | 'NO_WORKDIR' } {
  if (typeof params.category !== 'string' || !params.category.trim()) return { ok: false, code: 'BAD_REQUEST' }
  if (typeof params.rule !== 'string' || !params.rule.trim()) return { ok: false, code: 'BAD_REQUEST' }
  // 项目规则必须有工作目录：否则会按相对路径写到主进程 cwd，规则等于凭空消失
  if (params.scope === 'project' && !params.workDir?.trim()) return { ok: false, code: 'NO_WORKDIR' }
  return { ok: true }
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
  }>,
  locateTranscript?: (cli: string, nativeSessionId: string) => Promise<string | undefined>
): Promise<MemoryOverview> {
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectRootDir = resolveProjectMemoryRootDir(cfg)
  const workDir = currentWorkDir || cfg.workDirs[0] || ''
  const projectDir = workDir ? resolveProjectMemoryDir(cfg, workDir) : ''

  // 确保基础目录与引导文件初始化
  ensureMemoryFiles(globalDir, projectDir || undefined)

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

  const globalPitfalls = readSafe(join(globalDir, 'PITFALLS.md'))
  const projectPitfalls = projectDir ? readSafe(join(projectDir, 'PITFALLS.md')) : ''
  const tasksIndex = projectDir ? readSafe(join(projectDir, 'tasks', 'INDEX.md')) : ''
  const userProfile = readSafe(join(globalDir, 'USER.md'))
  // 页面要能看见「规则库有没有膨胀到快照会被截断」，否则超限后只会静默丢尾部规则
  const snapshot = workDir ? buildMemorySnapshot(cfg, workDir, 'full') : { chars: 0, truncated: false }
  // agy 的 rules 文件只承载全局层，页面需要分别给出两个口径，否则用户看到的数字和实际注入对不上
  const globalSnapshot = workDir ? buildMemorySnapshot(cfg, workDir, 'global') : { chars: 0 }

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
        transcriptFile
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
    globalDir,
    projectRootDir,
    currentProjectMemoryDir: projectDir,
    globalPitfalls,
    projectPitfalls,
    tasksIndex,
    globalPitfallsVersion: versionOf(globalPitfalls),
    projectPitfallsVersion: versionOf(projectPitfalls),
    userProfile,
    userProfileVersion: versionOf(userProfile),
    candidates: getMemoryCandidates(cfg, workDir),
    usage: usageOf(
      globalPitfalls,
      projectPitfalls,
      userProfile,
      snapshot.chars,
      globalSnapshot.chars,
      snapshot.truncated
    ),
    pendingSessions,
    summarizedSessions,
    skippedSessions
  }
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


/** 获取提供给 Agent 的热记忆上下文（全局+项目防错铁律以及近期任务索引） */
export function getMemoryContext(cfg: AppConfig, workDir: string): {
  ok: boolean
  userProfile: string
  globalPitfalls: string
  projectPitfalls: string
  tasksIndex: string
  globalDir: string
  projectDir: string
} {
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = resolveProjectMemoryDir(cfg, workDir)
  ensureMemoryFiles(globalDir, projectDir)

  return {
    ok: true,
    // 快照被截断时，画像只能通过这个端点补看，不能漏
    userProfile: readSafe(join(globalDir, 'USER.md')),
    globalPitfalls: readSafe(join(globalDir, 'PITFALLS.md')),
    projectPitfalls: readSafe(join(projectDir, 'PITFALLS.md')),
    tasksIndex: readSafe(join(projectDir, 'tasks', 'INDEX.md')),
    globalDir,
    projectDir
  }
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
 * 优先走 SQLite 索引（命中片段、相关度排序）；索引不可用时自动退回子串扫描。
 */
export function searchMemory(cfg: AppConfig, workDir: string, query: string): MemorySearchResult {
  if (!query.trim()) return { engine: 'fts', results: [] }
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = resolveProjectMemoryDir(cfg, workDir)
  // 先把目录和模板准备好，否则索引库没地方建，第一次检索会白降级一次
  ensureMemoryFiles(globalDir, projectDir)
  const indexed = searchMemoryFts(cfg, workDir, query)
  if (indexed) return { engine: indexed.engine, results: indexed.results }

  const q = query.trim().toLowerCase()
  // 1 个字符会扫全库并回满 10 条片段（约 3000 字），对 AI 是噪音而不是帮助
  if (Array.from(q).length < 2) return { engine: 'scan', results: [] }
  const results: { source: string; file: string; matchText: string; kind: 'pitfall' | 'user' | 'task' }[] = []
  const push = (
    source: string,
    file: string,
    kind: 'pitfall' | 'task',
    content: string,
    index: number
  ): void => {
    if (results.length >= SEARCH_LIMIT) return
    results.push({ source, file, kind, matchText: snippetAt(content, index) })
  }

  /** 同一份 PITFALLS 最多回 3 条命中行：只回第一条会让 AI 换词再搜一轮 */
  const pushHits = (source: string, file: string, content: string): void => {
    const hay = content.toLowerCase()
    let from = 0
    let lastLine = -1
    for (let i = 0; i < 3 && results.length < SEARCH_LIMIT; i += 1) {
      const at = hay.indexOf(q, from)
      if (at < 0) break
      // 同一行里同一个词出现多次，不要占掉 3 个名额
      const lineStart = content.lastIndexOf('\n', at) + 1
      if (lineStart !== lastLine) {
        push(source, file, 'pitfall', content, at)
        lastLine = lineStart
      }
      from = at + q.length
    }
  }

  // 1. 全局 / 2. 项目 PITFALLS：回命中行，规则正文本身在启动快照里，这里是补充定位
  pushHits('全局防错规则', join(globalDir, 'PITFALLS.md'), readSafe(join(globalDir, 'PITFALLS.md')))
  pushHits('项目防错规则', join(projectDir, 'PITFALLS.md'), readSafe(join(projectDir, 'PITFALLS.md')))

  // 3. 任务归档：每个文件只取第一条命中
  const tasksDir = join(projectDir, 'tasks')
  if (existsSync(tasksDir)) {
    try {
      const files = readdirSync(tasksDir).filter((f) => f.endsWith('.md') && f !== 'INDEX.md')
      for (const f of files) {
        if (results.length >= SEARCH_LIMIT) break
        const filePath = join(tasksDir, f)
        const content = readSafe(filePath).replace(/\r\n?/g, '\n')
        const index = content.toLowerCase().indexOf(q)
        if (index >= 0) push(`任务归档: ${f}`, filePath, 'task', content, index)
      }
    } catch {
      // 容错忽略
    }
  }

  return { engine: 'scan', results }
}

/** 向 PITFALLS.md 的特定分类追加防错规则（幂等防重，永不因长度失败） */
export function addOrUpdatePitfall(
  cfg: AppConfig,
  params: { workDir?: string; category: string; rule: string; scope: 'global' | 'project' }
): { ok: boolean; code?: 'BAD_REQUEST' | 'NO_WORKDIR'; path: string; warning?: string; usage: { chars: number } } {
  const invalid = validatePitfallParams(params)
  if (!invalid.ok) {
    return { ok: false, code: invalid.code, path: '', usage: { chars: 0 } }
  }

  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = params.workDir ? resolveProjectMemoryDir(cfg, params.workDir) : ''
  ensureMemoryFiles(globalDir, projectDir || undefined)

  const targetPath = params.scope === 'global'
    ? join(globalDir, 'PITFALLS.md')
    : join(projectDir, 'PITFALLS.md')

  let content = readSafe(targetPath) || '# 踩坑与防错铁律 (PITFALLS)\n'
  const categoryHeader = `## ${params.category.trim()}`
  const rule = params.rule.trim()
  const ruleBullet = `- ${rule}`

  // 幂等防重：按整行精确比较，不用子串包含。
  // 子串判定会把「新规则是某条长规则的片段」误判成重复，静默丢掉这条规则。
  // 剥掉行首的 bullet / 序号再比，覆盖用户手改成 * 或 1. 的情况；行尾统一后再比。
  const bareLine = (line: string): string =>
    line.trim().replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '')
  const normalizedLines = content.replace(/\r\n?/g, '\n').split('\n')
  // 超长不拒写，但把提醒带回给调用方：AI 只有收到反馈，下一次写入才会主动压缩
  const ruleChars = Array.from(rule).length
  const warning = ruleChars > RULE_SOFT_MAX
    ? `单条规则 ${ruleChars} 字，超过建议上限 ${RULE_SOFT_MAX} 字（已写入）；请压缩为「触发场景 + 必须遵守的规则」，现象与排查过程写入 tasks/ 归档`
    : undefined
  if (normalizedLines.some((line) => bareLine(line) === rule)) {
    return { ok: true, path: targetPath, warning, usage: { chars: Array.from(content).length } }
  }

  // 按整行匹配分类标题：子串 replace 会把「## 环境与构建」插进「### 环境与构建」或
  // 「## 环境与构建 补充」中间，产出坏掉的 Markdown。
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = normalizedLines
  const at = lines.findIndex((line) => line.trim() === categoryHeader)
  if (at >= 0) {
    lines.splice(at + 1, 0, ruleBullet)
  } else {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('')
    lines.push(categoryHeader, ruleBullet, '')
  }
  content = lines.join(eol)

  writeFileAtomic(targetPath, content)
  return { ok: true, path: targetPath, warning, usage: { chars: Array.from(content).length } }
}

/**
 * 直接保存 PITFALLS.md 的纯文本内容（供前端页面编辑）。
 *
 * baseVersion 是页面打开时读到的内容 sha1，必填：页面停留期间 AI 可能已经追加过规则，
 * 不校验就会把新规则整文件覆盖掉。冲突时不写盘，把最新内容回给页面让用户决定。
 */
export function savePitfallsContent(
  cfg: AppConfig,
  params: { workDir?: string; scope: 'global' | 'project'; content: string; baseVersion: string }
): MemorySaveResult {
  if (params.scope === 'project' && !params.workDir?.trim()) return { ok: false, code: 'NO_WORKDIR' }
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = params.workDir ? resolveProjectMemoryDir(cfg, params.workDir) : ''
  ensureMemoryFiles(globalDir, projectDir || undefined)

  const targetPath = params.scope === 'global'
    ? join(globalDir, 'PITFALLS.md')
    : join(projectDir, 'PITFALLS.md')

  const current = readSafe(targetPath)
  const latestVersion = versionOf(current)
  if (params.baseVersion !== latestVersion) {
    return { ok: false, code: 'MEMORY_CONFLICT', latestContent: current, latestVersion }
  }

  writeFileAtomic(targetPath, params.content)
  return { ok: true, version: versionOf(params.content) }
}

/** 读取全局用户画像 */
export function getUserProfile(cfg: AppConfig): string {
  ensureMemoryFiles(resolveGlobalMemoryDir(cfg))
  return readSafe(join(resolveGlobalMemoryDir(cfg), 'USER.md'))
}

/**
 * 保存用户画像（页面手动编辑）。
 * 与 PITFALLS 不同，画像只由人确认后写入，所以这里不做长度拦截，超长由页面标红提示。
 */
export function saveUserProfile(
  cfg: AppConfig,
  params: { content: string; baseVersion: string }
): MemorySaveResult {
  const globalDir = resolveGlobalMemoryDir(cfg)
  ensureMemoryFiles(globalDir)
  const path = join(globalDir, 'USER.md')
  const current = readSafe(path)
  const latestVersion = versionOf(current)
  if (params.baseVersion !== latestVersion) {
    return { ok: false, code: 'MEMORY_CONFLICT', latestContent: current, latestVersion }
  }
  writeFileAtomic(path, params.content)
  return { ok: true, version: versionOf(params.content) }
}

/** 把一条画像按分类追加进 USER.md（采纳候选时使用），整行去重 */
function appendUserProfile(cfg: AppConfig, category: string, content: string): void {
  const globalDir = resolveGlobalMemoryDir(cfg)
  ensureMemoryFiles(globalDir)
  const path = join(globalDir, 'USER.md')
  const text = readSafe(path) || '# 用户画像 (User Profile)\n'
  const header = `## ${category}`
  // 候选正文可能带换行，画像里必须压成一条，否则去重与 Markdown 结构都会坏
  const flat = content.replace(/\s*\n\s*/g, ' ').trim()
  const bullet = `- ${flat}`
  const bareLine = (line: string): string =>
    line.trim().replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '')
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (lines.some((line) => bareLine(line) === flat)) return
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const at = lines.findIndex((line) => line.trim() === header)
  if (at >= 0) {
    lines.splice(at + 1, 0, bullet)
  } else {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
    lines.push('', header, bullet, '')
  }
  writeFileAtomic(path, lines.join(eol))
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
  ensureMemoryFiles(globalDir, workDir ? resolveProjectMemoryDir(cfg, workDir) : undefined)
  return addCandidate(globalDir, workDir ? resolveProjectMemoryDir(cfg, workDir) : '', input)
}

/** 列出全局 + 当前项目的候选 */
export function getMemoryCandidates(cfg: AppConfig, workDir: string): MemoryCandidate[] {
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = workDir ? resolveProjectMemoryDir(cfg, workDir) : ''
  ensureMemoryFiles(globalDir, projectDir || undefined)
  return listCandidates(globalDir, projectDir)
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
  ensureMemoryFiles(globalDir, projectDir || undefined)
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
      appendUserProfile(cfg, category, candidate.content)
    } else if (candidate.kind === 'pitfall') {
      const result = addOrUpdatePitfall(cfg, {
        workDir: params.workDir,
        category: candidate.category || '其他经验',
        rule: candidate.content,
        scope: candidate.scope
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
  ensureMemoryFiles(resolveGlobalMemoryDir(cfg), projectDir)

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
  ensureMemoryFiles(resolveGlobalMemoryDir(cfg), projectDir)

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
  ensureMemoryFiles(resolveGlobalMemoryDir(cfg), projectDir)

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
  const tagList = summary.tags.map((t) => `\`${t}\``).join(', ')
  const indexLine = `| ${today} | ${tagList} | ${summary.oneLineSummary.replace(/\|/g, '/')} | \`tasks/${fileName}\` |\n`
  writeFileAtomic(indexPath, indexContent.trimEnd() + '\n' + indexLine)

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
