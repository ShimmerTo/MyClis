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

function wslList(args: string[], timeoutMs = 15000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('wsl.exe', args, { windowsHide, encoding: 'buffer', timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? '')))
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
  } catch {
    return (wslCache = status)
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
