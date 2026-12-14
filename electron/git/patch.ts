import { mkdir, open, readdir, stat, unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import type { GitPatchContent, GitPatchFile, GitPatchResult } from '../../shared/types'
import { gitMessage, gitRun, gitRunBuffer } from './exec'
import { isHash } from './log'

/** 补丁正文预览最多给这么多字符，超出部分截断 */
const PREVIEW_LIMIT = 200_000

/** 读补丁头里的标题时只看开头这么多字节 */
const HEAD_BYTES = 4096

/** 补丁文件名的合法形态：不含路径分隔符与 Windows 非法字符，只认 .patch / .diff */
const NAME_PATTERN = /^[^\\/:*?"<>|\u0000-\u001f]+\.(patch|diff)$/i

/** 补丁目录：<仓库根>/.clichilds/patches */
function patchDir(root: string): string {
  return join(root, '.clichilds', 'patches')
}

/** 校验补丁文件名，挡住 ../ 与绝对路径越权 */
function safeName(name: unknown): string {
  const text = typeof name === 'string' ? name.trim() : ''
  if (!text || text.includes('..') || !NAME_PATTERN.test(text)) throw new Error('补丁文件名不合法')
  return text
}

/** 从补丁开头抽标题：format-patch 写的是 `Subject: [PATCH] xxx` */
function subjectOf(head: string): string | undefined {
  const line = head.split(/\r?\n/).find((item) => item.startsWith('Subject:'))
  if (!line) return undefined
  const text = line.slice('Subject:'.length).trim().replace(/^\[[^\]]*\]\s*/, '')
  return text || undefined
}

/** 把提交标题洗成能安全当文件名的片段 */
function slugOf(subject: string): string {
  const text = subject
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60)
  return text || 'patch'
}

/** 取一个还没被占用的补丁文件名：base.patch → base-2.patch → base-3.patch…，不覆盖已有文件 */
async function freeName(dir: string, base: string): Promise<string> {
  for (let index = 1; index <= 99; index++) {
    const name = index === 1 ? `${base}.patch` : `${base}-${index}.patch`
    try {
      await stat(join(dir, name))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      return name
    }
  }
  return `${base}-${Date.now()}.patch`
}

/** 只读文件开头一段（补丁头里的标题在前面），避免为了取标题把大补丁整份读进内存 */
async function readHead(full: string): Promise<string> {
  const handle = await open(full, 'r')
  try {
    const buffer = Buffer.alloc(HEAD_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

/**
 * 补丁目录里的补丁文件清单，按修改时间从新到旧。
 * 目录不存在时返回空数组（还没打过补丁），不算错误。
 */
export async function listPatches(root: string): Promise<GitPatchFile[]> {
  const dir = patchDir(root)
  let names: string[] = []
  try {
    names = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && NAME_PATTERN.test(entry.name))
      .map((entry) => entry.name)
  } catch (e) {
    // 目录还没建（没打过补丁）是正常状态；权限不足之类的真错误要抛出去，界面才能提示
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error(gitMessage(e))
  }

  const files: GitPatchFile[] = []
  for (const name of names) {
    const full = join(dir, name)
    try {
      const info = await stat(full)
      // 单个坏文件（正被别的程序占用、被删掉）不能拖垮整张表
      const head = await readHead(full).catch(() => '')
      files.push({ name, size: info.size, mtime: info.mtime.toISOString(), subject: subjectOf(head) })
    } catch {
      continue
    }
  }
  return files.sort((a, b) => (a.mtime < b.mtime ? 1 : a.mtime > b.mtime ? -1 : a.name.localeCompare(b.name)))
}

/**
 * 把选中的提交逐个导出成补丁文件（git format-patch，每个提交一个 .patch）。
 * 文件名是「短 hash-标题」；同名文件已存在时改用 -2、-3 后缀，不覆盖用户可能手改过的补丁。
 * 合并提交直接拒绝：format-patch 会跳过 merge，导出的是别的提交的内容，文件名与内容会对不上。
 * 正文按字节原样落盘，非 UTF-8 仓库的补丁不会被替换字符污染。
 */
export async function createPatches(root: string, hashes: string[]): Promise<GitPatchResult> {
  const wanted = [...new Set((Array.isArray(hashes) ? hashes : []).map((hash) => String(hash ?? '').trim()).filter(Boolean))]
  if (wanted.length === 0) return { ok: false, error: '没有选择要导出补丁的提交' }
  if (wanted.some((hash) => !isHash(hash))) return { ok: false, error: '提交 hash 不合法' }

  const dir = patchDir(root)
  try {
    await mkdir(dir, { recursive: true })
  } catch (e) {
    return { ok: false, error: gitMessage(e) }
  }

  const files: string[] = []
  for (const hash of wanted) {
    try {
      const meta = (await gitRun(['show', '-s', '--format=%h%x1f%s%x1f%P', hash], root, { timeout: 10_000 })).trim()
      const [shortHash, subject, parents] = meta.split('\x1f')
      if (!shortHash) return { ok: false, error: `提交 ${hash} 不存在`, files }
      if ((parents ?? '').trim().split(/\s+/).filter(Boolean).length > 1) {
        return {
          ok: false,
          error: `${shortHash} 是合并提交，导出补丁会拿到别的提交的内容，已跳过（${files.length > 0 ? `已导出 ${files.join('、')}` : '没有补丁被导出'}）`,
          files
        }
      }
      const patch = await gitRunBuffer(['format-patch', '-1', '--stdout', hash], root, { timeout: 30_000 })
      const name = await freeName(dir, `${shortHash}-${slugOf(subject ?? '')}`)
      await writeFile(join(dir, name), patch)
      files.push(name)
    } catch (e) {
      const done = files.length > 0 ? `已导出 ${files.join('、')}` : '没有补丁被导出'
      return { ok: false, error: `${gitMessage(e)}（${done}）`, files }
    }
  }
  return { ok: true, files }
}

/**
 * 把补丁应用到工作区（git apply，不产生提交、不动暂存区）。
 * 上下文对不上时直接失败并把 git 的原因带回界面，由用户自己决定要不要先暂存或手工合并。
 */
export async function applyPatch(root: string, rawName: string): Promise<GitPatchResult> {
  let name: string
  try {
    name = safeName(rawName)
  } catch (e) {
    return { ok: false, error: gitMessage(e) }
  }
  const full = join(patchDir(root), name)
  try {
    await stat(full)
  } catch {
    return { ok: false, error: `补丁文件 ${name} 不存在` }
  }
  try {
    await gitRun(['apply', full], root, { timeout: 30_000 })
    return { ok: true, files: [name] }
  } catch (e) {
    return { ok: false, error: gitMessage(e) }
  }
}

/** 删除补丁文件；删不掉的（被占用）名字留在错误里，其余照常删 */
export async function deletePatches(root: string, names: string[]): Promise<GitPatchResult> {
  const wanted = [...new Set((Array.isArray(names) ? names : []).map((name) => String(name ?? '').trim()).filter(Boolean))]
  if (wanted.length === 0) return { ok: false, error: '没有选择要删除的补丁' }

  const dir = patchDir(root)
  const deleted: string[] = []
  const failed: string[] = []
  for (const raw of wanted) {
    let name: string
    try {
      name = safeName(raw)
    } catch {
      failed.push(raw)
      continue
    }
    try {
      await unlink(join(dir, name))
      deleted.push(name)
    } catch {
      failed.push(name)
    }
  }
  if (failed.length > 0) {
    return {
      ok: false,
      error: `有 ${failed.length} 个补丁删除失败：${failed.join('、')}`,
      files: deleted
    }
  }
  return { ok: true, files: deleted }
}

/** 读取补丁正文用于预览；超过上限只给前面一段，不把整个大补丁读进内存 */
export async function readPatch(root: string, rawName: string): Promise<GitPatchContent> {
  let name: string
  try {
    name = safeName(rawName)
  } catch (e) {
    return { ok: false, error: gitMessage(e) }
  }
  const handle = await open(join(patchDir(root), name), 'r').catch(() => null)
  if (!handle) return { ok: false, error: `补丁文件 ${name} 不存在或无法读取` }
  try {
    const buffer = Buffer.alloc(PREVIEW_LIMIT)
    const { bytesRead } = await handle.read(buffer, 0, PREVIEW_LIMIT, 0)
    const info = await handle.stat()
    return {
      ok: true,
      name,
      text: buffer.subarray(0, bytesRead).toString('utf8'),
      truncated: info.size > bytesRead ? true : undefined
    }
  } catch (e) {
    return { ok: false, error: gitMessage(e) }
  } finally {
    await handle.close().catch(() => undefined)
  }
}
