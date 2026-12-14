/**
 * hook 上报的解析与裁决。
 *
 * 各 CLI 给 hook 的 JSON 字段略有出入，这里统一成内部事件再交给 TerminalManager；
 * 需要回话的只有 PreToolUse（权限裁决），其余事件返回 undefined 让 bridge 回空对象。
 */
import { existsSync, readFileSync, statSync } from 'fs'
import { resolve } from 'path'
import { clipText } from '../util'

export interface HookEventPayload {
  sessionId?: string
  name: string
  cwd?: string
  prompt?: string
  message?: string
  /** 通知细分类型（如 permission_prompt、idle_prompt） */
  notificationType?: string
  tool?: string
  input?: string
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * 按点路径取值（`toolCall.name` 这种嵌套字段）。
 * agy 的 hook payload 是 protojson：camelCase，工具调用整个塞在 toolCall 下面。
 */
function pick(source: Record<string, unknown>, path: string): unknown {
  let current: unknown = source
  for (const key of path.split('.')) {
    const record = current && typeof current === 'object' ? (current as Record<string, unknown>) : undefined
    if (!record) return undefined
    current = record[key]
  }
  return current
}

/** 多家 CLI 给同一件事用的字段名不一样，这里按候选顺序取第一个非空值 */
function anyOf(source: Record<string, unknown>, paths: string[]): string | undefined {
  for (const path of paths) {
    const value = str(pick(source, path))
    if (value) return value
  }
  return undefined
}

/** agy 的 workspacePaths 是 file:// URI 数组 */
function firstWorkspace(source: Record<string, unknown>): string | undefined {
  const list = pick(source, 'workspacePaths')
  if (!Array.isArray(list)) return undefined
  const first = list.find((item): item is string => typeof item === 'string')
  if (!first) return undefined
  const path = first.replace(/^file:\/\//i, '')
  try {
    const decoded = decodeURIComponent(path)
    return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded
  } catch {
    return path
  }
}

/**
 * 投递任务走的是「引导语 + @相对路径」，hook 拿到的 prompt 就是这一整行。
 * 展示要的是任务正文，所以顺着 @ 把文件读出来；读不到就原样保留。
 */
function resolvePromptText(prompt: string, cwd?: string): string {
  const at = prompt.indexOf('@')
  const base = cwd?.trim()
  if (at < 0 || !base) return prompt
  const ref = prompt.slice(at + 1).trim().replace(/^['"`]|['"`]$/g, '')
  if (!ref || /[\r\n]/.test(ref)) return prompt
  const abs = resolve(base, ref)
  try {
    if (!existsSync(abs) || !statSync(abs).isFile()) return prompt
    return readFileSync(abs, 'utf-8').trim() || prompt
  } catch {
    return prompt
  }
}

/** 工具参数只留一行摘要：整段 JSON 在卡片里没法看 */
function summarizeInput(tool: string, input: unknown): string {
  if (typeof input === 'string') return clipText(input, 200)
  if (!input || typeof input !== 'object') return ''
  const obj = input as Record<string, unknown>
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'description']) {
    const value = str(obj[key])
    if (value) return clipText(value, 200)
  }
  return clipText(JSON.stringify(obj), 200)
}

/** hook 上报 -> 内部事件。认不出事件名就丢掉，别把脏数据带进状态机 */
export function parseHookReport(payload: unknown): HookEventPayload | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const raw = payload as Record<string, unknown>
  const name = str(raw.hook_event_name) ?? str(raw.hookEventName) ?? str(raw.event)
  if (!name) return undefined
  // agy 不给事件名，靠 hook 命令里的参数从 URL 带回来（bridge 在缺 name 时把它补进 payload）
  const cwd = str(raw.cwd) ?? firstWorkspace(raw)
  const prompt = str(raw.prompt) ?? anyOf(raw, ['userRequest', 'promptText'])
  const message = str(raw.message) ?? str(raw.notification)
  const notificationType = str(raw.notification_type) ?? str(raw.notificationType) ?? str(raw.type)
  const tool = str(raw.tool_name) ?? str(raw.toolName) ?? anyOf(raw, ['toolCall.name'])
  const input = raw.tool_input ?? raw.toolInput ?? pick(raw, 'toolCall.args')
  return {
    sessionId: str(raw.session_id) ?? str(raw.sessionId) ?? str(raw.conversationId),
    name,
    cwd,
    prompt: prompt ? clipText(resolvePromptText(prompt, cwd), 200) : undefined,
    message: message ? clipText(message, 200) : undefined,
    notificationType,
    tool: tool ?? '工具',
    input: summarizeInput(tool ?? '工具', input)
  }
}

/**
 * 提问类工具（AskUserQuestion 等）问的是「选哪个答案」，不是「要不要执行命令」。
 * 自动同意只该放行后者：命中提问工具时调用方必须不回 allow，
 * 否则 qoder/claude 系的提问框会被「Allowed by PermissionRequest hook」直接关掉。
 */
export function isQuestionToolEvent(event: HookEventPayload, questionTools?: string[]): boolean {
  const name = event.tool?.trim().toLowerCase()
  // parseHookReport 在缺工具名时兜底成「工具」，不能拿它当真实工具名匹配
  if (!name || name === '工具') return false
  if (questionTools?.some((item) => item.trim().toLowerCase() === name)) return true
  // 适配器没声明时的通用兜底：常见提问工具名一律不放行，宁可多问一次
  return /^(ask_?question|ask_?user_?question|askuserquestion|question)$/.test(name)
}

/**
 * PreToolUse 的裁决回话。只有这个 CLI 开了自动同意、且它认裁决才回 allow；
 * 其它情况一律不回（undefined）— 那等于「不干预」，CLI 该怎么问还怎么问。
 *
 * hookEventName 是 qodercli 硬要求的：缺了它这条例决会被当成格式错误直接驳回
 * （表现为工具调用报错），codebuddy 则宽松，带上也没副作用。
 */
export function decideApproval(
  event: HookEventPayload,
  allow: boolean,
  supportsDecision: boolean,
  decisionFormat: 'hookSpecificOutput' | 'plain' | 'codex' | 'codebuddy' = 'hookSpecificOutput'
): Record<string, unknown> | undefined {
  if (!supportsDecision) return undefined
  // codebuddy 两套事件各认一套字段：
  // - PreToolUse：hookSpecificOutput.permissionDecision（直接工具调用，needsApproval 只看这一条）
  // - PermissionRequest：hookSpecificOutput.decision.behavior（REPL 这种「工具里再调工具」的内层审批，
  //   它走的是 checkPermission 而不是 needsApproval，PreToolUse 的 allow 到不了那里）
  // 只挂 PreToolUse 时，REPL 里的 rm -rf 这类高危命令仍会弹「requires confirmation every time」。
  if (decisionFormat === 'codebuddy') {
    if (event.name !== 'PreToolUse' && event.name !== 'PermissionRequest') return undefined
    if (!allow) return undefined
    if (event.name === 'PermissionRequest') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'allow', message: 'MyClis 已设为自动同意' }
        }
      }
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: 'MyClis 已设为自动同意'
      }
    }
  }
  if (decisionFormat === 'codex') {
    if (event.name !== 'PermissionRequest') return undefined
  } else {
    if (event.name !== 'PreToolUse') return undefined
  }

  if (!allow) {
    // 未开启自动同意时（设为不干预）：
    // plain 格式（如 agy）必须明确回 ask 转交原生交互问询，绝不能回空对象导致 CLI 判定为 Fail-Closed 拦截工具调用；
    // codex 与 hookSpecificOutput 格式回 undefined，让 bridge 回空对象 {} 转交原生交互弹窗/defer
    return decisionFormat === 'plain' ? { decision: 'ask' } : undefined
  }

  // 1. Antigravity (agy)：PreToolUse 只认顶层 {decision, reason}，取值按官方 schema 是
  // allow / deny / ask / force_ask / deny_unless_prior_grant；allow 就是自动放行，
  // auto_approve 不在枚举里，protojson 会直接判格式错误。
  if (decisionFormat === 'plain') {
    return { decision: 'allow', reason: 'MyClis 已设为自动同意' }
  }

  // 2. OpenAI Codex：在 PermissionRequest 事件上回传 hookSpecificOutput decision 行为
  if (decisionFormat === 'codex') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          message: 'MyClis 已设为自动同意'
        }
      }
    }
  }

  // 3. Claude Code 系 (qoder)
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: 'MyClis 已设为自动同意'
    }
  }
}
