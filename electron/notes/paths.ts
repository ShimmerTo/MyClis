import { createHash } from 'crypto'
import { existsSync, statSync } from 'fs'
import { isAbsolute, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { DEFAULT_NOTES_DIR } from '../../shared/types'
import type { Note } from '../../shared/types'
import { fromPosix } from '../cli/env'
import { getDataDirectory } from '../config/dataDirectory'

export function notesBaseDir(): string {
  return getDataDirectory()
}

export function notesPath(): string {
  return join(notesBaseDir(), 'notes.json')
}

export function notesAssetsDir(): string {
  return join(notesBaseDir(), 'notes-assets')
}

/** 拆分文件匹配：note- 前缀把旧版 notes.json 和各种 .bak/.tmp 都排除在外 */
export const NOTE_SPLIT_RE = /^note-.+\.json$/

/** 工作目录归一键：去尾部分隔符 + 忽略大小写，与渲染层 sameDir 口径一致 */
export const noteDirKey = (workDir: string): string => workDir.replace(/[\\/]+$/, '').toLowerCase()

/**
 * 拆分文件名主干：目录名（去掉 Windows 非法文件名字符）+ 归一键的 md5 前 8 位。
 * 只按目录名会串（C:\a\proj 与 D:\b\proj 同名），带 hash 才互不覆盖。
 */
export function noteFileStem(workDir: string): string {
  if (workDir === DEFAULT_NOTES_DIR) return 'note-default'
  const raw = noteDirKey(workDir).split(/[\\/]/).pop() || 'dir'
  const base = raw.replace(/[<>:"/\\|?*\u0000-\u001f.]/g, '-').slice(0, 40).replace(/-+$/, '') || 'dir'
  const hash = createHash('md5').update(noteDirKey(workDir), 'utf-8').digest('hex').slice(0, 8)
  return `note-${base}-${hash}`
}

/** 一个工作目录对应的两个文件：非已完成一个、已完成一个（相对存储根目录的文件名） */
export function noteSplitNames(stem: string): { open: string; done: string } {
  return { open: `${stem}.json`, done: `${stem}.done.json` }
}

/** 便签路径解析上下文：相对路径按工作目录补全，WSL 内部路径按发行版翻成 UNC */
export interface NotePathContext {
  /** 便签所属工作目录；DEFAULT_NOTES_DIR 这类逻辑分组不是真实路径，不参与补全 */
  workDir?: string
  /** 用户配置的发行版；留空时由 fromPosix 退回已解析的默认发行版 */
  distro?: string
}

/** 一条便签里「实际指向的文件」：file 类正文是路径，remark 类取关联产出 */
export function noteFilePathOf(note: Note): string | null {
  if (note.kind === 'file') return note.content
  if (note.kind === 'remark') return note.remark?.path ?? null
  return null
}

/** 去掉从终端/文档里一起粘进来的包裹符；路径本身不含引号与 @ 前缀 */
function stripWrapping(value: string): string {
  return value.replace(/^[`'"@]+/, '').replace(/[`'"]+$/, '').trim()
}

/** 单段路径归一：file://、WSL `/mnt/d`、发行版内部 `/home/...` 都翻成主进程可用的形态 */
function normalizeOne(raw: string, distro?: string): string {
  let value = stripWrapping(raw)
  if (!value) return ''
  if (/^file:\/\//i.test(value)) {
    try {
      const url = new URL(value)
      const pathname = decodeURIComponent(url.pathname)
      // Windows 上 fileURLToPath 会先把 /mnt/d/... 变成 \mnt\d\...，
      // 之后的 WSL 映射就再也匹配不上。先按 URL pathname 判断，再退回标准解析。
      if (
        process.platform === 'win32' &&
        (!url.hostname || url.hostname.toLowerCase() === 'localhost') &&
        !/^\/[a-zA-Z]:[\\/]/.test(pathname)
      ) {
        const mapped = fromPosix(pathname, distro)
        if (mapped !== pathname) return mapped
      }
      return fileURLToPath(url)
    } catch {
      // 手写的 file:// 可能不合法，继续按普通路径处理
    }
  }
  if (process.platform === 'win32') {
    const mapped = fromPosix(value, distro)
    if (mapped !== value) return mapped
    return value
  }
  const drive = /^([a-zA-Z]):[\\/](.*)$/.exec(value)
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, '/')}`
  return value
}

/**
 * 便签路径的全部候选（已补全为绝对路径）。
 * 换行把路径拦腰截断时，拼回去的完整路径优先；同时保留单行候选，
 * 正文是「路径 + 说明」时仍按第一行路径处理。
 */
export function notePathCandidates(raw: string, ctx: NotePathContext = {}): string[] {
  const lines = String(raw ?? '')
    .split(/\r?\n/)
    .map(stripWrapping)
    .filter(Boolean)
  const list: string[] = []
  const add = (value: string): void => {
    const normalized = normalizeOne(value, ctx.distro)
    if (!normalized) return
    const base = ctx.workDir && isAbsolute(ctx.workDir) ? ctx.workDir : ''
    const absolute = !isAbsolute(normalized) && base ? resolve(base, normalized) : normalized
    if (!list.includes(absolute)) list.push(absolute)
  }
  if (lines.length > 1) add(lines.join(''))
  for (const line of lines) add(line)
  return list
}

/**
 * 便签路径的最终解析结果：优先返回真实文件，其次真实目录，都不存在时给第一候选，
 * 让调用方拿到一个明确的路径去报错，而不是静默失败。
 */
export function resolveNotePath(raw: string, ctx: NotePathContext = {}): string {
  const candidates = notePathCandidates(raw, ctx)
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // 继续看下一个候选
    }
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0] ?? ''
}
