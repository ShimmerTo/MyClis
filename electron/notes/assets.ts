import { clipboard } from 'electron'
import { randomUUID } from 'crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { extname, isAbsolute, join, sep } from 'path'
import { fileURLToPath } from 'url'
import type { ClipboardPayload, Note, NoteInlineImageResult } from '../../shared/types'
import { loadConfig } from '../config/store'
import { notesAssetsDir, resolveNotePath } from './paths'

/** 单侧体积上限，与 outputs/store.ts 的取值对齐 */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/** 本应用落盘的图片命名模式：清理时只认这种名字，绝不碰用户自己放进来的文件 */
const ASSET_NAME = /^note-\d+-[0-9a-f]{8}\.png$/i
/** 正文里出现资产文件名即视为引用（含 Markdown 图片与裸路径） */
const ASSET_TOKEN = /note-\d+-[0-9a-f]{8}\.png/gi
/** 清理时跳过这么新的资产：刚粘贴进来的图片可能还没被便签写入 */
const ASSET_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
}


/**
 * 便签正文里引用的本地图片：按正文地址解析（绝对路径、WSL 路径、相对工作目录或 notes-assets）。
 * 只放行图片扩展名与体积上限 —— 渲染层拿着正文地址来问，也不能借这个通道读任意文件。
 */
export function readInlineImage(raw: string, workDir?: string): NoteInlineImageResult {
  const value = String(raw ?? '').trim()
  // 网络图片由 MarkdownView 的链接白名单处理；data URL 本来就无需解析
  if (!value || /^(?:https?:|data:)/i.test(value)) return { reason: 'unsupported' }
  const distro = loadConfig().wslDistro
  let file = resolveNotePath(value, { workDir, distro })
  // 便签资产常写成 notes-assets/xxx.png：先按工作目录补，落空再按资产目录补
  if ((!file || !existsSync(file)) && !isAbsolute(value) && !/^file:\/\//i.test(value)) {
    const asset = resolveNotePath(join(notesAssetsDir(), value), { distro })
    if (asset && existsSync(asset)) file = asset
  }
  if (!file) return { reason: 'missing' }
  const mime = IMAGE_MIME[extname(file).toLowerCase()]
  if (!mime) return { path: file, reason: 'unsupported' }
  try {
    const stat = statSync(file)
    if (!stat.isFile()) return { path: file, reason: 'missing' }
    if (stat.size > MAX_IMAGE_BYTES) return { path: file, reason: 'too-large' }
    return { dataUrl: `data:${mime};base64,${readFileSync(file).toString('base64')}`, path: file }
  } catch {
    return { path: file, reason: 'unreadable' }
  }
}

/** 剪贴板里的图片落盘到持久目录，返回绝对路径 */
export function saveClipboardImage(): string | null {
  const image = clipboard.readImage()
  if (image.isEmpty()) return null
  const dir = notesAssetsDir()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `note-${Date.now()}-${randomUUID().slice(0, 8)}.png`)
  writeFileSync(file, image.toPNG())
  return file
}

/**
 * 剪贴板里的文件路径。资源管理器复制文件走 CF_HDROP，只能用 FileNameW 这个自定义格式取，
 * 而且必须按 UTF-16 解码 —— clipboard.read('FileNameW') 会按 UTF-8 解成乱码。
 * text/uri-list 对「复制文件」这个场景基本无效，只当最后兜底。
 */
export function clipboardFilePaths(): string[] {
  try {
    const buf = clipboard.readBuffer('FileNameW')
    if (buf && buf.length > 0) {
      const text = buf.toString('ucs2').replace(/^\uFEFF/, '')
      const paths = text
        .split('\u0000')
        .map((item) => item.trim())
        .filter((item) => !!item && isAbsolute(item) && existsSync(item))
      if (paths.length > 0) return paths
    }
  } catch {
    // 该格式不存在时继续往下兜底
  }
  try {
    return clipboard
      .read('text/uri-list')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('file://'))
      .map((line) => {
        try {
          return fileURLToPath(line)
        } catch {
          return ''
        }
      })
      .filter((item) => !!item && existsSync(item))
  } catch {
    return []
  }
}

/** 资源管理器复制图片可能同时带图片表示，先取路径以免复制出多余字节副本。 */
export function readClipboardForNote(): ClipboardPayload {
  const files = clipboardFilePaths()
  if (files.length > 0) return { kind: 'files', paths: files }
  const image = saveClipboardImage()
  if (image) return { kind: 'image', path: image }
  const text = clipboard.readText()
  if (text.trim()) return { kind: 'text', text }
  return { kind: 'empty' }
}

/**
 * 清理 notes-assets/ 里已经没有便签引用的图片。
 *
 * 判定口径刻意收紧，因为便签的注入行为本身就在把这些路径传播到 CLI 会话与用户剪贴板里，
 * 它们已经不属于便签的引用集合 —— 绝不能实现成「不在便签里出现就删」：
 *   1. 只认本应用落盘的命名（note-<时间>-<8位十六进制>.png）
 *   2. 跳过 7 天内新建的（可能还没写进便签）
 *   3. realpath 之后必须仍在 notes-assets/ 内（防符号链接越界）
 *   4. 文件名不在任何便签的正文里出现（正文引用即视为使用）
 *   5. dryRun 先只统计，由调用方展示数量与体积并二次确认
 */
export function cleanupUnusedAssets(notes: Note[], dryRun: boolean): { removed: number; bytes: number } {
  const dir = notesAssetsDir()
  let root = ''
  try {
    root = realpathSync(dir).toLowerCase()
  } catch {
    return { removed: 0, bytes: 0 }
  }
  const used = new Set<string>()
  for (const note of notes) {
    for (const match of note.content.matchAll(ASSET_TOKEN)) used.add(match[0].toLowerCase())
  }
  const cutoff = Date.now() - ASSET_MIN_AGE_MS
  let removed = 0
  let bytes = 0
  for (const name of readdirSync(dir)) {
    if (!ASSET_NAME.test(name)) continue
    let real = ''
    let size = 0
    let mtimeMs = 0
    try {
      real = realpathSync(join(dir, name))
      const stat = statSync(real)
      if (!stat.isFile()) continue
      size = stat.size
      mtimeMs = stat.mtimeMs
    } catch {
      continue
    }
    const key = real.toLowerCase()
    if (!key.startsWith(`${root}${sep}`)) continue
    if (mtimeMs > cutoff) continue
    if (used.has(name.toLowerCase())) continue
    removed += 1
    bytes += size
    if (!dryRun) {
      try {
        rmSync(real, { force: true })
      } catch {
        removed -= 1
        bytes -= size
      }
    }
  }
  return { removed, bytes }
}

/**
 * 便签导出临时 Markdown 文件落盘：
 * 落在数据目录的 notes-assets 下，供用户在终端以 @文件地址 引用。
 * 标题非空且正文首行不是标题时自动补上一级标题。
 */
export function exportNoteTempFile(title: string | undefined, content: string): { path: string } {
  const dir = notesAssetsDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const cleanTitle = (title ?? '')
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f\s]+/g, '_')
    .slice(0, 30)
    .replace(/^_+|_+$/g, '')
  const stem = cleanTitle ? `note-${cleanTitle}` : 'note'
  const fileName = `${stem}-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}.md`
  const filePath = join(dir, fileName)
  const trimmed = content.trim()
  const header = title?.trim() && !trimmed.startsWith('#') ? `# ${title.trim()}\n\n` : ''
  writeFileSync(filePath, `${header}${content}`, 'utf-8')
  return { path: filePath }
}

