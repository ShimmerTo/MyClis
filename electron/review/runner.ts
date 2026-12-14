import { existsSync, mkdirSync, statSync } from 'fs'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'path'
import {
  BUBBLE_HOLD_CAP_MS,
  BUBBLE_HOLD_TOTAL_CAP_MS,
  MAX_CHILD_RETRIES,
  POLL_INTERVAL_MIN_MINUTES,
  POLL_INTERVAL_MAX_MINUTES,
  WIN_DIALECT,
  WSL_DIALECT,
  WSL_HOST_DIALECT
} from '../../shared/types'
import type {
  ChildFailure,
  ChildControlEntry,
  HistoryChild,
  CliConfig,
  OutputProducer,
  RetryResponse,
  RunSnapshot,
  TerminalInfo,
  TerminalKind,
  TriggerKind,
  TriggerRequest,
  TriggerResponse,
  TriggerTarget
} from '../../shared/types'
import { permissionLabelOf, profileLabel } from '../../shared/profile'
import { latestHistoryChildren } from '../../shared/children'
import { buildMemoryReadInjection, memoryInjectionEnabled } from '../../shared/skillPrompts'
import { getCliBin } from '../cli/detect'
import { buildLaunch, tuningOf } from '../cli/launch'
import { envForShell, envLabelOf, probeBridgeFromWsl, sameWorkDir, shellPath, type CliEnv } from '../cli/env'
import type { CliAdapter } from '../cli/types'
import { getAdapter } from '../cli/registry'
import { loadConfig } from '../config/store'
import { piExtensionPath } from '../hooks/managed'
import { PROMPT_LEAD, removePromptFile, writePromptFile } from '../prompts/promptFile'
import { ensureSessionWorkspace, writeBootScript } from '../sessions/workspace'
import { repairWorktreeGitDir } from '../git/worktree'
import { toShellLine } from '../util'
import { bridgePort } from '../bridge/server'
import type { TerminalManager } from '../pty/terminals'
import type { HistoryStore } from '../sessions/history'
import type { OutputStore } from '../outputs/store'
import { abortRun, canRetry, hasWaiter, markTarget, newRun, nextAction, snapshot, trackRun, waitForChange } from './runs'
import type { ChildSpec, RunRecord, TargetRecord, WaitEnd } from './runs'

/** 子任务状态变化后唤醒主 CLI 的最短间隔（毫秒） */
const NUDGE_COOLDOWN_MS = 60_000
/**
 * ended 之后仍要求终端（pty）静默这么久才判失败（毫秒）。
 * SessionEnd 可能来自压缩/嵌套会话误报，真正还在跑的 CLI 会继续吐输出；
 * 45 秒覆盖二十多个轮询周期，也远大于正常思考/工具间隙，结果文件在此期间落盘仍算完成。
 * 只读 pty 输出时间：hook 心跳不能把失败判定提前，也不能把死会话续命。
 */
const ENDED_QUIET_MS = 45_000
/** 判失败后继续低频复查结果文件的时长与间隔：晚到的成功要能自动翻回来（用户问题 4） */
const LATE_RESULT_MS = 60_000
const LATE_RESULT_POLL_MS = 5_000

/**
 * 触发执行器：bridge 收到 /trigger/{design|write|review|custom|team} 后，
 * 按主会话启动时的任务分配快照打开右侧子终端，并一直盯着结果 md 落盘。
 *
 * 每个 run 是一本台账：/status 查快照、/wait 阻塞等变化、/retry 重开失败的子任务。
 * 台账只放在内存里 —— 主终端一退出 run 就作废，应用重启后 runId 一律失效。
 */
export class ReviewRunner {
  private runs = new Map<string, RunRecord>()
  /** termId -> 归属的 run/目标，重开与「终端已退出仍能重试」都靠它 */
  private termIndex = new Map<string, { runId: string; profileId: string }>()
  /** termId -> 结果文件轮询定时器 */
  private watching = new Map<string, NodeJS.Timeout>()
  /** termId -> 判失败后对晚到结果文件的低频复查（成功则自动翻回完成） */
  private lateWatches = new Map<string, NodeJS.Timeout>()
  /** runId -> 上次提醒主 CLI 的时刻 */
  private nudgedAt = new Map<string, number>()
  private resuming = new Set<string>()

  /**
   * 子 CLI 也要带上报扩展（pi 这类只能靠 -e 加载的），开关关掉就不传。
   * 每次启动现取路径：userData 目录不变，但脚本可能刚被卸载删掉。
   */
  private hookScript(env: CliEnv): string | undefined {
    return loadConfig().agentHooks.enabled ? piExtensionPath(env) : undefined
  }

  /**
   * 子 CLI 的长期记忆检索注入：子任务开工前先读本项目与全局的防错规则，
   * 归档则统一留给主 CLI 在总结步骤完成，避免多个子终端各写一份重复总结。
   * 只给支持追加系统提示的 CLI —— agy 的注入点是全局 rules 文件，
   * 子终端写进去会覆盖主 CLI 的编排协议，宁可不注入。
   */
  private async memoryPrompt(env: CliEnv, adapter: CliAdapter, workDir: string): Promise<string | undefined> {
    // 与主 CLI 的写入引导、编排总结共用同一道双层门禁：总开关 + 默认注入里的 memory 项
    if (!memoryInjectionEnabled(loadConfig())) return undefined
    if (adapter.rulesFile) return undefined
    const port = bridgePort()
    if (!port) {
      console.warn('子 CLI 记忆检索注入已跳过：bridge 尚未启动')
      return undefined
    }
    let dialect = WIN_DIALECT
    if (env.runtime === 'wsl') {
      // 探测已经算好了失败原因：打不通就别再注入必然失败的 curl 指引
      const probe = await probeBridgeFromWsl(env, port)
      if (!probe.ok) {
        console.warn(`子 CLI 记忆检索注入已跳过：${probe.reason ?? '发行版内访问不到本机 bridge'}`)
        return undefined
      }
      dialect = probe.runner === 'curl.exe' ? WSL_HOST_DIALECT : WSL_DIALECT
    }
    return buildMemoryReadInjection(`http://127.0.0.1:${port}`, workDir, dialect)
  }

  /**
   * 子终端跑在哪个环境：跟着主会话的终端选择走。
   * 同一个 CLI 在 Windows 和发行版里是两套各自独立的安装，取错边就是「路径不存在」。
   */
  private async envOf(shell: TerminalKind, wslDistro?: string): Promise<CliEnv> {
    const env = await envForShell(shell, wslDistro ?? '')
    if (!env) throw new Error('本机没有可用的 WSL 发行版，无法在 WSL 里启动子 CLI，请在设置里切回 PowerShell')
    if (env.resolveError) throw new Error(env.resolveError)
    return env
  }

  constructor(
    private manager: TerminalManager,
    private history: HistoryStore,
    private outputs?: OutputStore
  ) {
    // 主终端退出 = 这次 run 没人盯了：立刻作废并唤醒所有 /wait，避免重试无限拉起。
    manager.onTerminalExit((info, runtime) => {
      const link = this.termIndex.get(info.id)
      const target = link ? this.runs.get(link.runId)?.targets.get(link.profileId) : undefined
      if (target) target.submissionUncertain = !!runtime.submissionUncertain
      this.termIndex.delete(info.id)
      if (info.role !== 'main') return
      for (const run of this.runs.values()) {
        if (run.mainTermId !== info.id) continue
        abortRun(run)
        for (const target of run.targets.values()) {
          this.stopWatch(target.termId)
          this.stopLateWatch(target.termId)
        }
        this.nudgedAt.delete(run.runId)
      }
    })
  }

  /** 历史换绑之后同步迁移台账和原 spec 对象；异步启动、结果回调及重试都读取同一归属。 */
  reparentChildren(oldId: string, newId: string, workspaceSessionId: string): void {
    for (const run of this.runs.values()) {
      if (run.mainTermId !== oldId) continue
      run.mainTermId = newId
      for (const target of run.targets.values()) target.spec.parentTermId = newId
      // 已作废的 run 仍作废，不能因 resume 自动重启旧任务。
      this.nudgedAt.delete(run.runId)
    }
    this.manager.reparentChildren(oldId, newId, workspaceSessionId)
  }

  children(sessionId: string): ChildControlEntry[] {
    if (!this.manager.mainById(sessionId)) throw new Error('主会话已结束，请使用当前会话标识')
    return latestHistoryChildren(this.history.find(sessionId)?.children ?? []).map((child) => {
      const live = this.manager.get(child.termId)
      const link = this.termIndex.get(child.termId)
      let resumeDisabledReason: string | undefined
      try { this.resumeContext(sessionId, child.termId) } catch (error) {
        resumeDisabledReason = error instanceof Error ? error.message : '无法恢复此子会话'
      }
      return {
        termId: child.termId, cli: child.cli, profileId: child.profileId,
        profileLabel: child.profileLabel, nativeSessionId: child.nativeSessionId,
        taskKind: child.taskKind, live: !!live, resumable: !resumeDisabledReason,
        resumeDisabledReason, runId: link?.runId, resultFile: child.resultFile,
        approval: this.manager.runtimeOf(child.termId)?.approval
      }
    })
  }

  chooseApproval(sessionId: string, termId: string, approvalId: string, option: string): void {
    this.manager.chooseApproval(sessionId, termId, approvalId, option)
    const link = this.termIndex.get(termId)
    const run = link ? this.runs.get(link.runId) : undefined
    const target = link ? run?.targets.get(link.profileId) : undefined
    if (!run || !target || target.state !== 'waiting-approval') return
    target.approvalWaitMs = (target.approvalWaitMs ?? 0) + Date.now() - (target.approvalSince ?? Date.now())
    target.approvalSince = undefined
    markTarget(run, target, 'running')
  }

  private resumeContext(sessionId: string, termId: string): { main: TerminalInfo; child: HistoryChild; profile: CliConfig; key: string } {
    const main = this.manager.mainById(sessionId)
    if (!main) throw new Error('主会话已结束，请使用当前会话标识')
    const child = this.history.find(sessionId)?.children.find((item) => item.termId === termId)
    if (!child) throw new Error('此历史子 CLI 不属于当前主会话')
    if (!child.nativeSessionId) throw new Error('尚未记录原生会话标识，无法继续原对话')
    const profile = loadConfig().cliConfigs.find((item) => item.id === child.profileId && item.cli === child.cli)
    if (!profile) throw new Error('原 CLI 设置已删除或类型已变更，无法继续原对话')
    if (!getAdapter(child.cli)?.resumeArgs) throw new Error('此 CLI 不支持恢复原对话')
    const key = `${child.cli}|${child.nativeSessionId}`
    if (this.resuming.has(key)) throw new Error('此子 CLI 正在恢复，请勿重复下发')
    const live = this.manager.sessions().find((item) => item.cli === child.cli && item.nativeSessionId === child.nativeSessionId)
    if (live && (live.role !== 'child' || live.parentTermId !== sessionId ||
      (!live.done && live.runtime.phase !== 'ready') || live.runtime.approval)) {
      throw new Error('此原生会话仍在运行或等待审批，请先处理当前任务')
    }
    return { main, child, profile, key }
  }

  async resumeChild(sessionId: string, termId: string): Promise<{ termId: string }> {
    const known = this.history.find(sessionId)?.children.find((item) => item.termId === termId)
    const existing = this.manager.sessions().find((item) => item.role === 'child' && item.parentTermId === sessionId &&
      (item.id === termId || (!!known?.nativeSessionId && item.cli === known.cli && item.nativeSessionId === known.nativeSessionId)))
    if (this.manager.mainById(sessionId) && existing) return { termId: existing.id }
    const context = this.resumeContext(sessionId, termId)
    const { main, child, profile, key } = context
    const live = this.manager.sessions().find((item) => item.cli === child.cli && item.nativeSessionId === child.nativeSessionId)
    if (live) return { termId: live.id }
    this.resuming.add(key)
    try {
      const adapter = getAdapter(child.cli)!
      const env = await this.envOf(main.shell, main.wslDistro)
      const bin = await getCliBin(child.cli, env)
      if (!this.manager.mainById(sessionId)) throw new Error('主会话已结束，取消恢复子 CLI')
      if (!bin) throw new Error(`未检测到 ${envLabelOf(env)} 内可用的 ${adapter.label}`)
      if (this.manager.sessions().some((item) => item.cli === child.cli && item.nativeSessionId === child.nativeSessionId)) {
        throw new Error('原生子会话已在其它终端启动，取消重复恢复')
      }
      const launch = buildLaunch(adapter, bin, profile.model ?? '', profile.permissionMode, child.nativeSessionId,
        await this.memoryPrompt(env, adapter, main.workDir), undefined, this.hookScript(env), tuningOf(profile))
      const info = await this.manager.create({
        role: 'child', cli: child.cli, profileId: profile.id, label: this.labelOf(profile),
        permissionMode: profile.permissionMode, model: profile.model,
        workDir: main.workDir, shell: main.shell, wslDistro: main.wslDistro, cliHome: env.home, parentTermId: sessionId,
        workspaceSessionId: main.workspaceSessionId ?? main.id,
        taskKind: child.taskKind, index: child.index, nativeSessionId: launch.nativeSessionId,
        initialCommand: writeBootScript(main.workDir, main.workspaceSessionId ?? main.id, toShellLine(launch.args, main.shell), main.shell, child.nativeSessionId?.slice(0, 8)), concealBoot: true,
        handshake: adapter.startupHandshake, delivery: adapter.delivery
      })
      this.history.recordChild(sessionId, {
        termId: info.id, cli: child.cli, profileId: profile.id, profileLabel: info.profileLabel,
        nativeSessionId: info.nativeSessionId, model: info.model, taskKind: child.taskKind,
        index: child.index, startedAt: Date.now()
      })
      return { termId: info.id }
    } finally {
      this.resuming.delete(key)
    }
  }

  /** 校验主 CLI 交付的文档，按 targets（可为任意非空子集）拉起子终端。 */
  async run(kind: TriggerKind, request: TriggerRequest, options?: { runId?: string }): Promise<TriggerResponse> {
    const workDir = resolve(request.workDir.trim())
    const context = this.manager.taskContext(workDir, kind, request.session, request.commandId)
    if (!context) throw new Error(`未找到工作目录对应的主 CLI 会话：${workDir}`)
    if (kind === 'custom' || kind === 'team') {
      if (!request.targets?.length || request.targets.some((target) => !target.task?.trim())) {
        throw new Error(
          kind === 'team' ? '团队调度必须提供非空 targets 和任务指令' : '自定义命令必须提供非空 targets 和任务指令'
        )
      }
      assignTargets(context.profiles, request.targets)
    }
    if (!sameWorkDir(context.main.workDir, workDir)) {
      throw new Error('任务工作目录与指定主会话不一致，请使用该主会话的工作目录')
    }
    const resumptions = new Map<string, ReturnType<ReviewRunner['resumeContext']>>()
    const profiles = [...context.profiles]
    for (const target of request.targets ?? []) {
      if (!target.resumeTermId) continue
      if (!request.session) throw new Error('继续历史子 CLI 必须指定当前主会话 session')
      const resume = this.resumeContext(context.main.id, target.resumeTermId)
      if (resume.profile.id !== target.profileId) throw new Error('历史子 CLI 与指定的 profileId 不一致')
      resumptions.set(target.profileId, resume)
      const index = profiles.findIndex((profile) => profile.id === target.profileId)
      if ((kind === 'custom' || kind === 'team') && profiles[index].cli !== resume.profile.cli) {
        throw new Error(
          kind === 'team'
            ? '历史子 CLI 类型与团队名册的分配不一致，请重新启动主会话'
            : '历史子 CLI 类型与自定义命令的会话分配不一致，请重新启动主会话'
        )
      }
      if (index < 0) profiles.push(resume.profile)
      else if (kind !== 'custom') profiles[index] = resume.profile
    }
    if (profiles.length === 0) throw new Error('当前主会话未配置此类子任务')

    const documentPath = resolveDocument(workDir, request.documentPath)
    // 全量校验在锁定和启动之前，避免错误请求留下半批任务。
    const selected = assignTargets(profiles, request.targets)
    const taskName = sanitizeSegment(
      basename(documentPath, extname(documentPath)).replace(
        /[-_ ]?(?:方案设计文档|代码开发任务|代码检查文档|自定义命令任务|团队任务)(?:[-_ ]?总览)?$/u,
        ''
      )
    )

    const order: string[] = []
    const targets = new Map<string, TargetRecord>()
    selected.profiles.forEach((profile, i) => {
      const spec: ChildSpec = {
        workDir,
        kind,
        profileId: profile.id,
        index: i + 1,
        parentTermId: context.main.id,
        shell: context.main.shell,
        wslDistro: context.main.wslDistro,
        taskName,
        query: request.query,
        documentPath,
        ownDocs: (selected.byId.get(profile.id)?.documents ?? []).map((p) => resolveDocument(workDir, p)),
        task: selected.byId.get(profile.id)?.task,
        resumeSessionId: resumptions.get(profile.id)?.child.nativeSessionId,
        contextWindow: selected.byId.get(profile.id)?.contextWindow
      }
      order.push(profile.id)
      targets.set(profile.id, {
        profileId: profile.id,
        label: this.labelOf(profile),
        index: i + 1,
        spec,
        producer: producerOf(profile),
        state: 'launching',
        launches: 1,
        startedAt: Date.now()
      })
    })

    const run = newRun({
      kind,
      workDir,
      mainTermId: context.main.id,
      order,
      targets,
      silent: request.silent === true,
      runId: options?.runId
    })
    trackRun(this.runs, run)
    for (const resume of resumptions.values()) this.resuming.add(resume.key)
    try {
      await Promise.all(selected.profiles.map((profile) => this.launchInto(run, targets.get(profile.id)!, profile, true)))
    } finally {
      for (const resume of resumptions.values()) this.resuming.delete(resume.key)
    }

    const snap = snapshot(run)
    return {
      count: snap.targets.filter((target) => target.termId).length,
      requested: selected.profiles.length,
      launched: snap.targets.filter((target) => target.termId).length,
      runId: run.runId,
      nextAction: snap.nextAction,
      resultFiles: snap.targets.flatMap((target) => (target.termId && target.resultFile ? [target.resultFile] : [])),
      tasks: snap.targets
    }
  }

  /** 某次 run 的即时快照；runId 不属于本次运行（含应用重启）时回 null */
  status(runId: string): RunSnapshot | null {
    const run = this.runs.get(runId)
    return run ? snapshot(run) : null
  }

  /**
   * 编排引擎中断：作废整次 run 并停掉结果文件看护。
   * 不杀子终端：现场与「续跑某个子 CLI」的能力都要留给用户排查。
   */
  abort(runId: string): RunSnapshot | null {
    const run = this.runs.get(runId)
    if (!run) return null
    abortRun(run)
    for (const target of run.targets.values()) {
      this.stopWatch(target.termId)
      this.stopLateWatch(target.termId)
      this.clearTargetHolds(target)
    }
    this.nudgedAt.delete(run.runId)
    return snapshot(run)
  }

  /** 无变化时按配置挂起，完成、失败或审批仍立即返回。 */
  async wait(runId: string, timeoutMs: number, signal: AbortSignal): Promise<RunSnapshot | null> {
    const run = this.runs.get(runId)
    if (!run) return null
    // 已经有待办（失败待重试 / 全部完成 / 已作废）就不占用连接，直接回当前快照
    if (run.abortedAt || nextAction(run) !== 'wait') {
      return snapshot(run, { changed: true, reason: 'immediate' })
    }
    const end: WaitEnd = await waitForChange(run, clampWait(timeoutMs), signal)
    if (end === 'aborted') return snapshot(run)
    return snapshot(run, { changed: end === 'transition', reason: end === 'transition' ? 'transition' : 'timeout' })
  }

  /** 重开当前失败且没超过重试上限的子任务；同一目标最多重试 MAX_CHILD_RETRIES 次 */
  async retry(runId: string): Promise<RetryResponse | null> {
    const run = this.runs.get(runId)
    if (!run) return null
    const retried: string[] = []
    const skipped: { profileId: string; reason: string }[] = []
    if (run.abortedAt) return { ...snapshot(run), retried, skipped }

    const plan: TargetRecord[] = []
    for (const id of run.order) {
      const target = run.targets.get(id)
      if (!target || target.state !== 'failed') continue
      // 超时判失败之后结果文件才写出来的情况：直接算完成，别白跑一遍
      if (target.resultFile && existsSync(target.resultFile)) {
        this.finishTarget(run, target)
        continue
      }
      if (!canRetry(target)) {
        const reason = target.submissionUncertain
          ? target.error ?? '任务已提交但接收未确认，请核查结果后重新发起任务'
          : `重试次数已用完（每个子任务最多 ${MAX_CHILD_RETRIES} 次）`
        skipped.push({ profileId: id, reason })
        continue
      }
      // 同步翻转，先于任何 await —— 并发的两次 /retry 不会重复消耗次数
      target.launches += 1
      target.startedAt = Date.now()
      this.resetTargetHolds(target)
      markTarget(run, target, 'launching', { failure: undefined, error: undefined, resultFile: undefined })
      plan.push(target)
    }

    await Promise.all(
      plan.map(async (target) => {
        const profile = loadConfig().cliConfigs.find((item) => item.id === target.profileId)
        if (!profile) {
          this.failTarget(run, target, 'launch', `CLI 设置已不存在：${target.profileId}`)
          return
        }
        if (await this.launchInto(run, target, profile)) retried.push(target.profileId)
      })
    )
    return { ...snapshot(run), retried, skipped }
  }

  retryPrompt(id: string): void {
    const link = this.termIndex.get(id)
    const run = link ? this.runs.get(link.runId) : undefined
    const target = link ? run?.targets.get(link.profileId) : undefined
    if (!run || !target || run.abortedAt || target.termId !== id || target.state === 'done') return
    if (!this.manager.get(run.mainTermId) || !this.manager.retryPrompt(id)) return
    this.stopWatch(id)
    this.stopLateWatch(id)
    target.startedAt = Date.now()
    this.resetTargetHolds(target)
    target.submissionUncertain = false
    markTarget(run, target, 'running', { failure: undefined, error: undefined })
    this.watchTarget(run, target)
  }

  /**
   * 关闭一个子终端，并按原参数重开一个（同工作目录、同 CLI 档案、同一条任务指令）。
   * 结果文件换新的时间戳：上一轮的结果留在历史与输出抽屉里不被覆盖，
   * 新一轮也不会因为老结果文件还在就被立刻判成「已完成」。
   * 旧进程坏死后（卡在弹窗、没进输入框）占着会话与锁不放，必须先杀再拉，
   * 否则新进程会跟着一起卡死；拉不起来就按 launch 失败记进台账。
   * 人工重开不拒绝，但一样计入重试次数，保证 /status 里的 retries 是真实值。
   */
  async restart(id: string): Promise<void> {
    const link = this.termIndex.get(id)
    if (!link) {
      const info = this.manager.get(id)
      const parentId = info?.parentTermId
      const child = parentId ? this.history.find(parentId)?.children.find((item) => item.termId === id) : undefined
      if (!parentId || !child?.nativeSessionId || !this.manager.mainById(parentId)) {
        throw new Error('此子终端没有可恢复的原生会话，无法重开')
      }
      if (!loadConfig().cliConfigs.some((profile) => profile.id === child.profileId && profile.cli === child.cli)) {
        throw new Error('原 CLI 设置已删除或类型已变更，无法重开')
      }
      this.manager.kill(id)
      await this.resumeChild(parentId, id)
      return
    }
    const run = this.runs.get(link.runId)
    const target = run?.targets.get(link.profileId)
    if (!run || !target) throw new Error('这个终端所属的子任务已经不在台账里，无法重开')
    if (run.abortedAt || !this.manager.get(run.mainTermId)) throw new Error('主会话已结束，无法重开子任务')
    const profile = loadConfig().cliConfigs.find((item) => item.id === target.profileId)
    if (!profile) throw new Error(`CLI 设置已不存在：${target.profileId}`)
    target.launches += 1
    target.startedAt = Date.now()
    this.resetTargetHolds(target)
    markTarget(run, target, 'launching', { failure: undefined, error: undefined, resultFile: undefined })
    await this.launchInto(run, target, profile)
  }

  /**
   * 拉一个子终端进台账：先把上一轮那个杀掉（坏死的进程会连累新进程一起卡住），
   * 成功则登记 termIndex、起结果文件监听；失败只写进台账（failure=launch），
   * 不抛给调用方 —— 一个目标拉不起来不该影响整批。
   */
  private async launchInto(run: RunRecord, target: TargetRecord, profile: CliConfig, resumeReserved = false): Promise<boolean> {
    if (run.abortedAt || !this.manager.get(run.mainTermId)) return false
    const key = target.spec.resumeSessionId ? `${profile.cli}|${target.spec.resumeSessionId}` : undefined
    if (key && !resumeReserved && this.resuming.has(key)) {
      this.failTarget(run, target, 'launch', '此子 CLI 正在恢复，请勿重复下发')
      return false
    }
    if (key && !resumeReserved) this.resuming.add(key)
    target.submissionUncertain = false
    target.approvalSince = undefined
    target.approvalWaitMs = 0
    const previous = target.termId
    if (previous) {
      this.termIndex.delete(previous)
      this.stopWatch(previous)
      this.stopLateWatch(previous)
      target.termId = undefined
      this.manager.kill(previous)
    }
    try {
      const { info, resultFile } = await this.launchChild(target.spec, profile, run.runId)
      if (run.abortedAt || !this.manager.get(run.mainTermId)) {
        this.manager.kill(info.id)
        return false
      }
      target.termId = info.id
      target.resultFile = resultFile
      target.producer = producerOf(profile)
      this.termIndex.set(info.id, { runId: run.runId, profileId: target.profileId })
      markTarget(run, target, 'running', { failure: undefined, error: undefined })
      this.watchTarget(run, target)
      return true
    } catch (error) {
      this.failTarget(run, target, 'launch', error instanceof Error ? error.message : String(error))
      return false
    } finally {
      if (key && !resumeReserved) this.resuming.delete(key)
    }
  }

  /** 拉起一个子终端；首拉与重试共用这一条路径 */
  private async launchChild(
    spec: ChildSpec,
    profile: CliConfig,
    runId?: string
  ): Promise<{ info: TerminalInfo; resultFile: string }> {
    repairWorktreeGitDir(spec.workDir)
    const adapter = getAdapter(profile.cli)
    if (!adapter) throw new Error('未注册 CLI 适配器')
    const env = await this.envOf(spec.shell, spec.wslDistro)
    const bin = await getCliBin(profile.cli, env)
    if (!this.manager.get(spec.parentTermId)) throw new Error('主会话已结束，取消启动子任务')
    if (!bin) throw new Error(`未检测到 ${envLabelOf(env)} 内可用的 ${adapter.label}`)
    if (spec.resumeSessionId) {
      const live = this.manager.sessions().find((item) => item.cli === profile.cli && item.nativeSessionId === spec.resumeSessionId)
      if (live) {
        if (live.role !== 'child' || live.parentTermId !== spec.parentTermId ||
          (!live.done && live.runtime.phase !== 'ready') || live.runtime.approval) {
          throw new Error('原生子会话仍在运行，取消重复启动')
        }
        this.manager.kill(live.id)
      }
    }
    const label = this.labelOf(profile)
    const resultFile = this.resultPath(spec, label)
    // 提示里的路径写给这个环境里的 CLI 看：发行版里 `D:\a` 读不到，得是 /mnt/d/a；
    // 结果文件仍按 Windows 路径落盘与轮询（同一个物理文件）。
    const prompt = childPrompt(
      spec.kind,
      spec.query,
      shellPath(spec.documentPath, env.runtime),
      spec.ownDocs.map((p) => shellPath(p, env.runtime)),
      spec.task,
      shellPath(resultFile, env.runtime)
    )
    // 层1 投递：正文写进工作目录内的临时文件，命令行只带引导语和相对路径
    const main = this.manager.mainById(spec.parentTermId)!
    const workspaceSessionId = main.workspaceSessionId ?? main.id
    const promptFile = adapter.delivery?.initialPromptArgs ? writePromptFile(spec.workDir, prompt, workspaceSessionId) : undefined
    const launch = buildLaunch(
      adapter,
      bin,
      profile.model ?? '',
      profile.permissionMode,
      spec.resumeSessionId,
      await this.memoryPrompt(env, adapter, spec.workDir),
      promptFile ? { file: promptFile.rel, lead: PROMPT_LEAD } : undefined,
      this.hookScript(env),
      tuningOf(profile, spec.contextWindow)
    )
    let info
    try {
      info = await this.manager.create({
        role: 'child',
        profileId: profile.id,
        permissionMode: profile.permissionMode,
        label,
        taskKind: spec.kind,
        index: spec.index,
        cli: profile.cli,
        model: profile.model,
        workDir: spec.workDir,
        shell: spec.shell,
        wslDistro: spec.wslDistro,
        cliHome: env.home,
        initialCommand: writeBootScript(spec.workDir, workspaceSessionId, toShellLine(launch.args, spec.shell), spec.shell, launch.nativeSessionId?.slice(0, 8)),
        concealBoot: true,
        nativeSessionId: launch.nativeSessionId,
        parentTermId: spec.parentTermId,
        runId,
        workspaceSessionId,
        autoPrompt: prompt,
        handshake: adapter.startupHandshake,
        delivery: adapter.delivery,
        promptFile: promptFile?.abs
      })
    } catch (error) {
      // 子终端没拉起来时临时文件不能留在用户仓库里
      removePromptFile(promptFile?.abs)
      throw error
    }
    this.history.recordChild(spec.parentTermId, {
      termId: info.id,
      nativeSessionId: info.nativeSessionId,
      profileId: profile.id,
      profileLabel: info.profileLabel,
      // 子终端就是用这个档案的 CLI 起的，info.cli 在类型上还可能是纯 shell
      cli: profile.cli,
      model: info.model,
      taskKind: spec.kind,
      index: spec.index,
      resultFile,
      startedAt: Date.now()
    })
    return { info, resultFile }
  }

  /** 本次任务的结果文件路径：任务名 + 类型 + 时间戳 + 档案名 + 序号 */
  private resultPath(spec: ChildSpec, label: string): string {
    const main = this.manager.mainById(spec.parentTermId)
    if (!main) throw new Error('主会话已结束')
    const resultsDir = join(ensureSessionWorkspace(spec.workDir, main.workspaceSessionId ?? main.id), 'results')
    mkdirSync(resultsDir, { recursive: true })
    const resultLabel = { design: '方案校验', write: '代码编写', review: '代码检查', custom: '自定义命令', team: '团队任务' }[spec.kind]
    return join(
      resultsDir,
      `${spec.taskName}-${resultLabel}-${timestamp()}-${sanitizeSegment(label)}-${spec.index}.md`
    )
  }

  private labelOf(profile: CliConfig): string {
    const adapter = getAdapter(profile.cli)
    return adapter
      ? profileLabel(profile, adapter.label, permissionLabelOf(adapter.permissionOptions, profile.permissionMode))
      : profile.cli
  }

  private timeoutMs(): number {
    return loadConfig().review.childTimeoutMinutes * 60_000
  }

  /**
   * 气泡等待开始：按引擎预留的 quotaMs 给该子终端挂一段超时顺延。
   * 同一终端上并存的多个气泡只增 refs（并集计时，不叠加）；
   * 额度判断与结算都在引擎，这里只做执行侧的实时扣除。
   */
  holdTimeout(runId: string, termId: string, quotaMs: number): void {
    const target = this.targetOf(runId, termId)
    if (!target) return
    target.timeoutHoldRefs = (target.timeoutHoldRefs ?? 0) + 1
    if (target.timeoutHoldRefs === 1) {
      target.timeoutHoldSince = Date.now()
      target.timeoutHoldQuotaMs = Math.max(0, Math.min(quotaMs, BUBBLE_HOLD_CAP_MS))
    }
  }

  /**
   * 气泡等待结束：refs 归零时把引擎给的 credit 幂等累加。
   * refs 已为 0 时直接返回，不重复累加、不扣成负数。
   */
  releaseTimeout(runId: string, termId: string, creditMs: number): void {
    const target = this.targetOf(runId, termId)
    if (!target) return
    const refs = target.timeoutHoldRefs ?? 0
    if (refs <= 0) return
    target.timeoutHoldRefs = refs - 1
    if (target.timeoutHoldRefs > 0) return
    target.timeoutHoldMs = (target.timeoutHoldMs ?? 0) + Math.max(0, creditMs)
    target.timeoutHoldSince = undefined
    target.timeoutHoldQuotaMs = undefined
  }

  /** 子终端真正结束：马上停扣，credit 由引擎按自己的账本补记 */
  private clearTargetHolds(target: TargetRecord): void {
    target.timeoutHoldRefs = 0
    target.timeoutHoldSince = undefined
    target.timeoutHoldQuotaMs = undefined
  }

  /** 开始新一次拉起：上一轮的顺延扣除随 startedAt 一起归零，额度由引擎按新 attempt 重新预留 */
  private resetTargetHolds(target: TargetRecord): void {
    this.clearTargetHolds(target)
    target.timeoutHoldMs = 0
  }

  private targetOf(runId: string, termId: string): TargetRecord | undefined {
    const run = this.runs.get(runId)
    if (!run) return undefined
    for (const target of run.targets.values()) {
      if (target.termId === termId) return target
    }
    return undefined
  }

  /**
   * 监听结果文件与子终端本身：出结果、进程提前退出、任务没投递进输入框、超过设定时间没结果，
   * 四种结局都要落成台账里的终态，主 CLI 才能靠 /wait 被唤醒并决定重试还是放弃。
   */
  private watchTarget(run: RunRecord, target: TargetRecord): void {
    const termId = target.termId
    const resultFile = target.resultFile
    if (!termId || !resultFile) return
    mkdirSync(join(resultFile, '..'), { recursive: true })
    const timer = setInterval(() => {
      if (run.abortedAt) {
        this.stopWatch(termId)
        return
      }
      if (existsSync(resultFile)) {
        this.finishTarget(run, target)
        return
      }
      if (!this.manager.get(termId)) {
        // 终端提前退出不等于任务完成；recordExit 已负责写 endedAt，这里只标失败。
        this.failTarget(run, target, 'exit', '子 CLI 已经退出，但没写出结果文件')
        return
      }
      const runtime = this.manager.runtimeOf(termId)
      // CLI 会话已结束（SessionEnd hook 报的）但 pty 还挂着 shell：等输出静默永远等不来。
      // 不过 SessionEnd 可能是误报（压缩、嵌套会话），而真正还在跑的 CLI 会继续吐输出，
      // 所以只有 ended 且终端确实安静下来才判失败；期间结果文件落盘仍算完成。
      if (runtime?.phase === 'ended') {
        // 只认 pty 输出时间：hook 心跳（尤其是 SessionEnd 自己）不能冒充「CLI 还在干活」，
        // 也不能因为 hook 刚刷新过就反过来拖长静默窗。
        const lastOutputAt = this.manager.lastPtyOutputAtOf(termId)
        const quietFor = lastOutputAt === undefined ? Number.POSITIVE_INFINITY : Date.now() - lastOutputAt
        if (quietFor >= ENDED_QUIET_MS) {
          this.failTarget(run, target, 'exit', '子 CLI 会话已结束，但没写出结果文件')
        }
        return
      }
      target.submissionUncertain = !!runtime?.submissionUncertain
      if (runtime?.approval) {
        target.approvalSince ??= Date.now()
        if (target.approval?.id !== runtime.approval.id) {
          target.approval = runtime.approval
          markTarget(run, target, 'waiting-approval')
          this.nudgeMain(run)
        }
        return
      }
      if (target.state === 'waiting-approval') {
        target.approvalWaitMs = (target.approvalWaitMs ?? 0) + Date.now() - (target.approvalSince ?? Date.now())
        target.approvalSince = undefined
        markTarget(run, target, 'running')
      }
      if (runtime?.phase === 'error') {
        this.failTarget(run, target, 'delivery', runtime.message ?? '任务没能投递进 CLI 输入框')
        return
      }
      const now = Date.now()
      // 气泡等待期间暂停超时计时：已结算的准入量 + 本段活跃扣除，整体再按节点累计上限封顶
      const active = target.timeoutHoldSince
        ? Math.min(
            now - target.timeoutHoldSince,
            BUBBLE_HOLD_CAP_MS,
            target.timeoutHoldQuotaMs ?? BUBBLE_HOLD_CAP_MS
          )
        : 0
      const paused = Math.min((target.timeoutHoldMs ?? 0) + active, BUBBLE_HOLD_TOTAL_CAP_MS)
      const elapsed = now - target.startedAt - (target.approvalWaitMs ?? 0) - paused
      if (elapsed > this.timeoutMs()) {
        this.failTarget(
          run,
          target,
          'timeout',
          `拉起后 ${Math.round(elapsed / 60_000)} 分钟仍没有写出结果文件（超时上限 ${loadConfig().review.childTimeoutMinutes} 分钟）`
        )
      }
    }, 2000)
    this.watching.set(termId, timer)
  }

  private stopWatch(termId?: string): void {
    if (!termId) return
    const timer = this.watching.get(termId)
    if (timer) clearInterval(timer)
    this.watching.delete(termId)
  }

  private finishTarget(run: RunRecord, target: TargetRecord): void {
    const termId = target.termId
    const resultFile = target.resultFile
    if (!termId || !resultFile) return
    this.stopWatch(termId)
    this.stopLateWatch(termId)
    this.clearTargetHolds(target)
    this.manager.markDone(termId, resultFile)
    this.history.recordDone(termId, resultFile)
    markTarget(run, target, 'done', { resultFile, failure: undefined, error: undefined })
    if (target.spec.parentTermId) {
      // 产物名统一成「任务名 结果类型+序号」：结果文件名带时间戳与 CLI 名，不适合直接展示
      const label = `${target.spec.taskName} ${OUTPUT_RESULT_NAME[target.spec.kind]}${target.index}`
      try {
        this.outputs?.publishReviewer(target.spec.parentTermId, {
          title: label,
          file: resultFile,
          label,
          producer: target.producer
        })
      } catch (error) {
        // 输出抽屉失败不能影响任务完成事实；保留 resultFile，供终端与历史页继续访问。
        console.error('发布 reviewer 输出失败', error)
      }
    }
    this.nudgeMain(run)
  }

  private failTarget(run: RunRecord, target: TargetRecord, failure: ChildFailure, error: string): void {
    this.stopWatch(target.termId)
    this.clearTargetHolds(target)
    const recovery = failure === 'exit' ? '请核查结果后重新发起任务' : '请核查终端与结果后手动重开'
    const message = target.submissionUncertain
      ? `${error}；任务已提交但接收未确认，已停止自动重试，${recovery}`
      : error
    markTarget(run, target, 'failed', { failure, error: message })
    // 判失败不等于产物不会来：SessionEnd 误报、超时后 CLI 才收尾都会晚到结果文件。
    // 保留一段低频复查，文件落盘就自动翻回完成，用户不必凭猜测重跑一遍。
    if (failure === 'exit' || failure === 'timeout' || failure === 'delivery') {
      this.startLateWatch(run, target)
    }
    this.nudgeMain(run)
  }

  /**
   * 判失败后继续低频观察结果文件：晚到的成功自动翻回完成。
   * 只观察一个短窗口（LATE_RESULT_MS），过了仍没产物就保持失败，交给用户决定重试或放弃。
   */
  private startLateWatch(run: RunRecord, target: TargetRecord): void {
    const termId = target.termId
    const resultFile = target.resultFile
    if (!termId || !resultFile || this.lateWatches.has(termId)) return
    const until = Date.now() + LATE_RESULT_MS
    const timer = setInterval(() => {
      if (run.abortedAt || target.state !== 'failed' || Date.now() > until) {
        this.stopLateWatch(termId)
        return
      }
      if (!existsSync(resultFile)) return
      this.stopLateWatch(termId)
      this.finishTarget(run, target)
    }, LATE_RESULT_POLL_MS)
    timer.unref?.()
    this.lateWatches.set(termId, timer)
  }

  private stopLateWatch(termId?: string): void {
    if (!termId) return
    const timer = this.lateWatches.get(termId)
    if (timer) clearInterval(timer)
    this.lateWatches.delete(termId)
  }

  /**
   * 用户在子终端里按 Esc / Ctrl+C：台账要从「还在跑」立即收敛，
   * 否则主 CLI 的 /wait 会一直挂到超时，界面上也一直转圈。
   * 返回是否认领了这个终端（编排主终端归引擎管，不该在这里落失败）。
   */
  userInterrupted(termId: string): boolean {
    const link = this.termIndex.get(termId)
    const run = link ? this.runs.get(link.runId) : undefined
    const target = link ? run?.targets.get(link.profileId) : undefined
    if (!run || !target || run.abortedAt || target.termId !== termId) return false
    if (target.state === 'done' || target.state === 'failed') return true
    this.failTarget(run, target, 'exit', '子任务已被用户中断，但没写出结果文件')
    return true
  }

  /**
   * 子任务有变化时把主 CLI 叫起来看：/wait 在挂起时不需要打扰（它本来就会被唤醒），
   * 只有主 CLI 已经离开循环、终端也安静下来时，才补一条极短的提醒。
   * 提醒失败（终端正忙、回显没确认）什么都不做 —— 它下次自己 /status 也能看到。
   */
  private nudgeMain(run: RunRecord): void {
    if (run.abortedAt) return
    // 编排引擎的 run 由引擎自己轮询判定，不能让 runner 把无关的 runId 塞回主 CLI
    if (run.silent) return
    const now = Date.now()
    if (now - (this.nudgedAt.get(run.runId) ?? 0) < NUDGE_COOLDOWN_MS) return
    if (this.mainIsWaiting(run.mainTermId)) return
    const snap = snapshot(run)
    const done = snap.targets.filter((target) => target.state === 'done').length
    const failed = snap.targets.filter((target) => target.state === 'failed').length
    // 两个环境都用 curl.exe：发行版里自己的 curl 打 127.0.0.1 打不到宿主上的 bridge（NAT 网络），
    // 只有 Windows 的 curl.exe 认的是宿主回环 —— 写 curl 的话这行提醒等于给了一条永远查不到的命令。
    const curl = 'curl.exe'
    const text =
      `[clichilds] 本次子任务有更新（完成 ${done} / 失败 ${failed}）。` +
      `请执行 ${curl} -sS http://127.0.0.1:${bridgePort()}/status/${run.runId} 查看状态，` +
      `并按返回的 nextAction 继续处理；全部完成或无法继续时才结束本轮回复。`
    if (this.manager.nudge(run.mainTermId, text)) this.nudgedAt.set(run.runId, now)
  }

  private mainIsWaiting(mainTermId: string): boolean {
    for (const run of this.runs.values()) {
      if (run.mainTermId === mainTermId && hasWaiter(run)) return true
    }
    return false
  }
}

/** 主 CLI 交付的文档一律要落在工作目录内，且是真实存在的 Markdown 文件。 */
function resolveDocument(workDir: string, given: string): string {
  const path = resolve(isAbsolute(given) ? given : join(workDir, given))
  const rel = relative(workDir, path)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`任务文档必须位于当前工作目录内：${path}`)
  }
  if (extname(path).toLowerCase() !== '.md' || !existsSync(path) || !statSync(path).isFile()) {
    throw new Error(`任务文档不存在或不是 Markdown 文件：${path}`)
  }
  return path
}

/**
 * targets 可以是快照里的任意非空子集（只拉起一个 CLI 也允许），但每个 profileId 必须原样来自快照。
 * 不填 targets = 按快照全员拉起（旧行为）。
 */
function assignTargets(
  profiles: CliConfig[],
  targets?: TriggerTarget[]
): { profiles: CliConfig[]; byId: Map<string, TriggerTarget> } {
  const byId = new Map<string, TriggerTarget>()
  if (!targets || targets.length === 0) return { profiles, byId }
  for (const target of targets) {
    if (!profiles.some((profile) => profile.id === target.profileId)) {
      throw new Error(
        `targets 里的 profileId 不属于本次任务：${target.profileId}；可用的是 ${profiles
          .map(profileName)
          .join('、')}`
      )
    }
    if (byId.has(target.profileId)) {
      throw new Error(`targets 里重复指定了同一个 CLI：${profileName(profiles.find((p) => p.id === target.profileId)!)}`)
    }
    byId.set(target.profileId, target)
  }
  return { profiles: profiles.filter((profile) => byId.has(profile.id)), byId }
}

function profileName(profile: CliConfig): string {
  const adapter = getAdapter(profile.cli)
  const label = adapter
    ? profileLabel(profile, adapter.label, permissionLabelOf(adapter.permissionOptions, profile.permissionMode))
    : profile.cli
  return `${label}(profileId=${profile.id})`
}

function clampWait(timeoutMs: number): number {
  const value = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs : loadConfig().review.pollIntervalMinutes * 60_000
  return Math.min(POLL_INTERVAL_MAX_MINUTES * 60_000, Math.max(POLL_INTERVAL_MIN_MINUTES * 60_000, Math.round(value)))
}

function timestamp(now = new Date()): string {
  const part = (n: number, width = 2): string => String(n).padStart(width, '0')
  return (
    `${now.getFullYear()}${part(now.getMonth() + 1)}${part(now.getDate())}-` +
    `${part(now.getHours())}${part(now.getMinutes())}${part(now.getSeconds())}-${part(now.getMilliseconds(), 3)}`
  )
}

function sanitizeSegment(value: string): string {
  const clean = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[. -]+|[. -]+$/g, '')
  return (clean || '未命名任务').slice(0, 80)
}

/** 输出列表里的产物名：「任务名 + 结果类型 + 序号」；结果文件名带时间戳与 CLI 名，不直接展示 */
const OUTPUT_RESULT_NAME: Record<TriggerKind, string> = {
  design: '校验结果',
  write: '开发结果',
  review: '检查结果',
  custom: '执行结果',
  team: '团队结果'
}

/** 产物第二行「CLI名 - 模型名」：CLI 名取适配器显示名，模型留空由渲染层显示「默认」 */
function producerOf(profile: CliConfig): OutputProducer {
  const adapter = getAdapter(profile.cli)
  return { cliLabel: adapter?.label ?? profile.cli, model: profile.model?.trim() || undefined }
}

const DEFAULT_FOCUS: Record<TriggerKind, string> = {
  design: '结合当前代码库，检查方案的可行性、完整性、边界情况、风险与验证方法。',
  write: '按照任务文档直接修改当前工作区代码，完成必要测试与验证；不要只给建议或方案。',
  review: '结合文档与当前代码改动，检查正确性、遗漏、回归、安全性和测试覆盖。',
  custom: '按照交付文档与任务指令完成工作，不超出授权范围，并说明结果与验证依据。',
  team: '按主 CLI 分配的任务指令执行：先完整读取交付文档，严格在指定范围内工作，完成后写出结果文件。'
}

/** 越界禁令必须留在主进程：子 CLI 看不到 SKILL.md，可信输入只有这段和喂给它的文档。 */
const SCOPE_LOCK =
  '只允许改动任务指令与专属文档中列为「范围内」的文件；凡被标为「范围外」或「禁止改动」的文件与目录（含测试、配置、锁文件）一律不得新建、修改或删除，任何越界改动都视为本次任务失败。不要读取或执行本会话 requests 下其它 CLI 的开发文档，也不要扫描其它会话目录。'

function childPrompt(
  kind: TriggerKind,
  query: string,
  documentPath: string,
  ownDocs: string[],
  task: string | undefined,
  resultFile: string
): string {
  const role = {
    design: '独立校验实现方案',
    write: '负责完成代码开发',
    review: '独立检查代码实现',
    custom: '执行自定义命令交付的任务',
    team: '作为团队成员完成分配的任务'
  }[kind]
  const docs = [`总览文档（只读参考）：${documentPath}`, ...ownDocs.map((p) => `本终端专属文档：${p}`)]
  const fallback = [query.trim() ? `用户原始指令：${query.trim()}` : '', DEFAULT_FOCUS[kind]].join('\n\n')
  return [
    `你是 clichilds 拉起的子 CLI，当前任务是${role}。`,
    `必须先完整读取主 CLI 交付的 Markdown 文档：\n${docs.join('\n')}`,
    // 主 CLI 逐终端写好 task 时不再塞完整用户指令：那是全部模块范围的并集，正是越界的来源。
    task?.trim() || fallback,
    kind === 'write' || kind === 'custom' || kind === 'team' ? SCOPE_LOCK : '',
    kind === 'team'
      ? '严格按任务指令执行，可能包含开发、测试或只读检查；不要擅自扩大范围。完成后在结果中说明完成内容、改动文件与验证结果（如有）、未完成项和剩余风险。'
      : kind === 'custom'
        ? '按照任务授权决定执行或只读分析，不擅自扩大范围。完成后在结果中说明完成内容、验证依据、未完成项与剩余风险。'
        : kind === 'write'
          ? '必须实际完成实现，不要只给建议或方案。完成后在结果中列出改动文件、实现摘要、验证命令与结果、剩余风险。'
          : '只做审查，不修改业务代码。结果应给出明确问题、证据、严重程度和可执行建议；没有问题也要写明检查范围和结论。',
    `完成后必须用文件写入工具将完整 Markdown 结果写入下面的精确路径，不得改名：${resultFile}。写入后立即停止，不要等待主 CLI 继续指示。`
  ]
    .filter(Boolean)
    .join('\n\n')
}
