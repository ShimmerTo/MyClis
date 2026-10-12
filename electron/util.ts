import type { SpawnOptions, ExecFileOptions } from 'child_process'

/** 展示用的文本截断：hook 上报的工具参数可能很长，只留前面一段 */
export function clipText(value: string, max = 200): string {
  const text = value.trim().replace(/\s+/g, ' ')
  return text.length > max ? `${text.slice(0, max)}…` : text
}
import type { TerminalKind } from '../shared/types'

/** Windows 下隐藏子进程控制台窗口 */
export const windowsHide: ExecFileOptions['windowsHide'] & SpawnOptions['windowsHide'] = true

/**
 * 同一个问题最多 60 秒报一次日志。
 * hook 上报是每次工具调用都来的高频路径，故障时会以每秒几次的速度刷屏；
 * 而这类故障（认不出事件名、认领不到终端）此前是完全静默的，排查只能靠猜。
 * 只记键名与标识，绝不记正文 —— 日志里不许出现提示词、工具参数这类内容。
 */
const warned = new Map<string, number>()
export function warnOnce(key: string, message: string, detail?: Record<string, unknown>): void {
  const now = Date.now()
  const at = warned.get(key)
  if (at && now - at < 60_000) return
  warned.set(key, now)
  console.error(message, detail ?? {})
}

/**
 * 把命令行拼成可键入 shell 的一行（简单引号包裹含空格参数）。
 * WSL 里的 POSIX shell 会把键入行里的 `\` 当转义吃掉，路径参数统一转成正斜杠。
 * 不传 shell 走 cmd.exe 的引号规则：那不是终端类型，是 `spawn(..., { shell: true })` 用的那套。
 */
export function toShellLine(args: string[], shell?: TerminalKind): string {
  if (shell === 'powershell') {
    const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`
    return `& ${args.map(quote).join(' ')}`
  }
  if (shell === 'wsl') {
    const quote = (value: string): string => `'${value.replace(/\\/g, '/').replace(/'/g, `'"'"'`)}'`
    return args.map(quote).join(' ')
  }
  return args.map((value) => (/[\s&|<>^]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value)).join(' ')
}
