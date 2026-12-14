import { closeSync, openSync, readSync, statSync } from 'fs'
import { mkdir, realpath, rename, unlink, writeFile } from 'fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path'
import type {
  ChangeKind,
  GitActResult,
  GitCompareFile,
  GitCompareFileContent,
  GitCompareList
} from '../../shared/types'
import { gitMessage, gitRun } from './exec'
import { merge3 } from './merge3'

/** 与冲突编辑器同一套上限：超过只允许整体采用一侧 */
const MAX_MERGE_BYTES = 2_000_000
const MAX_MERGE_LINES = 30_000

/** 分支名 / 引用清洗：去换行与 NUL，禁止以 - 开头 */
function cleanRef(raw: string): string | null {
  const value = String(raw ?? '')
    .replace(/[\r\n\0]/g, '')
    .trim()
  if (!value || value.startsWith('-')) return null
  return value
}

/** 仓库内相对路径清洗：统一分隔符，拒绝绝对路径、盘符段与 .. 段 */
function cleanPath(raw: string): string | null {
  const value = String(raw ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
  if (!value || value.startsWith('/')) return null
  // 盘符段（C:/…）在 Windows 上会被 path.resolve 当成新的绝对路径，必须单独拦住
  if (/^[A-Za-z]:/.test(value)) return null
  if (value.split('/').some((part) => part === '' || part === '.' || part === '..')) return null
  return value
}

async function currentBranchName(root: string): Promise<string> {
  try {
    return (await gitRun(['symbolic-ref', '--short', '-q', 'HEAD'], root, { timeout: 3000 })).trim() || 'HEAD'
  } catch {
    return 'HEAD'
  }
}

async function mergeBaseOf(root: string, right: string): Promise<string | null> {
  try {
    const out = (await gitRun(['merge-base', 'HEAD', right], root, { timeout: 10_000 })).trim()
    return out || null
  } catch {
    return null
  }
}

/** 状态字母归一为变更类型 */
function statusOf(letter: string): ChangeKind | 'copied' {
  switch (letter) {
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
    default:
      return 'modified'
  }
}

/** 当前分支（HEAD）与指定分支的差异文件清单；base 是两者共同祖先 */
export async function compareBranchList(root: string, rawRight: string): Promise<GitCompareList> {
  const right = cleanRef(rawRight)
  if (!right) throw new Error('对比分支名不合法')
  try {
    await gitRun(['rev-parse', '--verify', '--quiet', `${right}^{commit}`], root, { timeout: 5000 })
  } catch {
    throw new Error(`分支 ${right} 不存在`)
  }

  const left = await currentBranchName(root)
  const base = await mergeBaseOf(root, right)
  const from = base ?? 'HEAD'

  const out = await gitRun(['diff', '--name-status', '-z', '-M', from, right], root, { timeout: 20_000 })
  const parts = out.split('\0')
  const files: GitCompareFile[] = []
  let index = 0
  while (index < parts.length) {
    const status = parts[index]
    if (!status) {
      index += 1
      continue
    }
    const letter = status.charAt(0)
    if (letter === 'R' || letter === 'C') {
      const origPath = parts[index + 1]
      const path = parts[index + 2]
      index += 3
      if (!path) break
      files.push({ path, origPath, status: letter === 'R' ? 'renamed' : 'copied' })
      continue
    }
    const path = parts[index + 1]
    index += 2
    if (!path) break
    files.push({ path, status: statusOf(letter) })
  }

  return { left, right, base, files }
}

interface BlobText {
  text: string | null
  size: number | null
  tooLarge: boolean
}

/** 读取某个引用下文件的内容；文件不存在返回 null，超上限只标记不读正文 */
async function readBlob(root: string, rev: string, path: string): Promise<BlobText> {
  const spec = `${rev}:${path}`
  let size = 0
  try {
    size = Number.parseInt((await gitRun(['cat-file', '-s', spec], root, { timeout: 15_000 })).trim(), 10)
  } catch {
    return { text: null, size: null, tooLarge: false }
  }
  if (!Number.isFinite(size)) return { text: null, size: null, tooLarge: false }
  if (size > MAX_MERGE_BYTES) return { text: null, size, tooLarge: true }
  try {
    return { text: await gitRun(['show', spec], root, { timeout: 20_000 }), size, tooLarge: false }
  } catch {
    return { text: null, size, tooLarge: false }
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

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/** 目标文件现有行尾：决定应用结果时是否还原 CRLF */
function detectEol(absolute: string): 'lf' | 'crlf' {
  try {
    if (!statSync(absolute).isFile()) return 'lf'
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
 * 分支对比单文件的三方内容：base = merge-base，left = 当前分支（HEAD），right = 对比分支。
 * 三方都是文本且不太大时给出逐块合并结果；否则 chunks 缺省，只能整体选一侧。
 */
export async function compareBranchFile(
  root: string,
  rawRight: string,
  rawPath: string
): Promise<GitCompareFileContent> {
  const right = cleanRef(rawRight)
  if (!right) throw new Error('对比分支名不合法')
  const path = cleanPath(rawPath)
  if (!path) throw new Error('文件路径不合法')
  try {
    await gitRun(['rev-parse', '--verify', '--quiet', `${right}^{commit}`], root, { timeout: 5000 })
  } catch {
    throw new Error(`分支 ${right} 不存在`)
  }

  // 重命名条目：base 与当前分支在旧路径上，对比分支在新路径上
  const list = await compareBranchList(root, right)
  const entry = list.files.find((item) => item.path === path)
  const leftPath = entry?.origPath ?? path

  const base = list.base
  const [baseBlob, leftBlob, rightBlob] = await Promise.all([
    base ? readBlob(root, base, leftPath) : Promise.resolve<BlobText>({ text: null, size: null, tooLarge: false }),
    readBlob(root, 'HEAD', leftPath),
    readBlob(root, right, path)
  ])

  const binary = [baseBlob.text, leftBlob.text, rightBlob.text].some((text) =>
    text ? text.includes('\u0000') : false
  )
  const tooLarge = baseBlob.tooLarge || leftBlob.tooLarge || rightBlob.tooLarge
  const source = leftBlob.text ?? rightBlob.text ?? ''

  // 二进制内容经 UTF-8 解码已损坏，绝不回传正文，界面据此禁用整体采用
  const result: GitCompareFileContent = {
    path,
    status: entry?.status,
    base: binary || baseBlob.text === null ? null : normalize(baseBlob.text),
    left: binary || leftBlob.text === null ? null : normalize(leftBlob.text),
    right: binary || rightBlob.text === null ? null : normalize(rightBlob.text),
    binary: binary || undefined,
    truncated: tooLarge || undefined,
    eol: detectEol(resolve(root, ...path.split('/'))),
    trailingNewline: binary ? false : source.length > 0 && source.endsWith('\n')
  }

  if (!binary && !tooLarge && leftBlob.text !== null && rightBlob.text !== null) {
    const baseLines = splitLines(baseBlob.text === null ? '' : normalize(baseBlob.text))
    const leftLines = splitLines(normalize(leftBlob.text))
    const rightLines = splitLines(normalize(rightBlob.text))
    if (
      baseLines.length <= MAX_MERGE_LINES &&
      leftLines.length <= MAX_MERGE_LINES &&
      rightLines.length <= MAX_MERGE_LINES
    ) {
      result.chunks = merge3(baseLines, leftLines, rightLines)
    } else {
      result.truncated = true
    }
  }

  return result
}

/**
 * 把分支对比的合并结果写回工作区。
 * 路径必须属于该对比清单且落在仓库根内；先写临时文件再改名，避免半写坏源码。
 * 不自动暂存或提交，用户可继续在变更面板里检查后再决定。
 */
export async function applyCompareResult(
  root: string,
  rawRight: string,
  rawPath: string,
  content: string,
  removeFile = false
): Promise<GitActResult> {
  const list = await compareBranchList(root, rawRight)
  const path = cleanPath(rawPath)
  if (!path) return { ok: false, error: '文件路径不合法' }
  const entry = list.files.find((file) => file.path === path)
  if (!entry) return { ok: false, error: '该文件不在本次对比清单里' }

  const absolute = resolve(root, ...path.split('/'))
  if (!isInside(root, absolute)) return { ok: false, error: '路径越界，已拒绝写入' }
  try {
    const realRoot = await realpath(root)
    const realParent = await realpath(dirname(absolute))
    if (!isInside(realRoot, join(realParent, basename(absolute)))) {
      return { ok: false, error: '路径越界，已拒绝写入' }
    }
  } catch {
    // 目标目录尚不存在时保留词法校验结果（随后 mkdir 会建在词法安全路径下）
  }

  // 采用对比分支的删除：只允许对清单中确实被删除的文件执行
  if (removeFile) {
    if (entry.status !== 'deleted') {
      return { ok: false, error: '该文件在对比分支中未被删除，不能执行删除' }
    }
    try {
      await unlink(absolute)
      return { ok: true }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true }
      return { ok: false, error: gitMessage(e) }
    }
  }

  // 只校验被采用的这份内容：另一侧是二进制或超大不影响本侧写回
  if (Buffer.byteLength(content, 'utf8') > MAX_MERGE_BYTES) {
    return { ok: false, error: '写回内容过大，请在终端处理' }
  }
  if (content.includes('\u0000')) {
    return { ok: false, error: '二进制文件不支持在窗口内写回，请在终端处理' }
  }

  const normalized = normalize(content)
  const text = detectEol(absolute) === 'crlf' ? normalized.replace(/\n/g, '\r\n') : normalized
  const temp = `${absolute}.myclis-${process.pid}-${Date.now()}.tmp`
  try {
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(temp, text, 'utf8')
    await rename(temp, absolute)
    return { ok: true }
  } catch (e) {
    await unlink(temp).catch(() => undefined)
    return { ok: false, error: gitMessage(e) }
  }
}
