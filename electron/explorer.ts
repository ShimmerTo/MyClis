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

/** 同名候选最多收集几个：够判定歧义就停 */
const CANDIDATE_LIMIT = 4

/** 按文件名扫描目录树时最多进多少个目录：会话目录会越积越多，留足余量 */
const MAX_SCAN_DIRS = 6000

/** 一次按文件名扫描的结果：exact 完全同名、fuzzy 补后缀命中 */
interface NameScan {
  exact: string[]
  fuzzy: string[]
}

/**
 * 终端里点到的路径片段换算成「尾部线索」：正斜杠、小写。
 * 硬折行会把路径切成前后两截，留下来的那截一定是真实路径的尾巴，用它给同名文件排座次。
 */
function tailHintOf(target: string): string {
  return toForwardSlash(target).replace(/^@+/, '').toLowerCase()
}

/** 全路径是否以线索结尾（线索不足 3 个字符时没有区分度，直接不参与匹配） */
function endsWithHint(fullPath: string, hint: string): boolean {
  if (hint.length < 3) return false
  return toForwardSlash(fullPath).toLowerCase().endsWith(hint)
}

/**
 * 候选收敛：唯一命中才算找到；多个同名文件返回 candidates，让界面明说「有多个匹配」，
 * 而不是随便打开一个看起来差不多的文件（错开比找不到更难排查）。
 */
function settleHits(hits: string[], workDir: string): ExplorerLocateResult {
  const unique = Array.from(new Set(hits))
  if (unique.length === 0) return { found: false }
  if (unique.length === 1) {
    return { found: true, relativePath: toForwardSlash(relative(workDir, unique[0])) }
  }
  return { found: false, candidates: unique.map((p) => toForwardSlash(relative(workDir, p))) }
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

    // 2. 尝试直接相对路径或绝对路径（含终端省略后缀时的补 .md）
    const direct = await this.resolveDirect(workDir, cleaned)
    if (direct) return { found: true, relativePath: direct }

    const targetName = basename(cleaned)
    if (!targetName) return { found: false }

    // 3. 终端换行可能把开头的 .clichilds 留在上一行：补上目录再解析一次
    if (!isAbsolute(cleaned) && !cleaned.includes('.clichilds') && /[\\/]/.test(cleaned)) {
      const withPrefix = await this.resolveDirect(workDir, join('.clichilds', cleaned))
      if (withPrefix) return { found: true, relativePath: withPrefix }
    }

    // 4. 按文件名在目录树里找：先按路径尾巴挑，挑不到再全量挑；命中多于一个就报歧义
    const hint = tailHintOf(cleaned)
    const areas: Array<{ dir: string; hiddenDirs: boolean }> = []
    const addArea = (dir: string, hiddenDirs: boolean): void => {
      if (!areas.some((a) => a.dir === dir)) areas.push({ dir, hiddenDirs })
    }
    // 明确指向 .clichilds（或 .md 文档）时先扫会话目录树
    if (cleaned.includes('.clichilds') || cleaned.endsWith('.md')) addArea(resolve(workDir, '.clichilds'), true)
    addArea(workDir, false)
    addArea(resolve(workDir, '.clichilds'), true)

    for (const area of areas) {
      const hit = await this.locateInTree(workDir, area.dir, targetName, hint, area.hiddenDirs)
      if (hit) return hit
    }

    return { found: false }
  }

  /**
   * 在某棵目录树里按文件名定位：带路径尾巴时只在尾巴吻合的候选里认（够快也够准），
   * 尾巴用不上再全量找一遍，全量也只认唯一命中。
   */
  private async locateInTree(
    workDir: string,
    rootDir: string,
    targetName: string,
    hint: string,
    hiddenDirs: boolean
  ): Promise<ExplorerLocateResult | null> {
    if (hint && /[\\/]/.test(hint)) {
      const hinted = await this.scanForName(rootDir, targetName, { hiddenDirs, hint })
      if (hinted.exact.length > 0 || hinted.fuzzy.length > 0) {
        return settleHits(hinted.exact.length > 0 ? hinted.exact : hinted.fuzzy, workDir)
      }
    }
    const scan = await this.scanForName(rootDir, targetName, { hiddenDirs })
    if (scan.exact.length === 0 && scan.fuzzy.length === 0) return null
    return settleHits(scan.exact.length > 0 ? scan.exact : scan.fuzzy, workDir)
  }

  /**
   * 按完整路径解析：相对路径基于工作目录、绝对路径直接用；无扩展名时再试一次补 .md。
   * 命中返回相对路径，未命中返回 null。
   */
  private async resolveDirect(workDir: string, target: string): Promise<string | null> {
    const full = isAbsolute(target) ? resolve(target) : resolve(workDir, target)
    const candidates = extname(full) ? [full] : [full, `${full}.md`]
    for (const candidate of candidates) {
      if (!isPathInside(workDir, candidate) || !(await pathExists(candidate))) continue
      try {
        if ((await stat(candidate)).isFile()) return toForwardSlash(relative(workDir, candidate))
      } catch {
        // 读不到状态就继续试下一个候选
      }
    }
    return null
  }

  /**
   * 广度优先按文件名收集候选（不拿到第一个就收工：同名文件可能不止一个）。
   * hintDirs 非空时只收父目录吻合的候选，且收到一个就够；
   * hiddenDirs 用于 .clichilds 这种以点开头的目录树。
   */
  private async scanForName(
    rootDir: string,
    targetName: string,
    options: { hiddenDirs: boolean; hint?: string }
  ): Promise<NameScan> {
    const scan: NameScan = { exact: [], fuzzy: [] }
    if (!(await pathExists(rootDir))) return scan
    const targetHasExt = Boolean(extname(targetName))
    const hintSuffix = options.hint ?? ''
    // 有路径线索时一个吻合的就够；没有线索时最多收几个，用来判断「有多个同名文件」
    const wanted = hintSuffix ? 1 : CANDIDATE_LIMIT
    const queue: string[] = [rootDir]
    let scanned = 0

    while (queue.length > 0 && scanned < MAX_SCAN_DIRS) {
      if (scan.exact.length >= wanted || scan.fuzzy.length >= wanted) break
      const currentDir = queue.shift()!
      scanned++
      try {
        const dirents = await readdir(currentDir, { withFileTypes: true })
        for (const d of dirents) {
          if (d.name.startsWith('.~')) continue
          if (d.isDirectory()) {
            const skip = options.hiddenDirs
              ? false
              : d.name.startsWith('.') || IGNORED_SEARCH_DIRS.has(d.name)
            if (!skip) queue.push(join(currentDir, d.name))
            continue
          }
          const exact = d.name === targetName
          // 无后缀目标（终端把 .md 折到下一行）才允许补后缀；带后缀的绝不乱配同名前缀
          const fuzzy = !exact && !targetHasExt && d.name.startsWith(`${targetName}.`)
          if (!exact && !fuzzy) continue
          const full = join(currentDir, d.name)
          if (
            hintSuffix &&
            !endsWithHint(full, hintSuffix) &&
            !(!targetHasExt && endsWithHint(full, hintSuffix + '.md'))
          ) {
            continue
          }
          const bucket = exact ? scan.exact : scan.fuzzy
          if (bucket.length < wanted) bucket.push(full)
        }
      } catch {
        // 忽略单个目录的读取错误
      }
    }
    return scan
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
