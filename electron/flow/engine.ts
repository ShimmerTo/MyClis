/**
 * CLI 编排引擎：按图串行推进节点、拉起并轮询子任务、等待主 CLI 上报总结。
 * 运行态一律按 workspaceSessionId 落盘（resume 后不变），pty id 只作本次挂载用。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import type {
  ChildTargetStatus,
  FlowBranch,
  FlowConfig,
  FlowControlAction,
  FlowEdge,
  FlowEdgeState,
  FlowNode,
  FlowNodeRun,
  FlowNodeTerminal,
  FlowRunState
} from '../../shared/types'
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
import { memoryInjectionEnabled } from '../../shared/skillPrompts'
import type { ReviewRunner } from '../review/runner'
import type { TerminalManager } from '../pty/terminals'
import { loadConfig } from '../config/store'
import { resolveGlobalMemoryDir, resolveProjectMemoryDir } from '../memory/paths'
import { workspaceRelativePath } from '../sessions/workspace'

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
  }): FlowRunState {
    const dir = this.flowDir(input.workDir, input.workspaceSessionId)
    mkdirSync(dir, { recursive: true })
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
    if (!input.isResume && input.inputPrompt?.trim()) {
      writeFileSync(join(dir, 'input.md'), this.renderInputDoc(input.inputPrompt), 'utf-8')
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
    return runtime ? runtime.state : null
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
      return state
    } catch {
      return null
    }
  }

  /** 会话列表装饰用：这张编排图还有节点在推进或等待用户处理 */
  isActive(sessionId: string): boolean {
    const runtime = this.resolve(sessionId)
    if (!runtime || runtime.disposed || runtime.state.finishedAt) return false
    return Object.values(runtime.state.nodes).some(
      (node) => node.status === 'running' || node.status === 'awaiting_user'
    )
  }

  /** 界面控制：中断 / 继续 / 跳过 / 重试 / 标记完成 */
  control(sessionId: string, action: FlowControlAction): FlowRunState | null {
    const runtime = this.resolve(sessionId)
    if (!runtime) return null
    const current = this.currentNode(runtime)
    switch (action) {
      case 'interrupt': {
        runtime.state.interrupted = true
        this.clearTimers(runtime)
        if (current) {
          if (current.runId) this.runner.abort(current.runId)
          if (current.status === 'running' || current.status === 'awaiting_user') {
            current.status = 'failed'
            current.error = '已中断；已拉起的子终端仍在运行，可在终端面板查看或重开'
            current.endedAt = Date.now()
          }
        }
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
    return runtime.state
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
    return runtime.state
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
    if (node.status === 'done' && flowNode) this.settleOutgoing(runtime, flowNode)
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
    this.persist(runtime)
    this.emitState(runtime)
  }

  /** CLI 执行节点：按只读开关落到 review / write，并为每个目标并行拉起子终端 */
  private async dispatchCli(runtime: SessionRuntime, node: FlowNode, run: FlowNodeRun): Promise<void> {
    const targets = node.cli?.targets ?? []
    const seq = this.stepNumber(runtime, node.id)
    const docPath = join(this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId), `node-${seq}.md`)
    const loop = this.loopContextOf(run)
    try {
      writeFileSync(docPath, renderNodeDoc(runtime.flow, node, seq, loop), 'utf-8')
    } catch (error) {
      run.status = 'failed'
      run.error = '写节点任务文档失败：' + this.message(error)
      run.endedAt = Date.now()
      this.persist(runtime)
      this.emitState(runtime)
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
      run.status = 'failed'
      run.error = refs.error
      run.endedAt = Date.now()
      this.persist(runtime)
      this.emitState(runtime)
      return
    }
    const kind = node.cli?.readOnly ? 'review' : 'write'
    // 用户下发的流程任务只通过这份输入文档交给子 CLI；主 CLI 的启动提示已被剥离
    const inputDoc = join(this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId), 'input.md')
    const inputs = existsSync(inputDoc) ? [inputDoc] : []
    try {
      const response = await this.runner.run(kind, {
        query: `MyClis 编排第 ${seq} 步：${node.title}`,
        workDir: runtime.state.workDir,
        session: runtime.mainTermId,
        documentPath: docPath,
        targets: targets.map((target) => ({
          profileId: target.profileId,
          task: target.prompt,
          documents: [docPath, ...inputs, ...refs.docs, ...this.loopFeedbackDocs(run)]
        })),
        silent: true
      })
      run.runId = response.runId
      run.terminals = this.terminalsOf(response.tasks)
      run.message = response.nextAction === 'approve' ? '有子任务等待审批' : '子任务执行中'
      this.persist(runtime)
      this.emitState(runtime)
      this.pollCli(runtime, node, run)
    } catch (error) {
      run.status = 'failed'
      run.error = '拉起子任务失败：' + this.message(error)
      run.endedAt = Date.now()
      this.persist(runtime)
      this.emitState(runtime)
    }
  }

  /**
   * 判断节点：拉起单个只读 CLI，要求它在结果文件里输出 JUDGE_RESULT: PASS / FAIL。
   * 通过走 pass 边；不通过且未达次数上限时沿 fail 边回到前面的节点，形成测试-修复循环。
   */
  private async dispatchJudge(runtime: SessionRuntime, node: FlowNode, run: FlowNodeRun): Promise<void> {
    const judge = node.judge
    const seq = this.stepNumber(runtime, node.id)
    const docPath = join(this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId), `node-${seq}.md`)
    const loop = this.loopContextOf(run)
    try {
      writeFileSync(docPath, renderNodeDoc(runtime.flow, node, seq, loop), 'utf-8')
    } catch (error) {
      run.status = 'failed'
      run.error = '写判断任务文档失败：' + this.message(error)
      run.endedAt = Date.now()
      this.persist(runtime)
      this.emitState(runtime)
      return
    }
    if (!judge?.profileId?.trim()) {
      this.failRunning(runtime, run, '判断节点没有选择判断 CLI')
      return
    }
    const refs = this.referenceDocs(runtime, node)
    if (refs.error) {
      this.failRunning(runtime, run, refs.error)
      return
    }
    const inputDoc = join(this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId), 'input.md')
    const inputs = existsSync(inputDoc) ? [inputDoc] : []
    const attempt = (run.judgeRuns ?? 0) + 1
    const maxRuns = judgeMaxRuns(judge)
    run.judgeRuns = attempt
    run.judgeVerdict = undefined
    run.status = 'running'
    run.startedAt = Date.now()
    run.endedAt = undefined
    run.error = undefined
    run.resultFiles = undefined
    run.autoResultFiles = undefined
    run.resultFilesByTarget = undefined
    run.message = `第 ${attempt} / ${maxRuns} 次判断`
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
            task: this.judgeTask(judge.prompt, attempt, maxRuns, Boolean(loop)),
            documents: [docPath, ...inputs, ...refs.docs, ...this.loopFeedbackDocs(run)]
          }
        ],
        silent: true
      })
      run.runId = response.runId
      run.terminals = this.terminalsOf(response.tasks)
      run.message = response.nextAction === 'approve' ? '判断 CLI 等待审批' : `第 ${attempt} 次判断执行中`
      this.persist(runtime)
      this.emitState(runtime)
      this.pollJudge(runtime, node, run)
    } catch (error) {
      run.status = 'failed'
      run.error = '拉起判断 CLI 失败：' + this.message(error)
      run.endedAt = Date.now()
      this.persist(runtime)
      this.emitState(runtime)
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
    /** runner 以「结果文件存在」判完成，文件可能是半截的：解析不出结论时多读几次再失败 */
    let analyzeAttempts = 0
    runtime.poll = setInterval(() => {
      if (runtime.disposed || run.status !== 'running' || !run.runId) {
        this.stopPoll(runtime)
        return
      }
      const snap = this.runner.status(run.runId)
      if (!snap) {
        this.stopPoll(runtime)
        run.status = 'failed'
        run.error = '判断子任务台账已失效，请重试该节点'
        run.endedAt = Date.now()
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
          this.persist(runtime)
          this.emitState(runtime)
          return
        }
        this.stopPoll(runtime)
        run.judgeVerdict = verdict
        this.finishJudge(runtime, node, run, verdict)
        return
      }
      if (snap.nextAction === 'retry' || snap.nextAction === 'report-failure') {
        this.stopPoll(runtime)
        const reasons = snap.targets
          .filter((target) => target.state === 'failed')
          .map((target) => `${target.label}：${target.error ?? '未写出结果文件'}`)
        run.status = 'failed'
        run.error = reasons.join('；') || '判断子任务失败'
        run.endedAt = Date.now()
        this.persist(runtime)
        this.emitState(runtime)
        return
      }
      if (snap.nextAction === 'stop') {
        this.stopPoll(runtime)
        run.status = 'failed'
        run.error = '判断子任务已随主会话结束'
        run.endedAt = Date.now()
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
    if (verdict === 'pass') {
      this.clearLoopFeedbacks(runtime, node.id)
      run.status = 'done'
      run.message = `第 ${run.judgeRuns} 次判断通过`
      run.endedAt = Date.now()
      this.settleOutgoing(runtime, node, 'pass')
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
      this.settleOutgoing(runtime, node, 'fail')
      this.persist(runtime)
      this.emitState(runtime)
      void this.advance(runtime.state.workspaceSessionId)
      return
    }
    if ((run.judgeRuns ?? 0) >= maxRuns) {
      run.status = 'failed'
      run.error = `判断不通过，且已达到执行次数上限（${maxRuns} 次），流程停在这里。可点「重试」重新计数继续循环，或点「跳过」按通过继续。`
      run.endedAt = Date.now()
      this.persist(runtime)
      this.emitState(runtime)
      return
    }
    const nextIterations = (runtime.state.loopIterations ?? 0) + 1
    if (nextIterations > MAX_LOOP_ITERATIONS) {
      run.status = 'failed'
      run.error = `嵌套回环累计超过 ${MAX_LOOP_ITERATIONS} 次，已停止继续派发。请检查各判断节点的次数上限与回边配置，修复后可点「重试」。`
      run.endedAt = Date.now()
      this.persist(runtime)
      this.emitState(runtime)
      return
    }
    runtime.state.loopIterations = nextIterations
    const feedbackFile = [...(run.autoResultFiles ?? [])].pop()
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
    for (const id of forward) {
      if (!backward.has(id)) continue
      const run = runtime.state.nodes[id]
      if (!run) continue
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
    runtime.poll = setInterval(() => {
      if (runtime.disposed || run.status !== 'running' || !run.runId) {
        this.stopPoll(runtime)
        return
      }
      const snap = this.runner.status(run.runId)
      if (!snap) {
        this.stopPoll(runtime)
        run.status = 'failed'
        run.error = '子任务台账已失效，请重试该节点'
        run.endedAt = Date.now()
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
        const finalized = this.finalizeOutputs(runtime, node, snap.targets)
        if (finalized.error) {
          run.status = 'failed'
          run.error = finalized.error
          run.endedAt = Date.now()
          this.persist(runtime)
          this.emitState(runtime)
          return
        }
        run.resultFiles = finalized.files
        run.autoResultFiles = finalized.autoFiles
        run.resultFilesByTarget = finalized.byTarget
        run.status = 'done'
        run.message = `${snap.targets.length} 个 CLI 已全部产出结果`
        run.endedAt = Date.now()
        this.settleOutgoing(runtime, node)
        this.persist(runtime)
        this.emitState(runtime)
        void this.advance(runtime.state.workspaceSessionId)
        return
      }
      if (snap.nextAction === 'retry' || snap.nextAction === 'report-failure') {
        this.stopPoll(runtime)
        const reasons = snap.targets
          .filter((target) => target.state === 'failed')
          .map((target) => `${target.label}：${target.error ?? '未写出结果文件'}`)
        run.status = 'failed'
        run.error = reasons.join('；') || '子任务失败'
        run.endedAt = Date.now()
        this.persist(runtime)
        this.emitState(runtime)
        return
      }
      if (snap.nextAction === 'stop') {
        this.stopPoll(runtime)
        run.status = 'failed'
        run.error = '子任务已随主会话结束'
        run.endedAt = Date.now()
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
    targets: ChildTargetStatus[]
  ): { files: string[]; autoFiles: string[]; byTarget: Record<string, string>; error?: string } {
    const targetByProfile = new Map((node.cli?.targets ?? []).map((target) => [target.profileId, target]))
    const taskDir = this.flowDir(runtime.state.workDir, runtime.state.workspaceSessionId)
    const files: string[] = []
    const autoFiles: string[] = []
    const byTarget: Record<string, string> = {}
    for (const target of targets) {
      const resultFile = target.resultFile
      if (!resultFile) continue
      const config = targetByProfile.get(target.profileId)
      const outputPath = this.resolveOutputPath(taskDir, config?.outputFile ?? '')
      if (!outputPath) {
        if (!autoFiles.includes(resultFile)) autoFiles.push(resultFile)
        continue
      }
      let delivered = outputPath
      try {
        mkdirSync(dirname(outputPath), { recursive: true })
        copyFileSync(resultFile, outputPath)
      } catch (error) {
        return {
          files: [],
          autoFiles: [],
          byTarget: {},
          error: `复制固定产出文档失败（${outputPath}）：${this.message(error)}`
        }
      }
      if (!files.includes(delivered)) files.push(delivered)
      // 只有固定产出文档才能被后续节点按目标引用
      if (config) byTarget[config.id] = delivered
    }
    return { files, autoFiles, byTarget }
  }

  /** 用户下发的流程任务输入文档：只给节点子 CLI 阅读，主 CLI 全程看不到任务正文 */
  private renderInputDoc(text: string): string {
    return [
      '# 流程任务输入',
      '',
      '下面是用户随本次编排启动下发的任务正文。执行本节点时以这份输入为准，结合本节点任务说明完成自己那一步。',
      '',
      text.trim(),
      ''
    ].join('\n')
  }

  /** 固定产出必须落在本次任务目录（flow/）内；越界、空值或与运行文件同名返回 null（按未配置处理） */
  private resolveOutputPath(taskDir: string, value: string): string | null {    const rel = normalizeDocPath(value)
    if (!rel) return null
    const base = resolve(taskDir)
    const abs = resolve(base, rel)
    const inside = relative(base, abs)
    if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) return null
    if (/^(snapshot\.json|run\.json|flow\.md|node-\d+\.md)$/i.test(inside.replace(/\\/g, '/'))) return null
    return abs
  }

  /** 总结节点：把指令与全部结果文件路径退避重试地投给主终端，然后等上报 */
  private async dispatchSummary(runtime: SessionRuntime, node: FlowNode, run: FlowNodeRun): Promise<void> {
    run.status = 'running'
    run.startedAt = Date.now()
    run.message = '正在把总结指令发给主 CLI'
    run.error = undefined
    runtime.baseline = this.memoryBaseline(runtime.state.workDir)
    const seq = this.stepNumber(runtime, node.id)
    const digest = this.collectResultDigest(runtime)
    const cfg = loadConfig()
    // 写入端点只随「默认注入里的 memory 项」进主 CLI 的启动提示，开关没开就别让总结去写
    const memoryWriteEnabled = memoryInjectionEnabled(cfg)
    const statusFile = `${workspaceRelativePath(runtime.state.workspaceSessionId).replace(/\\/g, '/')}/flow/status.json`
    const text = [
      `[MyClis 编排] 第 ${seq} 步：${node.title}。nodeId=${node.id}。`,
      node.summary?.prompt ?? '',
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
      if (!this.terminals.get(runtime.mainTermId)) {
        this.failRunning(runtime, run, '主会话已结束，总结没有完成')
        return
      }
      const limit = Math.max(5, loadConfig().review.flowNodeTimeoutMinutes) * 60_000
      const startedAt = run.startedAt ?? Date.now()
      if (Date.now() - startedAt < limit) return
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
    this.clearTimers(runtime)
    if (run.runId) this.runner.abort(run.runId)
    run.runId = undefined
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
    this.persist(runtime)
    this.emitState(runtime)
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
    this.emit({ ...runtime.state, nodes: { ...runtime.state.nodes } })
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

/** resolve 之后找回 workspaceSessionId：state 里存着，避免再走一次 pty 映射 */
function workspaceSessionIdOf(runtime: SessionRuntime): string {
  return runtime.state.workspaceSessionId
}
