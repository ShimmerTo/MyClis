import { closeSync, existsSync, openSync, readSync, statSync } from 'fs'
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path'
import { conflictKindOf } from '../../shared/git'
import type {
  GitActResult,
  GitConflictContent,
  GitConflictFile,
  GitConflictKind,
  GitConflictMode,
  GitMergeState,
  GitResolveResult,
  GitResolveSide
} from '../../shared/types'
import { parsePorcelain } from './changes'
import { gitMessage, gitRun } from './exec'
import { merge3 } from './merge3'

/** 合并编辑器单文件上限：超过只允许整体采用一侧 */
const MAX_MERGE_BYTES = 2_000_000
/** 三方合并的行数上限：再大逐块操作也会卡 */
const MAX_MERGE_LINES = 30_000

async function repoRootOf(workDir: string): Promise<string | null> {
  try {
    return (await gitRun(['rev-parse', '--show-toplevel'], workDir, { timeout: 5000 })).trim() || null
  } catch {
    return null
  }
}

/** 冲突清单：只保留未合并条目，含双方均已删除 */
export async function listConflicts(workDir: string): Promise<GitConflictFile[]> {
  const out = await gitRun(
    ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--', '.'],
    workDir,
    { timeout: 15_000 }
  )
  const list: GitConflictFile[] = []
  for (const file of parsePorcelain(out)) {
    const conflictKind = conflictKindOf(file.x, file.y)
    if (!conflictKind) continue
    list.push({ ...file, conflictKind })
  }
  return list.sort((a, b) => a.path.localeCompare(b.path))
}

/** 合并 / 变基 / 拣选进行中的状态；冲突数一并返回 */
export async function mergeStateOf(workDir: string): Promise<GitMergeState> {
  const root = await repoRootOf(workDir)
  if (!root) return { state: 'none', conflicts: 0 }

  let conflicts = 0
  try {
    conflicts = (await listConflicts(workDir)).length
  } catch {
    conflicts = 0
  }

  const probe = async (name: string): Promise<boolean> => {
    try {
      const out = (await gitRun(['rev-parse', '--git-path', name], root, { timeout: 3000 })).trim()
      if (!out) return false
      return existsSync(isAbsolute(out) ? out : join(root, out))
    } catch {
      return false
    }
  }

  if ((await probe('rebase-merge')) || (await probe('rebase-apply'))) {
    return { state: 'rebase', conflicts }
  }
  if (await probe('CHERRY_PICK_HEAD')) return { state: 'cherry-pick', conflicts }
  if (await probe('REVERT_HEAD')) return { state: 'revert', conflicts }
  if (await probe('MERGE_HEAD')) return { state: 'merge', conflicts }
  return { state: 'none', conflicts }
}

/**
 * 终止进行中的合并 / 变基 / 拣选 / 还原。
 * 各操作的回退子命令不同，按当前状态挑对应的一条，不能一律 merge --abort。
 */
export async function abortMergeOf(workDir: string): Promise<GitActResult> {
  const root = await repoRootOf(workDir)
  if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
  const state = await mergeStateOf(workDir)
  const sub =
    state.state === 'merge'
      ? 'merge'
      : state.state === 'rebase'
        ? 'rebase'
        : state.state === 'cherry-pick'
          ? 'cherry-pick'
          : state.state === 'revert'
            ? 'revert'
            : ''
  if (!sub) return { ok: false, error: '当前没有进行中的合并或变基' }
  try {
    await gitRun([sub, '--abort'], root, { timeout: 60_000 })
    return { ok: true }
  } catch (e) {
    // rebase-apply 也可能是 git am 留下的：rebase --abort 失败时回退 am --abort
    if (sub === 'rebase') {
      try {
        await gitRun(['am', '--abort'], root, { timeout: 60_000 })
        return { ok: true }
      } catch {
        // 保留原始失败信息
      }
    }
    return { ok: false, error: gitMessage(e) }
  }
}

interface BlobText {
  text: string | null
  size: number | null
  tooLarge: boolean
}

/** 读取 index 某个 stage 的 blob；不存在返回 null，超上限只标记不读正文 */
async function readStage(root: string, stage: 1 | 2 | 3, path: string): Promise<BlobText> {
  const rev = `:${stage}:${path}`
  let size = 0
  try {
    const raw = (await gitRun(['cat-file', '-s', rev], root, { timeout: 15_000 })).trim()
    size = Number.parseInt(raw, 10)
  } catch {
    return { text: null, size: null, tooLarge: false }
  }
  if (!Number.isFinite(size)) return { text: null, size: null, tooLarge: false }
  if (size > MAX_MERGE_BYTES) return { text: null, size, tooLarge: true }
  try {
    return { text: await gitRun(['show', rev], root, { timeout: 20_000 }), size, tooLarge: false }
  } catch {
    return { text: null, size, tooLarge: false }
  }
}

/** 工作区当前内容（带 git 冲突标记的版本） */
async function readWorking(root: string, path: string): Promise<{ text: string | null; size: number | null }> {
  const absolute = join(root, ...path.split('/'))
  try {
    const stat = statSync(absolute)
    if (!stat.isFile()) return { text: null, size: null }
    if (stat.size > MAX_MERGE_BYTES) return { text: null, size: stat.size }
    return { text: await readFile(absolute, 'utf8'), size: stat.size }
  } catch {
    return { text: null, size: null }
  }
}

function normalize(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/** 按 LF 拆行；文末换行不额外产生空行 */
function splitLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** 双方新增类冲突没有 base，按空文件参与三方合并 */
function baseIsOptional(kind: GitConflictKind): boolean {
  return kind === 'both-added' || kind === 'added-by-us' || kind === 'added-by-them'
}

/** 冲突文件的三方内容与合并块 */
export async function conflictContent(workDir: string, path: string): Promise<GitConflictContent> {
  const root = await repoRootOf(workDir)
  if (!root) throw new Error('当前目录不在 git 仓库里')
  const files = await listConflicts(workDir)
  const file = files.find((item) => item.path === path)
  if (!file) throw new Error('该文件不在冲突清单里')

  const [base, ours, theirs, working] = await Promise.all([
    readStage(root, 1, path),
    readStage(root, 2, path),
    readStage(root, 3, path),
    readWorking(root, path)
  ])

  const binary = [base.text, ours.text, theirs.text, working.text].some((text) =>
    text ? text.includes('\u0000') : false
  )
  const tooLarge =
    base.tooLarge || ours.tooLarge || theirs.tooLarge || (working.size !== null && working.size > MAX_MERGE_BYTES)
  const source = working.text ?? ours.text ?? theirs.text ?? base.text ?? ''
  const eol: 'lf' | 'crlf' = working.text?.includes('\r\n') ? 'crlf' : 'lf'

  let mode: GitConflictMode = 'choose-side'
  if (file.conflictKind === 'both-deleted') {
    mode = 'both-deleted'
  } else if (file.conflictKind === 'deleted-by-us' || file.conflictKind === 'deleted-by-them') {
    mode = 'delete-side'
  }

  const baseText = base.text ?? (baseIsOptional(file.conflictKind) ? '' : null)
  const canMerge =
    mode === 'choose-side' && !binary && !tooLarge && baseText !== null && ours.text !== null && theirs.text !== null

  const result: GitConflictContent = {
    path,
    conflictKind: file.conflictKind,
    base: base.text === null ? null : normalize(base.text),
    ours: ours.text === null ? null : normalize(ours.text),
    theirs: theirs.text === null ? null : normalize(theirs.text),
    working: working.text === null ? null : normalize(working.text),
    binary: binary || undefined,
    truncated: tooLarge || undefined,
    eol,
    trailingNewline: source.length > 0 && source.endsWith('\n'),
    mode
  }

  if (canMerge) {
    const baseLines = splitLines(baseText ?? '')
    const oursLines = splitLines(ours.text ?? '')
    const theirsLines = splitLines(theirs.text ?? '')
    if (
      baseLines.length > MAX_MERGE_LINES ||
      oursLines.length > MAX_MERGE_LINES ||
      theirsLines.length > MAX_MERGE_LINES
    ) {
      result.mode = 'choose-side'
      result.truncated = true
      return result
    }
    result.mode = 'merge'
    result.chunks = merge3(baseLines, oursLines, theirsLines)
  } else if (mode === 'choose-side') {
    result.mode = 'choose-side'
  }

  return result
}

/**
 * 一条 git 命令一次带多少个路径：Windows 命令行上限 32767 字符，
 * 仓库根相对路径可能很长，50 条留足余量。
 */
const RESOLVE_BATCH = 50

/**
 * 分批执行批量 git 命令：整批失败时回退逐个重试，精确定位真正失败的文件。
 * 批量命令与单文件命令都是幂等的，回退时重复处理已生效的路径没有副作用。
 */
async function runBatched(
  paths: string[],
  batch: (chunk: string[]) => Promise<unknown>,
  single: (path: string) => Promise<unknown>
): Promise<{ done: string[]; failed: { path: string; error: string }[] }> {
  const done: string[] = []
  const failed: { path: string; error: string }[] = []
  for (let i = 0; i < paths.length; i += RESOLVE_BATCH) {
    const chunk = paths.slice(i, i + RESOLVE_BATCH)
    try {
      await batch(chunk)
      done.push(...chunk)
      continue
    } catch {
      // 整批失败可能只出在一个路径上：回退逐个，给出精确失败项
    }
    for (const path of chunk) {
      try {
        await single(path)
        done.push(path)
      } catch (e) {
        failed.push({ path, error: gitMessage(e) })
      }
    }
  }
  return { done, failed }
}

/**
 * 读出索引里每个未合并路径实际拥有的 stage（1 base / 2 ours / 3 theirs）。
 * 不靠 porcelain 的 XY 标签推断：同一个「双方已删除」条目在不同 git 版本可能被标成 DD 或 UD，
 * 直接看 stage 才能决定「采用哪一侧」是该检出还是该删除。
 */
async function readUnmergedStages(root: string): Promise<Map<string, Set<string>>> {
  const out = await gitRun(['ls-files', '-u', '-z'], root, { timeout: 30_000 })
  const stages = new Map<string, Set<string>>()
  for (const token of out.split('\0')) {
    // 格式：<mode> <sha> <stage>\t<path>
    const tab = token.indexOf('\t')
    if (tab < 0) continue
    const stage = token.slice(0, tab).split(' ')[2]
    if (!stage) continue
    const path = token.slice(tab + 1)
    const own = stages.get(path) ?? new Set<string>()
    own.add(stage)
    stages.set(path, own)
  }
  return stages
}

/**
 * 采用一侧或标记已解决。
 * paths 可以是冲突文件本身，也可以是冲突文件所在目录；只展开真实冲突条目，防止借接口写任意路径。
 * 目录批量按「删除 / 检出 / 暂存」各用一条批量命令，整批失败才回退逐个。
 * 双方均已删除：选边（使用我的/他们的）时按语义跳过，交给冲突页的独立分区批量删除；
 * 标记已解决时允许批量 git rm。
 */
export async function resolveConflicts(
  workDir: string,
  paths: string[],
  side: GitResolveSide
): Promise<GitResolveResult> {
  const root = await repoRootOf(workDir)
  if (!root) return { ok: false, error: '当前目录不在 git 仓库里', done: [], failed: [] }
  const conflicts = await listConflicts(workDir)
  if (conflicts.length === 0) return { ok: false, error: '当前没有冲突文件', done: [], failed: [] }

  const targets: GitConflictFile[] = []
  const seen = new Set<string>()
  for (const raw of Array.isArray(paths) ? paths : []) {
    const cleaned = String(raw).replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
    if (!cleaned) continue
    // 「.」就是仓库根：直接命中全部冲突
    const norm = cleaned === '.' ? '' : cleaned
    for (const file of conflicts) {
      const hit = norm === '' || file.path === norm || file.path.startsWith(`${norm}/`)
      if (hit && !seen.has(file.path)) {
        seen.add(file.path)
        targets.push(file)
      }
    }
  }
  if (targets.length === 0) return { ok: false, error: '没有命中冲突文件', done: [], failed: [] }

  const useOurs = side === 'ours'
  const stageOf = await readUnmergedStages(root)
  const removals: string[] = []
  const checkoutPaths: string[] = []
  const addPaths: string[] = []
  const skipped: string[] = []
  for (const file of targets) {
    const stages = stageOf.get(file.path)
    // 已经没有未合并条目（例如刚被其它人解决）：无需处理
    if (!stages || stages.size === 0) {
      skipped.push(file.path)
      continue
    }
    const oursExists = stages.has('2')
    const theirsExists = stages.has('3')
    if (!oursExists && !theirsExists) {
      // 双方都已删除：选边对它没有意义，交给冲突页的独立分区批量删除；标记已解决时直接 git rm
      if (side === 'mark') removals.push(file.path)
      else skipped.push(file.path)
      continue
    }
    if (side === 'mark') {
      addPaths.push(file.path)
      continue
    }
    // 采用的那一侧在索引里不存在，等价于保持删除
    if (useOurs ? !oursExists : !theirsExists) removals.push(file.path)
    else checkoutPaths.push(file.path)
  }

  const done: string[] = []
  const failed: { path: string; error: string }[] = []
  const batchTimeout = 120_000
  // 路径必须按字面量处理：目录/文件名里可能有 [slug]、*、? 等字符，
  // 不加 --literal-pathspecs 会被 git 当 glob，误删或误改同 glob 命中的其它文件
  const rmBatch = (chunk: string[]): Promise<unknown> =>
    gitRun(['--literal-pathspecs', 'rm', '--', ...chunk], root, { timeout: batchTimeout })
  const rmSingle = async (path: string): Promise<unknown> => {
    try {
      return await gitRun(['--literal-pathspecs', 'rm', '--', path], root)
    } catch (e) {
      // 双方均已删除时索引里可能已经没有该路径的未合并条目：没有待解决条目就直接视为已解决，
      // 只有确实还挂着 unmerged 条目才算失败
      const pending = (
        await gitRun(['--literal-pathspecs', 'ls-files', '-u', '--', path], root, { timeout: 15_000 })
      ).trim()
      if (pending) throw e
      return ''
    }
  }
  const addBatch = (chunk: string[]): Promise<unknown> =>
    gitRun(['--literal-pathspecs', 'add', '--', ...chunk], root, { timeout: batchTimeout })
  const addSingle = (path: string): Promise<unknown> =>
    gitRun(['--literal-pathspecs', 'add', '--', path], root)

  if (removals.length > 0) {
    const result = await runBatched(removals, rmBatch, rmSingle)
    done.push(...result.done)
    failed.push(...result.failed)
  }

  if (checkoutPaths.length > 0) {
    const flag = useOurs ? '--ours' : '--theirs'
    const checkoutBatch = (chunk: string[]): Promise<unknown> =>
      gitRun(['--literal-pathspecs', 'checkout', flag, '--', ...chunk], root, { timeout: batchTimeout })
    const checkoutSingle = (path: string): Promise<unknown> =>
      gitRun(['--literal-pathspecs', 'checkout', flag, '--', path], root)
    // 检出成功后再统一暂存；检出成功但暂存失败的文件要单独报出来
    const result = await runBatched(checkoutPaths, checkoutBatch, checkoutSingle)
    failed.push(...result.failed)
    if (result.done.length > 0) {
      const staged = await runBatched(result.done, addBatch, addSingle)
      done.push(...staged.done)
      failed.push(...staged.failed.map((item) => ({ ...item, error: `已切换内容但标记已解决失败：${item.error}` })))
    }
  }

  if (addPaths.length > 0) {
    const result = await runBatched(addPaths, addBatch, addSingle)
    done.push(...result.done)
    failed.push(...result.failed)
  }

  return {
    ok: failed.length === 0,
    error: failed.length > 0 ? `${failed.length} 个文件处理失败` : undefined,
    done,
    failed,
    skipped: skipped.length > 0 ? skipped : undefined
  }
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/** 目标文件现有行尾：决定保存时是否还原 CRLF */
function detectEol(absolute: string): 'lf' | 'crlf' {
  try {
    const fd = openSync(absolute, 'r')
    try {
      const buffer = Buffer.alloc(8192)
      const read = readSync(fd, buffer, 0, 8192, 0)
      return buffer.subarray(0, read).toString('utf8').includes('\r\n') ? 'crlf' : 'lf'
    } finally {
      closeSync(fd)
    }
  } catch {
    return 'lf'
  }
}

/**
 * 合并结果写回工作区。
 * 路径必须属于当前冲突清单且落在仓库根内；先写同目录临时文件再改名，避免半写坏源码。
 * markResolved=true 时顺带 git add 标记已解决。
 */
export async function saveConflictResult(
  workDir: string,
  path: string,
  content: string,
  markResolved: boolean
): Promise<GitResolveResult> {
  const root = await repoRootOf(workDir)
  if (!root) return { ok: false, error: '当前目录不在 git 仓库里', done: [], failed: [] }
  const conflicts = await listConflicts(workDir)
  const file = conflicts.find((item) => item.path === path)
  if (!file) return { ok: false, error: '该文件不在冲突清单里', done: [], failed: [] }
  if (file.conflictKind === 'both-deleted') {
    return { ok: false, error: '双方均已删除的冲突没有可写入的内容', done: [], failed: [] }
  }

  const absolute = resolve(root, ...path.split('/'))
  if (!isInside(root, absolute)) {
    return { ok: false, error: '路径越界，已拒绝写入', done: [], failed: [] }
  }
  // 词法校验防不住指向仓库外的符号链接 / 目录联接：按真实路径再比一次
  try {
    const realRoot = await realpath(root)
    const realParent = await realpath(dirname(absolute))
    if (!isInside(realRoot, join(realParent, basename(absolute)))) {
      return { ok: false, error: '路径越界，已拒绝写入', done: [], failed: [] }
    }
  } catch {
    // 目标目录尚不存在时保留词法校验结果（随后 mkdir 会建在词法安全路径下）
  }

  const normalized = normalize(content)
  const text = detectEol(absolute) === 'crlf' ? normalized.replace(/\n/g, '\r\n') : normalized
  const temp = `${absolute}.myclis-${process.pid}-${Date.now()}.tmp`
  try {
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(temp, text, 'utf8')
    await rename(temp, absolute)
  } catch (e) {
    await unlink(temp).catch(() => undefined)
    return { ok: false, error: gitMessage(e), done: [], failed: [{ path, error: gitMessage(e) }] }
  }

  if (markResolved) {
    try {
      await gitRun(['--literal-pathspecs', 'add', '--', path], root)
    } catch (e) {
      const error = `结果已保存，但标记已解决失败：${gitMessage(e)}`
      return { ok: false, error, done: [], failed: [{ path, error }] }
    }
  }

  return { ok: true, done: [path], failed: [] }
}