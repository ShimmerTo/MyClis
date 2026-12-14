import type { SpawnOptions, ExecFileOptions } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import type { TerminalKind } from '../shared/types'

/** 展示用的文本截断：hook 上报的工具参数可能很长，只留前面一段 */
export function clipText(value: string, max = 200): string {
  const text = value.trim().replace(/\s+/g, ' ')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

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
 * 解包 Windows 下由 npm 等包装的 .cmd/.bat 脚本。
 *
 * PowerShell 执行外部 .cmd/.bat 脚本时，操作系统底层必须调用 cmd.exe，
 * 而 cmd.exe 存在硬编码的 8191 字符（8KB）命令行总长度限制。当启动注入了
 * 较长的记忆/防错规则时（如 >8KB），cmd.exe 会直接报错「命令行太长。」。
 *
 * 如果目标是一个 Node CLI 包装脚本，且同目录下有 node.exe（或系统 node）及入口 js 文件，
 * 则直接将其解构成 [nodeExe, targetJs]，让 PowerShell 直接以 Win32 原生进程拉起，
 * 彻底绕过 cmd.exe，命令行上限提升至 Windows 原生的 32,767 字符，且不受 ExecutionPolicy 拦截。
 */
export function unwrapCmdScript(bin: string): { exe: string; target: string } | null {
  if (!/\.(?:cmd|bat)$/i.test(bin)) return null
  try {
    if (!existsSync(bin)) return null
    const content = readFileSync(bin, 'utf-8')
    const dir = dirname(bin)
    const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!line.includes('%*')) continue
      const match = /["'](?:%(?:~)?dp0%\\)?([^"'\r\n%]+)["']\s+%[*0-9]/i.exec(line)
      if (match) {
        const candidate = resolve(dir, match[1].trim())
        if (existsSync(candidate)) {
          const adjacentNode = join(dir, 'node.exe')
          const exe = existsSync(adjacentNode) ? adjacentNode : 'node'
          return { exe, target: candidate }
        }
      }
      const matchNoQuote = /(?:%(?:~)?dp0%\\)?(\S+)\s+%[*0-9]/i.exec(line)
      if (matchNoQuote) {
        const candidate = resolve(dir, matchNoQuote[1].trim())
        if (existsSync(candidate)) {
          const adjacentNode = join(dir, 'node.exe')
          const exe = existsSync(adjacentNode) ? adjacentNode : 'node'
          return { exe, target: candidate }
        }
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * 把命令行拼成可键入 shell 的一行（简单引号包裹含空格参数）。
 * WSL 里的 POSIX shell 会把键入行里的 `\` 当转义吃掉，路径参数统一转成正斜杠。
 * 不传 shell 走 cmd.exe 的引号规则：那不是终端类型，是 `spawn(..., { shell: true })` 用的那套。
 */
export function toShellLine(args: string[], shell?: TerminalKind): string {
  if (shell === 'powershell') {
    let effectiveArgs = args
    if (args.length > 0) {
      const unwrapped = unwrapCmdScript(args[0])
      if (unwrapped) {
        effectiveArgs = [unwrapped.exe, unwrapped.target, ...args.slice(1)]
      }
    }
    const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`
    return `& ${effectiveArgs.map(quote).join(' ')}`
  }
  if (shell === 'wsl') {
    const quote = (value: string): string => `'${value.replace(/\\/g, '/').replace(/'/g, `'"'"'`)}'`
    return args.map(quote).join(' ')
  }
  return args.map((value) => (/[\s&|<>^]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value)).join(' ')
}
