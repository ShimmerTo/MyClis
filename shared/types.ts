// 主进程与渲染进程共用的类型与 IPC 通道定义
import type { SshHostApi } from './ssh'
import type { DatabaseHostApi } from './database'

export type CliId = 'codex' | 'qoder' | 'codebuddy' | 'pi' | 'agy'

/** 终端角色：主会话 / 子任务终端 / 用户手动开的纯 shell */
export type TerminalRole = 'main' | 'child' | 'shell'

/**
 * 终端里跑的东西：某个 CLI，或一个纯 shell。
 * 纯 shell 没有 CLI 适配器 —— 不读 transcript、不跟随用量、不写会话历史，
 * 因此凡是拿它去查适配器的地方都必须先按 role 排除。
 */
export type TerminalProgram = CliId | 'shell'

export interface CliPermissionOption {
  id: string
  label: string
  description: string
  dangerous?: boolean
}

export type TerminalKind = 'powershell' | 'wsl'

/** 两种系统终端（唯一定义处）：设置页下拉、引导页、执行页顶部「终端」菜单共用 */
export const TERMINALS: { id: TerminalKind; label: string }[] = [
  { id: 'powershell', label: 'PowerShell' },
  { id: 'wsl', label: 'WSL' }
]

/** WSL 可用性与发行版清单；distros 为空就是机器上没有能用的发行版 */
export interface WslStatus {
  available: boolean
  distros: string[]
}

export type ThemeKind = 'paper' | 'light' | 'dark'

/** 皮肤清单（唯一定义处）：paper 纯净浅色 / light 护眼浅色 / dark 深色 */
export const THEMES: { id: ThemeKind; label: string }[] = [
  { id: 'paper', label: '浅色' },
  { id: 'light', label: '护眼' },
  { id: 'dark', label: '深色' }
]

/** 子 CLI 窗口展示形式：纵向堆叠 / 横向并排 / 窗格（网格） */
export type ReviewerLayout = 'vertical' | 'horizontal' | 'pane'
/** 三种展示形式（唯一定义处）：设置页与执行页右上角的切换共用 */
export const REVIEWER_LAYOUTS: { id: ReviewerLayout; label: string }[] = [
  { id: 'vertical', label: '纵向' },
  { id: 'horizontal', label: '横向' },
  { id: 'pane', label: '窗格' }
]
/** 每格尺寸策略：fixed = 固定尺寸（作为上限）；equal = 均分可用空间 */
export type ReviewerSizeMode = 'fixed' | 'equal'

/** 纵向 / 窗格每格高度的取值区间（px） */
export const REVIEWER_HEIGHT_MIN = 160
export const REVIEWER_HEIGHT_MAX = 2000
/** 横向每格宽度的取值区间（px）：比高度下限高，太窄的终端既读不了也放不下一行命令 */
export const REVIEWER_WIDTH_MIN = 240
export const REVIEWER_WIDTH_MAX = 1600
/** 窗格每行格数的取值区间 */
export const PANE_COLUMNS_MIN = 1
export const PANE_COLUMNS_MAX = 6
/** 执行页的会话切换方式：tabs = 顶部常驻页卡；hover = 鼠标移到顶部弹悬浮卡片（旧版） */
export type WorkbenchMode = 'tabs' | 'hover'

/** 文件对比的展示形式：统一视图 / 并排视图 */
export type DiffMode = 'unified' | 'split'

/** 状态栏显示方案：hidden = 不显示；always = 常驻显示（默认）；hover = 鼠标移到热区浮窗显示、移开隐藏 */
export type StatusBarMode = 'hidden' | 'always' | 'hover'

export interface UiConfig {
  reviewerLayout: ReviewerLayout
  /** 横向：每格宽度策略 */
  horizontalWidthMode: ReviewerSizeMode
  /** horizontalWidthMode=fixed 时每格宽度（px） */
  horizontalWidth: number
  /** 纵向：每格高度策略 */
  verticalHeightMode: ReviewerSizeMode
  /** verticalHeightMode=fixed 时每格高度（px） */
  verticalHeight: number
  /** 窗格：每行格数（最多两排，装不下自动加列；高度与宽度一律均分） */
  paneColumns: number
  /** 终端打开模式：页卡（默认）/ 隐藏式卡片 */
  workbenchMode: WorkbenchMode
  /** 输出抽屉高度（px）：用户拖过就按他的来，窗口变小时由渲染层按上下限夹紧 */
  outputDrawerHeight: number
  /** 变更抽屉高度（px） */
  changesDrawerHeight: number
  /** 变更面板的文件对比模式（统一 / 并排），跨会话记住 */
  diffMode: DiffMode
  /** 终端状态栏显示方案 */
  statusBarMode: StatusBarMode
  /**
   * CLI 发布产出时自动展开底部输出抽屉并定位到新产出的文档；
   * 关掉只更新状态栏的产出计数，不打断当前视线。
   */
  autoOpenOutput: boolean
}

/** 系统通知开关 */
export interface NotificationConfig {
  /** 某个 CLI 持续一段时间没有输出时发系统通知提醒 */
  cliIdle: boolean
}

/** 自动更新设置 */
export interface UpdateConfig {
  /** 发现新版后自动把安装包下载下来；下次启动时拉起安装程序静默安装 */
  autoDownload: boolean
  /** 用户已经看过的版本号，用来消掉设置入口的红点 */
  lastDismissedVersion: string
}

/** 更新阶段：无新版 / 有新版 / 下载中 / 已下载待安装 / 出错 */
export type UpdatePhase = 'idle' | 'available' | 'downloading' | 'ready' | 'failed'

/** GitHub Release 里挑出来的一个新版本 */
export interface UpdateInfo {
  /** 规范版本号（去掉 tag 的前缀 v） */
  version: string
  tag: string
  publishedAt?: string
  /** Release 正文，直接作为更新日志展示 */
  notes: string
  releaseUrl: string
  asset: {
    name: string
    url: string
    size: number
    /** .sha256 摘要文件的下载地址；没有该文件时为空，此时只校验文件大小 */
    digestUrl?: string
  }
}

/** 更新面板要展示的全部状态；主进程算好推给渲染层，渲染层不自己判断版本大小 */
export interface UpdateState {
  currentVersion: string
  /** 未打包（开发版）时不检测也不安装 */
  packaged: boolean
  phase: UpdatePhase
  latest?: UpdateInfo
  /** 已经下载完成、等着下次启动安装的版本 */
  downloadedVersion?: string
  /** 下载进度（0~1），只在 downloading 阶段有意义 */
  progress?: number
  error?: string
  config: UpdateConfig
}

/** 便签浮窗的收起方式：pinned = 展开后常驻（点外面不收起）；blur = 失去焦点后隐藏 */
export type NotePanelMode = 'pinned' | 'blur'

/** 便签设置 */
export interface NotesConfig {
  /** 浮窗行为 */
  panelMode: NotePanelMode
  /** 全局划词（UIA 浮窗）已下线，恒为 false；字段保留只为兼容旧配置 */
  selectionCaptureEnabled: boolean
}

// 逻辑归属标识，不是真实路径，也不能用作 CLI 工作目录。
export const DEFAULT_NOTES_DIR = 'myclis:default-notes'
export const LOCAL_NOTE_SELECTION_EVENT = 'myclis-note-selection-inspect'
export interface NoteSelectionInput { text: string; x: number; y: number }

/** 子任务执行策略 */
export interface ReviewConfig {
  /** 子任务从被拉起那一刻起，多久还没写出结果文件就算失败（分钟） */
  childTimeoutMinutes: number
  pollIntervalMinutes: number
}

export const DEFAULT_POLL_INTERVAL_MINUTES = 1
export const POLL_INTERVAL_MIN_MINUTES = 1
export const POLL_INTERVAL_MAX_MINUTES = 30

/** 子任务结果超时：默认 1 小时，可配置区间 5 ~ 720 分钟 */
export const DEFAULT_CHILD_TIMEOUT_MINUTES = 60
export const CHILD_TIMEOUT_MIN_MINUTES = 5
export const CHILD_TIMEOUT_MAX_MINUTES = 720

/** 每个子任务允许的重试次数：失败后最多再拉起这么多次（1 次首拉 + 2 次重试） */
export const MAX_CHILD_RETRIES = 2

/**
 * 旧配置迁移专用；新配置统一使用 CommandConfig[]。
 * 只有这三类是旧版 skillPrompts 里存过正文的，之后的内置命令不在其中。
 */
export interface SkillPrompts {
  design: string
  write: string
  review: string
}

/**
 * 每个 CLI 类型可选的模型清单，由设置页手工维护。
 * 唯一来源：CLI 档案的模型输入只拿它做候选，不再去问 CLI 自己。
 */
export type CliModelLists = Record<CliId, string[]>

/** 一条可在启动页分配给不同角色的 CLI 档案。 */
export interface CliConfig {
  id: string
  cli: CliId
  /** 显示别名；留空 = 自动用「CLI名-模型名-权限名」 */
  alias: string
  model?: string
  /** 由各 CLI 适配器声明的权限模式 id */
  permissionMode: string
}

/** 启动页的角色分配；三类子任务都可以不选择。 */
export interface LaunchConfig {
  mainCliId: string
  /**
   * 启动页选中的项目（按选择顺序）：第一项是主项目，也是主终端的执行目录（= workDir）；
   * 其余是子项目，只把绝对路径写进提示词并在任务栏并列展示，不作为执行目录。
   * 一项都没选时为空，此时不允许启动。
   */
  workDirs: string[]
  /** 主项目目录（= workDirs[0]）；已不在 workDirs 里时读配置时清空 */
  workDir: string
  designCliIds: string[]
  /** 可多选；按模块拆分，一个编写 CLI 一份开发文档 */
  codeWriterCliIds: string[]
  codeReviewCliIds: string[]
}

/**
 * 托管 hooks：关掉时必须把写进 CLI 配置的那几段摘干净。
 * autoApprove 是**每个 CLI 各一个**的工具审批开关：开了等于 PreToolUse 一律放行。
 * 存了 true 不代表一定放行得了 —— codex / pi 认不到裁决，那一栏在界面上是禁用态。
 */
export interface AgentHooksConfig {
  /** 隐藏开关：默认常开，停报或卸载时的唯一出口，界面不再暴露 */
  enabled: boolean
  autoApprove: Record<CliId, boolean>
}

/** AI 电脑控制设置 */
export interface ComputerConfig {
  /** 是否启用 AI 电脑控制总开关 */
  enabled: boolean
  /** 鼠标移到屏幕四角（特别是 (0,0)）时是否触发紧急熔断（Fail-Safe） */
  failSafeCorner: boolean
  /** 全局急停快捷键描述 */
  emergencyHotkey: string
  /** 每次模拟动作之间的安全延时间隔（毫秒） */
  actionDelayMs: number
  /** 文本输入时是否优先使用 Windows 剪贴板快速粘贴 */
  useClipboardForText: boolean
  /** 是否在点击前自动查找并置顶激活目标窗口 */
  autoForegroundWindow: boolean
}

export const DEFAULT_COMPUTER_CONFIG: ComputerConfig = {
  enabled: true,
  failSafeCorner: true,
  emergencyHotkey: 'Ctrl+Alt+Q',
  actionDelayMs: 50,
  useClipboardForText: true,
  autoForegroundWindow: true
}

export interface AppConfig {
  /** 至少 1 个（保存时校验） */
  workDirs: string[]
  terminal: TerminalKind
  /** WSL 发行版名，留空 = 用系统默认发行版；只在 terminal 为 wsl 时生效 */
  wslDistro: string
  /** 可复用的 CLI 档案，可配置多个同类 CLI/模型/权限组合 */
  cliConfigs: CliConfig[]
  /** 各 CLI 类型的可用模型清单（设置页手工维护，供 CLI 档案的模型输入做候选） */
  cliModels: CliModelLists
  /** 启动页最后一次选择 */
  launch: LaunchConfig
  /** 注入给 CLI 的内置/自定义命令 */
  commands: CommandConfig[]
  /** 启动主 CLI 时追加给它的系统提示（不写进命令文件） */
  injections: InjectionConfig[]
  /** 子任务执行策略（超时与重试） */
  review: ReviewConfig
  theme: ThemeKind
  ui: UiConfig
  /** 便签浮窗行为 */
  notes: NotesConfig
  /** 系统通知开关 */
  notifications: NotificationConfig
  /** 有 CLI 会话在跑时阻止系统睡眠（不动显示器）；关掉就随系统电源策略走 */
  preventSleep: boolean
  /** 写进 CLI 自己配置里的托管 hooks（Orca 同款状态上报） */
  agentHooks: AgentHooksConfig
  /** 自动更新设置 */
  update: UpdateConfig
  /** 点窗口关闭按钮时：true = 隐藏到托盘继续跑；false = 直接退出应用 */
  closeToTray: boolean
  /** AI 电脑控制设置 */
  computer: ComputerConfig
}

/** CLI 安装检测结果 */
export interface CliStatus {
  id: CliId
  label: string
  /** 这份结果来自哪个运行环境：`Windows` 或 `WSL · <发行版>`。切换终端时面板跟随的就是它 */
  envLabel?: string
  installed: boolean
  path?: string
  version?: string
  latestVersion?: string
  updateAvailable?: boolean
  updateError?: string
  permissionOptions: CliPermissionOption[]
  health?: 'ok' | 'warning' | 'broken'
  diagnostics?: string[]
  /** 该 CLI 能不能跑一次非交互最小测试；false = 设置页不显示测试按钮 */
  canTestModel: boolean
  /** 认不认 PreToolUse 的 allow 裁决（codex / pi 为 false，设置页那一栏禁用） */
  hookDecision?: boolean
  /** 当前检测环境里这套 hook 能不能装到它身上（agy 只声明了 wsl 环境） */
  hookEnvAvailable?: boolean
  /**
   * 发行版内 Node.js 工具链状态，只有 WSL 检测结果会填：
   * `ok` = 有 Linux 版 node/npm；`missing` = 根本没装；`shim` = 只命中 Windows 侧垫片（bash 里跑不起来）；
   * `unknown` = 进不去发行版、探测没跑成。渲染层据此决定「安装」按钮是否要先带出装 Node.js 这一步。
   */
  nodeState?: 'ok' | 'missing' | 'shim' | 'unknown'
  /** 环境是否不可达（如 WSL 未启动、冷启动超时或进不去发行版）；true 时不是 CLI 没装，而是连不上运行环境 */
  envUnavailable?: boolean
}

/** WSL 发行版内 Node.js 的安装结果；cli 是「装完 Node 顺手续装」时带回的该 CLI 状态 */
export interface WslNodeInstallResult {
  /** 实际装上的 Node.js 版本号，形如 v22.14.0 */
  version: string
  /** 发行版内 node 的可执行路径 */
  path: string
  cli?: CliStatus
}

/**
 * CLI 检测的请求参数：省略就按已保存的配置判定当前环境。
 * 设置页换终端/发行版时先带未保存的选择探一次，面板才不用等保存才跟随。
 */
export interface CliDetectRequest {
  terminal?: TerminalKind
  wslDistro?: string
  /** 是否强制重新探测（绕过磁盘和内存缓存，现场重新执行探测脚本） */
  force?: boolean
}

/**
 * 写进 CLI 的命令正文与注入提示要用到的 shell 方言：
 * Windows 侧是 PowerShell + curl.exe，WSL 发行版里是 bash + curl。
 * 桥地址两边都是 127.0.0.1，区别只在能不能真的打到（由主进程实测）。
 */
export interface SkillDialect {
  /** 发请求用的命令名 */
  http: 'curl.exe' | 'curl'
  /** 命令示例代码块的语言标记 */
  fence: 'powershell' | 'bash'
  /** 正文里绝对路径该写成什么形态 */
  pathStyle: 'windows' | 'posix'
  /**
   * 提交 JSON 正文的写法：
   * file = `--data-binary "@路径"`；stdin = `--data-binary @- < 路径`。
   * WSL 里只有 Windows 的 curl.exe 认得宿主的 127.0.0.1（发行版自己的回环不是宿主），
   * 而 curl.exe 是 Windows 程序、读不了 `/mnt/c/…` 这种 POSIX 路径 —— 交给 shell 重定向进 stdin，
   * 路径形态就还是发行版自己的，两边都不用猜。
   */
  body: 'file' | 'stdin'
}

export const WIN_DIALECT: SkillDialect = { http: 'curl.exe', fence: 'powershell', pathStyle: 'windows', body: 'file' }
export const WSL_DIALECT: SkillDialect = { http: 'curl', fence: 'bash', pathStyle: 'posix', body: 'file' }
/** 发行版里有 curl.exe 且它真能打到宿主 bridge：命令走它，正文走 stdin */
export const WSL_HOST_DIALECT: SkillDialect = { http: 'curl.exe', fence: 'bash', pathStyle: 'posix', body: 'stdin' }

/** 注入正文按终端选择出方言：写进发行版配置里的命令不能带 curl.exe 和反斜杠路径 */
export function dialectForShell(terminal: TerminalKind): SkillDialect {
  return terminal === 'wsl' ? WSL_DIALECT : WIN_DIALECT
}

/** 用某个模型跑一次非交互最小测试的结果 */
export interface CliTestResult {
  ok: boolean
  /** 从发起到 CLI 退出的耗时（ms） */
  elapsedMs: number
  /** 成功时模型回显的内容（已截断） */
  reply?: string
  /** 失败原因（超时、退出码非 0、CLI 未安装…） */
  error?: string
}

export type TriggerKind = 'design' | 'write' | 'review' | 'custom'

export type TerminalPhase = 'booting' | 'ready' | 'delivering' | 'running' | 'done' | 'ended' | 'error'

export interface TerminalRuntimeState {
  phase: TerminalPhase
  message?: string
  changedAt: number
  deliveryAttempt?: number
  submissionUncertain?: boolean
  approval?: ChildApproval
  /** CLI 自己的 hook 报上来的本次任务文本（比 transcript 轮询快，投递走文件时不为空路径） */
  hookPrompt?: string
  /**
   * CLI 自己的 hook 报上来的「工具正在执行」（PreToolUse 入栈、PostToolUse 出栈）；
   * 界面把它画成工具图标转圈。并行工具时露出栈尾（最近开始的那个）。
   */
  hookTool?: { tool: string; detail: string; since: number }
  /**
   * CLI 自己的 hook 报上来的「停在等你操作」：工具名与参数摘要。
   * permission = 权限确认（permission_prompt 通知）；question = 提问工具（AskUserQuestion 这类），
   * CLI 停在选项上等你点，不弹权限框 —— 两者都是「卡在你这边」，显示上要分开说。
   */
  hookApproval?: { kind: 'permission' | 'question'; tool: string; detail: string; since: number }
  /** 最近一次 hook 心跳时间（SessionStart / Stop / SessionEnd 都算） */
  hookAt?: number
  /** 收到 SessionEnd hook 事件的时间戳；收到其他任何 hook 事件或新输出时清空 */
  sessionEndedAt?: number
}

export interface TokenUsage {
  input: number
  output: number
  cachedInput?: number
  reasoning?: number
  total: number
  cost?: number
  credit?: number
  exact: boolean
  updatedAt: number
}

/** skill 发给本机 bridge 的任务上下文。 */
export interface TriggerRequest {
  query: string
  /** 发起请求的主 CLI 工作目录（必须有对应的活跃主会话） */
  workDir: string
  /** 系统提示里给出的本会话 id；填错或会话已结束会被拒绝，省略则回退到该目录最近启动的主会话 */
  session?: string
  commandId?: string
  /** 主 CLI 在 workDir 内生成的总览留痕文档；子终端一律只读参考 */
  documentPath: string
  /** 主 CLI 逐个下发的任务；不填则回落到按类型内置文案 + 共用 documentPath */
  targets?: TriggerTarget[]
}

/** 主 CLI 写给某一个被调起终端的任务。 */
export interface TriggerTarget {
  /** 设置页里的 CLI 档案 id，必须来自本次注入清单列出的那些 */
  profileId: string
  /** 该终端的完整任务指令：目标、范围内改动、明确禁止越界的范围、产出要求 */
  task: string
  /** 只交给这个终端的留痕文档（workDir 内，绝对或相对路径） */
  documents?: string[]
  resumeTermId?: string
}

export interface ChildApproval {
  id: string
  prompt: string
  options: { value: string; label: string }[]
}

export interface ChildControlEntry {
  termId: string
  cli: CliId
  profileId?: string
  profileLabel?: string
  nativeSessionId?: string
  taskKind?: TriggerKind
  live: boolean
  resumable: boolean
  resumeDisabledReason?: string
  runId?: string
  resultFile?: string
  approval?: ChildApproval
}

export interface TriggerResponse {
  count: number
  requested: number
  launched: number
  /** 本次 run 的编号：后续查询状态、等待、重试都要带上它 */
  runId: string
  /** 主 CLI 下一步该做什么，与 /status /wait /retry 的响应语义一致 */
  nextAction: RunNextAction
  /** 仅包含已成功启动的子任务，每个终端一个独立结果文件 */
  resultFiles: string[]
  /** 哪个档案 → 哪份结果，省得主 CLI 去拆文件名 */
  tasks: ChildTargetStatus[]
}

export type ChildState = 'launching' | 'running' | 'waiting-approval' | 'done' | 'failed'

/** 子任务失败原因：拉起失败 / 任务没投递进输入框 / 进程提前退出 / 超时没出结果 */
export type ChildFailure = 'launch' | 'delivery' | 'exit' | 'timeout'

export type RunState = 'active' | 'finished' | 'aborted'

/**
 * 主 CLI 下一步动作，由应用算好，主 CLI 只照着做：
 * wait 继续等 / retry 有失败可重试 / analyze 全部完成去读结果 /
 * report-failure 有失败且不能自动重试 / stop 本次 run 已随主会话结束而作废
 */
export type RunNextAction = 'wait' | 'approve' | 'retry' | 'analyze' | 'report-failure' | 'stop'

/** 某个子任务在一次 run 里的对外状态 */
export interface ChildTargetStatus {
  profileId: string
  label: string
  /** 本次 run 内的序号（1 起），与右侧窗口标题一致 */
  index: number
  state: ChildState
  /** 已经重试过几次（拉起次数 - 1） */
  retries: number
  /** 现在还能不能再重试 */
  canRetry: boolean
  termId?: string
  resultFile?: string
  approval?: ChildApproval
  failure?: ChildFailure
  error?: string
  /** 当前这次拉起已经过去的毫秒数 */
  elapsedMs: number
}

/** 一次 /trigger 下发的整体快照（/status /wait /retry 的响应主体） */
export interface RunSnapshot {
  runId: string
  runState: RunState
  nextAction: RunNextAction
  updatedAt: number
  targets: ChildTargetStatus[]
  /** /wait 专用：本次返回是不是因为有状态变化 */
  changed?: boolean
  reason?: 'transition' | 'timeout' | 'immediate'
}

export interface RetryResponse extends RunSnapshot {
  /** 本次真正重开了的 profileId */
  retried: string[]
  /** 没能重开的及原因（次数用尽、档案已被删…） */
  skipped: { profileId: string; reason: string }[]
}

export interface TerminalInfo {
  id: string
  workspaceSessionId?: string
  role: TerminalRole
  /** 主会话使用的 CLI 档案 */
  profileId?: string
  /** 会话创建时解析好的档案显示名（别名），档案之后被改也不影响在跑的会话 */
  profileLabel?: string
  /** 会话启动时实际使用的权限模式 id（随会话固定，不随档案后续修改而变） */
  permissionMode?: string
  /** 子终端的任务类型 */
  taskKind?: TriggerKind
  /** 子终端的序号（1 起） */
  index?: number
  cli: TerminalProgram
  model?: string
  workDir: string
  /**
   * 同时归属的其它工作目录（子项目）。主终端只在 workDir 里跑，
   * 这些目录只用来在任务栏并列展示同一个会话。
   */
  extraWorkDirs?: string[]
  shell: TerminalKind
  /** 终端跑在哪个 WSL 发行版（留空 = 系统默认）；只有 shell 为 wsl 时有意义 */
  wslDistro?: string
  /** 该 CLI 自己的 session id（不是应用的 pty id）；codex 可能要到首条任务后才补上 */
  nativeSessionId?: string
  /** 子终端所属的主终端 id */
  parentTermId?: string
  /** 结果落盘的 md 路径（子任务完成时有效） */
  resultFile?: string
}

/** 一个存活 pty 会话的可读快照（启动页「进行中的任务」面板用） */
export interface SessionSummary extends TerminalInfo {
  /** 会话创建时间（epoch ms） */
  startedAt: number
  /** 最近一次收到 CLI 输出的时间（epoch ms） */
  lastOutputAt: number
  /** 子终端结果已落盘 */
  done?: boolean
  /** 会话首条用户消息（从 CLI 自己的 transcript 读回，读到前为空） */
  initialQuery?: string
  /** CLI 自己给这条会话起的标题（从 transcript 头部读回，生成较晚或不生成的 CLI 为空） */
  title?: string
  /** 手动改过的会话名称（/myclis-rename）；有值时压过 title 与首问显示 */
  manualName?: string
  runtime: TerminalRuntimeState
  usage?: TokenUsage
}

export interface BridgeInfo {
  port: number
  baseUrl: string
  appVersion: string
  appPath: string
  packaged: boolean
}

/** 四套 CLI 的 jsonl 归一后的对话条目。 */
export interface ChatEntry {
  kind: 'user' | 'assistant' | 'reasoning' | 'tool' | 'system'
  text: string
  /** epoch ms；部分 CLI 的某些记录没有时间 */
  ts?: number
  /** 工具名，仅 kind='tool' 有 */
  name?: string
}

/** 一条历史会话里某个子终端的记录。 */
export interface HistoryChild {
  termId: string
  nativeSessionId?: string
  profileId?: string
  profileLabel?: string
  cli: CliId
  model?: string
  taskKind?: TriggerKind
  index?: number
  resultFile?: string
  done?: boolean
  startedAt: number
  endedAt?: number
  initialQuery?: string
  title?: string
  usage?: TokenUsage
}

/** 跨重启保留的一条主会话；子终端嵌在里面，一起淘汰。 */
export interface HistoryRecord {
  workspaceSessionId?: string
  /** 应用自己的 pty id */
  sessionId: string
  /** 该 CLI 的原生 session id，resume 与读 transcript 都靠它 */
  nativeSessionId?: string
  cli: CliId
  profileId?: string
  profileLabel?: string
  model?: string
  permissionMode?: string
  workDir: string
  /** 同时归属的其它工作目录（子项目）；与主会话同一个会话，任务栏下两个目录都列它 */
  extraWorkDirs?: string[]
  shell: TerminalKind
  startedAt: number
  endedAt?: number
  /** 本条是从哪条历史 resume 出来的 */
  resumedFrom?: string
  initialQuery?: string
  title?: string
  /** 手动改过的会话名称（/myclis-rename）；跟着这条对话走，resume 与重启都保留 */
  manualName?: string
  usage?: TokenUsage
  children: HistoryChild[]
  /** 读时算出的派生值：workDir 还在不在（不落盘） */
  dirMissing?: boolean
}

/** 从各 CLI 自己的会话目录里回填出来的历史。 */
export interface DiscoveredSession {
  nativeSessionId: string
  cli: CliId
  cwd: string
  startedAt: number
  bytes: number
  title?: string
  initialQuery?: string
  /** 命中的 transcript 绝对路径 */
  file: string
  /** 会话跑在哪个环境（决定能否用当前终端 resume）；留空按 PowerShell 处理 */
  shell?: TerminalKind
  /** 本应用启动过（nativeSessionId 命中 history.json） */
  mine: boolean
  dirMissing: boolean
}

export interface TranscriptReq {
  cli: CliId
  nativeSessionId: string
  /** 会话自己的 cwd，仅用于兜底定位与展示 */
  cwd?: string
}

export interface TranscriptPage {
  entries: ChatEntry[]
  truncated: boolean
  totalBytes: number
  file?: string
  reason?: 'file-missing' | 'dir-missing'
}

/** 右侧栏回填请求：整表拿回去，筛法在渲染层 */
export interface DiscoverReq {
  cli?: CliId
  limit?: number
}

/** 终端右键菜单动作（由主进程原生菜单回填给渲染进程执行） */
export type TermMenuAction = 'copy' | 'paste' | 'selectAll' | 'clear' | 'zoomIn' | 'zoomOut' | 'addNote' | 'saveNote'

/** 内置命令角色：前三类会派发子 CLI，rename 只跟本机 bridge 要一次改名 */
export type BuiltinCommandKind = 'design' | 'write' | 'review' | 'rename'

/** 会话名称的字符上限：卡片最多三行，再长只会把列表挤乱 */
export const MAX_SESSION_NAME = 80

/**
 * 会话名称归一：折成单行、压掉多余空白、掐掉超长尾部。
 * 名称来自 CLI 提交的 JSON，多行或整段正文都塞得进来，落盘与展示前必须先过这里。
 */
export function normalizeSessionName(value: unknown): string {
  if (typeof value !== 'string') return ''
  const line = value.replace(/\s+/g, ' ').trim()
  return line.length > MAX_SESSION_NAME ? line.slice(0, MAX_SESSION_NAME) : line
}

export interface CommandConfig {
  /** 稳定 id；内置命令固定为 builtin- 前缀 */
  id: string
  /** 不带前导斜杠 */
  name: string
  enabled: boolean
  /** 内置正文留空 = 使用默认；自定义命令不可为空 */
  prompt: string
  builtinKind?: BuiltinCommandKind
  allowChildClis?: boolean
  childCliIds?: string[]
}

/** 内置注入：present = 输出展示协议；taskname = 依据任务文件给会话起任务名 */
export type BuiltinInjectionKind = 'present' | 'taskname'

export interface InjectionConfig {
  /** 稳定 id；内置注入固定为 builtin- 前缀 */
  id: string
  name: string
  /** 设置页展示的说明；正文由应用固定生成，不落用户配置 */
  description: string
  enabled: boolean
  builtinKind?: BuiltinInjectionKind
}

/** 产出类型：Markdown 文档、图片、视频、http(s) 网址 */
export type OutputMedia = 'markdown' | 'image' | 'video' | 'url'

export interface PresentFileInput {
  path: string
  label?: string
}

export interface PresentRequest {
  workDir: string
  /** 发起会话 id（展示协议 URL 的路径段）；缺失或已失效时回退到该目录最近活跃的主会话 */
  session?: string
  title?: string
  files: PresentFileInput[]
}

export interface OutputArtifact {
  id: string
  label: string
  path: string
  media: OutputMedia
  bytes: number
  mtime: number
}

/** 产物的产生者身份：输出列表第二行按「CLI名 - 模型名」展示 */
export interface OutputProducer {
  /** CLI 适配器显示名，如 codebuddy */
  cliLabel: string
  /** 会话启动时使用的模型；留空表示该 CLI 的默认模型 */
  model?: string
}

export interface OutputBundle {
  id: string
  sessionId: string
  workDir: string
  title: string
  createdAt: number
  source: 'main-cli' | 'reviewer'
  /** 子 CLI 产物取它自己的档案，主 CLI 产物取主会话，都是会话启动时固定的值 */
  producer: OutputProducer
  artifacts: OutputArtifact[]
}

/**
 * 便签类型。三种类型决定 content 的含义与预览方式：
 * text = 正文；file = 文件绝对路径（按扩展名预览内容）；url = 网址；
 * remark = 产出备注（输出抽屉里对某个产出文档写的备注，关联字段见 Note.remark）。
 */
export type NoteKind = 'text' | 'file' | 'url' | 'remark'

/** 便签处理状态；todo 未处理（默认）、doing 进行中、testing 待测试、done 已完成（列表中默认隐藏） */
export type NoteStatus = 'todo' | 'doing' | 'testing' | 'done'

export const NOTE_STATUSES: NoteStatus[] = ['todo', 'doing', 'testing', 'done']

/** kind='remark' 时关联的产出文档（输出抽屉里的产物）；跨会话按路径关联 */
export interface NoteRemarkLink {
  /** 产物的绝对路径（文件类产物）或网址 */
  path: string
  /** 产物展示名（一般是文件名或网址） */
  label: string
  /** 产物类型，决定便签里关联文档怎么打开 */
  media: OutputMedia
}

/** 一条便签；跨重启保留在存储目录（默认 userData/clichilds）下的 notes.json */
export interface Note {
  id: string
  /** 工作目录或 DEFAULT_NOTES_DIR；管理页按归属分组，与执行目录无关 */
  workDir: string
  kind: NoteKind
  /** kind='text'/'remark' 是正文；'file' 是文件绝对路径；'url' 是网址 */
  content: string
  /** 展示名：text 默认取正文前 20 字，file 默认取文件名 */
  title: string
  status: NoteStatus
  order?: number
  /** kind='remark'：这份备注关联的产出文档 */
  remark?: NoteRemarkLink
  execution?: { workspaceSessionId: string; cli: CliId; profileId: string }
  /** 加入时间（epoch ms） */
  createdAt: number
  updatedAt: number
}

/** 便签预览的渲染分支：渲染层只按它分支，不自己判断扩展名 */
export type NoteAssetMedia = 'image' | 'markdown' | 'text' | 'pdf' | 'docx' | 'url' | 'binary'

/** 一条便签解析出来的可渲染内容 */
export interface NoteAssetResult {
  media: NoteAssetMedia
  /** 文本类内容（markdown / text / docx 转出的 HTML） */
  text?: string
  /** 图片的 data URL */
  dataUrl?: string
  /** pdf 的内联地址（自定义协议 clichilds-note://note/<id>） */
  url?: string
  /** 文件绝对路径，事实行与「用系统默认程序打开」用 */
  path?: string
  size?: number
  truncated?: boolean
  reason?: 'missing' | 'too-large' | 'unreadable' | 'unsupported'
}

/** 读一次剪贴板的结果；优先级 文件 → 图片 → 文本 */
export type ClipboardPayload =
  | { kind: 'files'; paths: string[] }
  | { kind: 'image'; path: string }
  | { kind: 'text'; text: string }
  | { kind: 'empty' }

/** git 变更类型（够 UI 分类用，不追求覆盖 plumbing 的全部状态） */
export type ChangeKind =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted'
  | 'typechange'

/** 工作目录里一个发生变更的文件；path 相对仓库根，统一用 / 分隔 */
export interface ChangeFile {
  path: string
  /** 重命名/复制时的原路径 */
  origPath?: string
  /** git status 的 XY 两列，留给 tooltip */
  x: string
  y: string
  kind: ChangeKind
}

/**
 * 变更清单里能对单个文件做的动作。
 * stage / unstage 只是动 index，可逆；discard 丢工作区改动、remove 删未跟踪文件，都不可逆。
 */
export type GitChangeAction = 'stage' | 'unstage' | 'discard' | 'remove'

/** 一次变更操作的结果；失败时 ok=false 并带一条能直接给用户看的原因 */
export interface GitActResult {
  ok: boolean
  error?: string
}

/** 单个文件改动前后的全文；binary 时正文为空，truncated 表示只给了前一段 */
export interface GitDiffResult {
  path: string
  oldText: string
  newText: string
  binary?: boolean
  truncated?: boolean
  /** 工作区里的绝对路径；文件已删除时给的是它原来的位置 */
  absolutePath?: string
  /** 字节数；工作区读不到（已删除）时回落到 HEAD 里那份的大小 */
  size?: number
  /** git 记录的权限位：100644 普通 / 100755 可执行 / 120000 符号链接；未跟踪文件没有记录 */
  mode?: string
  /** 图片正文的 data URL（仅图片类型且未超上限时给） */
  dataUrl?: string
}

/** 自绘标题栏高度（px）：窗口原生按钮叠加层、执行页标签栏、其它页顶部栏三处必须一致 */
export const TITLEBAR_HEIGHT = 34
/**
 * 原生窗口按钮叠加层的高度：比标题栏矮 1px。
 * 叠加层是盖在网页内容之上的不透明原生图层，被它盖住的区域画不出任何东西；
 * 不矮这 1px，标题栏底部那条分隔线一到按钮区就断了。
 */
export const TITLEBAR_OVERLAY_HEIGHT = TITLEBAR_HEIGHT - 1

/** IPC 通道名（唯一定义处） */
export const CH = {
  databaseGetSnapshot: 'database:snapshot',
  databaseUpdateConfig: 'database:config:update',
  databaseTest: 'database:test',
  databaseTables: 'database:tables',
  databaseTableDetail: 'database:table:detail',
  databaseSubmitQuery: 'database:query:submit',
  databaseBrowseTable: 'database:table:browse',
  databaseDeleteRows: 'database:rows:delete',
  databaseInspect: 'database:request:inspect',
  databaseDecide: 'database:request:decide',
  databaseCancel: 'database:request:cancel',
  databaseChanged: 'database:changed',
  databaseResolveScope: 'database:scope:resolve',
  databasePickFile: 'database:file:pick',
  sshGetSnapshot: 'ssh:snapshot',
  sshUpdateConfig: 'ssh:config:update',
  sshConnect: 'ssh:connect',
  sshDisconnect: 'ssh:disconnect',
  sshAuthRespond: 'ssh:auth:respond',
  sshTrustHostKey: 'ssh:host-key:trust',
  sshTerminalOpen: 'ssh:terminal:open',
  sshTerminalClose: 'ssh:terminal:close',
  sshTerminalWrite: 'ssh:terminal:write',
  sshTerminalResize: 'ssh:terminal:resize',
  sshTerminalAttach: 'ssh:terminal:attach',
  sshTerminalDetach: 'ssh:terminal:detach',
  sshRequestInspect: 'ssh:request:inspect',
  sshRequestDecide: 'ssh:request:decide',
  sshRequestCancel: 'ssh:request:cancel',
  sshChanged: 'ssh:changed',
  sshTerminalData: 'ssh:terminal:data',
  sshTerminalExit: 'ssh:terminal:exit',
  sshResolveScope: 'ssh:scope:resolve',
  sshPickIdentity: 'ssh:identity:pick',
  configGet: 'config:get',
  configSet: 'config:set',
  dataDirectoryGet: 'data-directory:get',
  dataDirectoryMigrate: 'data-directory:migrate',
  cliDetect: 'cli:detect',
  cliStatusChanged: 'cli:status-changed',
  cliManage: 'cli:manage',
  /** { cli? } -> WslNodeInstallResult；在当前 WSL 发行版内装 Linux 版 Node.js，带 cli 时装完续装该 CLI */
  cliNodeInstall: 'cli:node-install',
  notesReorder: 'notes:reorder',
  /** { cli, model } -> CliTestResult；真实调用一次模型，model 为空 = 测 CLI 默认模型 */
  cliModelTest: 'cli:model-test',
  dirPick: 'dir:pick',
  dirOpen: 'dir:open',
  /** { dirs: string[] } -> Record<目录原串, 创建时间ms>：目录在磁盘上的创建时间，取不到为 0（导轨默认排序用） */
  dirTimes: 'dirs:times',
  pasteFiles: 'paste-files',
  bridgeInfo: 'bridge:info',
  skillsSync: 'skills:sync',
  sessionStart: 'session:start', // { workDir, profileId, resumeSessionId? } -> { sessionId }
  sessionList: 'session:list', // -> SessionSummary[]（存活的 pty 会话）
  sessionsChanged: 'session:changed', // main -> renderer SessionSummary[]
  /** main -> renderer：便签窗口这类独立窗口拉起的会话，推给主窗口打开它 */
  sessionFocus: 'session:focus',
  historyList: 'history:list', // -> HistoryRecord[]（跨重启的历史）
  historyChanged: 'history:changed', // main -> renderer HistoryRecord[]
  historyDelete: 'history:delete', // { sessionId }
  /** { sessionId, name } -> { sessionId, name }；界面里手工改会话名称（与 /myclis-rename 同一落库出口） */
  sessionRename: 'session:rename',
  sessionDiscover: 'session:discover', // DiscoverReq -> DiscoveredSession[]
  transcriptRead: 'transcript:read', // TranscriptReq -> TranscriptPage
  termWrite: 'term:write', // { id, data }
  termResize: 'term:resize', // { id, cols, rows }
  termKill: 'term:kill', // { id }
  childResume: 'child:resume',
  termRestart: 'term:restart', // { id } 关闭该子终端并按原参数重开一个（CLI 子任务重新投递同一任务，纯 shell 同类型重建）
  termRetryPrompt: 'term:retry-prompt', // { id }
  termAttach: 'term:attach', // id -> 断连期间的输出，并开始转发实时输出
  termDetach: 'term:detach', // { id } 停止转发，改为缓冲输出
  termMenu: 'term:menu', // { id, hasSelection } 请求弹出原生右键菜单
  termMenuAction: 'term:menu-action', // main -> renderer { id, action, workDir? }
  termData: 'term:data', // main -> renderer { id, data }
  termExit: 'term:exit', // main -> renderer { id }
  /** 便签：整表读 / 增 / 改 / 删 / 清（清可不带 workDir = 清全部） */
  notesList: 'notes:list',
  notesAdd: 'notes:add',
  notesUpdate: 'notes:update',
  notesRemove: 'notes:remove',
  notesClear: 'notes:clear',
  notesChanged: 'notes:changed', // main -> renderer Note[]
  notesSelection: 'notes:selection',
  notesCaptureState: 'notes:capture-state',
  /** 收集到的正文推进已打开的便签窗口（追加）；main -> renderer { text } */
  noteWindowDraft: 'note:window-draft',
  /** 打开便签窗口（可不带正文 = 空的新草稿）；renderer -> main */
  noteWindowOpen: 'note:window-open',
  /** 便签窗口加载完把攒着的草稿取走；renderer -> main */
  noteDraftTake: 'note:draft-take',
  /** 便签窗口「固定在前台」开关；renderer -> main，返回生效后的状态 */
  noteWindowPin: 'note:window-pin',
  /** 解析一条便签要展示的内容（主进程按 noteId 取路径，渲染层不传路径） */
  notesAsset: 'notes:asset',
  /** 剪贴板图片落盘到便签资产目录，返回绝对路径；没有图片返回 null */
  notesSaveImage: 'notes:save-image',
  /** 读一次剪贴板（文件 / 图片 / 文本） */
  notesPaste: 'notes:paste',
  /** 用系统默认程序打开便签引用的文件；reveal=true 改为在资源管理器里定位 */
  notesOpenFile: 'notes:open-file',
  /** 清理没有便签引用的图片；dryRun=true 只统计不删 */
  notesCleanupAssets: 'notes:cleanup-assets',
  /** 仓库根相对路径 -> 绝对路径（复用 git 变更服务，处理「仓库根 ≠ 工作目录」） */
  pathResolve: 'path:resolve',
  outputList: 'output:list',
  outputRead: 'output:read',
  outputAsset: 'output:asset',
  /** 在系统资源管理器里定位某个产物文件（已删除则退化成打开所在目录） */
  outputReveal: 'output:reveal',
  outputsChanged: 'output:changed',
  externalOpen: 'external:open',
  updateState: 'update:state',
  /** 立即检查一次更新（跳过缓存）；失败会抛错，给手动点击用 */
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  /** 拉起已下载的安装包并退出应用 */
  updateInstall: 'update:install',
  /** 用户已经看过这个版本，清掉红点 */
  updateDismiss: 'update:dismiss',
  updateChanged: 'update:changed',
  gitBranch: 'git:branch',
  /** 工作目录的变更清单（watcher 触发后由主进程推送，渲染层按 workDir 过滤） */
  gitChanges: 'git:changes',
  /** 主动取一次变更清单（切标签时立刻要数据，不等 watcher 触发） */
  gitChangesList: 'git:changes:list',
  /** 取单个文件改动前后的全文，供 diff 组件渲染 */
  gitDiff: 'git:diff',
  /** 在系统文件管理器里定位某个变更文件（已删除则打开所在目录） */
  gitReveal: 'git:reveal',
  /** 对清单里的文件做一次 git 操作（暂存 / 取消暂存 / 放弃更改 / 删除未跟踪文件） */
  gitChangeAct: 'git:change:act',
  /** 开一个纯 shell 终端并作为独立页卡返回（应用内，不弹系统窗口） */
  termOpenShell: 'term:open-shell',
  /** 用系统原生终端窗口打开同一份东西：同目录、同 Shell，CLI 会话还带上同一行启动命令 */
  termOpenExternal: 'term:open-external',
  /** 探测 WSL 是否可用以及装了哪些发行版（设置页用它决定 WSL 选项怎么显示） */
  wslStatus: 'wsl:status',
  /** 渲染层把当前皮肤的标题栏配色推给主进程，给窗口按钮叠加层上色 */
  titleBarTheme: 'ui:titlebar',
  /** 把「用其他 CLI 继续」的会话记录写成 txt 落到临时目录，返回绝对路径 */
  handoffWrite: 'handoff:write',
  /** 最小化主窗口 */
  windowMinimize: 'window:minimize',
  /** 最大化或还原主窗口 */
  windowMaximize: 'window:maximize',
  /** 关闭主窗口（按设置隐藏到托盘或退出） */
  windowClose: 'window:close',
  /** 查询主窗口当前是否已最大化 */
  windowIsMaximized: 'window:is-maximized',
  /** 主窗口最大化或还原状态变化推送 */
  windowMaximizedChange: 'window:maximized-change',
  /** 电脑操控：测试截屏 */
  computerScreenshot: 'computer:screenshot',
  /** 电脑操控：重置急停熔断状态 */
  computerResetEmergency: 'computer:reset-emergency',
  /** 电脑操控：查询当前急停熔断状态 */
  computerGetEmergency: 'computer:get-emergency'
} as const

/** preload 暴露给渲染进程的 API 面（唯一声明处） */
export interface ClichildsApi extends SshHostApi, DatabaseHostApi {
  configGet(): Promise<AppConfig>
  configSet(cfg: AppConfig): Promise<AppConfig>
  dataDirectoryGet(): Promise<string>
  dataDirectoryMigrate(payload: { dir: string }): Promise<void>
  cliDetect(req?: CliDetectRequest): Promise<CliStatus[]>
  onCliStatusChanged(cb: (statuses: CliStatus[]) => void): () => void
  cliManage(req: { cli: CliId; action: 'install' | 'upgrade' }): Promise<CliStatus>
  cliNodeInstall(req: { cli?: CliId }): Promise<WslNodeInstallResult>
  notesReorder(req: { workDir: string; ids: string[] }): Promise<void>
  /** 用某个模型跑一次非交互最小测试（真实调用模型，可能耗时较久） */
  cliModelTest(req: { cli: CliId; model: string }): Promise<CliTestResult>
  dirPick(opts?: { create?: boolean }): Promise<string | null>
  dirOpen(dir: string): Promise<void>
  /** 各目录在磁盘上的创建时间（ms）：取不到（网络盘 / 目录不存在）为 0 */
  dirTimes(dirs: string[]): Promise<Record<string, number>>
  /** 终端粘贴：先取剪贴板文件路径，否则将截图落盘临时目录；无文件和图片时返回空数组 */
  pasteFiles(): Promise<string[]>
  bridgeInfo(): Promise<BridgeInfo>
  skillsSync(): Promise<void>
  sessionStart(payload: {
    workDir: string
    /** 子项目目录：不在这里执行，只写进提示词并在任务栏并列展示 */
    extraWorkDirs?: string[]
    profileId: string
    /** 要恢复的 CLI 原生 session id；省略 = 新会话 */
    resumeSessionId?: string
    /** 启动就绪后自动投递的初始提示词（如「用其他 CLI 继续」的交接说明） */
    initialPrompt?: string
    noteIds?: string[]
    allowCrossDirNotes?: boolean
  }): Promise<{ sessionId: string }>
  sessionList(): Promise<SessionSummary[]>
  historyList(): Promise<HistoryRecord[]>
  historyDelete(sessionId: string): Promise<void>
  /** 改会话名称；名称为空或会话不存在会报错，返回的是应用归一后的名称 */
  sessionRename(payload: { sessionId: string; name: string }): Promise<{ sessionId: string; name: string }>
  sessionDiscover(req: DiscoverReq): Promise<DiscoveredSession[]>
  transcriptRead(req: TranscriptReq): Promise<TranscriptPage>
  termWrite(id: string, data: string): void
  termResize(id: string, cols: number, rows: number): void
  termKill(id: string): void
  /** 关闭一个子终端并按原参数重开一个；主终端不支持，失败时抛错 */
  termRestart(id: string): Promise<void>
  childResume(sessionId: string, termId: string): Promise<{ termId: string }>
  termRetryPrompt(id: string): void
  termAttach(id: string): Promise<string>
  termDetach(id: string): void
  onSessionsChanged(cb: (list: SessionSummary[]) => void): () => void
  /** 便签窗口等独立窗口启动的会话：主进程推给主窗口，让它打开那个终端 */
  onSessionFocus(cb: (p: { sessionId: string; workDir: string; cli: CliId; profileId: string }) => void): () => void
  onHistoryChanged(cb: (list: HistoryRecord[]) => void): () => void
  showTermMenu(payload: { id: string; hasSelection: boolean }): void
  onTermMenuAction(cb: (p: { id: string; action: TermMenuAction; workDir?: string }) => void): () => void
  onTermData(cb: (p: { id: string; data: string }) => void): () => void
  onTermExit(cb: (p: { id: string }) => void): () => void
  /** 整表读便签；主进程每次变更后也会整表推给渲染层 */
  notesList(): Promise<Note[]>
  /** 新增一条便签；kind='file' 时主进程会校验路径存在且是文件（目录/不存在直接报错） */
  notesAdd(payload: {
    workDir: string
    kind: NoteKind
    content: string
    title?: string
    /** kind='remark'：关联的产出文档 */
    remark?: NoteRemarkLink
  }): Promise<Note>
  notesUpdate(payload: { id: string; title?: string; content?: string; status?: NoteStatus }): Promise<void>
  notesRemove(id: string): Promise<void>
  /** 不带 workDir = 清全部（管理页），带上 = 只清该工作目录（浮窗） */
  notesClear(payload?: { workDir?: string }): Promise<void>
  onNotesChanged(cb: (list: Note[]) => void): () => void
  notesSelection(payload: NoteSelectionInput): void
  onNotesCaptureState(cb: (enabled: boolean) => void): () => void
  /** 收集到的正文追加进已打开的便签窗口 */
  onNoteWindowDraft(cb: (p: { text: string }) => void): () => void
  /** 打开便签窗口；不带正文就是一条空的新草稿 */
  openNoteWindow(payload?: { text?: string }): Promise<void>
  /** 便签窗口加载完成后取走攒着的草稿（取走即清空） */
  takeNoteDraft(): Promise<{ text: string }>
  /** 便签窗口「固定在前台」开关；返回生效后的状态 */
  noteWindowPin(payload: { pinned: boolean }): Promise<boolean>
  /** 解析一条便签要展示的内容；主进程按 noteId 取路径，渲染层不传路径 */
  notesAsset(payload: { noteId: string }): Promise<NoteAssetResult>
  /** 剪贴板图片落盘到便签资产目录，返回绝对路径；没有图片返回 null */
  notesSaveImage(): Promise<string | null>
  /** 读一次剪贴板；优先级 文件 → 图片 → 文本 */
  notesPaste(): Promise<ClipboardPayload>
  /** 用系统默认程序打开便签引用的文件；reveal=true 改为在资源管理器里定位 */
  notesOpenFile(payload: { noteId: string; reveal?: boolean }): Promise<void>
  /** 清理没有便签引用的图片；dryRun=true 只统计不删 */
  notesCleanupAssets(payload: { dryRun: boolean }): Promise<{ removed: number; bytes: number }>
  /** 仓库根相对路径 -> 绝对路径；主进程解析，渲染层不自己拼路径 */
  pathResolve(payload: { workDir: string; path: string }): Promise<string>
  /** 拖入文件取本地路径；非本地文件（网页里拖来的）返回空串 */
  getPathForFile(file: File): string
  outputList(sessionId: string): Promise<OutputBundle[]>
  /** 视频不回传字节：只给主进程自定义的播放地址（clichilds-output://artifact/<id>） */
  outputRead(req: { sessionId: string; artifactId: string }): Promise<{
    media: OutputMedia
    text?: string
    dataUrl?: string
    url?: string
  }>
  /** Markdown 内嵌图片：以该 md 为基准解析相对路径，越界或非图片直接拒绝 */
  outputAsset(req: { sessionId: string; artifactId: string; src: string }): Promise<{ dataUrl: string }>
  /** 在资源管理器里选中该产物文件；文件已删除时退化成打开它所在的目录 */
  outputReveal(req: { sessionId: string; artifactId: string }): Promise<void>
  onOutputsChanged(cb: (p: { sessionId: string; bundles: OutputBundle[] }) => void): () => void
  externalOpen(url: string): Promise<void>
  /** 当前版本、检测到的新版与下载进度；不开网络 */
  updateState(): Promise<UpdateState>
  /** 立即检查更新；受网络影响会抛错，只缓存在主进程内存里 */
  updateCheck(): Promise<UpdateState>
  /** 下载最新版安装包；已有下载任务时返回当前进度 */
  updateDownload(): Promise<UpdateState>
  /** 安装已下载的安装包：拉起安装程序后立即退出应用 */
  updateInstall(): Promise<void>
  /** 记下已经看过的版本，设置入口的红点随之消失 */
  updateDismiss(version: string): Promise<void>
  onUpdateChanged(cb: (state: UpdateState) => void): () => void
  /** 在工作目录下执行 git rev-parse --abbrev-ref HEAD，非 git 目录返回 null */
  gitBranch(workDir: string): Promise<string | null>
  /** 工作目录及其子目录的变更文件清单（不含 .gitignore 忽略的文件） */
  gitChangesList(workDir: string): Promise<ChangeFile[]>
  /** 取单个文件改动前后的全文；binary / truncated 时正文可能为空或只给前一段 */
  gitDiff(req: { workDir: string; path: string; origPath?: string }): Promise<GitDiffResult>
  /** 在资源管理器里选中该文件；文件已删除时退化成打开它所在的目录 */
  gitReveal(req: { workDir: string; path: string }): Promise<void>
  /**
   * 对清单里的文件做一次 git 操作；paths 是仓库根相对路径，一次可以带多个。
   * 失败不抛异常，返回 ok=false + 原因（渲染层直接显示）。
   */
  gitAct(req: { workDir: string; action: GitChangeAction; paths: string[] }): Promise<GitActResult>
  /** 变更清单变化（主进程的目录监听触发后推送） */
  onGitChanges(cb: (p: { workDir: string; files: ChangeFile[] }) => void): () => void
  /** 新开一个系统终端窗口并定位到该目录（kind 省略 = 配置里的默认 Shell；不执行命令） */
  termOpenShell(workDir: string, kind?: TerminalKind): Promise<string>
  /** 用原生 PowerShell / WSL 窗口打开一份一模一样的终端；终端已结束时报错 */
  termOpenExternal(id: string): Promise<void>
  /** 探测 WSL：不可用或没有发行版时渲染层不给 WSL 选项；force=true 重新跑一次 wsl.exe（会顺带拉起 WSL） */
  wslStatus(force?: boolean): Promise<WslStatus>
  /** 更新窗口标题栏（原生最小化/最大化/关闭按钮区域）配色，跟随当前皮肤 */
  setTitleBarTheme(payload: { color: string; symbolColor: string }): void
  /** 交接记录落盘：写到系统临时目录的 clichilds-handoff/ 下，返回 txt 绝对路径 */
  handoffWrite(payload: { name: string; text: string }): Promise<{ path: string }>
  /** 最小化主窗口 */
  windowMinimize(): Promise<void>
  /** 最大化或还原主窗口 */
  windowMaximize(): Promise<void>
  /** 关闭主窗口（按设置隐藏到托盘或退出） */
  windowClose(): Promise<void>
  /** 查询主窗口当前是否已最大化 */
  windowIsMaximized(): Promise<boolean>
  /** 监听主窗口最大化状态变化 */
  onWindowMaximizedChange(cb: (maximized: boolean) => void): () => void
  /** 电脑操控：测试截屏 */
  computerScreenshot(options?: { displayId?: string; sessionId?: string; workDir?: string }): Promise<{
    ok: boolean
    path: string
    relativePath?: string
    width: number
    height: number
    scaleFactor: number
  }>
  /** 电脑操控：重置急停熔断状态 */
  computerResetEmergency(): Promise<void>
  /** 电脑操控：查询当前急停熔断状态 */
  computerGetEmergency(): Promise<boolean>
}
