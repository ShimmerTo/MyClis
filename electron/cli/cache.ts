import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { getDataDirectory } from '../config/dataDirectory'
import type { CliStatus } from '../../shared/types'
import { envKey } from './env'
import type { CliEnv } from './env'

/** 缓存文件路径 */
function cachePath(): string {
  return join(getDataDirectory(), 'cli-status-cache.json')
}

/**
 * 落盘形态：
 * - envs：CLI 安装情况，按环境分桶（`envKey(env)` -> statuses）。
 *   Windows 与每个 WSL 发行版是各自独立的安装，混成一档的话选了 WSL 会先把 Windows 的结果
 *   铺到面板上、等后台探测回来再整屏翻新；装了几个发行版时还会互相覆盖。
 * - latest：npm 上的最新版本号，按 CLI 分桶。它是不该卡启动的东西，单独存一份，
 *   首屏用上一回查到的值渲染「有没有新版」，真值由异步那一趟补齐后覆盖。
 */
interface CliStatusTable {
  envs?: Record<string, CliStatus[]>
  latest?: Record<string, LatestEntry>
}

/** 一个 npm 包查到的最新版本号与查到的时刻 */
export interface LatestEntry {
  version: string
  at: number
}

/** 最新版本号的有效期：npm 版本不会分钟级地变，跨启动复用省掉一次网络往返 */
export const LATEST_TTL = 30 * 60_000

/** 读整张表；文件不存在、格式不对或不是对象（旧版存的就是裸数组）一律当空表 */
function readTable(): CliStatusTable {
  try {
    const parsed: unknown = JSON.parse(readFileSync(cachePath(), 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as CliStatusTable
  } catch {
    return {}
  }
}

/** 整表写回；只加必要的目录，写失败静默（缓存不是主流程） */
function writeTable(table: CliStatusTable): void {
  try {
    const p = cachePath()
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, JSON.stringify(table, null, 2), 'utf-8')
  } catch (error) {
    console.error('写入 CLI 状态缓存失败', error)
  }
}

/** 读取某环境的 CLI 状态缓存，没有则返回 null */
export function readCache(env: CliEnv): CliStatus[] | null {
  const hit = readTable().envs?.[envKey(env)]
  return Array.isArray(hit) && hit.length > 0 ? hit : null
}

/** 写入某环境的 CLI 状态缓存，失败静默 */
export function writeCache(env: CliEnv, statuses: CliStatus[]): void {
  const table = readTable()
  writeTable({ ...table, envs: { ...(table.envs ?? {}), [envKey(env)]: statuses } })
}

/** 读取「上次查到的最新版本号」全表 */
export function readLatest(): Record<string, LatestEntry> {
  return readTable().latest ?? {}
}

/** 覆盖写入最新版本号全表（调用方负责把旧的合并进来） */
export function writeLatest(latest: Record<string, LatestEntry>): void {
  const table = readTable()
  writeTable({ ...table, latest })
}
