import { createServer } from 'http'
import type { IncomingMessage, Server, ServerResponse } from 'http'
import { fromPosix } from '../cli/env'
import { normalizeSessionName } from '../../shared/types'
import type {
  ChildControlEntry,
  FlowBubbleStatus,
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

/** 气泡创建 / 查询的统一返回：CLI 只关心状态与选项 */
export interface FlowBubbleReply {
  id?: string
  status: FlowBubbleStatus
  answerOptionId?: string
  answerLabel?: string
  staleReason?: string
}
export type FlowBubbleCreateHandler = (payload: unknown) => Promise<FlowBubbleReply>
/** wait 返回前必须挂好 waiter 并读到终态；signal 断开时摘除 waiter */
export type FlowBubbleWaitHandler = (
  sessionId: string,
  bubbleId: string,
  timeoutMs: number,
  signal: AbortSignal
) => Promise<FlowBubbleReply>
export type FlowBubbleGetHandler = (sessionId: string, bubbleId: string) => Promise<FlowBubbleReply>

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
  /** 列出记忆条目（可按 scope / kind 过滤） */
  onMemoryEntries?: (workDir: string, scope?: string, kind?: string) => Promise<object>
  /** 新增或编辑单条记忆（带 id 编辑） */
  onMemoryEntry?: (payload: unknown) => Promise<object>
  /** 删除单条记忆 */
  onMemoryEntryDelete?: (payload: unknown) => Promise<object>
  /** 整组替换某个 scope + kind 的条目（CLI 精简回写） */
  onMemoryEntriesReplace?: (payload: unknown) => Promise<object>
  onMemoryPitfall?: (payload: unknown) => Promise<object>
  onMemoryCandidate?: (payload: unknown) => Promise<object>
  onMemoryTask?: (payload: unknown) => Promise<object>
  /** 任务归档精简：列出归档摘要 / 按文件整组回写 */
  onMemoryTasks?: (workDir: string) => Promise<object>
  onMemoryTasksReplace?: (payload: unknown) => Promise<object>
  onMemorySessionStatus?: (payload: unknown) => Promise<object>
  /** AI 自主评价：写入当前项目的评价反馈 */
  onMemoryFeedback?: (payload: unknown) => Promise<object>
  /** 知识库：列表/检索、详情、新建、保存（自动留历史）、标签 */
  onKnowledgeList?: (query: string) => Promise<object>
  onKnowledgeRead?: (name: string) => Promise<object>
  onKnowledgeCreate?: (payload: unknown) => Promise<object>
  onKnowledgeSave?: (payload: unknown) => Promise<object>
  onKnowledgeTags?: () => Promise<object>
  onKnowledgeCreateTag?: (payload: unknown) => Promise<object>
  onKnowledgeSetTags?: (payload: unknown) => Promise<object>
  /** 编排节点上报：只接受当前 running 的总结节点，其余回 kept=false 不报错 */
  onFlowNode?: (payload: unknown) => { ok: boolean; kept?: boolean; dropped?: string }
  /** 编排气泡：创建 / 长轮询 / 一次性查询；归属校验失败抛 HttpError(409) */
  onFlowBubbleCreate?: FlowBubbleCreateHandler
  onFlowBubbleWait?: FlowBubbleWaitHandler
  onFlowBubbleGet?: FlowBubbleGetHandler
}

/** 子任务监督路由：全部是 GET + 路径参数，主 CLI 的 curl 不需要引号与 query 拼接 */
const RUN_ROUTE = /^\/(status|wait|retry)\/([A-Za-z0-9_-]{1,64})$/
/** 输出发布：会话 id 直接放路径里（注入文案是逐字抄的 URL，比 JSON 字段可靠）；不带 id 时回退 */
const PRESENT_ROUTE = /^\/present(?:\/([A-Za-z0-9_-]{1,64}))?$/
/** 会话改名：会话 id 同样放路径里；这里不回退——猜错会话就是把名字写到别的任务上 */
const RENAME_ROUTE = /^\/rename(?:\/([A-Za-z0-9_-]{1,64}))?$/
/** 气泡查询：wait 与 get 共用同一段路径，wait 只多一个毫秒数 */
const BUBBLE_ROUTE = /^\/flow\/bubble\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})(?:\/wait\/(\d{1,9}))?$/
const MAX_TARGETS = 16
const BODY_LIMIT = 256 * 1024
/**
 * 知识库新建/修改提交的是 JSON，正文里的引号/换行/反斜杠会被转义，
 * 最坏膨胀到 6 倍；这里给足余量，正文大小仍由 store 按 content 字节精确校验。
 */
const KNOWLEDGE_BODY_LIMIT = 16 * 1024 * 1024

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
      // 与其它路由共用 readBody（含 UTF-8 分块拼接）；hook 不能因为超限或坏正文阻断工具调用，
      // 所以超限与解析/处理异常一律回 200 空对象，而不是 413/500。
      readBody(
        req,
        res,
        async (body) => {
          let payload: unknown
          try {
            payload = body ? (JSON.parse(body) as unknown) : {}
          } catch {
            return {}
          }
          // 事件名补位：payload 里自己带的那几家照旧，像 agy 这样只在命令行里给事件名的，
          // 事件由上报脚本拼进 URL —— 认不出事件名这条上报就只能丢，等于 hook 白挂。
          const event = url.searchParams.get('event')?.trim() ?? ''
          if (
            event &&
            payload &&
            typeof payload === 'object' &&
            !(payload as Record<string, unknown>).hook_event_name
          ) {
            payload = { ...(payload as Record<string, unknown>), hook_event_name: event }
          }
          try {
            return (await handlers.onHookReport!(payload)) ?? {}
          } catch {
            // 未捕获异常时：仅对靠 URL 参数透传 event 的 Plain 协议（如 agy）在 PreToolUse 上兜底 ask，其余回 {}
            if (event.toLowerCase() === 'pretooluse' && !(payload as Record<string, unknown>)?.tool_use_id) {
              return { decision: 'ask' }
            }
            return {}
          }
        },
        // agy 用 protojson 严格解析 hook 回包：多一个 ok 字段就报 unknown field，
        // 整条裁决被拒 → 自动同意与工具调用都被拦。hook 回包必须原样回传，不能套通用包装。
        { onLimit: () => ({ status: 200, body: {} }), wrapResult: false }
      )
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
    if (url.pathname === '/memory/entries' && req.method === 'GET' && handlers.onMemoryEntries) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      const rawWorkDir = url.searchParams.get('workDir') || ''
      const workDir = rawWorkDir ? localPath(rawWorkDir) : ''
      const scope = url.searchParams.get('scope') || undefined
      const kind = url.searchParams.get('kind') || undefined
      ;(async () => {
        try {
          const result = await handlers.onMemoryEntries!(workDir, scope, kind)
          sendJson(res, 200, result)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: message(error) })
        }
      })()
      return
    }
    if (url.pathname === '/memory/entry' && req.method === 'POST' && handlers.onMemoryEntry) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).workDir === 'string') {
          ;(parsed as Record<string, unknown>).workDir = localPath((parsed as Record<string, unknown>).workDir as string)
        }
        return handlers.onMemoryEntry!(parsed)
      })
      return
    }
    if (url.pathname === '/memory/entry/delete' && req.method === 'POST' && handlers.onMemoryEntryDelete) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).workDir === 'string') {
          ;(parsed as Record<string, unknown>).workDir = localPath((parsed as Record<string, unknown>).workDir as string)
        }
        return handlers.onMemoryEntryDelete!(parsed)
      })
      return
    }
    if (url.pathname === '/memory/entries/replace' && req.method === 'POST' && handlers.onMemoryEntriesReplace) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).workDir === 'string') {
          ;(parsed as Record<string, unknown>).workDir = localPath((parsed as Record<string, unknown>).workDir as string)
        }
        return handlers.onMemoryEntriesReplace!(parsed)
      }, { limit: 16 * 1024 * 1024, label: '精简条目整组正文' })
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
    if (url.pathname === '/memory/tasks' && req.method === 'GET' && handlers.onMemoryTasks) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      const rawWorkDir = url.searchParams.get('workDir') || ''
      const workDir = rawWorkDir ? localPath(rawWorkDir) : ''
      ;(async () => {
        try {
          const result = await handlers.onMemoryTasks!(workDir)
          sendJson(res, 200, result)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: message(error) })
        }
      })()
      return
    }
    if (url.pathname === '/memory/tasks/replace' && req.method === 'POST' && handlers.onMemoryTasksReplace) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).workDir === 'string') {
          ;(parsed as Record<string, unknown>).workDir = localPath((parsed as Record<string, unknown>).workDir as string)
        }
        return handlers.onMemoryTasksReplace!(parsed)
      }, { limit: 16 * 1024 * 1024, label: '任务归档整组正文' })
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
    if (url.pathname === '/flow/bubble' && req.method === 'POST' && handlers.onFlowBubbleCreate) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '编排气泡不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? (JSON.parse(body) as unknown) : {}
        return handlers.onFlowBubbleCreate!(parsed)
      })
      return
    }
    const bubble = req.method === 'GET' ? BUBBLE_ROUTE.exec(url.pathname) : null
    if (bubble && (handlers.onFlowBubbleWait || handlers.onFlowBubbleGet)) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '编排气泡不接受网页请求' })
        return
      }
      const [, sessionId, bubbleId, rawTimeout] = bubble
      if (rawTimeout === undefined) {
        if (!handlers.onFlowBubbleGet) {
          sendJson(res, 405, { ok: false, error: '不支持的气泡查询' })
          return
        }
        void handlers
          .onFlowBubbleGet(sessionId, bubbleId)
          .then((reply) => sendJson(res, 200, { ok: true, ...reply }))
          .catch((error) => sendJson(res, statusOf(error), { ok: false, error: message(error) }))
        return
      }
      if (!handlers.onFlowBubbleWait) {
        sendJson(res, 405, { ok: false, error: '不支持的气泡等待' })
        return
      }
      // 长轮询：客户端断开（curl 被杀、命令超时）时 abort，让引擎把 waiter 摘掉
      const controller = new AbortController()
      res.on('close', () => {
        if (!res.writableEnded) controller.abort()
      })
      void handlers
        .onFlowBubbleWait(sessionId, bubbleId, clampBubbleWait(Number(rawTimeout)), controller.signal)
        .then((reply) => sendJson(res, 200, { ok: true, ...reply }))
        .catch((error) => sendJson(res, statusOf(error), { ok: false, error: message(error) }))
      return
    }
    if (url.pathname === '/memory/feedback' && req.method === 'POST' && handlers.onMemoryFeedback) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '记忆接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).workDir === 'string') {
          ;(parsed as Record<string, unknown>).workDir = localPath((parsed as Record<string, unknown>).workDir as string)
        }
        return handlers.onMemoryFeedback!(parsed)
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
    if (url.pathname === '/knowledge/list' && req.method === 'GET' && handlers.onKnowledgeList) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '知识库接口不接受网页请求' })
        return
      }
      const q = url.searchParams.get('q') || ''
      ;(async () => {
        try {
          const result = await handlers.onKnowledgeList!(q)
          sendJson(res, 200, result)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: message(error) })
        }
      })()
      return
    }
    if (url.pathname === '/knowledge/read' && req.method === 'GET' && handlers.onKnowledgeRead) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '知识库接口不接受网页请求' })
        return
      }
      const name = url.searchParams.get('name') || ''
      ;(async () => {
        try {
          const result = await handlers.onKnowledgeRead!(name)
          sendJson(res, 200, result)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: message(error) })
        }
      })()
      return
    }
    if (url.pathname === '/knowledge/tags' && req.method === 'GET' && handlers.onKnowledgeTags) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '知识库接口不接受网页请求' })
        return
      }
      ;(async () => {
        try {
          const result = await handlers.onKnowledgeTags!()
          sendJson(res, 200, result)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: message(error) })
        }
      })()
      return
    }
    if (url.pathname === '/knowledge/create' && req.method === 'POST' && handlers.onKnowledgeCreate) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '知识库接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        return handlers.onKnowledgeCreate!(parsed)
      }, { limit: KNOWLEDGE_BODY_LIMIT, label: '知识文档正文' })
      return
    }
    if (url.pathname === '/knowledge/save' && req.method === 'POST' && handlers.onKnowledgeSave) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '知识库接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        return handlers.onKnowledgeSave!(parsed)
      }, { limit: KNOWLEDGE_BODY_LIMIT, label: '知识文档正文' })
      return
    }
    if (url.pathname === '/knowledge/tag' && req.method === 'POST' && handlers.onKnowledgeCreateTag) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '知识库接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        return handlers.onKnowledgeCreateTag!(parsed)
      })
      return
    }
    if (url.pathname === '/knowledge/tags/set' && req.method === 'POST' && handlers.onKnowledgeSetTags) {
      if (req.headers.origin || req.headers['sec-fetch-site']) {
        sendJson(res, 403, { ok: false, error: '知识库接口不接受网页请求' })
        return
      }
      readBody(req, res, async (body) => {
        const parsed: unknown = body ? JSON.parse(body) : {}
        return handlers.onKnowledgeSetTags!(parsed)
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

/** 带 HTTP 状态码的业务错误：路由把 status 原样回给 CLI，其余异常统一 500 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

function statusOf(error: unknown): number {
  return error instanceof HttpError ? error.status : 500
}

/** 单次气泡 wait 夹到 [1000, 60000]：调用方 CLI 的工具超时通常只有分钟级 */
function clampBubbleWait(value: number): number {
  if (!Number.isFinite(value)) return 60_000
  return Math.min(60_000, Math.max(1_000, Math.round(value)))
}

function readBody(
  req: IncomingMessage,
  res: ServerResponse,
  handler: (body: string) => Promise<unknown>,
  options: {
    limit?: number
    label?: string
    /** 超限时的自定义响应：hook 等不能被阻断的入口用它回 200 空对象 */
    onLimit?: (message: string) => { status: number; body: object }
    /** false = 回包不套 `{ok:true,...}`（agy 的 protojson 严格解析容不下这个字段） */
    wrapResult?: boolean
  } = {}
): void {
  const limit = options.limit ?? BODY_LIMIT
  const label = options.label ?? '请求正文'
  // 必须按字节收集后一次性解码：每个 chunk 单独 toString 会把跨块的多字节 UTF-8
  // 字符切成替换符 U+FFFD，中文大请求体会静默写坏且 JSON.parse 仍成功。
  const chunks: Buffer[] = []
  let size = 0
  let failed = false
  req.on('data', (chunk: Buffer) => {
    if (failed) return
    size += chunk.length
    // 超限不能直接 destroy：调用方只会看到连接被重置，拿不到「该传多大」的明确报错。
    // 先回 413 再 resume 把剩余数据读完，让连接能正常收尾。
    if (size > limit) {
      failed = true
      req.resume()
      const message = `${label}超过 ${Math.round(limit / 1024)}KB 上限，请先精简后再整组提交`
      const reply = options.onLimit?.(message) ?? { status: 413, body: { ok: false, error: message } }
      sendJson(res, reply.status, reply.body)
      return
    }
    chunks.push(chunk)
  })
  req.on('error', () => {
    failed = true
  })
  req.on('end', () => {
    if (failed) return
    const body = Buffer.concat(chunks).toString('utf8')
    void handler(body)
      .then((result) =>
        sendJson(res, 200, options.wrapResult === false ? ((result as object) ?? {}) : { ok: true, ...(result as object) })
      )
      .catch((error) => {
        // 正文不是合法 JSON 属于调用方错误，回 400 让 CLI 直接改正，而不是 500 触发反复重试
        const status = error instanceof SyntaxError ? 400 : statusOf(error)
        sendJson(res, status, { ok: false, error: message(error) })
      })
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
