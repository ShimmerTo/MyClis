import { TERMINALS } from '@shared/types'
import type { TerminalKind, TerminalPhase } from '@shared/types'

export const PHASE_LABEL: Record<TerminalPhase, string> = {
  booting: '启动中',
  ready: '已就绪',
  delivering: '投递中',
  running: '运行中',
  done: '已完成',
  ended: '会话已结束',
  error: '异常'
}

/** 会话已运行时长（列表卡片用） */
export const runTime = (startedAt: number): string => {
  const s = Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
  const m = Math.floor(s / 60)
  return m >= 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m} 分 ${String(s % 60).padStart(2, '0')} 秒`
}

/** 用最近一次输出距今的时间描述会话活跃度 */
export const outputState = (lastOutputAt: number): string => {
  const s = Math.floor((Date.now() - lastOutputAt) / 1000)
  if (s < 3) return '输出中…'
  if (s < 60) return `${s} 秒前还有输出`
  return '静默'
}

/** 系统终端的显示名（PowerShell / WSL） */
export const shellLabel = (kind: TerminalKind): string =>
  TERMINALS.find((t) => t.id === kind)?.label ?? kind

// 任务名解析与长期记忆注册表共用一份实现，避免主进程与渲染层各维护一套清洗规则
export {
  TASK_NAME_MAX,
  stripInjected,
  taskName,
  taskNameFull
} from '@shared/sessionTitle'
export type { TaskName, TaskNameSource } from '@shared/sessionTitle'

/**
 * 判断工具名是否属于向用户提问类工具（如 agy 的 ask_question、codebuddy/qoder 的 AskUserQuestion）。
 * 执行这类工具时，指示器换成「?」问号旋转图标。
 */
export const isQuestionTool = (tool?: string): boolean => {
  if (!tool) return false
  const name = tool.trim().toLowerCase()
  return name === 'ask_question' || name === 'askuserquestion' || name === 'ask_user_question' || name === 'question'
}


