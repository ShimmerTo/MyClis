// 长期记忆目录与物理文件路径管理
import { existsSync, mkdirSync } from 'fs'
import { basename, join, resolve } from 'path'
import type { AppConfig } from '../../shared/types'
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

/**
 * 依据工作目录路径生成稳定的项目文件夹名称：直接使用原始项目名（过滤非法字符）
 * 示例：D:\work\my-clis -> my-clis
 * 彻底杜绝因跨机器、不同盘符或不同父路径绝对路径差异导致的长期记忆目录分裂
 */
export function getProjectFolderSlug(workDir: string): string {
  const cleanPath = (workDir || '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const name = basename(cleanPath) || 'project'
  // 过滤非法字符（保留英文字母、数字、下划线、中划线以及中文字符）
  const safeName = name.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_')
  return safeName
}

/** 获取指定工作目录对应的长期记忆存储子目录 */
export function resolveProjectMemoryDir(cfg: AppConfig | undefined, workDir: string): string {
  const root = resolveProjectMemoryRootDir(cfg)
  const slug = getProjectFolderSlug(workDir)
  return join(root, slug)
}

const DEFAULT_GLOBAL_PITFALLS_HEADER = `# 全局开发踩坑与防错规则 (Global PITFALLS)

跨项目通用的环境配置、Shell 脚本规范、Git 协作与安全编码规则。每个新会话启动时由 AI 自动读取遵守。

## 环境与构建
- [终端与编码] Windows 平台处理路径时优先使用正斜杠并注意命令行引号转义 -> **禁止直接拼接未经引用的路径参数**

## 架构与依赖
- [代码规范] 新增导出函数与结构体 -> **必须包含清晰的中文注释，优先保证代码可读性**

## 跨平台与IPC
- [并发与死锁] 跨进程文件读写或锁竞争 -> **必须确保存在严格的超时熔断与释放机制**
`

const DEFAULT_PROJECT_PITFALLS_HEADER = `# 项目踩坑与防错规则 (Project PITFALLS)

本项目的历史踩坑教训与防错操作准则，由独立总结进程自动提炼或人工登记。干活 Agent 在处理当前项目任务时必须严格遵守。

## 环境与构建

## 架构与依赖

## 数据库与存储

## 跨平台与IPC

## 业务逻辑规则
`

const DEFAULT_USER_PROFILE = `# 用户画像 (User Profile)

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
 */
export function ensureMemoryFiles(globalDir: string, projectDir?: string): void {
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
