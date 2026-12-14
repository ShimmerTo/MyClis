import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { get } from 'node:https'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { app } from 'electron'
import type { AppConfig, MobileTunnelState } from '../../shared/types'

/**
 * 内网穿透：下载并托管 cloudflared，用免账号的 quick tunnel 把手机端服务映射到
 * https://<随机词>.trycloudflare.com。不做常驻守护：只有用户点「启动」或配置允许随应用
 * 启动时才拉起，退出应用时必须杀干净，避免残留子进程占着端口与网络连接。
 */

/** Cloudflare 官方发布页；GitHub releases 会 302 到 objects.githubusercontent.com，下载器需跟随 */
const DOWNLOAD_URL = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
/** 日志里的公网地址：形如 https://faces-appraisal-evident-trivia.trycloudflare.com */
// 排除 api./www. 这类服务域：隧道请求失败时日志里会出现 https://api.trycloudflare.com，不能当成隧道地址
const TUNNEL_URL = /https:\/\/(?!api\.|www\.)[a-z0-9-]+\.trycloudflare\.com/i
/** 首次请求隧道到拿到域名通常 3~8 秒，网络差时放宽到 40 秒 */
const START_TIMEOUT_MS = 40_000
/** 存在代理环境变量时，直连尝试先给 20 秒窗口，超时后自动回退代理重试 */
const DIRECT_FALLBACK_TIMEOUT_MS = 20_000
const MAX_REDIRECTS = 5
const PROXY_ENV_KEYS = new Set(['http_proxy', 'https_proxy', 'all_proxy'])

type Phase = MobileTunnelState['phase']

let phase: Phase = 'idle'
let progress = 0
let url = ''
let error = ''
let child: ChildProcess | null = null
/** 主动停止的进程集合：exit 回调据此区分「用户停止」与「意外退出」，旧进程收尾不覆盖新进程状态 */
const stoppingProcs = new WeakSet<ChildProcess>()
let startTimer: ReturnType<typeof setTimeout> | null = null
let listener: (() => void) | null = null
/** 启动代际：await 解析工具路径期间用户点停止/退出应用/换端口，旧续体必须作废，不能再 spawn */
let startSeq = 0
/** 安装去重：并发/双击共用同一次任务，避免双下载互相覆盖 */
let installTask: Promise<void> | null = null

/**
 * 用户自己安装的 cloudflared（PATH / winget / 官方 MSI）：检测到就直接用，绝不再下载一份。
 * 探测结果缓存；未命中时允许每隔一段时间重查，用户装完回到页面不必重启应用。
 */
let systemTool: string | null = null
let systemProbed = false
let systemProbing: Promise<string | null> | null = null
let lastProbeAt = 0
const SYSTEM_RECHECK_MS = 30_000

/** 状态监听由 ipc 注册：install/start/stop 的每次变化都推给渲染层与手机端 */
export function setTunnelListener(cb: () => void): void {
  listener = cb
}

function emit(): void {
  listener?.()
}

/** 工具固定放 userData/clichilds/tools：不随可迁移的数据目录搬动，避免 50MB 二进制参与迁移校验 */
export function tunnelToolPath(): string {
  const name = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
  return join(app.getPath('userData'), 'clichilds', 'tools', name)
}

export function tunnelInstalled(): boolean {
  if (tunnelUsable()) return true
  // 首次、或上一次探测已经过期：异步补一次系统安装探测，结果通过监听推回界面
  void ensureSystemTool()
  return false
}

/** 当前可直接使用的 cloudflared：应用托管目录优先，其次系统安装 */
function tunnelUsable(): string | null {
  const managed = managedTool()
  if (managed) return managed
  // 系统路径也要现场校验：用户卸载/移动后缓存不能继续冒充已安装
  if (systemTool && existsSync(systemTool)) return systemTool
  return null
}

function managedTool(): string | null {
  const managed = tunnelToolPath()
  try {
    if (existsSync(managed) && statSync(managed).size > 1024 * 1024) return managed
  } catch {
    // 读不到按未安装处理，继续看系统安装
  }
  return null
}

/** 安装/启动前解析真正的可执行文件，避免 spawn 到一个不存在或跑不起来的路径 */
export async function resolveTunnelTool(force = false): Promise<string | null> {
  const managed = managedTool()
  if (managed) return managed
  if (!force && systemTool && existsSync(systemTool)) return systemTool
  return ensureSystemTool(force)
}

/**
 * 探测系统安装：手扫 PATH（GUI 进程未必继承用户刚改的那份）+ winget/官方 MSI
 * 的常见安装目录，并逐个用 --version 证明真能执行。
 * 并发调用合并成一次；force 表示以现场为准，会等当前探测落地后再补探一次。
 */
function ensureSystemTool(force = false): Promise<string | null> {
  if (systemProbing) {
    if (!force) return systemProbing
    const running = systemProbing
    return running.then(() => ensureSystemTool(true))
  }
  if (systemProbed && !force && Date.now() - lastProbeAt < SYSTEM_RECHECK_MS) return Promise.resolve(systemTool)
  const before = systemProbed ? systemTool : undefined
  const task = (async () => {
    try {
      const found = await findSystemTool()
      systemTool = found
      systemProbed = true
      return found
    } catch (e) {
      // 探测异常不等于未安装：保留可重试状态，不把空结果缓存成结论
      console.error('cloudflared 系统安装探测失败', e)
      systemProbed = false
      return null
    } finally {
      // 落定后再记时间：探测本身耗时不能吃掉 30 秒重查窗口
      lastProbeAt = Date.now()
    }
  })()
  systemProbing = task
  void task.then(() => {
    if (systemProbing === task) systemProbing = null
    // 首次探测或结果变化才推状态：未安装时的定期重查不必反复刷新界面
    if (before === undefined || before !== systemTool) emit()
  })
  return task
}

function knownInstallPaths(): string[] {
  const out: string[] = []
  const pf = process.env.ProgramFiles
  const pf86 = process.env['ProgramFiles(x86)']
  const local = process.env.LOCALAPPDATA
  // winget 的安装垫片就在 PATH 里，但 GUI 进程偶尔拿不到新 PATH，单独补一条
  if (pf) out.push(join(pf, 'cloudflared', 'cloudflared.exe'))
  if (pf86) out.push(join(pf86, 'cloudflared', 'cloudflared.exe'))
  if (local) out.push(join(local, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'))
  return out
}

async function findSystemTool(): Promise<string | null> {
  // 应用只跑 Windows；其它平台交给 PATH 解析，同样用 --version 证明可执行
  if (process.platform !== 'win32') {
    try {
      await probe('cloudflared')
      return 'cloudflared'
    } catch {
      return null
    }
  }
  const seen = new Set<string>()
  const candidates: string[] = []
  const add = (p: string): void => {
    const key = p.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(p)
  }
  for (const dir of (process.env.PATH ?? '').split(';')) {
    const clean = dir.trim().replace(/^"(.*)"$/, '$1')
    if (!clean) continue
    // 官方 MSI / winget 装的都是 exe；.cmd 垫片无 shell 跑不起来，不收
    add(join(clean, 'cloudflared.exe'))
  }
  for (const p of knownInstallPaths()) add(p)
  for (const p of candidates) {
    if (!existsSync(p)) continue
    try {
      await probe(p)
      return p
    } catch {
      // 同名但不是可执行文件，继续找下一处
    }
  }
  return null
}

export function tunnelRunning(): boolean {
  return phase === 'running' || phase === 'starting'
}

/** 对外状态快照：publicUrl 现拼访问口令，口令重置后旧链接自然失效 */
export function tunnelState(cfg: AppConfig): MobileTunnelState {
  const token = cfg.mobile.token
  return {
    installed: tunnelInstalled(),
    enabled: cfg.mobile.tunnel?.enabled === true,
    phase,
    progress,
    url,
    publicUrl: url && token ? url + '/?token=' + encodeURIComponent(token) : '',
    error: error || undefined
  }
}

function setPhase(next: Phase, message = ''): void {
  phase = next
  error = message
  emit()
}

/** 外部前置条件不满足时（例如手机端服务未运行）写一条能跨页面看到的原因 */
export function markTunnelError(message: string): void {
  setPhase('error', message)
}

/** 安装：下载到临时文件后原子替换，并用 --version 验证确实可执行 */
export function installTunnel(): Promise<void> {
  // 解析工具路径期间 phase 还不是 downloading：用模块级任务去重挡住并发/双击，
  // 否则会同时下载两份几十 MB 的文件并互相覆盖
  if (installTask) return installTask
  const task = (async () => {
    // 用户自己装过（PATH / winget / MSI）就直接复用，不再下载第二份；
    // 安装动作是用户明确要用的信号，强制重探一次，防止 30 秒缓存挡住刚装好的工具
    const existing = await resolveTunnelTool(true)
    if (existing) {
      if (!tunnelRunning()) {
        phase = 'idle'
        error = ''
      }
      progress = 1
      emit()
      return
    }
    const tool = tunnelToolPath()
    const temp = tool + '.' + randomUUID() + '.part'
    try {
      mkdirSync(dirname(tool), { recursive: true })
      // 上次安装被退出/崩溃打断的临时文件先清掉，别让几十 MB 垃圾一直堆着
      for (const name of readdirSync(dirname(tool))) {
        if (name.endsWith('.part')) {
          try {
            rmSync(join(dirname(tool), name), { force: true })
          } catch {
            // 被占用就留到下次
          }
        }
      }
      phase = 'downloading'
      progress = 0
      error = ''
      emit()
      await download(DOWNLOAD_URL, temp, (ratio) => {
        // 按 1% 粒度去重：每个数据块都 emit 会把 IPC 和磁盘读配置刷爆
        if (Math.floor(ratio * 100) === Math.floor(progress * 100)) return
        progress = ratio
        emit()
      })
      const size = existsSync(temp) ? statSync(temp).size : 0
      if (size < 1024 * 1024) throw new Error('下载内容不完整，请检查网络后重试')
      renameSync(temp, tool)
      try {
        await probe(tool)
      } catch (e) {
        // 校验失败的文件删掉，否则下次会误判「已安装」并反复启动失败
        try {
          rmSync(tool, { force: true })
        } catch {
          // 删不掉就靠 probe 下一次兜底
        }
        throw e
      }
      // 安装期间可能有隧道在跑（例如直接调 IPC），别用 idle 覆盖真实运行态
      if (!tunnelRunning()) {
        phase = 'idle'
        error = ''
      }
      progress = 1
      emit()
    } catch (e) {
      try {
        rmSync(temp, { force: true })
      } catch {
        // Windows 下文件可能被杀软占用：残留会在下次安装开头清理
      }
      phase = 'error'
      error = e instanceof Error ? e.message : '安装失败'
      progress = 0
      emit()
    }
  })()
  installTask = task
  void task.then(() => {
    if (installTask === task) installTask = null
  })
  return task
}

interface AttemptOptions {
  /** 显式传入子进程环境变量；不传则继承主进程环境（含系统代理变量） */
  env?: NodeJS.ProcessEnv
  timeoutMs: number
  usedProxy: boolean
  /** 直连失败后是否还会自动回退到代理重试 */
  allowFallback: boolean
}

type AttemptResult =
  | { ok: true }
  | { ok: false; aborted: true }
  | { ok: false; aborted: false; message: string; rateLimited: boolean }

function clearStartTimer(): void {
  if (!startTimer) return
  clearTimeout(startTimer)
  startTimer = null
}

function hasProxyEnv(): boolean {
  return Object.entries(process.env).some(([key, val]) => PROXY_ENV_KEYS.has(key.toLowerCase()) && Boolean(val?.trim()))
}

function withoutProxyEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, val] of Object.entries(process.env)) {
    if (!PROXY_ENV_KEYS.has(key.toLowerCase())) clean[key] = val
  }
  return clean
}

function isRateLimited(tail: string): boolean {
  return /status\s*429|error code:\s*1015|Too Many Requests/i.test(tail)
}

function formatExitError(code: number | null, tail: string, usedProxy: boolean): string {
  if (isRateLimited(tail)) {
    return usedProxy
      ? 'Cloudflare 临时隧道限流（429）：当前通过代理访问，共享出口 IP 极易触发限流，请将 trycloudflare.com 设为直连或等待约 1 分钟后重试'
      : 'Cloudflare 临时隧道限流（429），请求过于频繁，请等待约 1 分钟后重试'
  }
  return '穿透进程已退出（代码 ' + (code ?? 'unknown') + '）' + summary(tail)
}

/** 启动单次 cloudflared 子进程并等待其拿到公网地址或退出/超时 */
function launchAttempt(tool: string, port: number, seq: number, options: AttemptOptions): Promise<AttemptResult> {
  if (seq !== startSeq || phase !== 'starting') return Promise.resolve({ ok: false, aborted: true })
  let proc: ChildProcess
  try {
    // quick tunnel 默认把公网 Host 原样转给源站，会被手机端服务的 Host 白名单 403 拦下；
    // 显式改写回源 Host，既保留 DNS rebinding 防护，又不用放宽白名单
    proc = spawn(
      tool,
      ['tunnel', '--url', 'http://127.0.0.1:' + port, '--http-host-header', '127.0.0.1:' + port, '--no-autoupdate'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(options.env ? { env: options.env } : {}) }
    )
  } catch (e) {
    return Promise.resolve({
      ok: false,
      aborted: false,
      message: e instanceof Error ? e.message : '启动失败',
      rateLimited: false
    })
  }
  child = proc
  return new Promise((resolve) => {
    let tail = ''
    let settled = false
    let enteredRunning = false
    const finish = (res: AttemptResult): void => {
      if (settled) return
      settled = true
      clearStartTimer()
      resolve(res)
    }
    const onChunk = (chunk: Buffer): void => {
      // 在累积 tail 上匹配：地址可能被管道拆到两个 chunk，只看当前块会漏
      tail = (tail + chunk.toString()).slice(-4000)
      if (enteredRunning || child !== proc) return
      const found = tail.match(TUNNEL_URL)
      if (!found) return
      enteredRunning = true
      url = found[0]
      phase = 'running'
      error = ''
      emit()
      finish({ ok: true })
    }
    proc.stdout?.on('data', onChunk)
    proc.stderr?.on('data', onChunk)
    startTimer = setTimeout(() => {
      startTimer = null
      // 只有当前进程还在等地址时才判超时：旧进程的定时器不能覆盖新进程
      if (child !== proc || phase !== 'starting' || enteredRunning) return
      // 准备回退代理时标记主动停止，避免旧进程 exit 回调干扰后续状态
      if (options.allowFallback) stoppingProcs.add(proc)
      child = null
      if (proc.pid) killTree(proc.pid)
      finish({
        ok: false,
        aborted: false,
        message: options.allowFallback ? '直连获取隧道地址超时' : '启动超时：40 秒内没有获取到穿透地址，请检查网络后重试',
        rateLimited: false
      })
    }, options.timeoutMs)
    proc.on('error', (e) => {
      if (child !== proc) return
      child = null
      clearStartTimer()
      if (stoppingProcs.has(proc)) {
        if (enteredRunning) {
          phase = 'idle'
          url = ''
          error = ''
          emit()
        }
        finish({ ok: false, aborted: true })
        return
      }
      // 原始 message 常带 exe 绝对路径，只进日志，不显示到界面
      console.error('cloudflared 启动失败', e)
      const msg = '无法启动 cloudflared，请重新安装或查看日志'
      if (enteredRunning) {
        phase = 'error'
        error = msg
        url = ''
        emit()
        return
      }
      finish({ ok: false, aborted: false, message: msg, rateLimited: false })
    })
    proc.on('exit', (code) => {
      if (child !== proc) return
      child = null
      clearStartTimer()
      url = ''
      if (stoppingProcs.has(proc)) {
        stoppingProcs.delete(proc)
        if (enteredRunning) {
          phase = 'idle'
          error = ''
          emit()
        }
        finish({ ok: false, aborted: true })
        return
      }
      const rateLimited = isRateLimited(tail)
      const msg = formatExitError(code, tail, options.usedProxy)
      if (enteredRunning) {
        phase = 'error'
        error = msg
        emit()
        return
      }
      finish({ ok: false, aborted: false, message: msg, rateLimited })
    })
  })
}

/**
 * 启动隧道：并发去重只靠 phase（spawn 前同步置 starting）。
 * 之前用模块级 Promise 复用，但函数体无 await、finally 先于赋值执行，会残留一个已完成的
 * Promise 把后续每次启动都挡掉，必须保持 phase 单一路径。
 * 存在系统代理环境变量时优先剥离后直连（避免公共代理出口触发 429），仅在非限流失败时回退代理。
 */
export function startTunnel(port: number): Promise<void> {
  if (phase === 'running' || phase === 'starting') return Promise.resolve()
  const seq = ++startSeq
  const task = (async () => {
    url = ''
    error = ''
    progress = 1
    // spawn 前同步置 starting，保证并发调用在解析工具路径期间就被挡掉
    phase = 'starting'
    emit()
    try {
      // 启动是明确动作：强制重探一次，避免缓存把刚装好的系统 cloudflared 判成未安装
      const tool = await resolveTunnelTool(true)
      // 解析期间用户可能点了停止/退出应用，或者被新的启动接管：旧续体不能再 spawn
      if (seq !== startSeq || phase !== 'starting') return
      if (!tool) {
        phase = 'error'
        progress = 0
        error = '尚未安装 cloudflared，请先安装'
        emit()
        return
      }
      const proxyPresent = hasProxyEnv()
      const first = await launchAttempt(tool, port, seq, {
        env: proxyPresent ? withoutProxyEnv() : undefined,
        timeoutMs: proxyPresent ? DIRECT_FALLBACK_TIMEOUT_MS : START_TIMEOUT_MS,
        usedProxy: false,
        allowFallback: proxyPresent
      })
      if (first.ok) return
      if (first.aborted || seq !== startSeq || phase !== 'starting') return

      let finalResult = first
      // 直连明确被 429 限流时不再走代理重试（共享代理出口只会加剧 429）
      if (proxyPresent && !first.rateLimited) {
        const fallback = await launchAttempt(tool, port, seq, {
          timeoutMs: START_TIMEOUT_MS,
          usedProxy: true,
          allowFallback: false
        })
        if (fallback.ok) return
        if (fallback.aborted || seq !== startSeq || phase !== 'starting') return
        finalResult = fallback
      }

      if (seq !== startSeq || phase !== 'starting') return
      phase = 'error'
      progress = 0
      url = ''
      error = finalResult.message
      emit()
    } catch (e) {
      // 已被停止/退出/新启动接管时保持对方写下的状态
      if (seq !== startSeq || phase !== 'starting') return
      child = null
      phase = 'error'
      progress = 0
      error = e instanceof Error ? e.message : '启动失败'
      emit()
    }
  })()
  return task
}

/** 停止：Windows 下父子进程都要杀（taskkill /T），等 exit 回调落地后再返回 */
export function stopTunnel(): Promise<void> {
  // 工具路径还在解析、尚未 spawn 时也要作废这次启动：否则续体会在用户取消后把隧道拉起来
  startSeq++
  const proc = child
  if (!proc || !proc.pid) {
    child = null
    phase = 'idle'
    progress = 0
    url = ''
    error = ''
    emit()
    return Promise.resolve()
  }
  stoppingProcs.add(proc)
  if (startTimer) {
    clearTimeout(startTimer)
    startTimer = null
  }
  phase = 'idle'
  url = ''
  error = ''
  emit()
  return new Promise((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    proc.once('exit', done)
    killTree(proc.pid as number)
    // 兜底：taskkill 失败或进程僵死时不能让 Promise 永远挂着；同时清掉指针并补一刀，
    // 否则后续 start 会派生第二个进程，旧的变成退出时杀不掉的孤儿
    setTimeout(() => {
      if (child === proc) child = null
      killTree(proc.pid as number)
      done()
    }, 4000)
  })
}

/** 应用退出：同步点火杀进程，不等回调（before-quit 里不能阻塞） */
export function disposeTunnel(): void {
  // 作废仍在解析工具路径的启动，避免退出后才 spawn 出孤儿进程
  startSeq++
  if (startTimer) {
    clearTimeout(startTimer)
    startTimer = null
  }
  const proc = child
  child = null
  if (proc?.pid) {
    stoppingProcs.add(proc)
    killTree(proc.pid)
  }
  phase = 'idle'
  url = ''
  error = ''
}

function killTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.on('error', () => undefined)
      killer.unref()
    } catch {
      // 进程已退出或 taskkill 不可用：忽略，exit 回调会收尾
    }
    return
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // 已退出
  }
}

function summary(tail: string): string {
  const lines = tail.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const last = lines[lines.length - 1] || ''
  return last ? '：' + last.slice(0, 200) : ''
}

/** 下载并跟随重定向；用 Node 原生 https，避免引入额外依赖 */
function download(target: string, file: string, onProgress: (ratio: number) => void, redirects = 0): Promise<void> {
  return new Promise((resolve, reject) => {
    let req: ReturnType<typeof get> | null = null
    // 总时长兜底：socket 空闲超时挡不住服务端慢速滴答
    const guard = setTimeout(() => {
      req?.destroy(new Error('下载超时（超过 5 分钟），请检查网络后重试'))
    }, 5 * 60_000)
    const done = (): void => {
      clearTimeout(guard)
      resolve()
    }
    const fail = (error: Error): void => {
      clearTimeout(guard)
      reject(error)
    }
    req = get(target, { headers: { 'User-Agent': 'MyClis' } }, (res) => {
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume()
        if (redirects >= MAX_REDIRECTS) {
          fail(new Error('下载重定向次数过多'))
          return
        }
        const next = new URL(res.headers.location, target)
        // 只允许 https 重定向：不能因为一个 302 就退回明文下载可执行文件
        if (next.protocol !== 'https:') {
          fail(new Error('下载地址必须是 https'))
          return
        }
        clearTimeout(guard)
        resolve(download(next.toString(), file, onProgress, redirects + 1))
        return
      }
      if (status !== 200) {
        res.resume()
        fail(new Error('下载失败：HTTP ' + status))
        return
      }
      const total = Number(res.headers['content-length'] ?? 0)
      let received = 0
      const out = createWriteStream(file, { flags: 'w' })
      res.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (total > 0) onProgress(Math.min(1, received / total))
      })
      res.on('error', (e) => {
        out.destroy()
        fail(e)
      })
      out.on('error', fail)
      out.on('finish', () => out.close(() => done()))
      res.pipe(out)
    })
    req.on('error', fail)
    req.setTimeout(60_000, () => req?.destroy(new Error('下载超时，请检查网络后重试')))
  })
}

/** 用 --version 证明下载到的是能执行的二进制，而不是代理返回的错误页 */
function probe(tool: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(tool, ['--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    const timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {
        // 已退出
      }
      reject(new Error('安装校验超时，请重试'))
    }, 8000)
    proc.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString() })
    proc.stderr?.on('data', (chunk: Buffer) => { out += chunk.toString() })
    proc.on('error', (e) => {
      clearTimeout(timer)
      reject(new Error('下载的文件无法执行：' + (e.message || '未知错误')))
    })
    proc.on('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out.trim())
      else reject(new Error('下载的文件无法执行（退出码 ' + code + '）'))
    })
  })
}
