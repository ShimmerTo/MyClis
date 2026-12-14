import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { timingSafeEqual } from 'node:crypto'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { getDataDirectory } from '../config/dataDirectory'
import { saveConfig } from '../config/store'
import { DEFAULT_NOTES_DIR, NOTE_STATUSES, CONTEXT_WINDOW_MIN, CONTEXT_WINDOW_MAX } from '../../shared/types'
import type {
  AppConfig,
  CliConfig,
  CliId,
  CliTeam,
  HistoryRecord,
  MobileInfo,
  MobileStatus,
  MobileTunnelState,
  Note,
  NoteKind,
  NoteStatus,
  OutputBundle,
  OutputMedia,
  SessionSummary,
  TranscriptPage,
  TranscriptReq
} from '../../shared/types'
import { taskNameFull } from '../../shared/sessionTitle'
import { validateTeam } from '../../shared/team'
import { adapters } from '../cli/registry'
import { MOBILE_PAGE_HTML } from './mobilePage'

/** 手机端「发布任务」入参：目录与档案已在 mobileServer 层校验，这里只负责最终拉起会话 */
export interface MobileLaunchInput {
  workDir: string
  profileId: string
  /** 已按便签口径合并好的任务正文 */
  initialPrompt: string
  /** 只带与 workDir 同目录的便签 id，避免下游 validateSelection 拒绝跨目录选择 */
  noteIds?: string[]
  flowId?: string
  teamId?: string
  /** 编排任务名原样透传，由 sessionStartHandler 统一取首行并截断 */
  flowTask?: string
}

/** SSE 只发信号，不带任何数据载荷（正文与本机路径都不许出服务端） */
export type MobileEventType = 'sessions' | 'notes' | 'history' | 'outputs' | 'tunnel'

/**
 * 手机端服务依赖：全部由 electron/ipc.ts 注入，服务自身不直接碰 pty、便签存储等主进程模块，
 * 便于复用现成能力（decorateSessions / notes.list / sessionStartHandler / terminals.kill）。
 */
export interface MobileHandlers {
  /** 读取当前配置（端口 / 口令 / 自定义域名 / 开关） */
  config(): AppConfig
  /** 正在运行的 CLI 会话（已 decorate） */
  sessions(): SessionSummary[]
  /** 跨重启的历史会话（含 dirMissing 派生值） */
  history(): HistoryRecord[]
  /** 全部便签：服务端只取元数据回给手机，正文按需单独取 */
  notes(): Note[]
  /** 读某条原生会话的对话正文；reason 原样透传给前端 */
  transcript(req: TranscriptReq): Promise<TranscriptPage>
  /** 产出分组；不传 sessionId 表示全局最近 30 组（合并所有会话） */
  outputs(sessionId?: string): OutputBundle[]
  /** 读单个产出；artifactId 全局唯一，按 sessionId 找不到时由注入方反查兜底 */
  output(sessionId: string, artifactId: string): { media: OutputMedia; text?: string; dataUrl?: string; url?: string }
  /** 视频本地路径：只认该会话下 media=video 的产物 */
  videoPath(sessionId: string, artifactId: string): string | undefined
  /** Markdown 内嵌图片（工作目录边界校验在 OutputStore 内部） */
  readAsset(sessionId: string, artifactId: string, src: string): { dataUrl: string }
  notesAdd(input: { workDir: string; kind: NoteKind; content: string; title?: string }): Note
  notesUpdate(input: { id: string; title?: string; content?: string; status?: NoteStatus }): void
  notesRemove(id: string): void
  /** 发布任务：已由调用方校验白名单，这里最终拉起 CLI 会话并投递提示词 */
  launch(input: MobileLaunchInput): Promise<{ sessionId: string }>
  /** 终止任务：按会话 id 结束 CLI 会话（含级联子任务） */
  kill(sessionId: string): void
  /**
   * 手机端对话流直接输入（不经过任务投递）：正文粘进输入框后单独回车提交。
   * 返回 false 表示会话已结束或正文为空，由服务端转成错误码回给页面。
   */
  input(sessionId: string, data: string): boolean
  /** 状态变化推送：端口占用失败 / 恢复时通知渲染层亮 / 消菜单红点 */
  onStatus(status: MobileStatus): void
  /** 内网穿透当前公网地址（带口令）；未运行返回空串，由 ipc 层注入避免 bridge 依赖主进程模块 */
  tunnelUrl?(): string
}

export interface MobileServerOptions {
  /** SSE 心跳间隔；生产固定 25s，冒烟脚本可注入更短的值 */
  heartbeatMs?: number
}

/** 客户端输入错误：回 400 + 中文文案，不外泄内部错误细节 */
class BadRequest extends Error {}

/** 响应体过大（图片），回 413 */
class PayloadTooLarge extends Error {}

const BODY_LIMIT = 256 * 1024
const NOTES_PROMPT_LIMIT = 8000
const LAUNCH_PROMPT_LIMIT = 20000
/** 手机端单次输入上限：一次粘贴整篇文档不属于「随时说一句」的场景，超长让用户分次发 */
const MOBILE_INPUT_LIMIT = 16 * 1024
const MAX_NOTE_IDS = 20
const DEFAULT_HISTORY_LIMIT = 30
const MAX_HISTORY_LIMIT = 100
const MAX_OUTPUT_BUNDLES = 30
const MAX_MOBILE_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_SSE_CLIENTS = 20
export const SSE_HEARTBEAT_MS = 25_000

/** 手机端只创建文本便签：文件与图片由用户以路径写在正文里 */
const NOTE_KINDS: NoteKind[] = ['text']
const VIDEO_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mkv': 'video/x-matroska'
}

/** 页面轮询与状态查询都走这几个路由；其余一律 404 */
const HTML_ROUTE = '/'
const STATE_ROUTE = '/api/state'
const NOTE_ROUTE = '/api/note'
const NOTE_ASSET_ROUTE = '/api/note-asset'
const LAUNCH_ROUTE = '/api/launch'
const KILL_ROUTE = '/api/kill'
const INPUT_ROUTE = '/api/input'
const TRANSCRIPT_ROUTE = '/api/transcript'
const HISTORY_ROUTE = '/api/history'
const OUTPUTS_ROUTE = '/api/outputs'
const OUTPUT_ROUTE = '/api/output'
const VIDEO_ROUTE = '/api/video'
const ASSET_ROUTE = '/api/asset'
const EVENTS_ROUTE = '/api/events'
const NOTES_ADD_ROUTE = '/api/notes/add'
const NOTES_UPDATE_ROUTE = '/api/notes/update'
const NOTES_REMOVE_ROUTE = '/api/notes/remove'
const WORKDIRS_ADD_ROUTE = '/api/workdirs/add'
const WORKDIRS_UPDATE_ROUTE = '/api/workdirs/update'
const WORKDIRS_REMOVE_ROUTE = '/api/workdirs/remove'
const TEAMS_SAVE_ROUTE = '/api/teams/save'
const TEAMS_REMOVE_ROUTE = '/api/teams/remove'
const PROFILES_SAVE_ROUTE = '/api/profiles/save'
const PROFILES_REMOVE_ROUTE = '/api/profiles/remove'
const PROFILES_SET_MAIN_ROUTE = '/api/profiles/set-main'

const POST_ROUTES = new Set([
  LAUNCH_ROUTE,
  KILL_ROUTE,
  INPUT_ROUTE,
  NOTES_ADD_ROUTE,
  NOTES_UPDATE_ROUTE,
  NOTES_REMOVE_ROUTE,
  WORKDIRS_ADD_ROUTE,
  WORKDIRS_UPDATE_ROUTE,
  WORKDIRS_REMOVE_ROUTE,
  TEAMS_SAVE_ROUTE,
  TEAMS_REMOVE_ROUTE,
  PROFILES_SAVE_ROUTE,
  PROFILES_REMOVE_ROUTE,
  PROFILES_SET_MAIN_ROUTE
])

let server: Server | null = null
let starting: Promise<void> | null = null
/** 模块级状态缓存：registerIpc 早于 createWindow，启动时的推送会丢，必须可被 mobileInfo 主动查询 */
let status: MobileStatus = { ok: false }
let currentHandlers: MobileHandlers | null = null
let heartbeatMs = SSE_HEARTBEAT_MS

interface SseClient {
  timer: NodeJS.Timeout
  /** 建连时带的口令：重置口令后心跳重新校验会让旧连接失效 */
  token: string
}

const sseClients = new Map<ServerResponse, SseClient>()
const pendingEvents = new Set<MobileEventType>()
let flushTimer: NodeJS.Timeout | null = null

/**
 * 启动 / 重启手机端服务。幂等：并发调用共用同一个 starting，避免用户逐字编辑端口时反复重启。
 * 端口占用是预期状态：内部吞掉异常并转成 failed 状态推送，绝不向外抛（否则 configSet 会整份保存失败）。
 */
export function startMobile(handlers: MobileHandlers, options?: MobileServerOptions): Promise<void> {
  currentHandlers = handlers
  if (options?.heartbeatMs && options.heartbeatMs > 0) heartbeatMs = options.heartbeatMs
  // 排队而不是直接复用旧 starting：配置可能在启动途中被改（逐字编辑端口），
  // 复用旧 promise 会让新端口不生效。等上一次启动收尾后再 doStart，doStart 内部先释放端口再 listen。
  const previous = starting
  const pending = (previous ? previous.catch(() => undefined) : Promise.resolve())
    .then(() => doStart())
    .finally(() => {
      if (starting === pending) starting = null
    })
  starting = pending
  return pending
}

/** 停止服务：同步 close、不等待回调，供 before-quit 的 dispose 调用 */
export function stopMobile(): void {
  closeEventClients()
  const current = server
  server = null
  try {
    current?.close()
  } catch {
    // 未处于监听状态的 server close 会抛，退出阶段忽略即可
  }
}

/** 当前服务状态快照（渲染层首屏主动拉取用） */
export function mobileStatus(): MobileStatus {
  return { ok: status.ok, error: status.error }
}

/**
 * 手机端服务对外展示信息：端口、全部局域网 IPv4 候选、带口令访问链接、自定义域名链接、口令与状态。
 * 多网卡返回数组让用户自己挑，不猜单个 IP；IP 每次现算，换 Wi-Fi / 开 VPN 后自动跟随。
 */
export function mobileInfo(cfg: AppConfig, tunnel?: MobileTunnelState): MobileInfo {
  const addresses = lanAddresses()
  const port = cfg.mobile.port
  const token = cfg.mobile.token
  const query = token ? '?token=' + encodeURIComponent(token) : ''
  return {
    ok: status.ok,
    port,
    addresses,
    lanUrls: addresses.map((ip) => 'http://' + ip + ':' + port + '/' + query),
    customUrl: cfg.mobile.host ? 'http://' + cfg.mobile.host + ':' + port + '/' + query : '',
    token,
    enabled: cfg.mobile.enabled,
    // bridge 不负责穿透生命周期：默认给未运行的占位态，真实状态由 ipc 注入
    tunnel: tunnel ?? { installed: false, enabled: cfg.mobile.tunnel?.enabled === true, phase: 'idle', progress: 0, url: '', publicUrl: '' },
    error: status.error
  }
}

/**
 * 事件广播：只发 {type} 信号。ipc 的 send() 把会话/便签/历史/产出变化转进来，
 * 200ms 内同类事件合并一次，避免高频输出把手机端刷爆。
 */
export function notifyMobile(type: MobileEventType): void {
  if (sseClients.size === 0) return
  pendingEvents.add(type)
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    const types = [...pendingEvents]
    pendingEvents.clear()
    for (const item of types) broadcast({ type: item })
  }, 200)
  flushTimer.unref?.()
}

/** 枚举全部非回环、非 APIPA 的 IPv4 地址（Windows 常见多网卡：以太网 / Wi-Fi / WSL / VPN） */
function lanAddresses(): string[] {
  const result: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue
      const address = item.address
      if (address.startsWith('127.') || address.startsWith('169.254.')) continue
      if (!result.includes(address)) result.push(address)
    }
  }
  return result
}

function applyStatus(ok: boolean, error = ''): void {
  status = { ok, error: error || undefined }
  try {
    currentHandlers?.onStatus({ ok: status.ok, error: status.error })
  } catch {
    // 推送失败不影响服务本身
  }
}

/** 重启前等旧 server 真正释放端口，带 1s 超时熔断，避免自撞 EADDRINUSE */
async function closeCurrent(): Promise<void> {
  const current = server
  server = null
  if (!current) return
  await new Promise<void>((resolve) => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      resolve()
    }
    const timer = setTimeout(finish, 1000)
    try {
      current.close(() => {
        clearTimeout(timer)
        finish()
      })
    } catch {
      clearTimeout(timer)
      finish()
    }
  })
}

async function doStart(): Promise<void> {
  const cfg = currentHandlers?.config()
  if (!cfg) {
    applyStatus(false, '手机端服务未就绪')
    return
  }
  await closeCurrent()
  // server.close() 不会主动断开 SSE 长连接：重启必须显式结束旧连接（含重置口令后的旧 token 连接）
  closeEventClients()
  if (!cfg.mobile.enabled) {
    // 主动关闭不算异常：ok=false 且 error 为空，渲染层不亮红点
    applyStatus(false, '')
    return
  }
  if (!cfg.mobile.token) {
    applyStatus(false, '访问口令未初始化，请重启应用')
    return
  }
  const port = cfg.mobile.port
  const current = createServer((req, res) => handleRequest(req, res))
  server = current
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        current.off('close', onClose)
        reject(error)
      }
      const onClose = (): void => {
        current.off('error', onError)
        reject(new Error('手机端服务被关闭'))
      }
      current.once('error', onError)
      current.once('close', onClose)
      current.listen(port, '0.0.0.0', () => {
        current.off('error', onError)
        current.off('close', onClose)
        resolve()
      })
    })
    applyStatus(true)
  } catch (error) {
    if (server === current) server = null
    try {
      current.close()
    } catch {
      // listen 失败时 server 未监听，close 会抛，忽略
    }
    const raw = error instanceof Error ? error.message : String(error)
    // 原始错误细节只进日志：端口、口令、请求正文都不落日志
    console.error('手机端服务启动失败', raw)
    const occupied = /EADDRINUSE|EACCES/.test(raw)
    applyStatus(false, occupied ? `端口 ${port} 已被占用或无权限，请在「手机端」更换端口` : '手机端服务启动失败')
  }
}

/** 所有路由（含页面本身）先校验口令与 Host，再按方法 + 路径分发 */
function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  // CORS 预检：iframe 预览里 POST application/json 会先发 OPTIONS，不执行任何动作，直接放行
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders())
    res.end()
    return
  }
  const handlers = currentHandlers
  if (!handlers) {
    sendJson(res, 503, { ok: false, error: '手机端服务未就绪' })
    return
  }
  // 每次请求现读配置：端口/口令/目录清单可能被 configSet 改过，不能用启动时的快照
  const cfg = handlers.config()
  let url: URL
  try {
    url = new URL(req.url ?? '/', 'http://127.0.0.1')
  } catch {
    sendJson(res, 400, { ok: false, error: '请求 URL 格式非法' })
    return
  }
  const supplied = url.searchParams.get('token') ?? headerToken(req)
  if (!validToken(supplied, cfg.mobile.token)) {
    sendJson(res, 401, { ok: false, error: '访问口令无效' })
    return
  }
  // DNS rebinding 防护：只接受回环、已枚举的局域网 IP 或用户配置的自定义域名
  if (!validHost(req, cfg)) {
    sendJson(res, 403, { ok: false, error: '请求来源不被允许' })
    return
  }
  const path = url.pathname
  if (req.method === 'GET' && path === HTML_ROUTE) {
    sendHtml(res)
    return
  }
  if (req.method === 'GET' && path === STATE_ROUTE) {
    try {
      sendJson(res, 200, { ok: true, ...buildState(cfg, handlers) })
    } catch (error) {
      failRequest(res, error)
    }
    return
  }
  if (req.method === 'GET' && path === NOTE_ROUTE) {
    try {
      const note = handlers.notes().find((item) => item.id === url.searchParams.get('id'))
      if (!note) {
        sendJson(res, 404, { ok: false, error: '便签不存在' })
        return
      }
      // 正文按需返回：列表阶段不外泄本机路径 / 全文，用户点开才取
      sendJson(res, 200, { ok: true, content: note.content, kind: note.kind, title: note.title })
    } catch (error) {
      failRequest(res, error)
    }
    return
  }
  if (req.method === 'GET' && path === NOTE_ASSET_ROUTE) {
    try {
      const rawFile = url.searchParams.get('file') ?? ''
      const safeFile = basename(rawFile)
      const ext = extname(safeFile).toLowerCase()
      if (!safeFile || !['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
        sendJson(res, 400, { ok: false, error: '无效图片名' })
        return
      }
      const assetPath = join(getDataDirectory(), 'notes-assets', safeFile)
      if (!existsSync(assetPath)) {
        sendJson(res, 404, { ok: false, error: '便签图片不存在' })
        return
      }
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg'
      const data = readFileSync(assetPath)
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': data.length,
        'Cache-Control': 'public, max-age=86400',
        ...corsHeaders()
      })
      res.end(data)
    } catch (error) {
      failRequest(res, error)
    }
    return
  }
  if (req.method === 'GET' && path === TRANSCRIPT_ROUTE) {
    void handleTranscript(res, handlers, url.searchParams.get('sessionId') ?? '').catch((error: unknown) => failRequest(res, error))
    return
  }
  if (req.method === 'GET' && path === HISTORY_ROUTE) {
    try {
      sendHistory(res, handlers, url)
    } catch (error) {
      failRequest(res, error)
    }
    return
  }
  if (req.method === 'GET' && path === OUTPUTS_ROUTE) {
    try {
      sendOutputs(res, handlers, url)
    } catch (error) {
      failRequest(res, error)
    }
    return
  }
  if (req.method === 'GET' && path === OUTPUT_ROUTE) {
    try {
      sendOutput(res, handlers, url)
    } catch (error) {
      if (error instanceof PayloadTooLarge) {
        sendJson(res, 413, { ok: false, error: error.message })
        return
      }
      if (error instanceof BadRequest) {
        failRequest(res, error)
        return
      }
      // 读取失败的内部细节（可能含路径）只进日志，回给手机端统一文案
      console.warn('手机端读取产出失败', error instanceof Error ? error.message : String(error))
      sendJson(res, 404, { ok: false, error: '输出文件不存在或不可读' })
    }
    return
  }
  if (req.method === 'GET' && path === VIDEO_ROUTE) {
    try {
      sendVideo(req, res, handlers, url)
    } catch (error) {
      if (error instanceof BadRequest) {
        failRequest(res, error)
        return
      }
      console.warn('手机端播放视频失败', error instanceof Error ? error.message : String(error))
      sendJson(res, 404, { ok: false, error: '视频不存在或不可读' })
    }
    return
  }
  if (req.method === 'GET' && path === ASSET_ROUTE) {
    try {
      sendAsset(res, handlers, url)
    } catch (error) {
      if (error instanceof PayloadTooLarge) {
        sendJson(res, 413, { ok: false, error: error.message })
        return
      }
      if (error instanceof BadRequest) {
        failRequest(res, error)
        return
      }
      console.warn('手机端读取内嵌图片失败', error instanceof Error ? error.message : String(error))
      sendJson(res, 404, { ok: false, error: '图片不存在或不可读' })
    }
    return
  }
  if (req.method === 'GET' && path === EVENTS_ROUTE) {
    try {
      openEventStream(req, res, supplied)
    } catch (error) {
      failRequest(res, error)
    }
    return
  }
  if (req.method === 'POST' && POST_ROUTES.has(path)) {
    if (!/application\/json/i.test(String(req.headers['content-type'] ?? ''))) {
      sendJson(res, 415, { ok: false, error: '请使用 JSON 正文提交' })
      return
    }
    readBody(req, res, async (body) => {
      const latestCfg = handlers.config()
      const parsed: unknown = body ? JSON.parse(body) : {}
      if (!parsed || typeof parsed !== 'object') throw new BadRequest('请求正文必须是对象')
      const record = parsed as Record<string, unknown>
      if (path === KILL_ROUTE) {
        const id = typeof record.sessionId === 'string' ? record.sessionId.trim() : ''
        // 通知深链可能带 workspaceSessionId，与终端自身 id 不同；统一按三种标识解析后再操作
        const target = id
          ? handlers.sessions().find((s) => s.id === id || s.workspaceSessionId === id || s.nativeSessionId === id)
          : undefined
        if (!target) throw new BadRequest('任务不存在或已结束')
        handlers.kill(target.id)
        return { ok: true }
      }
      if (path === INPUT_ROUTE) {
        const id = typeof record.sessionId === 'string' ? record.sessionId.trim() : ''
        const target = id
          ? handlers.sessions().find((s) => s.id === id || s.workspaceSessionId === id || s.nativeSessionId === id)
          : undefined
        // 只能写进停在输入框或正在执行的终端：启动/投递中写入会污染首条任务，结束的会话没人处理
        const phase = target?.runtime?.phase
        if (!target || target.done === true || (phase !== 'ready' && phase !== 'running')) {
          throw new BadRequest('会话不存在或已结束')
        }
        // 老版页面把回车拼在正文末尾一起发；这里统一剥掉尾部回车，正文交给终端层分成「粘贴 + 回车」两次写
        const data = (typeof record.data === 'string' ? record.data : '').replace(/\r+$/, '')
        if (!data.trim()) throw new BadRequest('没有要发送的内容')
        if (Buffer.byteLength(data, 'utf-8') > MOBILE_INPUT_LIMIT) throw new BadRequest('单条输入过长，请分成几次发送')
        if (!handlers.input(target.id, data)) throw new BadRequest('会话已结束，无法发送')
        return { ok: true }
      }
      if (path === NOTES_ADD_ROUTE) return notesAdd(record, latestCfg, handlers)
      if (path === NOTES_UPDATE_ROUTE) return notesUpdate(record, latestCfg, handlers)
      if (path === NOTES_REMOVE_ROUTE) return notesRemove(record, latestCfg, handlers)
      if (path === WORKDIRS_ADD_ROUTE) return workDirsAdd(record, latestCfg)
      if (path === WORKDIRS_UPDATE_ROUTE) return workDirsUpdate(record, latestCfg)
      if (path === WORKDIRS_REMOVE_ROUTE) return workDirsRemove(record, latestCfg)
      if (path === TEAMS_SAVE_ROUTE) return teamsSave(record, latestCfg)
      if (path === TEAMS_REMOVE_ROUTE) return teamsRemove(record, latestCfg)
      if (path === PROFILES_SAVE_ROUTE) return profilesSave(record, latestCfg)
      if (path === PROFILES_REMOVE_ROUTE) return profilesRemove(record, latestCfg)
      if (path === PROFILES_SET_MAIN_ROUTE) return profilesSetMain(record, latestCfg)
      return launch(record, latestCfg, handlers)
    })
    return
  }
  sendJson(res, 404, { ok: false, error: '接口不存在' })
}

/** /api/state 载荷：会话与便签都裁剪过，只回手机端需要的字段 */
function buildState(cfg: AppConfig, handlers: MobileHandlers): object {
  const sessions = handlers.sessions().map((s) => ({
    id: s.id,
    role: s.role,
    workspaceSessionId: s.workspaceSessionId ?? null,
    nativeSessionId: s.nativeSessionId ?? null,
    cli: s.cli,
    workDir: s.workDir,
    title: displayTitle(s),
    manualName: s.manualName ?? null,
    phase: s.runtime?.phase ?? '',
    done: s.done === true,
    flowRunning: s.flowRunning === true,
    startedAt: s.startedAt,
    lastOutputAt: Number.isFinite(s.lastOutputAt) ? s.lastOutputAt : null
  }))
  const notes = handlers.notes().map((n) => ({
    id: n.id,
    workDir: n.workDir,
    kind: n.kind,
    title: n.title,
    status: n.status,
    createdAt: n.createdAt,
    hasContent: Boolean(n.content)
  }))
  const profiles = cfg.cliConfigs.map((p: CliConfig) => ({
    id: p.id,
    label: p.alias || `${p.cli} - ${p.model || '默认'} - ${p.permissionMode}`,
    alias: p.alias || '',
    cli: p.cli,
    model: p.model ?? '',
    permissionMode: p.permissionMode
  }))
  const profileIds = cfg.cliConfigs.map((p) => p.id)
  const teams = (cfg.teams ?? [])
    .filter((team) => validateTeam(team, { profileIds }).length === 0)
    .map((team) => ({
      id: team.id,
      name: team.name,
      mainProfileId: team.mainProfileId,
      prompt: team.prompt || '',
      members: team.members || []
    }))
  const flows = (cfg.flows ?? []).map((flow) => ({ id: flow.id, name: flow.name }))
  return {
    mainProfileId: cfg.launch?.mainCliId?.trim() || null,
    defaultNotesDir: DEFAULT_NOTES_DIR,
    /** 手机端页头展示用：穿透未运行时为空，前端据此隐藏整条地址栏 */
    tunnelUrl: handlers.tunnelUrl ? handlers.tunnelUrl() : '',
    sessions,
    notes,
    workDirs: cfg.workDirs,
    profiles,
    teams,
    flows,
    cliModels: cfg.cliModels,
    availableClis: adapters.map((a) => ({
      id: a.id,
      label: a.label,
      permissionOptions: a.permissionOptions
    })),
    history: mapHistory(handlers.history())
  }
}

/** 历史精简：手机端只用来渲染列表与筛选，子终端与用量不下发 */
function mapHistory(records: HistoryRecord[]): object[] {
  return records.map((r) => ({
    sessionId: r.sessionId,
    workspaceSessionId: r.workspaceSessionId ?? null,
    cli: r.cli,
    workDir: r.workDir,
    title: r.title ?? '',
    manualName: r.manualName ?? null,
    initialQuery: r.initialQuery ?? '',
    startedAt: r.startedAt,
    endedAt: r.endedAt ?? null,
    profileLabel: r.profileLabel ?? null,
    flowId: r.flowId ?? null,
    teamId: r.teamId ?? null,
    flowTask: r.flowTask ?? null,
    dirMissing: r.dirMissing === true
  }))
}

function sendHistory(res: ServerResponse, handlers: MobileHandlers, url: URL): void {
  const workDir = (url.searchParams.get('workDir') ?? '').trim()
  const rawLimit = url.searchParams.get('limit')
  let limit = DEFAULT_HISTORY_LIMIT
  if (rawLimit !== null && rawLimit !== '') {
    const parsed = Number(rawLimit)
    if (Number.isInteger(parsed) && parsed > 0) limit = Math.min(parsed, MAX_HISTORY_LIMIT)
  }
  let records = handlers.history()
  if (workDir) records = records.filter((item) => sameDir(item.workDir, workDir))
  records = [...records].sort((a, b) => b.startedAt - a.startedAt).slice(0, limit)
  sendJson(res, 200, { ok: true, records: mapHistory(records) })
}

async function handleTranscript(res: ServerResponse, handlers: MobileHandlers, rawId: string): Promise<void> {
  const sessionId = rawId.trim()
  if (!sessionId) throw new BadRequest('缺少会话 id')
  const live = handlers.sessions().find((s) => s.id === sessionId || s.workspaceSessionId === sessionId)
  const record = live ? undefined : handlers.history().find((r) => r.sessionId === sessionId || r.workspaceSessionId === sessionId)
  const source = live ?? record
  if (!source) {
    sendJson(res, 200, { ok: true, entries: [], title: '', cli: '', workDir: '', reason: 'unknown-session' })
    return
  }
  const title = displayTitle(source)
  const cli = source.cli
  const workDir = source.workDir
  const nativeSessionId = source.nativeSessionId ?? ''
  // 纯 shell 会话没有 CLI transcript；codex 早期记录也可能还没补上原生 id
  if (cli === 'shell' || !nativeSessionId) {
    sendJson(res, 200, { ok: true, entries: [], title, cli, workDir, reason: 'no-native-session' })
    return
  }
  const page = await handlers.transcript({
    cli,
    nativeSessionId,
    cwd: workDir,
    shell: source.shell,
    wslDistro: source.wslDistro
  })
  const payload: Record<string, unknown> = { ok: true, entries: page.entries, title, cli, workDir }
  // file-missing / dir-missing 原样透传，前端按不同文案区分
  if (page.reason) payload.reason = page.reason
  sendJson(res, 200, payload)
}

function sendOutputs(res: ServerResponse, handlers: MobileHandlers, url: URL): void {
  const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
  const bundles = handlers.outputs(sessionId || undefined)
  sendJson(res, 200, { ok: true, bundles: bundles.map(cropBundle) })
}

/** 裁剪 artifact：绝不下发本机绝对路径（path），手机端按 id 回来取内容 */
function cropBundle(bundle: OutputBundle): object {
  return {
    id: bundle.id,
    sessionId: bundle.sessionId,
    workDir: bundle.workDir,
    title: bundle.title,
    createdAt: bundle.createdAt,
    source: bundle.source,
    producer: bundle.producer,
    artifacts: bundle.artifacts.map((a) => ({
      id: a.id,
      label: a.label,
      media: a.media,
      bytes: a.bytes,
      mtime: a.mtime
    }))
  }
}

function sendOutput(res: ServerResponse, handlers: MobileHandlers, url: URL): void {
  const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
  const artifactId = (url.searchParams.get('artifactId') ?? '').trim()
  if (!sessionId || !artifactId) throw new BadRequest('缺少会话或产出 id')
  const result = handlers.output(sessionId, artifactId)
  assertImageSize(result.dataUrl)
  sendJson(res, 200, { ok: true, ...result })
}

function sendAsset(res: ServerResponse, handlers: MobileHandlers, url: URL): void {
  const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
  const artifactId = (url.searchParams.get('artifactId') ?? '').trim()
  const rawSrc = url.searchParams.get('src') ?? ''
  if (!sessionId || !artifactId || !rawSrc) throw new BadRequest('缺少会话、产出或图片路径')
  let src = rawSrc
  try {
    src = decodeURIComponent(rawSrc)
  } catch {
    // 非法转义按原样交给 OutputStore 的边界校验兜底
  }
  const result = handlers.readAsset(sessionId, artifactId, src)
  assertImageSize(result.dataUrl)
  sendJson(res, 200, { ok: true, dataUrl: result.dataUrl })
}

/** 单张图片 base64 超过 8MB 直接拒绝，避免撑爆手机内存 */
function assertImageSize(dataUrl?: string): void {
  if (!dataUrl) return
  const comma = dataUrl.indexOf(',')
  const payload = comma >= 0 ? dataUrl.length - comma - 1 : dataUrl.length
  if ((payload * 3) / 4 > MAX_MOBILE_IMAGE_BYTES) throw new PayloadTooLarge('图片过大，请在桌面端查看')
}

function sendVideo(req: IncomingMessage, res: ServerResponse, handlers: MobileHandlers, url: URL): void {
  const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
  const artifactId = (url.searchParams.get('artifactId') ?? '').trim()
  if (!sessionId || !artifactId) throw new BadRequest('缺少会话或产出 id')
  const file = handlers.videoPath(sessionId, artifactId)
  if (!file) {
    sendJson(res, 404, { ok: false, error: '视频不存在' })
    return
  }
  let size: number
  try {
    const stat = statSync(file)
    if (!stat.isFile()) throw new Error('不是文件')
    size = stat.size
  } catch {
    sendJson(res, 404, { ok: false, error: '视频不存在' })
    return
  }
  const headers: Record<string, string | number> = {
    'Content-Type': VIDEO_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    ...corsHeaders()
  }
  const range = typeof req.headers.range === 'string' ? req.headers.range.trim() : ''
  if (!range) {
    res.writeHead(200, { ...headers, 'Content-Length': size })
    pipeFile(req, res, file)
    return
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range)
  if (!match || (match[1] === '' && match[2] === '')) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` })
    res.end()
    return
  }
  let start = match[1] === '' ? size - Number(match[2]) : Number(match[1])
  const end = match[1] === '' ? size - 1 : match[2] === '' ? size - 1 : Number(match[2])
  start = Math.max(0, start)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` })
    res.end()
    return
  }
  const last = Math.min(end, size - 1)
  res.writeHead(206, {
    ...headers,
    'Content-Range': `bytes ${start}-${last}/${size}`,
    'Content-Length': last - start + 1
  })
  pipeFile(req, res, file, start, last)
}

function pipeFile(req: IncomingMessage, res: ServerResponse, file: string, start?: number, end?: number): void {
  const stream = createReadStream(file, start === undefined ? undefined : { start, end })
  stream.on('error', () => {
    try {
      res.destroy()
    } catch {
      // 连接已断开
    }
  })
  stream.pipe(res)
  req.on('close', () => stream.destroy())
}

/** 默认口令守卫：便签与任务发布的路由都不允许任意目录 */
function ensureAllowedDir(dir: string, cfg: AppConfig, message: string): void {
  const key = resolve(dir).toLowerCase()
  const allowed = new Set([...cfg.workDirs, DEFAULT_NOTES_DIR].map((item) => resolve(item).toLowerCase()))
  if (!allowed.has(key)) throw new BadRequest(message)
}

function noteOf(id: string, handlers: MobileHandlers): Note {
  const note = handlers.notes().find((item) => item.id === id)
  if (!note) throw new BadRequest('便签不存在')
  return note
}

function notesAdd(record: Record<string, unknown>, cfg: AppConfig, handlers: MobileHandlers): object {
  const rawDir = typeof record.workDir === 'string' ? record.workDir.trim() : ''
  const workDir = rawDir || DEFAULT_NOTES_DIR
  ensureAllowedDir(workDir, cfg, '工作目录不在配置中')
  const rawKind = typeof record.kind === 'string' ? record.kind : ''
  const kind: NoteKind = NOTE_KINDS.includes(rawKind as NoteKind) ? (rawKind as NoteKind) : 'text'
  const content = typeof record.content === 'string' ? record.content : ''
  const title = typeof record.title === 'string' ? record.title : undefined
  if (kind === 'text' && !content.trim() && !title?.trim()) throw new BadRequest('标题和正文不能都为空')
  let added: Note
  try {
    added = handlers.notesAdd({ workDir, kind, content, title })
  } catch (error) {
    throw new BadRequest(error instanceof Error ? error.message : '便签保存失败')
  }
  return { ok: true, id: added.id }
}

function notesUpdate(record: Record<string, unknown>, cfg: AppConfig, handlers: MobileHandlers): object {
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (!id) throw new BadRequest('缺少便签 id')
  const rawDir = typeof record.workDir === 'string' ? record.workDir.trim() : ''
  if (rawDir) ensureAllowedDir(rawDir, cfg, '工作目录不在配置中')
  const note = noteOf(id, handlers)
  const hasContent = typeof record.content === 'string'
  // 服务端强制：产出备注的正文关联桌面端产物，手机端改正文会写坏桌面数据
  if (hasContent && note.kind !== 'text') throw new BadRequest('非文本便签不能修改正文')
  const status = record.status
  if (status !== undefined && !NOTE_STATUSES.includes(status as NoteStatus)) throw new BadRequest('便签状态无效')
  try {
    handlers.notesUpdate({
      id,
      title: typeof record.title === 'string' ? record.title : undefined,
      content: hasContent ? (record.content as string) : undefined,
      status: status as NoteStatus | undefined
    })
  } catch (error) {
    throw new BadRequest(error instanceof Error ? error.message : '便签保存失败')
  }
  return { ok: true }
}

function notesRemove(record: Record<string, unknown>, cfg: AppConfig, handlers: MobileHandlers): object {
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (!id) throw new BadRequest('缺少便签 id')
  const rawDir = typeof record.workDir === 'string' ? record.workDir.trim() : ''
  if (rawDir) ensureAllowedDir(rawDir, cfg, '工作目录不在配置中')
  handlers.notesRemove(id)
  return { ok: true, done: true }
}

function workDirsAdd(record: Record<string, unknown>, cfg: AppConfig): object {
  const dir = typeof record.dir === 'string' ? record.dir.trim() : ''
  if (!dir) throw new BadRequest('目录路径不能为空')
  if (!isAbsolute(dir)) throw new BadRequest('必须输入本地绝对路径')
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new BadRequest('指定的目录不存在或不是文件夹')
  if (cfg.workDirs.some((d) => resolve(d).toLowerCase() === resolve(dir).toLowerCase())) {
    throw new BadRequest('该工作目录已在清单中')
  }
  const next = { ...cfg, workDirs: [...cfg.workDirs, dir] }
  saveConfig(next)
  return { ok: true, workDirs: next.workDirs }
}

function workDirsUpdate(record: Record<string, unknown>, cfg: AppConfig): object {
  const oldDir = typeof record.oldDir === 'string' ? record.oldDir.trim() : ''
  const newDir = typeof record.newDir === 'string' ? record.newDir.trim() : ''
  if (!oldDir || !newDir) throw new BadRequest('目录路径不能为空')
  if (!isAbsolute(newDir)) throw new BadRequest('新目录必须是本地绝对路径')
  if (!existsSync(newDir) || !statSync(newDir).isDirectory()) throw new BadRequest('指定的新目录不存在或不是文件夹')
  if (resolve(oldDir).toLowerCase() === resolve(newDir).toLowerCase()) {
    return { ok: true, workDirs: cfg.workDirs }
  }
  if (cfg.workDirs.some((d) => resolve(d).toLowerCase() === resolve(newDir).toLowerCase())) {
    throw new BadRequest('新工作目录已在清单中')
  }
  const nextDirs = cfg.workDirs.map((d) => (resolve(d).toLowerCase() === resolve(oldDir).toLowerCase() ? newDir : d))
  let nextLaunch = { ...cfg.launch }
  if (nextLaunch.workDir && resolve(nextLaunch.workDir).toLowerCase() === resolve(oldDir).toLowerCase()) {
    nextLaunch.workDir = newDir
  }
  if (Array.isArray(nextLaunch.workDirs)) {
    nextLaunch.workDirs = nextLaunch.workDirs.map((d) =>
      resolve(d).toLowerCase() === resolve(oldDir).toLowerCase() ? newDir : d
    )
  }
  const nextGroups = (cfg.workDirGroups ?? []).map((g) => ({
    ...g,
    dirs: g.dirs.map((d) => (resolve(d).toLowerCase() === resolve(oldDir).toLowerCase() ? newDir : d))
  }))
  const next = { ...cfg, workDirs: nextDirs, launch: nextLaunch, workDirGroups: nextGroups }
  saveConfig(next)
  return { ok: true, workDirs: next.workDirs }
}

function workDirsRemove(record: Record<string, unknown>, cfg: AppConfig): object {
  const dir = typeof record.dir === 'string' ? record.dir.trim() : ''
  if (!dir) throw new BadRequest('目录路径不能为空')
  if (cfg.workDirs.length <= 1) throw new BadRequest('至少需要保留一个工作目录')
  const nextDirs = cfg.workDirs.filter((d) => resolve(d).toLowerCase() !== resolve(dir).toLowerCase())
  let nextLaunch = { ...cfg.launch }
  if (nextLaunch.workDir && resolve(nextLaunch.workDir).toLowerCase() === resolve(dir).toLowerCase()) {
    nextLaunch.workDir = nextDirs[0] || ''
  }
  if (Array.isArray(nextLaunch.workDirs)) {
    nextLaunch.workDirs = nextLaunch.workDirs.filter((d) => resolve(d).toLowerCase() !== resolve(dir).toLowerCase())
  }
  const nextGroups = (cfg.workDirGroups ?? []).map((g) => ({
    ...g,
    dirs: g.dirs.filter((d) => resolve(d).toLowerCase() !== resolve(dir).toLowerCase())
  }))
  const next = { ...cfg, workDirs: nextDirs, launch: nextLaunch, workDirGroups: nextGroups }
  saveConfig(next)
  return { ok: true, workDirs: next.workDirs }
}

function teamsSave(record: Record<string, unknown>, cfg: AppConfig): object {
  const team = record.team as Partial<CliTeam> | undefined
  if (!team || typeof team !== 'object') throw new BadRequest('团队数据无效')
  const name = typeof team.name === 'string' ? team.name.trim() : ''
  const mainProfileId = typeof team.mainProfileId === 'string' ? team.mainProfileId.trim() : ''
  if (!name) throw new BadRequest('团队名称不能为空')
  if (!mainProfileId) throw new BadRequest('主 CLI 不能为空')

  const id = typeof team.id === 'string' && team.id.trim() ? team.id.trim() : `team-${Date.now()}`
  const members = Array.isArray(team.members) ? team.members : []
  const savedTeam: CliTeam = {
    id,
    name,
    mainProfileId,
    prompt: typeof team.prompt === 'string' ? team.prompt : '',
    members: members
      .filter((m) => m && typeof m === 'object' && typeof m.profileId === 'string')
      .map((m) => ({
        id: typeof m.id === 'string' && m.id.trim() ? m.id.trim() : `member-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        profileId: m.profileId,
        specialties: typeof m.specialties === 'string' ? m.specialties : ''
      })),
    updatedAt: Date.now()
  }

  const profileIds = cfg.cliConfigs.map((p) => p.id)
  const validationErrors = validateTeam(savedTeam, { profileIds })
  if (validationErrors.length > 0) {
    throw new BadRequest(validationErrors.join('；'))
  }

  const existingIdx = (cfg.teams ?? []).findIndex((t) => t.id === id)
  const nextTeams = [...(cfg.teams ?? [])]
  if (existingIdx >= 0) {
    nextTeams[existingIdx] = savedTeam
  } else {
    nextTeams.push(savedTeam)
  }
  const next = { ...cfg, teams: nextTeams }
  saveConfig(next)
  return { ok: true, team: savedTeam }
}

function teamsRemove(record: Record<string, unknown>, cfg: AppConfig): object {
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (!id) throw new BadRequest('团队 ID 不能为空')
  const next = { ...cfg, teams: (cfg.teams ?? []).filter((t) => t.id !== id) }
  saveConfig(next)
  return { ok: true }
}

function profilesSave(record: Record<string, unknown>, cfg: AppConfig): object {
  const profile = record.profile as Partial<CliConfig> | undefined
  if (!profile || typeof profile !== 'object') throw new BadRequest('CLI 档案数据无效')
  const cli = typeof profile.cli === 'string' ? (profile.cli as CliId) : ('' as CliId)
  const targetAdapter = adapters.find((a) => a.id === cli)
  if (!targetAdapter) throw new BadRequest('不支持的 CLI 引擎类型：' + String(profile.cli))

  const alias = typeof profile.alias === 'string' ? profile.alias.trim() : ''
  const model = typeof profile.model === 'string' ? profile.model.trim() : ''

  let permissionMode = typeof profile.permissionMode === 'string' ? profile.permissionMode.trim() : ''
  const allowedPerms = targetAdapter.permissionOptions.map((o) => o.id)
  if (!allowedPerms.includes(permissionMode)) {
    permissionMode = targetAdapter.permissionOptions[0]?.id || 'default'
  }
  const id = typeof profile.id === 'string' && profile.id.trim() ? profile.id.trim() : `profile-${Date.now()}`
  const existing = cfg.cliConfigs.find((p) => p.id === id)
  // 手机端表单没有思考强度 / 上下文长度输入：没带字段时沿用同 CLI 档案的旧值，换了 CLI 就不继承
  const previous = existing && existing.cli === cli ? existing : undefined
  const allowedEfforts = targetAdapter.effortOptions?.map((option) => option.id) ?? []
  const rawEffort = typeof profile.reasoningEffort === 'string' ? profile.reasoningEffort.trim() : undefined
  const reasoningEffort = rawEffort !== undefined
    ? (allowedEfforts.includes(rawEffort) ? rawEffort : undefined)
    : previous?.reasoningEffort
  const rawContext = typeof profile.contextWindow === 'number' ? profile.contextWindow : undefined
  const contextWindow = rawContext !== undefined
    ? (targetAdapter.contextWindow &&
      Number.isSafeInteger(rawContext) &&
      rawContext >= CONTEXT_WINDOW_MIN &&
      rawContext <= CONTEXT_WINDOW_MAX
      ? rawContext
      : undefined)
    : previous?.contextWindow

  const savedProfile: CliConfig = {
    id,
    cli,
    alias,
    model: model || undefined,
    permissionMode,
    reasoningEffort,
    contextWindow
  }

  const existingIdx = cfg.cliConfigs.findIndex((p) => p.id === id)
  const nextConfigs = [...cfg.cliConfigs]
  if (existingIdx >= 0) {
    nextConfigs[existingIdx] = savedProfile
  } else {
    nextConfigs.push(savedProfile)
  }

  let nextLaunch = { ...cfg.launch }
  if (record.setAsMain || !cfg.launch.mainCliId) {
    nextLaunch.mainCliId = id
  }

  const next = { ...cfg, cliConfigs: nextConfigs, launch: nextLaunch }
  saveConfig(next)
  return { ok: true, profile: savedProfile }
}

function profilesRemove(record: Record<string, unknown>, cfg: AppConfig): object {
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (!id) throw new BadRequest('CLI 档案 ID 不能为空')
  if (cfg.cliConfigs.length <= 1) throw new BadRequest('至少需要保留一个 CLI 档案')

  const usingTeam = (cfg.teams ?? []).find(
    (t) => t.mainProfileId === id || (t.members ?? []).some((m) => m.profileId === id)
  )
  if (usingTeam) {
    throw new BadRequest(`该 CLI 档案正在被团队「${usingTeam.name}」使用，无法删除`)
  }

  const nextConfigs = cfg.cliConfigs.filter((p) => p.id !== id)
  let nextLaunch = { ...cfg.launch }
  if (nextLaunch.mainCliId === id) {
    nextLaunch.mainCliId = nextConfigs[0]?.id || ''
  }
  const next = { ...cfg, cliConfigs: nextConfigs, launch: nextLaunch }
  saveConfig(next)
  return { ok: true }
}

function profilesSetMain(record: Record<string, unknown>, cfg: AppConfig): object {
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (!id) throw new BadRequest('CLI 档案 ID 不能为空')
  if (!cfg.cliConfigs.some((p) => p.id === id)) throw new BadRequest('该 CLI 档案不存在')
  const next = { ...cfg, launch: { ...cfg.launch, mainCliId: id } }
  saveConfig(next)
  return { ok: true }
}

/**
 * 手机端发布任务：白名单 → 目标互斥校验 → 档案校验 → 便签选择校验 → 合并提示词 → 拉起会话。
 * 便签合并与桌面同一口径（各条正文合计 8000 截断），手输文本作为「补充说明」追加。
 */
async function launch(record: Record<string, unknown>, cfg: AppConfig, handlers: MobileHandlers): Promise<object> {
  const workDir = typeof record.workDir === 'string' ? record.workDir.trim() : ''
  if (!workDir) throw new BadRequest('请选择工作目录')
  ensureAllowedDir(workDir, cfg, '工作目录不在配置中')

  // 编排优先：同时带 flowId 与 teamId 时忽略团队
  const flowId = typeof record.flowId === 'string' ? record.flowId.trim() : ''
  const teamId = flowId ? '' : typeof record.teamId === 'string' ? record.teamId.trim() : ''
  if (flowId && !(cfg.flows ?? []).some((item) => item.id === flowId)) {
    throw new BadRequest('工作流不存在或已被删除')
  }
  if (teamId) {
    const team = (cfg.teams ?? []).find((item) => item.id === teamId)
    if (!team) throw new BadRequest('CLI 团队不存在或已被删除')
    const errors = validateTeam(team, { profileIds: cfg.cliConfigs.map((item) => item.id) })
    if (errors.length > 0) throw new BadRequest(`团队校验未通过：${errors.join('；')}`)
  }

  const profileId = typeof record.profileId === 'string' ? record.profileId.trim() : ''
  if (!profileId) throw new BadRequest('请选择主 CLI 档案')
  if (!cfg.cliConfigs.some((item) => item.id === profileId)) throw new BadRequest('CLI 档案不在配置中')

  if (record.noteIds !== undefined && !Array.isArray(record.noteIds)) throw new BadRequest('便签选择无效')
  if (Array.isArray(record.noteIds) && record.noteIds.some((item) => typeof item !== 'string')) {
    throw new BadRequest('便签选择无效')
  }
  const noteIds: string[] = Array.isArray(record.noteIds)
    ? record.noteIds.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
    : []
  if (noteIds.length > MAX_NOTE_IDS) throw new BadRequest('便签最多选择 20 条')
  if (new Set(noteIds).size !== noteIds.length) throw new BadRequest('便签选择存在重复')

  const manualText = typeof record.initialPrompt === 'string' ? record.initialPrompt.trim() : ''

  if (record.saveNote === true && manualText) {
    if (noteIds.length >= MAX_NOTE_IDS) throw new BadRequest('便签最多选择 20 条')
    const notesDirRaw = typeof record.notesDir === 'string' ? record.notesDir.trim() : ''
    const notesDir = notesDirRaw || workDir
    ensureAllowedDir(notesDir, cfg, '便签目录不在配置中')
    const saved = handlers.notesAdd({
      workDir: notesDir,
      kind: 'text',
      content: manualText,
      title: firstLine(manualText).slice(0, 40)
    })
    noteIds.push(saved.id)
  }

  const selected = noteIds.map((id) => noteOf(id, handlers))
  const notesPrompt = buildNotesPrompt(selected)
  let prompt = notesPrompt
  if (manualText) prompt = prompt ? `${prompt}\n\n补充说明：${manualText}` : manualText
  if (!prompt) throw new BadRequest('任务正文不能为空')
  if (prompt.length > LAUNCH_PROMPT_LIMIT) throw new BadRequest('任务正文过长，请精简后再发布')

  // 下游 sessionStartHandler 按 workDir 校验便签归属：跨目录便签只进提示词，不挂执行关联
  const bindable = selected.filter((note) => sameDir(note.workDir, workDir)).map((note) => note.id)
  let result: { sessionId: string }
  try {
    result = await handlers.launch({
      workDir,
      profileId,
      initialPrompt: prompt,
      noteIds: bindable.length > 0 ? bindable : undefined,
      flowId: flowId || undefined,
      teamId: teamId || undefined,
      // 原样透传：缺省时才回退请求里的手输文本
      flowTask: typeof record.flowTask === 'string' ? record.flowTask : manualText || undefined
    })
  } catch (error) {
    // 启动链路的失败大多是用户可处置的（CLI 未安装、目录不存在…），把原因交回手机端而不是统一 500
    throw new BadRequest(error instanceof Error ? error.message : '任务启动失败')
  }
  return { ok: true, sessionId: result.sessionId }
}

/** 便签合并文案：与桌面同一条表头，各条正文合计 8000 字截断 */
function buildNotesPrompt(notes: Note[]): string {
  if (notes.length === 0) return ''
  let text = `请执行以下便签中的任务（共 ${notes.length} 条）：`
  let used = 0
  for (const [index, note] of notes.entries()) {
    const prefix = `\n\n【${index + 1}】${noteLabel(note)}\n`
    const body = note.content
    if (used + body.length <= NOTES_PROMPT_LIMIT) {
      text += prefix + body
      used += body.length
      continue
    }
    const room = NOTES_PROMPT_LIMIT - used
    const suffix = '\n…（本条已截断）'
    if (room > suffix.length + 1) text += `${prefix}${body.slice(0, room - suffix.length)}${suffix}`
    break
  }
  return text
}

function noteLabel(note: Note): string {
  const title = note.title?.trim()
  if (title) return title
  const line = firstLine(note.content)
  return line ? line.slice(0, 20) : '便签'
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
}

function displayTitle(source: {
  workDir: string
  manualName?: string
  flowTask?: string
  title?: string
  initialQuery?: string
}): string {
  return taskNameFull(source, dirBase(source.workDir))
}

function dirBase(dir: string): string {
  const parts = dir.split(/[\\/]/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : dir
}

/** 目录判等：去尾部分隔符 + 忽略大小写（与桌面 sameDir 同口径） */
function sameDir(a: string, b: string): boolean {
  const norm = (dir: string): string => dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/* ---------------- SSE ---------------- */

function openEventStream(req: IncomingMessage, res: ServerResponse, token: string): void {
  if (sseClients.size >= MAX_SSE_CLIENTS) {
    sendJson(res, 503, { ok: false, error: '事件连接数已达上限，请稍后重试' })
    return
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...corsHeaders()
  })
  res.flushHeaders()
  res.write('retry: 3000\n\n')

  const client: SseClient = {
    token,
    timer: setInterval(() => heartbeat(res), heartbeatMs)
  }
  client.timer.unref?.()
  sseClients.set(res, client)

  const cleanup = (): void => removeClient(res, false)
  req.on('close', cleanup)
  res.on('close', cleanup)
}

function heartbeat(res: ServerResponse): void {
  const client = sseClients.get(res)
  if (!client) return
  const cfg = currentHandlers?.config()
  // 口令被重置后旧连接立即失效：心跳时重新校验，不通过就断开
  if (!cfg || !validToken(client.token, cfg.mobile.token)) {
    removeClient(res, false)
    return
  }
  try {
    res.write(': ping\n\n')
  } catch {
    removeClient(res, true)
  }
}

function broadcast(payload: { type: MobileEventType }): void {
  if (sseClients.size === 0) return
  const frame = `data: ${JSON.stringify(payload)}\n\n`
  for (const res of [...sseClients.keys()]) {
    try {
      res.write(frame)
    } catch {
      removeClient(res, true)
    }
  }
}

function removeClient(res: ServerResponse, destroy: boolean): void {
  const client = sseClients.get(res)
  if (!client) return
  clearInterval(client.timer)
  sseClients.delete(res)
  try {
    if (destroy) res.destroy()
    else res.end()
  } catch {
    // 连接已由对端关闭
  }
}

/** 服务停止 / 重启时统一断开：server.close() 不会主动结束长连接 */
function closeEventClients(): void {
  for (const res of [...sseClients.keys()]) removeClient(res, false)
  sseClients.clear()
  pendingEvents.clear()
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
}

function validToken(supplied: string, expected: string): boolean {
  if (!expected || !supplied) return false
  const a = Buffer.from(supplied)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function headerToken(req: IncomingMessage): string {
  const raw = req.headers['x-myclis-token']
  return typeof raw === 'string' ? raw : ''
}

/** Host 白名单：回环 + 枚举到的局域网 IP + 用户配置的自定义域名 */
function validHost(req: IncomingMessage, cfg: AppConfig): boolean {
  const host = String(req.headers.host ?? '').toLowerCase().split(':')[0]
  if (!host) return false
  if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') return true
  if (lanAddresses().some((ip) => ip.toLowerCase() === host)) return true
  if (cfg.mobile.host && host === cfg.mobile.host.toLowerCase().split(':')[0]) return true
  return false
}

/**
 * CORS：桌面「手机端」页用 iframe 预览，sandbox 无 allow-same-origin 时 iframe 内是 opaque origin，
 * 其 fetch 属于跨域。口令已在 URL / 自定义头里，放行任意 Origin 并靠 token + Host 白名单兜底。
 */
function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-myclis-token'
  }
}

function sendHtml(res: ServerResponse): void {
  if (res.writableEnded || res.destroyed) return
  // 不返回 X-Frame-Options / frame-ancestors：设置页要用 iframe 预览这个页面
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    ...corsHeaders()
  })
  res.end(MOBILE_PAGE_HTML)
}

function sendJson(res: ServerResponse, code: number, payload: object): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders() })
  res.end(JSON.stringify(payload))
}

function failRequest(res: ServerResponse, error: unknown): void {
  if (error instanceof BadRequest) {
    sendJson(res, 400, { ok: false, error: error.message })
    return
  }
  if (error instanceof PayloadTooLarge) {
    sendJson(res, 413, { ok: false, error: error.message })
    return
  }
  // 错误不吞：日志留诊断，手机端只拿到不泄露路径的统一文案
  console.warn('手机端接口处理失败', error instanceof Error ? error.message : String(error))
  sendJson(res, 500, { ok: false, error: '操作失败，请查看桌面应用日志' })
}

/** 按字节收集后一次性解码，避免跨块多字节 UTF-8 被切成替换符；超限回 413 不直接断连 */
function readBody(
  req: IncomingMessage,
  res: ServerResponse,
  handler: (body: string) => Promise<object>
): void {
  const chunks: Buffer[] = []
  let size = 0
  let failed = false
  req.on('data', (chunk: Buffer) => {
    if (failed) return
    size += chunk.length
    if (size > BODY_LIMIT) {
      failed = true
      req.resume()
      sendJson(res, 413, { ok: false, error: '请求正文过大' })
      return
    }
    chunks.push(chunk)
  })
  req.on('error', () => {
    failed = true
    // 中途断流也必须回响应，不能让请求挂在服务端
    sendJson(res, 400, { ok: false, error: '请求读取失败' })
  })
  req.on('end', () => {
    if (failed) return
    const body = Buffer.concat(chunks).toString('utf8')
    void handler(body)
      .then((result) => sendJson(res, 200, result))
      .catch((error: unknown) => {
        if (error instanceof SyntaxError) {
          sendJson(res, 400, { ok: false, error: '请求正文不是合法 JSON' })
          return
        }
        failRequest(res, error)
      })
  })
}
