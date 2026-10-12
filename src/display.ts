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

/** 任务名的字符上限：卡片最多显示三行，超出的字数留给弹窗标题 */
const TASK_NAME_MAX = 160

/**
 * 投递时 CLI 会往消息里塞包裹块（system-reminder 之类的上下文提示），
 * 它们不是用户写的内容，展示前整块去掉。
 */
export const stripInjected = (text: string): string =>
  text
    .replace(/<system-reminder[^>]*>[\s\S]*?(?:<\/system-reminder>|$)/gi, '')
    .replace(/<local-command-stdout[^>]*>[\s\S]*?(?:<\/local-command-stdout>|$)/gi, '')
    .replace(/<\/?(?:command-name|command-message|command-args|user-prompt-submit-hook)[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

const clip = (text: string): string =>
  text.length > TASK_NAME_MAX ? `${text.slice(0, TASK_NAME_MAX)}…` : text

export interface TaskName {
  text: string
  /** 名字来自首问，卡片不再重复显示首问 */
  fromQuery: boolean
}

/** 会话名称的三个来源，按优先级排 */
export interface TaskNameSource {
  /** 用户或主 CLI 手动改过的名称（/myclis-rename） */
  manualName?: string
  /** CLI 自己给这条会话起的标题 */
  title?: string
  /** 会话首条用户消息 */
  initialQuery?: string
}

/** 名称的三个来源按优先级取第一个有值的，不截断 */
const resolveName = (source: TaskNameSource, fallback: string): TaskName => {
  const manual = source.manualName?.trim()
  if (manual) return { text: manual, fromQuery: false }
  const native = stripInjected(source.title ?? '').split('\n').map((l) => l.trim()).find((l) => l)
  if (native) return { text: native, fromQuery: false }
  const query = stripInjected(source.initialQuery ?? '').split('\n').map((l) => l.trim()).find((l) => l) ?? ''
  if (!query) return { text: fallback, fromQuery: false }
  return { text: query, fromQuery: true }
}

/** 卡片标题的任务名：手动改过的名称优先，其次 CLI 自己起的标题，再取首问首个非空行，都没有才用目录名 */
export const taskName = (source: TaskNameSource, fallback: string): TaskName => {
  const name = resolveName(source, fallback)
  return { ...name, text: clip(name.text) }
}

/** 同上，但取未截断的全文：行内改名的输入框初值用它，别把列表里的省略号尾巴当成名称写回去 */
export const taskNameFull = (source: TaskNameSource, fallback: string): string =>
  resolveName(source, fallback).text

/**
 * 判断工具名是否属于向用户提问类工具（如 agy 的 ask_question、codebuddy/qoder 的 AskUserQuestion）。
 * 执行这类工具时，指示器换成「?」问号旋转图标。
 */
export const isQuestionTool = (tool?: string): boolean => {
  if (!tool) return false
  const name = tool.trim().toLowerCase()
  return name === 'ask_question' || name === 'askuserquestion' || name === 'ask_user_question' || name === 'question'
}


