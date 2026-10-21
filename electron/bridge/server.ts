import { createServer } from 'http'
import type { IncomingMessage, Server, ServerResponse } from 'http'
import { fromPosix } from '../cli/env'
import { normalizeSessionName } from '../../shared/types'
import type {
  ChildControlEntry,
  PresentRequest,
  RetryResponse,
  RunSnapshot,
  TriggerKind,
  TriggerRequest,
  TriggerResponse,
  TriggerTarget
} from '../../shared/types'

export type TriggerHandler = (kind: TriggerKind, request: TriggerRequest) => Promise<TriggerResponse>
export type PresentHandler = (request: PresentRequest) => Promise<{ bundleId: string; count: number }>
/** runId 无效（不存在或应用已重启）时回 null，由路由翻成 404 */
export type RunStatusHandler = (runId: string) => RunSnapshot | null
export type RunWaitHandler = (runId: string, timeoutMs: number, signal: AbortSignal) => Promise<RunSnapshot | null>
export type RunRetryHandler = (runId: string) => Promise<RetryResponse | null>
/** 改名结果原样回给 CLI：生效后的名称可能已被应用折行、截断 */
export type RenameHandler = (sessionId: string, name: string) => { sessionId: string; name: string }

export interface BridgeHandlers {
  onTrigger: TriggerHandler
  onPresent?: PresentHandler
  onRunStatus: RunStatusHandler
  onRunWait: RunWaitHandler
  onRunRetry: RunRetryHandler
  /** 给当前主会话改名；会话标识无效或不是主会话时抛错，由路由回错误 */
  onRename?: RenameHandler
  onChildren?: (sessionId: string) => ChildControlEntry[]
  onChildResume?: (sessionId: string, termId: string) => Promise<{ termId: string }>
  onChildApproval?: (sessionId: string, termId: string, approvalId: string, option: string) => void
  onSsh?: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  onDatabase?: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  /**
   * CLI 的托管 hook 上报：返回的对象会原样作为 hook 的 stdout 回给 CLI
   * （PreToolUse 靠它回 `permissionDecision`）。返回空对象 = 不干预。
   */
  onHookReport?: (payload: unknown) => Promise<Record<string, unknown> | undefined>
  onComputerScreenshot?: (sessionId?: string, displayId?: string, workDir?: string) => Promise<object>
  onComputerAction?: (request: unknown) => Promise<object>
  onComputerWindows?: () => Promise<object>
  onComputerStatus?: (request: unknown) => Promise<object>
  onMemoryContext?: (workDir: string) => Promise<object>
  onMemorySearch?: (workDir: string, query: string) => Promise<object>
  onMemoryPitfall?: (payload: unknown) => Promise<object>
  onMemoryCandidate?: (payload: unknown) => Promise<object>
  onMemoryTask?: (payload: unknown) => Promise<object>
  onMemorySessionStatus?: (payload: unknown) => Promise<object>
  /** 编排节点上报：只接受当前 running 的总结节点，其余回 kept=false 不报错 */
  onFlowNode?: (payload: unknown) => { ok: boolean; kept?: boolean; dropped?: string }
}

/** 子任务监督路由：全部是 GET + 路径参数，主 CLI 的 curl 不需要引号与 query 拼接 */
const RUN_ROUTE = /^\/(status|wait|retry)\/([A-Za-z0-9_-]{1,64})$/
/** 输出发布：会话 id 直接放路径里（注入文案是逐字抄的 URL，比 JSON 字段可靠）；不带 id 时回退 */
const PRESENT_ROUTE = /^\/present(?:\/([A-Za-z0-9_-]{1,64}))?$/
/** 会话改名：会话 id 同样放路径里；这里不回退——猜错会话就是把名字写到别的任务上 */
const RENAME_ROUTE = /^\/rename(?:\/([A-Za-z0-9_-]{1,64}))?$/
const MAX_TARGETS = 16
const BODY_LIMIT = 256 * 1024

/**
 * 主 CLI 在 WSL 发行版里跑时，提交上来的路径是 `/mnt/d/…`、`/home/…` 形态；
 * 而主进程与落盘判等用的是 Windows（UNC）形态。入站先换算一次，
 * 否则「文件不在工作目录内」会把发行版里的产出全判成非法请求。
 */
function localPath(value: string): string {
  const trimmed = (value ?? '').trim()
  return trimmed.startsWith('/') ? fromPosix(trimmed) : trimmed
}

/**
 * 主 CLI 提交的 targets 属于外部输入，逐条清洗后再交给执行器。
 * 缺字段一律报错而不是丢弃：允许子集下发之后，静默丢弃等于静默不拉起。
 */
function normalizeTargets(raw: unknown): TriggerTarget[] | undefined {
  if (!Array.isArray(raw)) return undefined
  if (raw.length > MAX_TARGETS) throw new Error(`targets 最多 ${MAX_TARGETS} 条`)
  return raw.map((item, i) => {
    if (!item || typeof item !== 'object') throw new Error(`targets 第 ${i + 1} 条不是对象`)
    const record = item as Partial<TriggerTarget>
    const profileId = typeof record.profileId === 'string' ? record.profileId.trim() : ''
    const task = typeof record.task === 'string' ? record.task.trim() : ''
    if (!profileId) throw new Error(`targets 第 ${i + 1} 条缺少 profileId`)
    if (!task) throw new Error(`targets 第 ${i + 1} 条缺少 task 任务指令`)
    const documents = Array.isArray(record.documents)
      ? record.documents.map((p) => (typeof p === 'string' ? localPath(p) : '')).filter((p) => !!p)
      : undefined
    const resumeTermId = typeof record.resumeTermId === 'string' ? record.resumeTermId.trim() : undefined
    if ('resumeTermId' in record && (!resumeTermId || !/^[A-Za-z0-9_-]{1,64}$/.test(resumeTermId))) {
      throw new Error('resumeTermId 必须是历史子 CLI 列表中的终端标识')
    }
    return { profileId, task, documents, resumeTermId }
  })
}

let server: Server | null = null
let port = 0
let starting: Promise<number> | null = null

/**
 * 本地 bridge：仅监听 127.0.0.1。
 * 注入到主 CLI 的 skills 通过 `POST /trigger/{design|write|review|custom|team}` 触发应用拉起子终端，
 * 之后靠 `GET /status|/wait|/retry/{runId}` 盯着这些子任务直到全部出结果。
 */
export function startBridge(handlers: BridgeHandlers): Promise<number> {
  if (starting) return starting
  if (server?.listening) return Promise.resolve(port)
  const pending = doStart(handlers).finally(() => {
    if (starting === pending) starting = null
  })
  starting = pending
  return pending
}

async function doStart(handlers: BridgeHandlers): Promise<number> {
  const current = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if ((url.pathname === '/ssh/v1' || url.pathname.startsWith('/ssh/v1/')) && handlers.onSsh) {
      void handlers.onSsh(req, res).catch(() => {
        sendJson(res, 500, { ok: false, error: { code: 'INTERNAL_ERROR', message: 'SSH 服务暂时不可用' } })
      })
      return
    }
    if ((url.pathname === '/database/v1' || url.pathname.startsWith('/database/v1/')) && handlers.onDatabase) {
      void handlers.onDatabase(req, res).catch(() => {
        sendJson(res, 500, { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Database 服务暂时不可用' } })
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      sendJson(res, 200, { ok: true })
      return
    }
    // 可达性探测：给装 WSL 侧 hooks 之前现测一次（mirrored 网络才通）。纯只读，不碰任何状态。
    if (req.method === 'GET' && url.pathname === '/hooks/ping') {
      sendJson(res, 200, { ok: true })
      return
    }
    const run = req.method === 'GET' ? RUN_ROUTE.exec(url.pathname) : null
    if (run) {
      const action = run[1]
      const runId = run[2]
      if (action === 'wait') {
        // 长轮询：客户端断开（curl 被杀、命令超时）时 abort，别把挂起者留在台账里
        const controller = new AbortController()
        res.on('close', () => {
          if (!res.writableEnded) controller.abort()
        })
        void handlers
          .onRunWait(runId, Number(url.searchParams.get('timeoutMs') ?? ''), controller.signal)
          .then((snap) => replyRun(res, runId, snap))
          .catch((error) => sendJson(res, 500, { ok: false, error: message(error) }))
        return
      }
      void (async () => {
        try {
          const snap =
            action === 'status' ? handlers.onRunStatus(runId) : await handlers.onRunRetry(runId)
          replyRun(res, runId, snap)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: message(error) })
        }
      })()
      return
    }
    const child = /^\/children\/([A-Za-z0-9_-]{1,64})(?:\/([A-Za-z0-9_-]{1,64})\/(resume|approval))?$/.exec(url.pathname)
    if (child) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '子 CLI 控制不接受网页请求' })
        return
      }
      const [, sessionId, termId, action] = child
      if (req.method === 'GET' && !action && handlers.onChildren) {
        try {
          sendJson(res, 200, { ok: true, session: sessionId, children: handlers.onChildren(sessionId) })
        } catch (error) {
          sendJson(res, 400, { ok: false, error: message(error) })
        }
        return
      }
      if (req.method === 'POST' && action === 'resume' && handlers.onChildResume) {
        readBody(req, res, () => handlers.onChildResume!(sessionId, termId))
        return
      }
      if (req.method === 'POST' && action === 'approval' && handlers.onChildApproval) {
        readBody(req, res, async (body) => {
          const parsed: unknown = JSON.parse(body)
          if (!parsed || typeof parsed !== 'object') throw new Error('审批请求必须是对象')
          const { approvalId, option } = parsed as Record<string, unknown>
          if (typeof approvalId !== 'string' || typeof option !== 'string' || !/^[1-9]$/.test(option)) {
            throw new Error('审批请求需要当前 approvalId 和菜单中的 option')
          }
          handlers.onChildApproval!(sessionId, termId, approvalId, option)
          return { submitted: true }
        })
        return
      }
      sendJson(res, 405, { ok: false, error: '不支持的子 CLI 控制请求' })
      return
    }
    const present = req.method === 'POST' ? PRESENT_ROUTE.exec(url.pathname) : null
    if (present && handlers.onPresent) {
      const session = present[1]
      readBody(req, res, async (body) => {
        const parsed = body ? (JSON.parse(body) as Partial<PresentRequest>) : {}
        const files = Array.isArray(parsed.files)
          ? parsed.files.flatMap((item) => {
              if (!item || typeof item !== 'object') return []
              const path = typeof item.path === 'string' ? localPath(item.path) : ''
              if (!path) return []
              return [{ path, label: typeof item.label === 'string' ? item.label.trim() : undefined }]
            }).slice(0, 50)
          : []
        return handlers.onPresent!({
          workDir: localPath(String(parsed.workDir ?? '')),
          session,
          title: typeof parsed.title === 'string' ? parsed.title : undefined,
          files
        })
      })
      return
    }
    const rename = req.method === 'POST' ? RENAME_ROUTE.exec(url.pathname) : null
    if (rename && handlers.onRename) {
      // 改名动的是别的会话也可能被冒充：只接 CLI 自己发的请求
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '会话改名不接受网页请求' })
        return
      }
      const session = rename[1]
      readBody(req, res, async (body) => {
        if (!session) throw new Error('改名必须带上本次启动注入的会话 id：POST /rename/<本会话 id>')
        const parsed: unknown = body ? (JSON.parse(body) as unknown) : {}
        const name = normalizeSessionName((parsed as { name?: unknown } | null)?.name)
        if (!name) throw new Error('改名正文需要非空的 name 字符串字段')
        return handlers.onRename!(session, name)
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/hooks/report' && handlers.onHookReport) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: 'hook 上报不接受网页请求' })
        return
      }
      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk
        if (raw.length > BODY_LIMIT) req.destroy()
      })
      req.on('end', () => {
        let payload: unknown
        try {
          payload = raw ? (JSON.parse(raw) as unknown) : {}
        } catch {
          // 正文坏了也不能让 CLI 卡在 hook 上：回空对象等于「不干预」
          sendJson(res, 200, {})
          return
        }
        // 事件名补位：payload 里自己带的那几家照旧，像 agy 这样只在命令行里给事件名的，
        // 事件由上报脚本拼进 URL —— 认不出事件名这条上报就只能丢，等于 hook 白挂。
        const event = url.searchParams.get('event')?.trim() ?? ''
        if (event && payload && typeof payload === 'object' && !(payload as Record<string, unknown>).hook_event_name) {
          payload = { ...(payload as Record<string, unknown>), hook_event_name: event }
        }
        handlers
          .onHookReport!(payload)
          // 出错同样回 200 空对象：hook 失败绝不能阻断工具调用
          .then((reply) => sendJson(res, 200, reply ?? {}))
          .catch(() => sendJson(res, 200, {}))
      })
      return
    }
    const m = url.pathname.match(/^\/trigger\/(design|write|review|custom|team)$/)
    if (req.method === 'POST' && m) {
      // 自定义命令与团队调度都能让子 CLI 执行任意任务，只接 CLI 自己发的请求
      if ((m[1] === 'custom' || m[1] === 'team') && (req.headers.origin || req.headers['sec-fetch-site'])) {
        sendJson(res, 403, { ok: false, error: '自定义命令与团队调度不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed = body ? (JSON.parse(body) as Partial<TriggerRequest> & { targets?: unknown }) : {}
        const session = typeof parsed.session === 'string' ? parsed.session.trim() : ''
        const request: TriggerRequest = {
          query: String(parsed.query ?? ''),
          workDir: localPath(String(parsed.workDir ?? '')),
          session: session || undefined,
          commandId: typeof parsed.commandId === 'string' ? parsed.commandId.trim() : undefined,
          documentPath: localPath(String(parsed.documentPath ?? '')),
          targets: normalizeTargets(parsed.targets)
        }
        if (!request.workDir.trim()) throw new Error('缺少 workDir')
        if (!request.documentPath.trim()) throw new Error('缺少 documentPath')
        if (m[1] === 'custom' && !request.commandId) throw new Error('自定义命令缺少 commandId')
        if (m[1] === 'custom' && !request.targets?.length) throw new Error('自定义命令必须提供非空 targets 和任务指令')
        // 团队没有固定名册顺序，拉起哪些成员必须由主 CLI 在 targets 里明确指定
        if (m[1] === 'team' && !request.targets?.length) throw new Error('团队调度必须提供非空 targets 和任务指令')
        return handlers.onTrigger(m[1] as TriggerKind, request)
      })
      return
    }
    if (url.pathname === '/computer/screenshot' && req.method === 'GET' && handlers.onComputerScreenshot) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '电脑控制不接受网页请求' })
        return
      }
      const session = url.searchParams.get('session') || url.searchParams.get('sessionId') || undefined
      const displayId = url.searchParams.get('displayId') || undefined
      const rawWorkDir = url.searchParams.get('workDir') || undefined
      const workDir = rawWorkDir ? localPath(rawWorkDir) : undefined
      ;(async () => {
        try {
          const result = await handlers.onComputerScreenshot!(session, displayId, workDir)
          sendJson(res, 200, result)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: message(error) })
        }
      })()
      return
    }
    if (url.pathname === '/computer/action' && req.method === 'POST' && handlers.onComputerAction) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '电脑控制不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        return handlers.onComputerAction!(parsed)
      })
      return
    }
    if (url.pathname === '/computer/windows' && req.method === 'GET' && handlers.onComputerWindows) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '电脑控制不接受网页请求' })
        return
      }
      ;(async () => {
        try {
          const windows = await handlers.onComputerWindows!()
          sendJson(res, 200, { ok: true, windows })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: message(error) })
        }
      })()
      return
    }
    if (url.pathname === '/computer/status' && req.method === 'POST' && handlers.onComputerStatus) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '电脑控制不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        return handlers.onComputerStatus!(parsed)
      })
      return
    }
    if (url.pathname === '/memory/context' && req.method === 'GET' && handlers.onMemoryContext) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      const rawWorkDir = url.searchParams.get('workDir') || ''
      const workDir = rawWorkDir ? localPath(rawWorkDir) : ''
      ;(async () => {
        try {
          const result = await handlers.onMemoryContext!(workDir)
          sendJson(res, 200, result)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: message(error) })
        }
      })()
      return
    }
    if (url.pathname === '/memory/search' && req.method === 'GET' && handlers.onMemorySearch) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      const rawWorkDir = url.searchParams.get('workDir') || ''
      const workDir = rawWorkDir ? localPath(rawWorkDir) : ''
      const q = url.searchParams.get('q') || ''
      ;(async () => {
        try {
          const result = await handlers.onMemorySearch!(workDir, q)
          sendJson(res, 200, result)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: message(error) })
        }
      })()
      return
    }
    if (url.pathname === '/memory/pitfall' && req.method === 'POST' && handlers.onMemoryPitfall) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).workDir === 'string') {
          ;(parsed as Record<string, unknown>).workDir = localPath((parsed as Record<string, unknown>).workDir as string)
        }
        return handlers.onMemoryPitfall!(parsed)
      })
      return
    }
    if (url.pathname === '/memory/candidate' && req.method === 'POST' && handlers.onMemoryCandidate) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).workDir === 'string') {
          ;(parsed as Record<string, unknown>).workDir = localPath((parsed as Record<string, unknown>).workDir as string)
        }
        return handlers.onMemoryCandidate!(parsed)
      })
      return
    }
    if (url.pathname === '/memory/task' && req.method === 'POST' && handlers.onMemoryTask) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).workDir === 'string') {
          ;(parsed as Record<string, unknown>).workDir = localPath((parsed as Record<string, unknown>).workDir as string)
        }
        return handlers.onMemoryTask!(parsed)
      })
      return
    }
    if (url.pathname === '/flow/node' && req.method === 'POST' && handlers.onFlowNode) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '编排上报不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        return handlers.onFlowNode!(parsed)
      })
      return
    }
    if (url.pathname === '/memory/session-status' && req.method === 'POST' && handlers.onMemorySessionStatus) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).workDir === 'string') {
          ;(parsed as Record<string, unknown>).workDir = localPath((parsed as Record<string, unknown>).workDir as string)
        }
        return handlers.onMemorySessionStatus!(parsed)
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  server = current
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        current.off('close', onClose)
        reject(error)
      }
      const onClose = (): void => {
        current.off('error', onError)
        reject(new Error('本机 bridge 已停止启动'))
      }
      current.once('error', onError)
      current.once('close', onClose)
      current.listen(0, '127.0.0.1', () => {
        current.off('error', onError)
        current.off('close', onClose)
        resolve()
      })
    })
    if (server !== current) {
      current.close()
      throw new Error('本机 bridge 已停止启动')
    }
    port = (current.address() as { port: number }).port
    return port
  } catch (error) {
    if (server === current) {
      server = null
      port = 0
    }
    throw error
  }
}

function replyRun(res: ServerResponse, runId: string, snap: RunSnapshot | RetryResponse | null): void {
  if (!snap) {
    sendJson(res, 404, { ok: false, error: `本次 run 不存在或应用已重启，runId 已失效：${runId}` })
    return
  }
  sendJson(res, 200, { ok: true, ...snap })
}

function sendJson(res: ServerResponse, status: number, payload: object): void {
  // 长轮询期间客户端可能已经被杀掉（curl 超时、命令被中断），连接没了就别再写
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readBody(req: IncomingMessage, res: ServerResponse, handler: (body: string) => Promise<unknown>): void {
  let body = ''
  req.on('data', (chunk) => {
    body += chunk
    if (body.length > BODY_LIMIT) req.destroy()
  })
  req.on('end', () => {
    void handler(body)
      .then((result) => sendJson(res, 200, { ok: true, ...(result as object) }))
      .catch((error) => sendJson(res, 500, { ok: false, error: message(error) }))
  })
}

export function bridgePort(): number {
  return port
}

export function stopBridge(): void {
  const current = server
  server = null
  starting = null
  port = 0
  current?.close()
}
