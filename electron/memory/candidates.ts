// 记忆候选池：AI 提炼出的画像 / 规则 / 流程先落这里，用户确认后才写进常驻记忆。
//
// 为什么要候选：用户偏好和可复用流程一旦被 AI 直接写进 USER.md，就变成"未确认的系统事实"，
// 下次会话会持续放大错误。候选池把"发现"和"采纳"分开，AI 不承担判断用户偏好的责任。
import { randomUUID } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import type { MemoryCandidate, MemoryCandidateKind } from '../../shared/types'
import { writeFileAtomic } from './atomic'
import { CANDIDATES_MAX, CANDIDATE_REJECT_COOLDOWN_DAYS } from './limits'

interface CandidateFile {
  candidates: MemoryCandidate[]
}

/** 画像只允许落在这四类里，AI 传了别的分类就归到默认桶，避免 USER.md 长出一堆一次性章节 */
export const USER_PROFILE_CATEGORIES = ['沟通与语言', '技术栈与环境', '代码与协作偏好', '明确禁止/反感'] as const
const DEFAULT_USER_CATEGORY = '代码与协作偏好'

const FILE_NAME = 'CANDIDATES.json'

/** 读取候选文件；文件存在但解析失败时返回 undefined（调用方必须拒绝回写，否则会把整池清空） */
function readFile(path: string): CandidateFile | undefined {
  if (!existsSync(path)) return { candidates: [] }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as { candidates?: unknown }
    return { candidates: Array.isArray(parsed?.candidates) ? (parsed.candidates as MemoryCandidate[]) : [] }
  } catch {
    return undefined
  }
}

function writeFile(path: string, data: CandidateFile): void {
  writeFileAtomic(path, JSON.stringify(data, null, 2))
}

function pathOf(dir: string): string {
  return join(dir, FILE_NAME)
}

/** 读取全局 + 项目候选；pending 在前，其余按创建时间倒序 */
export function listCandidates(globalDir: string, projectDir: string): MemoryCandidate[] {
  const all = [
    ...(readFile(pathOf(globalDir))?.candidates ?? []).map((item) => ({ ...item, scope: 'global' as const })),
    ...(projectDir ? (readFile(pathOf(projectDir))?.candidates ?? []).map((item) => ({ ...item, scope: 'project' as const })) : [])
  ]
  return all.sort((a, b) => {
    if (a.status !== b.status) {
      if (a.status === 'pending') return -1
      if (b.status === 'pending') return 1
    }
    return b.createdAt.localeCompare(a.createdAt)
  })
}

/** 按 id 找到候选及其所在文件；id 全局唯一 */
export function findCandidate(
  globalDir: string,
  projectDir: string,
  id: string
): { candidate: MemoryCandidate; path: string } | undefined {
  for (const dir of [globalDir, projectDir]) {
    if (!dir) continue
    const path = pathOf(dir)
    const found = readFile(path)?.candidates.find((item) => item.id === id)
    if (found) return { candidate: found, path }
  }
  return undefined
}

/** 把候选状态写回它所在的那个池子 */
export function updateCandidate(path: string, next: MemoryCandidate): boolean {
  const file = readFile(path)
  // 写不回去时必须让调用方知道，否则「内容已写、状态没写」会被报成成功
  if (!file) return false
  file.candidates = file.candidates.map((item) => (item.id === next.id ? next : item))
  writeFile(path, file)
  return true
}

/** 候选创建入参 */
export interface CandidateInput {
  kind: MemoryCandidateKind
  scope: 'global' | 'project'
  category?: string
  name?: string
  content: string
  evidence?: string
  sourceSessionId?: string
}

/** 候选创建结果 */
export type CandidateAddResult =
  | { ok: true; candidate: MemoryCandidate; deduped: boolean }
  | { ok: false; code: 'CANDIDATES_FULL' | 'BAD_REQUEST' | 'POOL_CORRUPTED'; message: string }

/**
 * 新增候选：
 * - 同 kind + 同内容已在 pending 里 → 直接返回已有条目；
 * - 同内容最近被忽略（7 天内）→ 不再打扰，返回 rejected 的旧条目；
 * - 池子满 200 → 先淘汰最老的已处理条目；全是 pending 才拒绝。
 */
export function addCandidate(
  globalDir: string,
  projectDir: string,
  input: CandidateInput
): CandidateAddResult {
  const content = input.content?.trim()
  if (!content) return { ok: false, code: 'BAD_REQUEST', message: '候选内容不能为空' }
  // 流程候选最终要变成一条命令，名字必须能过命令校验，否则采纳时才失败等于白走一遍
  const commandName = input.kind === 'skill' ? input.name?.trim() ?? '' : ''
  if (input.kind === 'skill' && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(commandName)) {
    return { ok: false, code: 'BAD_REQUEST', message: '流程候选必须提供小写字母/数字/连字符组成的 name（≤48）' }
  }

  // 画像与流程命令都是跨项目的，强制写全局池；防错规则只有项目层，忽略传入的 global
  const scope = input.kind === 'pitfall' ? 'project' : 'global'
  const dir = scope === 'global' ? globalDir : projectDir
  if (!dir) return { ok: false, code: 'BAD_REQUEST', message: '项目候选缺少工作目录' }
  const path = pathOf(dir)
  const file = readFile(path)
  // 解析失败绝不能当空池继续写：那会把用户已有的候选整池清空
  if (!file) return { ok: false, code: 'POOL_CORRUPTED', message: '候选文件损坏，请检查 CANDIDATES.json' }

  // 跨池去重只对画像成立（画像只写全局）；规则必须按 scope 分开，
  // 否则「全局已采纳同文规则」会把项目规则静默吞掉，甚至在全局池里复活项目候选。
  const pools =
    scope === 'global'
      ? [{ path: pathOf(globalDir), items: readFile(pathOf(globalDir))?.candidates ?? [] }]
      : [{ path: pathOf(projectDir), items: readFile(pathOf(projectDir))?.candidates ?? [] }]
  // 流程候选的正文相同但命令名不同，是两个不同的命令，不能被去重并掉
  const sameAsInput = (item: MemoryCandidate): boolean =>
    item.kind === input.kind &&
    item.content.trim() === content &&
    (input.kind !== 'skill' || (item.name ?? '') === commandName)
  const hitPool = pools.find((pool) => pool.items.some(sameAsInput))
  const same = hitPool?.items.find(sameAsInput)

  if (same && hitPool) {
    if (same.status === 'pending' || same.status === 'accepted') {
      return { ok: true, candidate: same, deduped: true }
    }
    const rejectedRecently =
      !!same.rejectedAt &&
      Date.now() - new Date(same.rejectedAt).getTime() < CANDIDATE_REJECT_COOLDOWN_DAYS * 24 * 3600 * 1000
    if (rejectedRecently) return { ok: true, candidate: same, deduped: true }

    // 冷却期已过：复活成待确认，否则「忽略」等于永久静默，7 天这个数字没有任何意义
    const target = readFile(hitPool.path)
    if (!target) return { ok: false, code: 'POOL_CORRUPTED', message: '候选文件损坏，请检查 CANDIDATES.json' }
    const revived: MemoryCandidate = {
      ...same,
      status: 'pending',
      createdAt: new Date().toISOString(),
      resolvedAt: undefined,
      rejectedAt: undefined
    }
    target.candidates = target.candidates.map((item) => (item.id === same.id ? revived : item))
    writeFile(hitPool.path, target)
    return { ok: true, candidate: revived, deduped: false }
  }

  // 淘汰策略：先删最老的已处理条目，绝不动待处理候选
  if (file.candidates.length >= CANDIDATES_MAX) {
    const resolved = file.candidates
      .filter((item) => item.status !== 'pending')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    if (resolved.length === 0) {
      return { ok: false, code: 'CANDIDATES_FULL', message: `候选池已满 ${CANDIDATES_MAX} 条，请先在记忆页处理` }
    }
    const drop = new Set(resolved.slice(0, file.candidates.length - CANDIDATES_MAX + 1).map((item) => item.id))
    file.candidates = file.candidates.filter((item) => !drop.has(item.id))
  }

  const category =
    input.kind === 'user-profile'
      ? (USER_PROFILE_CATEGORIES as readonly string[]).includes(input.category?.trim() ?? '')
        ? input.category!.trim()
        : DEFAULT_USER_CATEGORY
      : input.category?.trim()

  const candidate: MemoryCandidate = {
    id: randomUUID(),
    kind: input.kind,
    scope,
    category,
    name: commandName || undefined,
    content,
    evidence: input.evidence?.trim() || undefined,
    sourceSessionId: input.sourceSessionId?.trim() || undefined,
    createdAt: new Date().toISOString(),
    status: 'pending'
  }
  file.candidates.push(candidate)
  writeFile(path, file)
  return { ok: true, candidate, deduped: false }
}
