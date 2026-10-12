import { stat } from 'node:fs/promises'
import type { DiscoveredSession, DiscoverReq } from '../../shared/types'
import { adapters } from '../cli/registry'
import type { CliAdapter } from '../cli/types'
import { envKey, fromPosix, windowsEnv, type CliEnv } from '../cli/env'
import { initialQueryOf, readHeadLines, safeIsDir, sessionHeadOf, sessionIdOfFile, walkSessionFiles } from './sessionFiles'

/** 每个 CLI 最多回填多少条（按 mtime 倒序截断） */
const PER_CLI = 60
const TTL = 20_000

interface Cached {
  at: number
  rootMtime: number
  sessions: Omit<DiscoveredSession, 'mine' | 'dirMissing'>[]
}

/** 一个 CLI 在 Windows 与每个发行版里各有自己的会话目录，缓存必须按环境分桶 */
const cache = new Map<string, Cached>()

async function scan(adapter: CliAdapter, env: CliEnv): Promise<Omit<DiscoveredSession, 'mine' | 'dirMissing'>[]> {
  const { files, missing } = await walkSessionFiles(adapter, env.home)
  if (missing) return []
  // 会话文件里没有 cwd 的 CLI（agy）要从它自己的索引里补；索引只在整次扫描里算一次
  const index = adapter.readSessionIndex?.(env.home)
  const picked = await Promise.all(files
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, PER_CLI)
    .map(async (f) => {
      const id = sessionIdOfFile(adapter, f.file)
      if (!id) return undefined
      // 读不到 cwd 就没法判断目录、也没法恢复，直接不收
      const headLines = await readHeadLines(f.file)
      const head = sessionHeadOf(adapter, id, headLines, index)
      if (!head?.cwd) return undefined
      // 发行版里的 CLI 记的是 /mnt/d/…、/home/…；翻成主进程与恢复都认得的路径形态
      const cwd = fromPosix(head.cwd, env.resolvedDistro)
      const initialQuery = initialQueryOf(adapter, headLines)
      return {
        nativeSessionId: id,
        cli: adapter.id,
        cwd,
        startedAt: head.startedAt ?? f.mtime,
        bytes: f.bytes,
        title: head.title,
        initialQuery: initialQuery?.slice(0, 2000),
        file: f.file,
        // 会话目录在哪边扫到的，就只有那边的终端能 resume 它
        shell: env.runtime === 'wsl' ? ('wsl' as const) : ('powershell' as const)
      }
    }))
  return picked.filter((s): s is NonNullable<typeof s> => !!s)
}

async function cachedScan(adapter: CliAdapter, env: CliEnv): Promise<Cached['sessions']> {
  const now = Date.now()
  const key = `${envKey(env)}|${adapter.id}`
  const root = adapter.sessionRoot(env.home)
  let rootMtime = 0
  try {
    rootMtime = (await stat(root)).mtimeMs
  } catch {
    return []
  }
  const hit = cache.get(key)
  if (hit && hit.rootMtime === rootMtime && now - hit.at < TTL) return hit.sessions
  const sessions = await scan(adapter, env)
  if (sessions.length > 0) cache.set(key, { at: now, rootMtime, sessions })
  return sessions
}

/**
 * 回填各 CLI 自己记下的会话（不只本应用启动的）。
 * 一律整表返回，「本应用 / 全部 / 仅当前目录」由渲染层自己筛——切换筛选不该重扫磁盘。
 * 只在右侧栏可见或点刷新时调用，别塞进 1s 的会话推送循环里。
 */
export async function discoverSessions(
  req: DiscoverReq,
  mine: Set<string>,
  envs: CliEnv[] = [windowsEnv()]
): Promise<DiscoveredSession[]> {
  const list: DiscoveredSession[] = []
  for (const adapter of adapters) {
    if (req.cli && adapter.id !== req.cli) continue
    for (const env of envs) {
      if (!env.home) continue
      for (const s of await cachedScan(adapter, env)) {
        list.push({ ...s, mine: mine.has(`${s.cli}|${s.nativeSessionId}`), dirMissing: !(await safeIsDir(s.cwd)) })
      }
    }
  }
  list.sort((a, b) => {
    if (a.mine !== b.mine) return a.mine ? -1 : 1
    return b.startedAt - a.startedAt
  })
  return list.slice(0, req.limit ?? 240)
}
