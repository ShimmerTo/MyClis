import { execFile } from 'child_process'
import type { TerminalKind, WslStatus } from '../../shared/types'
import { windowsHide } from '../util'

export interface ShellSpec {
  file: string
  args: string[]
}

/** 探测一次要几百毫秒，进程内缓存；设置页重新打开想强刷可传 force */
let wslCache: WslStatus | undefined
/** 首探只跑一趟：启动那一刻有几处同时问「WSL 在不在」，不该各自起一批 wsl.exe */
let wslPending: Promise<WslStatus> | undefined

/**
 * wsl.exe 的列表输出编码不固定：老版本是 UTF-16LE（带 BOM），新版可能是 UTF-8。
 * 有 BOM 就按 BOM 走，没有就看是不是隔一个字节一个 0 的 UTF-16LE 特征。
 */
/** 供 CLI 探测复用：wsl.exe 的输出编码不固定，一律走这个解码 */
export function decodeWslText(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le').slice(1)
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString('utf-8').slice(1)
  let nulAtOdd = 0
  for (let i = 1; i < Math.min(buf.length, 64); i += 2) if (buf[i] === 0) nulAtOdd++
  return nulAtOdd > 4 ? buf.toString('utf16le') : buf.toString('utf-8')
}

/** Docker Desktop 自建的两个发行版只服务容器，开成开发终端没有意义 */
const DOCKER_DISTRO = /^docker-desktop/i

/**
 * wsl.exe 明确报告「没有已安装的分发版」或「WSL 未启用」：这属于确定结论，不是探测失败。
 * 两类错误码都只在「本机确实用不了 WSL」时出现，界面据此给「启用 WSL / 装发行版」的指引。
 */
const NO_DISTRO = /(没有已安装的分发版|尚未安装任何发行版|no installed distributions|has no installed distributions|WSL_E_DISTRO_NOT_FOUND|WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED|optional component is not enabled)/i

/**
 * 拼出 wsl.exe 失败时的两路输出。
 * wsl.exe 把错误正文写在 stdout（stderr 一般为空），只看 stderr 会把「零发行版 / 未启用 WSL」
 * 误判成未知原因；spawn 本身失败时则只有 stderr。优先 stdout，再补 stderr。
 */
function decodeFailureText(err: unknown): string {
  const typed = err as {
    wslStdout?: Buffer
    wslStderr?: Buffer
    stdout?: string | Buffer | null
    stderr?: string | Buffer | null
  } | null
  const parts: string[] = []
  for (const buf of [typed?.wslStdout ?? typed?.stdout, typed?.wslStderr ?? typed?.stderr]) {
    if (Buffer.isBuffer(buf)) parts.push(decodeWslText(buf))
    else if (typeof buf === 'string') parts.push(buf)
  }
  return parts.join('\n').replace(/\u0000/g, '')
}

/**
 * 探测失败归因：返回 undefined 表示「本机确实没有能用的发行版」，返回字符串表示「这次没查成」。
 * 查不到 ≠ 没有：超时、IPC 异常、WSL 服务没起来都只算未知，由界面提示用户重试。
 */
function probeFailureReason(err: unknown): string | undefined {
  const typed = err as { killed?: boolean; code?: string | number; message?: string } | null
  // wsl.exe 都不存在：确定没装，按「没有发行版」报，不归为探测失败
  if (typed?.code === 'ENOENT') return undefined
  // 超时优先：被杀掉时输出可能只残留冷启动日志，拿它当原因反而误导
  if (typed?.killed) return '探测超时（15 秒未返回），WSL 可能正在冷启动'
  const output = decodeFailureText(err)
  // 「没有已安装的分发版」对两路合起来的文本判定：这是确定结论，不该被当成探测失败
  if (NO_DISTRO.test(output)) return undefined
  const line = output
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean)
  if (line) return line
  return typed?.message?.trim() || '未知原因'
}

function wslList(args: string[], timeoutMs = 15000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('wsl.exe', args, { windowsHide, encoding: 'buffer', timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''))
      if (!err) return resolve(out)
      // 失败时必须把 stdout 一并带上去：wsl.exe 的报错正文全在这路，丢了就只能归成「未知原因」
      reject(Object.assign(err, {
        wslStdout: out,
        wslStderr: Buffer.isBuffer(stderr) ? stderr : Buffer.alloc(0)
      }))
    })
  })
}

/**
 * WSL 是否可用 + 装了哪些发行版；distros 为空视为不可用（没有发行版就没法开终端）。
 *
 * 一律异步：wsl.exe 冷启动（虚拟机/服务还没起来）实测能到一两秒，以前用 execFileSync 等它，
 * 启动流程里那两趟同步 spawn 就把主进程按住 —— 窗口还没建出来的那几秒就是它。
 */
export async function wslStatus(force = false): Promise<WslStatus> {
  if (force) {
    wslCache = undefined
    wslPending = undefined
  }
  if (wslCache && !force) return wslCache
  if (!force && wslPending) return wslPending
  const task = probeWslStatus()
  if (!force) {
    wslPending = task
    task.finally(() => {
      if (wslPending === task) wslPending = undefined
    })
  }
  return task
}

/** 同步视图：只在首探已经落地时可用；拿不到就返回 undefined，由调用方决定怎么如实报告 */
export function wslStatusCached(): WslStatus | undefined {
  return wslCache
}

async function probeWslStatus(): Promise<WslStatus> {
  const status: WslStatus = { available: false, distros: [] }
  try {
    const out = await wslList(['--list', '--quiet'], 15000)
    status.distros = decodeWslText(out)
      .split(/\r?\n/)
      .map((s) => s.replace(/\u0000/g, '').trim())
      .filter((s) => s && !DOCKER_DISTRO.test(s))
  } catch (error: unknown) {
    // 探测失败要如实往上透传：界面据此说「状态未知」，不能拿空列表冒充「本机没装」
    const reason = probeFailureReason(error)
    if (!reason) return (wslCache = status)
    status.error = reason
    // 失败结论不入缓存（与 cli/env.ts 的约定一致）：一次 15s 超时不该把「不可用」钉到重启为止
    return status
  }
  status.available = status.distros.length > 0
  return (wslCache = status)
}

/**
 * Windows 路径翻成 WSL 里的 POSIX 路径：
 * `D:\a\b` -> `/mnt/d/a/b`；`\\wsl.localhost\Ubuntu\home\x` -> `/home/x`。
 */
export function toWslPath(winPath: string): string {
  const p = winPath.trim()
  if (!p || p.startsWith('/')) return p
  const unc = /^\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+\\(.*)$/i.exec(p)
  if (unc) {
    const rest = unc[1].replace(/\\/g, '/')
    return rest ? `/${rest}` : '/'
  }
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(p)
  if (drive) {
    const rest = drive[2].replace(/\\/g, '/')
    return `/mnt/${drive[1].toLowerCase()}${rest ? `/${rest}` : ''}`
  }
  return p.replace(/\\/g, '/')
}

/**
 * 解析终端的可执行与参数。
 * WSL 用 `wsl.exe -d <distro> --cd <posix cwd>`：distro 留空走系统默认发行版，
 * cwd 必须翻译成发行版内的路径，Windows 路径直接给会让 wsl 落在默认家目录。
 */
export async function resolveShell(
  kind: TerminalKind,
  opts: { distro?: string; cwd?: string } = {}
): Promise<ShellSpec | null> {
  if (kind === 'powershell') return { file: 'powershell.exe', args: ['-NoProfile'] }
  if (!(await wslStatus()).available) return null
  const args: string[] = []
  const distro = opts.distro?.trim()
  if (distro) args.push('-d', distro)
  if (opts.cwd?.trim()) args.push('--cd', toWslPath(opts.cwd))
  return { file: 'wsl.exe', args }
}
