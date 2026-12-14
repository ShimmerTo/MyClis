import type {
  ChangeKind,
  GitCommitDetail,
  GitCommitFile,
  GitDiffResult,
  GitLogEntry,
  GitLogPage,
  GitLogQuery
} from '../../shared/types'
import { MAX_DIFF_BYTES, normalizeEol } from './changes'
import { gitMessage, gitRun } from './exec'

const SEP = '\x1f'
/** 日志列表用的字段格式：完整 hash / 短 hash / 标题 / 作者 / 时间 / 引用 / 父提交，用 \x1f 分隔 */
export const LOG_FORMAT = `%H${SEP}%h${SEP}%s${SEP}%an${SEP}%ad${SEP}%D${SEP}%P`
const DETAIL_FORMAT = `%H${SEP}%h${SEP}%s${SEP}%an${SEP}%ad${SEP}%P${SEP}%B`

/** 分支名 / 搜索词统一清洗：去掉换行与 NUL，避免把参数拼坏 */
function clean(value: string | undefined, max = 200): string {
  return (value ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, max)
}

/** 日志里的文件状态字母归一为变更类型 */
function statusOf(letter: string): ChangeKind | 'copied' {
  switch (letter.charAt(0)) {
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'T':
      return 'typechange'
    case 'C':
      return 'copied'
    case 'U':
      return 'conflicted'
    default:
      return 'modified'
  }
}

/** 解析一行 `%H%x1f…%D%x1f%P` 格式的日志 */
export function parseEntry(line: string): GitLogEntry | null {
  const parts = line.split(SEP)
  if (parts.length < 6) return null
  const refs = parts[5]
    .split(',')
    .map((ref) => ref.trim())
    .filter(Boolean)
  const parents = (parts[6] ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  return {
    hash: parts[0],
    shortHash: parts[1],
    subject: parts[2],
    author: parts[3],
    date: parts[4],
    refs,
    parents
  }
}

/** 校验十六进制 hash，挡住路径/选项注入 */
export function isHash(value: string): boolean {
  return /^[0-9a-f]{4,40}$/i.test(value)
}

/** 把搜索词解析成一个提交：输入是 hash 前缀时直接展示这一条 */
async function resolveHashCommit(root: string, query: string): Promise<GitLogEntry | null> {
  if (!isHash(query)) return null
  try {
    const hash = (await gitRun(['rev-parse', '--verify', '--quiet', `${query}^{commit}`], root, { timeout: 5000 })).trim()
    if (!hash) return null
    const line = (await gitRun(['show', '-s', '--date=iso-strict', `--format=${LOG_FORMAT}`, hash], root)).trim()
    return parseEntry(line)
  } catch {
    return null
  }
}

/**
 * 日志分页查询：全部分支 / 当前分支 / 指定分支，支持提交信息与作者搜索。
 * 多取一条判断是否还有下一页，不统计总数（大仓库里 count 太慢）。
 */
export async function logPage(root: string, query: GitLogQuery): Promise<GitLogPage> {
  const pageSize = Math.max(1, Math.min(200, Math.floor(query.pageSize) || 50))
  const page = Math.max(1, Math.floor(query.page) || 1)
  const text = clean(query.query)
  const author = clean(query.author)

  // 纯 hash 前缀直接定位一条，避免用户以为搜索不到
  if (text && !author) {
    const hit = await resolveHashCommit(root, text)
    if (hit) return { entries: [hit], hasMore: false }
  }

  const args = ['log', '--no-color', '--date=iso-strict', `--format=${LOG_FORMAT}`]
  if (query.scope === 'all') {
    args.push('--all')
  } else if (query.scope === 'branch' && query.branch) {
    const branch = clean(query.branch)
    if (!branch || branch.startsWith('-')) throw new Error('分支名不合法')
    args.push(branch)
  }
  if (text) {
    args.push('--fixed-strings', '-i', `--grep=${text}`)
  }
  if (author) {
    args.push('--fixed-strings', '-i', `--author=${author}`)
  }
  args.push(`--skip=${(page - 1) * pageSize}`, `--max-count=${pageSize + 1}`)

  try {
    const out = await gitRun(args, root, { timeout: 20_000 })
    const lines = out.split(/\r?\n/).filter((line) => line.length > 0)
    const entries = lines
      .slice(0, pageSize)
      .map(parseEntry)
      .filter((entry): entry is GitLogEntry => entry !== null)
    return { entries, hasMore: lines.length > pageSize }
  } catch (e) {
    throw new Error(gitMessage(e))
  }
}

/** 提交详情：完整信息 + 文件列表（merge 提交对比第一父） */
export async function commitDetail(root: string, hash: string): Promise<GitCommitDetail> {
  if (!isHash(hash)) throw new Error('提交 hash 不合法')

  let head = ''
  try {
    head = await gitRun(['show', '-s', '--date=iso-strict', `--format=${DETAIL_FORMAT}`, hash], root)
  } catch (e) {
    throw new Error(gitMessage(e))
  }
  const parts = head.split(SEP)
  if (parts.length < 6) throw new Error('无法解析提交信息')
  const parents = parts[5]
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  const body = parts.slice(6).join(SEP).trimEnd()

  const args = ['diff-tree', '--no-commit-id', '--name-status', '-r', '-M']
  if (parents.length > 0) args.push(`${hash}^1`, hash)
  else args.push('--root', hash)

  let files: GitCommitFile[] = []
  try {
    const out = await gitRun(args, root, { timeout: 20_000 })
    files = out
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line): GitCommitFile | null => {
        const fields = line.split('\t')
        if (fields.length < 2) return null
        const status = statusOf(fields[0])
        if (status === 'renamed' || status === 'copied') {
          return { path: fields[2] ?? fields[1], origPath: fields[1], status }
        }
        return { path: fields[1], status }
      })
      .filter((file): file is GitCommitFile => file !== null)
  } catch {
    // 初始提交 --root 在某些旧版本 git 上可能失败：详情仍返回，只是文件列表为空
    files = []
  }

  return {
    hash: parts[0],
    shortHash: parts[1],
    subject: parts[2],
    author: parts[3],
    date: parts[4],
    parents,
    body: body || parts[2],
    files
  }
}

interface RevText {
  text: string
  size?: number
  truncated?: boolean
}

/** 读取某个提交里的文件全文；不存在返回空串 */
async function readRev(root: string, rev: string): Promise<RevText> {
  let size: number | undefined
  try {
    const raw = (await gitRun(['cat-file', '-s', rev], root, { timeout: 15_000 })).trim()
    size = Number.parseInt(raw, 10)
  } catch {
    return { text: '' }
  }
  if (!Number.isFinite(size)) return { text: '' }
  try {
    const text = await gitRun(['show', rev], root, { timeout: 20_000 })
    if (text.length > MAX_DIFF_BYTES) {
      return { text: text.slice(0, MAX_DIFF_BYTES), size, truncated: true }
    }
    return { text, size }
  } catch {
    return { text: '', size, truncated: true }
  }
}

/**
 * 提交内单文件改动：
 * old 取第一父里的版本（初始提交没有父，给空串），new 取该提交里的版本。
 * 与工作区 diff 同一套二进制判定与截断口径。
 */
export async function commitFileDiff(
  root: string,
  hash: string,
  path: string,
  origPath?: string
): Promise<GitDiffResult> {
  if (!isHash(hash)) throw new Error('提交 hash 不合法')
  const oldPath = origPath ?? path
  const [oldRev, newRev] = await Promise.all([
    readRev(root, `${hash}^1:${oldPath}`),
    readRev(root, `${hash}:${path}`)
  ])
  const binary = oldRev.text.includes('\u0000') || newRev.text.includes('\u0000')
  return {
    path,
    oldText: binary ? '' : normalizeEol(oldRev.text),
    newText: binary ? '' : normalizeEol(newRev.text),
    binary: binary || undefined,
    truncated: oldRev.truncated || newRev.truncated || undefined,
    size: newRev.size
  }
}