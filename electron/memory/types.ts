// 长期记忆数据模型与契约定义
import type { SessionMemoryStatus } from '../../shared/types'

/** 踩坑铁律核心分类 */
export type PitfallCategory =
  | '环境与构建'
  | '架构与依赖'
  | '数据库与存储'
  | '跨平台与IPC'
  | '业务逻辑铁律'
  | '其他经验'

/** 单条踩坑铁律 */
export interface PitfallRule {
  category: string
  rule: string
}

/** 单次任务归档详情结构 */
export interface TaskSummary {
  /** 任务英文短标识，如 fix-ipc-deadlock */
  slug: string
  /** 核心标签列表 */
  tags: string[]
  /** 50字以内的一句话核心总结 */
  oneLineSummary: string
  /** 任务目标与背景简述 */
  background: string
  /** 核心变更列表（带对应文件） */
  changes: string[]
  /** 方案选择原因与遗留待办 */
  decisionsAndTodos: string
}

/** 会话采集注册表单项（落盘于 sessions/registry.json） */
export interface SessionRegistryItem {
  id: string
  started_at: string
  ended_at?: string
  status: SessionMemoryStatus
  base_commit?: string
  files_changed_count?: number
  summary_file?: string | null
  title?: string
  cli?: string
  nativeSessionId?: string
  transcriptFile?: string
}

/** 会话采集注册表文件格式 */
export interface SessionRegistryFile {
  sessions: Record<string, SessionRegistryItem>
}
