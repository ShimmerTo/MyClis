/**
 * 会话展示名的统一口径：会话导轨、历史卡片与长期记忆页共用，
 * 主进程（记忆注册表）也直接引用这里，避免两套截断 / 清洗规则各说各话。
 */

/** 任务名的字符上限：卡片最多显示三行，超出的字数留给弹窗标题 */
export const TASK_NAME_MAX = 160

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
  /** 编排会话下发任务的首行：主 CLI 不接收正文，编排任务靠它保住任务名 */
  flowTask?: string
  /** CLI 自己给这条会话起的标题 */
  title?: string
  /** 会话首条用户消息 */
  initialQuery?: string
}

/** 名称的来源按优先级取第一个有值的，不截断 */
const resolveName = (source: TaskNameSource, fallback: string): TaskName => {
  const manual = source.manualName?.trim()
  if (manual) return { text: manual, fromQuery: false }
  const flowTask = stripInjected(source.flowTask ?? '').split('\n').map((l) => l.trim()).find((l) => l)
  if (flowTask) return { text: flowTask, fromQuery: false }
  const native = stripInjected(source.title ?? '').split('\n').map((l) => l.trim()).find((l) => l)
  if (native) return { text: native, fromQuery: false }
  const query = stripInjected(source.initialQuery ?? '').split('\n').map((l) => l.trim()).find((l) => l) ?? ''
  if (!query) return { text: fallback, fromQuery: false }
  return { text: query, fromQuery: true }
}

/** 从编排任务正文提取列表展示名：取首个非空行，按任务名上限截断 */
export const flowTaskName = (input?: string): string | undefined => {
  const line = stripInjected(input ?? '').split('\n').map((l) => l.trim()).find((l) => l)
  return line ? clip(line) : undefined
}

/** 卡片标题的任务名：手动改过的名称优先，其次 CLI 自己起的标题，再取首问首个非空行，都没有才用目录名 */
export const taskName = (source: TaskNameSource, fallback: string): TaskName => {
  const name = resolveName(source, fallback)
  return { ...name, text: clip(name.text) }
}

/** 同上，但取未截断的全文：行内改名的输入框初值用它，别把列表里的省略号尾巴当成名称写回去 */
export const taskNameFull = (source: TaskNameSource, fallback: string): string =>
  resolveName(source, fallback).text
