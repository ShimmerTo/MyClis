import { protocol, shell } from 'electron'
import { createReadStream } from 'fs'
import { access, open, readdir, readFile, stat } from 'fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'path'
import { Readable } from 'stream'
import { IMAGES, MAX_IMAGE_BYTES, VIDEOS, imageMime, videoMime } from './media'
import type { ExplorerFileContent, ExplorerItem, ExplorerLocateResult } from '../shared/types'

/** 资源管理器媒体预览自定义协议名称 */
export const EXPLORER_SCHEME = 'clichilds-preview'

/**
 * 在 app ready 之前注册特权 scheme。
 * 支持媒体流式播放（视频 Range 头支持）及 CSP 放行。
 */
export function registerExplorerScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: EXPLORER_SCHEME,
      privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, bypassCSP: true }
    }
  ])
}

/** 统一转为 POSIX 正斜杠路径 */
function toForwardSlash(p: string): string {
  return p.replace(/\\/g, '/')
}

/** 常见文本与代码扩展名集合 */
const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.jsonc', '.css', '.scss', '.less',
  '.html', '.htm', '.xml', '.svg', '.sql', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  '.py', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.hpp', '.cs', '.php', '.rb',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env', '.diff', '.patch',
  '.txt', '.log', '.gitignore', '.gitattributes', '.editorconfig', '.npmignore'
])

/** 搜索时忽略的目录名 */
const IGNORED_SEARCH_DIRS = new Set([
  'node_modules', '.git', '.clichilds', 'dist', 'out', 'release', '.idea', '.vscode'
])

/** 文本预览最大字节数（2MB），超过截断防止卡顿 */
const MAX_PREVIEW_TEXT_BYTES = 2 * 1024 * 1024

/** 目录列表里并发 stat 的上限：大目录下几千个文件也不至于把线程池一次占满 */
const STAT_CONCURRENCY = 32

/**
 * 校验目标绝对路径是否位于给定的工作目录内部，防止越界遍历
 */
function isPathInside(workDir: string, fullPath: string): boolean {
  const rel = relative(resolve(workDir), resolve(fullPath))
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/** 异步判断路径是否存在；权限不足也按「不可访问」处理 */
async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

/** 并发上限内依次执行异步任务，结果按输入顺序返回 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workerCount = Math.min(limit, items.length)
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

/** 末尾被字节上限切断时，把不完整的 UTF-8 序列整段丢掉，避免预览末尾出现替换符 */
function dropIncompleteUtf8Tail(buf: Buffer): Buffer {
  let i = buf.length - 1
  let continuation = 0
  while (i >= 0 && continuation < 3 && (buf[i] & 0xc0) === 0x80) {
    i -= 1
    continuation += 1
  }
  if (i < 0) return buf
  const lead = buf[i]
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
  return buf.length - i >= need ? buf : buf.subarray(0, i)
}

/** 只读文件头部若干字节：预览用，不把 GB 级日志整份读进内存 */
async function readTextHead(fullPath: string, maxBytes: number): Promise<string> {
  const handle = await open(fullPath, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0)
    return dropIncompleteUtf8Tail(buf.subarray(0, bytesRead)).toString('utf-8')
  } finally {
    await handle.close()
  }
}

/**
 * 资源管理器服务：提供目录遍历、文件定位、内容读取与系统定位功能。
 * 这里的每个方法都必须走异步 fs —— 同步 readdir/stat 在 WSL 与网络盘上
 * 会把主进程事件循环卡住几秒到十几秒，整个窗口跟着假死。
 */
export class ExplorerService {
  /**
   * 列出指定目录下的文件与文件夹
   */
  async listDir(workDir: string, dirPath?: string): Promise<ExplorerItem[]> {
    if (!workDir) return []
    const targetDir = dirPath ? resolve(workDir, dirPath) : resolve(workDir)
    if (!isPathInside(workDir, targetDir)) return []

    try {
      const dirents = await readdir(targetDir, { withFileTypes: true })
      const visible = dirents.filter((d) => !d.name.startsWith('.~'))

      const items = await mapLimit(visible, STAT_CONCURRENCY, async (d) => {
        const full = join(targetDir, d.name)
        const isDir = d.isDirectory()
        const rel = toForwardSlash(relative(workDir, full))

        let size: number | undefined
        let mtimeMs: number | undefined
        if (!isDir) {
          try {
            const st = await stat(full)
            size = st.size
            mtimeMs = st.mtimeMs
          } catch {
            // 忽略无权限或已移动文件的状态读取失败
          }
        }

        return {
          name: d.name,
          path: rel,
          isDirectory: isDir,
          size,
          mtimeMs,
          extension: isDir ? undefined : extname(d.name).toLowerCase()
        } satisfies ExplorerItem
      })

      // 排序规则：文件夹在前，文件在后；名称按字典序升序
      items.sort((a, b) => {
        if (a.isDirectory && !b.isDirectory) return -1
        if (!a.isDirectory && b.isDirectory) return 1
        return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' })
      })

      return items
    } catch {
      return []
    }
  }

  /**
   * 智能定位文件：按完整路径或纯文件名在项目中查找真实相对路径
   */
  async locateFile(workDir: string, target: string): Promise<ExplorerLocateResult> {
    if (!workDir || !target || !(await pathExists(workDir))) return { found: false }

    // 1. 清理两端空格、引号、@ 引用符号、冒号行号
    let cleaned = target.trim().replace(/^[@"'`(<[]+|[>"'`>)\]]+$/g, '')
    // 再次确保剥离多余的 @ 引用前缀
    cleaned = cleaned.replace(/^@+/, '')
    // 去掉尾部可能附带的行号如 :12 或 :12:34
    cleaned = cleaned.replace(/:\d+(?::\d+)?$/, '')
    // 去掉开头的 ./ 或 .\
    cleaned = cleaned.replace(/^\.[\\/]/, '')

    // 处理 WSL 风格路径：/mnt/c/... 或 /mnt/d/...
    if (/^\/mnt\/([a-zA-Z])\/(.*)$/.test(cleaned)) {
      const match = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(cleaned)
      if (match) {
        cleaned = `${match[1].toUpperCase()}:/${match[2]}`
      }
    }

    // 2. 尝试直接相对路径或绝对路径
    const directFull = isAbsolute(cleaned) ? resolve(cleaned) : resolve(workDir, cleaned)
    if (isPathInside(workDir, directFull) && (await pathExists(directFull))) {
      try {
        const st = await stat(directFull)
        if (st.isFile()) {
          return { found: true, relativePath: toForwardSlash(relative(workDir, directFull)) }
        }
      } catch {
        // 继续递归查找
      }
    }

    const targetName = basename(cleaned)
    if (!targetName) return { found: false }

    // 3. 若路径明确包含 .clichilds 或以 .md 结尾，优先在当前工作目录根目录的 .clichilds 中检索
    if (cleaned.includes('.clichilds') || cleaned.endsWith('.md')) {
      const clichildsHit = await this.searchInClichilds(workDir, targetName, cleaned)
      if (clichildsHit) {
        return { found: true, relativePath: toForwardSlash(relative(workDir, clichildsHit)) }
      }
    }

    // 4. 在常规项目源码树中广度优先查找
    const matchedPath = await this.searchFileInDir(workDir, targetName)
    if (matchedPath) {
      return { found: true, relativePath: toForwardSlash(relative(workDir, matchedPath)) }
    }

    // 5. 若源码树中未找到，兜底在 .clichilds 目录树中查找
    const clichildsFallback = await this.searchInClichilds(workDir, targetName)
    if (clichildsFallback) {
      return { found: true, relativePath: toForwardSlash(relative(workDir, clichildsFallback)) }
    }

    return { found: false }
  }

  /**
   * 定向在当前工作区根目录的 .clichilds 会话目录树中查找匹配的文件
   */
  private async searchInClichilds(workDir: string, targetName: string, subHint?: string): Promise<string | null> {
    const clichildsDir = resolve(workDir, '.clichilds')
    if (!(await pathExists(clichildsDir))) return null

    // 1. 若提供了子路径线索（如 .clichilds/xxx/prompts/yyy.md 或 prompts/yyy.md）
    if (subHint) {
      const cleanHint = toForwardSlash(subHint).replace(/^.*?\/?\.clichilds\//, '')
      if (cleanHint) {
        const directHintPath = resolve(clichildsDir, cleanHint)
        if (isPathInside(workDir, directHintPath) && (await pathExists(directHintPath))) {
          try {
            if ((await stat(directHintPath)).isFile()) return directHintPath
          } catch {
            // 继续扫描
          }
        }
      }
    }

    // 2. 遍历 .clichilds 下的子目录寻找同名文件
    const queue: string[] = [clichildsDir]
    let scanned = 0
    const MAX_SCAN = 1000

    while (queue.length > 0 && scanned < MAX_SCAN) {
      const cur = queue.shift()!
      scanned++
      try {
        const dirents = await readdir(cur, { withFileTypes: true })
        for (const d of dirents) {
          if (d.name.startsWith('.~')) continue
          const full = join(cur, d.name)
          if (d.isDirectory()) {
            queue.push(full)
          } else if (d.name === targetName) {
            return full
          }
        }
      } catch {
        // 容错忽略
      }
    }
    return null
  }

  /**
   * 广度优先递归查找同名文件（排除常见大目录与构建目录，防卡死）
   */
  private async searchFileInDir(rootDir: string, targetFileName: string): Promise<string | null> {
    const queue: string[] = [rootDir]
    let scanned = 0
    const MAX_SCAN = 3000

    while (queue.length > 0 && scanned < MAX_SCAN) {
      const currentDir = queue.shift()!
      scanned++
      try {
        const dirents = await readdir(currentDir, { withFileTypes: true })
        for (const d of dirents) {
          if (d.isDirectory()) {
            if (!IGNORED_SEARCH_DIRS.has(d.name) && !d.name.startsWith('.')) {
              queue.push(join(currentDir, d.name))
            }
          } else if (d.name === targetFileName) {
            return join(currentDir, d.name)
          }
        }
      } catch {
        // 忽略单个目录的读取错误
      }
    }
    return null
  }

  /**
   * 读取文件内容供右侧预览
   */
  async readFile(workDir: string, relativePath: string): Promise<ExplorerFileContent> {
    const fullPath = resolve(workDir, relativePath)
    if (!isPathInside(workDir, fullPath) || !(await pathExists(fullPath))) {
      return { media: 'unsupported', size: 0, text: '文件不存在或无法访问。' }
    }

    try {
      const st = await stat(fullPath)
      if (!st.isFile()) {
        return { media: 'unsupported', size: 0, text: '目标不是普通文件。' }
      }

      const ext = extname(fullPath).toLowerCase()

      // 1. Markdown 格式
      if (ext === '.md' || ext === '.markdown') {
        const truncated = st.size > MAX_PREVIEW_TEXT_BYTES
        const text = await readTextHead(fullPath, Math.min(st.size, MAX_PREVIEW_TEXT_BYTES))
        return { media: 'markdown', text, size: st.size, truncated }
      }

      // 2. 图片格式：先看体积再读，超大图片的 base64 会让主进程与 IPC 一起抖
      if (IMAGES.has(ext)) {
        if (st.size > MAX_IMAGE_BYTES) {
          const mb = (st.size / 1024 / 1024).toFixed(1)
          return {
            media: 'unsupported',
            size: st.size,
            text: `图片 ${mb} MB，超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB 预览上限，仅显示文件信息。`
          }
        }
        const buf = await readFile(fullPath)
        return {
          media: 'image',
          dataUrl: `data:${imageMime(fullPath)};base64,${buf.toString('base64')}`,
          size: st.size
        }
      }
      if (ext === '.svg') {
        // SVG 走文本内联，同样受文本预览上限约束，避免大图把 encodeURIComponent 撑爆
        if (st.size > MAX_PREVIEW_TEXT_BYTES) {
          return { media: 'unsupported', size: st.size, text: 'SVG 文件超过 2 MB，暂不支持预览。' }
        }
        const svgText = await readFile(fullPath, 'utf-8')
        return { media: 'image', dataUrl: `data:image/svg+xml;utf8,${encodeURIComponent(svgText)}`, size: st.size }
      }

      // 3. 视频格式
      if (VIDEOS.has(ext)) {
        const videoUrl = `${EXPLORER_SCHEME}://file?workDir=${encodeURIComponent(workDir)}&path=${encodeURIComponent(relativePath)}`
        return { media: 'video', url: videoUrl, size: st.size }
      }

      // 4. 代码与文本格式
      if (CODE_EXTS.has(ext)) {
        const truncated = st.size > MAX_PREVIEW_TEXT_BYTES
        const text = await readTextHead(fullPath, Math.min(st.size, MAX_PREVIEW_TEXT_BYTES))
        return { media: 'code', text, size: st.size, truncated }
      }

      // 兜底：尝试作为文本读取（小文件嗅探）
      if (st.size <= 512 * 1024) {
        const buf = await readFile(fullPath)
        // 简单判断是否包含空字节
        if (!buf.includes(0)) {
          return { media: 'text', text: buf.toString('utf-8'), size: st.size }
        }
      }

      return { media: 'unsupported', size: st.size }
    } catch {
      return { media: 'unsupported', size: 0, text: '读取文件内容失败。' }
    }
  }

  /**
   * 在系统资源管理器中定位并选中文件
   */
  async reveal(workDir: string, relativePath: string): Promise<void> {
    const fullPath = resolve(workDir, relativePath)
    if (!isPathInside(workDir, fullPath)) return
    if (await pathExists(fullPath)) {
      shell.showItemInFolder(fullPath)
    } else {
      const parent = dirname(fullPath)
      if (await pathExists(parent)) await shell.openPath(parent)
    }
  }
}

/** 单例服务实例 */
export const explorerService = new ExplorerService()

/**
 * 安装资源管理器协议处理器，用于支持大视频的分段流式播放
 */
export function installExplorerProtocol(): void {
  protocol.handle(EXPLORER_SCHEME, async (request) => {
    try {
      const url = new URL(request.url)
      const workDir = url.searchParams.get('workDir')
      const relPath = url.searchParams.get('path')
      if (!workDir || !relPath) return notFound()

      const fullPath = resolve(workDir, relPath)
      if (!isPathInside(workDir, fullPath) || !(await pathExists(fullPath))) return notFound()

      const info = await stat(fullPath)
      if (!info.isFile()) return notFound()
      const size = info.size
      const type = videoMime(fullPath)

      const rangeHeader = request.headers.get('Range')
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
        if (match) {
          const rawStart = match[1]
          const rawEnd = match[2]
          // bytes=-N 是「最后 N 字节」：此时 end 必须是 size-1，不能把 N 当成绝对终点
          const suffix = !rawStart && rawEnd !== ''
          const start = suffix ? Math.max(0, size - Number(rawEnd)) : rawStart ? Number(rawStart) : 0
          const end = suffix ? size - 1 : rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1
          if (Number.isFinite(start) && Number.isFinite(end) && start <= end) {
            const chunkStream = createReadStream(fullPath, { start, end })
            return new Response(Readable.toWeb(chunkStream) as unknown as ReadableStream, {
              status: 206,
              headers: {
                'Content-Type': type,
                'Content-Length': String(end - start + 1),
                'Content-Range': `bytes ${start}-${end}/${size}`,
                'Accept-Ranges': 'bytes',
                'Cache-Control': 'no-store'
              }
            })
          }
          // 区间不可满足（如 bytes=-0）：按 HTTP 语义返回 416，而不是退回整文件 200
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' }
          })
        }
      }

      const fullStream = createReadStream(fullPath)
      return new Response(Readable.toWeb(fullStream) as unknown as ReadableStream, {
        status: 200,
        headers: {
          'Content-Type': type,
          'Content-Length': String(size),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store'
        }
      })
    } catch {
      return notFound()
    }
  })
}

function notFound(): Response {
  return new Response('文件不可读或已不存在。', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  })
}
