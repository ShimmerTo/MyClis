/**
 * 这一层的文件 IO 一律异步。
 * 会话目录要递归枚举成百上千个文件，其中一半在 WSL 那边 —— 主进程 fs 是跨 9P/UNC 直接读它的，
 * 每一次 stat / read 都要等一次来回。同步写法的代价是把整个主进程（也就是整个界面）按住：
 * 实测 Windows + 发行版两环境整表回填 0.6~1s（冷盘更久），这段时间窗口连重绘都没有。
 * 改成 await 之后，等待的这段时间主线程还能继续处理 IPC 与渲染，列表该 loading 就 loading。
 */
import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'path'
import type { ChatEntry, CliId } from '../../shared/types'
import type { CliAdapter, SessionHead } from '../cli/types'

/** 会话文件按 `<root>/<project>/<id>.jsonl` 组织的 CLI */
const PROJECT_DIR_SESSIONS = new Set<CliId>(['codebuddy', 'qoder', 'qodercn'])

export interface SessionFile {
  file: string
  mtime: number
  bytes: number
}

const ID_IN_NAME = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/**
 * 文件归属的原生会话 id。
 * 多数 CLI 把 uuid 写进文件名（codex / codebuddy / pi），但把会话正文放在 `<id>/…` 目录树里的
 * （agy 是 `brain/<id>/.system_generated/logs/transcript_full.jsonl`）文件名是固定的，
 * 这种只能回落到路径上的目录名 —— id 必须来自真写下来的地方，绝不从文件内容猜。
 */
export function sessionIdOfFile(adapter: CliAdapter, file: string): string | undefined {
  const parts = file.split(/[/\\]/)
  const base = parts[parts.length - 1] ?? ''
  // 先看文件名（近的那份优先），文件里没有再往上层找目录
  const fromName = ID_IN_NAME.exec(base)?.[0]
  if (fromName && adapter.sessionFileMatch(fromName).test(base)) return fromName
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    const id = ID_IN_NAME.exec(parts[i])?.[0]
    if (id && adapter.sessionFileMatch(id).test(base)) return id
  }
  return undefined
}

/**
 * 一个会话的元信息：先按各家自己的头部记录读，缺的部分再用该 CLI 声明的索引补。
 * 索引由调用方按 home 现算一次传进来 —— 它可能是查 sqlite 之类的重活，别逐文件重复读。
 */
export function sessionHeadOf(
  adapter: CliAdapter,
  sessionId: string,
  lines: string[],
  index?: Map<string, SessionHead>
): SessionHead {
  const head = adapter.readSessionHead?.(lines) ?? {}
  const fallback = index?.get(sessionId)
  return {
    cwd: head.cwd ?? fallback?.cwd,
    startedAt: head.startedAt ?? fallback?.startedAt,
    title: head.title ?? fallback?.title
  }
}

/**
 * 在 sessionRoot 下递归收集 transcript。
 * 目录名对 cwd 的编码规则各家各不相同，所以只按深度和文件名筛，绝不从 cwd 反推目录名。
 * home 由调用方按环境给（Windows 是 `C:\Users\x`，WSL 是 `\\wsl.localhost\<发行版>\home\x`）。
 */
export async function walkSessionFiles(
  adapter: CliAdapter,
  home: string,
  minMtime = 0,
  maxFiles = 4000
): Promise<{ files: SessionFile[]; missing: boolean }> {
  const root = adapter.sessionRoot(home)
  const maxDepth = adapter.sessionScanDepth ?? 2
  const files: SessionFile[] = []
  const step = async (dir: string, depth: number): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) return
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (adapter.shouldDescendDirectory && !adapter.shouldDescendDirectory(entry.name, depth)) {
          continue
        }
        if (depth < maxDepth) await step(full, depth + 1)
        continue
      }
      if (!entry.name.endsWith('.jsonl')) continue
      let st
      try {
        st = await stat(full)
      } catch {
        continue
      }
      if (st.mtimeMs < minMtime) continue
      files.push({ file: full, mtime: st.mtimeMs, bytes: st.size })
    }
  }
  await step(root, 0)
  return { files, missing: !(await safeIsDir(root)) }
}

/** 头部行里第一条真实用户消息 = 这条会话的问题描述；启动握手和工具结果不算 */
export function initialQueryOf(adapter: CliAdapter, lines: string[]): string | undefined {
  const entries: ChatEntry[] = []
  for (const raw of lines) {
    try {
      adapter.parseTranscript?.(JSON.parse(raw) as Record<string, unknown>, entries)
    } catch {
      // 半行/坏行跳过
    }
  }
  return entries.find((entry) => entry.kind === 'user' && entry.text.trim())?.text.trim().slice(0, 2000)
}

/**
 * 文件尾部最后一条用户消息。层1 投递确认要看尾而不是头：
 * resume 出来的会话头部是历史消息，只有尾部才是这次刚提交的那条。
 */
export async function lastUserMessageOf(adapter: CliAdapter, file: string): Promise<string | undefined> {
  const size = await sizeOf(file)
  if (size <= 0) return undefined
  const budget = Math.min(Math.max(size, 64 * 1024), 1024 * 1024)
  const chunk = await readChunk(file, Math.max(0, size - budget), budget)
  const entries: ChatEntry[] = []
  for (const raw of chunk.lines) {
    try {
      adapter.parseTranscript?.(JSON.parse(raw) as Record<string, unknown>, entries)
    } catch {
      // 半行/坏行跳过
    }
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (entry.kind === 'user' && entry.text.trim()) return entry.text.trim().slice(0, 4000)
  }
  return undefined
}

/** 目录是否存在；cwd 可能是发行版内的路径，stat 同样是跨 9P 的一次来回，所以也走异步 */
export async function safeIsDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** 预期会话文件路径（用于未找到会话文件时给出明确诊断提示） */
export function expectedSessionPath(adapter: CliAdapter, sessionId: string, home: string): string {
  const root = adapter.sessionRoot(home)
  if (adapter.id === 'agy') {
    return join(root, sessionId, '.system_generated', 'logs', 'transcript_full.jsonl')
  }
  if (PROJECT_DIR_SESSIONS.has(adapter.id)) {
    return join(root, '<project>', `${sessionId}.jsonl`)
  }
  if (adapter.id === 'pi') {
    return join(root, `<timestamp>_${sessionId}.jsonl`)
  }
  return join(root, `${sessionId}.jsonl`)
}

/**
 * 快速定向探测单个会话文件（Fast Path）。
 * 针对各 CLI 会话目录结构进行 O(1) 或单层枚举定向命中，避免动辄扫描成百上千个文件：
 * - agy: <brain>/<id>/.system_generated/logs/transcript_full.jsonl，回退 transcript.jsonl
 * - codebuddy/qoder: <projects>/<project>/<id>.jsonl
 * - pi: <sessions>/<ts>_<id>.jsonl
 */
async function probeSessionFileDirectly(
  adapter: CliAdapter,
  sessionId: string,
  home: string,
  minMtime = 0
): Promise<SessionFile | undefined> {
  const root = adapter.sessionRoot(home)
  if (!(await safeIsDir(root))) return undefined

  if (adapter.id === 'agy') {
    const candidates = [
      join(root, sessionId, '.system_generated', 'logs', 'transcript_full.jsonl'),
      join(root, sessionId, '.system_generated', 'logs', 'transcript.jsonl'),
      join(root, sessionId, 'transcript_full.jsonl'),
      join(root, sessionId, 'transcript.jsonl')
    ]
    for (const p of candidates) {
      try {
        const st = await stat(p)
        if (st.isFile() && st.mtimeMs >= minMtime) {
          return { file: p, mtime: st.mtimeMs, bytes: st.size }
        }
      } catch {}
    }
    return undefined
  }

  if (PROJECT_DIR_SESSIONS.has(adapter.id)) {
    try {
      const entries = await readdir(root, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const p = join(root, entry.name, `${sessionId}.jsonl`)
        try {
          const st = await stat(p)
          if (st.isFile() && st.mtimeMs >= minMtime) {
            return { file: p, mtime: st.mtimeMs, bytes: st.size }
          }
        } catch {}
      }
    } catch {}
    return undefined
  }

  if (adapter.id === 'pi') {
    try {
      const entries = await readdir(root, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(`_${sessionId}.jsonl`)) {
          const p = join(root, entry.name)
          try {
            const st = await stat(p)
            if (st.mtimeMs >= minMtime) {
              return { file: p, mtime: st.mtimeMs, bytes: st.size }
            }
          } catch {}
        }
      }
    } catch {}
    return undefined
  }

  return undefined
}

/** 按原生 id 定位 transcript（同一 id 只会有一份，取最新的） */
export async function locateSessionFile(
  adapter: CliAdapter,
  sessionId: string,
  home: string,
  minMtime = 0
): Promise<SessionFile | undefined> {
  // 1. 优先执行快速定向探测（Fast Path，避免在网络文件系统全盘深度递归导致几十秒卡死）
  const direct = await probeSessionFileDirectly(adapter, sessionId, home, minMtime)
  if (direct) return direct

  // 2. 定向未命中时，安全降级到全量枚举兜底
  const { files } = await walkSessionFiles(adapter, home, minMtime)
  const matched = files.filter((f) => sessionIdOfFile(adapter, f.file) === sessionId)
  // 若有多个匹配项（例如同时存在 transcript_full.jsonl 与 transcript.jsonl），优先选择 full 版本
  matched.sort((a, b) => {
    const aFull = a.file.includes('transcript_full.jsonl') ? 1 : 0
    const bFull = b.file.includes('transcript_full.jsonl') ? 1 : 0
    if (aFull !== bFull) return bFull - aFull
    return b.mtime - a.mtime
  })
  return matched[0]
}

/**
 * 只读文件头部，用于回填列表时拿 cwd/开始时间；绝不整文件读进内存。
 * codex 把 session_meta 连同基础指令塞在第一行，实测单行 40KB+，所以要按需放大。
 * maxBytes 供「知道字段大概落在哪里」的调用方放宽窗口，默认只取头部一小段。
 */
export async function readHeadLines(file: string, maxBytes = 64 * 1024): Promise<string[]> {
  let budget = maxBytes
  const CAP = 1024 * 1024
  for (;;) {
    const chunk = await readChunk(file, 0, budget)
    if (chunk.lines.length > 0 || chunk.bytes < budget || budget >= CAP) return chunk.lines
    budget *= 4
  }
}

export interface Chunk {
  lines: string[]
  /** 从中间开始读时，第一段可能不是完整行 */
  droppedHead: boolean
  bytes: number
}

/** 从 offset 起读 maxBytes 字节；用于「只读尾部」这种大文件场景 */
export async function readChunk(file: string, offset: number, maxBytes: number): Promise<Chunk> {
  try {
    const handle = await open(file, 'r')
    try {
      const buffer = Buffer.alloc(maxBytes)
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, offset)
      const text = buffer.subarray(0, bytesRead).toString('utf-8')
      const parts = text.split('\n')
      const eof = offset + bytesRead >= (await sizeOf(file))
      const tail = eof ? parts.length : parts.length - 1
      const lines = parts.slice(offset > 0 ? 1 : 0, tail).filter(Boolean)
      return { lines, droppedHead: offset > 0, bytes: bytesRead }
    } finally {
      await handle.close()
    }
  } catch {
    return { lines: [], droppedHead: false, bytes: 0 }
  }
}

/** 文件大小；层1 确认轮询靠它判断 transcript 有没有长大，避免每次都重新解析 */
export async function sizeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).size
  } catch {
    return 0
  }
}
