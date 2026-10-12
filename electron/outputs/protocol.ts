import { protocol } from 'electron'
import { createReadStream, statSync } from 'fs'
import { Readable } from 'stream'
import { videoMime } from '../media'

/**
 * 产物播放协议：`clichilds-output://artifact/<id>`。
 * 与便签的 clichilds-note: 同一套思路 —— 只按 artifactId 取路径，渲染层拿不到
 * 「按任意路径读文件」的能力；id 查不到东西就 404。
 */
export const OUTPUT_SCHEME = 'clichilds-output'

/**
 * 自定义协议必须在 app ready 之前登记为特权 scheme：
 * stream 才能流式回吐（视频一次读进内存太浪费），bypassCSP 才能在渲染层的 CSP 下加载。
 */
export function registerOutputsScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: OUTPUT_SCHEME,
      privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, bypassCSP: true }
    }
  ])
}

/**
 * ready 之后接管协议。视频按 Range 分块回：播放器拖进度条只取它要的那一段，
 * 没有 Range 头就一次给整份（体积上限由发布时卡住）。
 */
export function installOutputsProtocol(lookup: (artifactId: string) => string | undefined): void {
  protocol.handle(OUTPUT_SCHEME, (request) => {
    try {
      const url = new URL(request.url)
      const id = decodeURIComponent(url.pathname.replace(/^\//, ''))
      const file = id ? lookup(id) : undefined
      if (!file) return notFound()
      const stat = statSync(file)
      if (!stat.isFile()) return notFound()
      const size = stat.size
      const type = videoMime(file)
      const range = parseRange(request.headers.get('Range'), size)
      if (range === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${size}`, 'Cache-Control': 'no-store' }
        })
      }
      if (range) {
        return new Response(stream(file, range.start, range.end), {
          status: 206,
          headers: {
            'Content-Type': type,
            'Content-Length': String(range.end - range.start + 1),
            'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store'
          }
        })
      }
      return new Response(stream(file, 0, Math.max(0, size - 1)), {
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

/** 解析 `bytes=起始-结束`；只认这一种写法，多段 Range 与非法值一律按「没有 Range」处理 */
function parseRange(header: string | null, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null
  const matched = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!matched) return null
  const [, rawStart, rawEnd] = matched
  if (!rawStart && !rawEnd) return null
  // `bytes=-500` 是「最后 500 字节」
  const start = rawStart ? Number(rawStart) : Math.max(0, size - Number(rawEnd))
  const end = rawStart ? (rawEnd ? Number(rawEnd) : size - 1) : size - 1
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (start > end || start >= size) return 'unsatisfiable'
  return { start, end: Math.min(end, size - 1) }
}

/** 文件的某一段转成 Web 流：Response 的 body 只吃 Web 流，Node 流要过 toWeb */
function stream(file: string, start: number, end: number): ReadableStream {
  return Readable.toWeb(createReadStream(file, { start, end })) as unknown as ReadableStream
}

function notFound(): Response {
  return new Response('这个视频产出已不可读。', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  })
}

/** 渲染层播放地址：只带 id，路径由主进程按 id 查 */
export function outputVideoUrl(artifactId: string): string {
  return `${OUTPUT_SCHEME}://artifact/${encodeURIComponent(artifactId)}`
}
