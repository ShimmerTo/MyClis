import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { getDataDirectory } from './dataDirectory'
import type { AppConfig } from '../../shared/types'
import { mergeConfig } from './schema'

function configPath(): string {
  return join(getDataDirectory(), 'config.json')
}

let cache: AppConfig | null = null

export function loadConfig(): AppConfig {
  if (cache) return cache
  try {
    const raw = JSON.parse(readFileSync(configPath(), 'utf-8')) as Partial<AppConfig>
    cache = mergeConfig(raw)
  } catch {
    cache = mergeConfig(null)
  }
  return cache
}

export function saveConfig(cfg: AppConfig): AppConfig {
  const p = configPath()
  mkdirSync(join(p, '..'), { recursive: true })
  // 先写同目录临时文件再 rename 覆盖：进程中途被杀或磁盘写失败时，不会留下半截 JSON 把配置整体读坏
  const tmp = p + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf-8')
    renameSync(tmp, p)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // 临时文件清理失败不能覆盖原始写入错误
    }
    throw error
  }
  cache = cfg
  return cfg
}
