// CLI 精简待确认提案：AI 提交的整组替换先落盘，用户在记忆页确认后才真正写入。
//
// 全部是同步读写：Node 单线程下「读旧提案 → 合并 → 原子写入」之间不能插入 await，
// 否则同一目标的连续 merge 批次会互相覆盖。调用方（bridge / IPC）只负责参数解析。
import { randomUUID } from 'crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'fs'
import { basename, join } from 'path'
import type {
  AppConfig,
  MemoryEntry,
  MemoryEntryInput,
  MemoryOptimizeApplyResult,
  MemoryOptimizeEntryDiff,
  MemoryOptimizeProposal,
  MemoryOptimizeProposalView,
  MemoryOptimizeTarget,
  MemoryOptimizeTaskDiff
} from '../../shared/types'
import { canonWorkDir } from '../cli/env'
import { getDataDirectory } from '../config/dataDirectory'
import { writeFileAtomic } from './atomic'
import { RULE_HARD_MAX } from './limits'
import { resolveProjectMemoryDir } from './paths'
import { listEntries, replaceAllMemoryEntries, replaceTaskArchives } from './service'
import { normalizeEntryCategory, normalizeEntryContent } from './store'

/** 提案文件名只允许这些字符：读取前必须过一遍，防止路径穿越 */
const PROPOSAL_ID = /^[A-Za-z0-9-]{1,64}$/
const PROPOSAL_FILE = /^([A-Za-z0-9-]{1,64})\.json$/
/** 与 replaceTaskArchives 保持一致的单次上限 */
const MAX_TASK_FILES = 200
const MAX_TASK_CONTENT_CHARS = 200_000
/** 提案文件读取上限：正常提案受上面的条数/字数约束，这里只挡外部塞进来的超大文件阻塞主进程 */
const MAX_PROPOSAL_BYTES = 16 * 1024 * 1024

export interface StageOptimizeProposalResult {
  proposal: MemoryOptimizeProposal
  /** 本次提交预计写入的条目/文件数 */
  count: number
  /** 按暂存时实时数据估算的删除数 */
  deleted: number
}

function proposalsDir(): string {
  return join(getDataDirectory(), 'memory', 'proposals')
}

function isSafeProposalId(value: unknown): value is string {
  return typeof value === 'string' && PROPOSAL_ID.test(value)
}

function targetKeyOf(target: MemoryOptimizeTarget): string {
  return target.target === 'tasks' ? 'tasks' : `entries:${target.scope}:${target.kind}`
}

function isTargetValid(value: unknown): value is MemoryOptimizeTarget {
  if (!value || typeof value !== 'object') return false
  const target = value as { target?: unknown; scope?: unknown; kind?: unknown }
  if (target.target === 'tasks') return true
  // 全局规则层已移除：条目精简只对项目防错规则开放
  return target.target === 'entries' && target.scope === 'project' && target.kind === 'pitfall'
}

function proposalPath(id: string): string {
  return join(proposalsDir(), `${id}.json`)
}

function isValidEntryInput(value: unknown): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as { content?: unknown }).content === 'string'
  )
}

function isValidTaskFile(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const file = value as { name?: unknown; content?: unknown }
  return typeof file.name === 'string' && typeof file.content === 'string'
}

/** 读取并校验一份提案：结构损坏时返回 undefined，由调用方跳过或报「不存在」 */
function readProposalFile(id: string): MemoryOptimizeProposal | undefined {
  if (!isSafeProposalId(id)) return undefined
  const path = proposalPath(id)
  if (!existsSync(path)) return undefined
  try {
    if (statSync(path).size > MAX_PROPOSAL_BYTES) {
      console.error(`跳过超大的精简提案文件（${id}）：超过 ${MAX_PROPOSAL_BYTES} 字节`)
      return undefined
    }
  } catch (error) {
    console.error(`读取精简提案大小失败（${id}）`, error)
    return undefined
  }
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (error) {
    console.error(`读取精简提案失败（${id}）：文件不是合法 JSON`, error)
    return undefined
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
  const p = data as Partial<MemoryOptimizeProposal>
  if (p.id !== id || !isSafeProposalId(p.id)) return undefined
  if (typeof p.workDir !== 'string' || !p.workDir.trim()) return undefined
  if (!isTargetValid(p.target)) return undefined
  if (typeof p.sessionId !== 'string') return undefined
  if (typeof p.createdAt !== 'number' || typeof p.updatedAt !== 'number') return undefined
  if (p.target.target === 'entries' && (!Array.isArray(p.entries) || !p.entries.every(isValidEntryInput))) {
    return undefined
  }
  if (p.target.target === 'tasks' && (!Array.isArray(p.files) || !p.files.every(isValidTaskFile))) {
    return undefined
  }
  return {
    ...p,
    entries: Array.isArray(p.entries) ? p.entries : undefined,
    files: Array.isArray(p.files) ? p.files : undefined,
    mode: p.mode === 'merge' ? 'merge' : p.mode === 'replace' ? 'replace' : undefined,
    clearedAll: p.clearedAll === true
  } as MemoryOptimizeProposal
}

/** 同一工作目录 + 同一目标只能有一份待确认提案；后到的提交合并进旧提案 */
function findPendingProposal(workDir: string, target: MemoryOptimizeTarget): MemoryOptimizeProposal | undefined {
  const canon = canonWorkDir(workDir)
  const key = targetKeyOf(target)
  for (const proposal of listOptimizeProposals(workDir)) {
    if (canonWorkDir(proposal.workDir) !== canon) continue
    if (targetKeyOf(proposal.target) !== key) continue
    return proposal
  }
  return undefined
}

function listProposalFiles(): string[] {
  const dir = proposalsDir()
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
  } catch (error) {
    console.error('读取精简提案目录失败', error)
    return []
  }
}

/** 列出当前工作目录的待确认提案（按 updatedAt 倒序）；坏文件跳过，不能整页抛错 */
export function listOptimizeProposals(workDir: string): MemoryOptimizeProposal[] {
  const canon = canonWorkDir(workDir)
  const out: MemoryOptimizeProposal[] = []
  for (const name of listProposalFiles()) {
    const match = PROPOSAL_FILE.exec(name)
    if (!match) continue
    const proposal = readProposalFile(match[1])
    if (!proposal) {
      console.error(`跳过损坏的精简提案文件：${name}`)
      continue
    }
    if (canonWorkDir(proposal.workDir) !== canon) continue
    out.push(proposal)
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 读写提案：只允许操作属于当前工作目录的提案 */
function readOwnedProposal(workDir: string, id: string): MemoryOptimizeProposal {
  if (!isSafeProposalId(id)) throw new Error('提案 id 不合法：只允许字母、数字与连字符')
  const proposal = readProposalFile(id)
  if (!proposal) throw new Error('提案不存在或已被应用/放弃')
  if (canonWorkDir(proposal.workDir) !== canonWorkDir(workDir)) {
    throw new Error('该提案属于其它工作目录，不能在当前目录操作')
  }
  return proposal
}

/** 条目入参校验与清洗：与 store 的整组替换保持同一口径（折叠空白、去标签前缀、去重） */
function normalizeEntries(raw: unknown, target: MemoryOptimizeTarget): MemoryEntryInput[] {
  if (target.target !== 'entries') throw new Error('目标不是条目，不能提交 entries')
  if (!Array.isArray(raw)) throw new Error('entries 必须是数组')
  if (raw.length > 300) throw new Error('单次最多提交 300 条条目')
  const planned: MemoryEntryInput[] = []
  const usedIds = new Set<string>()
  const plannedContents = new Set<string>()
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`entries[${index}] 必须是对象`)
    }
    const entry = item as Record<string, unknown>
    if (typeof entry.content !== 'string') {
      throw new Error(`entries[${index}].content 必须是字符串`)
    }
    if (entry.id != null && typeof entry.id !== 'string') {
      throw new Error(`entries[${index}].id 必须是字符串`)
    }
    if (entry.category != null && typeof entry.category !== 'string') {
      throw new Error(`entries[${index}].category 必须是字符串`)
    }
    const content = normalizeEntryContent(entry.content)
    if (!content) continue
    if (content.length > RULE_HARD_MAX) {
      throw new Error(`entries[${index}].content 过长（上限 ${RULE_HARD_MAX} 字）`)
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (id && usedIds.has(id)) continue
    if (plannedContents.has(content)) continue
    if (id) usedIds.add(id)
    plannedContents.add(content)
    planned.push({
      ...(id ? { id } : {}),
      scope: target.scope,
      kind: target.kind,
      category: normalizeEntryCategory(target.kind, entry.category),
      content
    })
  }
  if (raw.length > 0 && planned.length === 0) {
    throw new Error('提交里没有有效条目（缺正文或字段名不对），已拒绝替换')
  }
  return planned
}

/** 任务归档文件名校验：与 replaceTaskArchives 同一套规则 */
function validateTaskFiles(raw: unknown): Map<string, string> {
  if (!Array.isArray(raw)) throw new Error('files 必须是数组')
  if (raw.length > MAX_TASK_FILES) throw new Error(`单次最多回写 ${MAX_TASK_FILES} 个归档文件`)
  const submitted = new Map<string, string>()
  for (const item of raw) {
    const name = item && typeof item === 'object' ? String((item as { name?: unknown }).name ?? '').trim() : ''
    const content = item && typeof item === 'object' ? (item as { content?: unknown }).content : undefined
    if (!name || name !== basename(name) || /[\\/:*?"<>|\r\n]/.test(name)) {
      throw new Error(`文件名不合法：${name || '（空）'}`)
    }
    if (!name.toLowerCase().endsWith('.md') || name.toLowerCase() === 'index.md') {
      throw new Error(`文件名必须以 .md 结尾且不能是 INDEX.md：${name}`)
    }
    if (typeof content !== 'string' || !content.trim()) throw new Error(`文件正文不能为空：${name}`)
    if (Array.from(content).length > MAX_TASK_CONTENT_CHARS) {
      throw new Error(`文件正文过长（上限 20 万字）：${name}`)
    }
    if (submitted.has(name)) throw new Error(`文件名重复：${name}`)
    submitted.set(name, content)
  }
  return submitted
}

/** tasks/ 下真正承载归档的文件名（不含 INDEX.md）；读不到目录时直接报错，不能当成空目录 */
function listTaskFileNames(projectDir: string): string[] {
  const dir = join(projectDir, 'tasks')
  if (!existsSync(dir)) return []
  // 静默返回空数组会让暂存把「读不到」误判成「本来就没有旧归档」：空提交校验、删除计数、
  // 对比里的 removed 都会跟着错。与 apply 侧 replaceTaskArchives 一样，宁可整单取消。
  return readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith('.md') && name.toLowerCase() !== 'index.md')
    .sort()
}

/** 条目对比：id 优先、正文相同次之匹配；未匹配的提交为 added，未匹配的旧条目为 removed */
function matchEntryDiffs(before: MemoryEntry[], after: MemoryEntryInput[]): MemoryOptimizeEntryDiff[] {
  const used = new Set<number>()
  const byId = new Map<string, number>()
  before.forEach((entry, index) => byId.set(entry.id, index))
  const diffs: MemoryOptimizeEntryDiff[] = []
  for (const item of after) {
    let index = -1
    if (item.id && byId.has(item.id) && !used.has(byId.get(item.id)!)) index = byId.get(item.id)!
    if (index < 0) {
      const content = (item.content ?? '').trim()
      index = before.findIndex((entry, i) => !used.has(i) && (entry.content ?? '').trim() === content)
    }
    if (index >= 0) {
      used.add(index)
      const previous = before[index]
      const unchanged =
        (previous.content ?? '').trim() === (item.content ?? '').trim() &&
        (previous.category ?? '') === (item.category ?? '')
      diffs.push({ status: unchanged ? 'kept' : 'updated', before: previous, after: item })
    } else {
      diffs.push({ status: 'added', after: item })
    }
  }
  before.forEach((entry, index) => {
    if (!used.has(index)) diffs.push({ status: 'removed', before: entry })
  })
  return diffs
}

interface TaskBeforeFile {
  name: string
  size?: number
  content?: string
}

function readTaskBeforeFiles(projectDir: string): TaskBeforeFile[] {
  const dir = join(projectDir, 'tasks')
  const out: TaskBeforeFile[] = []
  for (const name of listTaskFileNames(projectDir)) {
    const full = join(dir, name)
    let size: number | undefined
    try {
      size = statSync(full).size
    } catch {
      size = undefined
    }
    let content: string | undefined
    try {
      content = readFileSync(full, 'utf-8')
    } catch {
      // 读失败时仍保留 size；对比状态按 updated 处理，不能假装未改动
      content = undefined
    }
    out.push({ name, size, content })
  }
  return out
}

/** 任务对比：同名匹配；replace 模式下未提交的旧文件为 removed，merge 下保留为 unchanged */
function matchTaskDiffs(
  before: TaskBeforeFile[],
  files: { name: string; content: string }[],
  mode: 'merge' | 'replace'
): MemoryOptimizeTaskDiff[] {
  const afterByName = new Map(files.map((file) => [file.name, file.content]))
  const beforeNames = new Set(before.map((file) => file.name))
  const diffs: MemoryOptimizeTaskDiff[] = []
  for (const file of files) {
    const previous = before.find((item) => item.name === file.name)
    const afterSize = Buffer.byteLength(file.content, 'utf-8')
    if (!previous) {
      diffs.push({ status: 'added', name: file.name, afterSize, afterContent: file.content })
      continue
    }
    if (previous.content !== undefined && previous.content === file.content) {
      diffs.push({
        status: 'unchanged',
        name: file.name,
        beforeSize: previous.size,
        afterSize,
        beforeContent: previous.content
      })
      continue
    }
    diffs.push({
      status: 'updated',
      name: file.name,
      beforeSize: previous.size,
      afterSize,
      ...(previous.content !== undefined ? { beforeContent: previous.content } : {}),
      afterContent: file.content
    })
  }
  for (const previous of before) {
    if (afterByName.has(previous.name)) continue
    if (mode === 'merge') {
      diffs.push({
        status: 'unchanged',
        name: previous.name,
        beforeSize: previous.size,
        ...(previous.content !== undefined ? { beforeContent: previous.content } : {})
      })
    } else {
      diffs.push({
        status: 'removed',
        name: previous.name,
        beforeSize: previous.size,
        ...(previous.content !== undefined ? { beforeContent: previous.content } : {})
      })
    }
  }
  return diffs
}

/**
 * 暂存一次精简提交：同一 (workDir, target) 已有提案时合并，id 与 createdAt 不变。
 * 返回本批次的 count 与按实时数据估算的 deleted，供 AI 汇报。
 */
export function stageOptimizeProposal(
  cfg: AppConfig,
  workDir: string,
  params: {
    sessionId: string
    target: MemoryOptimizeTarget
    entries?: unknown
    files?: unknown
    mode?: 'merge' | 'replace'
    clearedAll?: boolean
  }
): StageOptimizeProposalResult {
  const trimmedWorkDir = (workDir || '').trim()
  if (!trimmedWorkDir) throw new Error('缺少 workDir：精简提案没有写入')
  const now = Date.now()
  const existing = findPendingProposal(trimmedWorkDir, params.target)

  if (params.target.target === 'entries') {
    const entries = normalizeEntries(params.entries, params.target)
    const before = listEntries(cfg, trimmedWorkDir, { scope: params.target.scope, kind: params.target.kind })
    // 空提交会清空整组：必须显式 confirmDeleteAll，否则和应用阶段的校验一样会被拒绝
    if (entries.length === 0 && before.length > 0 && params.clearedAll !== true) {
      throw new Error(`entries 为空会清空整组 ${before.length} 条规则；确需清空请显式传 confirmDeleteAll=true`)
    }
    const diffs = matchEntryDiffs(before, entries)
    const deleted = diffs.filter((diff) => diff.status === 'removed').length
    const proposal: MemoryOptimizeProposal = {
      id: existing?.id ?? randomUUID(),
      workDir: existing?.workDir ?? trimmedWorkDir,
      sessionId: params.sessionId,
      target: params.target,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      entries,
      clearedAll: params.clearedAll === true
    }
    writeFileAtomic(proposalPath(proposal.id), JSON.stringify(proposal, null, 2))
    return { proposal, count: entries.length, deleted }
  }

  const mode: 'merge' | 'replace' = params.mode === 'merge' ? 'merge' : 'replace'
  const submitted = validateTaskFiles(params.files)
  const projectDir = resolveProjectMemoryDir(cfg, trimmedWorkDir)
  const oldFiles = listTaskFileNames(projectDir)
  if (submitted.size === 0) {
    if (mode === 'merge') throw new Error('mode=merge 至少需要提交一个要覆盖或新增的归档文件')
    if (oldFiles.length > 0 && params.clearedAll !== true) {
      throw new Error(`files 为空会删除全部 ${oldFiles.length} 个归档；确需清空请显式传 confirmDeleteAll=true`)
    }
  }

  // merge 是在旧提案上叠加：若旧提案本身是「清空全部」（clearedAll=true），叠加后 mode 会变成
  // merge、clearedAll 被置 false，用户的清空意图会在无提示的情况下反转。直接拒绝，先处理旧提案。
  if (mode === 'merge' && existing?.target.target === 'tasks' && existing.clearedAll === true) {
    throw new Error('已有待确认的「清空全部归档」提案；请先在记忆页应用或放弃它，再提交合并批次')
  }
  // 同目标合并：merge 在旧提案文件集上逐名覆盖；replace 直接替换整组
  const merged = new Map<string, string>()
  if (mode === 'merge' && existing?.target.target === 'tasks') {
    for (const file of existing.files ?? []) merged.set(file.name, file.content)
  }
  for (const [name, content] of submitted) merged.set(name, content)
  const files = [...merged.entries()].map(([name, content]) => ({ name, content }))
  const clearedAll = mode === 'merge' ? false : params.clearedAll === true
  const proposal: MemoryOptimizeProposal = {
    id: existing?.id ?? randomUUID(),
    workDir: existing?.workDir ?? trimmedWorkDir,
    sessionId: params.sessionId,
    target: params.target,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    files,
    mode,
    clearedAll
  }
  writeFileAtomic(proposalPath(proposal.id), JSON.stringify(proposal, null, 2))
  const deleted = mode === 'merge' ? 0 : oldFiles.filter((name) => !submitted.has(name)).length
  return { proposal, count: submitted.size, deleted }
}

/** 打开提案对比：before 一律取打开时的实时数据，不用暂存时的快照 */
export function viewOptimizeProposal(cfg: AppConfig, workDir: string, id: string): MemoryOptimizeProposalView {
  const proposal = readOwnedProposal(workDir, id)
  if (proposal.target.target === 'entries') {
    const before = listEntries(cfg, workDir, { scope: proposal.target.scope, kind: proposal.target.kind })
    const entries = matchEntryDiffs(before, proposal.entries ?? [])
    const counts = { kept: 0, updated: 0, added: 0, removed: 0 }
    for (const diff of entries) counts[diff.status] += 1
    return { proposal, entries, counts }
  }
  const before = readTaskBeforeFiles(resolveProjectMemoryDir(cfg, workDir))
  const tasks = matchTaskDiffs(before, proposal.files ?? [], proposal.mode === 'merge' ? 'merge' : 'replace')
  const counts = { kept: 0, updated: 0, added: 0, removed: 0 }
  for (const diff of tasks) {
    if (diff.status === 'unchanged') counts.kept += 1
    else counts[diff.status] += 1
  }
  return { proposal, tasks, counts }
}

function applyFailure(code: string | undefined, message: string | undefined): string {
  const reason =
    code === 'BAD_REQUEST'
      ? '参数校验未通过'
      : code === 'NO_WORKDIR'
        ? '缺少工作目录'
        : code === 'MEMORY_WRITE_FAILED'
          ? '记忆库写入失败'
          : '写入失败'
  return `应用失败（${reason}）：${message || '未知原因'}`
}

/** 用户确认后应用提案：只有写入成功才删除提案文件，失败保留并返回可读原因 */
export function applyOptimizeProposal(
  cfg: AppConfig,
  workDir: string,
  id: string,
  expectedUpdatedAt?: number
): MemoryOptimizeApplyResult {
  let proposal: MemoryOptimizeProposal
  try {
    proposal = readOwnedProposal(workDir, id)
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '提案读取失败' }
  }
  // 打开对比后同一精简会话可能又提交了新的合并批次：界面上的对比已经过期，
  // 此时直接写会出现「用户确认的是旧内容、落盘的是新内容」。要求重新打开对比。
  if (typeof expectedUpdatedAt === 'number' && expectedUpdatedAt !== proposal.updatedAt) {
    return { ok: false, code: 'STALE', message: '提案已被新的提交更新，请重新打开对比确认后再应用' }
  }

  // 提案是空集合（精简后全部删除）时，用户点「同意」本身就是清空授权；不能再依赖暂存时的
  // clearedAll 快照，否则暂存后分组/目录里又出现新数据时，同意后仍会被安全阀拒绝。
  const confirmsClear =
    proposal.clearedAll === true ||
    (proposal.target.target === 'entries'
      ? (proposal.entries?.length ?? 0) === 0
      : (proposal.files?.length ?? 0) === 0)

  let result: { ok: boolean; written?: number; deleted?: number; code?: string; message?: string }
  if (proposal.target.target === 'entries') {
    const replaced = replaceAllMemoryEntries(cfg, {
      workDir,
      scope: proposal.target.scope,
      kind: proposal.target.kind,
      entries: proposal.entries ?? [],
      confirmDeleteAll: confirmsClear,
      confirmLargeDelete: true
    })
    result = { ok: replaced.ok, written: replaced.count, deleted: replaced.deleted, code: replaced.code, message: replaced.message }
  } else {
    const replaced = replaceTaskArchives(cfg, {
      workDir,
      files: proposal.files ?? [],
      mode: proposal.mode === 'merge' ? 'merge' : 'replace',
      confirmDeleteAll: confirmsClear,
      confirmLargeDelete: true
    })
    result = {
      ok: replaced.ok,
      written: replaced.written,
      deleted: replaced.deleted,
      message: replaced.message
    }
  }

  if (!result.ok) {
    return { ok: false, message: applyFailure(result.code, result.message) }
  }
  try {
    unlinkSync(proposalPath(proposal.id))
    // writeFileAtomic 覆盖写会留一份 .bak：提案结束后一并清掉，否则会随提交次数累积
    rmSync(`${proposalPath(proposal.id)}.bak`, { force: true })
  } catch (error) {
    console.error(`精简提案已应用但文件删除失败（${proposal.id}）`, error)
    return {
      ok: true,
      written: result.written,
      deleted: result.deleted,
      message: '数据已写入，但提案文件删除失败；请稍后在记忆页「放弃」这份提案'
    }
  }
  return { ok: true, written: result.written, deleted: result.deleted }
}

/** 放弃提案：只删提案文件，不动记忆数据 */
export function discardOptimizeProposal(workDir: string, id: string): { ok: boolean; message?: string } {
  try {
    const proposal = readOwnedProposal(workDir, id)
    unlinkSync(proposalPath(proposal.id))
    rmSync(`${proposalPath(proposal.id)}.bak`, { force: true })
    return { ok: true }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '提案删除失败' }
  }
}
