import { spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import { tmpdir } from 'os'
import { decodeWslText } from '../pty/shells'
import { toShellLine, windowsHide } from '../util'
import { wrapForWsl } from './env'
import type { CliEnv } from './env'

/** 一次性执行参数：cwd 为 Windows 绝对路径，WSL 分支内部换算成 /mnt 路径并 cd */
export interface OneShotOptions {
  env: CliEnv
  args: string[]
  /** Windows 绝对路径；WSL 分支内部转换为 /mnt/<盘>/... 并 cd，转换失败直接返回错误 */
  cwd: string
  timeoutMs: number
  maxOutputBytes: number
  signal?: AbortSignal
}

/** 一次性执行结果：overflow/timedOut/aborted 任一为真都算失败 */
export interface OneShotResult {
  ok: boolean
  timedOut: boolean
  aborted: boolean
  overflow: boolean
  exitCode: number | null
  stdout: string
  stderr: string
}

/** 超时或取消后连子孙进程一起收掉：只杀 shell 会留下还在跑的 CLI 与 wsl.exe 内的进程 */
export function killProcessTree(pid?: number): void {
  if (pid === undefined) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide }).on('error', () => undefined)
      return
    }
    process.kill(pid, 'SIGKILL')
  } catch {
    // 进程已退出或没有权限时忽略：调用方还有兜底定时器负责收敛
  }
}

/** Windows 绝对路径 → WSL 挂载路径；不是盘符路径（UNC、相对路径）时返回 null，由调用方报错终止 */
function toWslMountPath(winPath: string): string | null {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(winPath.trim())
  if (!match) return null
  const rest = match[2].replace(/\\/g, '/').replace(/\/+$/, '')
  return `/mnt/${match[1].toLowerCase()}${rest ? `/${rest}` : ''}`
}

/** POSIX 单引号转义：cd 的目录与参数都可能含单引号 */
function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

/** 剥掉 OSC（含窗口标题等）与 DCS/APC/PM 这类以 ST 收尾的字符串序列 */
const OSC_SEQUENCE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const STRING_SEQUENCE = /\x1b[P^_][^\x1b]*(?:\x1b\\|\x9c)/g
/** CSI 覆盖私有序列（`\x1b[?25l`、`\x1b[>0c` 等），不能只认 `[0-9;]` */
const CSI_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]/g
const C1_CSI_SEQUENCE = /\x9b[0-?]*[ -/]*[@-~]/g
/** 其余双字符 ESC 序列（ESC c、ESC 7 等） */
const ESC_SEQUENCE = /\x1b[@-_]/g

/**
 * 清理 ANSI/OSC/CSI 私有序列与 \r（解析 CLI 输出前必须调用）。
 * \r 按行处理：同一行里的进度条会反复回到行首重写，只保留最后一次 \r 之后的内容，
 * 否则把控制字符一律删掉会把所有中间帧拼成一条假结果。
 */
export function stripAnsi(text: string): string {
  const withoutEscapes = text
    .replace(OSC_SEQUENCE, '')
    .replace(STRING_SEQUENCE, '')
    .replace(CSI_SEQUENCE, '')
    .replace(C1_CSI_SEQUENCE, '')
    .replace(ESC_SEQUENCE, '')
  const normalized = withoutEscapes
    .split('\n')
    .map((line) => {
      const index = line.lastIndexOf('\r')
      return index >= 0 ? line.slice(index + 1) : line
    })
    .join('\n')
  return normalized.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
}

/**
 * 在目标环境里一次性非交互执行 CLI 命令。
 * Windows 走 `spawn(line, { shell: true })`；WSL 走 `wsl.exe -e bash -lc`，
 * 先把 cwd 换算成 /mnt 路径再 cd —— CLI 只能看到任务目录，绝不能拿数据目录或用户工作目录当 cwd。
 * 超时/取消后强杀进程树，并用 5 秒兜底定时器收敛（close 事件不保证一定会到）。
 */
export function runOneShot(options: OneShotOptions): Promise<OneShotResult> {
  const { env, args, cwd, timeoutMs, maxOutputBytes, signal } = options
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, timedOut: false, aborted: true, overflow: false, exitCode: null, stdout: '', stderr: '' })
  }

  let wslScript = ''
  if (env.runtime === 'wsl') {
    const wslCwd = toWslMountPath(cwd)
    if (!wslCwd) {
      return Promise.resolve({
        ok: false,
        timedOut: false,
        aborted: false,
        overflow: false,
        exitCode: null,
        stdout: '',
        stderr: `WSL 任务目录无法转换为 /mnt 路径：${cwd}`
      })
    }
    const line = toShellLine(args, 'wsl')
    const seconds = Math.max(1, Math.round(timeoutMs / 1000))
    // 内层 timeout 只杀得到 bash 的子进程；外层 killProcessTree 收 wsl.exe，两层都留着才不残留
    const inner = `if command -v timeout >/dev/null 2>&1; then timeout -k 5 ${seconds} ${line}; else ${line}; fi`
    // 花括号把整段环境引导纳入 && 的右操作数：cd 失败时整条脚本立即以非 0 退出，
    // 不能只 && 到第一行、让后面的引导与 CLI 继续在 $HOME 里跑
    wslScript = `cd ${quotePosix(wslCwd)} && {\n${wrapForWsl(inner)}\n}`
  }
  const line = toShellLine(args)

  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let overflow = false
    let exitCode: number | null = null
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    let child: ChildProcess | undefined
    let timer: NodeJS.Timeout | undefined
    let fallback: NodeJS.Timeout | undefined

    const finish = (extra?: string): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (fallback) clearTimeout(fallback)
      signal?.removeEventListener('abort', onAbort)
      if (extra) err.push(Buffer.from(extra, 'utf8'))
      if (overflow) err.push(Buffer.from(`\n输出超过 ${maxOutputBytes} 字节上限，任务已判定失败`, 'utf8'))
      resolve({
        ok: exitCode === 0 && !timedOut && !aborted && !overflow,
        timedOut,
        aborted,
        overflow,
        exitCode,
        stdout: decodeWslText(Buffer.concat(out)),
        stderr: decodeWslText(Buffer.concat(err))
      })
    }

    const stop = (): void => {
      killProcessTree(child?.pid)
      if (fallback) return
      fallback = setTimeout(() => finish(), 5000)
    }

    const onAbort = (): void => {
      if (settled) return
      aborted = true
      stop()
    }

    const collect = (chunk: Buffer, target: Buffer[]): void => {
      if (overflow) return
      if (size + chunk.length > maxOutputBytes) {
        overflow = true
        // 超限即失败：立即收掉进程树，不再等它跑满整个超时窗口
        stop()
        return
      }
      size += chunk.length
      target.push(chunk)
    }

    timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      stop()
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      child =
        env.runtime === 'wsl'
          ? spawn('wsl.exe', [...(env.distro ? ['-d', env.distro] : []), '-e', 'bash', '-lc', wslScript], {
              windowsHide,
              cwd: tmpdir(),
              stdio: ['ignore', 'pipe', 'pipe']
            })
          : spawn(line, {
              shell: true,
              windowsHide,
              cwd,
              stdio: ['ignore', 'pipe', 'pipe']
            })
    } catch (error) {
      finish(`启动 CLI 失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      collect(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), out)
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      collect(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), err)
    })
    child.on('error', (error: Error) => {
      finish(`启动 CLI 失败：${error.message}`)
    })
    child.on('close', (code) => {
      exitCode = code
      finish()
    })
  })
}
