/**
 * CLI 编排引擎：按图串行推进节点、拉起并轮询子任务、等待主 CLI 上报总结。
 * 运行态一律按 workspaceSessionId 落盘（resume 后不变），pty id 只作本次挂载用。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import type {
  ChildTargetStatus,
  FlowBranch,
  FlowBubble,
  FlowBubbleKind,
  FlowBubbleOrigin,
  FlowConfig,
  FlowControlAction,
  FlowEdge,
  FlowEdgeState,
  FlowNode,
  FlowNodeRun,
  FlowNodeTerminal,
  FlowRound,
  FlowRunState,
  SkillDialect
} from '../../shared/types'
import { BUBBLE_HOLD_CAP_MS, BUBBLE_HOLD_TOTAL_CAP_MS } from '../../shared/types'
import {
  docLabelOfTarget,
  flattenOrder,
  hasFixedOutput,
  judgeMaxRuns,
  JUDGE_FAIL_LINE,
  JUDGE_PASS_LINE,
  normalizeDocPath,
  parseJudgeVerdict,
  referencesOf,
  renderFlowDoc,
  renderNodeDoc,
  validateFlow
} from '../../shared/flow'
import type { FlowLoopContext } from '../../shared/flow'
import { buildFlowBubbleProtocol, memoryInjectionEnabled } from '../../shared/skillPrompts'
import type { ReviewRunner } from '../review/runner'
import type { TerminalManager } from '../pty/terminals'
import { invalidateCliResolved } from '../cli/detect'
import { loadConfig } from '../config/store'
import { readPromptContents } from '../prompts/store'
import { resolveGlobalMemoryDir, resolveProjectMemoryDir } from '../memory/paths'
import { workspaceRelativePath } from '../sessions/workspace'
import { HttpError } from '../bridge/server'
import type { FlowBubbleReply } from '../bridge/server'

/** 子任务轮询间隔：runner 自己每 2 秒扫结果文件，引擎只看台账终态 */
const POLL_MS = 3000
/** 判断结果解析不出结论时的重试次数：结果文件可能刚创建、内容还没写完 */
const JUDGE_ANALYZE_RETRIES = 3
/** 总结指令投递失败后的重试间隔与上限（主 CLI 启动期输入框未就绪） */
const SUMMARY_NUDGE_MS = 5000
const SUMMARY_NUDGE_MAX = 12
/** 等待主 CLI 上报总结时的检查间隔与心跳宽限 */
const SUMMARY_CHECK_MS = 10000
const HEARTBEAT_GRACE_MS = 2 * 60 * 1000
/** 嵌套/互指循环的全局护栏：累计回环超过该次数后停住，避免各层上限相乘导致无限派发 */
const MAX_LOOP_ITERATIONS = 200
/**
 * 节点判失败后继续观察台账的时长：runner 会对晚到的结果文件低频复查（约 60 秒），
 * 引擎的观察窗必须比它长，才能把「失败后又写出结果」翻回完成。
 */
const FAILED_WATCH_GRACE_MS = 70_000
/** 气泡自身过期兜底（2 小时）；节点超时通常先到 */
const BUBBLE_EXPIRE_MS = 2 * 60 * 60_000
/** 应答回灌：延迟给 CLI 自己重新发起 wait 留窗口，超时未投出即放弃 */
const BUBBLE_NOTICE_DELAY_MS = 20_000
const BUBBLE_NOTICE_TTL_MS = 120_000
const BUBBLE_NOTICE_MAX_ATTEMPTS = 40
const BUBBLE_MAX_PENDING_PER_NODE = 3
const BUBBLE_MAX_PER_ATTEMPT = 10
const BUBBLE_MAX_TOTAL = 50
const BUBBLE_TEXT_LIMIT = 1000
const BUBBLE_LABEL_LIMIT = 60
/** 每个节点保留的最近轮次（run.json 只存路径，磁盘目录同步裁剪） */
const ROUND_KEEP = 10

/** 一个节点已结算/活跃的等待顺延账本：key = nodeId，跨 attempt 保留 */
interface NodeHoldLedger {
  /** 已结算入账的顺延毫秒 */
  credited: number
  /** 当前活跃持有：key = termId（同一终端上的多个气泡是并集计时，不叠加） */
  holds: Map<
    string,
    {
      refs: number
      since: number
      quotaMs: number
      /** 归属该持有段的气泡 id：结算时按成员精确退 refs，避免重复释放 */
      members: Set<string>
      /** child 侧要同步给 runner 的时扣除 runId；summary 不经过 runner */
      runId?: string
    }
  >
}

/** 应答回灌队列项：无活 waiter 的 confirm 才入队 */
interface BubbleNotice {
  termId: string
  text: string
  dueAt: number
  expiresAt: number
  attempts: number
}

type BubbleWaiter = () => void

/** 气泡创建请求：外部输入，逐字段清洗后再校验 */
export interface FlowBubbleRequest {
  sessionId?: unknown
  nodeId?: unknown
  runId?: unknown
  profileId?: unknown
  kind?: unknown
  text?: unknown
  options?: unknown
}

/** 一个会话的编排运行上下文（内存态；持久化看 run.json） */
interface SessionRuntime {
  state: FlowRunState
  flow: FlowConfig
  mainTermId: string
  /** 从 run.json 恢复的会话：不自动推进，等用户显式继续 */
  resumed: boolean
  advancing: boolean
  /** 本次是启动后新开的流程（用于决定 attach 时是否自动开工） */
  autoStart: boolean
  poll?: NodeJS.Timeout
  nudge?: NodeJS.Timeout
  waitCheck?: NodeJS.Timeout
  nudgeAttempts: number
  /** 总结节点 dispatch 前的长期记忆落盘基线 */
  baseline?: string
  /** 气泡等待超时顺延账本（不落盘）：key = nodeId，child 与 summary 共用 */
  bubbleHolds: Map<string, NodeHoldLedger>
  /** 应答回灌队列（不落盘）：key = bubbleId */
  bubbleNotices: Map<string, BubbleNotice>
  /** 正在投递回灌的终端：同一终端一次只投一条，等回显确认后再放下一条 */
  bubbleNoticeBusy: Set<string>
  /** 气泡 wait 的挂起者：key = bubbleId */
  bubbleWaiters: Map<string, Set<BubbleWaiter>>
  /** 本次会话气泡协议可用的 bridge 与 curl 方言；不可用时不向主/子 CLI 注入 */
  bubbleBridge?: { url: string; dialect: SkillDialect }
  disposed: boolean
}

/** bridge 上报体的清洗结果 */
export interface FlowNodeReport {
  sessionId?: string
  nodeId?: string
  status?: string
  message?: string
  skipped?: boolean
}

export class FlowEngine {
  private byWorkspace = new Map<string, SessionRuntime>()
  /** pty id -> workspaceSessionId（resume 后换新 pty，映射同步更新） */
  private byTerm = new Map<string, string>()

  constructor(
    private terminals: TerminalManager,
    private runner: ReviewRunner,
    private emit: (state: FlowRunState) => void
  ) {}

  /**
   * 会话启动/恢复时准备编排现场：写快照、流程说明与初始运行态。
   * 必须在 ensureSessionWorkspace 之后、终端创建之前调用。
   */
  prepareSession(input: {
    workspaceSessionId: string
    workDir: string
    flow: FlowConfig
    isResume: boolean
    /** 用户下发的流程任务正文：只交给节点子 CLI，主 CLI 只做调度不执行 */
    inputPrompt?: string
    /** 启动时选中的其余项目目录：写进 input.md，让每个节点子 CLI 都知道它们在哪 */
    extraWorkDirs?: string[]
    /** 气泡协议的 bridge 与 curl 方言；WSL 探测不通时不传，节点照常执行 */
    bubbleBridge?: { url: string; dialect: SkillDialect }
  }): FlowRunState {
    const dir = this.flowDir(input.workDir, input.workspaceSessionId)
    mkdirSync(dir, { recursive: true })
    // 重新开始编排才清历史轮次与气泡正文文件；恢复会话保留，便于排查
    if (!input.isResume) {
      rmSync(join(dir, 'rounds'), { recursive: true, force: true })
      this.clearBubbleFiles(dir)
    }
    // 恢复时以会话自己的快照为准：用户后来改编排不能改变正在恢复的这轮流程
    const snapshotPath = join(dir, 'snapshot.json')
    let flow = input.flow
    if (input.isResume && existsSync(snapshotPath)) {
      try {
        flow = JSON.parse(readFileSync(snapshotPath, 'utf-8')) as FlowConfig
      } catch (error) {
        console.error('读取编排快照失败，回落到当前配置', error)
      }
    }
    writeFileSync(snapshotPath, JSON.stringify(flow, null, 2), 'utf-8')
    writeFileSync(join(dir, 'flow.md'), renderFlowDoc(flow), 'utf-8')
    // 新流程才写任务输入；恢复会话沿用当时的输入文档，不能被再次启动覆盖
    if (!input.isResume && (input.inputPrompt?.trim() || (input.extraWorkDirs?.length ?? 0) > 0)) {
      writeFileSync(
        join(dir, 'input.md'),
        this.renderInputDoc(input.inputPrompt ?? '', input.workDir, input.extraWorkDirs ?? []),
        'utf-8'
      )
    }

    let state: FlowRunState | null = null
    if (input.isResume) {
      try {
        const raw = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf-8')) as FlowRunState
        if (raw && raw.flowId === flow.id && raw.nodes) state = raw
      } catch {
        // 没有旧运行态：按首次启动处理
      }
    }
    const resumed = !!state
    if (!state) {
      state = this.createState(flow, input.workDir, input.workspaceSessionId, '')
    } else {
      // 上次没收尾的节点（应用/Session 已断）降级为失败，等用户点「继续」重新拉起
      let stale = false
      for (const node of Object.values(state.nodes)) {
        if (node.status !== 'running') continue
        node.status = 'failed'
        node.error = '会话重启前未完成，请重试该节点'
        node.endedAt = Date.now()
        stale = true
      }
      if (stale) state.interrupted = true
      state.workDir = input.workDir
      // 上次运行的气泡已经不可能再被应答：恢复现场一律置 stale，账本从零开始
      for (const bubble of state.bubbles ?? []) {
        if (bubble.status !== 'pending') continue
        bubble.status = 'stale'
        bubble.staleReason = 'session-closed'
        bubble.answeredAt = bubble.answeredAt ?? Date.now()
      }
    }
    // 快照是画布视图的唯一依据：恢复会话时即便当前配置里的图被改过，也要按开工时的图展示
    state.flow = flow
    // 旧版 run.json 没有边状态：按已完成节点的结果重建，避免恢复后分支永远等不到结果
    if (!state.edgeStates) state.edgeStates = this.deriveEdgeStates(flow, state)
    const runtime: SessionRuntime = {
      state,
      flow,
      mainTermId: '',
      resumed,
      advancing: false,
      // 有进展的恢复会话不自动推进；全新流程或从未开工的流程直接开跑
      autoStart: !resumed || !Object.values(state.nodes).some((node) => node.status !== 'idle'),
      nudgeAttempts: 0,
      bubbleHolds: new Map(),
      bubbleNotices: new Map(),
      bubbleNoticeBusy: new Set(),
      bubbleWaiters: new Map(),
      bubbleBridge: input.bubbleBridge,
      disposed: false
    }
    this.byWorkspace.set(input.workspaceSessionId, runtime)
    this.persist(runtime)
    return state
  }

  /** 终端建好后挂上本次 pty；新流程自动开工，恢复流程等用户继续 */
  attach(workspaceSessionId: string, termId: string): void {
    const runtime = this.byWorkspace.get(workspaceSessionId)
    if (!runtime || runtime.disposed) return
    runtime.mainTermId = termId
    runtime.state.sessionId = termId
    this.byTerm.set(termId, workspaceSessionId)
    this.persist(runtime)
    this.emitState(runtime)
    if (runtime.state.finishedAt || runtime.autoStart === false) return
    if (runtime.state.interrupted) return
    void this.advance(workspaceSessionId)
  }

  /** 主终端退出：停掉所有等待，把在跑节点收成失败，保留现场供 resume 后继续 */
  detach(termId: string): void {
    const ws = this.byTerm.get(termId)
    if (!ws) return
    this.byTerm.delete(termId)
    const runtime = this.byWorkspace.get(ws)
    if (!runtime) return
    this.clearTimers(runtime)
    this.staleBubbles(runtime, 'session-closed')
    const current = runtime.state.currentNodeId ? runtime.state.nodes[runtime.state.currentNodeId] : undefined
    if (current && (current.status === 'running' || current.status === 'awaiting_user')) {
      current.status = 'failed'
      current.error = '主会话已结束，请恢复会话后重试该节点'
      current.endedAt = Date.now()
    }
    if (runtime.state.finishedAt) return
    runtime.state.interrupted = true
    runtime.resumed = true
    runtime.autoStart = false
    this.persist(runtime)
    this.emitState(runtime)
  }

  /** 主终端没起来：丢掉尚未挂载的运行上下文，避免残留状态被界面查到 */
  discard(workspaceSessionId: string): void {
    const runtime = this.byWorkspace.get(workspaceSessionId)
    if (!runtime) return
    this.clearTimers(runtime)
    runtime.disposed = true
    if (runtime.mainTermId) this.byTerm.delete(runtime.mainTermId)
    this.byWorkspace.delete(workspaceSessionId)
  }

  /** 界面按 pty id 查询；非编排会话返回 null */
  get(sessionId: string): FlowRunState | null {
    const runtime = this.resolve(sessionId)
    return runtime ? this.withHolds(runtime) : null
  }

  /** 内存里已经没有运行上下文的历史会话：直接读会话目录里的 run.json 回放 */
  getArchived(workDir: string, workspaceSessionId: string): FlowRunState | null {
    const root = workDir.trim()
    const workspace = workspaceSessionId.trim()
    if (!root || !workspace) return null
    try {
      const dir = this.flowDir(root, workspace)
      const state = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf-8')) as FlowRunState
      if (!state || !state.flowId || !state.nodes || !state.order) return null
      // 旧运行态可能缺定位字段：补齐后才能按同一个会话目录打开产出
      state.workDir = state.workDir || root
      state.workspaceSessionId = state.workspaceSessionId || workspace
      // 归档只回放：pending 气泡不可能再被应答，改成 stale 并保留原因（只改内存副本，不回写磁盘）
      for (const bubble of state.bubbles ?? []) {
        if (bubble.status !== 'pending') continue
        bubble.status = 'stale'
        bubble.staleReason = 'session-closed'
        bubble.answeredAt = bubble.answeredAt ?? Date.now()
      }
      // 运行上下文已经不在内存里，却还有节点停在 running/awaiting_user：上次运行没有正常收尾。
      // 保留原始状态不伪造完成，只给界面一个「别当实时」的标记。
      state.stale = !state.finishedAt && Object.values(state.nodes).some(
        (node) => node.status === 'running' || node.status === 'awaiting_user'
      )
      if (!state.flow && existsSync(join(dir, 'snapshot.json'))) {
        try {
          state.flow = JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf-8')) as FlowConfig
        } catch {
          // 快照损坏时让界面按 order 摆一条兜底链，仍可查看运行记录
        }
      }
      // 归档只回放：没有可操作的运行上下文，界面不能按实时渲染
      return { ...state, bubbleHoldActive: [], live: false }
    } catch {
      return null
    }
  }

  /**
   * 会话列表装饰用：这张编排图还有节点在推进。
   * 只认 running —— awaiting_user 在等人，不在干活，不能让它继续转圈。
   */
  isActive(sessionId: string): boolean {
    const runtime = this.resolve(sessionId)
    if (!runtime || runtime.disposed || runtime.state.finishedAt) return false
    return Object.values(runtime.state.nodes).some((node) => node.status === 'running')
  }

  /**
   * 把当前编排收成中断态：停掉轮询并作废在跑的子任务，当前节点落为失败。
   * 不杀子终端 —— 现场留给用户排查或重开；是否补发中断键由调用方决定。
   */
  private interruptRuntime(runtime: SessionRuntime): void {
    runtime.state.interrupted = true
    this.clearTimers(runtime)
    this.staleBubbles(runtime, 'interrupted')
    const current = this.currentNode(runtime)
    if (!current) return
    if (current.runId) this.runner.abort(current.runId)
    if (current.status === 'running' || current.status === 'awaiting_user') {
      current.status = 'failed'
      current.error = '已中断；已拉起的子终端仍在运行，可在终端面板查看或重开'
      current.endedAt = Date.now()
    }
  }

  /**
   * 用户在编排主终端里按 Esc / Ctrl+C：中断键已经由终端送进 CLI，引擎只负责同步收尾，
   * 不能再补发一发 Ctrl+C。子终端的中断归 runner 处理，不会走到这里。
   */
  userInterrupted(termId: string): void {
    const runtime = this.resolve(termId)
    if (!runtime || runtime.disposed || runtime.mainTermId !== termId) return
    if (runtime.state.finishedAt || runtime.state.interrupted) return
    this.interruptRuntime(runtime)
    this.persist(runtime)
    this.emitState(runtime)
  }

  /** 界面控制：中断 / 继续 / 跳过 / 重试 / 标记完成 */
  control(sessionId: string, action: FlowControlAction): FlowRunState | null {
    const runtime = this.resolve(sessionId)
    if (!runtime) return null
    const current = this.currentNode(runtime)
    switch (action) {
      case 'interrupt': {
        this.interruptRuntime(runtime)
        // 画布上的中断按钮：主 CLI 自己不会收到 ESC，需要终端补发
        this.terminals.interrupt(runtime.mainTermId)
        break
      }
      case 'resume': {
        runtime.state.interrupted = false
        if (!current) {
          this.clearTimers(runtime)
          void this.advance(workspaceSessionIdOf(runtime))
        } else if (current.status === 'awaiting_user') {
          current.status = 'done'
          current.message = '用户已确认'
          current.endedAt = Date.now()
          const node = this.currentFlowNode(runtime)
          if (node) this.settleOutgoing(runtime, node)
          this.persist(runtime)
          this.emitState(runtime)
          void this.advance(workspaceSessionIdOf(runtime))
        } else if (current.status === 'failed') {
          this.redispatch(runtime, current)
        } else if (current.status === 'idle') {
          // 旧运行态或调度停滞后当前节点可能停在 idle：显式再推进一次，
          // 让 advance 要么重新派发，要么走 markStalled 暴露可恢复的失败态
          this.clearTimers(runtime)
          void this.advance(workspaceSessionIdOf(runtime))
        } else if (current.status === 'done' || current.status === 'skipped') {
          // 恰好停在「当前节点已结算、下一个节点还没派发」的缝隙（应用被直接关闭时常见）：
          // 再走一次 advance，避免恢复后点「继续」没有任何反馈
          this.clearTimers(runtime)
          void this.advance(workspaceSessionIdOf(runtime))
        }
        break
      }
      case 'retry': {
        if (current?.status === 'failed') {
          runtime.state.interrupted = false
          this.redispatch(runtime, current)
        }
        break
      }
      case 'skip': {
        if (current) {
          if (current.runId) this.runner.abort(current.runId)
          this.clearTimers(runtime)
          this.staleBubbles(runtime, 'node-ended', current.nodeId)
          current.status = 'skipped'
          current.skippedBy = 'user'
          current.endedAt = Date.now()
          const node = this.currentFlowNode(runtime)
          if (node?.kind === 'judge') {
            // 跳过判断按「通过」继续，避免用户想放行时反而走进不通过回环
            current.judgeVerdict = 'pass'
            current.message = '用户跳过（按通过处理）'
            this.clearLoopFeedbacks(runtime, node.id)
            this.settleOutgoing(runtime, node, 'pass')
          } else {
            current.message = '用户跳过'
            if (node) this.settleOutgoing(runtime, node)
          }
          runtime.state.interrupted = false
          this.persist(runtime)
          this.emitState(runtime)
          void this.advance(workspaceSessionIdOf(runtime))
        }
        break
      }
      case 'complete': {
        const node = this.currentFlowNode(runtime)
        if (current && node?.kind === 'summary' && current.status === 'running') {
          this.clearTimers(runtime)
          current.status = 'done'
          current.message = '用户手动标记完成'
          current.endedAt = Date.now()
          this.staleBubbles(runtime, 'node-ended', current.nodeId)
          this.settleOutgoing(runtime, node)
          this.persist(runtime)
          this.emitState(runtime)
          void this.advance(workspaceSessionIdOf(runtime))
        }
        break
      }
    }
    this.persist(runtime)
    this.emitState(runtime)
    return this.withHolds(runtime)
  }

  /**
   * 运行期修改 CLI 节点的执行档案：目标数量与顺序保持不变（不允许增删），
   * 只替换每个目标的 profileId。改完立即同步运行快照、flow.md 与 run.json，
   * 之后的重试会按新档案拉起子终端。正在执行的节点不允许改，避免现场与画布不一致。
   */
  updateNodeTargets(sessionId: string, nodeId: string, profileIds: string[]): FlowRunState {
    const runtime = this.resolve(sessionId)
    if (!runtime) throw new Error('编排会话不存在或已结束')
    const node = runtime.flow.nodes.find((item) => item.id === nodeId)
    if (!node) throw new Error('节点不存在或不属于本次编排快照')
    if (node.kind !== 'cli') throw new Error('只有 CLI 执行节点可以修改执行 CLI')
    const targets = node.cli?.targets ?? []
    if (profileIds.length !== targets.length) throw new Error('不能增加或删除执行目标，只能替换每个目标使用的 CLI')
    if (profileIds.some((id) => !id.trim())) throw new Error('执行 CLI 不能为空')
    const cfg = loadConfig()
    const seen = new Set<string>()
    for (const id of profileIds) {
      if (!cfg.cliConfigs.some((profile) => profile.id === id)) throw new Error(`CLI 档案已不存在：${id}`)
      if (seen.has(id)) throw new Error('同一个节点不能重复选择同一个 CLI 档案')
      seen.add(id)
    }
    const run = runtime.state.nodes[nodeId]
    if (run && (run.status === 'running' || run.status === 'awaiting_user')) {
      throw new Error('节点正在执行，请等它结束或先中断再修改执行 CLI')
    }
    const nextFlow: FlowConfig = {
      ...runtime.flow,
      updatedAt: Date.now(),
      nodes: runtime.flow.nodes.map((item) => item.id === nodeId && item.cli
        ? {
            ...item,
            cli: {
              ...item.cli,
              targets: item.cli.targets.map((target, index) => ({ ...target, profileId: profileIds[index] }))
            }
          }
        : item)
    }
    const errors = validateFlow(nextFlow, { cliIds: cfg.cliConfigs.map((profile) => profile.id) })
    if (errors.length > 0) throw new Error(`修改未通过校验：${errors.join('；')}`)
    const dir = this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId)
    try {
      writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(nextFlow, null, 2), 'utf-8')
      writeFileSync(join(dir, 'flow.md'), renderFlowDoc(nextFlow), 'utf-8')
    } catch (error) {
      throw new Error('保存编排快照失败：' + this.message(error))
    }
    runtime.flow = nextFlow
    runtime.state.flow = nextFlow
    this.persist(runtime)
    this.emitState(runtime)
    return this.withHolds(runtime)
  }

  /**
   * 主 CLI 的总结节点上报（POST /flow/node）。
   * 只有「当前 running 且类型是 summary」的节点能改状态；其余一律丢弃，不让任意节点被外部标完成。
   */
  report(payload: FlowNodeReport): { ok: boolean; kept?: boolean; dropped?: string } {
    const runtime = this.resolve(String(payload.sessionId ?? ''))
    if (!runtime) return { ok: true, kept: false, dropped: 'unknown-session' }
    const nodeId = String(payload.nodeId ?? '')
    const node = runtime.state.nodes[nodeId]
    const flowNode = runtime.flow.nodes.find((item) => item.id === nodeId)
    if (!node || node.status !== 'running' || flowNode?.kind !== 'summary') {
      console.warn('[flow] 丢弃节点上报：不是当前运行的总结节点', { sessionId: payload.sessionId, nodeId })
      return { ok: true, kept: false, dropped: 'node-not-running-summary' }
    }
    const status = payload.status ?? 'done'
    if (status !== 'done' && status !== 'failed') {
      console.warn('[flow] 丢弃节点上报：未知状态', { sessionId: payload.sessionId, nodeId, status })
      return { ok: true, kept: false, dropped: 'unknown-status' }
    }
    this.clearTimers(runtime)
    const skipped = payload.skipped === true
    if (skipped) {
      node.status = 'done'
      node.message = payload.message?.trim() || '主 CLI 报告无可归档内容'
    } else if (status === 'failed') {
      node.status = 'failed'
      node.error = payload.message?.trim() || '主 CLI 报告总结失败'
    } else {
      // done 必须同时看到记忆侧真有落盘，否则偷懒的 CLI 也能把节点打勾
      const after = this.memoryBaseline(runtime.state.workDir)
      if (runtime.baseline && after === runtime.baseline) {
        node.status = 'failed'
        node.error = '未检测到归档写入：主 CLI 报告完成，但 PITFALLS 与任务索引都没有变化'
      } else {
        node.status = 'done'
        node.message = payload.message?.trim() || '总结已归档'
      }
    }
    node.endedAt = Date.now()
    // 总结节点也是「一轮」：不记录会让右栏显示「共 N 轮」却没有任何轮次明细
    const statusFile = join(this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId), 'status.json')
    this.appendRound(runtime, node, {
      attempt: node.attempts ?? 1,
      at: Date.now(),
      files: [],
      autoFiles: node.status === 'done' && existsSync(statusFile) ? [statusFile] : [],
      ...(node.error ? { error: node.error } : {})
    })
    if (node.status === 'done' && flowNode) this.settleOutgoing(runtime, flowNode)
    this.staleBubbles(runtime, 'node-ended', nodeId)
    this.persist(runtime)
    this.emitState(runtime)
    if (node.status === 'done') void this.advance(workspaceSessionIdOf(runtime))
    return { ok: true, kept: true }
  }

  private createState(flow: FlowConfig, workDir: string, workspaceSessionId: string, sessionId: string): FlowRunState {
    const nodes: Record<string, FlowNodeRun> = {}
    for (const node of flow.nodes) nodes[node.id] = { nodeId: node.id, status: 'idle' }
    return {
      flowId: flow.id,
      flowName: flow.name,
      workDir,
      workspaceSessionId,
      sessionId,
      flow,
      order: flattenOrder(flow),
      nodes,
      edgeStates: {},
      startedAt: Date.now()
    }
  }

  /** 串行推进：找到「空闲且全部前驱已完成」的节点执行；start/end 自动跳过 */
  private async advance(workspaceSessionId: string): Promise<void> {
    const runtime = this.byWorkspace.get(workspaceSessionId)
    if (!runtime || runtime.disposed || runtime.advancing) return
    runtime.advancing = true
    try {
      while (true) {
        if (runtime.state.finishedAt || runtime.state.interrupted) return
        // 上一步落定的分支可能让下游节点整条都走不到：先级联标记为跳过
        this.cascadeClosed(runtime)
        const node = this.nextEligible(runtime)
        if (!node) {
          this.finishIfComplete(runtime)
          return
        }
        runtime.state.currentNodeId = node.id
        const run = runtime.state.nodes[node.id]
        if (node.kind === 'start') {
          run.status = 'done'
          run.startedAt = Date.now()
          run.endedAt = Date.now()
          this.settleOutgoing(runtime, node)
          this.persist(runtime)
          this.emitState(runtime)
          continue
        }
        if (node.kind === 'end') {
          run.status = 'done'
          run.startedAt = Date.now()
          run.endedAt = Date.now()
          runtime.state.finishedAt = Date.now()
          runtime.state.currentNodeId = node.id
          this.persist(runtime)
          this.emitState(runtime)
          return
        }
        if (node.kind === 'confirm') {
          run.status = 'awaiting_user'
          run.startedAt = Date.now()
          run.message = node.confirm?.question ?? ''
          this.persist(runtime)
          this.emitState(runtime)
          return
        }
        if (node.kind === 'cli') {
          await this.dispatchCli(runtime, node, run)
          return
        }
        if (node.kind === 'judge') {
          await this.dispatchJudge(runtime, node, run)
          return
        }
        if (node.kind === 'summary') {
          await this.dispatchSummary(runtime, node, run)
          return
        }
        return
      }
    } finally {
      runtime.advancing = false
    }
  }

  /**
   * 顺序扫描：按 DFS 展平顺序，取第一个「前向入边都已落定、且至少一条被选中」的空闲节点。
   * 多入边的汇合点仍然等所有前向分支都有结果；
   * 判断节点的「不通过」回边只在回环重跑时才有状态，首轮不能拿它当阻塞前驱，
   * 否则回边目标会一直等一条永远不会出现的入边，整条流程在第一步就判停滞。
   * 但普通失败分支（不通过出口不回本判断节点）是前向路由，必须参与汇合判定：
   * 漏掉它会让「失败支路直达汇合点」的合法拓扑被误判成流程停滞。
   */
  private nextEligible(runtime: SessionRuntime): FlowNode | null {
    const states = this.edgeStates(runtime)
    for (const id of runtime.state.order) {
      const run = runtime.state.nodes[id]
      if (!run || run.status !== 'idle') continue
      const node = runtime.flow.nodes.find((item) => item.id === id)
      if (!node) continue
      const incoming = runtime.flow.edges.filter((edge) => edge.to === id)
      if (incoming.length === 0) return node
      // 只排除真正的回环回边：非回环 fail 边是普通分支，照常等待判断节点落定
      const forward = incoming.filter((edge) => edge.branch !== 'fail' || !this.isLoopBackEdge(runtime, edge))
      // 只有回环 fail 入边的节点过不了可达性校验，保留全量判定兜底
      const blocking = forward.length > 0 ? forward : incoming
      const values = blocking.map((edge) => states[edge.id])
      if (values.some((state) => state === undefined)) continue
      if (!values.some((state) => state === 'taken')) continue
      return node
    }
    return null
  }

  /**
   * 判断这条 fail 边是不是回环回边：从它的目标出发，只沿非 fail 边能否走回它的起点。
   * 不能复用 collectReachable —— 它沿所有边遍历，经过另一条 fail 边时会把普通失败分支误判成回环。
   */
  private isLoopBackEdge(runtime: SessionRuntime, edge: FlowEdge): boolean {
    const seen = new Set<string>()
    const stack = [edge.to]
    while (stack.length > 0) {
      const id = stack.pop() as string
      if (id === edge.from) return true
      if (seen.has(id)) continue
      seen.add(id)
      for (const next of runtime.flow.edges) {
        if (next.from === id && next.branch !== 'fail') stack.push(next.to)
      }
    }
    return false
  }

  private edgeStates(runtime: SessionRuntime): Record<string, FlowEdgeState> {
    if (!runtime.state.edgeStates) runtime.state.edgeStates = {}
    return runtime.state.edgeStates
  }

  /**
   * 节点完成后落定它的全部出边：判断节点按裁决只走一支，其它节点所有出边都算走通。
   * 走通一条分支时，之前因「所有入边都被关闭」而自动跳过的下游节点会重新复活。
   */
  private settleOutgoing(runtime: SessionRuntime, node: FlowNode, verdict?: FlowBranch): void {
    const expected = verdict ?? 'pass'
    for (const edge of runtime.flow.edges) {
      if (edge.from !== node.id) continue
      const next: FlowEdgeState =
        node.kind === 'judge' ? (edge.branch === expected ? 'taken' : 'closed') : 'taken'
      const states = this.edgeStates(runtime)
      const previous = states[edge.id]
      states[edge.id] = next
      if (next === 'taken' && previous !== 'taken') this.reopenBranchSkipped(runtime, edge.to)
    }
    this.cascadeClosed(runtime)
  }

  /** 被判断分支关闭的节点：自身及其下游一起复活，等源节点重新执行后再决定新的边状态 */
  private reopenBranchSkipped(runtime: SessionRuntime, nodeId: string): void {
    const run = runtime.state.nodes[nodeId]
    if (!run || run.status !== 'skipped' || run.skippedBy !== 'branch') return
    run.status = 'idle'
    run.skippedBy = undefined
    run.message = undefined
    run.error = undefined
    run.startedAt = undefined
    run.endedAt = undefined
    const states = this.edgeStates(runtime)
    for (const edge of runtime.flow.edges) {
      if (edge.from !== nodeId) continue
      if (states[edge.id] === 'closed') {
        delete states[edge.id]
        this.reopenBranchSkipped(runtime, edge.to)
      }
    }
  }

  /** 所有入边都已关闭的 idle 节点自动跳过；跳过节点的出边一并关闭，级联到整条死路 */
  private cascadeClosed(runtime: SessionRuntime): void {
    const states = this.edgeStates(runtime)
    let changed = true
    while (changed) {
      changed = false
      for (const node of runtime.flow.nodes) {
        const run = runtime.state.nodes[node.id]
        if (!run || run.status !== 'idle') continue
        const incoming = runtime.flow.edges.filter((edge) => edge.to === node.id)
        if (incoming.length === 0) continue
        const values = incoming.map((edge) => states[edge.id])
        if (values.some((state) => state === undefined)) continue
        if (values.some((state) => state === 'taken')) continue
        run.status = 'skipped'
        run.skippedBy = 'branch'
        run.message = '判断分支未选中，自动跳过'
        run.startedAt = Date.now()
        run.endedAt = Date.now()
        for (const edge of runtime.flow.edges) {
          if (edge.from === node.id) states[edge.id] = 'closed'
        }
        changed = true
      }
    }
  }

  /** 旧版运行态恢复：按已完成节点的结果重建边状态，避免恢复后分支节点永远没有出边判定 */
  private deriveEdgeStates(flow: FlowConfig, state: FlowRunState): Record<string, FlowEdgeState> {
    const states: Record<string, FlowEdgeState> = {}
    for (const edge of flow.edges) {
      const run = state.nodes[edge.from]
      const node = flow.nodes.find((item) => item.id === edge.from)
      if (!run || !node) continue
      if (run.status !== 'done' && run.status !== 'skipped') continue
      if (run.skippedBy === 'branch') {
        states[edge.id] = 'closed'
        continue
      }
      if (node.kind === 'judge') {
        const verdict = run.judgeVerdict ?? 'pass'
        states[edge.id] = edge.branch === verdict ? 'taken' : 'closed'
      } else {
        states[edge.id] = 'taken'
      }
    }
    return states
  }

  private finishIfComplete(runtime: SessionRuntime): void {
    const remaining = Object.values(runtime.state.nodes).some(
      (node) => node.status !== 'done' && node.status !== 'skipped'
    )
    if (!remaining) {
      runtime.state.finishedAt = Date.now()
      this.staleBubbles(runtime, 'session-closed')
      this.persist(runtime)
      this.emitState(runtime)
      return
    }
    // 还有节点在跑 / 等用户处理：正常驻足，等回调再次推进
    const waiting = Object.values(runtime.state.nodes).some(
      (node) => node.status === 'running' || node.status === 'awaiting_user' || node.status === 'failed'
    )
    if (!waiting) {
      // 既没有可推进节点，也没有在跑或失败节点，但仍有 idle 节点：判为调度停滞，
      // 必须暴露成可操作的失败态，不能让界面看起来正常却永远停住。
      this.markStalled(runtime)
      return
    }
    this.persist(runtime)
    this.emitState(runtime)
  }

  /** 停滞兜底：挑一个空闲的执行节点标成失败，借用现有的「重试 / 跳过」入口恢复 */
  private markStalled(runtime: SessionRuntime): void {
    const idleRuns = runtime.state.order
      .map((id) => runtime.state.nodes[id])
      .filter((run): run is FlowNodeRun => !!run && run.status === 'idle')
    if (idleRuns.length === 0) {
      this.persist(runtime)
      this.emitState(runtime)
      return
    }
    const actionable = idleRuns.find((run) => {
      const kind = runtime.flow.nodes.find((node) => node.id === run.nodeId)?.kind
      return kind === 'cli' || kind === 'judge' || kind === 'confirm' || kind === 'summary'
    })
    const target = actionable ?? idleRuns[0]
    const titles = idleRuns.map((run) => runtime.flow.nodes.find((node) => node.id === run.nodeId)?.title ?? run.nodeId)
    target.status = 'failed'
    target.error = `流程停滞：没有可以推进的节点（${titles.join('、')} 的前驱连线都还没有结果）。可点「重试」重新执行该节点，或点「跳过」放行。`
    target.endedAt = Date.now()
    runtime.state.currentNodeId = target.nodeId
    this.staleBubbles(runtime, 'node-ended', target.nodeId)
    this.persist(runtime)
    this.emitState(runtime)
  }

  /**
   * 把编排节点引用的提示词全文拼进任务文本。
   * 配置里只存文件名，这里在派发前读取并内联，子 CLI 不需要再打开文件；
   * 任一份缺失都会抛错，让节点带着可读原因失败，而不是带着残缺提示词开工。
   * 判断节点必须用 prepend：它的「结论最后一行」协议要保持在任务最末，
   * 否则引用正文里的输出格式要求会覆盖掉判断协议。
   */
  private async inlinePromptRefs(
    task: string,
    refs: string[] | undefined,
    placement: 'append' | 'prepend' = 'append'
  ): Promise<string> {
    if (!refs || refs.length === 0) return task
    const loaded = await readPromptContents(refs)
    const sections = loaded.map(({ name, content }) => {
      const body = content.trim() || '（这份知识目前为空）'
      return '## 引用知识：' + name + '\n\n' + body
    })
    const block = [
      '---',
      '',
      '以下提示词由 MyClis 按引用自动加载，全文已内联，无需再读取文件：',
      '',
      sections.join('\n\n')
    ].join('\n')
    if (placement === 'prepend') {
      return [block, '', '---', '', task.trim()].join('\n')
    }
    return [task.trim(), '', block].join('\n')
  }

  /** CLI 执行节点：按只读开关落到 review / write，并为每个目标并行拉起子终端 */
  private async dispatchCli(runtime: SessionRuntime, node: FlowNode, run: FlowNodeRun): Promise<void> {
    const targets = node.cli?.targets ?? []
    const seq = this.stepNumber(runtime, node.id)
    const attempt = (run.attempts ?? 0) + 1
    run.attempts = attempt
    const runId = randomUUID()
    run.runId = runId
    const failEarly = (message: string): void => {
      run.status = 'failed'
      run.error = message
      run.endedAt = Date.now()
      this.appendRound(runtime, run, { attempt, at: Date.now(), files: [], autoFiles: [], error: message })
      this.persist(runtime)
      this.emitState(runtime)
    }
    const docPath = join(this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId), `node-${seq}.md`)
    const loop = this.loopContextOf(run)
    try {
      writeFileSync(docPath, renderNodeDoc(runtime.flow, node, seq, loop), 'utf-8')
    } catch (error) {
      failEarly('写节点任务文档失败：' + this.message(error))
      return
    }
    run.status = 'running'
    run.startedAt = Date.now()
    run.message = `正在拉起 ${targets.length} 个 CLI`
    run.error = undefined
    this.persist(runtime)
    this.emitState(runtime)
    // 引用前序产出：被引用节点必须已完成且结果文件还在，否则宁可让本节点失败也不让子 CLI 空读
    const refs = this.referenceDocs(runtime, node)
    if (refs.error) {
      failEarly(refs.error)
      return
    }
    const kind = node.cli?.readOnly ? 'review' : 'write'
    // 用户下发的流程任务只通过这份输入文档交给子 CLI；主 CLI 的启动提示已被剥离
    const inputDoc = join(this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId), 'input.md')
    const inputs = existsSync(inputDoc) ? [inputDoc] : []
    try {
      // 引用的提示词在这里一次性读入并内联；缺失会直接抛错，走下面的失败分支
      const preparedTargets = await Promise.all(
        targets.map(async (target) => {
          const task = await this.inlinePromptRefs(target.prompt, target.promptRefs)
          return {
            profileId: target.profileId,
            task: this.withBubbleContext(task, runtime, node, run, target.profileId),
            documents: [docPath, ...inputs, ...refs.docs, ...this.loopFeedbackDocs(run)]
          }
        })
      )
      const response = await this.runner.run(kind, {
        query: `MyClis 编排第 ${seq} 步：${node.title}`,
        workDir: runtime.state.workDir,
        session: runtime.mainTermId,
        documentPath: docPath,
        targets: preparedTargets,
        silent: true
      }, { runId })
      run.terminals = this.terminalsOf(response.tasks)
      run.message = response.nextAction === 'approve' ? '有子任务等待审批' : '子任务执行中'
      this.persist(runtime)
      this.emitState(runtime)
      this.pollCli(runtime, node, run)
    } catch (error) {
      failEarly('拉起子任务失败：' + this.message(error))
    }
  }

  /** 编排上下文 + 气泡协议：bridge 不可用（WSL 探测失败）时整段不追加，节点照常执行 */
  private withBubbleContext(
    task: string,
    runtime: SessionRuntime,
    node: FlowNode,
    run: FlowNodeRun,
    profileId: string
  ): string {
    const bridge = runtime.bubbleBridge
    if (!bridge || !run.runId) return task
    const sessionId = runtime.state.sessionId || runtime.mainTermId
    const sessionDir = workspaceRelativePath(runtime.state.workspaceSessionId).replace(/\\/g, '/')
    const protocol = buildFlowBubbleProtocol(bridge.url, sessionId, sessionDir, bridge.dialect, profileId)
    const context = [
      `编排上下文：sessionId=${sessionId} nodeId=${node.id} runId=${run.runId} profileId=${profileId} bridgeUrl=${bridge.url}`,
      `气泡协议：${protocol}`
    ].join('\n')
    return [task.trim(), '', context].join('\n')
  }

  /**
   * 判断节点：拉起单个只读 CLI，要求它在结果文件里输出 JUDGE_RESULT: PASS / FAIL。
   * 通过走 pass 边；不通过且未达次数上限时沿 fail 边回到前面的节点，形成测试-修复循环。
   */
  private async dispatchJudge(runtime: SessionRuntime, node: FlowNode, run: FlowNodeRun): Promise<void> {
    const judge = node.judge
    const seq = this.stepNumber(runtime, node.id)
    const attempt = (run.attempts ?? 0) + 1
    run.attempts = attempt
    const runId = randomUUID()
    run.runId = runId
    const failEarly = (message: string): void => {
      run.status = 'failed'
      run.error = message
      run.endedAt = Date.now()
      this.appendRound(runtime, run, { attempt, at: Date.now(), files: [], autoFiles: [], error: message })
      this.persist(runtime)
      this.emitState(runtime)
    }
    const docPath = join(this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId), `node-${seq}.md`)
    const loop = this.loopContextOf(run)
    try {
      writeFileSync(docPath, renderNodeDoc(runtime.flow, node, seq, loop), 'utf-8')
    } catch (error) {
      failEarly('写判断任务文档失败：' + this.message(error))
      return
    }
    if (!judge?.profileId?.trim()) {
      failEarly('判断节点没有选择判断 CLI')
      return
    }
    const refs = this.referenceDocs(runtime, node)
    if (refs.error) {
      failEarly(refs.error)
      return
    }
    const inputDoc = join(this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId), 'input.md')
    const inputs = existsSync(inputDoc) ? [inputDoc] : []
    const judgeAttempt = (run.judgeRuns ?? 0) + 1
    const maxRuns = judgeMaxRuns(judge)
    run.judgeRuns = judgeAttempt
    run.judgeVerdict = undefined
    run.status = 'running'
    run.startedAt = Date.now()
    run.endedAt = undefined
    run.error = undefined
    run.resultFiles = undefined
    run.autoResultFiles = undefined
    run.resultFilesByTarget = undefined
    run.message = `第 ${judgeAttempt} / ${maxRuns} 次判断`
    this.persist(runtime)
    this.emitState(runtime)
    try {
      const response = await this.runner.run('review', {
        query: `MyClis 编排第 ${seq} 步（判断）：${node.title}`,
        workDir: runtime.state.workDir,
        session: runtime.mainTermId,
        documentPath: docPath,
        targets: [
          {
            profileId: judge.profileId,
            task: this.withBubbleContext(
              await this.inlinePromptRefs(
                this.judgeTask(judge.prompt, judgeAttempt, maxRuns, Boolean(loop)),
                judge.promptRefs,
                'prepend'
              ),
              runtime,
              node,
              run,
              judge.profileId
            ),
            documents: [docPath, ...inputs, ...refs.docs, ...this.loopFeedbackDocs(run)]
          }
        ],
        silent: true
      }, { runId })
      run.terminals = this.terminalsOf(response.tasks)
      run.message = response.nextAction === 'approve' ? '判断 CLI 等待审批' : `第 ${judgeAttempt} 次判断执行中`
      this.persist(runtime)
      this.emitState(runtime)
      this.pollJudge(runtime, node, run)
    } catch (error) {
      failEarly('拉起判断 CLI 失败：' + this.message(error))
    }
  }

  private judgeTask(prompt: string, attempt: number, maxRuns: number, hasFeedback: boolean): string {
    return [
      prompt.trim(),
      '',
      `这是第 ${attempt} / ${maxRuns} 次判断。请只做判断，不要修改任何文件。`,
      hasFeedback ? '上一轮判断结论已随任务附上，请先核对上一轮不通过的问题是否已经修复。' : '',
      `完成检查后，把结论作为结果文件的最后一行：通过写 ${JUDGE_PASS_LINE}，不通过写 ${JUDGE_FAIL_LINE}。`,
      '这一行必须单独成行，不要添加其它前后缀，也不要在结论之后再写别的内容。',
      '不通过时必须说明问题原因、需要回到哪一步修复以及修复建议。'
    ]
      .filter(Boolean)
      .join('\n')
  }

  /** 回环重跑时把「上一轮判断结论」作为额外文档下发给本节点 */
  private loopContextOf(run: FlowNodeRun): FlowLoopContext | undefined {
    const feedback = run.loopFeedback
    if (!feedback) return undefined
    return { attempt: feedback.attempt, judgeTitle: feedback.judgeTitle, docPath: feedback.file }
  }

  private loopFeedbackDocs(run: FlowNodeRun): string[] {
    const file = run.loopFeedback?.file
    return file && existsSync(file) ? [file] : []
  }

  /** 轮询判断 CLI；结果落盘后解析结论，再决定通过、回环或停止 */
  private pollJudge(runtime: SessionRuntime, node: FlowNode, run: FlowNodeRun): void {
    if (runtime.poll) clearInterval(runtime.poll)
    const polledRunId = run.runId
    /** runner 以「结果文件存在」判完成，文件可能是半截的：解析不出结论时多读几次再失败 */
    let analyzeAttempts = 0
    // 与 pollCli 相同：失败后留一个观察窗，等 runner 把晚到的判断结果翻回完成
    let failedAt: number | undefined
    runtime.poll = setInterval(() => {
      if (runtime.disposed || !run.runId || run.runId !== polledRunId) {
        this.stopPoll(runtime)
        return
      }
      if (run.status !== 'running' && failedAt === undefined) {
        this.stopPoll(runtime)
        return
      }
      this.maintainBubbles(runtime)
      const snap = this.runner.status(polledRunId)
      if (!snap) {
        this.stopPoll(runtime)
        run.status = 'failed'
        run.error = '判断子任务台账已失效，请重试该节点'
        run.endedAt = Date.now()
        this.appendRound(runtime, run, {
          attempt: run.attempts ?? 1,
          at: Date.now(),
          files: [],
          autoFiles: [],
          error: run.error
        })
        this.staleBubbles(runtime, 'node-ended', node.id)
        this.persist(runtime)
        this.emitState(runtime)
        return
      }
      const nextTerminals = this.terminalsOf(snap.targets)
      if (nextTerminals.length > 0) run.terminals = nextTerminals
      const awaiting = snap.targets.filter((target) => target.state === 'waiting-approval').length
      runtime.state.awaitingApproval = awaiting
      if (snap.nextAction === 'analyze') {
        runtime.state.awaitingApproval = 0
        const files: string[] = []
        for (const target of snap.targets) {
          if (target.resultFile && !files.includes(target.resultFile)) files.push(target.resultFile)
        }
        run.resultFiles = []
        run.autoResultFiles = files
        run.resultFilesByTarget = {}
        const resultFile = files[files.length - 1]
        let verdict: FlowBranch | null = null
        let rawText = ''
        if (resultFile && existsSync(resultFile)) {
          try {
            rawText = readFileSync(resultFile, 'utf-8')
            verdict = parseJudgeVerdict(rawText)
          } catch {
            verdict = null
          }
        }
        if (!verdict) {
          analyzeAttempts += 1
          if (analyzeAttempts < JUDGE_ANALYZE_RETRIES) {
            run.message = '判断已结束，等待结果文件写完…'
            this.emitState(runtime)
            return
          }
          this.stopPoll(runtime)
          run.status = 'failed'
          const tail = this.tailLines(rawText, 3)
          run.error =
            `判断结果里没有找到 ${JUDGE_PASS_LINE} 或 ${JUDGE_FAIL_LINE}（结论必须是结果文件的最后一行）` +
            (tail ? `；实际末行：${tail}` : '；结果文件为空或没有写出来') +
            '。请检查判断提示词与 CLI 输出。'
          run.endedAt = Date.now()
          this.appendRound(runtime, run, {
            attempt: run.attempts ?? 1,
            at: Date.now(),
            files: [],
            autoFiles: files,
            error: run.error
          })
          this.staleBubbles(runtime, 'node-ended', node.id)
          this.persist(runtime)
          this.emitState(runtime)
          return
        }
        this.stopPoll(runtime)
        run.judgeVerdict = verdict
        // 晚到翻回时要把上一轮的失败说明一起清掉，界面不能同时显示「完成」和错误
        run.error = undefined
        this.appendRound(runtime, run, {
          attempt: run.attempts ?? 1,
          at: Date.now(),
          files: [],
          autoFiles: files
        })
        this.finishJudge(runtime, node, run, verdict)
        return
      }
      if (snap.nextAction === 'retry' || snap.nextAction === 'report-failure') {
        if (failedAt === undefined) {
          failedAt = Date.now()
          const reasons = snap.targets
            .filter((target) => target.state === 'failed')
            .map((target) => `${target.label}：${target.error ?? '未写出结果文件'}`)
          run.status = 'failed'
          run.error = reasons.join('；') || '判断子任务失败'
          run.endedAt = Date.now()
          this.appendRound(runtime, run, {
            attempt: run.attempts ?? 1,
            at: Date.now(),
            files: [],
            autoFiles: [],
            error: run.error
          })
          this.staleBubbles(runtime, 'node-ended', node.id)
          this.persist(runtime)
          this.emitState(runtime)
        } else if (Date.now() - failedAt >= FAILED_WATCH_GRACE_MS) {
          // 晚到窗口结束仍没产物：停止空转观察，保持失败态等用户处理
          this.stopPoll(runtime)
        }
        return
      }
      if (snap.nextAction === 'stop') {
        this.stopPoll(runtime)
        run.status = 'failed'
        run.error = '判断子任务已随主会话结束'
        run.endedAt = Date.now()
        this.appendRound(runtime, run, {
          attempt: run.attempts ?? 1,
          at: Date.now(),
          files: [],
          autoFiles: [],
          error: run.error
        })
        this.staleBubbles(runtime, 'node-ended', node.id)
        this.persist(runtime)
        this.emitState(runtime)
        return
      }
      run.message = awaiting > 0 ? `${awaiting} 个判断子任务等待审批` : `第 ${run.judgeRuns} 次判断执行中`
      this.emitState(runtime)
    }, POLL_MS)
    runtime.poll.unref?.()
  }

  /** 结果文件末尾若干非空行：无结论时附在错误里，便于排查子 CLI 实际写了什么 */
  private tailLines(text: string, limit: number): string {
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-limit)
    return lines.join(' | ').slice(0, 400)
  }

  /** 判断结论落定：通过结束节点；不通过按「是否回环」与次数上限决定回环、走失败分支或停在失败态 */
  private finishJudge(runtime: SessionRuntime, node: FlowNode, run: FlowNodeRun, verdict: FlowBranch): void {
    const maxRuns = judgeMaxRuns(node.judge)
    const attempt = run.attempts ?? 1
    const files = run.autoResultFiles ?? []
    const finishRound = (patch: Partial<FlowRound>): void => {
      this.appendRound(runtime, run, {
        attempt,
        at: Date.now(),
        files: [],
        autoFiles: files,
        verdict,
        ...patch
      })
    }
    if (verdict === 'pass') {
      this.clearLoopFeedbacks(runtime, node.id)
      run.status = 'done'
      run.message = `第 ${run.judgeRuns} 次判断通过`
      run.endedAt = Date.now()
      finishRound({})
      this.settleOutgoing(runtime, node, 'pass')
      this.staleBubbles(runtime, 'node-ended', node.id)
      this.persist(runtime)
      this.emitState(runtime)
      void this.advance(runtime.state.workspaceSessionId)
      return
    }
    const failEdge = runtime.flow.edges.find((edge) => edge.from === node.id && edge.branch === 'fail')
    if (!failEdge) {
      run.status = 'failed'
      run.error = '判断不通过，但没有可用的「不通过」出口'
      run.endedAt = Date.now()
      finishRound({ error: run.error })
      this.staleBubbles(runtime, 'node-ended', node.id)
      this.persist(runtime)
      this.emitState(runtime)
      return
    }
    const forward = this.collectReachable(runtime, failEdge.to, false)
    if (!forward.has(node.id)) {
      // 不通过出口没有回到本判断节点：只是普通分支路由，不受执行次数上限约束
      this.clearLoopFeedbacks(runtime, node.id)
      run.status = 'done'
      run.message = `第 ${run.judgeRuns} 次判断不通过，走不通过分支`
      run.endedAt = Date.now()
      finishRound({})
      this.settleOutgoing(runtime, node, 'fail')
      this.staleBubbles(runtime, 'node-ended', node.id)
      this.persist(runtime)
      this.emitState(runtime)
      void this.advance(runtime.state.workspaceSessionId)
      return
    }
    if ((run.judgeRuns ?? 0) >= maxRuns) {
      run.status = 'failed'
      run.error = `判断不通过，且已达到执行次数上限（${maxRuns} 次），流程停在这里。可点「重试」重新计数继续循环，或点「跳过」按通过继续。`
      run.endedAt = Date.now()
      finishRound({ error: run.error })
      this.staleBubbles(runtime, 'node-ended', node.id)
      this.persist(runtime)
      this.emitState(runtime)
      return
    }
    const nextIterations = (runtime.state.loopIterations ?? 0) + 1
    if (nextIterations > MAX_LOOP_ITERATIONS) {
      run.status = 'failed'
      run.error = `嵌套回环累计超过 ${MAX_LOOP_ITERATIONS} 次，已停止继续派发。请检查各判断节点的次数上限与回边配置，修复后可点「重试」。`
      run.endedAt = Date.now()
      finishRound({ error: run.error })
      this.staleBubbles(runtime, 'node-ended', node.id)
      this.persist(runtime)
      this.emitState(runtime)
      return
    }
    runtime.state.loopIterations = nextIterations
    const feedbackFile = [...files].pop()
    // 回环重跑前这一轮已经结束：先把本节点的气泡置失效，再重置环内节点
    finishRound({})
    this.staleBubbles(runtime, 'node-ended', node.id)
    this.resetLoop(runtime, node, failEdge, feedbackFile)
    // resetLoop 会清掉环内节点的全部出边状态（含刚走过的这条 fail 回边）；
    // 必须显式把回边落定为 taken，否则入口节点永远等不到这条入边，整条编排会静默停住。
    this.edgeStates(runtime)[failEdge.id] = 'taken'
    const target = runtime.flow.nodes.find((item) => item.id === failEdge.to)
    run.message = `第 ${run.judgeRuns} 次判断不通过，已回到「${target?.title ?? failEdge.to}」重试`
    this.persist(runtime)
    this.emitState(runtime)
    void this.advance(runtime.state.workspaceSessionId)
  }

  /** 某个判断节点结束循环（通过 / 走普通失败分支 / 用户跳过）后，清掉它留下的修复上下文 */
  private clearLoopFeedbacks(runtime: SessionRuntime, judgeNodeId: string): void {
    for (const run of Object.values(runtime.state.nodes)) {
      if (run.loopFeedback?.judgeNodeId === judgeNodeId) run.loopFeedback = undefined
    }
  }

  /**
   * 回环重置：把「不通过出口可达、且能重新走回判断节点」的节点全部退回 idle，
   * 清掉这些节点的出边判定；环上所有判断节点都保留各自计数，避免外层迭代洗掉内层预算。
   * 上一轮判断的结果文件会写进被重跑节点的 loopFeedback，第二轮起能读到具体问题。
   */
  private resetLoop(
    runtime: SessionRuntime,
    judgeNode: FlowNode,
    failEdge: FlowEdge,
    feedbackFile?: string
  ): void {
    const forward = this.collectReachable(runtime, failEdge.to, false)
    const backward = this.collectReachable(runtime, judgeNode.id, true)
    const states = this.edgeStates(runtime)
    const attempt = runtime.state.nodes[judgeNode.id]?.judgeRuns ?? 0
    const resetIds = new Set<string>()
    for (const id of forward) {
      if (!backward.has(id)) continue
      const run = runtime.state.nodes[id]
      if (!run) continue
      resetIds.add(id)
      const flowNode = runtime.flow.nodes.find((item) => item.id === id)
      // 上一轮拉起的子任务已作废：终止它的结果轮询，避免旧终端在台账里长期失联
      if (run.runId) this.runner.abort(run.runId)
      this.resetNodeRun(run, flowNode?.kind === 'judge')
      if (feedbackFile && (flowNode?.kind === 'cli' || flowNode?.kind === 'judge')) {
        run.loopFeedback = {
          judgeNodeId: judgeNode.id,
          judgeTitle: judgeNode.title,
          file: feedbackFile,
          attempt
        }
      }
      for (const edge of runtime.flow.edges) {
        if (edge.from === id) delete states[edge.id]
      }
    }
    if (resetIds.size > 0) this.staleBubbles(runtime, 'node-ended', resetIds)
  }

  /** 从起点沿出边（或入边）收集可达节点；带 seen 守卫，回边不会死循环 */
  private collectReachable(runtime: SessionRuntime, startId: string, reverse: boolean): Set<string> {
    const seen = new Set<string>()
    const stack = [startId]
    while (stack.length > 0) {
      const id = stack.pop() as string
      if (seen.has(id)) continue
      seen.add(id)
      for (const edge of runtime.flow.edges) {
        if (reverse ? edge.to === id : edge.from === id) stack.push(reverse ? edge.from : edge.to)
      }
    }
    return seen
  }

  private resetNodeRun(run: FlowNodeRun, keepJudgeRuns = false): void {
    run.status = 'idle'
    run.startedAt = undefined
    run.endedAt = undefined
    run.message = undefined
    run.error = undefined
    run.runId = undefined
    run.terminals = undefined
    run.resultFiles = undefined
    run.autoResultFiles = undefined
    run.resultFilesByTarget = undefined
    run.skippedBy = undefined
    run.judgeVerdict = undefined
    run.loopFeedback = undefined
    if (!keepJudgeRuns) run.judgeRuns = undefined
  }

  /** 轮询子任务台账直到全部出结果或出现失败；审批/失败都只更新状态，等用户处理 */
  private pollCli(runtime: SessionRuntime, node: FlowNode, run: FlowNodeRun): void {
    if (runtime.poll) clearInterval(runtime.poll)
    const polledRunId = run.runId
    // 判失败后不立刻停轮询：runner 还会低频复查晚到的结果文件（约 60s），
    // 观察窗内把 failed 翻回 done，界面才不会永远停在失败上（失败宽限期见 FAILED_WATCH_GRACE_MS）。
    let failedAt: number | undefined
    runtime.poll = setInterval(() => {
      if (runtime.disposed || !run.runId || run.runId !== polledRunId) {
        this.stopPoll(runtime)
        return
      }
      if (run.status !== 'running' && failedAt === undefined) {
        this.stopPoll(runtime)
        return
      }
      // 气泡维护与节点轮询同拍：不新增定时器（过期扫描 / 到顶结算 / 应答回灌）
      this.maintainBubbles(runtime)
      const snap = this.runner.status(polledRunId)
      if (!snap) {
        this.stopPoll(runtime)
        run.status = 'failed'
        run.error = '子任务台账已失效，请重试该节点'
        run.endedAt = Date.now()
        this.appendRound(runtime, run, {
          attempt: run.attempts ?? 1,
          at: Date.now(),
          files: [],
          autoFiles: [],
          error: run.error
        })
        this.staleBubbles(runtime, 'node-ended', node.id)
        this.persist(runtime)
        this.emitState(runtime)
        return
      }
      const nextTerminals = this.terminalsOf(snap.targets)
      if (nextTerminals.length > 0) run.terminals = nextTerminals
      const awaiting = snap.targets.filter((target) => target.state === 'waiting-approval').length
      runtime.state.awaitingApproval = awaiting
      if (snap.nextAction === 'analyze') {
        this.stopPoll(runtime)
        runtime.state.awaitingApproval = 0
        const attempt = run.attempts ?? 1
        const finalized = this.finalizeOutputs(runtime, node, snap.targets, attempt)
        if (finalized.error) {
          run.status = 'failed'
          run.error = finalized.error
          run.endedAt = Date.now()
          this.appendRound(runtime, run, {
            attempt,
            at: Date.now(),
            files: [],
            autoFiles: [],
            byTarget: {},
            error: finalized.error
          })
          this.staleBubbles(runtime, 'node-ended', node.id)
          this.persist(runtime)
          this.emitState(runtime)
          return
        }
        run.resultFiles = finalized.files
        run.autoResultFiles = finalized.autoFiles
        run.resultFilesByTarget = finalized.byTarget
        run.status = 'done'
        run.message = `${snap.targets.length} 个 CLI 已全部产出结果`
        run.error = undefined
        run.endedAt = Date.now()
        // 同一 attempt 的失败轮在这里被成功轮整体替换（观察窗内翻回完成）
        this.appendRound(runtime, run, {
          attempt,
          at: Date.now(),
          // 回看用本轮副本：主路径会被后续轮次覆盖，直接打开会看到最新内容
          files: finalized.viewFiles,
          autoFiles: finalized.autoFiles,
          byTarget: finalized.byTarget
        })
        this.settleOutgoing(runtime, node)
        this.staleBubbles(runtime, 'node-ended', node.id)
        this.persist(runtime)
        this.emitState(runtime)
        void this.advance(runtime.state.workspaceSessionId)
        return
      }
      if (snap.nextAction === 'retry' || snap.nextAction === 'report-failure') {
        if (failedAt === undefined) {
          failedAt = Date.now()
          const reasons = snap.targets
            .filter((target) => target.state === 'failed')
            .map((target) => `${target.label}：${target.error ?? '未写出结果文件'}`)
          run.status = 'failed'
          run.error = reasons.join('；') || '子任务失败'
          run.endedAt = Date.now()
          this.appendRound(runtime, run, {
            attempt: run.attempts ?? 1,
            at: Date.now(),
            files: [],
            autoFiles: [],
            error: run.error
          })
          this.staleBubbles(runtime, 'node-ended', node.id)
          this.persist(runtime)
          this.emitState(runtime)
        } else if (Date.now() - failedAt >= FAILED_WATCH_GRACE_MS) {
          // 晚到窗口结束仍没产物：停止空转观察，保持失败态等用户重试
          this.stopPoll(runtime)
        }
        return
      }
      if (snap.nextAction === 'stop') {
        this.stopPoll(runtime)
        run.status = 'failed'
        run.error = '子任务已随主会话结束'
        run.endedAt = Date.now()
        this.appendRound(runtime, run, {
          attempt: run.attempts ?? 1,
          at: Date.now(),
          files: [],
          autoFiles: [],
          error: run.error
        })
        this.staleBubbles(runtime, 'node-ended', node.id)
        this.persist(runtime)
        this.emitState(runtime)
        return
      }
      run.message = awaiting > 0 ? `${awaiting} 个子任务等待审批` : '子任务执行中'
      this.emitState(runtime)
    }, POLL_MS)
    runtime.poll.unref?.()
  }

  /**
   * 本节点引用的前序产出：逐文档校验，只认被引用目标已产出的结果文件。
   * 被跳过的节点视为没有产出（用户主动放弃），不阻断后续流程。
   */
  private referenceDocs(runtime: SessionRuntime, node: FlowNode): { docs: string[]; error?: string } {
    const docs: string[] = []
    for (const ref of referencesOf(node)) {
      const refNode = runtime.flow.nodes.find((item) => item.id === ref.nodeId)
      const refRun = runtime.state.nodes[ref.nodeId]
      if (!refNode || !refRun || refRun.status === 'skipped') continue
      const target = refNode.cli?.targets.find((item) => item.id === ref.targetId)
      if (!target) {
        return {
          docs,
          error: `引用的「${refNode.title}」执行目标已被移除，请取消该引用`
        }
      }
      if (!hasFixedOutput(target)) {
        return {
          docs,
          error: `引用的「${refNode.title}」执行目标没有填写产出文档名，不能引用；请补上文档名或取消引用`
        }
      }
      const file = refRun.resultFilesByTarget?.[ref.targetId]
      if (!file || !existsSync(file)) {
        const label = docLabelOfTarget(target)
        return {
          docs,
          error: `引用的「${refNode.title}」文档（${label}）还没有可用产出，请先重试该节点或取消引用`
        }
      }
      if (!docs.includes(file)) docs.push(file)
    }
    return { docs }
  }

  /**
   * 节点完成后的产出收口：配置了固定产出文档的目标，把本次结果复制到该路径并作为交付文件；
   * 没配置的保留 runner 自动命名的结果文件，但只记进 autoResultFiles ——
   * 用户没设置输出文档时，节点卡片上就不该出现「产出文档」。
   * 复制失败按节点失败处理，避免后续节点引用到旧文件。
   */
  private finalizeOutputs(
    runtime: SessionRuntime,
    node: FlowNode,
    targets: ChildTargetStatus[],
    attempt: number
  ): {
    /** 主路径：下游引用与 resultFiles 的唯一定义 */
    files: string[]
    /** 本轮副本：只供界面回看，避免所有轮次都打开最新主路径 */
    viewFiles: string[]
    autoFiles: string[]
    byTarget: Record<string, string>
    error?: string
  } {
    const targetByProfile = new Map((node.cli?.targets ?? []).map((target) => [target.profileId, target]))
    const taskDir = this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId)
    if (!safeNodeSegment(node.id)) {
      return {
        files: [],
        viewFiles: [],
        autoFiles: [],
        byTarget: {},
        error: `节点 id 不能作为轮次目录名（含路径分隔符或非法字符）：${node.id}`
      }
    }
    // 每轮留一份副本，用于回看历史轮次；主路径仍是下游引用的唯一来源
    const roundDir = join(taskDir, 'rounds', node.id, `attempt-${attempt}`)
    const files: string[] = []
    const viewFiles: string[] = []
    const autoFiles: string[] = []
    const byTarget: Record<string, string> = {}
    for (const target of targets) {
      const resultFile = target.resultFile
      if (!resultFile) continue
      const config = targetByProfile.get(target.profileId)
      const rel = normalizeDocPath(config?.outputFile ?? '')
      const outputPath = this.resolveOutputPath(taskDir, config?.outputFile ?? '')
      if (!outputPath || !rel) {
        if (!autoFiles.includes(resultFile)) autoFiles.push(resultFile)
        continue
      }
      const delivered = outputPath
      try {
        mkdirSync(dirname(outputPath), { recursive: true })
        copyFileSync(resultFile, outputPath)
        // 同一轮重复复制直接覆盖（失败 → 翻回成功时主路径与轮次副本一起更新）
        const roundPath = join(roundDir, rel)
        mkdirSync(dirname(roundPath), { recursive: true })
        copyFileSync(resultFile, roundPath)
        if (!viewFiles.includes(roundPath)) viewFiles.push(roundPath)
      } catch (error) {
        return {
          files: [],
          viewFiles: [],
          autoFiles: [],
          byTarget: {},
          error: `复制固定产出文档失败（${outputPath}）：${this.message(error)}`
        }
      }
      if (!files.includes(delivered)) files.push(delivered)
      // 只有固定产出文档才能被后续节点按目标引用
      if (config) byTarget[config.id] = delivered
    }
    return { files, viewFiles, autoFiles, byTarget }
  }

  /** 用户下发的流程任务输入文档：只给节点子 CLI 阅读，主 CLI 全程看不到任务正文 */
  private renderInputDoc(text: string, workDir: string, extraWorkDirs: string[]): string {
    const lines: string[] = ['# 流程任务输入', '']
    if (text.trim()) {
      lines.push(
        '下面是用户随本次编排启动下发的任务正文。执行本节点时以这份输入为准，结合本节点任务说明完成自己那一步。',
        '',
        text.trim(),
        ''
      )
    }
    if (extraWorkDirs.length > 0) {
      // 子项目不在当前工作目录里：路径必须进每个节点都能读到的输入文档，否则节点子 CLI 只知道主项目
      lines.push(
        '## 关联的子项目目录',
        '',
        `本次任务同时关联以下子项目目录（绝对路径）：${extraWorkDirs.map((dir) => dir.replace(/\\/g, '/')).join('、')}。`,
        `主项目就是当前工作目录 ${workDir.replace(/\\/g, '/')}；子项目不在当前工作目录内，需要读写它们的文件时直接用上面的绝对路径，不要 cd 过去，也不要把它们当作当前工作目录。`,
        ''
      )
    }
    return lines.join('\n')
  }

  /** 固定产出必须落在本次任务目录（flow/）内；越界、空值或与运行文件同名返回 null（按未配置处理） */
  private resolveOutputPath(taskDir: string, value: string): string | null {
    const rel = normalizeDocPath(value)
    if (!rel) return null
    const base = resolve(taskDir)
    const abs = resolve(base, rel)
    const inside = relative(base, abs)
    if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) return null
    const normalized = inside.replace(/\\/g, '/')
    if (/^(snapshot\.json|run\.json|flow\.md|input\.md|node-\d+\.md)$/i.test(normalized)) return null
    // 轮次目录归引擎所有：固定产出写进去会和回看副本互相覆盖（Windows 大小写不敏感）
    const lower = normalized.toLowerCase()
    if (lower === 'rounds' || lower.startsWith('rounds/')) return null
    return abs
  }

  /** 总结节点：把指令与全部结果文件路径退避重试地投给主终端，然后等上报 */
  private async dispatchSummary(runtime: SessionRuntime, node: FlowNode, run: FlowNodeRun): Promise<void> {
    run.status = 'running'
    run.startedAt = Date.now()
    run.message = '正在把总结指令发给主 CLI'
    run.error = undefined
    run.attempts = (run.attempts ?? 0) + 1
    // 总结节点没有子任务台账，runId 用合成 id：气泡创建时照常与 run.runId 比对
    const runId = `summary-${randomUUID()}`
    run.runId = runId
    runtime.baseline = this.memoryBaseline(runtime.state.workDir)
    const seq = this.stepNumber(runtime, node.id)
    const digest = this.collectResultDigest(runtime)
    const cfg = loadConfig()
    // 写入端点只随「默认注入里的 memory 项」进主 CLI 的启动提示，开关没开就别让总结去写
    const memoryWriteEnabled = memoryInjectionEnabled(cfg)
    const statusFile = `${workspaceRelativePath(runtime.state.workspaceSessionId).replace(/\\/g, '/')}/flow/status.json`
    const sessionId = runtime.state.sessionId || runtime.mainTermId
    const mainProfileId = this.terminals.get(runtime.mainTermId)?.profileId
    const bubbleNote = runtime.bubbleBridge && mainProfileId
      ? `气泡：归档前需要用户拍板或要告知重要结论时，按启动时的气泡协议创建（sessionId=${sessionId} runId=${runId} profileId=${mainProfileId}）；确认/提示气泡必须在写 ${statusFile} 与 POST /flow/node 之前完成。`
      : ''
    const text = [
      `[MyClis 编排] 第 ${seq} 步：${node.title}。nodeId=${node.id}。`,
      node.summary?.prompt ?? '',
      bubbleNote,
      digest.length > 0 ? '本次编排各节点及其子 CLI 的产出（按执行顺序）：' : '',
      ...digest,
      memoryWriteEnabled && digest.length > 0
        ? '本次编排由多个子 CLI 分工完成：请按节点归并结果再总结；写入长期记忆时提炼跨节点的共性问题与最终结论，不要把单个子任务的文件原样堆砌。'
        : '',
      `完成后先把结果写进 ${statusFile}（含 sessionId、nodeId、status、message），再 POST /flow/node 上报。`,
      '确实没有可归档内容时把 skipped 设为 true 并在 message 说明原因，照样上报。'
    ].filter(Boolean).join('\n')
    this.persist(runtime)
    this.emitState(runtime)
    await this.nudgeWithRetry(runtime, node, run, text)
  }

  private nudgeWithRetry(runtime: SessionRuntime, node: FlowNode, run: FlowNodeRun, text: string): Promise<void> {
    runtime.nudgeAttempts = 0
    return new Promise((resolve) => {
      const attempt = (): void => {
        if (runtime.disposed || run.status !== 'running') {
          this.stopNudge(runtime)
          resolve()
          return
        }
        if (!this.terminals.get(runtime.mainTermId)) {
          this.stopNudge(runtime)
          this.failRunning(runtime, run, '主会话已结束，无法投递总结指令')
          resolve()
          return
        }
        runtime.nudgeAttempts += 1
        if (this.terminals.nudge(runtime.mainTermId, text)) {
          this.stopNudge(runtime)
          run.message = '总结指令已发出，等待主 CLI 归档并上报'
          this.persist(runtime)
          this.emitState(runtime)
          this.watchSummary(runtime, node, run)
          resolve()
          return
        }
        if (runtime.nudgeAttempts >= SUMMARY_NUDGE_MAX) {
          this.stopNudge(runtime)
          this.failRunning(runtime, run, '主 CLI 正忙或输入框未就绪，总结指令未能投递')
          resolve()
          return
        }
        runtime.nudge = setTimeout(attempt, SUMMARY_NUDGE_MS)
        runtime.nudge.unref?.()
      }
      attempt()
    })
  }

  /** 等主 CLI 上报；超时前先看它是否仍有输出（有心跳说明还在干活） */
  private watchSummary(runtime: SessionRuntime, node: FlowNode, run: FlowNodeRun): void {
    if (runtime.waitCheck) clearInterval(runtime.waitCheck)
    runtime.waitCheck = setInterval(() => {
      if (runtime.disposed || run.status !== 'running') {
        this.stopWaitCheck(runtime)
        return
      }
      this.maintainBubbles(runtime)
      if (!this.terminals.get(runtime.mainTermId)) {
        this.failRunning(runtime, run, '主会话已结束，总结没有完成')
        return
      }
      const limit = Math.max(5, loadConfig().review.flowNodeTimeoutMinutes) * 60_000
      const startedAt = run.startedAt ?? Date.now()
      // 气泡挂起期间不计入总结超时：扣除已结算 + 活跃持有（并集，封顶 60 分钟）
      const paused = this.pausedHoldMs(runtime, node.id)
      if (Date.now() - startedAt - paused < limit) return
      const lastOutputAt = this.terminals.sessions().find((item) => item.id === runtime.mainTermId)?.lastOutputAt ?? 0
      if (Date.now() - lastOutputAt < HEARTBEAT_GRACE_MS) {
        run.message = '主 CLI 仍在输出，继续等待上报'
        this.emitState(runtime)
        return
      }
      this.failRunning(runtime, run, `超过 ${loadConfig().review.flowNodeTimeoutMinutes} 分钟未上报，且主终端已停止输出`)
    }, SUMMARY_CHECK_MS)
    runtime.waitCheck.unref?.()
  }

  private redispatch(runtime: SessionRuntime, run: FlowNodeRun): void {
    const node = runtime.flow.nodes.find((item) => item.id === run.nodeId)
    if (!node) return
    // 上次失败很可能是「环境里没找到 CLI」的偶发探测失败（WSL 发行版未就绪等），
    // 用户点重试就是要看现场，不能继续复用缓存里的空结果。
    invalidateCliResolved()
    this.clearTimers(runtime)
    this.staleBubbles(runtime, 'node-ended', run.nodeId)
    if (run.runId) this.runner.abort(run.runId)
    run.runId = undefined
    run.terminals = undefined
    run.resultFiles = undefined
    run.autoResultFiles = undefined
    run.resultFilesByTarget = undefined
    run.skippedBy = undefined
    run.judgeVerdict = undefined
    run.status = 'running'
    run.startedAt = Date.now()
    run.endedAt = undefined
    run.error = undefined
    run.message = '正在重新拉起'
    // 判断节点重试 = 用户要求再给一轮预算，否则失败后点重试还是立刻停在上限
    if (node.kind === 'judge') {
      run.judgeRuns = 0
      runtime.state.loopIterations = 0
    }
    this.persist(runtime)
    this.emitState(runtime)
    if (node.kind === 'cli') void this.dispatchCli(runtime, node, run)
    else if (node.kind === 'judge') void this.dispatchJudge(runtime, node, run)
    else if (node.kind === 'summary') void this.dispatchSummary(runtime, node, run)
    else if (node.kind === 'confirm') {
      run.status = 'awaiting_user'
      this.emitState(runtime)
    }
  }

  private failRunning(runtime: SessionRuntime, run: FlowNodeRun, message: string): void {
    this.clearTimers(runtime)
    run.status = 'failed'
    run.error = message
    run.endedAt = Date.now()
    // 失败也要留一轮记录：否则 attempts 显示有轮次、右栏却永远空白
    this.appendRound(runtime, run, {
      attempt: run.attempts ?? 1,
      at: Date.now(),
      files: [],
      autoFiles: [],
      error: message
    })
    this.staleBubbles(runtime, 'node-ended', run.nodeId)
    this.persist(runtime)
    this.emitState(runtime)
  }

  // ---------------------------------------------------------------------------
  // 轮次回看（需求 1）
  // ---------------------------------------------------------------------------

  /**
   * 轮次统一收口：末轮 attempt 相同就整体替换（失败观察窗内翻回成功时不留两条），
   * 新 attempt 才追加，超过保留上限时先删最旧一轮的磁盘目录再 shift。
   */
  private appendRound(runtime: SessionRuntime, run: FlowNodeRun, round: FlowRound): void {
    const rounds = run.rounds ?? (run.rounds = [])
    const last = rounds[rounds.length - 1]
    if (last && last.attempt === round.attempt) {
      rounds[rounds.length - 1] = { ...round }
      return
    }
    // 旧数据 / 乱序：比当前最新还早的轮次直接忽略
    if (last && last.attempt > round.attempt) return
    rounds.push({ ...round })
    while (rounds.length > ROUND_KEEP) {
      const dropped = rounds.shift()
      if (dropped) this.removeRoundDir(runtime, run.nodeId, dropped.attempt)
    }
  }

  /** 只删 flow/rounds/<nodeId>/attempt-<n>；任何路径校验不过就宁可留垃圾也不误删 */
  private removeRoundDir(runtime: SessionRuntime, nodeId: string, attempt: number): void {
    if (!safeNodeSegment(nodeId)) return
    if (!Number.isInteger(attempt) || attempt < 1) return
    try {
      const base = resolve(this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId), 'rounds')
      const target = resolve(base, nodeId, `attempt-${attempt}`)
      const inside = relative(base, target)
      if (inside !== `${nodeId}${sep}attempt-${attempt}`) return
      rmSync(target, { recursive: true, force: true })
    } catch (error) {
      console.error('清理历史轮次失败', error)
    }
  }

  /** 重新开始编排时清掉旧的 bubble-*.json：新流程的序号从 1 重新开始，不能撞上旧文件 */
  private clearBubbleFiles(dir: string): void {
    try {
      for (const name of readdirSync(dir)) {
        if (!/^bubble-.*\.json$/i.test(name)) continue
        try {
          unlinkSync(join(dir, name))
        } catch {
          // 单个文件删不掉不影响本次启动
        }
      }
    } catch {
      // 目录还不存在：没有旧气泡文件要清理
    }
  }

  // ---------------------------------------------------------------------------
  // 气泡（需求 4）：创建 / 查询 / 应答 / 失效 / 顺延账本 / 回灌
  // ---------------------------------------------------------------------------

  private bubblesOf(runtime: SessionRuntime): FlowBubble[] {
    if (!runtime.state.bubbles) runtime.state.bubbles = []
    return runtime.state.bubbles
  }

  private findBubble(runtime: SessionRuntime, bubbleId: string): FlowBubble | undefined {
    return this.bubblesOf(runtime).find((item) => item.id === bubbleId)
  }

  /** 单次查询与长轮询共用同一返回体：CLI 只关心状态、选项与失效原因 */
  private bubbleReply(bubble: FlowBubble): FlowBubbleReply {
    return {
      id: bubble.id,
      status: bubble.status,
      answerOptionId: bubble.answerOptionId,
      answerLabel: bubble.answerLabel,
      staleReason: bubble.staleReason
    }
  }

  /**
   * 创建气泡：所有归属字段（origin / profileLabel / termId）都由服务端按当前运行态推导，
   * 客户端只能提供 sessionId / nodeId / runId / profileId / kind / text / options。
   */
  createBubble(payload: FlowBubbleRequest): { id: string; status: 'pending' } {
    const requireText = (value: unknown, field: string): string => {
      if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${field} 必须是非空字符串`)
      return stripControl(value).trim()
    }
    const sessionId = requireText(payload.sessionId, 'sessionId')
    const nodeId = requireText(payload.nodeId, 'nodeId')
    const runId = requireText(payload.runId, 'runId')
    const profileId = requireText(payload.profileId, 'profileId')
    const kind = requireText(payload.kind, 'kind') as FlowBubbleKind
    const rawText = typeof payload.text === 'string' ? payload.text : ''
    if (!rawText.trim()) throw new HttpError(400, 'text 必须是非空字符串')
    // 气泡正文保留换行：Markdown 的标题/列表/表格/代码块都依赖行结构，其余控制字符仍压成空格
    const text = rawText
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
      .trim()

    const runtime = this.resolve(sessionId)
    if (!runtime || runtime.disposed) throw new HttpError(409, '编排已结束或会话不存在')
    const state = runtime.state
    if (state.finishedAt) throw new HttpError(409, '编排已结束')
    if (state.currentNodeId !== nodeId) throw new HttpError(409, '气泡必须归属当前正在运行的节点')
    const run = state.nodes[nodeId]
    if (!run) throw new HttpError(404, '节点不存在或不属于本次编排')
    if (run.status !== 'running') throw new HttpError(409, '节点当前不在运行中，不能再创建气泡')
    const node = runtime.flow.nodes.find((item) => item.id === nodeId)
    if (!node || (node.kind !== 'cli' && node.kind !== 'judge' && node.kind !== 'summary')) {
      throw new HttpError(400, '该节点类型不支持气泡')
    }

    let origin: FlowBubbleOrigin = 'child'
    let termId: string | undefined
    let profileLabel = profileId
    if (node.kind === 'summary') {
      const main = this.terminals.get(runtime.mainTermId)
      if (!main?.profileId || main.profileId !== profileId) {
        throw new HttpError(403, '只有主终端自己的 CLI 档案可以创建气泡')
      }
      origin = 'main'
      termId = runtime.mainTermId
      profileLabel = main.profileLabel ?? profileId
    } else {
      const owned = node.kind === 'cli'
        ? (node.cli?.targets ?? []).some((target) => target.profileId === profileId)
        : node.judge?.profileId === profileId
      if (!owned) throw new HttpError(403, '该 CLI 档案不属于这个节点')
      const terminal = (run.terminals ?? []).find((item) => item.profileId === profileId)
      if (!terminal) throw new HttpError(409, '该 CLI 的子终端尚未就绪，请稍后再发气泡')
      termId = terminal.termId
      profileLabel = this.terminals.get(terminal.termId)?.profileLabel ?? terminal.label ?? profileId
    }
    if (!run.runId || run.runId !== runId) throw new HttpError(409, 'runId 与当前运行轮次不匹配')

    if (kind !== 'confirm' && kind !== 'hint') throw new HttpError(400, 'kind 只能是 confirm 或 hint')
    const options = kind === 'confirm' ? parseBubbleOptions(payload.options) : undefined
    if (kind === 'hint' && payload.options !== undefined) throw new HttpError(400, 'hint 气泡不能携带选项')
    // 按码点数判长，与协议里的「字」对齐（emoji 不会双计）；超长直接报错，不静默截断
    const textLength = [...text].length
    if (textLength > BUBBLE_TEXT_LIMIT) {
      throw new HttpError(400, `气泡正文 ${textLength} 字，超过上限 ${BUBBLE_TEXT_LIMIT} 字，请精简后用新的序号文件重新提交`)
    }

    const bubbles = this.bubblesOf(runtime)
    const attempt = run.attempts ?? 0
    if (bubbles.filter((item) => item.nodeId === nodeId && item.status === 'pending').length >= BUBBLE_MAX_PENDING_PER_NODE) {
      throw new HttpError(429, `同一节点最多同时挂 ${BUBBLE_MAX_PENDING_PER_NODE} 个待确认气泡`)
    }
    if (bubbles.filter((item) => item.nodeId === nodeId && (item.attempt ?? 0) === attempt).length >= BUBBLE_MAX_PER_ATTEMPT) {
      throw new HttpError(429, `本节点本轮的气泡数量已达上限（${BUBBLE_MAX_PER_ATTEMPT} 个）`)
    }
    this.trimBubbles(runtime)

    const bubble: FlowBubble = {
      id: randomUUID(),
      kind,
      nodeId,
      profileId,
      profileLabel,
      origin,
      runId,
      attempt,
      termId,
      text,
      ...(options ? { options } : {}),
      status: 'pending',
      createdAt: Date.now()
    }
    bubbles.push(bubble)
    this.persist(runtime)
    this.emitState(runtime)
    this.acquireBubbleHold(runtime, bubble)
    return { id: bubble.id, status: 'pending' }
  }

  /** 记录上限 50：只淘汰最旧的终态记录，pending 永不主动删；全被 pending 占满时拒绝新建 */
  private trimBubbles(runtime: SessionRuntime): void {
    const list = this.bubblesOf(runtime)
    while (list.length >= BUBBLE_MAX_TOTAL) {
      const index = list.findIndex((item) => item.status !== 'pending')
      if (index < 0) throw new HttpError(429, `气泡记录已达上限（${BUBBLE_MAX_TOTAL} 条），请先处理待确认气泡`)
      list.splice(index, 1)
    }
  }

  /**
   * 长轮询等待应答：先注册 waiter 再读状态（同一同步块内完成），
   * 连接断开（AbortSignal）或超时都摘除 waiter 并返回当前状态。
   */
  async waitBubble(
    sessionId: string,
    bubbleId: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<FlowBubbleReply> {
    const runtime = this.resolve(sessionId)
    if (!runtime || runtime.disposed) throw new HttpError(409, '编排已结束或会话不存在')
    const bubble = this.findBubble(runtime, bubbleId)
    if (!bubble) return { id: bubbleId, status: 'stale', staleReason: 'unknown' }
    // CLI 已经读到结论，回灌队列里那一项必须撤销，避免重复驱动已经结束的轮次
    runtime.bubbleNotices.delete(bubbleId)
    if (signal?.aborted) return this.bubbleReply(bubble)
    const waitMs = Math.max(1000, Math.min(60_000, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 60_000))
    return new Promise<FlowBubbleReply>((resolveReply) => {
      let done = false
      let timer: NodeJS.Timeout | undefined
      const finish = (): void => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        const waiters = runtime.bubbleWaiters.get(bubbleId)
        if (waiters) {
          waiters.delete(finish)
          if (waiters.size === 0) runtime.bubbleWaiters.delete(bubbleId)
        }
        resolveReply(this.bubbleReply(bubble))
      }
      let waiters = runtime.bubbleWaiters.get(bubbleId)
      if (!waiters) {
        waiters = new Set()
        runtime.bubbleWaiters.set(bubbleId, waiters)
      }
      waiters.add(finish)
      // 注册之后立刻读一次：期间已经被应答/置 stale 的话不再挂起
      if (bubble.status !== 'pending') {
        finish()
        return
      }
      timer = setTimeout(finish, waitMs)
      timer.unref?.()
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  /** 一次性查询：不支持长等待的 CLI 用；同样撤销回灌队列项 */
  async getBubble(sessionId: string, bubbleId: string): Promise<FlowBubbleReply> {
    const runtime = this.resolve(sessionId)
    if (!runtime || runtime.disposed) throw new HttpError(409, '编排已结束或会话不存在')
    const bubble = this.findBubble(runtime, bubbleId)
    if (!bubble) return { id: bubbleId, status: 'stale', staleReason: 'unknown' }
    runtime.bubbleNotices.delete(bubbleId)
    return this.bubbleReply(bubble)
  }

  /** 界面应答 / 驳回：写终态、释放顺延、唤醒 waiter，无活 waiter 的 confirm 入回灌队列 */
  answerBubble(payload: {
    sessionId: string
    bubbleId: string
    action: 'answer' | 'dismiss'
    optionId?: string
  }): FlowRunState {
    const runtime = this.resolve(payload.sessionId)
    if (!runtime || runtime.disposed) throw new Error('编排会话不存在或已结束')
    const bubble = this.findBubble(runtime, payload.bubbleId)
    if (!bubble) throw new Error('气泡不存在或已被清理')
    if (bubble.status !== 'pending') throw new Error('气泡已结束，不能再应答')
    if (payload.action === 'answer') {
      const option = bubble.options?.find((item) => item.id === payload.optionId)
      if (!option) throw new Error('请选择一个有效选项')
      bubble.status = 'answered'
      bubble.answerOptionId = option.id
      bubble.answerLabel = option.label
    } else if (bubble.kind === 'hint') {
      // hint 是单向告知，没有「驳回」语义：点「知道了」只记作已阅，界面也不会再出现已驳回
      bubble.status = 'answered'
      bubble.answerOptionId = undefined
      bubble.answerLabel = '知道了'
    } else {
      bubble.status = 'dismissed'
    }
    bubble.answeredAt = Date.now()
    // 唤醒前先看有没有活 waiter：有就只唤醒，没有才走回灌兜底
    const hadWaiter = (runtime.bubbleWaiters.get(bubble.id)?.size ?? 0) > 0
    this.releaseBubbleHold(runtime, bubble)
    this.persist(runtime)
    this.emitState(runtime)
    this.wakeBubbleWaiters(runtime, bubble.id)
    if (!hadWaiter && bubble.kind === 'confirm') this.queueBubbleNotice(runtime, bubble)
    return this.withHolds(runtime)
  }

  /**
   * 把某节点的 pending 气泡批量置 stale（节点结束 / 中断 / 会话关闭 / 回环重置）。
   * 传 nodeId 或 id 集合可以只处理一部分；不传则处理整个会话。
   */
  private staleBubbles(runtime: SessionRuntime, reason: string, nodeIds?: string | Set<string>): void {
    const scope = typeof nodeIds === 'string' ? new Set([nodeIds]) : nodeIds
    let changed = false
    for (const bubble of this.bubblesOf(runtime)) {
      if (bubble.status !== 'pending') continue
      if (scope && !scope.has(bubble.nodeId)) continue
      if (this.markBubbleStale(runtime, bubble, reason)) changed = true
    }
    // N8：失效一律落盘并推送，界面与磁盘必须一致；没有变更时不再重复写整份 run.json
    if (!changed) return
    this.persist(runtime)
    this.emitState(runtime)
  }

  private markBubbleStale(runtime: SessionRuntime, bubble: FlowBubble, reason: string): boolean {
    if (bubble.status !== 'pending') return false
    bubble.status = 'stale'
    bubble.staleReason = reason
    bubble.answeredAt = bubble.answeredAt ?? Date.now()
    this.releaseBubbleHold(runtime, bubble)
    this.wakeBubbleWaiters(runtime, bubble.id)
    return true
  }

  private wakeBubbleWaiters(runtime: SessionRuntime, bubbleId: string): void {
    const waiters = runtime.bubbleWaiters.get(bubbleId)
    if (!waiters || waiters.size === 0) return
    runtime.bubbleWaiters.delete(bubbleId)
    for (const wake of [...waiters]) {
      try {
        wake()
      } catch (error) {
        console.error('唤醒气泡等待者失败', error)
      }
    }
  }

  /** 气泡过期兜底（2 小时）：节点超时通常会先到，这里只防止极端配置下永久 pending */
  private staleExpiredBubbles(runtime: SessionRuntime): void {
    const now = Date.now()
    const expired = this.bubblesOf(runtime).filter(
      (bubble) => bubble.status === 'pending' && now - bubble.createdAt >= BUBBLE_EXPIRE_MS
    )
    if (expired.length === 0) return
    for (const bubble of expired) this.markBubbleStale(runtime, bubble, 'expired')
    this.persist(runtime)
    this.emitState(runtime)
  }

  // ------------------------------ 顺延账本 ------------------------------

  private holdLedger(runtime: SessionRuntime, nodeId: string): NodeHoldLedger {
    let ledger = runtime.bubbleHolds.get(nodeId)
    if (!ledger) {
      ledger = { credited: 0, holds: new Map() }
      runtime.bubbleHolds.set(nodeId, ledger)
    }
    return ledger
  }

  /** 节点剩余顺延额度：总上限 - 已结算 - 活跃预留（不变式 credited + Σquota ≤ 60m） */
  private remainingHoldMs(runtime: SessionRuntime, nodeId: string): number {
    const ledger = runtime.bubbleHolds.get(nodeId)
    if (!ledger) return BUBBLE_HOLD_TOTAL_CAP_MS
    let reserved = 0
    for (const hold of ledger.holds.values()) reserved += hold.quotaMs
    return Math.max(0, BUBBLE_HOLD_TOTAL_CAP_MS - ledger.credited - reserved)
  }

  /** 创建成功后按剩余额度预留并开启 hold；额度为 0 就只让气泡 pending，节点计时照常走 */
  private acquireBubbleHold(runtime: SessionRuntime, bubble: FlowBubble): void {
    // hint 是单向告知：CLI 创建后立即继续，不等待、不暂停节点超时、也不占顺延额度
    if (bubble.kind !== 'confirm') return
    if (!bubble.termId) return
    const remaining = this.remainingHoldMs(runtime, bubble.nodeId)
    if (remaining <= 0) return
    const ledger = this.holdLedger(runtime, bubble.nodeId)
    const existing = ledger.holds.get(bubble.termId)
    if (existing) {
      // 同一终端上的多个等待是并集计时：只加成员与 refs，沿用原 since / quota
      existing.refs += 1
      existing.members.add(bubble.id)
      return
    }
    const quotaMs = Math.min(remaining, BUBBLE_HOLD_CAP_MS)
    ledger.holds.set(bubble.termId, {
      refs: 1,
      since: Date.now(),
      quotaMs,
      members: new Set([bubble.id]),
      runId: bubble.origin === 'child' ? bubble.runId : undefined
    })
    if (bubble.origin === 'child') this.runner.holdTimeout(bubble.runId, bubble.termId, quotaMs)
  }

  /** 气泡收尾释放：refs 归零时按实际持有结算 credit，并同步给 runner */
  private releaseBubbleHold(runtime: SessionRuntime, bubble: FlowBubble): void {
    if (!bubble.termId) return
    const ledger = runtime.bubbleHolds.get(bubble.nodeId)
    if (!ledger) return
    const hold = ledger.holds.get(bubble.termId)
    if (!hold || !hold.members.delete(bubble.id)) return
    hold.refs = Math.max(0, hold.refs - 1)
    if (hold.refs > 0) return
    this.settleBubbleHold(ledger, bubble.termId, hold, Date.now())
  }

  /** 统一结算公式：credit = min(持有时长, 单次上限, 预留额度, 剩余总额度) */
  private settleBubbleHold(
    ledger: NodeHoldLedger,
    termId: string,
    hold: { since: number; quotaMs: number; runId?: string },
    now: number
  ): void {
    const credit = Math.max(
      0,
      Math.min(
        now - hold.since,
        BUBBLE_HOLD_CAP_MS,
        hold.quotaMs,
        BUBBLE_HOLD_TOTAL_CAP_MS - ledger.credited
      )
    )
    ledger.credited += credit
    ledger.holds.delete(termId)
    if (hold.runId) this.runner.releaseTimeout(hold.runId, termId, credit)
  }

  /**
   * 单次持有到顶结算（只由引擎的 3s / 10s 回调发起）：
   * 到顶后气泡仍 pending，但节点超时计时恢复；之后应答只会空转 release。
   */
  private settleExpiredHolds(runtime: SessionRuntime): void {
    const now = Date.now()
    for (const [nodeId, ledger] of runtime.bubbleHolds) {
      for (const [termId, hold] of [...ledger.holds]) {
        if (now - hold.since < Math.min(BUBBLE_HOLD_CAP_MS, hold.quotaMs)) continue
        this.settleBubbleHold(ledger, termId, hold, now)
        console.warn('[flow] 气泡等待达到单次上限，已恢复节点超时计时', { nodeId, termId })
      }
      // 额度用尽后保留账本水位：删掉条目会让 remainingHoldMs 回到满额，节点可被无限续命
    }
  }

  /** 节点已入账 + 活跃持有（同一终端取并集）的暂停毫秒，summary 超时判定用 */
  private pausedHoldMs(runtime: SessionRuntime, nodeId: string): number {
    const ledger = runtime.bubbleHolds.get(nodeId)
    if (!ledger) return 0
    const now = Date.now()
    let active = 0
    for (const hold of ledger.holds.values()) {
      active = Math.max(active, Math.min(now - hold.since, BUBBLE_HOLD_CAP_MS, hold.quotaMs))
    }
    return Math.min(ledger.credited + active, BUBBLE_HOLD_TOTAL_CAP_MS)
  }

  // ------------------------------ 应答回灌 ------------------------------

  private queueBubbleNotice(runtime: SessionRuntime, bubble: FlowBubble): void {
    if (!bubble.termId) return
    const text = bubble.status === 'dismissed'
      ? `[MyClis 编排] 气泡 ${bubble.id} 已被用户驳回。请按自身流程收敛，不要再等待该气泡。`
      : `[MyClis 编排] 气泡 ${bubble.id} 已应答：${bubble.answerLabel ?? bubble.answerOptionId ?? ''}。请按该结论继续当前节点，不要再重复发起同一气泡；若已无法继续，请写出结果文件或按失败处理。`
    const now = Date.now()
    runtime.bubbleNotices.set(bubble.id, {
      termId: bubble.termId,
      text,
      dueAt: now + BUBBLE_NOTICE_DELAY_MS,
      expiresAt: now + BUBBLE_NOTICE_TTL_MS,
      attempts: 0
    })
  }

  /**
   * 回灌队列：到点后交给 terminals.notify 判断「是否真的停在输入框」并等回显确认。
   * 同一终端串行投递（await 回显），失败只在下一次轮询重试，不重复写 notifiedAt。
   */
  private async flushBubbleNotices(runtime: SessionRuntime): Promise<void> {
    if (runtime.bubbleNotices.size === 0) return
    let changed = false
    for (const [bubbleId, notice] of [...runtime.bubbleNotices]) {
      if (runtime.disposed) return
      const now = Date.now()
      if (now >= notice.expiresAt || notice.attempts >= BUBBLE_NOTICE_MAX_ATTEMPTS) {
        runtime.bubbleNotices.delete(bubbleId)
        console.warn('[flow] 气泡应答回灌超时，已放弃', { bubbleId, termId: notice.termId, attempts: notice.attempts })
        continue
      }
      if (now < notice.dueAt) continue
      if (!this.terminals.get(notice.termId)) {
        runtime.bubbleNotices.delete(bubbleId)
        console.warn('[flow] 气泡应答回灌目标终端已不存在，已放弃', { bubbleId, termId: notice.termId })
        continue
      }
      // 同一终端还有一条在等回显：这一条顺延到下一拍，不计 attempts
      if (runtime.bubbleNoticeBusy.has(notice.termId)) continue
      runtime.bubbleNoticeBusy.add(notice.termId)
      notice.attempts += 1
      let accepted = false
      try {
        accepted = await this.terminals.notify(notice.termId, notice.text)
      } catch (error) {
        console.error('[flow] 气泡应答回灌失败', error)
      } finally {
        runtime.bubbleNoticeBusy.delete(notice.termId)
      }
      // 等待回显期间可能被 wait/get 撤销或已超时，不能再用旧引用写状态
      if (runtime.bubbleNotices.get(bubbleId) !== notice) continue
      if (!accepted) continue
      runtime.bubbleNotices.delete(bubbleId)
      const bubble = this.findBubble(runtime, bubbleId)
      if (bubble) bubble.notifiedAt = Date.now()
      changed = true
    }
    if (changed && !runtime.disposed) {
      this.persist(runtime)
      this.emitState(runtime)
    }
  }

  /** 每次轮询回调开头的统一维护：过期、到顶结算、回灌；不新增定时器 */
  private maintainBubbles(runtime: SessionRuntime): void {
    this.staleExpiredBubbles(runtime)
    this.settleExpiredHolds(runtime)
    void this.flushBubbleNotices(runtime).catch((error) => {
      console.error('[flow] 回灌队列维护失败', error)
    })
  }

  /** 把 runner 台账里的目标任务转换成画布/抽屉要用的终端清单（还没有 termId 的目标跳过） */
  private terminalsOf(targets: ChildTargetStatus[]): FlowNodeTerminal[] {
    const list: FlowNodeTerminal[] = []
    for (const target of targets) {
      if (!target.termId) continue
      list.push({
        termId: target.termId,
        profileId: target.profileId,
        label: target.label,
        index: target.index
      })
    }
    return list
  }

  /**
   * 总结节点要读的子任务账本：按执行顺序列出节点、执行 CLI 与产出文件。
   * 编排会把不同步骤分给不同子 CLI，只给一串路径的话主 CLI 分不清谁产出了什么，
   * 长期记忆归档时也就无法按节点归并。
   */
  private collectResultDigest(runtime: SessionRuntime): string[] {
    const lines: string[] = []
    let step = 0
    for (const id of runtime.state.order) {
      const node = runtime.flow.nodes.find((item) => item.id === id)
      if (!node || node.kind === 'start' || node.kind === 'end') continue
      step += 1
      const run = runtime.state.nodes[id]
      const files = [...(run?.resultFiles ?? []), ...(run?.autoResultFiles ?? [])]
        .filter((file, index, all) => all.indexOf(file) === index)
      // 判断节点不产出结果文件，但「第 N 次通过/不通过 + 理由」正是复盘最该看的内容
      if (node.kind === 'judge') {
        if (!run) continue
        const verdict = run.judgeVerdict === 'pass' ? '通过' : run.judgeVerdict === 'fail' ? '不通过' : '未记录'
        const attempts = run.judgeRuns ? `第 ${run.judgeRuns} 次` : '次数未记录'
        const reason = run.message || run.error || '未记录理由'
        lines.push(`- 第 ${step} 步「${node.title}」（判断节点）：${attempts}判定${verdict} —— ${reason}`)
        for (const file of files) lines.push(`  - ${file.replace(/\\/g, '/')}`)
        continue
      }
      if (files.length === 0) continue
      const labels = Array.from(new Set((run?.terminals ?? []).map((item) => item.label)))
      lines.push(`- 第 ${step} 步「${node.title}」（执行 CLI：${labels.length > 0 ? labels.join('、') : '未记录'}）`)
      for (const file of files) lines.push(`  - ${file.replace(/\\/g, '/')}`)
    }
    return lines
  }

  private currentNode(runtime: SessionRuntime): FlowNodeRun | undefined {
    return runtime.state.currentNodeId ? runtime.state.nodes[runtime.state.currentNodeId] : undefined
  }

  private currentFlowNode(runtime: SessionRuntime): FlowNode | undefined {
    const id = runtime.state.currentNodeId
    return id ? runtime.flow.nodes.find((node) => node.id === id) : undefined
  }

  private stepNumber(runtime: SessionRuntime, nodeId: string): number {
    const index = runtime.state.order.indexOf(nodeId)
    const slice = index < 0 ? runtime.state.order : runtime.state.order.slice(0, index + 1)
    return slice.filter((id) => {
      const node = runtime.flow.nodes.find((item) => item.id === id)
      return node && node.kind !== 'start' && node.kind !== 'end'
    }).length
  }

  private resolve(sessionId: string): SessionRuntime | null {
    const id = sessionId.trim()
    if (!id) return null
    const direct = this.byWorkspace.get(id)
    if (direct) return direct
    const ws = this.byTerm.get(id)
    return ws ? this.byWorkspace.get(ws) ?? null : null
  }

  private memoryBaseline(workDir: string): string {
    const cfg = loadConfig()
    const projectDir = resolveProjectMemoryDir(cfg, workDir)
    const globalDir = resolveGlobalMemoryDir(cfg)
    const files = [
      join(globalDir, 'PITFALLS.md'),
      join(projectDir, 'PITFALLS.md'),
      join(projectDir, 'tasks', 'INDEX.md')
    ]
    const parts = files.map((file) => {
      try {
        const stat = statSync(file)
        return `${file}:${stat.mtimeMs}:${stat.size}`
      } catch {
        return `${file}:missing`
      }
    })
    try {
      // 只数 .md：原子写会在同目录留下 .bak / tmp，混进来会让归档节点误判「有新文件」
      parts.push(`tasks:${readdirSync(join(projectDir, 'tasks')).filter((name) => name.endsWith('.md')).length}`)
    } catch {
      parts.push('tasks:missing')
    }
    return parts.join('|')
  }

  private flowDir(workDir: string, workspaceSessionId: string): string {
    return join(workDir, workspaceRelativePath(workspaceSessionId), 'flow')
  }

  private persist(runtime: SessionRuntime): void {
    try {
      const dir = this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId)
      mkdirSync(dir, { recursive: true })
      // 先写临时文件再 rename：进程被杀时最多留下半份 .tmp，不会把 run.json 截断成坏档
      const file = join(dir, 'run.json')
      const temp = `${file}.tmp`
      writeFileSync(temp, JSON.stringify(runtime.state, null, 2), 'utf-8')
      renameSync(temp, file)
    } catch (error) {
      console.error('写编排运行态失败', error)
    }
  }

  private emitState(runtime: SessionRuntime): void {
    this.emit(this.withHolds(runtime))
  }

  /**
   * 推送与 IPC 返回值共用同一份负载：bubbleHoldActive 只在这里现算、不落 run.json。
   * 应答后的 invoke 返回值如果直接给 runtime.state，界面会丢掉 hold 字段并误报「额度已用尽」。
   */
  private withHolds(runtime: SessionRuntime): FlowRunState {
    const holdActive: string[] = []
    const now = Date.now()
    for (const [nodeId, ledger] of runtime.bubbleHolds) {
      for (const hold of ledger.holds.values()) {
        if (now - hold.since < Math.min(BUBBLE_HOLD_CAP_MS, hold.quotaMs)) {
          holdActive.push(nodeId)
          break
        }
      }
    }
    return {
      ...runtime.state,
      nodes: { ...runtime.state.nodes },
      bubbleHoldActive: holdActive,
      // 主终端退出后运行上下文仍留在内存里等恢复，但控制动作已经下不下去：
      // 只有主终端还活着才算实时，否则历史详情必须按只读展示。
      live: !runtime.disposed && !!runtime.mainTermId && !!this.terminals.get(runtime.mainTermId)
    }
  }

  private clearTimers(runtime: SessionRuntime): void {
    this.stopPoll(runtime)
    this.stopNudge(runtime)
    this.stopWaitCheck(runtime)
  }

  private stopPoll(runtime: SessionRuntime): void {
    if (runtime.poll) clearInterval(runtime.poll)
    runtime.poll = undefined
  }

  private stopNudge(runtime: SessionRuntime): void {
    if (runtime.nudge) clearTimeout(runtime.nudge)
    runtime.nudge = undefined
  }

  private stopWaitCheck(runtime: SessionRuntime): void {
    if (runtime.waitCheck) clearInterval(runtime.waitCheck)
    runtime.waitCheck = undefined
  }

  private message(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * 控制字符统一剥成空格：用于归属字段与选项 label 这类单行纯文本。
 * 气泡正文不能走这里（会把换行压平），见 createBubble 里单独的分支。
 */
function stripControl(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ')
}

/** confirm 气泡的选项：1–6 项，id / label 都必须非空且不重复 */
function parseBubbleOptions(raw: unknown): { id: string; label: string }[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 6) {
    throw new HttpError(400, 'confirm 气泡必须提供 1–6 个选项')
  }
  const options: { id: string; label: string }[] = []
  const ids = new Set<string>()
  const labels = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new HttpError(400, '选项必须是包含 id 与 label 的对象')
    const record = item as { id?: unknown; label?: unknown }
    const id = typeof record.id === 'string' ? stripControl(record.id).trim() : ''
    const label = typeof record.label === 'string' ? stripControl(record.label).trim() : ''
    if (!id || id.length > 64) throw new HttpError(400, '选项 id 必须是 1–64 位字符串')
    if (!label || label.length > BUBBLE_LABEL_LIMIT) {
      throw new HttpError(400, `选项 label 必须是 1–${BUBBLE_LABEL_LIMIT} 位字符串`)
    }
    if (ids.has(id)) throw new HttpError(400, '选项 id 不能重复')
    if (labels.has(label)) throw new HttpError(400, '选项 label 不能重复')
    ids.add(id)
    labels.add(label)
    options.push({ id, label })
  }
  return options
}

/** resolve 之后找回 workspaceSessionId：state 里存着，避免再走一次 pty 映射 */
function workspaceSessionIdOf(runtime: SessionRuntime): string {
  return runtime.state.workspaceSessionId
}

/** 节点 id 直接进目录名前的校验：轮次副本与清理都必须先过这一关 */
function safeNodeSegment(id: string): boolean {
  if (!id || id === '.' || id === '..') return false
  if (/[\\/]/.test(id)) return false
  return !/[\u0000-\u001f\u007f]/.test(id)
}
