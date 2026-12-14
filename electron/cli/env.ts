/**
 * CLI 运行环境：同一个 CLI 既可能装在 Windows 上，也可能装在 WSL 发行版里。
 *
 * 这里只回答两件事 —— 该环境的家目录（主进程 fs 能直接用的形态）与路径形态换算。
 * 适配器声明的永远是「家目录下的相对布局」，POSIX 形态只在真正喂给发行版进程的使用点
 * （探测脚本、hook command、pi 的 -e 参数）临时生成，绝不回灌进适配器。
 *
 * 已实测：主进程 fs 能直接读写 `\\wsl.localhost\<distro>\home\<user>`，
 * 所以 transcript / hooks.json 这些都不必绕道 wsl.exe。
 */
import { exec, execFile } from 'child_process'
import { TextDecoder } from 'util'
import { homedir } from 'os'
import { join } from 'path'
import type { TerminalKind } from '../../shared/types'
import { decodeWslText, toWslPath, wslStatus } from '../pty/shells'
import { windowsHide } from '../util'

export type CliRuntime = 'windows' | 'wsl'

export interface CliEnv {
  runtime: CliRuntime
  /** 用户配置里选的发行版，留空 = 默认发行版 */
  distro?: string
  /** 真正落到的发行版名（distro 留空时由 `wsl -l -v` 的 `*` 行解析） */
  resolvedDistro?: string
  /** 主进程 fs 用的家目录绝对路径：Windows 是 `C:\Users\x`，WSL 是 UNC */
  home: string
  /** 家目录在「该环境默认 shell」里的形态：Windows 给 Git Bash 的 `/c/...`，WSL 给 `/home/...` */
  posixHome: string
  /** 家目录解析失败的原因；有值时 home/posixHome 不可用，调用方必须如实报错，不得当成未安装 */
  resolveError?: string
}

const UNC_PREFIX = '\\\\wsl.localhost\\'

/** 缓存按请求的发行版名分桶（含留空 = 默认发行版这一档） */
interface WslHome {
  home: string
  posixHome: string
  resolvedDistro?: string
  error?: string
}

const homeCache = new Map<string, WslHome>()
const homePending = new Map<string, Promise<WslHome>>()
let defaultDistroCache: string | undefined

/** Git Bash 形态：`D:\a\b` -> `/d/a/b`。它会把 `\` 当转义吃掉，所以路径必须是正斜杠 */
export function toMsysPath(winPath: string): string {
  const p = winPath.replace(/\\/g, '/')
  const drive = /^([A-Za-z]):\/(.*)$/.exec(p)
  return drive ? `/${drive[1].toLowerCase()}${drive[2] ? `/${drive[2]}` : ''}` : p
}

/** 路径翻成该环境 shell 里能用的形态 */
export function toPosix(winPath: string, runtime: CliRuntime): string {
  return runtime === 'wsl' ? toWslPath(winPath) : toMsysPath(winPath)
}

/**
 * 写给该环境里的人/进程看的路径：Windows 保持 `D:\…`，发行版翻成 `/mnt/d\…`。
 * 与 toPosix 的区别是 Windows 侧不转 MSYS —— PowerShell 里的 CLI 认得盘符，却不认 /d/…。
 */
export function shellPath(winPath: string, runtime: CliRuntime): string {
  return runtime === 'wsl' ? toWslPath(winPath) : winPath
}

/**
 * POSIX 路径翻回主进程 fs 能用的 Windows 形态：
 * `/mnt/d/a` -> `D:\a`；`/home/x` -> `\\wsl.localhost\<distro>\home\x`。
 * 发行版名给不出、又不是挂载盘路径时原样返回 —— 让上层如实判为不可达，而不是猜一个。
 */
export function fromPosix(posixPath: string, distro?: string): string {
  const p = (posixPath ?? '').trim()
  if (!p.startsWith('/')) return p
  const mnt = /^\/mnt\/([a-z])(\/.*)?$/i.exec(p)
  if (mnt) return `${mnt[1].toUpperCase()}:${(mnt[2] ?? '').replace(/\//g, '\\')}`
  const target = distro?.trim() || defaultDistroCache
  if (!target) return p
  const rest = p.replace(/^\/+/, '').replace(/\//g, '\\')
  return rest ? `${UNC_PREFIX}${target}\\${rest}` : `${UNC_PREFIX}${target}`
}

/**
 * 跨系统目录判等：`D:\work\my-clis` ≡ `/mnt/d/work/my-clis` ≡ `\\wsl.localhost\Ubuntu\mnt\d\work\my-clis`。
 * 盘符统一成 `/d/…`，UNC 剥掉主机与发行版段，尾斜杠与大小写一并归一。
 * `/home/test/x` 保持原样，所以永远不会跟盘符工作目录误判成同一个。
 */
export function canonWorkDir(value: string): string {
  let s = (value ?? '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  s = s.replace(/\/+$/, '') || '/'
  const unc = /^\/(wsl\.localhost|wsl\$)\/[^/]+(\/.*)?$/i.exec(s)
  // UNC 剥掉主机与发行版段后，剩下的仍可能是 /mnt/d/…，要再过一遍下面的换算才和 D:\ 对得上
  if (unc) return canonWorkDir((unc[2] ?? '') || '/')
  const drive = /^([a-z]):(\/.*)?$/i.exec(s)
  if (drive) return `/${drive[1].toLowerCase()}${drive[2] ?? ''}`.toLowerCase()
  const mnt = /^\/mnt\/([a-z])(\/.*)?$/i.exec(s)
  if (mnt) return `/${mnt[1].toLowerCase()}${mnt[2] ?? ''}`
  return s.toLowerCase()
}

/** 目录是否同一个；任一侧为空一律不等 */
export function sameWorkDir(a?: string, b?: string): boolean {
  if (!a?.trim() || !b?.trim()) return false
  return canonWorkDir(a) === canonWorkDir(b)
}

/** 缓存/去重键：一个 CLI 在 Windows 与每个发行版里是各自独立的安装 */
export function envKey(env: Pick<CliEnv, 'runtime' | 'resolvedDistro' | 'distro'>): string {
  if (env.runtime !== 'wsl') return 'windows'
  return `wsl:${env.resolvedDistro || env.distro?.trim() || '*'}`
}

/** 面板/状态卡片上的一行环境标识 */
export function envLabelOf(env: Pick<CliEnv, 'runtime' | 'resolvedDistro' | 'distro'>): string {
  if (env.runtime !== 'wsl') return 'Windows'
  const distro = env.resolvedDistro || env.distro?.trim()
  return `WSL · ${distro || '未确定发行版'}`
}

function wslExec(distro: string | undefined, script: string, argv: string[] = [], timeoutMs = 20000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const args = [...(distro ? ['-d', distro] : []), '-e', 'bash', '-lc', script, 'bash', ...argv]
    execFile('wsl.exe', args, { windowsHide, timeout: timeoutMs, encoding: 'buffer', maxBuffer: 8 << 20 }, (err, stdout) => {
      const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''))
      if (err && buf.length === 0) return reject(new Error(`wsl.exe 执行失败：${err.killed ? '超时' : (err.message || String(err))}`))
      resolve(buf)
    })
  })
}

/** `wsl -l -v` 的列对齐输出里，默认发行版行以 `*` 开头；发行版名可能含空格，按两列以上空白切 */
function parseDefaultDistro(text: string): string | undefined {
  const line = text.split(/\r?\n/).find((item) => /^\s*\*/.test(item))
  if (!line) return undefined
  const first = line.replace(/^\s*\*\s*/, '').split(/\s{2,}/)[0]?.trim()
  return first || undefined
}

/** 已解析出的默认发行版（同步视图，供 fromPosix 这类不便 await 的地方兜底） */
export function cachedDefaultDistro(): string | undefined {
  return defaultDistroCache
}

async function resolveDefaultDistro(): Promise<string> {
  if (defaultDistroCache) return defaultDistroCache
  const raw = await new Promise<Buffer>((resolve) => {
    execFile('wsl.exe', ['-l', '-v'], { windowsHide, timeout: 10000, encoding: 'buffer' }, (_err, stdout) => {
      resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? '')))
    })
  })
  const name = parseDefaultDistro(decodeWslText(raw))
  if (!name) throw new Error('未确定默认 WSL 发行版（wsl -l -v 没有标出默认项），请在设置里直接选一个发行版')
  defaultDistroCache = name
  return name
}

/** 主动使 WSL 相关缓存失效（如用户重新检测 WSL 或强制刷新 CLI） */
export function invalidateWslEnv(distro?: string): void {
  if (distro) {
    homeCache.delete(distro)
    homeCache.delete('*')
  } else {
    homeCache.clear()
    defaultDistroCache = undefined
  }
  bridgeProbes.clear()
}

/** 解析发行版内的 $HOME 并翻成 UNC；结果按请求的发行版名缓存 */
async function resolveWslHome(distro: string): Promise<WslHome> {
  const resolved = distro || (await resolveDefaultDistro())
  const posixHome = decodeWslText(await wslExec(distro || undefined, 'printf %s "$HOME"', [], 20000)).trim()
  if (!posixHome.startsWith('/')) throw new Error(`发行版 ${resolved} 没有返回家目录`)
  const rest = posixHome.replace(/^\/+/, '').replace(/\//g, '\\')
  return { home: `${UNC_PREFIX}${resolved}\\${rest}`, posixHome, resolvedDistro: resolved }
}

function homeForWsl(distro: string, force = false): Promise<WslHome> {
  const key = distro || '*'
  if (force) {
    homeCache.delete(key)
  }
  const cached = homeCache.get(key)
  if (cached && !cached.error && !force) return Promise.resolve(cached)
  const pending = homePending.get(key)
  if (pending && !force) return pending
  const task = resolveWslHome(distro)
    .then((ok) => {
      homeCache.set(key, ok)
      return ok
    })
    .catch((error: unknown) => {
      // 核心修复：探测失败（如冷启动超时、发行版未就绪）绝不存入 homeCache，避免进程内后续重试永久命中错误
      return { home: '', posixHome: '', error: error instanceof Error ? error.message : String(error) }
    })
    .finally(() => homePending.delete(key))
  homePending.set(key, task)
  return task
}

/** Windows 环境：家目录就是当前进程的家目录，无需任何外部探测 */
export function windowsEnv(): CliEnv {
  const home = homedir()
  return { runtime: 'windows', home, posixHome: toMsysPath(home) }
}

/**
 * 终端选择面向的「当前环境」。选了 WSL 但本机没有可用发行版时返回 null，
 * 由调用方决定怎么提示 —— 不会悄悄退成 Windows 结果糊弄面板。
 */
export async function envForShell(terminal: TerminalKind, wslDistro: string, force = false): Promise<CliEnv | null> {
  if (terminal !== 'wsl') return windowsEnv()
  if (!(await wslStatus(force)).available) return null
  const distro = wslDistro?.trim() ?? ''
  const ok = await homeForWsl(distro, force)
  if (ok.error) {
    return { runtime: 'wsl', distro, resolvedDistro: ok.resolvedDistro, home: '', posixHome: '', resolveError: ok.error }
  }
  return {
    runtime: 'wsl',
    distro,
    resolvedDistro: ok.resolvedDistro,
    home: ok.home,
    posixHome: ok.posixHome
  }
}

/**
 * 托管 hooks 要遍历的全部环境：Windows 常驻，另加当前选中的 WSL 发行版。
 * 只服务 hooks —— 命令注入（syncSkills）已收成「只写当前终端选中的那个环境」，
 * 不再往没在用的那一边写。
 */
export async function allEnvs(terminal: TerminalKind, wslDistro: string, force = false): Promise<CliEnv[]> {
  const list: CliEnv[] = [windowsEnv()]
  if (terminal === 'wsl') {
    const wsl = await envForShell('wsl', wslDistro, force)
    if (wsl) list.push(wsl)
  }
  return list
}

/**
 * 托管 hooks 要覆盖的环境：Windows 常驻，加「配置里选的发行版 + 已经解析过的发行版」。
 * 安装与卸载必须用同一份清单 —— 只按当前终端装的话，把终端从 WSL 切回 PowerShell
 * 之后发行版里正在跑的会话会立刻失去状态上报（工具图标、停止转圈、待审批全都不再更新），
 * 而这份配置已经写下去了，摘的时候又还得认它。不看可达性，逐个覆盖。
 */
export async function hookEnvs(terminal: TerminalKind, wslDistro: string): Promise<CliEnv[]> {
  const list: CliEnv[] = [windowsEnv()]
  const distros = new Set<string>()
  for (const item of homeCache.values()) if (item.resolvedDistro) distros.add(item.resolvedDistro)
  const wanted = wslDistro?.trim() ?? ''
  if (terminal === 'wsl' || wanted) distros.add(wanted)
  if (!wanted && terminal !== 'wsl' && (await wslStatus()).available) {
    try {
      distros.add(await resolveDefaultDistro())
    } catch (error: unknown) {
      console.warn('卸载 hooks 时未确定默认发行版', error instanceof Error ? error.message : error)
    }
  }
  for (const distro of distros) {
    const hit = await homeForWsl(distro)
    if (!hit.home) continue
    list.push({ runtime: 'wsl', distro, resolvedDistro: hit.resolvedDistro, home: hit.home, posixHome: hit.posixHome })
  }
  return list
}

/**
 * 进发行版执行业务脚本前统一套上的 shell 环境引导。
 *
 * 为什么必须有这一段：Ubuntu 的 ~/.bashrc 开头写着「非交互直接 return」（case $- in *i* 那一段），
 * 而 nvm 安装脚本偏偏把加载三行写在 ~/.bashrc 末尾。我们跑的是 bash -lc（实测 $- 里没有 i），
 * 那三行永远执行不到 —— 用户在终端里装好的 node 在这里被探测成「没装」，于是又被引去下一份多余的
 * Node.js，装完两边还不是同一个二进制。
 * 实测发现退一步也不够：就算 source 一遍 nvm.sh，在缺 alias/default 时它同样不切到任何版本，
 * command -v node 依然是空。所以这里不纠结 shell 够不够交互，直接把发行版里真实存在的 node
 * 来源按优先级拉进 PATH，用户主动装的（nvm / volta）压过我们托管在 ~/.local 的那套。
 *
 * 两条硬约束：
 * 1. 全程不许产生任何输出 —— 业务靠 stdout 解析结果，多一行就解析错。
 * 2. 每处取值都先判存在再读 —— 命令替换失败会让下游 set -e 的脚本崩在这里。
 */
const WSL_ENV_BOOTSTRAP: string = [
  'if [ -d "$HOME/.local/bin" ]; then PATH="$HOME/.local/bin:$PATH"; fi',
  'if [ -d "$HOME/.volta/bin" ]; then PATH="$HOME/.volta/bin:$PATH"; fi',
  'if [ -d "$HOME/.nvm/versions/node" ]; then',
  '  __nv_ver=""',
  '  if [ -s "$HOME/.nvm/alias/default" ]; then __nv_ver=$(head -1 "$HOME/.nvm/alias/default"); fi',
  '  if [ -z "$__nv_ver" ] || [ ! -d "$HOME/.nvm/versions/node/$__nv_ver/bin" ]; then',
  '    __nv_ver=$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | sort -V 2>/dev/null | tail -1)',
  '  fi',
  '  if [ -n "$__nv_ver" ] && [ -d "$HOME/.nvm/versions/node/$__nv_ver/bin" ]; then',
  '    PATH="$HOME/.nvm/versions/node/$__nv_ver/bin:$PATH"',
  '  fi',
  '  unset __nv_ver',
  'fi',
  'export PATH'
].join('\n')

/**
 * 把业务脚本包成一段能在发行版里跑的完整命令行：先补环境，再跑业务。
 * 最底层的家目录探测（wslExec）不走这里 —— 它还不知道 $HOME，也就无从补环境。
 */
export function wrapForWsl(line: string): string {
  return `${WSL_ENV_BOOTSTRAP}\n${line}`
}

/** wsl.exe 自身告警的前缀：与业务无关，混进 stderr 会盖住真正的失败原因 */
const WSL_NOISE = /^\s*(?:wsl:|Failed to mount)/i

/**
 * 从一次发行版执行的输出里挑一行当失败原因。
 *
 * 为什么不能直接取 stderr 第一行：wsl.exe 会把自己的告警打进 stderr（本机实测每次都带
 * wsl: Failed to mount G: 那类挂载告警），以前任何失败都报成这句无关的话，真正的原因被压在后面
 * 看不见。这里先剥掉 wsl 自己的噪声，再挑第一行有意义的内容。
 */
export function pickFailureLine(...outputs: string[]): string | undefined {
  for (const raw of outputs) {
    const line = raw
      .replace(/\u0000/g, '')
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item && !WSL_NOISE.test(item))
    if (line) return line
  }
  return undefined
}

/**
 * Windows 侧 cmd.exe 输出解码：CLI 自己多为 UTF-8，而 cmd 的报错（如「不是内部或外部命令」）
 * 用系统 OEM 代码页，中文 Windows 是 GBK。
 * 先复用 WSL 侧的 decodeWslText（BOM / UTF-16 / UTF-8 有损解码，绝不抛），
 * 只有它解出大量替换符时才说明整段是 GBK 中文，改用 GBK —— 实测 GBK 中文报错替换符
 * 占比 0.71、UTF-8 中文混入一两个脏字节只有 0.2~0.33，用 0.5 分界两者都能正确保留。
 * 这样既不会把中文报错显示成乱码，也不会因为一处脏字节毁掉整份模型列表。
 */
function decodeWindowsText(buf: Buffer): string {
  const text = decodeWslText(buf)
  if (text.length === 0) return text
  const bad = (text.match(/\uFFFD/g) ?? []).length
  if (bad / text.length <= 0.5) return text
  // 该构建万一不认 gbk 也不能抛异常，否则 execInEnv 的 Promise 会一直挂着
  try {
    return new TextDecoder('gbk').decode(buf)
  } catch {
    return buf.toString('latin1')
  }
}

/**
 * 在指定环境里跑一行 shell：Windows 走 cmd.exe，WSL 走发行版 bash。
 * 进发行版时会先套上一段环境引导（见 wslenv.ts），把 nvm 这类只在交互 shell 里才加载的
 * 工具链拉起来 —— 不做这一步，用户在自己终端里装好的 node 在这里一律探测不到。
 * WSL 输出按 UTF-8/UTF-16 自适应解码（wsl.exe 自己的报错是 UTF-16，bash 的输出是 UTF-8）；
 * Windows 输出由 decodeWindowsText 兼容 cmd 的 GBK 报错。
 * 不抛异常，退出码与 stderr 都原样交回，由调用方决定怎么如实报告。
 */
export function execInEnv(
  env: CliEnv,
  line: string,
  timeoutMs: number
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const wsl = env.runtime === 'wsl'
    const opts = { windowsHide, timeout: timeoutMs, encoding: 'buffer' as const, maxBuffer: 4 << 20 }
    const done = (err: unknown, stdout: unknown, stderr: unknown): void => {
      const wrap = (value: unknown): string => {
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value ?? ''))
        return wsl ? decodeWslText(buf) : decodeWindowsText(buf)
      }
      const failure = err as (NodeJS.ErrnoException & { killed?: boolean }) | null
      resolve({
        code: typeof failure?.code === 'number' ? failure.code : err ? 1 : 0,
        stdout: wrap(stdout),
        stderr: wrap(stderr),
        timedOut: Boolean(failure?.killed)
      })
    }
    if (wsl) {
      // WSL 分支保持原样：wsl.exe -e bash -lc <环境引导 + 业务行>
      execFile('wsl.exe', [...(env.distro ? ['-d', env.distro] : []), '-e', 'bash', '-lc', wrapForWsl(line)], opts, done)
    } else {
      // Windows 走 shell:true：execFile('cmd.exe', ['/d','/s','/c', line]) 会让 Node 再给 line 包一层引号，
      // cmd 的 /s 二次剥离后命令名变成 '\"<bin>\"'，实测连 CLI 都起不来（agy models 报 GBK 乱码）。
      // 与 cli/oneshot.ts 的 Windows 分支同口径，line 由 quoteArg 按 cmd 规则包好即可。
      exec(line, opts, done)
    }
  })
}

/** 会话文件、文案表这类只读兜底要扫的家目录：已解析出的发行版在前，Windows 兜后 */
export function cachedFsHomes(): string[] {
  const homes: string[] = []
  for (const item of homeCache.values()) if (item.home) homes.push(item.home)
  homes.push(homedir())
  return Array.from(new Set(homes))
}

/** 主动解析会话所在环境时最多等这么久：WSL 冷启动/9P 挂起曾让详情数十秒无响应 */
const SESSION_HOME_TIMEOUT = 8000

/**
 * 读会话正文要扫的家目录：按会话自己的终端环境解析，不再依赖进程内预热时序。
 *
 * 基线仍是 cachedFsHomes()；只有会话记录明确是 WSL 时才主动解析一次，把该发行版的
 * UNC 家目录提到最前，Windows 与其它已解析发行版继续兜底。homeCache/homePending
 * 命中时直接复用，不会重复起 wsl.exe。
 *
 * 竞速不能取消底层 wsl.exe：超时只表示本次不等待，解析若在超时后完成仍会按
 * homeForWsl 的既有逻辑写入 homeCache（正常预热），失败则不会写缓存。
 */
export async function sessionFsHomes(shell?: TerminalKind, wslDistro?: string): Promise<string[]> {
  const homes = cachedFsHomes()
  if (shell !== 'wsl') return homes
  const distro = wslDistro?.trim() ?? ''
  // 同一请求键已解析成功时直接提到最前，不再起 wsl.exe
  const cached = homeCache.get(distro || '*')
  if (cached?.home) return Array.from(new Set([cached.home, ...homes]))
  let timer: ReturnType<typeof setTimeout> | undefined
  const preferred = await Promise.race([
    envForShell('wsl', distro)
      .then((env) => (env && !env.resolveError ? env.home : ''))
      .catch(() => ''),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(''), SESSION_HOME_TIMEOUT)
    })
  ])
  if (timer) clearTimeout(timer)
  return preferred ? Array.from(new Set([preferred, ...homes])) : homes
}

/** UNC 家目录（fs 形态）拼子路径；Windows 与 WSL 的家目录相对结构完全一致，所以子路径写法不变 */
export function joinHome(env: CliEnv, ...segments: string[]): string {
  return join(env.home, ...segments)
}

/** 探测结果：ok 时 runner 是「真能打到 bridge 的那个客户端」，命令正文照它写才发得出去 */
export interface BridgeProbe {
  ok: boolean
  reason?: string
  runner?: 'curl.exe' | 'curl'
}

interface CachedBridgeProbe {
  probe: BridgeProbe
  timestamp: number
}

/** 探测结果按「环境 + 端口」缓存：成功结果缓存 60 秒，失败结果仅缓存 3 秒，避免瞬态网络波动导致永久跳过 */
const bridgeProbes = new Map<string, CachedBridgeProbe>()

/**
 * 发行版内能不能打到本机 bridge。
 * 探测必须与上报脚本同源：WSL 里发行版自己的 127.0.0.1 与宿主不共享（NAT 网络），
 * 只有 Windows 的 curl.exe 认的 127.0.0.1 才是宿主上的 bridge；
 * 拿发行版内的 curl 去探，结论永远是「不通」，于是 WSL 侧的 hooks 一次都不会装 ——
 * 表现为该环境的会话全程没有任何状态上报（工具图标、停止转圈全都不出现）。
 * 探不通就不往发行版装 —— 装了也收不到事件，写进用户配置只是留一堆死条目。
 */
export async function probeBridgeFromWsl(env: CliEnv, port: number): Promise<BridgeProbe> {
  const key = `${envKey(env)}:${port}`
  const cached = bridgeProbes.get(key)
  const now = Date.now()
  if (cached) {
    const ttl = cached.probe.ok ? 60_000 : 3_000
    if (now - cached.timestamp < ttl) {
      return cached.probe
    }
  }
  const done = await doProbeBridge(env, port)
  bridgeProbes.set(key, { probe: done, timestamp: now })
  return done
}

async function doProbeBridge(env: CliEnv, port: number): Promise<BridgeProbe> {
  if (env.runtime !== 'wsl' || !env.resolvedDistro) return { ok: false, reason: '未确定 WSL 发行版' }
  try {
    const out = decodeWslText(
      await wslExec(
        env.distro || undefined,
        'port="$1"; ' +
          // curl.exe 写 /dev/null 会以 23 退出，对 curl.exe 改用 NUL；同时重定向 stdin </dev/null
          'probe() { ' +
            'if [ "$(basename "$1")" = "curl.exe" ]; then devnull="NUL"; else devnull="/dev/null"; fi; ' +
            '"$1" -sS --max-time 3 -o "$devnull" -w \'%{http_code}\' "http://127.0.0.1:$port/hooks/ping" </dev/null 2>/dev/null || true; ' +
          '}; ' +
          'runner=""; last=""; code=""; ' +
          // 探测顺序与 report.sh 严格同源：优先 curl.exe，再退回 curl
          'for cand in curl.exe curl; do ' +
            'command -v "$cand" >/dev/null 2>&1 || continue; ' +
            'last="$cand"; code=$(probe "$cand"); ' +
            '[ "$code" = \'200\' ] && { runner="$cand"; break; }; ' +
          'done; ' +
          '[ -n "$last" ] || { echo no-curl; exit 0; }; ' +
          'if [ -n "$runner" ]; then echo "200 $(basename "$runner")"; else echo "$code $(basename "$last")"; fi',
        [String(port)],
        10000
      )
    ).trim()
    const [code = '', runner = ''] = out.split(/\s+/)
    const client: 'curl.exe' | 'curl' = runner === 'curl.exe' ? 'curl.exe' : 'curl'
    if (code === '200') return { ok: true, runner: client }
    if (out === 'no-curl') return { ok: false, reason: `发行版 ${env.resolvedDistro} 内没有 curl，无法上报任务状态` }
    return { ok: false, reason: `发行版 ${env.resolvedDistro} 内访问不到本机 bridge（返回 ${out || '空'}，多为 NAT 网络），未装 WSL 侧托管 hooks` }
  } catch (error: unknown) {
    return { ok: false, reason: `无法进入发行版 ${env.resolvedDistro} 做网络探测：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 该环境里发请求该用哪个客户端。
 * Windows 与「发行版里有 curl.exe 且它打得通」都用 curl.exe —— 后者跨栈认的是宿主的回环；
 * 只有发行版里没 curl.exe（真 Linux、关了 appendWindowsPath）才退回发行版自己的 curl。
 */
export async function bridgeClientOf(env: CliEnv, port: number): Promise<'curl.exe' | 'curl'> {
  if (env.runtime !== 'wsl') return 'curl.exe'
  return (await probeBridgeFromWsl(env, port)).runner ?? 'curl'
}
