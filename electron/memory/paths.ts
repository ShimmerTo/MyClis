// 长期记忆目录与物理文件路径管理
import { createHash } from 'crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { basename, dirname, join, resolve } from 'path'
import type { AppConfig } from '../../shared/types'
import { canonWorkDir } from '../cli/env'
import { getDataDirectory } from '../config/dataDirectory'
import { writeFileAtomic } from './atomic'

/** 全局记忆默认存放路径（位于全局数据目录下） */
export function getDefaultMemoryGlobalDir(): string {
  return join(getDataDirectory(), 'memory', 'global')
}

/** 项目记忆默认根目录存放路径（位于全局数据目录下） */
export function getDefaultMemoryProjectRootDir(): string {
  return join(getDataDirectory(), 'memory', 'projects')
}

/** 获取生效的全局记忆目录（已配置则使用配置，未配置则使用默认路径） */
export function resolveGlobalMemoryDir(cfg?: AppConfig): string {
  const configured = cfg?.memory?.globalDir?.trim()
  return configured || getDefaultMemoryGlobalDir()
}

/** 获取生效的项目记忆根目录（已配置则使用配置，未配置则使用默认路径） */
export function resolveProjectMemoryRootDir(cfg?: AppConfig): string {
  const configured = cfg?.memory?.projectRootDir?.trim()
  return configured || getDefaultMemoryProjectRootDir()
}

/** 项目名清洗：过滤非法字符（保留英文字母、数字、下划线、中划线以及中文字符） */
function safeProjectName(workDir: string): string {
  const cleanPath = (workDir || '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const name = basename(cleanPath) || 'project'
  return name.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_') || 'project'
}

/**
 * 旧版项目标识：只取目录名。仅用于升级迁移时定位旧 project_key 与旧记忆目录，不再用于新写入。
 */
export function getLegacyProjectFolderSlug(workDir: string): string {
  return safeProjectName(workDir)
}

/**
 * 依据工作目录路径生成稳定的项目文件夹名称：目录名 + 归一化绝对路径短哈希。
 * 示例：D:\work\project-x -> project-x-3f9a1c
 * 只取目录名会让 C:\a\proj 与 D:\b\proj 共用同一份规则（跨项目串数据），
 * 追加路径哈希后既保留可读性，又保证不同路径的项目互相隔离。
 *
 * 哈希输入必须是全项目统一的目录判等口径（canonWorkDir）：
 * `D:\work\x`、`/mnt/d/work/x` 与 `\\wsl.localhost\Ubuntu\mnt\d\work\x`
 * 都归一到 `/d/work/x`，同一项目不会因打开方式不同分裂成多套记忆。
 */
export function getProjectFolderSlug(workDir: string): string {
  const canon = canonWorkDir(workDir)
  const hash = createHash('sha1').update(canon, 'utf-8').digest('hex').slice(0, 6)
  return `${safeProjectName(canon)}-${hash}`
}

/**
 * 上一代项目标识：目录名 + 归一化绝对路径短哈希。
 * 只用于升级时定位旧版已经存在的记忆目录与 project_key，不再用于新写入。
 *
 * 必须与 5278ded 的真实实现逐项一致（resolve → 反斜杠转正斜杠 → 小写 → sha256 前 8 位），
 * 名称也取同一份归一化路径的 basename：历史实现是在小写路径上取目录名，
 * 大小写不一致或未 resolve 的路径算出的键对不上，旧目录就会永远匹配不到。
 */
export function getLegacyHashProjectFolderSlug(workDir: string): string {
  const cleanPath = resolve(workDir).replace(/\\/g, '/').toLowerCase()
  const name = basename(cleanPath) || 'project'
  const safeName = name.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_') || 'project'
  const hash = createHash('sha256').update(cleanPath, 'utf-8').digest('hex').slice(0, 8)
  return `${safeName}-${hash}`
}

/** 获取指定工作目录对应的长期记忆存储子目录 */
export function resolveProjectMemoryDir(cfg: AppConfig | undefined, workDir: string): string {
  const root = resolveProjectMemoryRootDir(cfg)
  const slug = getProjectFolderSlug(workDir)
  return join(root, slug)
}

/** 新 slug 形如「目录名-6位十六进制」：反推旧版目录名时只剥掉这一层后缀；上一代哈希是 8 位，一并兼容 */
function legacyProjectDirOf(projectDir: string): string {
  const name = basename(projectDir)
  return join(dirname(projectDir), name.replace(/-[0-9a-f]{6,8}$/, ''))
}

/** 只含模板/空壳的文件没有用户数据，迁移时可以让旧目录的内容覆盖它 */
function isPlaceholderFile(path: string): boolean {
  let text: string
  try {
    text = readFileSync(path, 'utf-8').trim()
  } catch {
    return false
  }
  if (!text) return true
  if (
    [DEFAULT_GLOBAL_PITFALLS_HEADER, DEFAULT_PROJECT_PITFALLS_HEADER, DEFAULT_USER_PROFILE, DEFAULT_TASKS_INDEX_HEADER]
      .some((template) => template.replace(/\r\n?/g, '\n').trim() === text.replace(/\r\n?/g, '\n'))
  ) {
    return true
  }
  try {
    const parsed = JSON.parse(text) as { sessions?: unknown; candidates?: unknown }
    if (parsed && typeof parsed === 'object') {
      if (parsed.sessions && typeof parsed.sessions === 'object' && Object.keys(parsed.sessions).length === 0) return true
      if (Array.isArray(parsed.candidates) && parsed.candidates.length === 0) return true
    }
  } catch {
    // 非 JSON 的普通文件按内容判断即可
  }
  return false
}

/** 把旧目录里目标缺失（或目标只是模板空壳）的条目搬到新目录，绝不覆盖已有用户数据 */
function mergeLegacyDir(from: string, to: string): void {
  let names: string[]
  try {
    names = readdirSync(from)
  } catch {
    return
  }
  for (const name of names) {
    const src = join(from, name)
    const dst = join(to, name)
    let srcStat: ReturnType<typeof statSync>
    try {
      srcStat = statSync(src)
    } catch {
      continue
    }
    let dstStat: ReturnType<typeof statSync> | undefined
    try {
      dstStat = statSync(dst)
    } catch {
      dstStat = undefined
    }
    if (!dstStat) {
      try {
        renameSync(src, dst)
      } catch {
        try {
          if (srcStat.isDirectory()) {
            mkdirSync(dst, { recursive: true })
            mergeLegacyDir(src, dst)
            // 递归合并对搬不动的条目是「留在原地」，这里必须确认旧目录已空才删除：
            // 无条件 rmSync 会把没搬走的会话、归档与反馈一次性永久删掉。
            try {
              if (readdirSync(src).length === 0) rmSync(src, { recursive: true, force: true })
            } catch {
              // 旧目录清不掉不影响使用
            }
          } else {
            copyFileSync(src, dst)
            unlinkSync(src)
          }
        } catch {
          // 单个条目搬不动就留在旧目录，不能因此中断其它数据迁移
        }
      }
      continue
    }
    if (srcStat.isDirectory() && dstStat.isDirectory()) {
      mergeLegacyDir(src, dst)
      try {
        if (readdirSync(src).length === 0) rmSync(src, { recursive: true, force: true })
      } catch {
        // 旧目录清不掉不影响使用
      }
      continue
    }
    if (srcStat.isFile() && dstStat.isFile() && isPlaceholderFile(dst)) {
      try {
        copyFileSync(src, dst)
        unlinkSync(src)
      } catch {
        // 保留旧文件，等下次启动再试
      }
    }
  }
}

/**
 * 收编一个旧目录：新目录不存在时先尝试整目录改名，改名失败（文件被占用、跨卷等）
 * 立即降级为逐项合并，绝不能因为一次 rename 失败就让本会话看不到历史记忆。
 */
function adoptLegacyDir(legacy: string, projectDir: string): void {
  if (!existsSync(legacy)) return
  try {
    if (!existsSync(projectDir)) {
      try {
        renameSync(legacy, projectDir)
        return
      } catch {
        // 改名失败：建出目标目录后走逐项合并（P14）
        mkdirSync(projectDir, { recursive: true })
      }
    }
    mergeLegacyDir(legacy, projectDir)
    try {
      if (readdirSync(legacy).length === 0) rmSync(legacy, { recursive: true, force: true })
    } catch {
      // 清不掉空目录不影响使用
    }
  } catch (error) {
    console.error('旧版项目记忆目录迁移失败', legacy, error)
  }
}

/**
 * 迁移项目记忆目录到当前 slug。
 * 覆盖两代旧命名：最老的「纯目录名」与上一代「目录名 + 原始路径哈希」。
 * 新目录已存在（通常是被 ensureMemoryFiles 建出的模板空壳）时逐项合并，
 * 避免升级后会话注册表、任务归档、反馈记录「消失」。
 */
export function migrateLegacyProjectDir(projectDir: string, workDir?: string): void {
  if (!projectDir) return
  const candidates: string[] = []
  if (workDir) {
    const hashLegacy = join(dirname(projectDir), getLegacyHashProjectFolderSlug(workDir))
    if (hashLegacy !== projectDir) candidates.push(hashLegacy)
  }
  const nameLegacy = legacyProjectDirOf(projectDir)
  if (nameLegacy !== projectDir && !candidates.includes(nameLegacy)) candidates.push(nameLegacy)
  for (const legacy of candidates) {
    if (!existsSync(legacy)) continue
    adoptLegacyDir(legacy, projectDir)
    // 纯目录名键无法从路径反推归属：收编发生在建库之前，先把认领事实落成文件，
    // 等 ensureMemoryStore 有了连接再登记到 meta（否则旧版备份会因「无法确认归属」被隐藏）
    if (legacy === nameLegacy && existsSync(projectDir)) markLegacyAdoption(projectDir, basename(legacy))
  }
}

const LEGACY_ADOPTION_MARKER = '.legacy-adopted'

function markLegacyAdoption(projectDir: string, legacyName: string): void {
  try {
    writeFileSync(join(projectDir, LEGACY_ADOPTION_MARKER), legacyName, 'utf-8')
  } catch {
    // 标记写不进去只影响旧备份的归属登记，不影响数据迁移本身
  }
}

/** 读取并清除收编标记：调用方在建立数据库连接后登记归属 */
export function takeLegacyAdoption(projectDir: string): string | undefined {
  const file = join(projectDir, LEGACY_ADOPTION_MARKER)
  try {
    const name = readFileSync(file, 'utf-8').trim()
    unlinkSync(file)
    return name || undefined
  } catch {
    return undefined
  }
}

export const DEFAULT_GLOBAL_PITFALLS_HEADER = `# 全局开发踩坑与防错规则 (Global PITFALLS)

跨项目通用的环境配置、Shell 脚本规范、Git 协作与安全编码规则。每个新会话启动时由 AI 自动读取遵守。

## 环境与构建

## 架构与依赖

## 跨平台与IPC
`

/**
 * 历史版本的全局模板（自带 3 条示例规则）。
 * 老用户磁盘上仍是这份内容，升级时必须按内置模板跳过导入，否则示例会被当成真实规则注入。
 */
export const LEGACY_GLOBAL_PITFALLS_TEMPLATE = `# 全局开发踩坑与防错规则 (Global PITFALLS)

跨项目通用的环境配置、Shell 脚本规范、Git 协作与安全编码规则。每个新会话启动时由 AI 自动读取遵守。

## 环境与构建
- [终端与编码] Windows 平台处理路径时优先使用正斜杠并注意命令行引号转义 -> **禁止直接拼接未经引用的路径参数**

## 架构与依赖
- [代码规范] 新增导出函数与结构体 -> **必须包含清晰的中文注释，优先保证代码可读性**

## 跨平台与IPC
- [并发与死锁] 跨进程文件读写或锁竞争 -> **必须确保存在严格的超时熔断与释放机制**
`

export const DEFAULT_PROJECT_PITFALLS_HEADER = `# 项目踩坑与防错规则 (Project PITFALLS)

本项目的历史踩坑教训与防错操作准则，由独立总结进程自动提炼或人工登记。干活 Agent 在处理当前项目任务时必须严格遵守。

## 环境与构建

## 架构与依赖

## 数据库与存储

## 跨平台与IPC

## 业务逻辑规则
`

export const DEFAULT_USER_PROFILE = `# 用户画像 (User Profile)

跨项目稳定的用户偏好与协作方式。只记录用户明确表达或反复体现的偏好，不记录临时任务信息。

## 沟通与语言

## 技术栈与环境

## 代码与协作偏好

## 明确禁止/反感
`

const DEFAULT_TASKS_INDEX_HEADER = `# 任务归档索引表 (Task Index)

| 日期 | 标签 | 任务摘要 | 详情文件 |
| :--- | :--- | :--- | :--- |
`

/**
 * 初始化并确保记忆存储目录及基础模板文件存在
 * @param globalDir 全局记忆目录
 * @param projectDir 项目记忆子目录（可选）
 * @param workDir 当前工作目录原文（可选）：用于把上一代「路径哈希」目录一并迁移到当前 slug
 */
export function ensureMemoryFiles(globalDir: string, projectDir?: string, workDir?: string): void {
  // 1. 初始化全局记忆
  if (!existsSync(globalDir)) {
    mkdirSync(globalDir, { recursive: true })
  }
  const globalPitfallsPath = join(globalDir, 'PITFALLS.md')
  if (!existsSync(globalPitfallsPath)) {
    writeFileAtomic(globalPitfallsPath, DEFAULT_GLOBAL_PITFALLS_HEADER)
  }
  const userProfilePath = join(globalDir, 'USER.md')
  if (!existsSync(userProfilePath)) {
    writeFileAtomic(userProfilePath, DEFAULT_USER_PROFILE)
  }
  const globalCandidatesPath = join(globalDir, 'CANDIDATES.json')
  if (!existsSync(globalCandidatesPath)) {
    writeFileAtomic(globalCandidatesPath, JSON.stringify({ candidates: [] }, null, 2))
  }

  // 2. 初始化项目记忆
  if (projectDir) {
    // 先迁移旧版目录再建模板，否则新目录的空壳会挡住旧目录改名
    migrateLegacyProjectDir(projectDir, workDir)
    if (!existsSync(projectDir)) {
      mkdirSync(projectDir, { recursive: true })
    }
    const tasksDir = join(projectDir, 'tasks')
    if (!existsSync(tasksDir)) {
      mkdirSync(tasksDir, { recursive: true })
    }
    const sessionsDir = join(projectDir, 'sessions')
    if (!existsSync(sessionsDir)) {
      mkdirSync(sessionsDir, { recursive: true })
    }

    const projectPitfallsPath = join(projectDir, 'PITFALLS.md')
    if (!existsSync(projectPitfallsPath)) {
      writeFileAtomic(projectPitfallsPath, DEFAULT_PROJECT_PITFALLS_HEADER)
    }

    const tasksIndexPath = join(tasksDir, 'INDEX.md')
    if (!existsSync(tasksIndexPath)) {
      writeFileAtomic(tasksIndexPath, DEFAULT_TASKS_INDEX_HEADER)
    }

    const registryPath = join(sessionsDir, 'registry.json')
    if (!existsSync(registryPath)) {
      writeFileAtomic(registryPath, JSON.stringify({ sessions: {} }, null, 2))
    }

    const projectCandidatesPath = join(projectDir, 'CANDIDATES.json')
    if (!existsSync(projectCandidatesPath)) {
      writeFileAtomic(projectCandidatesPath, JSON.stringify({ candidates: [] }, null, 2))
    }
  }
}
