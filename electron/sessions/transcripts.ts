import type { ChatEntry, TranscriptPage, TranscriptReq } from '../../shared/types'
import { sessionFsHomes } from '../cli/env'
import { getAdapter } from '../cli/registry'
import { locateSessionFile, readChunk } from './sessionFiles'

/** 只读尾部：codex 的 rollout 有几十 MB，整读会卡住主进程 */
const TAIL = 1_500_000
const MAX_ENTRIES = 300
const MAX_CHARS = 8000
/** 单行超过这个大小的一定是工具输出之类的巨型载荷，直接跳过 */
const MAX_LINE = 200_000

/**
 * 读某条原生会话的对话正文（主 CLI 与子 CLI 走同一条路）。
 * 异步：定位要递归枚举会话目录（Windows 家目录 + 每个发行版的 UNC 家目录），
 * 同步写法等于把主进程按住一两秒 —— 点历史详情时整扇窗口是卡住的。
 */
export async function readTranscript(req: TranscriptReq): Promise<TranscriptPage> {
  const adapter = getAdapter(req.cli)
  if (!adapter) return { entries: [], truncated: false, totalBytes: 0, reason: 'dir-missing' }
  // 会话可能在 Windows 也可能在某个发行版的家目录里：按会话记录的环境主动解析，
  // 逐个家目录找；解析失败或超时就退回已缓存的家目录，不依赖预热时序。
  const homes = await sessionFsHomes(req.shell, req.wslDistro)
  const searched = Array.from(new Set(homes.map((home) => adapter.sessionRoot(home))))
  let found: Awaited<ReturnType<typeof locateSessionFile>>
  for (const home of homes) {
    found = await locateSessionFile(adapter, req.nativeSessionId, home)
    if (found) break
  }
  if (!found) {
    return { entries: [], truncated: false, totalBytes: 0, reason: 'file-missing', searched }
  }
  const offset = Math.max(0, found.bytes - TAIL)
  const chunk = await readChunk(found.file, offset, TAIL)
  const entries: ChatEntry[] = []
  for (const line of chunk.lines) {
    if (line.length > MAX_LINE || line.length < 2) continue
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (!parsed) continue
    adapter.parseTranscript?.(parsed, entries)
  }
  const kept = entries.slice(-MAX_ENTRIES)
  return {
    entries: kept.map((entry) => ({
      ...entry,
      text: entry.text.length > MAX_CHARS ? `${entry.text.slice(0, MAX_CHARS)}…` : entry.text
    })),
    truncated: offset > 0 || entries.length > kept.length,
    totalBytes: found.bytes,
    file: found.file
  }
}
