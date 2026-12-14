import { execFile } from 'child_process'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { isAbsolute } from 'path'
import type { CliId, CliStatus, WslNodeInstallResult } from '../../shared/types'
import { execInEnv, envLabelOf, pickFailureLine } from './env'
import type { CliEnv } from './env'
import { getAdapter } from './registry'
import { installNodeInWsl } from './wslnode'
import { LATEST_TTL, readLatest } from './cache'

/** npm 包名。不是所有 CLI 都走 npm —— agy 是官方安装脚本，列名对它没有意义 */
const packages: Partial<Record<CliId, string>> = {
  codex: '@openai/codex', qoder: '@qoder-ai/qodercli',
  codebuddy: '@tencent-ai/codebuddy-code', pi: '@earendil-works/pi-coding-agent'
}
/**
 * 不走 npm 的安装方式：官方给的是一条下载即执行的脚本，Windows 落在 `%LOCALAPPDATA%\agy\bin`，
 * 发行版里落在 `~/.local/bin`。参数走数组，不拼 shell 字符串；只有在发「怎么装」的说明时用行式写法。
 */
const installers: Partial<Record<CliId, { windows: string[]; posix: string; hint: string }>> = {
  agy: {
    windows: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://antigravity.google/cli/install.ps1 | iex'],
    posix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    hint: '按官方说明执行 https://antigravity.google/cli 的安装脚本'
  }
}
/**
 * pi 换过包名：旧包 @mariozechner/pi-coding-agent 与现包的可执行名都叫 pi，
 * 装新版前必须先把旧包摘掉，否则两个包抢同一个命令，PATH 里留下歧义（旧包 latest 停在 0.73.1）。
 */
const legacyPackages: Partial<Record<CliId, string>> = { pi: '@mariozechner/pi-coding-agent' }
/** 官方 Quickstart 要求 --ignore-scripts：pi 的安装不依赖 lifecycle scripts */
const installFlags: Partial<Record<CliId, string>> = { pi: '--ignore-scripts' }
const cache = new Map<CliId, { until: number; promise: Promise<string | undefined> }>()
const busy = new Set<CliId>()

/**
 * 该 CLI 的 npm 包名。只有 npm 上有包的 CLI 才给 —— 它们另有安装脚本，没包名反倒是对的。
 * 「怎么装」的说明一律走 installHintOf，别在这里再拼第二套话术。
 */
function npmPackageOf(cli: CliId): string | undefined {
  return packages[cli]
}

/** 安装该 CLI 的那句话；给「怎么手动装」的提示用，不参与命令构造 */
export function installHintOf(cli: CliId, distroName: string, nodeMissing: boolean): string {
  const script = installers[cli]
  if (script) return script.hint.replaceAll('<distro>', distroName)
  const pkg = packages[cli]
  if (!pkg) return '请按其官方说明安装'
  return nodeMissing
    ? `点「安装 Node.js 并安装」会在 ${distroName} 内先装 Linux 版 Node.js（官方包落到 ~/.local），装完接着装 ${pkg}`
    : `在 ${distroName} 内执行 npm install -g ${pkg}`
}

/** 安装参数：包名与可选 flag 全出自上面的白名单，不接受渲染层传入 */
function installSpec(cli: CliId, target: string): string {
  const pkg = packages[cli]
  if (!pkg) throw new Error('该 CLI 不通过 npm 分发')
  return ['install', '--global', installFlags[cli], `${pkg}@${target}`].filter(Boolean).join(' ')
}

/**
 * 这个 CLI 应用管不管得了安装/升级：npm 上有包的，或有官方安装脚本的。
 * 两条路都没有的就别在这张白名单里挂名 —— 点了按钮才报错，远不如一开始就不给按钮。
 * 渲染层也靠它决定是否显示安装/升级入口（如 Qoder CLI CN 只提供官方安装器，没有 npm 包）。
 */
export function canManageCli(cli: CliId): boolean {
  // 必须查自有属性：'__proto__' / 'constructor' 这类原型链键在普通对象上取得到值，
  // 不拦住的话会被当成合法 CLI 送进后续检测与安装流程
  return Object.hasOwn(packages, cli) || Object.hasOwn(installers, cli)
}

/** 跑一条白名单里的命令；失败信息要说清「现有终端没被关掉」 */
function execManaged(file: string, args: string[], cli: CliId): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd: homedir(), windowsHide: true, timeout: 300_000, maxBuffer: 2 * 1024 * 1024 }, (error) => {
      if (error) {
        console.error(`${cli} 安装升级失败`, { file, code: error.code, killed: error.killed })
        reject(new Error('安装或升级失败，请检查 Node.js/npm、网络和安装目录权限；现有终端未被关闭'))
      } else resolve()
    })
  })
}

/**
 * 完整安装命令：改过名的 CLI 先摘掉旧包，再装现包（两包 bin 同名，npm 只会互相覆盖）。
 * 用顺序执行符而不是「前一步成功才继续」——旧包没装过时这步本就幂等，不该阻断安装；
 * 真正的验收在装完后的版本检测。
 */
function installCommand(cli: CliId, target: string, runner: string, seq: string): string {
  const legacy = legacyPackages[cli]
  const drop = legacy ? `${runner} uninstall --global ${legacy} ${seq} ` : ''
  return `${drop}${runner} ${installSpec(cli, target)}`
}

/** 提取 CLI 版本输出中的版本号；未知输出不冒充可比较的版本。 */
export function versionNumber(value?: string): string | undefined {
  return value?.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/)?.[0]
}

/** 仅在两侧均有版本号时比较，未知版本由调用方明确提示。 */
export function newerVersion(latest?: string, installed?: string): boolean {
  const next = versionNumber(latest)
  const current = versionNumber(installed)
  if (!next || !current) return false
  const a = next.split(/[.-]/).slice(0, 3).map(Number)
  const b = current.split(/[.-]/).slice(0, 3).map(Number)
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return current.includes('-') && !next.includes('-')
}

const UNKNOWN_VERSION = '当前 CLI 版本无法识别，未执行升级；请检查 --version 输出及 PATH 后重新检测'
const UNSUPPORTED_NATIVE_UPDATE = '当前 CLI 的帮助里没有 update 命令，未执行升级；请按其官方说明手动处理'

/**
 * 原生升级目标：自己带 update 子命令的 CLI（qoder / agy）。
 * 只在 Windows 侧这么走 —— 发行版里跑的是 Linux 版可执行文件，命令形态与 npm 那套一致更稳。
 */
function nativeUpdateOf(status: CliStatus): { file: string; args: string[]; probe: RegExp } | undefined {
  const declared = getAdapter(status.id)?.nativeUpdate
  if (!declared) return undefined
  if (!status.path || !isAbsolute(status.path) || !/\.exe$/i.test(status.path) || !existsSync(status.path)) return undefined
  return { file: status.path, args: declared.args, probe: declared.probe }
}

/**
 * 升级前核对这个二进制的帮助里确实写着 update。
 * 版本换了能力可能没了，照着旧默认直接跑只会得到一个看不懂的失败 —— 判据由适配器自己声明。
 */
function supportsNativeUpdate(target: { file: string; args: string[]; probe: RegExp }): Promise<boolean> {
  const [subcommand] = target.args
  return new Promise((resolve) => {
    execFile(target.file, ['--help'], { cwd: homedir(), windowsHide: true, timeout: 15000, maxBuffer: 512 * 1024 }, (error, stdout) => {
      if (error) {
        console.error('读取原生升级能力失败', { file: target.file, code: error.code, killed: error.killed })
        resolve(false)
        return
      }
      resolve(target.probe.test(stdout) && new RegExp(`^\\s+${subcommand}\\s`, 'm').test(stdout))
    })
  })
}

/**
 * 版本源清单：官方源在前，npmmirror 镜像兜底。
 * 镜像与官方同步只差分钟级，对「有没有新版」零损失；官方源在部分网络环境下
 * 长期不可达（本机代理也只对部分站点分流），不兜底的后果是全部 npm CLI 齐报
 * 「无法查询最新版本」。所有源都失败才让调用方如实降级。
 */
const VERSION_REGISTRIES = ['https://registry.npmjs.org', 'https://registry.npmmirror.com'] as const

/** 从单个 registry 查包的最新版本；失败抛错，由调用方决定回退 */
async function fetchLatestFrom(origin: string, pkg: string): Promise<string> {
  const response = await fetch(`${origin}/${pkg}/latest`, { signal: AbortSignal.timeout(8000) })
  if (!response.ok) throw new Error(`${origin} HTTP ${response.status}`)
  const text = await response.text()
  if (text.length > 1024 * 1024) throw new Error('Version metadata too large')
  const data = JSON.parse(text) as { name?: string; version?: string }
  if (data.name !== pkg || !data.version || !/^\d+\.\d+\.\d+$/.test(data.version)) throw new Error('Invalid version metadata')
  return data.version
}

/**
 * 最新版本；不走 npm 的 CLI 没有可查的包版本号，返回 undefined 让调用方明确降级。
 *
 * 两级缓存：进程内 5 分钟一份（同一次运行里的重复问询），落盘 30 分钟一份（跨启动复用）。
 * 它只在异步那一趟被问到 —— 首屏不等网络，靠落盘那份先给出「有没有新版」，
 * 所以这里宁可多活一会儿也不该让启动卡住。
 */
function latestVersion(cli: CliId): Promise<string | undefined> {
  const pkg = packages[cli]
  if (!pkg) return Promise.resolve(undefined)
  const hit = cache.get(cli)
  if (hit && hit.until > Date.now()) return hit.promise
  const promise = (async () => {
    const disk = readLatest()[cli]
    if (disk && Date.now() - disk.at < LATEST_TTL) return disk.version
    let lastError: unknown
    for (const origin of VERSION_REGISTRIES) {
      try {
        return await fetchLatestFrom(origin, pkg)
      } catch (error) {
        lastError = error
      }
    }
    throw lastError
  })()
  cache.set(cli, { until: Date.now() + 5 * 60_000, promise })
  void promise.catch(() => {
    if (cache.get(cli)?.promise === promise) cache.delete(cli)
  })
  return promise
}

/** 只查询版本和能力，不在检测阶段安装或升级。 */
export async function withLatestVersion(status: CliStatus): Promise<CliStatus> {
  if (!packages[status.id]) return applyLatest(status)
  try {
    const next = applyLatest(status, await latestVersion(status.id))
    // 原生升级能力要实跑一次 --help 才知道；帮助里没有 update 就把「有新版本」收回来
    const native = nativeUpdateOf(status)
    if (next.updateAvailable && native && !await supportsNativeUpdate(native)) {
      return { ...next, updateAvailable: false, updateError: UNSUPPORTED_NATIVE_UPDATE }
    }
    return next
  } catch (error) {
    console.error(`查询 ${status.id} 最新版本失败`, error)
    const base = applyLatest(status)
    return { ...base, updateAvailable: false, updateError: base.updateError ?? '无法查询最新版本，请稍后重新检测' }
  }
}

/**
 * 把已知的最新版本号套到状态上：纯计算，不发网络、不起子进程。
 * 首屏路径只走这里 —— 「有没有新版」用上一次查到的版本先给出，异步那趟再纠正。
 * native 升级能力查不了（要跑 --help），所以这一版可能偏乐观，由异步那趟负责收回。
 */
export function applyLatest(status: CliStatus, latest?: string): CliStatus {
  const versionError = status.health === 'broken'
    ? 'CLI 无法启动，未执行升级；请按下方提示修复安装后重新检测'
    : UNKNOWN_VERSION
  const unknown = status.installed && !versionNumber(status.version)
  const updateError = unknown ? versionError : undefined
  if (!packages[status.id]) return { ...status, updateAvailable: false, updateError }
  if (!latest) return { ...status, updateAvailable: false, updateError }
  return {
    ...status,
    latestVersion: latest,
    updateAvailable: status.installed && newerVersion(latest, status.version),
    updateError
  }
}

/** 一批状态各自补齐远端版本：并发且互不影响，单个失败只降级那一条 */
export function attachLatest(statuses: CliStatus[]): Promise<CliStatus[]> {
  return Promise.all(statuses.map(withLatestVersion))
}

/**
 * 发行版内安装一条命令。
 * npm 那条先验工具链：命中 `/mnt/...` 的 Windows 垫片会走 nvm4w 的 node.exe，
 * 在 bash 里根本跑不起来，装完还是「未安装」。官方脚本那种不依赖 Node 的就不用验。
 */
async function installInWsl(env: CliEnv, cli: CliId, command: string, needsNodeToolchain: boolean): Promise<void> {
  const distroName = env.resolvedDistro || env.distro || '该发行版'
  if (needsNodeToolchain) {
    const probe = await execInEnv(env, 'printf \'%s\\t%s\\n\' "$(command -v node || true)" "$(command -v npm || true)"', 60_000)
    if (probe.timedOut) throw new Error(`进入 ${distroName} 检查 Node.js 超时，未执行安装`)
    const [nodePath = '', npmPath = ''] = probe.stdout.split('\t')
    const unusable = (value: string): boolean => {
      const p = value.trim()
      return !p || p.startsWith('/mnt/')
    }
    if (unusable(nodePath) || unusable(npmPath)) {
      throw new Error(
        `${distroName} 内没有可用的 Linux 版 Node.js/npm（node=${nodePath.trim() || '未找到'}，npm=${npmPath.trim() || '未找到'}）。` +
          `请点「安装 Node.js 并安装」先在本发行版装好 Node.js，再执行 npm install -g ${packages[cli]}`
      )
    }
  }
  const install = await execInEnv(env, command, 600_000)
  if (install.timedOut) throw new Error(`${distroName} 内安装超时（10 分钟），请检查网络后重试`)
  if (install.code !== 0) {
    const reason = pickFailureLine(install.stderr, install.stdout)
    console.error(`${cli} WSL 安装失败`, { distro: distroName, code: install.code, reason })
    throw new Error(
      `${distroName} 内安装失败${reason ? `：${reason.slice(0, 200)}` : ''}。请检查 npm 全局安装目录（nvm 的那个由 nvm 自己管，不需要 sudo）是否可写`
    )
  }
}

/** 仅响应显式点击；包名和命令由后端白名单构造，不接受渲染层命令或路径。 */
export async function manageCli(
  request: { cli: CliId; action: 'install' | 'upgrade' },
  detect: () => Promise<CliStatus[]>,
  env: CliEnv
): Promise<CliStatus> {
  if (!request || !canManageCli(request.cli) || !['install', 'upgrade'].includes(request.action)) throw new Error('不支持的 CLI 安装操作')
  const { cli, action } = request
  if (env.runtime === 'wsl' && !env.home) {
    throw new Error(`无法进入 ${envLabelOf(env)}：${env.resolveError ?? '家目录未解析'}，未执行安装或升级`)
  }
  if (busy.has(cli)) throw new Error('该 CLI 正在安装或升级')
  busy.add(cli)
  try {
    const before = (await detect()).find((item) => item.id === cli)
    if (!before) throw new Error('未获得 CLI 检测结果，请重新检测')
    if (action === 'install' && before.installed) throw new Error('该 CLI 已安装，请重新检测后选择升级')
    if (action === 'upgrade' && !before.installed) throw new Error('该 CLI 尚未安装')
    if (before.health === 'broken') throw new Error('CLI 无法启动，未执行升级；请先修复安装后重新检测')
    const current = versionNumber(before.version)
    if (before.installed && !current) throw new Error(UNKNOWN_VERSION)
    // npm 上的 CLI 要装到具体版本；官方脚本那条命令装的就是最新版，没有版本可指定
    const hasTarget = Boolean(packages[cli])
    let target: string | undefined
    if (hasTarget) {
      try {
        target = await latestVersion(cli)
      } catch (error) {
        console.error(`查询 ${cli} 安装目标版本失败`, error)
        throw new Error('无法确认目标版本，未执行安装或升级；请稍后重新检测')
      }
    }
    if (before.installed && target && !newerVersion(target, current)) return before
    const native = nativeUpdateOf(before)
    if (native && !await supportsNativeUpdate(native)) throw new Error(UNSUPPORTED_NATIVE_UPDATE)
    const script = installers[cli]
    if (env.runtime === 'wsl') {
      // 发行版里没有 Windows 那种原生 update：一律重装（脚本式）或 npm 全局安装
      await installInWsl(env, cli, script ? script.posix : installCommand(cli, target!, 'npm', ';'), !script)
    } else if (native) {
      await execManaged(native.file, native.args, cli)
    } else if (script) {
      await execManaged('powershell.exe', script.windows, cli)
    } else {
      await execManaged('cmd.exe', ['/d', '/s', '/c', installCommand(cli, target!, 'npm.cmd', '&')], cli)
    }
    cache.delete(cli)
    const after = (await detect()).find((item) => item.id === cli)
    const installed = versionNumber(after?.version)
    if (!after?.installed || !installed) {
      throw new Error('安装命令已结束，但无法识别安装后的 CLI 版本；请检查 --version 输出及 PATH，不要重复安装')
    }
    // 没有目标版本可比对时（官方脚本那条路），只要求装完还在、版本号读得出来
    if (before.installed && target && !newerVersion(installed, current)) {
      throw new Error('安装命令已结束，但未检测到目标新版本；请检查 PATH 是否仍指向旧安装')
    }
    if (target && newerVersion(target, installed)) {
      throw new Error('安装命令已结束，但未装到目标版本；请检查 PATH 是否仍指向旧安装')
    }
    return after
  } finally {
    busy.delete(cli)
  }
}

/**
 * 一键把发行版内的 Linux 版 Node.js 装好，带 cli 时接着装那个本来要装的 CLI。
 * 只响应显式点击：Node 落在用户目录 `~/.local`，CLI 仍走 npm 全局安装那套校验，两步都验过才回报成功。
 */
export async function installWslNode(
  env: CliEnv,
  cli: CliId | undefined,
  detect: () => Promise<CliStatus[]>
): Promise<WslNodeInstallResult> {
  if (env.runtime !== 'wsl') throw new Error(`${envLabelOf(env)} 不需要在发行版内安装 Node.js`)
  if (cli && !canManageCli(cli)) throw new Error('不支持的 CLI 安装操作')
  const node = await installNodeInWsl(env)
  if (!cli) return node
  const status = await manageCli({ cli, action: 'install' }, detect, env)
  return { ...node, cli: status }
}
