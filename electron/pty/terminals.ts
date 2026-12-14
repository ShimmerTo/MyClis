import { randomUUID } from 'crypto'
import { basename } from 'path'
import { homedir } from 'os'
import * as pty from '@lydell/node-pty'
import type { IPty } from '@lydell/node-pty'
import { CH } from '../../shared/types'
import type {
  CliConfig,
  CliId,
  SessionSummary,
  TerminalInfo,
  TerminalProgram,
  TerminalRuntimeState,
  TokenUsage,
  TriggerKind
} from '../../shared/types'
import { resolveShell } from './shells'
import { sameWorkDir } from '../cli/env'
import { ApprovalScreen } from './approval'
import { watchNativeSession } from '../sessions/nativeid'
import type { NativeIdWatch } from '../sessions/nativeid'
import { getAdapter } from '../cli/registry'
import type { DeliveryProfile } from '../cli/types'
import { UsageWatcher } from '../metrics/watcher'
import type { HookEventPayload } from '../hooks/report'
import {
  initialQueryOf,
  lastUserMessageOf,
  locateSessionFile,
  readHeadLines,
  sizeOf
} from '../sessions/sessionFiles'

/**
 * 这个工具是不是「停下来问用户选哪个」（AskUserQuestion 这类）。
 * 它不走权限弹窗，CLI 停在选项上等你点，所以既没有 permission_prompt 通知、
 * 也不会有后续工具事件 —— 只能从 PreToolUse 的工具名认出来。
 * 名字声明在 adapter 上，通用层不按 CLI 名字分叉。
 */
function isQuestionTool(cli: TerminalProgram, tool?: string): boolean {
  const name = (tool ?? '').trim().toLowerCase()
  if (!name || cli === 'shell') return false
  if (name === 'ask_question' || name === 'askuserquestion' || name === 'ask_user_question' || name === 'question') {
    return true
  }
  return (getAdapter(cli)?.hookQuestionTools ?? []).some((item) => item.trim().toLowerCase() === name)
}

// 回显窗口必须同时容纳长文本的首尾探针，避免首探针被挤掉。
const ECHO_WINDOW = 65536
/** 就绪判据只看最近一屏：累积文本会让「曾经出现过」冒充「此刻就绪」 */
const READY_WINDOW = 8192
/** 层1 投递确认的轮询间隔 */
const DELIVERY_POLL_MS = 1500
/** 首问已读到、标题还没挖到时，头部放宽到这么多字节再试 */
const HEAD_DEEP_BYTES = 1024 * 1024
/** 深挖次数上限：最多多读 6MB 就该断定这个会话不写标题，不能常驻大窗口 */
const HEAD_DEEP_TRIES = 6
/** 预览最多回给界面几行、多长，避免每轮轮询搬运整屏 TUI */
const PREVIEW_LINES = 5
const PREVIEW_MAX_CHARS = 600
export type TaskAssignments = Record<Exclude<TriggerKind, 'custom'>, CliConfig[]> & {
  custom?: Record<string, CliConfig[]>
}

function cloneTaskAssignments(assignments: TaskAssignments): TaskAssignments {
  return {
    design: assignments.design.map((profile) => ({ ...profile })),
    write: assignments.write.map((profile) => ({ ...profile })),
    review: assignments.review.map((profile) => ({ ...profile })),
    team: (assignments.team ?? []).map((profile) => ({ ...profile })),
    custom: Object.fromEntries(Object.entries(assignments.custom ?? {}).map(([id, profiles]) =>
      [id, profiles.map((profile) => ({ ...profile }))]))
  }
}

interface TerminalOptionsBase {
  /** 预分配的终端 id（主会话要在启动注入里带上它，只能在 spawn 前定下来） */
  id?: string
  workspaceSessionId?: string
  profileId?: string
  /** 档案显示名（别名），落到 TerminalInfo.profileLabel */
  label?: string
  /** 本次启动实际使用的权限模式 id，落到 TerminalInfo.permissionMode 供界面显示 */
  permissionMode?: string
  taskKind?: TriggerKind
  index?: number
  model?: string
  workDir: string
  /** 同时归属的其它工作目录（子项目）：不在其中执行，只用于任务栏并列展示 */
  extraWorkDirs?: string[]
  shell: TerminalInfo['shell']
  /** WSL 发行版名，留空 = 系统默认发行版；只有 shell 为 wsl 时有意义 */
  wslDistro?: string
  /** 进入 shell 后自动键入的命令（CLI 启动行）；纯 shell 会话没有 */
  initialCommand?: string
  /** CLI 启动行之后、TUI 就绪时再自动键入的一行子任务指令 */
  autoPrompt?: string
  /** CLI 启动期握手（如目录信任弹窗自动回车），autoPrompt 前生效 */
  handshake?: (text: string) => string | undefined
  /** 自动投递契约：就绪判据与确认窗口都从这里取 */
  delivery?: DeliveryProfile
  /**
   * 层1：任务正文已写进这个临时文件、命令行已经带上 @file，不需要再往输入框粘贴。
   * 给了它就走层1（等 transcript 确认），否则才走粘贴链路。
   */
  promptFile?: string
  /** 该 CLI 的原生 session id（能预分配的在 spawn 前就定下来了） */
  nativeSessionId?: string
  /** 该终端所属的 CLI 编排 id；非编排会话为 undefined */
  flowId?: string
  /** 编排会话的任务名：主 CLI 不接收正文，任务栏与历史靠它显示本次下发内容 */
  flowTask?: string
  /** 该终端所属的 CLI 团队 id；非团队会话为 undefined */
  teamId?: string
  /** 父终端 id；仅子终端有 */
  parentTermId?: string
  /** 所属编排子任务批次 runId；仅编排拉起的子终端有 */
  runId?: string
  /** 仅主会话保存：启动时的任务分配快照 */
  taskAssignments?: TaskAssignments
  /**
   * 该 CLI 装在哪套家目录里（Windows 是 `C:\Users\x`，WSL 是 UNC）。
   * transcript、用量、原生 id 观测全去这个目录下找；不传按 Windows 走。
   */
  cliHome?: string
  /** 就绪之前攒下的输出不回放给界面（隐藏 chcp 与 CLI 启动行的回显） */
  concealBoot?: boolean
  /** 会话已有的手动名称：resume 同一条对话时把它带过来，名称不随应用重启丢失 */
  manualName?: string
}

/** 跑 CLI 的会话（主会话 / 子任务）：有启动行，也就能预分配或观测原生 session id */
interface CliTerminalOptions extends TerminalOptionsBase {
  role: 'main' | 'child'
  cli: CliId
  mainEnv?: { MYCLIS_SSH_TOKEN: string; MYCLIS_SSH_SESSION: string; MYCLIS_BRIDGE_URL: string; MYCLIS_DB_TOKEN?: string; MYCLIS_DB_SESSION?: string }
}

/** 用户手动开的纯 shell：没有启动行，也就没有就绪等待、transcript 与用量 */
interface PlainShellOptions extends TerminalOptionsBase {
  role: 'shell'
  cli: 'shell'
}

/** 按 role 判别：cli 是不是真 CLI 决定后面哪些跟随器能挂 */
export type CreateTerminalOptions = CliTerminalOptions | PlainShellOptions

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '')
}

/**
 * 把终端尾部压成可读的几行预览：
 * TUI 常用 \r 原地刷新同一行，直接拼接会出现大量重复；这里每行只取 \r 覆盖后的最后一段，
 * 再滤掉控制字符与空行，只回最后几行。
 */
function previewText(raw: string): string {
  const lines: string[] = []
  for (const line of raw.split('\n')) {
    const parts = line.split('\r').filter((part) => part.trim().length > 0)
    if (parts.length === 0) continue
    const text = parts[parts.length - 1]
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .trimEnd()
    if (text.trim().length > 0) lines.push(text)
  }
  // 从最后一行往前按整行装字符预算：预算不足时只裁这一行的开头，
  // 不再对拼好的整段做 slice，避免第一行从中间断字。
  const picked = lines.slice(-PREVIEW_LINES)
  const out: string[] = []
  let budget = PREVIEW_MAX_CHARS
  for (let i = picked.length - 1; i >= 0; i -= 1) {
    const line = picked[i]
    if (budget <= 0) break
    if (line.length + 1 <= budget) {
      out.unshift(line)
      budget -= line.length + 1
    } else {
      out.unshift(line.slice(-(budget - 1)))
      budget = 0
    }
  }
  return out.join('\n')
}

/** 去掉所有空白后的文本：终端换行不会打断回显匹配 */
function plainKey(s: string): string {
  return stripAnsi(s).replace(/\s+/g, '')
}

/**
 * transcript 里收到的用户消息是不是我们投的那条。
 * 不能只用一个方向的 startsWith：CLI 会加 system-reminder 之类的包裹，
 * 所以改成「收到的包含正文开头」或「正文以收到的开头起始」任一成立即可。
 */
function fingerprintHit(received: string, expected?: string): boolean {
  if (!expected) return true
  const want = plainKey(expected)
  if (!received || !want) return false
  // 长度下限不能省：resume 场景下新消息还没落盘，尾部仍是历史最后一条用户消息，
  // 只要它恰好是本次正文的开头片段就会被误判成已投递。
  if (received.length < Math.min(60, want.length)) return false
  return received.includes(want.slice(0, 40)) || want.startsWith(received.slice(0, 60))
}

/**
 * CodeBuddy 自身加载失败的判据。必须是 Node 的模块加载报错，而不是正文里出现这几个词：
 * `--resume` 会把历史对话（含本项目文档与源码，里面就写着 `Cannot find module ...codebuddy-code...`）
 * 重新打印到终端，只按关键字匹配就会把回放正文当成启动失败，且 error 阶段不会自愈，会话直接废掉。
 * 真报错一定同时有「带引号的模块路径」与 Node 自己的 loader 栈。
 */
function codebuddyModuleMissing(text: string): boolean {
  const hit = /Cannot find module\s+'([^']+)'/i.exec(text)
  if (!hit) return false
  if (!/(?:codebuddy-code|windows-child-process)/i.test(hit[1])) return false
  const around = text.slice(Math.max(0, hit.index - 400), hit.index + hit[0].length + 400)
  return /node:internal\/modules\/cjs\/loader|Require stack:|MODULE_NOT_FOUND/.test(around)
}

/** PowerShell 默认码页会吞掉 UTF-8 中文，先切到 65001；WSL 里本来就是 UTF-8 */
function utf8Prelude(shell: TerminalInfo['shell']): string | null {
  if (shell === 'powershell') return 'chcp 65001 > $null'
  return null
}

/**
 * 把 adapter 声明的启动环境拼成命令行前缀。
 * wsl.exe 只把 WSLENV 白名单里的变量带进发行版，pty.spawn 传的 Windows 环境到不了 Linux 侧；
 * 而 codebuddy 拿不到 SERVER__PORT 就会退回自己的 web-ui 端口池，多个实例同时启动时撞端口，
 * 结果是 unhandledRejection 把启动链路打断 —— 进程活着、终端没有任何输出、永远不接收任务。
 */
/**
 * 把变量名登记进 WSLENV（/u：只向 Linux 传、不做路径转换）。
 * 主 CLI 的 bridge 地址与 SSH/DB 凭据体积小、不含路径，不能靠命令行 export（会落进启动脚本），
 * 统一走 WSLENV 让 wsl.exe 把它们原样带进发行版。
 */
function launchEnvPrefix(shell: TerminalInfo['shell'], env?: Record<string, string>): string {
  if (shell !== 'wsl' || !env) return ''
  const parts: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    parts.push(`export ${key}='${String(value).replace(/'/g, `'\\''`)}'`)
  }
  return parts.length > 0 ? `${parts.join('; ')}; ` : ''
}

/** 把变量名登记进 WSLENV，wsl.exe 才会把 spawn 环境原样带进发行版。 */
function applyWslEnv(env: Record<string, string>, keys: string[]): void {
  const name = Object.keys(env).find((key) => key.toUpperCase() === 'WSLENV') ?? 'WSLENV'
  const entries = String(env[name] ?? '').split(':').filter(Boolean)
  const known = new Set(entries.map((entry) => entry.split('/')[0].toUpperCase()))
  for (const key of keys) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || known.has(key.toUpperCase())) continue
    entries.push(key + '/u')
    known.add(key.toUpperCase())
  }
  env[name] = entries.join(':')
}

interface Managed {
  info: TerminalInfo
  proc: IPty
  startedAt: number
  /** 最近一次活动时间（pty 输出或 hook 心跳）；静默通知与最近会话排序用 */
  lastOutputAt: number
  /**
   * 最近一次 pty 输出时间（不包含 hook 心跳）。
   * runner 判「CLI 是否真的安静下来」只认它：误归属的 hook 不能把死会话续命，
   * 也不能让还在吐字的会话被当成长期静默。
   */
  lastPtyOutputAt: number
  /** 渲染层是否有终端挂载在此会话上 */
  attached: boolean
  /** 未挂载期间攒下的原始输出（含 ANSI），挂载时回放 */
  raw: string
  done?: boolean
  runtime: TerminalRuntimeState
  usage?: TokenUsage
  initialQuery?: string
  title?: string
  taskAssignments?: TaskAssignments
  /** 就绪前的输出攒下来会被丢弃，界面等 phase 离开 booting 后才挂载 */
  concealBoot?: boolean
  /** 启动时键入的那行 CLI 命令：「用原生窗口打开一份」要原样再跑一遍 */
  launchLine?: string
  /** 观测原生 session id 的轮询（codex 这类无法预分配的 CLI） */
  nativeWatch?: NativeIdWatch
  usageWatch?: UsageWatcher
  queryTimer?: NodeJS.Timeout
  /** 层1 投递确认的轮询（等 transcript 出现这次提交的用户消息） */
  deliveryTimer?: NodeJS.Timeout
  stopDeliveryWatch?: () => void
  /** 层1 投递的正文指纹（比对 transcript 用） */
  deliveryText?: string
  retryPrompt?: () => void
  stopStartup?: () => void
  promptSubmitted?: boolean
  /** 是否出过任何输出（纯启动期还没吐字不算「停止输出」） */
  hadOutput?: boolean
  /** 本轮静默是否已通知过；出新的输出后复位 */
  idleNotified?: boolean
  /** 剥离 ANSI 后的屏幕尾部：nudge 判断主 CLI 是不是停在输入框，画布预览也复用它 */
  plainTail: string
  approvalScreen?: ApprovalScreen
  /**
   * hook 报上来的「正在执行的工具」栈：PreToolUse 入栈、PostToolUse 按工具名出栈。
   * 用栈不用单值是因为并行工具调用会交错完成，先完成的 Post 不能把后开始的工具一起清掉。
   */
  hookTools: { tool: string; detail: string; since: number }[]
  /** 工具已结束但露出时间不足 TOOL_FLASH_MS 时的续命定时器（见 keepToolFlash） */
  toolFlashTimer?: NodeJS.Timeout
  /** 该 CLI 的投递契约，nudge 与粘贴链路共用 */
  delivery?: DeliveryProfile
  /** 层1 投递写下的临时文件，终端结束时清理（确认时不能删：模型可能还没读） */
  promptFile?: string
  /** 该会话的 CLI 家目录（Windows 或某个发行版），所有 transcript 读取都以它为根 */
  home: string
  /** 手动改过的会话名称（/myclis-rename 提交）。一旦有值就永久压过 CLI 自己生成的标题，
   * 存这里而不是 info：info 是启动时固定的身份，名称是运行期可改的展示字段。
   */
  manualName?: string
  /** 用户最近按下中断键（ESC 或 Ctrl+C）的时间戳 */
  interruptedAt?: number
  /** 中断后延迟确认就绪的兜底定时器 */
  interruptTimer?: NodeJS.Timeout
  /** 结束态被 pty 输出拉回执行中后，静默一段时间仍无新输出再收回结束态 */
  endSettleTimer?: NodeJS.Timeout
  /** 当前 running 是「结束态被输出拉回」的临时状态：每次输出都要顺延收回定时器 */
  revivedFromEnd?: boolean
  /** 投递确认回来之前 CLI 已经结束了一轮（Stop / idle）：确认回调不得再把界面拉回转圈 */
  finishedBeforeConfirm?: boolean
  /** 主 CLI 本轮任务开始的时刻（hook UserPromptSubmit），Stop 时算耗时并通知 */
  taskStartedAt?: number
}

/** 终端中断/取消回显的特征模式（匹配 agy 交互中断提示、通用 Ctrl+C 回显等） */
const INTERRUPT_ECHO = /(?:⎿\s*Interrupted|Interrupted\s*·|What should (?:[A-Za-z0-9_-]+ )?CLI do instead|\^C)/i

/** 「有过输出 → 持续静默」多久算停止输出（毫秒） */
/**
 * 工具图标的最短露出时长。读文件这类工具从 PreToolUse 到 PostToolUse 常常只有 0.2 秒，
 * 图标刚画出来就被擦掉，界面上等于从没出现过 —— 栈已空时也把它留够这段时间再撤。
 */
const TOOL_FLASH_MS = 500
const IDLE_NOTIFY_MS = 30_000
/** 静默检测的扫描间隔（毫秒） */
const IDLE_CHECK_INTERVAL_MS = 5_000
/** 给主 CLI 补提醒前要求的静默时长：它得确实停在输入框，而不是正在长回合里 */
const NUDGE_QUIET_MS = 45_000
/** 补提醒的回显确认窗口 */
const NUDGE_ECHO_MS = 1_500
/**
 * 手机端对话输入：正文粘贴进输入框后，隔多久按回车。
 * 正文与 \r 必须分两次写 —— codebuddy 在 Windows 上把长度 >1 的 stdin 整批当成一段文本
 * （不含 \x1b 时走快速路径），其中的回车被 formatInput 换成换行，输入框收下文字却不提交。
 * 有回显尽量早按，长文被折成 [Pasted text #N] 时用上限兜底。
 */
const CHAT_ECHO_MIN_MS = 200
const CHAT_ECHO_MAX_MS = 1_200
const CHAT_ECHO_POLL_MS = 120
/** 屏幕尾部保留长度（nudge 的探针只需要一小段） */
const NUDGE_TAIL = 4096
/**
 * 结束态被 pty 输出拉回执行中后，静默这么久仍没有新输出/hook，再收回结束态。
 * 退出后的 shell 提示符只是一次输出；真结束会在该窗口后重新落红点，
 * 而误报的 SessionEnd 会被持续输出或 hook 事件不断续命。
 * 取 15 秒：明显短于 runner 的结束静默窗（45 秒），两处不会互相抢判。
 */
const ENDED_SETTLE_MS = 15_000

type Emitter = (channel: string, payload: unknown) => void

/**
 * 同一处钩子故障最多 60 秒报一次：hook 上报是每次工具调用都来的高频路径，故障时刷屏会把别的日志冲掉。
 * 用法与 util 那份一致，但不从 util 导入 —— 本模块被大量回归 fixture 单独加载，
 * 多一条依赖就得给每个 fixture 补一次桩。
 */
const hookMissAt = new Map<string, number>()
function hookMissWarn(key: string, message: string, detail?: Record<string, unknown>): void {
  const now = Date.now()
  const at = hookMissAt.get(key)
  if (at && now - at < 60_000) return
  hookMissAt.set(key, now)
  console.error(message, detail ?? {})
}

/**
 * pty 会话管理：主终端 + 子任务终端统一在这里创建/销毁。
 * 数据流：pty -> onTermData -> 渲染层 xterm；xterm -> term:write -> pty。
 */
export class TerminalManager {
  private map = new Map<string, Managed>()
  private exitListeners = new Set<(info: TerminalInfo, runtime: TerminalRuntimeState) => void>()
  private nativeIdListeners = new Set<(termId: string, nativeSessionId: string) => void>()
  private sessionHeadListeners = new Set<(termId: string, head: { title?: string; initialQuery?: string }) => void>()
  private idleListeners = new Set<(info: TerminalInfo, silentMs: number) => void>()
  private interruptListeners = new Set<(termId: string) => void>()
  private taskStartListeners = new Set<(info: TerminalInfo, prompt: string) => void>()
  private taskEndListeners = new Set<(info: TerminalInfo, prompt: string, durationMs?: number) => void>()
  private idleTimer: NodeJS.Timeout
  private notifiedAt = 0

  constructor(private emit: Emitter) {
    this.idleTimer = setInterval(() => this.checkIdle(), IDLE_CHECK_INTERVAL_MS)
    // 不让检测定时器拖住进程退出（托盘常驻时无所谓，退出时省心）
    this.idleTimer.unref()
  }

  /** 会话从「有过输出」变为持续静默时回调；每个静默周期只回调一次，再出输出后复位 */
  onIdle(cb: (info: TerminalInfo, silentMs: number) => void): () => void {
    this.idleListeners.add(cb)
    return () => this.idleListeners.delete(cb)
  }

  /**
   * 用户在终端里按下 Esc / Ctrl+C 时回调（只上报按键，不改写编排状态）。
   * 编排引擎与子任务台账据此收敛，避免「终端已停、节点还在转圈」。
   */
  onUserInterrupt(cb: (termId: string) => void): () => void {
    this.interruptListeners.add(cb)
    return () => this.interruptListeners.delete(cb)
  }

  /** 主 CLI 收到用户新一轮提问（hook UserPromptSubmit）时回调，通知推送用它判「任务开始」 */
  onTaskStart(cb: (info: TerminalInfo, prompt: string) => void): () => void {
    this.taskStartListeners.add(cb)
    return () => this.taskStartListeners.delete(cb)
  }

  /** 主 CLI 一轮响应结束（hook Stop）时回调；应用重启后接续的会话拿不到开始时间，durationMs 为空 */
  onTaskEnd(cb: (info: TerminalInfo, prompt: string, durationMs?: number) => void): () => void {
    this.taskEndListeners.add(cb)
    return () => this.taskEndListeners.delete(cb)
  }

  private checkIdle(): void {
    const now = Date.now()
    if (this.idleListeners.size === 0) return
    for (const m of this.map.values()) {
      if (!m.hadOutput || m.idleNotified) continue
      // 启动期本就会短暂静默，已出结果/会话已结束的终端不会再输出，都不算「停止输出」
      if (m.runtime.phase === 'booting' || m.runtime.phase === 'done' || m.runtime.phase === 'ended' || m.done) continue
      const silentMs = now - m.lastOutputAt
      if (silentMs < IDLE_NOTIFY_MS) continue
      m.idleNotified = true
      for (const cb of this.idleListeners) cb(m.info, silentMs)
    }
  }

  onTerminalExit(cb: (info: TerminalInfo, runtime: TerminalRuntimeState) => void): () => void {
    this.exitListeners.add(cb)
    return () => this.exitListeners.delete(cb)
  }

  /** 原生 session id 观测到了（codex 主/子终端都靠它补记） */
  onNativeId(cb: (termId: string, nativeSessionId: string) => void): () => void {
    this.nativeIdListeners.add(cb)
    return () => this.nativeIdListeners.delete(cb)
  }

  /** 会话首问或标题解析出来了（用于实时同步到历史记录） */
  onSessionHead(cb: (termId: string, head: { title?: string; initialQuery?: string }) => void): () => void {
    this.sessionHeadListeners.add(cb)
    return () => this.sessionHeadListeners.delete(cb)
  }

  private notifySessionHead(id: string, head: { title?: string; initialQuery?: string }): void {
    for (const cb of this.sessionHeadListeners) cb(id, head)
  }

  get(id: string): TerminalInfo | undefined {
    return this.map.get(id)?.info
  }

  /** 会话当前的运行阶段（子任务失败判定要读它：phase=error 表示任务没投递进输入框） */
  runtimeOf(id: string): TerminalRuntimeState | undefined {
    const m = this.map.get(id)
    return m ? { ...m.runtime, approval: m.approvalScreen?.current() } : undefined
  }

  /** 终端最后一次 pty 输出的时刻；判「结束态是否已稳定」时区分收尾输出与真正静默 */
  lastPtyOutputAtOf(id: string): number | undefined {
    return this.map.get(id)?.lastPtyOutputAt
  }

  chooseApproval(sessionId: string, termId: string, approvalId: string, option: string): void {
    const m = this.map.get(termId)
    if (!this.mainById(sessionId) || m?.info.role !== 'child' || m.info.parentTermId !== sessionId) {
      throw new Error('只能处理当前主会话所属子 CLI 的审批')
    }
    if (!m.approvalScreen) throw new Error('此子 CLI 没有可控制的审批菜单')
    const keys = m.approvalScreen.choose(approvalId, option)
    m.proc.write(keys)
    this.emitSessions()
  }

  /** 「用原生窗口打开一份」需要的参数：工作目录、该终端自己的 Shell，以及 CLI 会话的同一行启动命令 */
  externalTarget(id: string):
    | { workDir: string; shell: TerminalInfo['shell']; wslDistro?: string; command?: string }
    | undefined {
    const m = this.map.get(id)
    if (!m) return undefined
    return { workDir: m.info.workDir, shell: m.info.shell, wslDistro: m.info.wslDistro, command: m.launchLine }
  }

  /**
   * CLI 托管 hook 上报的事件：任务名、工具执行、开始结束、待审批。
   * 找不到对应终端就丢弃 —— hook 是 CLI 侧的，可能是用户在应用外自己开的会话。
   *
   * hook 现在也参与阶段迁移，但只管「CLI 自己最清楚的三件事」：
   * Stop（这轮响应结束）→ 回到就绪；SessionEnd（CLI 会话终止）→ ended（CLI 退出后
   * pty 里只剩 shell，等输出静默永远等不来，转圈会一直转下去）；
   * SessionStart → 把 /clear 或 pi 会话切换误伤的 ended 拉回就绪。
   * booting / delivering / error 仍归投递流程管，hook 不抢。
   */
  /**
   * 处理一条 hook 上报。返回认领到的 CLI 与命中方式：
   * byId=false 表示只是按工作目录猜的，调用方不能拿它做权限裁决。
   */
  applyHookEvent(event: HookEventPayload): { cli?: CliId; byId: boolean } {
    const found = this.locateHookTarget(event.sessionId, event.cwd, event.name)
    const m = found.managed
    if (!m || m.info.cli === 'shell' || m.info.role === 'shell') {
      if (!m) {
        // 认不到终端此前也是纯静默：与「CLI 没发事件」表现完全一样，只能靠猜。
        // 只记标识与目录，不记正文内容。
        hookMissWarn(`hook-no-target:${event.name}`, 'hook 上报没认领到任何终端，已丢弃', {
          name: event.name,
          hasSessionId: Boolean(event.sessionId),
          cwd: event.cwd ?? ''
        })
      }
      return { byId: false }
    }
    // 只按目录猜出来的 SessionEnd：仅当该目录里只有一个 CLI、且终端还没绑定原生会话时，
    // 才当作「疑似结束」采用（否则 codex/agy 这类没有精确 id 的场景永远只能等超时）。
    // 已绑定的终端绝不接受猜测结束 —— 同目录里嵌套 CLI / 外部会话的结束都可能被猜到这里。
    const guessedEnd = event.name === 'SessionEnd' && !found.byId
    if (guessedEnd && (!!m.info.nativeSessionId || !this.onlyCliInDir(m))) {
      hookMissWarn(`hook-guess-end:${event.sessionId ?? 'no-id'}`, 'SessionEnd 未精确命中终端，已丢弃', {
        hasSessionId: Boolean(event.sessionId),
        cwd: event.cwd ?? ''
      })
      return { byId: false }
    }
    // 可信事件到了：结束态复活后的收回定时器作废（能发事件说明 CLI 还活着）
    this.clearEndSettle(m)
    // 命中方式判定：若为全新终端自动认领绑定，在完成 ID 写入后升级为精确命中（byId = true）
    let isMatchedById = found.byId
    if (event.sessionId && event.name !== 'SessionEnd') {
      if (found.rebind) {
        // /clear、pi 会话切换：旧会话已结束，CLI 用新 id 继续上报，必须换绑而不是丢弃
        this.rebindNativeSessionId(m, event.sessionId)
      } else if (!m.info.nativeSessionId && (found.byId || found.autoBind)) {
        // 此前尚未绑定原生 session id（如 agy 的 conversationId）：
        // 立即为该终端补齐原生 id，并解除 nativeWatch 轮询，避免后台无谓巡检
        if (m.nativeWatch) {
          m.nativeWatch.stop()
          m.nativeWatch = undefined
        }
        this.setNativeSessionId(m.info.id, event.sessionId)
        isMatchedById = true
      }
    }
    const now = Date.now()
    m.lastOutputAt = now
    if (event.name === 'SessionEnd') {
      // 「偶现」的结束误报只能靠日志定性：记住来源、命中方式与输出间隔，不记任何正文
      console.log('[hook] SessionEnd 已采用', {
        cli: m.info.cli,
        term: m.info.id.slice(0, 8),
        session: event.sessionId ? event.sessionId.slice(0, 8) : '',
        cwd: event.cwd ?? '',
        byId: found.byId,
        suspect: guessedEnd,
        sincePtyOutputMs: now - m.lastPtyOutputAt,
        phase: m.runtime.phase
      })
    }
    // 结束时间默认清空；SessionEnd 分支会重新写入，其它事件则等于撤销上一轮的结束标记
    const next: TerminalRuntimeState = {
      ...m.runtime,
      hookAt: now,
      sessionEndedAt: undefined
    }
    // 工具栈的增删都在这里做，runtime 上只暴露栈尾（界面要的那一个）
    const syncTool = (): void => {
      const last = m.hookTools[m.hookTools.length - 1]
      next.hookTool = last ? { ...last } : undefined
    }
    if (event.name === 'UserPromptSubmit') {
      this.clearInterrupt(m)
      // 新的一轮真正开始了：投递阶段那次「已结束」不再压制阶段迁移
      m.finishedBeforeConfirm = false
      if (event.prompt?.trim()) next.hookPrompt = event.prompt.trim()
      // 用户又开口了：上一轮要是停在提问上，说明已经答过了
      if (next.hookApproval?.kind === 'question') next.hookApproval = undefined
      // ended 也拉回 running：已结束的会话不可能再提交提问，能收到这条事件就说明它还活着
      if (!m.done && (next.phase === 'ready' || next.phase === 'ended')) {
        next.phase = 'running'
        next.message = '正在执行'
        next.changedAt = now
      }
    } else if (event.name === 'PreToolUse') {
      this.clearInterrupt(m)
      // 工具真的开始执行了：CLI 显然没结束，撤销投递阶段的结束标记
      m.finishedBeforeConfirm = false
      const isQuestion = isQuestionTool(m.info.cli, event.tool)
      if (isQuestion) {
        // 提问工具：保留待选择标识供等待输入时兜底展示
        next.hookApproval = { kind: 'question', tool: event.tool ?? '提问', detail: event.input ?? '', since: now }
      } else {
        // 工具开始执行：审批已经同意或根本不需要，这里不再冒充「待审批」
        next.hookApproval = undefined
      }
      // 无论提问工具还是常规工具，均作为当前执行中的工具入栈，使状态栏、页卡与任务列表均能呈现执行状态与转圈指示器
      m.hookTools = [...m.hookTools, { tool: event.tool ?? (isQuestion ? '提问' : '工具'), detail: event.input ?? '', since: now }].slice(-64)
      // 新工具来了：上一个工具的续命定时器作废，别让它把新图标也一起擦掉
      this.clearToolFlash(m)
      // CLI 明确报「正在执行工具」= 它还在干活。Stop 已经把阶段打回就绪（等用户输入），
      // 而不等用户输入就自己接着跑的下一轮，界面按「busy」判据就画不出工具图标，只剩静态点。
      // ended 也拉回 running：能来工具事件说明会话没真结束（SessionEnd 可能是误报）。
      if (!m.done && (next.phase === 'ready' || next.phase === 'ended')) {
        next.phase = 'running'
        next.message = isQuestion ? '正在提问' : '正在执行工具'
        next.changedAt = now
      }
      syncTool()
    } else if (event.name === 'PostToolUse') {
      const at = m.hookTools.findIndex((item) => item.tool === (event.tool ?? '工具'))
      if (at >= 0) {
        const finished = m.hookTools[at]
        m.hookTools = m.hookTools.filter((_, i) => i !== at)
        // 栈空了才谈「撤图标」：还有别的工具在跑时，露出的是栈尾那一个。
        // 露出不足 TOOL_FLASH_MS（读文件这类 0.2 秒就回来）就先不撤，留够时长再补一次刷新。
        const wait = TOOL_FLASH_MS - (now - finished.since)
        if (m.hookTools.length > 0 || wait <= 0) {
          this.clearToolFlash(m)
          syncTool()
          if (m.hookTools.length === 0 && next.phase === 'running') {
            next.message = '正在执行'
          }
        } else {
          this.keepToolFlash(m, finished, wait)
        }
      }
      // 提问工具走完 = 用户已经选过了（它不在工具栈里，上面那段不会碰它）
      if (isQuestionTool(m.info.cli, event.tool) && next.hookApproval?.kind === 'question') {
        next.hookApproval = undefined
      }
    } else if (event.name === 'Notification') {
      const isIdle =
        event.notificationType === 'idle_prompt' ||
        /finished\s+responding\s+and\s+is\s+awaiting\s+input/i.test(event.message ?? '')
      if (isIdle) {
        // 空闲通知：CLI 任务响应结束回到等待输入状态，清理残留工具与非提问审批标记
        this.clearToolFlash(m)
        m.hookTools = []
        if (next.hookApproval?.kind !== 'question') next.hookApproval = undefined
        next.hookTool = undefined
        if (!m.done && (next.phase === 'running' || next.phase === 'ended' || next.phase === 'delivering')) {
          // 短任务可能在投递确认回来之前就结束了：记下来，确认回调不得再把它拉回转圈
          if (next.phase === 'delivering') m.finishedBeforeConfirm = true
          next.phase = 'ready'
          next.message = '等待输入'
          next.changedAt = now
        }
      } else if (!event.notificationType || event.notificationType === 'permission_prompt') {
        // 权限审批通知：仅限明确是 permission_prompt 或未标明类型的通知
        next.hookApproval = { kind: 'permission', tool: '权限', detail: event.message ?? '', since: now }
      }
    } else if (event.name === 'Stop') {
      // 一轮结束：清掉这轮的工具栈与残留审批，转回就绪（转圈停）。
      // 只有「停在提问上等你点」要留着 —— 这轮确实结束了，但用户还没选，
      // 跟着清掉就等于把「等你点」画成「已就绪」，任务栏上再也看不出它卡住了。
      this.clearToolFlash(m)
      this.clearInterrupt(m)
      m.hookTools = []
      if (next.hookApproval?.kind !== 'question') next.hookApproval = undefined
      next.hookTool = undefined
      // ended 也拉回就绪：误报的 SessionEnd 被这一轮真正的 Stop 纠正，红点随之消失。
      // delivering 阶段就到来的 Stop 说明任务已经跑完、只是投递确认还没回来，
      // 必须记下并复位，否则确认回调随后置 running 会让界面永久转圈。
      if (!m.done && (next.phase === 'running' || next.phase === 'ended' || next.phase === 'delivering')) {
        if (next.phase === 'delivering') m.finishedBeforeConfirm = true
        next.phase = 'ready'
        next.message = '等待输入'
        next.changedAt = now
      }
    } else if (event.name === 'PostInvocation') {
      // 一步 invocation 结束（如工具执行完）：清空工具栈并维持正在执行，
      // 绝不将 phase 变更为 ready，因为大模型接下来仍在继续思考或流式输出回答。
      this.clearToolFlash(m)
      m.hookTools = []
      next.hookTool = undefined
      // 绝不能把「就绪」拉回执行中：PostInvocation 是单步收尾事件，可能紧跟在真实 Stop 之后到达
      // （也可能来自同目录别的 CLI），而 CLI 已经停在输入框、不会再有下一次 Stop 来收敛 ——
      // 一旦拉成 running 就永远转圈。真正「开新回合」的证据只有新提问与新工具。
      if (!m.done && next.phase === 'running') {
        next.message = '正在执行'
      }
    } else if (event.name === 'SessionEnd') {
      // CLI 会话终止：pty 里只剩 shell 提示符，不会再有输出静默可等。
      // SessionEnd 也可能来自嵌套探测/同目录别的会话，因此后续任何 hook 或 pty 输出都会把 ended 拉回
      // （死会话不可能再有动作），配合 runner 的宽限期避免误判把编排节点直接判死。
      this.clearToolFlash(m)
      this.clearInterrupt(m)
      m.finishedBeforeConfirm = false
      m.hookTools = []
      next.hookApproval = undefined
      next.hookTool = undefined
      // 重复的 SessionEnd 不刷新时间戳：红点已经点亮过，就不能因重复事件再次弹出
      next.sessionEndedAt = m.runtime.phase === 'ended' ? m.runtime.sessionEndedAt ?? now : now
      m.stopStartup?.()
      // 会话结束不会再收到这一轮的 Stop：清掉开始时刻，避免下一轮耗时跨会话累加
      m.taskStartedAt = undefined
      if (!m.done && next.phase !== 'error') {
        next.phase = 'ended'
        next.message = guessedEnd ? 'CLI 会话可能已结束（按目录推断）' : 'CLI 会话已结束'
        next.changedAt = now
      }
    } else if (event.name === 'SessionStart') {
      this.clearInterrupt(m)
      m.finishedBeforeConfirm = false
      // /clear 或 pi 的会话切换会先发 SessionEnd 再发 SessionStart：把 ended 拉回就绪
      if (!m.done && next.phase === 'ended') {
        next.phase = 'ready'
        next.message = '新会话已开始'
        next.changedAt = now
      }
    }
    m.runtime = next
    this.emitSessions()
    // 任务开始/结束通知只认主 CLI：子 CLI 与编排子任务是主会话的一部分，单独推会刷屏
    if (m.info.role === 'main') {
      if (event.name === 'UserPromptSubmit') {
        m.taskStartedAt = now
        for (const cb of this.taskStartListeners) cb(m.info, next.hookPrompt ?? '')
      } else if (event.name === 'Stop') {
        const startedAt = m.taskStartedAt
        m.taskStartedAt = undefined
        const durationMs = startedAt ? now - startedAt : undefined
        for (const cb of this.taskEndListeners) cb(m.info, next.hookPrompt ?? '', durationMs)
      }
    }
    // 认领到的 CLI 交回调用方：裁决能不能回话由各家自己的能力决定
    return { cli: m.info.cli, byId: isMatchedById }
  }

  /**
   * 工具已结束、但它在界面上露脸不足 TOOL_FLASH_MS：先不撤，留够时长再补一次撤销。
   * 期间来了新工具 / Stop / SessionEnd 都由各自分支先 clearToolFlash，不会把新状态擦掉。
   */
  private keepToolFlash(m: Managed, tool: { tool: string; detail: string; since: number }, wait: number): void {
    this.clearToolFlash(m)
    m.toolFlashTimer = setTimeout(() => {
      m.toolFlashTimer = undefined
      if (m.hookTools.length === 0) {
        m.runtime = {
          ...m.runtime,
          hookTool: undefined,
          message: m.runtime.phase === 'running' ? '正在执行' : m.runtime.message
        }
        this.emitSessions()
      }
    }, wait)
    m.toolFlashTimer.unref?.()
  }

  private clearToolFlash(m: Managed): void {
    if (!m.toolFlashTimer) return
    clearTimeout(m.toolFlashTimer)
    m.toolFlashTimer = undefined
  }

  /** 清理中断按键相关的标记与兜底定时器 */
  private clearInterrupt(m: Managed): void {
    if (m.interruptTimer) {
      clearTimeout(m.interruptTimer)
      m.interruptTimer = undefined
    }
    m.interruptedAt = undefined
  }

  /** 取消「结束态复活后再收回」的定时器；收到可信 hook 或回到就绪时调用 */
  private clearEndSettle(m: Managed): void {
    m.revivedFromEnd = false
    if (!m.endSettleTimer) return
    clearTimeout(m.endSettleTimer)
    m.endSettleTimer = undefined
  }

  /**
   * 结束态被 pty 输出拉回执行中后，启一个收回定时器：
   * ENDED_SETTLE_MS 内仍没有新输出，再把阶段落回 ended。
   * 退出后的 shell 提示符只有这一次输出，会被收回；仍在运行的 CLI 会持续输出或发 hook 续命。
   */
  private armEndSettle(m: Managed): void {
    if (m.endSettleTimer) clearTimeout(m.endSettleTimer)
    const timer = setTimeout(() => {
      if (m.endSettleTimer !== timer) return
      m.endSettleTimer = undefined
      if (this.map.get(m.info.id) !== m || m.done || !m.revivedFromEnd) return
      if (Date.now() - m.lastPtyOutputAt < ENDED_SETTLE_MS) {
        this.armEndSettle(m)
        return
      }
      m.revivedFromEnd = false
      if (m.runtime.phase !== 'running') return
      const now = Date.now()
      m.runtime = {
        ...m.runtime,
        phase: 'ended',
        message: 'CLI 会话已结束',
        changedAt: now,
        sessionEndedAt: now
      }
      this.notifiedAt = now
      this.emitSessions()
    }, ENDED_SETTLE_MS)
    timer.unref?.()
    m.endSettleTimer = timer
  }

  /** 将正在执行的终端重置回就绪态（等待输入），清空工具旋转与残留审批 */
  private resetToReady(m: Managed, message = '等待输入'): void {
    if (m.done) return
    this.clearToolFlash(m)
    this.clearInterrupt(m)
    // 已经回到就绪 = 不是「结束态被输出临时复活」，收回定时器不能再把状态改回结束
    this.clearEndSettle(m)
    m.hookTools = []
    const now = Date.now()
    m.runtime = {
      ...m.runtime,
      phase: 'ready',
      message,
      changedAt: now,
      hookTool: undefined,
      hookApproval: undefined
    }
    this.emitSessions()
  }

  /** 先按原生 session id 命中（最准），再退回工作目录匹配；纯 shell 终端绝不认领 CLI 的 hook 事件 */
  /**
   * hook 上报该落到哪个终端。
   * byId = 拿 sessionId 精确命中的；false = 只按工作目录兜底猜的。
   * 猜出来的只能用来刷新状态，绝不能拿去做权限裁决 —— 同目录跑着另一家 CLI 时，
   * 会把别家的裁决格式回给这一家（agy 的顶层 {decision:allow} 回给 qodercli 就是这么来的）。
   */
  private locateHookTarget(
    sessionId?: string,
    cwd?: string,
    eventName?: string
  ): { managed?: Managed; byId: boolean; rebind?: boolean; autoBind?: boolean } {
    const isCliTarget = (m: Managed): boolean => m.info.cli !== 'shell' && m.info.role !== 'shell'
    const id = sessionId?.trim()
    if (id) {
      const direct = this.map.get(id)
      if (direct && isCliTarget(direct)) return { managed: direct, byId: true }
      for (const m of this.map.values()) {
        if (m.info.nativeSessionId === id && isCliTarget(m)) return { managed: m, byId: true }
      }
      const dir = cwd?.trim()
      if (!dir) return { byId: false }
      // 带了 sessionId 却没有任何终端精确命中：只允许认领「还没绑定原生会话」的活动终端。
      // 已经绑定的终端绝不能按目录兜底 —— 同目录里的嵌套 CLI / 外部会话一报 SessionEnd，
      // 就会把正在跑的主/子会话误标成结束（界面上终端还在跑，状态却显示「会话已结束」）。
      const inDir = [...this.map.values()]
        .filter((m) => isCliTarget(m) && sameWorkDir(m.info.workDir, dir))
      const unbound = inDir
        .filter((m) => !m.info.nativeSessionId && m.runtime.phase !== 'ended')
        .sort((a, b) => b.lastOutputAt - a.lastOutputAt)
      if (unbound.length > 0) {
        return { managed: unbound[0], byId: false, autoBind: true }
      }
      // /clear、pi 会话切换会让同一个终端带着新 id 继续上报：只认「已经结束（或被收尾输出
      // 临时复活）」且同目录唯一的绑定终端，避免把新会话挂到还在跑的终端上。
      if (eventName === 'SessionStart') {
        const ended = inDir.filter((m) => m.info.nativeSessionId && (m.runtime.phase === 'ended' || !!m.revivedFromEnd))
        if (ended.length === 1) return { managed: ended[0], byId: false, rebind: true }
      }
      return { byId: false }
    }
    const dir = cwd?.trim()
    if (!dir) return { byId: false }
    // 发行版里的 CLI 上报的 cwd 是 /mnt/d/…，会话记的是 D:\…，必须跨系统判等才认领得到
    const guess = [...this.map.values()]
      .filter((m) => isCliTarget(m) && sameWorkDir(m.info.workDir, dir))
      .sort((a, b) => b.lastOutputAt - a.lastOutputAt)[0]
    return guess ? { managed: guess, byId: false } : { byId: false }
  }

  /** 该终端的工作目录里是否只有一个 CLI 终端：按目录猜结束事件时必须唯一才敢采用 */
  private onlyCliInDir(target: Managed): boolean {
    let count = 0
    for (const m of this.map.values()) {
      if (m.info.cli === 'shell' || m.info.role === 'shell') continue
      if (!sameWorkDir(m.info.workDir, target.info.workDir)) continue
      count += 1
      if (count > 1) return false
    }
    return count === 1
  }

  /**
   * 受控重绑：/clear 或 pi 会话切换后 CLI 用新 id 继续上报，旧绑定会让后续 hook 全部丢失。
   * 调用方已保证终端处于结束态且同目录候选唯一；这里连同用量/标题跟随器一起换到新会话，
   * 并把新 id 通知历史记录，避免「界面还挂在旧对话上」。
   */
  private rebindNativeSessionId(m: Managed, nativeSessionId: string): void {
    const previous = m.info.nativeSessionId
    if (!previous || previous === nativeSessionId) return
    m.info.nativeSessionId = nativeSessionId
    m.nativeWatch?.stop()
    m.nativeWatch = undefined
    m.usageWatch?.stop()
    m.usageWatch = undefined
    if (m.queryTimer) clearTimeout(m.queryTimer)
    m.queryTimer = undefined
    // 新会话是另一段对话：旧标题/首问不能继续挂在新会话上
    m.initialQuery = undefined
    m.title = undefined
    this.startUsageWatch(m.info.id, m)
    this.startHeadWatch(m.info.id, m)
    this.emitSessions()
    console.log('[hook] 原生会话已重绑', {
      term: m.info.id.slice(0, 8),
      from: previous.slice(0, 8),
      to: nativeSessionId.slice(0, 8)
    })
    for (const cb of this.nativeIdListeners) cb(m.info.id, nativeSessionId)
  }

  /** 终端挂载：取回未挂载期间攒下的输出，此后改为实时转发 */
  attach(id: string): string {
    const m = this.map.get(id)
    if (!m) return ''
    m.attached = true
    // 直接从 booting 跳走（如子终端跑到 done）的情况在挂载时补丢弃；异常照样保留给「查看终端」
    const drop = !!m.concealBoot && m.runtime.phase !== 'error'
    if (drop) m.concealBoot = false
    const out = drop ? '' : m.raw
    m.raw = ''
    return out
  }

  /** 终端卸载（例如切回启动页）：停止转发，输出改为缓冲 */
  detach(id: string): void {
    const m = this.map.get(id)
    if (m) m.attached = false
  }

  /**
   * 批量取终端输出预览（执行画布的实时显示器用）。
   * 轮询而不是推送：画布只在有运行中节点时才问，避免给所有会话加持续事件开销。
   */
  preview(ids: string[]): Record<string, string> {
    const out: Record<string, string> = {}
    for (const id of ids) {
      const m = this.map.get(id)
      if (!m) continue
      out[id] = previewText(m.plainTail)
    }
    return out
  }

  /** 最近启动的主会话。 */
  latestMain(): TerminalInfo | undefined {
    return [...this.map.values()]
      .filter((m) => m.info.role === 'main')
      .sort((a, b) => b.startedAt - a.startedAt)[0]?.info
  }

  /** 按终端 id 找主会话；不是主会话或已退出都算找不到 */
  mainById(id: string): TerminalInfo | undefined {
    const managed = this.map.get(id)
    return managed?.info.role === 'main' ? managed.info : undefined
  }

  /**
   * 给会话改名（/myclis-rename 经 bridge 提交）。只认还在跑的主会话：
   * 子任务终端另有自己的任务名，纯 shell 会话不是任务；
   * 会话标识无效时抛错而不是回退到「该目录最近的会话」——猜错会话就是把名字写到别的任务上。
   */
  rename(id: string, name: string): TerminalInfo {
    const managed = this.map.get(id)
    if (!managed) throw new Error(`会话标识无效或已结束：${id}；请使用本次启动注入的「本会话 id」`)
    if (managed.info.role !== 'main') throw new Error(`只能给主会话改名：${id} 是${managed.info.role === 'child' ? '子 CLI 会话' : '系统终端'}`)
    managed.manualName = name
    this.emitSessions()
    return managed.info
  }

  /** 找到该工作目录里任务分配快照对应的主会话。 */
  taskContext(
    workDir: string,
    kind: TriggerKind,
    sessionId?: string,
    commandId?: string
  ): { main: TerminalInfo; profiles: CliConfig[] } | undefined {
    const managed = this.pickMain(workDir, sessionId, true)
    if (!managed) return undefined
    let profiles: CliConfig[]
    if (kind === 'custom') {
      const custom = managed.taskAssignments?.custom
      if (!commandId || !custom || !Object.hasOwn(custom, commandId)) {
        throw new Error('当前主会话未启用此自定义命令的自主调用，请检查配置并重新启动主会话')
      }
      profiles = custom[commandId]
    } else {
      profiles = managed.taskAssignments?.[kind] ?? []
    }
    return { main: managed.info, profiles: profiles.map((item) => ({ ...item })) }
  }

  sessions(): SessionSummary[] {
    return [...this.map.values()]
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((m) => ({
        ...m.info,
        startedAt: m.startedAt,
        lastOutputAt: m.lastOutputAt,
        done: m.done,
        initialQuery: m.initialQuery,
        title: m.title,
        manualName: m.manualName,
        runtime: { ...m.runtime, approval: m.approvalScreen?.current() },
        usage: m.usage ? { ...m.usage } : undefined
      }))
  }

  mainForWorkDir(workDir: string, sessionId?: string): TerminalInfo {
    const managed = this.pickMain(workDir, sessionId, false)
    if (!managed) throw new Error(`未找到工作目录对应的主 CLI 会话：${workDir}`)
    return managed.info
  }

  /**
   * 解析请求该落到哪个主会话：会话标识命中（在跑的主会话）就用它，
   * 否则回落该工作目录里最近活跃的一个（并列取最近启动的）。
   * 同一目录允许多个主会话，这里不再报错——请求方本来就带着「我是谁」；
   * 显式给了 id 却无效时：/trigger 报错（静默投给别的会话更糟），/present 回退（丢输出更糟）。
   */
  private pickMain(workDir: string, sessionId: string | undefined, strictSession: boolean): Managed | undefined {
    const given = sessionId?.trim()
    if (given) {
      const managed = this.map.get(given)
      if (managed?.info.role === 'main') return managed
      // 恢复历史会话后 pty id 换新，模型却可能沿用旧会话 id：workspaceSessionId 恢复后不变，按它再认一次
      const byWorkspace = [...this.map.values()].find(
        (m) => m.info.role === 'main' && m.info.workspaceSessionId?.trim() === given
      )
      if (byWorkspace) return byWorkspace
      if (strictSession) {
        throw new Error(`会话标识无效或该会话已结束：${given}；省略该字段可回退到该工作目录最近启动的主会话`)
      }
    }
    return [...this.map.values()]
      .filter((m) => m.info.role === 'main' && sameWorkDir(m.info.workDir, workDir))
      .sort((a, b) => b.lastOutputAt - a.lastOutputAt || b.startedAt - a.startedAt)[0]
  }

  markDone(id: string, resultFile?: string): void {
    const m = this.map.get(id)
    if (!m || m.done) return
    m.done = true
    m.stopStartup?.()
    this.clearEndSettle(m)
    m.runtime = { phase: 'done', message: '结果已生成', changedAt: Date.now() }
    if (resultFile) m.info.resultFile = resultFile
    this.emitSessions()
  }

  retryPrompt(id: string): boolean {
    const managed = this.map.get(id)
    if (!managed?.retryPrompt || managed.runtime.phase !== 'error' || managed.promptSubmitted || managed.done) return false
    managed.retryPrompt()
    return true
  }

  /**
   * 给主终端补一条极短提醒（子任务状态有变化，而主 CLI 已经不在 /wait 循环里了）。
   * 只有「CLI 确实停在输入框、且安静了足够久」才敢敲字；只投递一次，
   * 回显没确认就把刚贴进去的内容清掉，绝不盲按回车、也不重复贴 —— 宁可不提醒。
   * 返回是否真的投递了（调用方拿它做冷却）。
   */
  nudge(id: string, text: string): boolean {
    const m = this.map.get(id)
    if (!m || m.info.role !== 'main') return false
    if (m.runtime.phase === 'booting' || m.runtime.phase === 'delivering') return false
    // CLI 会话已结束（pty 里只剩 shell）：往里敲提醒等于在 shell 里执行命令，绝不能投
    if (m.runtime.phase === 'ended') return false
    if (Date.now() - m.lastOutputAt < NUDGE_QUIET_MS) return false
    if (m.delivery?.ready && !m.delivery.ready.test(m.plainTail)) return false
    void this.pasteWithConfirm(m, text)
    return true
  }

  /**
   * 给主终端或子终端补投一行提醒（编排气泡应答回灌用）。
   * 与 nudge 的有意差异：额外拒绝 done / error —— 回灌绝不能往已完成或投递失败的终端敲字。
   * 「停在输入框」不能只看 phase：停在 wait 循环里的 CLI 同样是 ready，
   * 所以仍要求无工具在跑、静默够久，有就绪锚点时必须命中。
   * 返回 Promise：只有回显确认并按下回车才算投递成功，调用方据此决定是否写 notifiedAt。
   */
  async notify(id: string, text: string): Promise<boolean> {
    const m = this.map.get(id)
    if (!m) return false
    if (m.info.cli === 'shell') return false
    if (m.runtime.phase === 'booting' || m.runtime.phase === 'delivering') return false
    if (m.runtime.phase === 'done' || m.runtime.phase === 'ended' || m.runtime.phase === 'error') return false
    if (m.hookTools.length > 0) return false
    if (Date.now() - m.lastOutputAt < NUDGE_QUIET_MS) return false
    if (m.delivery?.ready && !m.delivery.ready.test(m.plainTail)) return false
    return this.pasteWithConfirm(m, text)
  }

  /**
   * 粘贴一段文本并靠回显确认提交：命中就回车，没回显就清空撤回，绝不盲按回车。
   * 控制字符（尤其 \r）会让终端提前提交，先统一剥掉。
   */
  private pasteWithConfirm(m: Managed, text: string): Promise<boolean> {
    const body = text.replace(/[\u0000-\u001f\u007f]/g, ' ')
    const probe = plainKey(body.slice(0, 24))
    m.proc.write(`\x1b[200~${body}\x1b[201~`)
    return new Promise<boolean>((resolveOk) => {
      const timer = setTimeout(() => {
        if (!this.map.has(m.info.id)) {
          resolveOk(false)
          return
        }
        if (probe && plainKey(m.plainTail).includes(probe)) {
          m.proc.write('\r')
          resolveOk(true)
        } else {
          m.proc.write('\x15')
          resolveOk(false)
        }
      }, NUDGE_ECHO_MS)
      timer.unref?.()
    })
  }

  setUsage(id: string, usage: TokenUsage): void {
    const m = this.map.get(id)
    if (!m) return
    m.usage = usage
    this.emitSessions()
  }

  /** 事后补上的原生 session id；终端已退出也要通知订阅方，历史记录还得补 */
  setNativeSessionId(id: string, nativeSessionId: string): void {
    const m = this.map.get(id)
    if (m && !m.info.nativeSessionId) {
      m.info.nativeSessionId = nativeSessionId
      this.startUsageWatch(id, m)
      this.startHeadWatch(id, m)
      this.emitSessions()
    }
    for (const cb of this.nativeIdListeners) cb(id, nativeSessionId)
    if (m && (m.title || m.initialQuery)) {
      this.notifySessionHead(id, { title: m.title, initialQuery: m.initialQuery })
    }
  }

  private startUsageWatch(id: string, managed: Managed): void {
    if (managed.usageWatch || !managed.info.nativeSessionId) return
    // 纯 shell 没有 CLI 适配器，也没有 transcript 可跟随
    if (managed.info.cli === 'shell') return
    const adapter = getAdapter(managed.info.cli)
    if (!adapter?.parseUsage) return
    managed.usageWatch = new UsageWatcher(adapter, managed.info.nativeSessionId, managed.home, (usage, model) => {
      if (this.map.get(id) !== managed) return
      // 模型是 CLI 自己记的事实：用户在 TUI 里换过模型时，配置里的名字就不再可信
      if (model) managed.info.model = model
      this.setUsage(id, usage)
    })
  }

  /**
   * 问题描述与任务名都来自 CLI 自己的 transcript：首条用户消息要敲下去才落盘，
   * 标题更是要等模型跑过一两轮才写进文件，所以拿到原生 id 后按间隔重读头部，两个都读到才停。
   */
  private startHeadWatch(id: string, managed: Managed): void {
    if (managed.queryTimer || (managed.initialQuery && managed.title)) return
    if (managed.info.cli === 'shell') return
    const adapter = getAdapter(managed.info.cli)
    if (!adapter) return
    let tries = 0
    let deepTries = 0
    let file = ''
    const attempt = async (): Promise<void> => {
      managed.queryTimer = undefined
      if (this.map.get(id) !== managed || (managed.initialQuery && managed.title)) return
      tries += 1
      // 首问已读到却没有标题：标题记录实测会落在常规头部窗口之外，放宽窗口再挖几轮，
      // 挖不到就认这个会话没有标题，不为一个可选的展示字段常驻大窗口
      const deep = !!managed.initialQuery && !managed.title
      if (deep && deepTries >= HEAD_DEEP_TRIES) return
      const nativeSessionId = managed.info.nativeSessionId
      if (nativeSessionId) {
        try {
          // 定位一次就记住；之后只重读这一份文件头部，不用再遍历目录
          file = file || (await locateSessionFile(adapter, nativeSessionId, managed.home))?.file || ''
          if (file) {
            if (deep) deepTries += 1
            const headLines = await readHeadLines(file, deep ? HEAD_DEEP_BYTES : undefined)
            const initialQuery = managed.initialQuery ?? initialQueryOf(adapter, headLines)
            let title = managed.title ?? adapter.readSessionHead?.(headLines)?.title
            if (!title && adapter.readSessionIndex) {
              const indexTitle = adapter.readSessionIndex(managed.home).get(nativeSessionId)?.title
              if (indexTitle) title = indexTitle
            }
            if (initialQuery !== managed.initialQuery || title !== managed.title) {
              managed.initialQuery = initialQuery
              managed.title = title
              this.emitSessions()
              this.notifySessionHead(id, { title: managed.title, initialQuery: managed.initialQuery })
            }
          }
        } catch {
          file = ''
        }
      }
      if (tries < 60) managed.queryTimer = setTimeout(attempt, 10_000)
    }
    managed.queryTimer = setTimeout(attempt, 2500)
  }

  /**
   * 层1 的接收确认：任务正文已经在启动行里交给 CLI，这里只等它把这次的用户消息写进 transcript。
   * inline（pi/codex）比对正文指纹；tool-read（codebuddy/qoder）只认文件引用出现 ——
   * 它们的首条用户消息文本只有 `@path`，比对正文必然失败。
   * 一律看尾部：resume 出来的会话头部是历史消息，只有尾部才是这次刚提交的。
   * 确认不了不报错，转「已提交待确认」，绝不重复投递。
   */
  private startDeliveryConfirm(
    id: string,
    managed: Managed,
    setRuntime: (phase: TerminalRuntimeState['phase'], message?: string, uncertain?: boolean) => void
  ): void {
    const mode = managed.delivery?.promptFileMode ?? 'inline'
    const timeout = managed.delivery?.transcriptConfirmMs ?? 30_000
    const ref = managed.promptFile ? basename(managed.promptFile).toLowerCase() : ''
    // 定位一次就记住；每次轮询都遍历整棵会话目录会把主进程拖住
    let file = ''
    let seenBytes = -1
    let last = ''
    const startedAt = Date.now()
    const stop = (): void => {
      if (managed.deliveryTimer) clearInterval(managed.deliveryTimer)
      managed.deliveryTimer = undefined
    }
    managed.stopDeliveryWatch = stop
    // 判定放在异步回调里：定位与读尾都是 await，间隔里可能已经过了两轮 tick
    let confirming = false
    managed.deliveryTimer = setInterval(() => {
      // 会话没了、已结束、或已经判过异常，都不要再改状态
      if (this.map.get(id) !== managed || managed.done ||
        managed.runtime.phase === 'error' || managed.runtime.phase === 'ended') {
        stop()
        return
      }
      const adapter = managed.info.cli === 'shell' ? undefined : getAdapter(managed.info.cli)
      const nid = managed.info.nativeSessionId
      if (!nid || !adapter?.parseTranscript || confirming) return
      confirming = true
      void (async (): Promise<boolean> => {
        if (!file) file = (await locateSessionFile(adapter, nid, managed.home))?.file ?? ''
        if (file) {
          // 文件没长大就不用重新解析：一轮会话尾部可能上兆
          const bytes = await sizeOf(file)
          if (bytes !== seenBytes) {
            seenBytes = bytes
            last = await lastUserMessageOf(adapter, file) ?? ''
          }
        }
        if (!last) return false
        const received = plainKey(last)
        return mode === 'inline' ? fingerprintHit(received, managed.deliveryText) : received.includes(ref)
      })()
        .catch((error: unknown) => {
          console.error('读取层1 投递确认失败', error)
          return false
        })
        .then((hit) => {
          // 判据是异步拿到的，用之前先看一眼会话还在不在、有没有已经结束
          if (this.map.get(id) !== managed || managed.done ||
            managed.runtime.phase === 'error' || managed.runtime.phase === 'ended') return
          if (hit) {
            stop()
            // 终端存活期间始终保留任务文件，供用户查阅与模型复读，不设定时器提前删除；
            // 终端退出后同样保留（见 remove）：启动行回显的路径在历史正文、结果文档里仍可点击，
            // 删掉会让资源管理器定位必然失败。残骸由 writePromptFile 的 sweepStale 兜底。
            managed.promptSubmitted = true
            setRuntime('running', '任务已投递（transcript 确认）')
            return
          }
          if (Date.now() - startedAt >= timeout) {
            stop()
            managed.promptSubmitted = true
            setRuntime('running', '任务已随启动行提交，接收未确认；请勿重复投递', true)
          }
        })
        .finally(() => {
          confirming = false
        })
    }, DELIVERY_POLL_MS)
    managed.deliveryTimer.unref?.()
  }

  /** 会话列表推送（输出会高频触发，这里限流到 1s 一次） */
  private emitSessions(): void {
    this.emit(CH.sessionsChanged, this.sessions())
  }

  private touch(m: Managed): void {
    const now = Date.now()
    m.lastOutputAt = now
    m.lastPtyOutputAt = now
    // 出过输出才算「活跃过」；有新输出就重新武装静默通知
    m.hadOutput = true
    m.idleNotified = false
    let revived = false
    if (!m.done && m.runtime.phase === 'ended') {
      // CLI 退出后 shell 提示符也会产出数据，单凭一次输出不能断定会话还活着。
      // 先拉回执行中，避免「已结束标题 + 终端仍在跑」；真结束由收回定时器在静默后落回。
      m.runtime = {
        ...m.runtime,
        phase: 'running',
        message: '正在执行',
        changedAt: now,
        sessionEndedAt: undefined,
        hookTool: undefined
      }
      m.revivedFromEnd = true
      revived = true
    }
    if (m.revivedFromEnd) this.armEndSettle(m)
    // 复活是关键状态变化，不能被 1s 限流吞掉：否则最后一条输出之后界面可能一直停在「已结束」
    if (revived) {
      this.notifiedAt = now
      this.emitSessions()
      return
    }
    if (now - this.notifiedAt < 1000) return
    this.notifiedAt = now
    this.emitSessions()
  }

  reparentChildren(oldId: string, newId: string, workspaceSessionId: string): void {
    for (const managed of this.map.values()) {
      if (managed.info.role !== 'child' || managed.info.parentTermId !== oldId) continue
      managed.info.parentTermId = newId
      managed.info.workspaceSessionId = workspaceSessionId
    }
    this.emitSessions()
  }

  /** 异步：启动前可能要向 adapter 取端口这类现探测的资源（见 CliAdapter.launchEnv） */
  async create(opts: CreateTerminalOptions): Promise<TerminalInfo> {
    const shell = await resolveShell(opts.shell, { distro: opts.wslDistro, cwd: opts.workDir })
    if (!shell) throw new Error('终端不可用：WSL（请确认已启用 WSL 且至少装了一个发行版）')
    const wanted = opts.id ?? randomUUID()
    const mainEnv = opts.role === 'main' ? opts.mainEnv : undefined
    if (mainEnv && this.map.has(wanted)) throw new Error('主会话标识已存在，请重新启动会话')
    const id = this.map.has(wanted) ? randomUUID() : wanted
    const env = { ...process.env } as Record<string, string>
    for (const key of Object.keys(env)) {
      if (['MYCLIS_SSH_TOKEN', 'MYCLIS_SSH_SESSION', 'MYCLIS_DB_TOKEN', 'MYCLIS_DB_SESSION', 'MYCLIS_BRIDGE_URL'].includes(key.toUpperCase())) delete env[key]
    }
    if (mainEnv) {
      Object.assign(env, mainEnv)
      // wsl.exe 只把 WSLENV 白名单里的变量带进发行版：主 CLI 的 SSH/DB 凭据必须显式登记，
      // 否则 Linux 侧读不到 MYCLIS_SSH_TOKEN，AI 会直接判定「启动时没有挂载变量」。
      if (opts.shell === 'wsl') applyWslEnv(env, Object.keys(mainEnv))
    }
    // CLI 自己声明要带的启动环境（codebuddy 的 SERVER__PORT 之类）：通用层不认具体 CLI。
    // 没有声明的 CLI 一次都不 await，启动时序与原来完全一致。
    const hook = opts.cli === 'shell' ? undefined : getAdapter(opts.cli)?.launchEnv
    const launchEnv = hook ? await hook() : undefined
    if (launchEnv) Object.assign(env, launchEnv)
    const proc = pty.spawn(shell.file, shell.args, {
      name: 'xterm-256color',
      cols: 120,
      rows: 30,
      cwd: opts.workDir,
      env
    })
    const info: TerminalInfo = {
      id,
      workspaceSessionId: opts.workspaceSessionId,
      role: opts.role,
      profileId: opts.profileId,
      profileLabel: opts.label,
      permissionMode: opts.permissionMode,
      taskKind: opts.taskKind,
      index: opts.index,
      cli: opts.cli,
      model: opts.model,
      workDir: opts.workDir,
      extraWorkDirs: opts.extraWorkDirs,
      shell: opts.shell,
      wslDistro: opts.shell === 'wsl' ? opts.wslDistro : undefined,
      nativeSessionId: opts.nativeSessionId,
      flowId: opts.flowId,
      flowTask: opts.flowTask,
      teamId: opts.teamId,
      parentTermId: opts.parentTermId,
      runId: opts.runId
    }
    const startedAt = Date.now()
    const managed: Managed = {
      info,
      proc,
      startedAt,
      home: opts.cliHome ?? homedir(),
      lastOutputAt: startedAt,
      lastPtyOutputAt: startedAt,
      attached: false,
      raw: '',
      plainTail: '',
      hookTools: [],
      delivery: opts.delivery,
      promptFile: opts.promptFile,
      deliveryText: opts.promptFile ? opts.autoPrompt : undefined,
      runtime:
        opts.role === 'shell'
          ? // 纯 shell 没有 CLI 要等，一建出来就是就绪态（界面直接挂 xterm，不显示启动层）
            { phase: 'ready', message: '终端已就绪', changedAt: startedAt }
          : { phase: 'booting', message: 'CLI 启动中', changedAt: startedAt },
      concealBoot: !!opts.concealBoot && !!opts.initialCommand,
      manualName: opts.manualName,
      launchLine: opts.initialCommand,
      taskAssignments: opts.taskAssignments ? cloneTaskAssignments(opts.taskAssignments) : undefined
    }
    this.map.set(id, managed)
    if (opts.role === 'child') {
      managed.approvalScreen = new ApprovalScreen(opts.cli, () => {
        if (this.map.get(id) === managed) this.emitSessions()
      })
    }
    this.startUsageWatch(id, managed)
    this.startHeadWatch(id, managed)
    this.emitSessions()
    // 没预分配 id 的 CLI（codex / agy）只能事后观测；纯 shell 会话没有 id 可观测
    if (opts.role !== 'shell' && !info.nativeSessionId) {
      managed.nativeWatch = watchNativeSession({
        cli: opts.cli,
        workDir: opts.workDir,
        home: managed.home,
        startedAt,
        onFound: (nativeSessionId) => this.setNativeSessionId(id, nativeSessionId)
      })
    }
    let screen = ''
    let plain = ''
    let handshakeActive = true
    let settleTimer: NodeJS.Timeout | null = null
    let deliveryTimer: NodeJS.Timeout | null = null
    let keysSent = 0
    let lastKeyAt = 0
    let lastDataAt = Date.now()
    const setRuntime = (
      phase: TerminalRuntimeState['phase'], message?: string, attempt?: number, submissionUncertain?: boolean
    ): void => {
      if (this.map.get(id) !== managed || managed.done) return
      // 启动/投递链路是异步的：确认结果回来时 CLI 可能已经结束，不能把 ended 覆盖回转圈状态
      if (managed.runtime.phase === 'ended' && phase !== 'ended') return
      // 投递确认回来前 CLI 已经结束过一轮（Stop/idle）：确认回调不得再把界面拉回转圈，
      // 否则这一轮已经结束、又不会再有 Stop，转圈会一直转到超时。
      const effective = managed.finishedBeforeConfirm && phase === 'running' ? 'ready' : phase
      managed.runtime = {
        phase: effective,
        message: effective === phase ? message : '等待输入',
        changedAt: Date.now(),
        deliveryAttempt: attempt,
        submissionUncertain
      }
      // 界面先显示加载层、等就绪才挂载终端：启动期（booting 与 delivering）攒下的回显（chcp、CLI 启动行）离开时丢弃；
      // 异常则保留原始输出，「查看终端」还能看到 CLI 自己报的错
      if (managed.concealBoot && effective !== 'booting' && effective !== 'delivering' && effective !== 'error') {
        managed.concealBoot = false
        managed.raw = ''
      }
      this.emitSessions()
    }
    const stopHandshake = (): void => {
      handshakeActive = false
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
    }
    managed.stopStartup = () => {
      stopHandshake()
      if (deliveryTimer) clearInterval(deliveryTimer)
      deliveryTimer = null
      // 层1 的确认轮询也归启动流程管，会话结束时一起停
      if (managed.deliveryTimer) clearInterval(managed.deliveryTimer)
      managed.deliveryTimer = undefined
      this.clearInterrupt(managed)
    }
    let onWslData: (() => void) | undefined
    proc.onData((data) => {
      if (this.map.get(id) !== managed) return
      managed.approvalScreen?.write(data)
      if (managed.attached) this.emit(CH.termData, { id, data })
      else managed.raw = (managed.raw + data).slice(-65536)
      screen = (screen + data).slice(-ECHO_WINDOW)
      plain = (plain + stripAnsi(data)).slice(-ECHO_WINDOW)
      managed.plainTail = plain.slice(-NUDGE_TAIL)
      lastDataAt = Date.now()
      this.touch(managed)
      if (onWslData) onWslData()
      if (opts.cli === 'codebuddy' && codebuddyModuleMissing(stripAnsi(screen))) {
        managed.stopStartup?.()
        setRuntime('error', 'CodeBuddy 工具模块缺失；请在设置页复制诊断并检查当前 Node/NVM 安装')
      }
      if (!opts.autoPrompt && managed.runtime.phase === 'booting' && opts.delivery?.ready?.test(plain)) {
        setRuntime('ready', '输入框已就绪')
      }
      if (managed.runtime.phase === 'running') {
        const isInterruptedEcho = INTERRUPT_ECHO.test(data) || INTERRUPT_ECHO.test(plain)
        const isRecentInterrupt = Boolean(managed.interruptedAt && Date.now() - managed.interruptedAt < 4000)
        const isDeliveryReady = Boolean(opts.delivery?.ready?.test(plain))
        // 显式打断回显（如 agy 的 ⎿ Interrupted）或近期按过中断键后提示符重新出现，均复位回就绪
        if (isInterruptedEcho || (isRecentInterrupt && isDeliveryReady)) {
          this.resetToReady(managed, '等待输入')
        }
      }
      if (!handshakeActive || !opts.handshake) return
      // 等界面稳定后再判定，避免启动过程中连按回车
      if (settleTimer) clearTimeout(settleTimer)
      settleTimer = setTimeout(() => {
        settleTimer = null
        if (!handshakeActive || managed.approvalScreen?.blocksAutoInput()) return
        const key = opts.handshake!(screen)
        if (!key || keysSent >= 6 || Date.now() - lastKeyAt < 800) return
        proc.write(key)
        screen = ''
        keysSent += 1
        lastKeyAt = Date.now()
      }, managed.approvalScreen ? 650 : 400)
    })
    proc.onExit(() => this.remove(id))

    // WSL 侧拿不到 Windows 进程环境，启动环境得跟着命令行一起 export 进去
    const initialLine = opts.initialCommand
      ? `${launchEnvPrefix(opts.shell, launchEnv)}${opts.initialCommand}`
      : undefined
    let initialCommandSent = false
    const sendInitialCommand = (): void => {
      if (initialCommandSent || !this.map.has(id) || !initialLine) return
      initialCommandSent = true
      proc.write(`${initialLine}\r`)
    }

    const prelude = utf8Prelude(opts.shell)
    if (opts.initialCommand) {
      if (opts.shell === 'wsl') {
        // WSL bash 启动探测：监听 shell 提示符特征（[$#%]\s*$ 或 >\s*$）且输出静默 200ms；
        // 配合最短 600ms（防冷启动初始假阳性）与最长 3500ms 强行兜底，彻底解决冷启动或插件加载慢导致命令抢发丢失。
        let promptTimer: NodeJS.Timeout | null = null
        const minTime = startedAt + 600
        const maxTimer = setTimeout(sendInitialCommand, 3500)
        onWslData = (): void => {
          if (initialCommandSent) return
          if (Date.now() < minTime) return
          if (/(?:[$#%]|>)\s*$/.test(plain.trimEnd())) {
            if (promptTimer) clearTimeout(promptTimer)
            promptTimer = setTimeout(() => {
              clearTimeout(maxTimer)
              sendInitialCommand()
            }, 200)
          }
        }
      } else {
        // 先把控制台切到 UTF-8（否则中文指令会被 GBK 码页吃掉），再键入 CLI 启动命令
        if (prelude) {
          setTimeout(() => {
            if (this.map.has(id)) proc.write(`${prelude}\r`)
          }, 500)
        }
        setTimeout(sendInitialCommand, prelude ? 1600 : 600)
      }
    }
    if (opts.promptFile) {
      // 层1：任务正文在启动行里就交给 CLI 了，这里只等它把这次的用户消息写进 transcript
      setRuntime('delivering', '任务已随启动行提交，等待接收确认')
      this.startDeliveryConfirm(id, managed, (phase, message, uncertain) =>
        setRuntime(phase, message, undefined, uncertain)
      )
    } else if (opts.autoPrompt) {
      // reviewer 投递必须确认文本真正进入输入框；禁止超时后盲打正文或回车。
      // 投递前再剥一次 ESC：正文里的 `\x1b` 会把括号粘贴提前闭合，后半段变成键盘输入。
      const prof = opts.delivery
      const promptText = opts.autoPrompt.replace(/\u001b/g, '')
      const probes = [plainKey(promptText.slice(0, 32)), plainKey(promptText.slice(-32))].filter(Boolean)
      let attempt = 0
      let promptTyped = false
      const verifyTranscript = async (): Promise<boolean> => {
        const nid = managed.info.nativeSessionId
        const adapter = managed.info.cli === 'shell' ? undefined : getAdapter(managed.info.cli)
        if (!nid || !adapter?.parseTranscript) return false
        try {
          const file = (await locateSessionFile(adapter, nid, managed.home))?.file
          const query = file ? initialQueryOf(adapter, await readHeadLines(file)) : undefined
          const received = plainKey(query ?? '')
          const expected = plainKey(promptText)
          return received.length >= Math.min(60, expected.length) && expected.startsWith(received)
        } catch (error) {
          console.error('读取任务投递确认失败', error)
          return false
        }
      }
      const deliver = (): void => {
        attempt += 1
        // 每次重试都是一次全新的投递：上一轮「确认前已结束」的标记不能压制这一轮
        managed.finishedBeforeConfirm = false
        let state: 'boot' | 'typed' | 'verify' = 'boot'
        let typedAt = 0
        let verifyAt = 0
        let lastVerifyAt = 0
        let matchSince = 0
        let bootAt = Date.now()
        let approvalTick = 0
        /** transcript 确认在跑（异步），未落地前不重复发起 */
        let verifying = false
        if (deliveryTimer) clearInterval(deliveryTimer)
        handshakeActive = true
        keysSent = 0
        setRuntime('booting', '等待 CLI 输入框就绪', attempt)
        if (promptTyped) {
          plain = ''
          screen = ''
          promptTyped = false
          proc.write('\x15')
        }
        deliveryTimer = setInterval(() => {
          if (this.map.get(id) !== managed || managed.done || managed.runtime.phase === 'error') {
            managed.stopStartup?.()
            return
          }
          const now = Date.now()
          if (managed.approvalScreen?.current()) {
            approvalTick ||= now
            return
          }
          if (approvalTick) {
            const paused = now - approvalTick
            bootAt += paused
            if (typedAt) typedAt += paused
            if (verifyAt) verifyAt += paused
            approvalTick = 0
          }
          const quiet = now - lastDataAt > (prof?.readyQuietMs ?? 1200)
          if (state === 'boot') {
            // 就绪 = 输入框文案命中 且（屏幕静默 或 文案已稳定出现）。
            // qoder 空闲界面有持续重绘的状态栏/光标，全局静默几乎永远等不到，
            // 只靠 quiet 会把投递饿死到超时（正文根本没粘贴进去）。
            // 文案稳定出现 2.5s 作为兜底：既避开发起瞬间的握手/hook 抢键，又不被重绘饿死。
            // 只匹配最近一屏：累积文本会让「banner 里出现过一次」冒充「此刻就绪」。
            const matched = !!prof?.ready && prof.ready.test(plain.slice(-READY_WINDOW))
            if (matched && !matchSince) matchSince = now
            else if (!matched) matchSince = 0
            const stable = matchSince > 0 && now - matchSince > (prof?.readyStableMs ?? 2500)
            const ready = prof?.ready
              ? matched && (quiet || stable)
              : !!prof?.allowSilentFallback && quiet && now - bootAt > 3000
            if (!ready) {
              if (now - bootAt > (prof?.readyTimeoutMs ?? 60000)) {
                managed.stopStartup?.()
                setRuntime('error', '等待 CLI 输入框超时；可手动重试投递', attempt)
              }
              return
            }
            stopHandshake()
            state = 'typed'
            typedAt = now
            plain = ''
            // 真正粘贴新任务了：这是新的一轮，之前（比如 resume 回放）的 Stop 不算数
            managed.finishedBeforeConfirm = false
            setRuntime('delivering', '正在投递任务', attempt)
            promptTyped = true
            proc.write(`\x1b[200~${promptText}\x1b[201~`)
            return
          }
          if (state === 'verify') {
            if (now - verifyAt < 4000) return
            if (now - verifyAt < 30000 && now - lastVerifyAt < 2000) return
            if (verifying) return
            lastVerifyAt = now
            // 读 transcript 是异步的：这一轮没回来之前不要再起一趟，也不要把状态改掉
            verifying = true
            void verifyTranscript()
              .catch((error: unknown) => {
                console.error('读取任务投递确认失败', error)
                return false
              })
              .then((ok) => {
                if (this.map.get(id) !== managed || managed.done || managed.runtime.phase === 'error') return
                if (ok) {
                  managed.stopStartup?.()
                  setRuntime('running', '任务已投递（transcript 确认）', attempt)
                } else if (Date.now() - verifyAt >= (prof?.transcriptConfirmMs ?? 30000)) {
                  managed.stopStartup?.()
                  setRuntime('running', '任务已提交但接收未确认；等待结果，请勿重复投递', attempt, true)
                }
              })
              .finally(() => {
                verifying = false
              })
            return
          }
          if (now - typedAt < 800) return
          const echoed = plainKey(plain)
          if (probes.length > 0 && probes.every((probe) => echoed.includes(probe))) {
            managed.promptSubmitted = true
            managed.stopStartup?.()
            proc.write('\r')
            setRuntime('running', '任务已投递', attempt)
            return
          }
          if (now - typedAt < (prof?.echoTimeoutMs ?? 7000)) return
          // 折叠证据由适配器声明：codebuddy/qoder 是 [Pasted text #N]，codex 是 [Pasted Content N chars]，pi 是 [paste #N]
          const folded = !!prof?.foldedEcho && prof.foldedEcho.test(echoed)
          if (!folded) {
            managed.stopStartup?.()
            setRuntime('error', '任务回显未确认，尚未提交；可查看终端后重试投递', attempt)
            return
          }
          // 折叠回显只证明输入框收下了粘贴；提交后只能等确认，不能再次整段重投。
          state = 'verify'
          verifyAt = now
          managed.promptSubmitted = true
          setRuntime('delivering', '任务已提交，等待接收确认', attempt, true)
          proc.write('\r')
        }, 300)
      }
      managed.retryPrompt = deliver
      deliver()
    } else {
      setTimeout(stopHandshake, 12000)
      // 没有稳定 placeholder 的 CLI（如 Pi）用静默作为主终端 ready 的兜底。
      setTimeout(() => {
        if (this.map.has(id) && managed.runtime.phase === 'booting') setRuntime('ready', '终端已就绪')
      }, 15000)
    }
    return info
  }

  write(id: string, data: string): void {
    const managed = this.map.get(id)
    if (!managed) return
    if (!/^\x1b\[(?:I|O|<\d+;\d+;\d+[Mm])$/.test(data)) managed.approvalScreen?.invalidate()
    // 用户在终端里明确按下中断键（单独 ESC 或 Ctrl+C）：
    // 严格排除 ANSI 控制序列（\x1b[... / \x1bO... 等方向键、鼠标和功能键序列）
    const isInterruptKey =
      data === '\x03' ||
      data === '\x1b' ||
      (/^\x1b+$/.test(data) && !/^\x1b(?:\[|\]|O)/.test(data))
    if (isInterruptKey && managed.runtime.phase !== 'ended' && managed.runtime.phase !== 'done') {
      // 先通知上层：编排会话要把节点收成失败，普通子任务要让台账收敛。
      // 只改终端状态不够 —— 编排界面的转圈由节点状态驱动，节点不动就会一直转。
      for (const cb of this.interruptListeners) cb(id)
    }
    managed.proc.write(data)
    if (managed.runtime.phase === 'ready') {
      // 焦点上报（\x1b[I）、鼠标回传这类纯控制序列是终端挂载/TUI 带来的自动回包，
      // 不算「开始交互」；只有剥掉转义与控制字符后还有可见字符的键入才推到 running，
      // 否则刚进工作台页卡就转圈，看起来像已经在执行任务。
      const visible = data
        .replace(/\x1b\[[0-9;:<=?>!]*[ -/]*[@-~]/g, '')
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/[\x00-\x1f\x7f\x80-\x9f]/g, '')
      // 能上报 hooks 的 CLI 会自己用 UserPromptSubmit 报「这一轮真开始了」。这里再按「敲了可见字符」
      // 猜执行中就多了一条收不回来的路：用户往输入框粘一段没按回车就走开，CLI 不会开回合、
      // 也就不会有 Stop，转圈会一直转到下次真正提问为止（团队里的团长节点就是这么卡住的）。
      // 只有根本拿不到 hooks 的 CLI 才继续用敲键兜底点亮执行中；
      // 判据与安装托管 hooks 的口径保持一致（hookConfig 或 hookExtensionArgs，pi 走的是后者）。
      const hooksInstallable = (() => {
        const adapter = getAdapter(managed.info.cli)
        return !!adapter?.hookConfig || !!adapter?.hookExtensionArgs
      })()
      if (visible && !hooksInstallable) {
        managed.runtime = { phase: 'running', message: '已开始交互', changedAt: Date.now() }
        this.emitSessions()
      }
    } else if (managed.runtime.phase === 'running' && isInterruptKey) {
      this.clearInterrupt(managed)
      // 用户已明确按下中断：立即撤掉转圈与工具栈，不再等 hookTools 清空 ——
      // 被中断的工具往往收不到 PostToolUse，旧逻辑会永远等不到复位条件。
      // 若 CLI 其实还在跑，后续 hook 事件会重新把阶段点亮。
      this.resetToReady(managed, '等待输入')
      managed.interruptedAt = Date.now()
      // 兜底：复位后极短时间内若又被事件拉回 running 且没有工具在跑，再收敛一次
      managed.interruptTimer = setTimeout(() => {
        managed.interruptTimer = undefined
        if (this.map.get(id) !== managed || managed.done) return
        if (managed.runtime.phase !== 'running') return
        if (managed.hookTools.length === 0) {
          this.resetToReady(managed, '等待输入')
        }
      }, 600)
      managed.interruptTimer.unref?.()
    }
  }

  /**
   * 手机端对话输入：把一段正文粘进当前输入框，再单独按一次回车提交。
   * 正文和回车必须分两次写：拼在同一批数据里，TUI 会把整批当成一次粘贴，
   * 其中的 \r 变成长文本里的换行，输入框收下文字却不提交 —— 手机上看就是「消息进了输入框，没发出去」。
   * 与启动投递（deliver / pasteWithConfirm）同一口径：bracketed paste 包住正文，回车另发。
   * 会话不存在、已结束或正文为空时返回 false，由调用方回错误。
   */
  sendChatMessage(id: string, text: string): boolean {
    const managed = this.map.get(id)
    if (!managed || managed.done) return false
    // 控制字符会被终端误判成按键（\r 更是直接提交），只保留换行，其余一律换成空格
    const body = text.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim()
    if (!body) return false
    managed.approvalScreen?.invalidate()
    managed.proc.write(`\x1b[200~${body}\x1b[201~`)
    // 等正文确实进了输入框再回车：短消息看回显，长文会被折成 [Pasted text #N] 看不到正文，到上限就按
    const probe = plainKey(body.slice(0, 24))
    const startedAt = Date.now()
    const submit = (): void => {
      if (this.map.get(id) !== managed) return
      const waited = Date.now() - startedAt
      const echoed = Boolean(probe) && plainKey(managed.plainTail).includes(probe)
      if (waited < CHAT_ECHO_MAX_MS && !(echoed && waited >= CHAT_ECHO_MIN_MS)) {
        const timer = setTimeout(submit, CHAT_ECHO_POLL_MS)
        timer.unref?.()
        return
      }
      managed.proc.write('\r')
    }
    const first = setTimeout(submit, CHAT_ECHO_MIN_MS)
    first.unref?.()
    return true
  }

  /**
   * 从进程内给终端发 Ctrl+C（编排中断用）。
   * 终端不存在、已结束或已完成时返回 false；子终端归各自 CLI 管，调用方只应传主终端。
   */
  interrupt(id: string): boolean {
    const managed = this.map.get(id)
    if (!managed || managed.done) return false
    if (managed.runtime.phase === 'ended' || managed.runtime.phase === 'done') return false
    managed.proc.write('\x03')
    return true
  }

  resize(id: string, cols: number, rows: number): void {
    try {
      const managed = this.map.get(id)
      managed?.proc.resize(Math.max(20, cols), Math.max(6, rows))
      managed?.approvalScreen?.resize(Math.max(20, cols), Math.max(6, rows))
    } catch {
      /* pty 已退出时忽略 */
    }
  }

  private remove(id: string): void {
    const managed = this.map.get(id)
    if (!managed) return
    this.map.delete(id)
    managed.stopStartup?.()
    managed.stopDeliveryWatch?.()
    managed.approvalScreen?.dispose()
    managed.nativeWatch?.stop()
    managed.usageWatch?.stop()
    // 投递正文不随终端退出删除：启动行与结果文档里的路径会在会话结束后继续被点击，
    // 删掉之后资源管理器只能报「未找到文件」。.clichilds/ 已被 gitignore，
    // 残骸由 writePromptFile 的 sweepStale 在同目录下次写入时按 24h 清理。
    managed.promptFile = undefined
    if (managed.queryTimer) clearTimeout(managed.queryTimer)
    if (managed.toolFlashTimer) clearTimeout(managed.toolFlashTimer)
    this.clearInterrupt(managed)
    this.clearEndSettle(managed)
    this.emit(CH.termExit, { id })
    for (const cb of this.exitListeners) cb(managed.info, managed.runtime)
    if (managed.info.role === 'main') {
      for (const child of [...this.map.values()]) {
        if (child.info.role === 'child' && child.info.parentTermId === id) this.kill(child.info.id)
      }
    }
    this.emitSessions()
  }

  kill(id: string): void {
    const managed = this.map.get(id)
    if (!managed) return
    this.remove(id)
    try {
      managed.proc.kill()
    } catch (error) {
      console.error('关闭终端进程失败', error)
    }
  }
}
