// 主进程与渲染进程共用的类型与 IPC 通道定义
import type { SshHostApi } from './ssh'
import type { DatabaseHostApi } from './database'

export type CliId = 'codex' | 'qoder' | 'qodercn' | 'codebuddy' | 'pi' | 'agy'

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

/** 思考强度档位：只列该 CLI 官方参数真正接受的取值 */
export interface CliEffortOption {
  id: string
  label: string
  description?: string
}

/** 上下文长度输入能力；适配器不声明 = 该 CLI 不支持，设置页隐藏该项 */
export interface CliContextWindowSpec {
  /** 输入框占位提示 */
  placeholder: string
  /** 悬停说明（单位、范围、留空语义） */
  hint: string
}

/** 上下文长度（tokens）的合法范围：各 CLI 的模型窗口差异很大，只挡明显非法的值 */
export const CONTEXT_WINDOW_MIN = 1_000
export const CONTEXT_WINDOW_MAX = 10_000_000

export type TerminalKind = 'powershell' | 'wsl'

/** 两种系统终端（唯一定义处）：设置页下拉、引导页、执行页顶部「终端」菜单共用 */
export const TERMINALS: { id: TerminalKind; label: string }[] = [
  { id: 'powershell', label: 'PowerShell' },
  { id: 'wsl', label: 'WSL' }
]

/**
 * WSL 可用性与发行版清单。
 * `error` 有值时表示这次探测本身失败（超时、wsl.exe 异常等）：`distros` 为空只是「没查到」，
 * 不能当成「本机没有发行版」；只有 `error` 为空且 distros 为空才是确定结论。
 */
export interface WslStatus {
  available: boolean
  distros: string[]
  error?: string
}

export type ThemeKind = 'paper' | 'light' | 'dark'

/** 皮肤清单（唯一定义处）：paper 纯净浅色 / light 护眼浅色 / dark 深色 */
export const THEMES: { id: ThemeKind; label: string }[] = [
  { id: 'paper', label: '浅色' },
  { id: 'light', label: '护眼' },
  { id: 'dark', label: '深色' }
]

/** 品牌主题色：与皮肤正交，切换后整站品牌着色（主按钮、侧栏选中态、hover 底等）一起联动 */
export type ThemePalette = 'rose' | 'tech' | 'indigo' | 'teal' | 'violet' | 'emerald' | 'amber' | 'slate'

/** 品牌色清单（唯一定义处）：dot 取各套浅色主色，供设置页与引导页的色卡控件使用 */
export const PALETTES: { id: ThemePalette; label: string; dot: string }[] = [
  { id: 'rose', label: '玫瑰粉', dot: '#D14A62' },
  { id: 'tech', label: '科技蓝', dot: '#3A5FE0' },
  { id: 'indigo', label: '靛蓝', dot: '#4F46E5' },
  { id: 'teal', label: '青碧', dot: '#0F766E' },
  { id: 'violet', label: '紫罗兰', dot: '#7C3AED' },
  { id: 'emerald', label: '翡翠绿', dot: '#047857' },
  { id: 'amber', label: '琥珀橙', dot: '#B45309' },
  { id: 'slate', label: '石板灰', dot: '#475569' }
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

/** 右侧停靠面板标识：便签 / 变更 / 产出 / 资源管理器 / SSH / Database */
export type DockPanelKey = 'notes' | 'changes' | 'output' | 'explorer' | 'ssh' | 'database'

/** 终端侧边栏页面展开方式：inline=内嵌入页面（现有，挤压终端），drawer=抽屉浮窗（悬浮覆盖，不改变终端大小） */
export type DockExpandMode = 'inline' | 'drawer'

export interface DockExpandModeOption {
  id: DockExpandMode
  label: string
  hint: string
}

export const DOCK_EXPAND_MODES: readonly DockExpandModeOption[] = [
  { id: 'inline', label: '内嵌入页面（现有的）', hint: '展开时挤压左侧终端与工作区' },
  { id: 'drawer', label: '抽屉浮窗', hint: '展开时以浮窗悬浮覆盖在右侧，不改变左侧终端大小' }
] as const

/** 右侧停靠面板宽度取值区间与默认值（px） */
export const DOCK_WIDTH_MIN = 240
export const DOCK_WIDTH_MAX = 720
export const DOCK_WIDTH_DEFAULT = 360

/** 界面缩放取值区间与默认值（%）：字号与间距整体等比放大，100 表示不缩放 */
export const UI_ZOOM_MIN = 50
export const UI_ZOOM_MAX = 200
export const UI_ZOOM_DEFAULT = 100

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
  /** 右侧停靠面板宽度（px） */
  dockWidth: number
  /** 右侧停靠面板当前展开项（null 表示收起） */
  dockPanel: DockPanelKey | null
  /** 终端侧边栏页面展开方式：inline=内嵌入页面，drawer=抽屉浮窗 */
  dockExpandMode: DockExpandMode
  /** 变更面板的文件对比模式（统一 / 并排），跨会话记住 */
  diffMode: DiffMode
  /** 终端状态栏显示方案 */
  statusBarMode: StatusBarMode
  /**
   * CLI 发布产出时自动展开底部输出抽屉并定位到新产出的文档；
   * 关掉只更新状态栏的产出计数，不打断当前视线。
   */
  autoOpenOutput: boolean
  /**
   * 各类浮窗（输出/变更/资源管理器/SSH 弹窗）上次是否最大化。
   * 应用级全局默认：用户主动最大化后，之后新开的浮窗默认就最大化；手动还原后再记住非最大化。
   * 仅作为「无会话/目录记录时的初值」，本次运行内切会话/目录仍各自按内存 Map 恢复。
   */
  floatMaximized: boolean
  /** 界面缩放（%）：应用窗口的字号与间距整体等比缩放，100 为原始大小 */
  zoom: number
}

/** 机器人通知通道：钉钉 / 飞书 */
export type NotifyRobotKind = 'dingtalk' | 'feishu'

/**
 * 机器人接入配置：两家都用「企业应用 + 长连接」模式，不依赖公网回调地址。
 * 钉钉填 ClientID/ClientSecret，飞书填 AppID/AppSecret；appSecret 只在本机配置里落盘。
 */
export interface NotifyRobotConfig {
  /** 是否启用该通道：启用且凭证完整时应用启动即建立长连接 */
  enabled: boolean
  /** 钉钉 ClientID（AppKey）/ 飞书 AppID */
  appId: string
  /** 钉钉 ClientSecret（AppSecret）/ 飞书 AppSecret */
  appSecret: string
  /** 接收目标：钉钉群 openConversationId 或用户 userId；飞书 chat_id */
  target: string
  /** 钉钉：group 走群消息接口，user 走单聊接口；飞书固定按 chat_id 发送，此字段仅保留形态 */
  targetType: 'group' | 'user'
  /** 最近一次收到的会话：target 留空时作为发送回退，重启后仍保留 */
  lastTarget?: NotifyLastTarget
}

/** 系统通知开关与机器人配置 */
export interface NotificationConfig {
  /** 某个 CLI 持续一段时间没有输出时发系统通知提醒 */
  cliIdle: boolean
  /** 主 CLI 每轮任务开始（hook UserPromptSubmit）时推送到机器人 */
  taskStart: boolean
  /** 主 CLI 每轮任务结束（hook Stop）时推送到机器人 */
  taskEnd: boolean
  /** 钉钉机器人（Stream 长连接） */
  dingtalk: NotifyRobotConfig
  /** 飞书机器人（WebSocket 长连接） */
  feishu: NotifyRobotConfig
}

/** 机器人长连接状态：未启用 / 未配置 / 连接中 / 已连接 / 重连中 / 失败 */
export type NotifyConnState = 'disabled' | 'unconfigured' | 'connecting' | 'connected' | 'reconnecting' | 'failed'

/** 机器人长连接收到消息后识别出的会话目标（只作建议，不覆盖用户手填值） */
export interface NotifyTargetSuggestion {
  id: string
  type: 'group' | 'user'
  /** 群名 / 发送者昵称，拿不到时为空 */
  title?: string
}

/**
 * 最近一次收到的会话目标：由主进程在收到机器人消息时写入配置并持久化，
 * 重启后仍可用于页面回显与发送回退；不覆盖用户手填的 target 字段。
 */
export interface NotifyLastTarget {
  /** 群 openConversationId（钉钉）/ chat_id（飞书），或单聊 userId / 发送者 id */
  id: string
  /** 会话类型：group 群聊、user 单聊 */
  type: 'group' | 'user'
  /** 群名 / 发送者昵称，拿不到时为空 */
  title?: string
  /** 记录时间（epoch ms） */
  at: number
}

/** 单个机器人通道的实时状态（渲染层「通知」页用） */
export interface NotifyChannelStatus {
  kind: NotifyRobotKind
  state: NotifyConnState
  /** 连接失败原因；正常时为空 */
  error?: string
  /** 当前配置的接收目标（便于页面回显） */
  target?: string
  targetType?: 'group' | 'user'
  /** 长连接收到消息时识别出的会话：页面可一键填入 */
  suggestedTarget?: NotifyTargetSuggestion
  /** 最近一次成功发送的时间（epoch ms） */
  lastSentAt?: number
  /** 最近一次发送失败的原因；成功后清空 */
  lastError?: string
}

/** 两个机器人通道的状态快照 */
export interface NotifyStatus {
  dingtalk: NotifyChannelStatus
  feishu: NotifyChannelStatus
}

/** 测试发送结果：errors 为空即全部成功 */
export interface NotifySendResult {
  ok: boolean
  errors: string[]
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
  /** 便签独立窗口是否固定在前台（置顶） */
  windowPinned?: boolean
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
  /**
   * 编排里「必须由 LLM 出力的节点」（目前是总结节点）的耐心上限（分钟）。
   * 它与 childTimeoutMinutes 不是一回事：那边等的是子 CLI 写结果文件，这边等的是主 CLI 归档并上报，
   * 判超时前还会先看主终端有没有心跳，因此默认值比 60 分钟短得多。
   */
  flowNodeTimeoutMinutes: number
}

export const DEFAULT_POLL_INTERVAL_MINUTES = 5
export const POLL_INTERVAL_MIN_MINUTES = 5
export const POLL_INTERVAL_MAX_MINUTES = 30

/** 子任务结果超时：默认 1 小时，可配置区间 5 ~ 720 分钟 */
export const DEFAULT_CHILD_TIMEOUT_MINUTES = 60
export const CHILD_TIMEOUT_MIN_MINUTES = 5
export const CHILD_TIMEOUT_MAX_MINUTES = 720

/** 编排里等待主 CLI 归档并上报的节点耐心上限：默认 15 分钟，可配置区间 5 ~ 120 分钟 */
export const DEFAULT_FLOW_NODE_TIMEOUT_MINUTES = 15
export const FLOW_NODE_TIMEOUT_MIN_MINUTES = 5
export const FLOW_NODE_TIMEOUT_MAX_MINUTES = 120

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
  /** 思考强度档位 id；留空 = CLI 默认。只对声明了 effortOptions 的 CLI 生效 */
  reasoningEffort?: string
  /** 上下文长度（tokens）；留空 = 模型/CLI 默认。只对声明了 contextWindow 的 CLI 生效 */
  contextWindow?: number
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
  /** 启动页上次选择的 CLI 编排；只做回填，真正执行时以编排快照为准 */
  lastFlowId?: string
  /** 启动页上次选择的 CLI 团队；只做回填，真正执行时以团队配置为准 */
  lastTeamId?: string
  /** 启动页上次使用的编排方式：普通会话 / 编排 / 团队；决定回填哪个 id */
  lastMode?: 'normal' | 'flow' | 'team'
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

/** AI 自主总结与评价配置：两个开关各管一段注入，互不影响 */
export interface MemoryFeedbackConfig {
  /** 是否开启 AI 自主评价（长期记忆总开关关闭时不生效） */
  enabled: boolean
  /** 是否开启 AI 自主总结：任务交付时归档成果并标记会话已总结，默认开启（长期记忆总开关关闭时不生效） */
  autoSummary: boolean
}

export const DEFAULT_MEMORY_FEEDBACK_CONFIG: MemoryFeedbackConfig = {
  enabled: false,
  autoSummary: true
}

/**
 * 长期记忆提示词模板：留空表示使用内置默认正文。
 * 支持 {{bridgeUrl}}、{{workDir}}、{{workDirEncoded}}、{{sessionId}}、{{sessionDir}}、
 * {{curl}}、{{tail}}、{{ruleMax}}、{{body:文件名}} 占位符，保存前由应用按当前终端环境渲染。
 */
export interface MemoryPromptConfig {
  /** 长期记忆写入/总结引导注入模板 */
  write: string
  /** AI 自主总结协议模板 */
  autoSummary: string
  /** AI 自主评价（使用次数上报）协议模板 */
  feedback: string
}

export const DEFAULT_MEMORY_PROMPT_CONFIG: MemoryPromptConfig = {
  write: '',
  autoSummary: '',
  feedback: ''
}

/** 跨会话长期记忆配置 */
export interface MemoryConfig {
  /** 是否开启长期记忆总开关 */
  enabled: boolean
  /** 全局记忆存储目录（绝对路径） */
  globalDir: string
  /** 项目记忆存储根目录（绝对路径，在此目录下为每个工作目录建立子文件夹） */
  projectRootDir: string
  /** AI 自主总结与评价配置 */
  feedback: MemoryFeedbackConfig
  /** 可编辑的提示词模板（留空 = 内置默认） */
  prompts: MemoryPromptConfig
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  enabled: false,
  globalDir: '',
  projectRootDir: '',
  feedback: structuredClone(DEFAULT_MEMORY_FEEDBACK_CONFIG),
  prompts: structuredClone(DEFAULT_MEMORY_PROMPT_CONFIG)
}

/**
 * 记忆条目的归属范围。
 * global 只承载用户画像（跨项目稳定偏好）；防错规则一律按项目归属，不再有全局规则层。
 */
export type MemoryScope = 'global' | 'project'

/** 记忆条目类型：防错规则 / 用户画像 */
export type MemoryEntryKind = 'pitfall' | 'user'

/**
 * 长期记忆条目：项目防错规则与用户画像统一存在 SQLite 里。
 * category 是分组（防错规则分类 / 画像分类），content 是单条正文。
 */
export interface MemoryEntry {
  id: string
  scope: MemoryScope
  kind: MemoryEntryKind
  category: string
  content: string
  /** 被 AI 总结时引用并上报的次数，用于 CLI 精简排序 */
  usedCount: number
  /** 最近一次被使用的时间（ISO），从未使用为空 */
  lastUsedAt?: string
  createdAt: string
  updatedAt: string
}

/** 新增或编辑记忆条目的入参：带 id 表示编辑，不带表示新增 */
export interface MemoryEntryInput {
  id?: string
  scope: MemoryScope
  kind: MemoryEntryKind
  category: string
  content: string
  /**
   * 编辑时是否允许改变条目的归属（scope / projectKey / kind）。
   * 缺省为 false：只改分组与正文，避免调用方传错 workDir 就把条目“搬走”。
   */
  moveScope?: boolean
}

/** 一次评价里「本轮使用到」的单条记忆 */
export interface MemoryFeedbackUsage {
  /** 记忆条目 id；AI 没拿到时为空串，由主进程按正文回查 */
  entryId: string
  scope: MemoryScope
  kind: MemoryEntryKind
  category: string
  /** 条目正文快照：条目后续被删改后历史评价仍可读 */
  content: string
  /** 在本轮任务里怎么用到的（≤50 字） */
  note?: string
}

/**
 * 使用记录的来源：
 * - self：干活时 AI 自主评价「本轮遵守/参考过」的条目
 * - summary：会话复盘时阅读并引用的条目
 * 两种来源分开记，总结不会覆盖自主评价，使用次数按条目去重统计。
 */
export type MemoryFeedbackSource = 'self' | 'summary'

/** 会话记忆生命周期状态 */
export type SessionMemoryStatus = 'active' | 'pending' | 'summarized' | 'skipped'

/** 单条待总结/已归档会话记录 */
export interface SessionMemoryRecord {
  id: string
  workDir: string
  startedAt: string
  endedAt?: string
  status: SessionMemoryStatus
  baseCommit?: string
  filesChangedCount?: number
  summaryFile?: string
  /** 会话标题或首问摘要（用于页面展示） */
  title?: string
  /** 执行该会话的 CLI（如 agy / codex / qoder） */
  cli?: string
  /** CLI 原生会话标识 */
  nativeSessionId?: string
  /** 该会话所属的 CLI 编排 id；有值时详情页按运行画布回放，而不是读 transcript */
  flowId?: string
  /** 编排运行态归属的 workspace session id（resume 后不变）：历史画布靠它定位归档目录 */
  workspaceSessionId?: string
  /** 该会话的 transcript 历史对话记录物理绝对路径（定位成功时提供） */
  transcriptFile?: string
  /** 会话跑在哪种终端；读 transcript 时按它解析家目录 */
  shell?: TerminalKind
  /** 会话所在 WSL 发行版；只有 shell 为 wsl 时有意义 */
  wslDistro?: string
}

/** 候选记忆的类型：画像与流程必须先确认，不能由 AI 直接落盘 */
export type MemoryCandidateKind = 'user-profile' | 'pitfall' | 'skill'
export type MemoryCandidateStatus = 'pending' | 'accepted' | 'rejected'

/** 一条待确认的记忆候选 */
export interface MemoryCandidate {
  id: string
  kind: MemoryCandidateKind
  scope: 'global' | 'project'
  /** 画像的分类；规则沿用 PITFALLS 的分类 */
  category?: string
  /** 流程候选要生成的命令名（小写字母/数字/连字符） */
  name?: string
  content: string
  /** 提炼依据：用户原话或会话事实，供确认时判断 */
  evidence?: string
  sourceSessionId?: string
  createdAt: string
  status: MemoryCandidateStatus
  resolvedAt?: string
  rejectedAt?: string
}

/** 常驻记忆占用与阈值（单位：字符） */
export interface MemoryUsage {
  projectChars: number
  userChars: number
  /** 用户画像的建议长度 */
  warnUser: number
  /** 单条规则的建议长度 */
  ruleSoftMax: number
  warnProject: number
  /** 启动快照允许注入的最大字符数 */
  snapshotMax: number
  /** 当前规则生成完整快照（项目规则 + 画像）后的实际字符数 */
  snapshotChars: number
  /** 只写规则文件那一层（画像）的字符数：agy 走 rules 文件，实际注入的就是这一份 */
  snapshotGlobalChars: number
  /** 快照是否已超过上限被截断 */
  snapshotTruncated: boolean
}

/** 页面保存记忆条目的结果：冲突由条目级操作避免，这里只回成功与否 */
export type MemoryEntrySaveResult =
  | { ok: true; entry: MemoryEntry }
  | { ok: false; code: 'NO_WORKDIR' | 'BAD_REQUEST' | 'NOT_FOUND' | 'MEMORY_WRITE_FAILED'; message?: string }

/** 整组替换条目（CLI 精简回写）的结果：deleted 供页面与 AI 核对 */
export interface MemoryEntryReplaceResult {
  ok: boolean
  /** 替换后实际保留/新增的条目数 */
  count: number
  /** 被删除的旧条目数 */
  deleted?: number
  /** 本次是否由精简会话的一次性授权放行了「删除过半」安全阀 */
  largeDeleteAuthorized?: boolean
  code?: 'BAD_REQUEST' | 'NO_WORKDIR' | 'MEMORY_WRITE_FAILED'
  message?: string
}

/** 一次记忆检索的命中 */
export interface MemorySearchHit {
  source: string
  file: string
  matchText: string
  kind: 'pitfall' | 'user' | 'task'
  score?: number
}

/** 记忆检索结果：engine 标明走了索引还是退化扫描 */
export interface MemorySearchResult {
  engine: 'fts' | 'scan'
  results: MemorySearchHit[]
}

/** 索引状态（页面展示） */
export interface MemoryIndexStatus {
  ok: boolean
  docs: number
  files: number
  path: string
  updatedAt: number
}

/** 一条任务归档的摘要：CLI 精简任务归档前先列出，避免整目录盲读 */
export interface MemoryTaskArchiveInfo {
  /** 归档文件名（tasks/ 下，不含路径） */
  file: string
  /** 归档日期（yyyy-mm-dd，取自 frontmatter 或文件名前缀） */
  date: string
  /** 一句话摘要（frontmatter summary 或首个标题） */
  summary: string
  tags: string[]
  /** 文件字节数 */
  size: number
}

/**
 * CLI 精简的目标：
 * - entries：某个 scope + kind 下的 SQLite 条目（按使用次数排序）；只有项目防错规则可精简
 * - tasks：当前项目的任务归档文件（没有使用次数，按时间与信息价值精简）
 */
export type MemoryOptimizeTarget =
  | { target: 'entries'; scope: 'project'; kind: 'pitfall' }
  | { target: 'tasks' }

/** CLI 精简待确认提案：AI 提交的整组替换先落盘，用户在记忆页确认后才真正写入 */
export interface MemoryOptimizeProposal {
  id: string
  workDir: string
  sessionId: string
  target: MemoryOptimizeTarget
  createdAt: number
  updatedAt: number
  /** entries 目标：精简后的完整条目集合 */
  entries?: MemoryEntryInput[]
  /** tasks 目标：mode=merge 时为本次改写文件，mode=replace 时为完整集合 */
  files?: { name: string; content: string }[]
  mode?: 'merge' | 'replace'
  /** AI 原请求里显式传了 confirmDeleteAll=true：允许在用户确认后清空整组 */
  clearedAll?: boolean
}

/** 提案对比中的一条条目 */
export interface MemoryOptimizeEntryDiff {
  status: 'kept' | 'updated' | 'added' | 'removed'
  before?: MemoryEntry
  after?: MemoryEntryInput
}

/** 提案对比中的一份任务归档 */
export interface MemoryOptimizeTaskDiff {
  status: 'unchanged' | 'updated' | 'added' | 'removed'
  name: string
  beforeSize?: number
  afterSize?: number
  beforeContent?: string
  afterContent?: string
}

/** 待确认提案的对比视图：before 取用户打开对比时的实时数据 */
export interface MemoryOptimizeProposalView {
  proposal: MemoryOptimizeProposal
  entries?: MemoryOptimizeEntryDiff[]
  tasks?: MemoryOptimizeTaskDiff[]
  /** kept 对任务归档包含 status=unchanged 的项 */
  counts: { kept: number; updated: number; added: number; removed: number }
}

export interface MemoryOptimizeApplyResult {
  ok: boolean
  written?: number
  deleted?: number
  /** STALE = 打开对比后提案又被新的提交覆盖，需要重新打开对比确认 */
  code?: string
  message?: string
}

/** 总结提示词里的单个历史会话：sessionId 统一用工作区会话 id（resume 后不变） */
export interface MemorySummarizeSessionInput {
  /** 工作区会话 id：/memory/feedback 与使用次数都按它归属 */
  sessionId: string
  /** 会话注册表主键（通常是原生 id）：/memory/session-status 用它回查 */
  statusSessionId?: string
  /** CLI 原生会话 id，仅用于展示与定位 transcript */
  nativeSessionId?: string
  cli?: string
  title?: string
  startedAt?: string
  /** 对话记录物理路径 */
  transcriptFile?: string
}

/** 渲染层向主进程请求总结提示词：方言探测与 curl 组装都放在主进程，避免页面猜方言 */
export interface MemorySummarizePromptRequest {
  workDir: string
  sessions: MemorySummarizeSessionInput[]
  extraRequirement?: string
}

/** 长期记忆页面展示的聚合数据 */
export interface MemoryOverview {
  enabled: boolean
  /** SQLite 记忆库是否可用；false 表示已退回 Markdown 只读模式，页面必须显式提示 */
  storeReady: boolean
  globalDir: string
  projectRootDir: string
  /** 当前工作目录对应的记忆绝对路径 */
  currentProjectMemoryDir: string
  /** 当前项目的防错规则条目（按分组排序） */
  projectEntries: MemoryEntry[]
  /** 全局用户画像条目（按分组排序） */
  userEntries: MemoryEntry[]
  /** 当前项目 tasks/INDEX.md 文本内容 */
  tasksIndex: string
  /** 当前项目的任务归档文件数（页面精简按钮据此判断是否可用） */
  taskCount: number
  /** 全局 + 当前项目的待确认候选（pending 在前） */
  candidates: MemoryCandidate[]
  /** 常驻记忆占用统计：只用于页面提示，写入不会因此失败 */
  usage: MemoryUsage
  /** 未总结会话列表（status === 'pending'） */
  pendingSessions: SessionMemoryRecord[]
  /** 已总结会话列表（status === 'summarized'） */
  summarizedSessions?: SessionMemoryRecord[]
  /** 已跳过会话列表（status === 'skipped'） */
  skippedSessions?: SessionMemoryRecord[]
}


/** CLI 编排：节点类型 */
export type FlowNodeKind = 'start' | 'cli' | 'judge' | 'confirm' | 'summary' | 'end'

/** 判断节点的两个出口：通过 / 不通过（不通过可以连回前面的节点形成循环） */
export type FlowBranch = 'pass' | 'fail'

/** 编排里一个「CLI 执行」节点的单个目标 CLI */
export interface FlowCliTarget {
  id: string
  /** AppConfig.cliConfigs 里的档案 id */
  profileId: string
  /** 这个 CLI 在这一步要执行的步骤提示词 */
  prompt: string
  /**
   * 引用的知识库文件名（含 .md，只存名字不存正文）。
   * 执行时由主进程读取全文并内联进任务提示词，AI 不需要再去读文件。
   */
  promptRefs?: string[]
  /**
   * 本步骤的上下文长度覆盖（tokens）；留空 = 跟随档案设置。
   * 只有声明了 contextWindow 的 CLI 会渲染并下发该项，其余 CLI 在编排面板上不显示。
   */
  contextWindow?: number
  /**
   * 固定产出文档（文件名，或相对本次任务目录的 .md 子路径）。
   * 留空 = 每次执行自动落到会话 results 目录，该目标不能被后续节点引用；
   * 填写后节点完成时会复制到任务目录（.clichilds/<会话id>/flow）下的该路径，
   * 供后续节点勾选引用，名字稳定、不会被时间戳改名。
   */
  outputFile?: string
}

/** 引用前序节点的一份产出文档：节点 + 产生该文档的执行目标（每个目标对应一份文档） */
export interface FlowDocRef {
  nodeId: string
  targetId: string
}

/** 判断节点配置：单个 CLI 只读判断，通过/不通过各一条出口 */
export interface FlowJudge {
  /** AppConfig.cliConfigs 里的档案 id */
  profileId: string
  /** 判断提示词：说明判定标准与需要检查的内容 */
  prompt: string
  /** 引用的知识库文件名；执行时自动读取全文并内联进判断任务 */
  promptRefs?: string[]
  /** 需要一并交给判断 CLI 阅读的前序产出 */
  references?: FlowDocRef[]
  /** 最多执行多少次判断（含最后一次失败），默认 5 */
  maxRuns?: number
}

/** 编排里的一个节点。用可选负载块而不是判别联合：画布要就地改属性，schema 要逐字段容错 */
export interface FlowNode {
  id: string
  kind: FlowNodeKind
  title: string
  /** 画布坐标（左上为原点，单位 px），只影响观感，不影响执行顺序 */
  x: number
  y: number
  cli?: {
    targets: FlowCliTarget[]
    /** true = 走只读检查路子（不改业务代码）；false = 走代码编写路子（可改动，带越界禁令） */
    readOnly?: boolean
    /**
     * 引用的前序产出文档：逐文档（按目标）选择，拉起本节点的每个目标时，
     * 会把这些文档一并交给子 CLI 阅读。
     */
    references?: FlowDocRef[]
  }
  judge?: FlowJudge
  confirm?: { question: string }
  summary?: { prompt: string }
}

/** 一条连线；同一出发节点下的 rank 决定多后继先后（不靠数组下标或画布坐标） */
export interface FlowEdge {
  id: string
  from: string
  to: string
  /** 同一出发节点下唯一，数值越小越先走 */
  rank: number
  /** 仅判断节点的出边携带：通过 / 不通过 */
  branch?: FlowBranch
}

/** 一条边在运行期的去向：taken = 本次走这条分支；closed = 该分支未被选中 */
export type FlowEdgeState = 'taken' | 'closed'

/** 一份可复用的 CLI 编排 */
export interface FlowConfig {
  id: string
  name: string
  nodes: FlowNode[]
  edges: FlowEdge[]
  updatedAt: number
}

/** CLI 团队里的一个子 CLI：档案 + 它擅长的任务类型 */
export interface CliTeamMember {
  id: string
  /** AppConfig.cliConfigs 里的档案 id */
  profileId: string
  /** 擅长的任务类型，如「方案校验、代码开发、测试、代码检查」 */
  specialties: string
}

/**
 * 一份可复用的 CLI 团队：主 CLI 按成员擅长类型自主分发任务。
 * 与编排的区别是这里没有固定流程图，执行顺序由主 CLI 自己决定。
 */
export interface CliTeam {
  id: string
  name: string
  /** 主 CLI 档案 id */
  mainProfileId: string
  /** 给主 CLI 的一段团队协作提示词 */
  prompt: string
  members: CliTeamMember[]
  updatedAt: number
}

/** 编排节点的运行时状态 */
export type FlowNodeStatus = 'idle' | 'running' | 'awaiting_user' | 'done' | 'failed' | 'skipped'

/** 一个编排节点拉起的执行终端：节点卡片与右侧抽屉靠它定位终端 */
export interface FlowNodeTerminal {
  termId: string
  profileId: string
  label: string
  /** 同一节点内的目标序号（从 1 开始） */
  index: number
}

/** 一个节点某一轮的产出快照：只存路径与短文本，正文不落 run.json */
export interface FlowRound {
  /** 节点内累计轮次号（从 1 开始），与 judgeRuns 不是同一套编号 */
  attempt: number
  /** 该轮定稿时间（epoch ms） */
  at: number
  /** 该轮固定产出的回看副本（绝对路径）：主路径会被后续轮次覆盖，这份只供界面打开 */
  files: string[]
  /** 该轮自动落盘的结果文件（results/ 下唯一命名，不需要复制） */
  autoFiles: string[]
  /** 该轮 targetId → 固定产出绝对路径；仅固定产出才进 */
  byTarget?: Record<string, string>
  /** 仅判断节点：该轮裁决 */
  verdict?: FlowBranch
  /** 失败 / 超时 / 复制失败时的可读原因 */
  error?: string
}

/** 气泡的两种语义：confirm = 需要用户拍板；hint = 单向告知关键结论 */
export type FlowBubbleKind = 'confirm' | 'hint'

export type FlowBubbleStatus = 'pending' | 'answered' | 'dismissed' | 'stale'

/** 服务端按档案归属推导，不采信客户端传值 */
export type FlowBubbleOrigin = 'main' | 'child'

/** 编排运行时画布上的一个气泡：随 run.json 持久化，最多保留 50 条 */
export interface FlowBubble {
  id: string
  kind: FlowBubbleKind
  /** 归属节点：必须等于创建时的 currentNodeId */
  nodeId: string
  /** 发起气泡的 CLI 档案：多 CLI 节点靠它标明是谁在问 */
  profileId: string
  /** 服务端从节点终端或主终端推导 */
  profileLabel: string
  origin: FlowBubbleOrigin
  /** 本轮 runId：summary 为合成 id，其余为预分配 id */
  runId: string
  /** 创建时的节点轮次（key 用 (nodeId, attempt) 做单轮次数护栏，不用 runId） */
  attempt?: number
  /** 服务端推导：child 取 nodeRun.terminals，summary 取 runtime.mainTermId */
  termId?: string
  /** 气泡正文（Markdown，≤ 1000 字，可含换行） */
  text: string
  /** confirm 必填 1–6 项，id/label 去重 */
  options?: { id: string; label: string }[]
  status: FlowBubbleStatus
  answerOptionId?: string
  answerLabel?: string
  createdAt: number
  answeredAt?: number
  /** 应答已通过 terminals.notify 回灌到发起终端的时刻（仅 confirm；未回灌不写） */
  notifiedAt?: number
  /** node-ended / interrupted / session-closed / expired / unknown */
  staleReason?: string
}

/** 编排气泡等待顺延：单次持有上限（30 分钟） */
export const BUBBLE_HOLD_CAP_MS = 30 * 60_000
/** 编排气泡等待顺延：单节点累计上限（60 分钟，按 nodeId 跨 attempt 记账） */
export const BUBBLE_HOLD_TOTAL_CAP_MS = 60 * 60_000

export interface FlowNodeRun {
  nodeId: string
  status: FlowNodeStatus
  startedAt?: number
  endedAt?: number
  /** 卡片上展示的一行进展说明 */
  message?: string
  error?: string
  /** 判断节点已经执行过多少次（重试会重新计数，跳过不清零） */
  judgeRuns?: number
  /** 判断节点最近一次裁决：pass / fail */
  judgeVerdict?: FlowBranch
  /**
   * 回环重跑时上一轮判断给出的失败报告：随任务文档一并下发给子 CLI，
   * 让「测试 → 修复」循环的第二轮能读到具体问题，而不是重跑同一份指令。
   */
  loopFeedback?: {
    judgeNodeId: string
    judgeTitle: string
    /** 判断节点上一次的结果文件（绝对路径） */
    file: string
    /** 触发本次回环的判断是第几次执行 */
    attempt: number
  }
  /** 被自动跳过的原因：branch = 判断分支未选中（后续分支重新选中有机会复活） */
  skippedBy?: 'user' | 'branch'
  /** 本节点拉起的那批子任务的 runId（作废与重跑判定用） */
  runId?: string
  /** 本节点拉起的执行终端清单：运行期由 tasks 填充，退出后保留供回看 */
  terminals?: FlowNodeTerminal[]
  /** 本节点产出的结果文件：只包含执行目标配置了固定产出文档的文件 */
  resultFiles?: string[]
  /** 未配置固定产出文档的目标由 runner 自动命名的结果文件；只进详情与总结清单，不算节点产出文档 */
  autoResultFiles?: string[]
  /** 每个执行目标产出的文档（targetId → 文件路径），供后续节点按文档引用 */
  resultFilesByTarget?: Record<string, string>
  /** 已发起的执行轮次数（rounds 被裁剪后仍能显示「第 N 轮」） */
  attempts?: number
  /** 最近 10 轮产出，最新在末尾 */
  rounds?: FlowRound[]
}

/** 编排会话可接受的控制指令 */
export type FlowControlAction = 'interrupt' | 'resume' | 'skip' | 'retry' | 'complete'

/** 一次编排执行的运行态：随会话落到会话目录下的 flow/run.json */
export interface FlowRunState {
  flowId: string
  flowName: string
  workDir: string
  /** 运行态身份一律用 workspaceSessionId（resume 后不变），另存本次 pty id 便于对照 */
  workspaceSessionId: string
  sessionId: string
  /** 开工时的编排快照（与 flow/snapshot.json 同源）：执行画布靠它还原节点坐标与连线 */
  flow?: FlowConfig
  /** 开工时对图做一次 DFS 展平得到的执行序列（同一节点的多后继按 rank 深入） */
  order: string[]
  currentNodeId?: string
  nodes: Record<string, FlowNodeRun>
  /** 边 id → 运行期去向；缺省表示还没走到源节点 */
  edgeStates?: Record<string, FlowEdgeState>
  /** 累计回环次数：嵌套/互指循环的全局护栏，超过上限后停在当前判断节点 */
  loopIterations?: number
  startedAt: number
  finishedAt?: number
  /** 用户点过中断：停在原地不再推进，等显式继续 */
  interrupted?: boolean
  /** 从归档读出的运行态仍停在 running/awaiting_user：上次运行未正常结束，只读展示时别再当实时动画 */
  stale?: boolean
  /** 挂起等待用户放行的子任务审批数；大于 0 时画布模式要给出入口 */
  awaitingApproval?: number
  /** 本次编排的气泡记录：按 createdAt 升序，最多 50 条 */
  bubbles?: FlowBubble[]
  /** 超时计时正被气泡顺延的节点 id（只随推送下发，不落 run.json） */
  bubbleHoldActive?: string[]
  /**
   * 本次查询拿到的是内存里仍可操作的运行态：主终端还活着才为 true。
   * 只随推送/查询下发，不落 run.json；历史回放一律 false，界面据此决定是否只读。
   */
  live?: boolean
}

/** 工作目录分组：只影响设置页的展示分组，workDirs 仍是唯一的扁平清单 */
export interface WorkDirGroup {
  id: string
  name: string
  /** 只放已在 workDirs 里的目录；同一个目录最多属于一个分组 */
  dirs: string[]
}

/** 启动后台任务预取的工作目录状态：分支与未提交变更数 */
export interface WorkDirInitEntry {
  dir: string
  status: 'pending' | 'done' | 'error'
  /** 当前 Git 分支；null = 非 Git 仓库、还没有提交或初始化失败 */
  branch: string | null
  /** 当前分支创建时的来源分支（git reflog）；null = 没有创建记录（如 clone 出来的默认分支） */
  branchFrom?: string | null
  /** 未提交的变更文件数（与 gitChangesList 一致，0 也可能是非 Git 目录） */
  changeCount: number
  /** 其中的冲突文件数（含双方均已删除）；目录卡片据此给出冲突提示 */
  conflictCount: number
  error?: string
}

export interface WorkDirInitSnapshot {
  running: boolean
  entries: WorkDirInitEntry[]
  startedAt?: number
  finishedAt?: number
}

/** 手机端独立服务配置：运行时监听局域网固定端口，提供移动端页面与开放接口 */
export interface MobileConfig {
  /** 固定监听端口（1024~65535），尽量不变；被占用时启动失败并在「更多」菜单亮红点 */
  port: number
  /** 自定义访问主机/域名：只用于生成给手机的链接文案，不改实际监听地址 */
  host: string
  /** 访问口令：主进程首次启动生成并落盘，所有移动端请求都要校验 */
  token: string
  /** 服务开关：默认开启，应用运行时即监听 */
  enabled: boolean
  /** 内网穿透：用 cloudflared 临时隧道把手机端服务映射到公网 */
  tunnel: MobileTunnelConfig
}

/** 内网穿透配置：只记「要不要随应用启动」，工具安装状态由主进程实时探测 */
export interface MobileTunnelConfig {
  /** 是否随应用启动自动拉起隧道；首次仍需用户手动点一次「安装」 */
  enabled: boolean
}

/** 内网穿透实时状态（渲染层「手机端」页与手机端页头共用） */
export interface MobileTunnelState {
  /** 本机工具目录里是否已有 cloudflared 可执行文件 */
  installed: boolean
  /** 是否随应用启动自动运行 */
  enabled: boolean
  /** idle 未运行 / downloading 安装中 / starting 启动中 / running 已就绪 / error 失败 */
  phase: 'idle' | 'downloading' | 'starting' | 'running' | 'error'
  /** 下载进度 0~1，仅 downloading 阶段有意义 */
  progress: number
  /** 解析出的公网域名，如 https://xxx.trycloudflare.com；未就绪为空 */
  url: string
  /** 带访问口令的完整链接（可直接发给手机）；未就绪为空 */
  publicUrl: string
  /** 失败原因，正常时为空 */
  error?: string
}

/** 手机端服务对外展示信息（渲染层「手机端」页用） */
export interface MobileInfo {
  /** 服务是否正常监听 */
  ok: boolean
  /** 当前监听端口 */
  port: number
  /** 枚举到的全部局域网 IPv4 地址 */
  addresses: string[]
  /** 由局域网地址拼出的带口令访问链接（多个网卡全列，让用户自己挑） */
  lanUrls: string[]
  /** 用自定义域名拼出的带口令访问链接（未配置时为空） */
  customUrl: string
  /** 访问口令 */
  token: string
  /** 是否启用 */
  enabled: boolean
  /** 内网穿透实时状态 */
  tunnel: MobileTunnelState
  /** 启动失败原因（如端口被占用）；正常时为空 */
  error?: string
}

/** 手机端服务状态推送载荷（端口占用失败/恢复时推给渲染层亮/消红点） */
export interface MobileStatus {
  /** 服务是否正常 */
  ok: boolean
  /** 失败原因；正常时为空 */
  error?: string
}

export interface AppConfig {
  /** 至少 1 个（保存时校验） */
  workDirs: string[]
  /** 工作目录分组；未列入任何分组的目录在设置页归入「未分组」 */
  workDirGroups: WorkDirGroup[]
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
  /** 品牌主题色：与皮肤正交，切换后整站品牌着色联动（默认 rose） */
  palette: ThemePalette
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
  /** 跨会话长期记忆设置 */
  memory: MemoryConfig
  /** CLI 编排画布；每项是一张可复用的流程图 */
  flows: FlowConfig[]
  /** CLI 团队；每项是一组主 CLI 可自主调度的子 CLI */
  teams: CliTeam[]
  /** 手机端独立服务配置 */
  mobile: MobileConfig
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
  /** 该 CLI 支持的思考强度档位；缺省 = 不支持（设置页隐藏该项） */
  effortOptions?: CliEffortOption[]
  /** 该 CLI 支持上下文长度时的输入说明；缺省 = 不支持（设置页隐藏该项） */
  contextWindow?: CliContextWindowSpec
  health?: 'ok' | 'warning' | 'broken'
  diagnostics?: string[]
  /** 该 CLI 能不能跑一次非交互最小测试；false = 设置页不显示测试按钮 */
  canTestModel: boolean
  /** 应用能不能代为安装/升级（npm 包或官方安装脚本）；false = 管理面板不显示安装/升级按钮 */
  canManage?: boolean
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

/** 工作目录卡片上可直接拉起的桌面 IDE */
export type ExternalEditorId = 'vscode' | 'phpstorm' | 'goland'

/** 桌面 IDE 探测结果：命令已解析到真实可执行文件才算 installed */
export interface ExternalEditorStatus {
  id: ExternalEditorId
  label: string
  installed: boolean
  /** Windows 下可能是 .exe，也可能是 JetBrains Toolbox 生成的 .cmd */
  command?: string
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
   * file = `--data-binary @路径`（curl 自己读文件，不碰 stdin）；
   * stdin = `--data-binary @- < 路径`（shell 重定向进 stdin）。
   * WSL 里只有 Windows 的 curl.exe 认得宿主的 127.0.0.1（发行版自己的回环不是宿主），
   * 默认走 file：curl.exe 认盘符路径与相对路径，只有 `/mnt/c/…` 要先转成 `C:/…`。
   * stdin 是最后手段 —— 重定向一旦被漏掉（CLI 改写命令、丢进后台跑），
   * curl 会等 stdin 到 EOF 永久挂死，且 `--max-time` 管不到读正文这一阶段。
   */
  body: 'file' | 'stdin'
}

export const WIN_DIALECT: SkillDialect = { http: 'curl.exe', fence: 'powershell', pathStyle: 'windows', body: 'file' }
export const WSL_DIALECT: SkillDialect = { http: 'curl', fence: 'bash', pathStyle: 'posix', body: 'file' }
/** 发行版里有 curl.exe 且它真能打到宿主 bridge：命令走它，正文走文件（不依赖 stdin） */
export const WSL_HOST_DIALECT: SkillDialect = { http: 'curl.exe', fence: 'bash', pathStyle: 'posix', body: 'file' }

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

/** CLI 自身命令检测到的模型条目 */
export interface CliDetectedModel {
  /** 模型 ID，用于启动参数传参（如 gemini-3.8-flash-high） */
  id: string
  /** 模型展示名称（如 Gemini 3.8 Flash (High)） */
  label: string
}

/** CLI 官方模型检测结果 */
export interface CliDetectModelsResult {
  /** 是否检测成功 */
  ok: boolean
  /** 检测到的可用模型列表 */
  models?: CliDetectedModel[]
  /** 失败原因（如命令超时、退出码非 0、CLI 未安装…） */
  error?: string
}

export type TriggerKind = 'design' | 'write' | 'review' | 'custom' | 'team'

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
  /** 进程内调用（编排引擎）专用：这批子任务完成后不要 nudge 主终端，避免与编排引擎抢驱动 */
  silent?: boolean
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
  /** 本次任务的上下文长度覆盖（tokens）；仅对声明了 contextWindow 的 CLI 生效 */
  contextWindow?: number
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
  /** 该会话所属 CLI 编排的 id；非空表示这是编排会话（工作台默认走画布执行模式） */
  flowId?: string
  /** 编排会话的任务名：主 CLI 不接收任务正文，历史与任务栏靠它显示本次下发内容而不是目录名 */
  flowTask?: string
  /** 该会话所属 CLI 团队的 id；非空表示主 CLI 按团队名册自主调度子 CLI */
  teamId?: string
  /** 子终端所属的主终端 id */
  parentTermId?: string
  /** 子终端所属的编排子任务批次 runId（编排画布按它列出节点终端） */
  runId?: string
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
  /** 该主会话的编排还有节点在推进或等待用户处理（任务名旁转圈用；子终端恒为空） */
  flowRunning?: boolean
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
  /** 该会话所属 CLI 编排的 id；历史里重进编排会话要靠它回到画布模式 */
  flowId?: string
  /** 编排会话的任务名：主 CLI 不接收任务正文，历史列表靠它显示本次下发内容而不是目录名 */
  flowTask?: string
  /** 该会话所属 CLI 团队的 id；恢复旧对话时按它重新注入团队名册 */
  teamId?: string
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
  /** 会话所在 WSL 发行版；只有 shell 为 wsl 时有意义，旧记录没有 */
  wslDistro?: string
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
  /** 是否为长期记忆总结专用会话（不计入待总结会话列表） */
  isMemorySummary?: boolean
  /** 本次会话是否纳入长期记忆待总结清单；false = 不登记，undefined/true 沿用默认 */
  memoryEnabled?: boolean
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
  /** 会话自己跑在哪种终端；缺省表示旧调用方，仅按已缓存家目录查找 */
  shell?: TerminalKind
  /** 会话所在 WSL 发行版；留空表示默认发行版 */
  wslDistro?: string
}

export interface TranscriptPage {
  entries: ChatEntry[]
  truncated: boolean
  totalBytes: number
  file?: string
  reason?: 'file-missing' | 'dir-missing'
  /** file-missing 时实际尝试过的会话根目录（Windows 与 WSL 两侧） */
  searched?: string[]
}

/** 右侧栏回填请求：整表拿回去，筛法在渲染层 */
export interface DiscoverReq {
  cli?: CliId
  limit?: number
}

/** 终端右键菜单动作（由主进程原生菜单回填给渲染进程执行） */
export type TermMenuAction = 'copy' | 'paste' | 'selectAll' | 'clear' | 'zoomIn' | 'zoomOut' | 'addNote' | 'saveNote'

/** 内置命令角色：设计方案校验、代码编写实施、代码检查审查 */
export type BuiltinCommandKind = 'design' | 'write' | 'review' | 'knowledge'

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

/** 资源管理器目录与文件条目 */
export interface ExplorerItem {
  name: string
  path: string
  isDirectory: boolean
  size?: number
  mtimeMs?: number
  extension?: string
}

/** 资源管理器文件预览内容类型 */
export type ExplorerPreviewMedia = 'markdown' | 'html' | 'image' | 'video' | 'code' | 'text' | 'unsupported'

/** 资源管理器文件预览返回数据 */
export interface ExplorerFileContent {
  media: ExplorerPreviewMedia
  text?: string
  dataUrl?: string
  url?: string
  size: number
  truncated?: boolean
}

/** 资源管理器文件查找定位结果 */
export interface ExplorerLocateResult {
  found: boolean
  relativePath?: string
  /** 命中多个同名文件时的候选（相对路径）：此时 found 为 false，界面要提示用户去挑，不能静默取第一个 */
  candidates?: string[]
}

/**
 * 知识库标签：一篇知识可以同时打多个标签。
 * 标签表存于数据目录 prompts/.meta.json，id 由主进程生成，改名不改 id。
 */
export interface PromptTag {
  /** 标签标识（主进程生成，改名后保持不变） */
  id: string
  /** 标签名称（全局唯一，比较时忽略大小写） */
  name: string
  /** 创建时间（epoch ms） */
  createdAt: number
}

/**
 * 知识库里的一份 Markdown 知识文档。
 * 文件统一存放在应用数据目录的 prompts/ 下，name 是含 .md 的文件名；
 * 编排节点通过这个名字引用，不复制正文。
 */
export interface PromptInfo {
  /** 文件名（含 .md），同时作为编排引用键 */
  name: string
  /** 字节数 */
  size: number
  /** 最后修改时间（epoch ms） */
  updatedAt: number
  /** 磁盘上的绝对路径（复制地址与排障用，主进程给出，渲染层不得自行拼接） */
  path: string
  /**
   * 所属标签（按名称排序，可能为空）。
   * 由主进程合并元数据产出，渲染层不得手工构造条目。
   */
  tags: PromptTag[]
}

/** 提示词正文：读取、新建、保存、重命名后的统一返回 */
export interface PromptContent {
  name: string
  content: string
  updatedAt: number
  /** 磁盘上的绝对路径 */
  path: string
  /**
   * 主操作已成功、但标签归属没同步成功时的中文告警。
   * 存在即表示界面必须提示用户（如「已创建，但标签写入失败」），不得静默吞掉。
   */
  warning?: string
}

/** 只回传告警的写操作结果：主操作（删除）已完成，旁路数据失败时 non-empty warning */
export interface PromptOpResult {
  warning?: string
}

/** 每份提示词最多保留的历史版本数：主进程裁剪与界面文案共用，避免两处硬编码漂移 */
export const PROMPT_HISTORY_MAX_VERSIONS = 50

/** 同一提示词的留档合并窗口：窗口内连续保存只保留窗口最早一版，防止自动保存刷满上限 */
export const PROMPT_HISTORY_MERGE_WINDOW_MS = 10 * 60 * 1000

/**
 * 提示词历史版本：每次保存前把上一版留档到 prompts/.history/<文件名>/ 下，
 * 每个提示词最多保留最近 PROMPT_HISTORY_MAX_VERSIONS 个版本；id 由主进程生成，读取与恢复都按它定位。
 */
export interface PromptHistoryEntry {
  /** 历史版本 id（该版最后保存时间的时间戳 + 随机串） */
  id: string
  /** 这一版最后一次写入磁盘的时间（epoch ms，取原文件 mtime） */
  savedAt: number
  /** 正文字节数 */
  size: number
}

/** 历史版本正文：打开某个版本预览或恢复时返回 */
export interface PromptHistoryContent extends PromptHistoryEntry {
  content: string
}

/** 提示词格式优化任务状态：running=CLI 执行中；ready=结果待确认；failed=执行失败 */
export type PromptOptimizeStatus = 'running' | 'ready' | 'failed'

/** CLI 在一次性非交互任务中的权限能力：safe=最小权限；full-access=必须全权限；unsupported=不支持 */
export type PromptOptimizeCapability = 'safe' | 'full-access' | 'unsupported'

/** 各 CLI 的一次性任务权限能力（前端据此显示全权限警告，后端 oneShotArgs 参数必须与之一致） */
export const PROMPT_OPTIMIZE_CAPABILITY: Record<CliId, PromptOptimizeCapability> = {
  qoder: 'safe',
  qodercn: 'safe',
  codebuddy: 'full-access',
  pi: 'safe',
  codex: 'safe',
  agy: 'full-access'
}

/** 提示词优化任务摘要（待确认列表用，不含正文） */
export interface PromptOptimizeJob {
  id: string
  promptName: string
  profileId: string
  profileLabel: string
  cli: CliId
  model?: string
  status: PromptOptimizeStatus
  startedAt: number
  finishedAt?: number
  sizeBefore: number
  sizeAfter?: number
  /** 原文在任务开始后已被编辑（内容 hash 与 baseHash 不一致） */
  stale?: boolean
  /** 原提示词已被删除或改名，无法应用（force 也不行） */
  promptMissing?: boolean
  error?: string
}

/** 优化任务详情：确认前查看前后正文 */
export interface PromptOptimizeJobDetail extends PromptOptimizeJob {
  before: string
  after?: string
}

export interface PromptOptimizeApplyResult {
  /** 覆盖成功后返回最新提示词内容 */
  saved?: PromptContent
  /** true = 原文已变化且未强制覆盖，本次未写入 */
  stale?: boolean
  /** true = 原提示词不存在（已删除/改名），本次未写入 */
  missing?: boolean
}

/** 单次优化任务的整体超时（含 CLI 启动与读取任务文件的时间） */
export const PROMPT_OPTIMIZE_TIMEOUT_MS = 10 * 60 * 1000
/** 全局同时运行的优化任务上限；超出时开始请求直接报中文错误 */
export const PROMPT_OPTIMIZE_MAX_RUNNING = 3
/** 单份提示词正文的字符上限；超过不允许发起优化 */
export const PROMPT_OPTIMIZE_MAX_INPUT_CHARS = 200_000
/** 单次任务 stdout 上限；超过直接判失败，不截断后续解析 */
export const PROMPT_OPTIMIZE_MAX_OUTPUT_BYTES = 4 * 1024 * 1024
/** 已完成任务保留数量上限（running 不计入、不清理） */
export const PROMPT_OPTIMIZE_MAX_JOBS = 30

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
  /** 命令说明描述（可选，展示在设置页中） */
  description?: string
}

/** 内置注入：present = 输出展示协议；rename = 会话改名协议；taskname = 兼容旧配置的任务命名 */
export type BuiltinInjectionKind = 'present' | 'rename' | 'taskname' | 'memory'

export interface InjectionConfig {
  /** 稳定 id；内置注入固定为 builtin- 前缀 */
  id: string
  name: string
  /** 设置页展示的说明；正文由应用固定生成，不落用户配置 */
  description: string
  enabled: boolean
  builtinKind?: BuiltinInjectionKind
  /** 仅对选中的主 CLI 注入；未设置或为空时对所有 CLI 生效 */
  targetClis?: CliId[]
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
 * 便签类型。便签正文一律是可编辑文本：
 * text = 普通正文；文件与图片不再单列类型，而是在文本里直接写绝对路径
 * （图片用 Markdown 图片语法内嵌）；
 * remark = 产出备注（输出抽屉里对某个产出文档写的备注，关联字段见 Note.remark）。
 */
export type NoteKind = 'text' | 'remark'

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
  /** 可编辑正文；文件与图片以绝对路径的形式写在文本里 */
  content: string
  /** 展示名：默认取正文前 20 字 */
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

/** 定时任务的重复方式：一次性 / 每天 / 每周 / 每月 */
export type ScheduleRepeat = 'once' | 'daily' | 'weekly' | 'monthly'

/** 定时任务最近一次运行状态 */
export type ScheduleRunStatus = 'running' | 'success' | 'error'

/**
 * 一条定时任务：到点后按指定工作目录与 CLI 档案启动会话，并把 prompt 作为首条消息投递。
 * 任务与运行态一起存放在数据目录的 scheduled-tasks.json，不进 AppConfig，
 * 避免主进程调度写入与渲染层整份保存配置互相覆盖。
 */
export interface ScheduledTask {
  id: string
  /** 展示名；留空时由提示词首行兜底 */
  name: string
  /** 停用后保留任务配置，但不再自动触发 */
  enabled: boolean
  workDir: string
  /** 启动用的 CLI 档案 id（模型与权限都跟着档案走） */
  profileId: string
  /** 到点后投递给 CLI 的提示词 */
  prompt: string
  repeat: ScheduleRepeat
  /** 一次性任务的本地执行时间，格式 YYYY-MM-DDTHH:mm:ss；repeat=once 时必填 */
  runAt: string
  /** 每天 / 每周 / 每月的执行时刻，格式 HH:mm:ss；repeat≠once 时必填 */
  time: string
  /** 每周几执行：0=周日，1=周一 … 6=周六；repeat=weekly 时有效 */
  weekday: number
  /** 每月几号执行：1-31；当月没有这一天时按当月最后一天；repeat=monthly 时有效 */
  monthDay: number
  /** 下一次自动触发时间（epoch ms）；null = 不再触发（一次性已消费或已停用） */
  nextRunAt: number | null
  createdAt: number
  updatedAt: number
  /** 最近一次实际触发时间（epoch ms） */
  lastRunAt?: number
  /** 最近一次运行状态 */
  lastStatus?: ScheduleRunStatus
  /** 最近一次失败原因 */
  lastError?: string
  /** 最近一次触发拉起的会话 id */
  lastSessionId?: string
  /** 到点启动的会话是否纳入长期记忆待总结清单；默认开（旧数据缺字段或 true 都视为开） */
  memoryEnabled?: boolean
}

/** 独立便签窗口草稿载荷：noteId 存在时表示打开已有便签，否则为新草稿或追加 */
export interface NoteWindowDraftPayload {
  noteId?: string
  title?: string
  text?: string
  workDir?: string
}

/**
 * 便签正文里引用的本地图片。
 * 渲染层只传正文里的地址，主进程负责归一（WSL 路径、相对路径）并限制扩展名与体积。
 */
export interface NoteInlineImageResult {
  dataUrl?: string
  /** 解析后的绝对路径，便于排查 */
  path?: string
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
  /** 未合并且双方均已删除（porcelain `DD`） */
  | 'bothDeleted'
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
 * stage / unstage / rm 只动 index（rm 用于解除「双方均已删除」的未合并条目），可撤回；
 * discard 丢工作区改动、remove 删未跟踪文件，都不可逆。
 */
export type GitChangeAction = 'stage' | 'unstage' | 'discard' | 'remove' | 'rm'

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

/** Git 窗口的四个页卡：提交（变更与提交）、日志、冲突、补丁 */
export type GitTab = 'commit' | 'log' | 'conflict' | 'patch'

/** 未合并条目的细分类型，由 porcelain 的 XY 两列判定 */
export type GitConflictKind =
  | 'both-modified'
  | 'both-added'
  | 'added-by-us'
  | 'added-by-them'
  | 'deleted-by-us'
  | 'deleted-by-them'
  | 'both-deleted'

/** 冲突清单里的一个文件：在普通变更条目上补细分类型 */
export interface GitConflictFile extends ChangeFile {
  conflictKind: GitConflictKind
}

/** 三方合并后的一段：稳定块或冲突块，三边行范围用于三栏对齐 */
export interface GitMergeChunk {
  kind: 'stable' | 'conflict'
  baseStart: number
  baseEnd: number
  oursStart: number
  oursEnd: number
  theirsStart: number
  theirsEnd: number
  oursLines: string[]
  theirsLines: string[]
  /** 稳定块合并后的行（中栏展示与保存都取它）；冲突块为空数组 */
  resultLines: string[]
}

/** 合并编辑器的形态：三栏合并 / 只能选一侧 / 一侧已删除 / 双方均已删除 */
export type GitConflictMode = 'merge' | 'choose-side' | 'delete-side' | 'both-deleted'

/** 冲突文件三方内容；缺失一侧为 null，binary / truncated 时不做逐块合并 */
export interface GitConflictContent {
  path: string
  conflictKind: GitConflictKind
  /** 基础版（:1），双方新增类冲突没有 */
  base: string | null
  /** 我的版本（:2） */
  ours: string | null
  /** 他们的版本（:3） */
  theirs: string | null
  /** 工作区当前内容（含 git 冲突标记），用于展示原貌 */
  working: string | null
  binary?: boolean
  truncated?: boolean
  /** 工作区文件行尾是否为 CRLF；保存结果时按它还原 */
  eol: 'lf' | 'crlf'
  /** 原文件是否以换行结束；保存结果时按它补回末尾换行 */
  trailingNewline: boolean
  mode: GitConflictMode
  chunks?: GitMergeChunk[]
}

/** 采用一侧或标记已解决 */
export type GitResolveSide = 'ours' | 'theirs' | 'mark'

/** 一次冲突解决的结果：逐个文件报告成败，失败不中断其它文件 */
export interface GitResolveResult {
  ok: boolean
  error?: string
  /** 已处理的冲突文件 */
  done: string[]
  failed: { path: string; error: string }[]
  /** 按语义跳过、未处理的冲突文件（如选边时遇到的双方均已删除） */
  skipped?: string[]
}

/** 提交结果；summary 是短 hash + 标题，用于成功提示 */
export interface GitCommitResult {
  ok: boolean
  error?: string
  summary?: string
}

/** 推送结果；upstream 形如 origin/master */
export interface GitPushResult {
  ok: boolean
  error?: string
  upstream?: string
}

/** 当前分支相对上游领先（尚未推送）的提交清单 */
export interface GitPendingPush {
  /** 当前分支短名；分离 HEAD 时为 null */
  branch: string | null
  /** 上游（形如 origin/master）；没有追踪关系时为空，此时 commits 也为空 */
  upstream?: string
  /** 待推送的提交，最新的排在最前 */
  commits: GitLogEntry[]
}

/**
 * 回退（reset）方式：
 * soft = 改动留在暂存区；mixed = 改动留在工作区；hard = 改动直接丢弃（不可逆）。
 */
export type GitResetMode = 'soft' | 'mixed' | 'hard'

/** 批量回退结果；reverted 是实际从本地分支移除的提交短 hash（含被连带回退的更新提交），从新到旧 */
export interface GitResetResult {
  ok: boolean
  error?: string
  reverted?: string[]
}

/** 补丁目录里的一个补丁文件 */
export interface GitPatchFile {
  /** 文件名（不含目录），只允许 .patch / .diff */
  name: string
  /** 字节数 */
  size: number
  /** 最后修改时间 ISO 串 */
  mtime: string
  /** 补丁头里的标题（format-patch 的 Subject）；读不到时为空 */
  subject?: string
}

/** 生成 / 应用 / 删除补丁的结果 */
export interface GitPatchResult {
  ok: boolean
  error?: string
  /** 本次生成或处理的补丁文件名 */
  files?: string[]
}

/** 补丁正文预览；truncated 表示只给了前一段 */
export interface GitPatchContent {
  ok: boolean
  error?: string
  name?: string
  text?: string
  truncated?: boolean
}

/** 日志查询：分页 + 搜索，不返回总数 */
export interface GitLogQuery {
  workDir: string
  scope: 'all' | 'current' | 'branch'
  branch?: string
  query?: string
  author?: string
  /** 从 1 开始 */
  page: number
  pageSize: number
}

/** 日志列表里的一条提交 */
export interface GitLogEntry {
  hash: string
  shortHash: string
  subject: string
  author: string
  /** ISO 时间，渲染层按本地时区格式化 */
  date: string
  /** %D 里的分支 / 标签 */
  refs: string[]
  /** 父提交完整 hash（渲染提交图中的连线） */
  parents: string[]
}

/** 日志一页 */
export interface GitLogPage {
  entries: GitLogEntry[]
  hasMore: boolean
}

/** 提交详情里的一个文件；status 复用变更类型，复制记为 copied */
export interface GitCommitFile {
  path: string
  origPath?: string
  status: ChangeKind | 'copied'
}

/** 提交详情 */
export interface GitCommitDetail {
  hash: string
  shortHash: string
  subject: string
  body: string
  author: string
  date: string
  parents: string[]
  files: GitCommitFile[]
}

/** 日志页分支树里的一个分支 */
export interface GitBranchInfo {
  /** 本地分支为短名（main）；远程分支带 remote 前缀（origin/main） */
  name: string
  /** 远程分支所属的 remote；本地分支没有 */
  remote?: string
  current: boolean
  /** 本地分支的 upstream；没有追踪或远程分支为空 */
  upstream?: string
}

/** 日志页分支树的数据：本地与远程分开 */
export interface GitBranches {
  current: string | null
  local: GitBranchInfo[]
  remote: GitBranchInfo[]
}

/** 新建 / 重命名分支的结果 */
export interface GitBranchOpResult {
  ok: boolean
  error?: string
  branch?: string
  /** 新分支实际追踪的远端同名分支（如 origin/foo）；基于来源分支创建时为空 */
  upstream?: string
}

/** 切换分支的结果：本地改动挡住切换时 needsStash，stash 恢复失败时 stashWarning */
export interface GitBranchSwitchResult extends GitBranchOpResult {
  needsStash?: boolean
  stashWarning?: string
}

/** 分支对比清单里的一个文件 */
export interface GitCompareFile {
  path: string
  origPath?: string
  status: ChangeKind | 'copied'
}

/** 当前分支与对比分支之间的差异文件清单 */
export interface GitCompareList {
  /** 当前分支短名；分离 HEAD 时为 HEAD */
  left: string
  /** 对比目标分支 */
  right: string
  /** 两者共同祖先；没有共同祖先时为 null，此时按空 base 合并 */
  base: string | null
  files: GitCompareFile[]
}

/** 分支对比单文件的三方内容；缺失一侧为 null */
export interface GitCompareFileContent {
  path: string
  /** 清单里的变更类型：删除入口只按 status === 'deleted' 判断，不能拿内容是否为 null 猜 */
  status?: ChangeKind | 'copied'
  left: string | null
  right: string | null
  base: string | null
  binary?: boolean
  truncated?: boolean
  eol: 'lf' | 'crlf'
  trailingNewline: boolean
  /** 三方都是文本且不太大时给出逐块合并结果；否则只能整体选一侧 */
  chunks?: GitMergeChunk[]
}

/** 合并 / 变基 / 拣选进行中的状态 */
export interface GitMergeState {
  state: 'none' | 'merge' | 'rebase' | 'cherry-pick' | 'revert'
  conflicts: number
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
  /** { id, workDir, beforeId? }：把一条便签移动到另一个工作目录（也可用于同目录插到指定位次） */
  notesMove: 'notes:move',
  /** { cli, model } -> CliTestResult；真实调用一次模型，model 为空 = 测 CLI 默认模型 */
  cliModelTest: 'cli:model-test',
  /** cli -> CliDetectModelsResult；通过 CLI 自身官方命令检测可用模型列表（命令由各 CLI 适配器声明） */
  cliDetectModels: 'cli:detect-models',
  dirPick: 'dir:pick',
  dirOpen: 'dir:open',
  /** 探测本机可用的桌面 IDE（VS Code / PhpStorm / GoLand） */
  editorsDetect: 'editors:detect',
  /** { editor, dir }：用指定 IDE 打开工作目录 */
  editorOpen: 'editor:open',
  /** { dirs: string[] } -> Record<目录原串, 创建时间ms>：目录在磁盘上的创建时间，取不到为 0（导轨默认排序用） */
  dirTimes: 'dirs:times',
  pasteFiles: 'paste-files',
  bridgeInfo: 'bridge:info',
  /** 查询手机端服务信息（端口/地址/口令/状态） */
  mobileInfo: 'mobile:info',
  /** main -> renderer：手机端服务状态变化（端口占用失败/恢复），渲染层据此亮/消菜单红点 */
  mobileStatusChanged: 'mobile:status-changed',
  /** 重置手机端访问口令；旧链接立即失效，返回最新 MobileInfo */
  mobileResetToken: 'mobile:token:reset',
  /** 查询内网穿透实时状态（是否已安装 / 运行阶段 / 公网地址） */
  mobileTunnelInfo: 'mobile:tunnel:info',
  /** 下载并安装 cloudflared（GitHub releases），完成后返回最新状态 */
  mobileTunnelInstall: 'mobile:tunnel:install',
  /** 启动临时隧道（指向手机端服务端口），返回最新状态 */
  mobileTunnelStart: 'mobile:tunnel:start',
  /** 停止临时隧道，返回最新状态 */
  mobileTunnelStop: 'mobile:tunnel:stop',
  /** main -> renderer：内网穿透状态变化（下载进度 / 地址就绪 / 进程退出） */
  mobileTunnelChanged: 'mobile:tunnel:changed',
  /** 查询钉钉/飞书机器人长连接与发送状态 */
  notifyStatus: 'notify:status',
  /** main -> renderer：机器人连接/发送状态变化 */
  notifyStatusChanged: 'notify:status-changed',
  /** 向指定机器人通道发送一条测试通知 -> NotifySendResult */
  notifyTest: 'notify:test',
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
  /** 知识库：数据目录 prompts/ 下的 Markdown 文件 */
  promptList: 'prompt:list',
  promptRead: 'prompt:read',
  promptCreate: 'prompt:create',
  promptSave: 'prompt:save',
  promptRename: 'prompt:rename',
  promptDelete: 'prompt:delete',
  /** 知识库浮窗：打开或切换到指定文档（文档文件名含 .md）；renderer -> main */
  promptWindowOpen: 'prompt:window-open',
  /** 知识库浮窗：主进程把要展示的文档名推给浮窗页面；main -> renderer */
  promptWindowTarget: 'prompt:window-target',
  /** 知识库浮窗：页面加载完取走攒着的文档名；renderer -> main */
  promptWindowTake: 'prompt:window-take',
  /** 知识库浮窗：关窗前请页面把未落盘的修改写完；main -> renderer */
  promptWindowFlush: 'prompt:window-flush',
  /** 知识库浮窗：页面写完回执，主进程随后真正关窗；renderer -> main */
  promptWindowFlushed: 'prompt:window-flushed',
  /** 知识库搜索：按空白分词（多词 AND），忽略大小写，同时匹配文件名与正文；返回命中的文件名 */
  promptSearch: 'prompt:search',
  /** 知识标签：标签表增删改查 + 设置某份知识所属标签（只改元数据，不动文件） */
  promptTagList: 'prompt:tag:list',
  promptTagCreate: 'prompt:tag:create',
  promptTagRename: 'prompt:tag:rename',
  promptTagDelete: 'prompt:tag:delete',
  promptSetTags: 'prompt:tags:set',
  /** 提示词历史版本：每份提示词最多保留 PROMPT_HISTORY_MAX_VERSIONS 个保存前版本 */
  promptHistoryList: 'prompt:history:list',
  promptHistoryRead: 'prompt:history:read',
  promptHistoryRestore: 'prompt:history:restore',
  /** 提示词格式优化：在数据目录隔离子目录里交给所选 CLI 一次性执行，结果待人工确认 */
  promptOptimizeStart: 'prompt:optimize:start',
  promptOptimizeList: 'prompt:optimize:list',
  promptOptimizeRead: 'prompt:optimize:read',
  promptOptimizeApply: 'prompt:optimize:apply',
  promptOptimizeDiscard: 'prompt:optimize:discard',
  /** main -> renderer PromptOptimizeJob[]：任务入队/完成/失败/应用/丢弃/启动恢复时推送摘要 */
  promptOptimizeChanged: 'prompt:optimize:changed',
  /** { sessionId } -> FlowRunState | null；编排会话的运行态（非编排会话返回 null） */
  flowRunGet: 'flow:run:get',
  /** { sessionId, action } -> FlowRunState | null；继续 / 中断 / 跳过 / 重试当前节点 */
  flowControl: 'flow:control',
  /** { sessionId, nodeId, profileIds } -> FlowRunState；运行期修改 CLI 节点的执行档案（只换不删） */
  flowUpdateNode: 'flow:update-node',
  /** { sessionId, path } -> void；打开本次会话目录内的产出文件（仅限本地文件，不走 externalOpen） */
  flowOpenOutput: 'flow:open-output',
  /** { sessionId, bubbleId, action, optionId? } -> FlowRunState | null；应答 / 驳回编排气泡 */
  flowAnswerBubble: 'flow:answer-bubble',
  /** main -> renderer FlowRunState：编排节点状态变化整份推给渲染层 */
  flowRunChanged: 'flow:run:changed',
  termWrite: 'term:write', // { id, data }
  termResize: 'term:resize', // { id, cols, rows }
  termKill: 'term:kill', // { id }
  childResume: 'child:resume',
  termRestart: 'term:restart', // { id } 关闭该子终端并按原参数重开一个（CLI 子任务重新投递同一任务，纯 shell 同类型重建）
  termRetryPrompt: 'term:retry-prompt', // { id }
  termAttach: 'term:attach', // id -> 断连期间的输出，并开始转发实时输出
  termDetach: 'term:detach', // { id } 停止转发，改为缓冲输出
  termPreview: 'term:preview', // string[] -> { id: 输出尾部几行 }；执行画布实时显示器轮询用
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
  /** 便签正文里引用的本地图片：主进程只读图片扩展名并限制体积，返回 dataUrl */
  notesInlineImage: 'notes:inline-image',
  /** 剪贴板图片落盘到便签资产目录，返回绝对路径；没有图片返回 null */
  notesSaveImage: 'notes:save-image',
  /** 读一次剪贴板（文件 / 图片 / 文本） */
  notesPaste: 'notes:paste',
  /** 用系统默认程序打开便签引用的文件；reveal=true 改为在资源管理器里定位 */
  notesOpenFile: 'notes:open-file',
  /** 清理没有便签引用的图片；dryRun=true 只统计不删 */
  notesCleanupAssets: 'notes:cleanup-assets',
  /** 便签内容导出临时 Markdown 文件落盘并返回绝对路径 */
  notesExportTempFile: 'notes:export-temp-file',
  /** 仓库根相对路径 -> 绝对路径（复用 git 变更服务，处理「仓库根 ≠ 工作目录」） */
  pathResolve: 'path:resolve',
  /** 资源管理器：列出目录下文件与文件夹 */
  fsListDir: 'fs:list-dir',
  /** 资源管理器：读取文件预览内容 */
  fsReadFile: 'fs:read-file',
  /** 资源管理器：智能定位与查找文件相对路径 */
  fsLocateFile: 'fs:locate-file',
  /** 资源管理器：在系统文件管理器中定位高亮 */
  fsReveal: 'fs:reveal',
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
  /** 启动后台初始化的工作目录分支 / 变更快照（只读，主进程启动任务维护） */
  workDirInitGet: 'workdir:init:get',
  /** 立即刷新指定目录的分支 / 变更数（设置页手动刷新用） */
  workDirInitRefresh: 'workdir:init:refresh',
  workDirInitChanged: 'workdir:init:changed', // main -> renderer WorkDirInitSnapshot
  /** 工作目录的变更清单（watcher 触发后由主进程推送，渲染层按 workDir 过滤） */
  gitChanges: 'git:changes',
  /** 主动取一次变更清单（切标签时立刻要数据，不等 watcher 触发） */
  gitChangesList: 'git:changes:list',
  /** 渲染层申请监听某目录的 git 变更（面板可见时持有，不依赖终端存活） */
  gitChangesWatch: 'git:changes:watch',
  /** 释放面板对目录监听的引用（与终端共用引用计数） */
  gitChangesUnwatch: 'git:changes:unwatch',
  /** 让主进程重算并推送一次清单（面板可见期的兜底 / 窗口聚焦补拉） */
  gitChangesRefresh: 'git:changes:refresh',
  /** 取单个文件改动前后的全文，供 diff 组件渲染 */
  gitDiff: 'git:diff',
  /** 在系统文件管理器里定位某个变更文件（已删除则打开所在目录） */
  gitReveal: 'git:reveal',
  /** 对清单里的文件做一次 git 操作（暂存 / 取消暂存 / 放弃更改 / 删除未跟踪文件） */
  gitChangeAct: 'git:change:act',
  /** 提交已暂存区；信息通过临时文件传给 git，避免命令行注入 */
  gitCommit: 'git:commit',
  /** 推送当前分支；无交互凭据，失败提示去终端 */
  gitPush: 'git:push',
  /** 当前分支尚未推送（领先上游）的提交清单 */
  gitPendingPush: 'git:pending-push',
  /** 把尚未推送的提交从本地分支回退（soft / mixed / hard），从新到旧逐个 reset */
  gitResetCommits: 'git:reset-commits',
  /** 补丁目录（<仓库根>/.clichilds/patches）里的补丁文件清单 */
  gitPatchList: 'git:patch:list',
  /** 把选中的提交导出成补丁文件 */
  gitPatchCreate: 'git:patch:create',
  /** 把补丁应用到工作区（git apply，不产生提交） */
  gitPatchApply: 'git:patch:apply',
  /** 删除补丁文件 */
  gitPatchDelete: 'git:patch:delete',
  /** 读取补丁正文用于预览 */
  gitPatchRead: 'git:patch:read',
  /** 日志分页查询（全部分支 / 当前分支 / 指定分支 + 信息与作者搜索） */
  gitLog: 'git:log',
  /** 本地分支列表（日志页的范围选择） */
  /** 日志页左侧分支树：本地与远程分支、当前分支与上游 */
  gitBranchList: 'git:branch:list',
  /** 基于某个分支新建本地分支（不切换工作区） */
  gitBranchCreate: 'git:branch:create',
  /** 基于某个分支新建并切换到新分支 */
  gitBranchCreateSwitch: 'git:branch:create-switch',
  /** 重命名本地分支 */
  gitBranchRename: 'git:branch:rename',
  /** 获取全部远程更新并清理已删除的远程追踪分支 */
  gitFetch: 'git:fetch',
  /** 切换到某个分支；stashFirst=true 时先暂存本地改动，切换后再恢复 */
  gitBranchSwitch: 'git:branch:switch',
  /** 删除本地分支（安全删除，未合并会被拒绝） */
  gitBranchDelete: 'git:branch:delete',
  /** 把指定分支合并进当前分支 */
  gitBranchMerge: 'git:branch:merge',
  /** 推送指定本地分支（无上游时首次 -u origin） */
  gitBranchPush: 'git:branch:push',
  /** 拉取当前分支的远程更新 */
  gitBranchPull: 'git:branch:pull',
  /** 当前分支（HEAD）与指定分支的差异文件清单 */
  gitCompareBranchList: 'git:compare:branch:list',
  /** 分支对比单文件的三方内容与合并块 */
  gitCompareBranchFile: 'git:compare:branch:file',
  /** 把分支对比的合并结果写回工作区（不自动暂存） */
  gitCompareApply: 'git:compare:apply',
  /** 单个提交的详情（文件列表） */
  gitCommitDetail: 'git:commit:detail',
  /** 提交内单文件改动前后全文 */
  gitCommitFileDiff: 'git:commit:file-diff',
  /** 冲突清单（含双方均已删除） */
  gitConflictList: 'git:conflict:list',
  /** 冲突文件三方内容与合并块 */
  gitConflictContent: 'git:conflict:content',
  /** 合并 / 变基 / 拣选状态 */
  gitConflictStatus: 'git:conflict:status',
  /** 采用一侧或标记已解决；路径必须是冲突文件或其目录 */
  gitConflictResolve: 'git:conflict:resolve',
  /** 合并结果写回工作区（可选 git add 标记已解决） */
  gitConflictSave: 'git:conflict:save',
  /** 终止进行中的合并 / 变基 / 拣选 / 还原 */
  gitMergeAbort: 'git:merge:abort',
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
  computerGetEmergency: 'computer:get-emergency',
  /** 长期记忆：获取记忆概览（全局与项目规则、未总结会话等） */
  memoryGetOverview: 'memory:get-overview',
  /** 长期记忆：获取所有工作目录待总结会话总数 */
  memoryGetGlobalPendingCount: 'memory:get-global-pending-count',
  /** 长期记忆：获取指定工作目录待总结会话总数 */
  memoryGetDirPendingCount: 'memory:get-dir-pending-count',
  /** 长期记忆：获取全局 + 指定项目的待确认候选条数（侧边栏红点用） */
  memoryGetPendingCandidatesCount: 'memory:get-pending-candidates-count',
  /** 长期记忆：更新会话状态（如标记为 summarized 或 skipped） */
  memorySetSessionStatus: 'memory:set-session-status',
  /** 长期记忆：按当前终端真实方言生成会话总结提示词 */
  memorySummarizePrompt: 'memory:summarize-prompt',
  /** 长期记忆：给列表里的会话改名（注册表与终端/历史记录同步） */
  memoryRenameSession: 'memory:rename-session',
  /** 长期记忆：新增或编辑一条记忆条目（防错规则 / 用户画像） */
  memoryEntryUpsert: 'memory:entry-upsert',
  /** 长期记忆：删除一条记忆条目 */
  memoryEntryDelete: 'memory:entry-delete',
  /** 长期记忆：整组替换条目（CLI 精简回写用） */
  memoryEntryReplace: 'memory:entry-replace',
  /** 长期记忆：CLI 精简待确认提案列表 */
  memoryOptimizeProposals: 'memory:optimize-proposals',
  /** 长期记忆：打开某份提案的前后对比（before 取实时数据） */
  memoryOptimizeProposalView: 'memory:optimize-proposal-view',
  /** 长期记忆：用户确认后应用提案 */
  memoryOptimizeApply: 'memory:optimize-apply',
  /** 长期记忆：放弃（删除）提案 */
  memoryOptimizeDiscard: 'memory:optimize-discard',
  /** main -> renderer：AI 刚暂存了一份待确认精简提案，记忆页据此立即刷新确认入口 */
  memoryOptimizeProposalStaged: 'memory:optimize-proposal-staged',
  /** 长期记忆：采纳或忽略一条候选 */
  memoryResolveCandidate: 'memory:resolve-candidate',
  /** 长期记忆：索引状态 */
  memoryIndexStatus: 'memory:index-status',
  /** 长期记忆：重建当前项目索引 */
  memoryRebuildIndex: 'memory:rebuild-index',
  /** 长期记忆：检索测试（页面用） */
  memorySearchTest: 'memory:search-test',
  /** 定时任务：读取全部任务 */
  scheduleList: 'schedule:list',
  /** 定时任务：新建或保存一条任务，返回保存后的整表 */
  scheduleSave: 'schedule:save',
  /** 定时任务：删除一条任务，返回删除后的整表 */
  scheduleRemove: 'schedule:remove',
  /** 定时任务：立即运行一次，返回任务整表（运行结果异步更新） */
  scheduleRunNow: 'schedule:run-now',
  /** 定时任务：任务整表变化推送 */
  scheduleChanged: 'schedule:changed'
} as const

/**
 * 启动一次主会话的入参。
 * 渲染层从启动页 / 便签页发起，主进程的定时任务也会用同一份结构直接复用会话启动逻辑。
 */
export interface SessionStartPayload {
  workDir: string
  /** 子项目目录：不在这里执行，只写进提示词并在任务栏并列展示 */
  extraWorkDirs?: string[]
  profileId: string
  /** 要恢复的 CLI 原生 session id；省略 = 新会话 */
  resumeSessionId?: string
  /** 选中的 CLI 编排 id；非空表示按画布执行（目录与主 CLI 以编排 start 节点为准） */
  flowId?: string
  /** 选中的 CLI 团队 id；非空表示按团队名册组装注入，主 CLI 自主调度子 CLI */
  teamId?: string
  /** 启动就绪后自动投递的初始提示词（如「用其他 CLI 继续」的交接说明） */
  initialPrompt?: string
  /** 编排任务名：由勾选便签结构化计算，不能从投递文案首行反推（便签首行是通用表头） */
  flowTask?: string
  noteIds?: string[]
  allowCrossDirNotes?: boolean
  /** 本次会话是否纳入长期记忆待总结清单；false = 不登记，undefined/true 沿用默认 */
  memoryEnabled?: boolean
  /** 是否为长期记忆总结专用会话（不计入待总结会话列表） */
  isMemorySummary?: boolean
  /**
   * CLI 精简任务：由主进程按终端方言生成提示词（curl 命令、会话内临时文件路径），
   * 渲染层不再手拼命令，避免 PowerShell / CMD / bash 三种环境各写一套。
   */
  memoryOptimize?: MemoryOptimizeTarget
}

/** preload 暴露给渲染进程的 API 面（唯一声明处） */
export interface ClichildsApi extends SshHostApi, DatabaseHostApi {
  configGet(): Promise<AppConfig>
  configSet(cfg: AppConfig): Promise<AppConfig>
  dataDirectoryGet(): Promise<string>
  dataDirectoryMigrate(payload: { dir: string; migrateData?: boolean }): Promise<void>
  cliDetect(req?: CliDetectRequest): Promise<CliStatus[]>
  onCliStatusChanged(cb: (statuses: CliStatus[]) => void): () => void
  cliManage(req: { cli: CliId; action: 'install' | 'upgrade' }): Promise<CliStatus>
  cliNodeInstall(req: { cli?: CliId }): Promise<WslNodeInstallResult>
  notesReorder(req: { workDir: string; ids: string[] }): Promise<void>
  /** 把一条便签移动到另一个工作目录；beforeId 指定插到哪条前面，省略则置顶 */
  notesMove(req: { id: string; workDir: string; beforeId?: string }): Promise<void>
  /** 用某个模型跑一次非交互最小测试（真实调用模型，可能耗时较久） */
  cliModelTest(req: { cli: CliId; model: string; reasoningEffort?: string; contextWindow?: number }): Promise<CliTestResult>
  /** 通过 CLI 自身官方命令检测可用模型列表（命令由各 CLI 适配器声明，不支持时返回 ok:false） */
  cliDetectModels(cli: CliId): Promise<CliDetectModelsResult>
  dirPick(opts?: { create?: boolean }): Promise<string | null>
  dirOpen(dir: string): Promise<void>
  /** 探测本机可用的桌面 IDE；未安装的项也返回，供界面置灰 */
  editorsDetect(): Promise<ExternalEditorStatus[]>
  /** 用指定 IDE 打开工作目录；未检测到或目录不存在会抛错 */
  editorOpen(payload: { editor: ExternalEditorId; dir: string }): Promise<void>
  /** 各目录在磁盘上的创建时间（ms）：取不到（网络盘 / 目录不存在）为 0 */
  dirTimes(dirs: string[]): Promise<Record<string, number>>
  /** 终端粘贴：先取剪贴板文件路径，否则将截图落盘临时目录；无文件和图片时返回空数组 */
  pasteFiles(): Promise<string[]>
  bridgeInfo(): Promise<BridgeInfo>
  /** 查询手机端服务信息（端口/地址/口令/状态） */
  mobileInfo(): Promise<MobileInfo>
  /** 重置手机端访问口令：旧链接立即失效，返回最新信息 */
  mobileResetToken(): Promise<MobileInfo>
  /** 订阅手机端服务状态变化（端口占用失败/恢复） */
  onMobileStatusChanged(cb: (status: MobileStatus) => void): () => void
  /** 查询内网穿透实时状态 */
  mobileTunnelInfo(): Promise<MobileTunnelState>
  /** 安装 cloudflared（下载到应用数据目录），失败原因放在返回状态的 error 里 */
  mobileTunnelInstall(): Promise<MobileTunnelState>
  /** 启动临时隧道；手机端服务未运行时直接返回 error 状态 */
  mobileTunnelStart(): Promise<MobileTunnelState>
  /** 停止临时隧道 */
  mobileTunnelStop(): Promise<MobileTunnelState>
  /** 订阅内网穿透状态变化（下载进度 / 公网地址就绪 / 进程退出） */
  onMobileTunnelChanged(cb: (state: MobileTunnelState) => void): () => void
  /** 查询钉钉/飞书机器人长连接与发送状态 */
  notifyStatus(): Promise<NotifyStatus>
  /** 订阅机器人连接/发送状态变化 */
  onNotifyStatusChanged(cb: (status: NotifyStatus) => void): () => void
  /** 向指定机器人通道发送一条测试通知；errors 为空表示成功 */
  notifyTest(kind: NotifyRobotKind): Promise<NotifySendResult>
  skillsSync(): Promise<void>
  sessionStart(payload: SessionStartPayload): Promise<{ sessionId: string }>
  sessionList(): Promise<SessionSummary[]>
  historyList(): Promise<HistoryRecord[]>
  historyDelete(sessionId: string): Promise<void>
  /** 改会话名称；名称为空或会话不存在会报错，返回的是应用归一后的名称 */
  sessionRename(payload: { sessionId: string; name: string }): Promise<{ sessionId: string; name: string }>
  sessionDiscover(req: DiscoverReq): Promise<DiscoveredSession[]>
  transcriptRead(req: TranscriptReq): Promise<TranscriptPage>
  /** 列出知识库里所有 .md 文件（按名称排序） */
  promptList(): Promise<PromptInfo[]>
  /** 按空白分词搜索知识库（多词 AND，忽略大小写，同时匹配文件名与正文），返回命中的文件名 */
  promptSearch(query: string): Promise<string[]>
  /** 读取一份提示词的正文；文件名非法或不存在会报错 */
  promptRead(name: string): Promise<PromptContent>
  /** 新建提示词；同名已存在会报错，可同时指定初始标签 */
  promptCreate(payload: { name: string; content?: string; tagIds?: string[] }): Promise<PromptContent>
  /** 覆盖保存提示词正文；文件已被删除时返回错误 */
  promptSave(payload: { name: string; content: string }): Promise<PromptContent>
  /** 重命名提示词；目标名已存在会报错 */
  promptRename(payload: { from: string; to: string }): Promise<PromptContent>
  /** 删除提示词；不可恢复。文件已删除但标签归属清理失败时返回 warning */
  promptDelete(name: string): Promise<PromptOpResult>
  /** 知识库浮窗：以独立窗口打开或切换到指定文档（文档文件名含 .md） */
  openPromptWindow(name: string): Promise<void>
  /** 知识库浮窗：页面加载后取走待打开的文档名；没有待打开文档时返回 null */
  takePromptWindowTarget(): Promise<string | null>
  /** 知识库浮窗：接收主进程推送的文档切换，返回取消订阅函数 */
  onPromptWindowTarget(cb: (name: string) => void): () => void
  /** 知识库浮窗：主进程关窗前请求把未落盘内容写完，返回取消订阅函数 */
  onPromptWindowFlush(cb: () => void): () => void
  /** 知识库浮窗：页面向主进程回执「已写完，可以关窗」 */
  notifyPromptWindowFlushed(): void
  /** 列出全部标签（按创建时间升序），包含还没有任何文档使用的标签 */
  promptTagList(): Promise<PromptTag[]>
  /** 新建标签；名称为空、超长或重名会报错 */
  promptTagCreate(name: string): Promise<PromptTag>
  /** 标签改名；重名会报错，文档归属不受影响 */
  promptTagRename(payload: { id: string; name: string }): Promise<PromptTag>
  /** 删除标签；所有文档上的该标签一并移除，文档文件本身不受影响 */
  promptTagDelete(id: string): Promise<void>
  /** 设置某份知识所属的标签集合；返回合并后的完整条目 */
  promptSetTags(payload: { name: string; tagIds: string[] }): Promise<PromptInfo>
  /** 列出某份提示词的历史版本，最新在前；没有历史时返回空数组 */
  promptHistoryList(name: string): Promise<PromptHistoryEntry[]>
  /** 读取某个历史版本的正文（用于预览） */
  promptHistoryRead(payload: { name: string; id: string }): Promise<PromptHistoryContent>
  /** 恢复到某个历史版本：先把当前内容留作一条历史，再原子覆盖；返回恢复后的正文 */
  promptHistoryRestore(payload: { name: string; id: string }): Promise<PromptContent>
  /** 发起格式优化：同一提示词同时只允许一个运行中任务，全局最多 PROMPT_OPTIMIZE_MAX_RUNNING 个 */
  promptOptimizeStart(payload: { name: string; profileId: string }): Promise<PromptOptimizeJob>
  /** 列出全部优化任务摘要（按开始时间倒序），并刷新 stale / promptMissing */
  promptOptimizeList(): Promise<PromptOptimizeJob[]>
  /** 读取任务详情（含 before/after 正文） */
  promptOptimizeRead(id: string): Promise<PromptOptimizeJobDetail>
  /** 确认覆盖原提示词；原文已变化时返回 stale，原文已删除/改名时返回 missing */
  promptOptimizeApply(payload: { id: string; force?: boolean }): Promise<PromptOptimizeApplyResult>
  /** 丢弃任务：运行中会终止进程，已就绪/失败则删除任务目录 */
  promptOptimizeDiscard(id: string): Promise<void>
  /** 订阅优化任务摘要变化；返回取消订阅函数 */
  onPromptOptimizeChanged(cb: (jobs: PromptOptimizeJob[]) => void): () => void
  /**
   * 读取某个编排会话的运行态；非编排会话返回 null。
   * 会话已结束时传 workDir + workspaceSessionId，改从会话目录的 run.json 读归档运行态。
   */
  flowRunGet(payload: { sessionId?: string; workDir?: string; workspaceSessionId?: string }): Promise<FlowRunState | null>
  /** 对编排会话下达控制指令：继续 / 中断 / 跳过当前节点 / 重试当前节点 */
  flowControl(payload: { sessionId: string; action: FlowControlAction }): Promise<FlowRunState | null>
  /** 运行期修改 CLI 节点的执行档案：数量与顺序不变（不能删除目标），仅替换 profileId */
  flowUpdateNode(payload: { sessionId: string; nodeId: string; profileIds: string[] }): Promise<FlowRunState>
  /** 打开本次编排会话目录内的产出文件；越界路径直接拒绝。已结束的会话传归档定位字段 */
  flowOpenOutput(payload: {
    sessionId?: string
    path: string
    workDir?: string
    workspaceSessionId?: string
  }): Promise<void>
  /** 应答或驳回一个编排气泡；只有 pending 且属于该活会话的气泡可操作 */
  flowAnswerBubble(payload: {
    sessionId: string
    bubbleId: string
    action: 'answer' | 'dismiss'
    optionId?: string
  }): Promise<FlowRunState | null>
  /** 订阅编排运行态变化 */
  onFlowRunChanged(cb: (state: FlowRunState) => void): () => void
  termWrite(id: string, data: string): void
  termResize(id: string, cols: number, rows: number): void
  termKill(id: string): void
  /** 关闭一个子终端并按原参数重开一个；主终端不支持，失败时抛错 */
  termRestart(id: string): Promise<void>
  childResume(sessionId: string, termId: string): Promise<{ termId: string }>
  termRetryPrompt(id: string): void
  termAttach(id: string): Promise<string>
  termDetach(id: string): void
  /** 批量取终端输出预览（已剥离 ANSI、每行取 \r 覆盖后的末段、只回最后几行） */
  termPreview(ids: string[]): Promise<Record<string, string>>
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
  /** 新增一条便签；正文一律是文本（文件与图片写成绝对路径） */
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
  /** 便签独立窗口的初始化或投递草稿载荷 */
  onNoteWindowDraft(cb: (p: NoteWindowDraftPayload) => void): () => void
  /** 打开便签窗口；不带参数是一条空的新草稿，带 noteId 为编辑已有便签，带 text/workDir 为追加草稿 */
  openNoteWindow(payload?: NoteWindowDraftPayload | string): Promise<void>
  /** 便签窗口加载完成后取走攒着的草稿（取走即清空） */
  takeNoteDraft(): Promise<NoteWindowDraftPayload>
  /** 便签窗口「固定在前台」开关；返回生效后的状态 */
  noteWindowPin(payload: { pinned: boolean }): Promise<boolean>
  /** 便签正文里的本地图片：只接受图片扩展名，超过上限不返回内容 */
  notesInlineImage(payload: { src: string; workDir?: string }): Promise<NoteInlineImageResult>
  /** 剪贴板图片落盘到便签资产目录，返回绝对路径；没有图片返回 null */
  notesSaveImage(): Promise<string | null>
  /** 读一次剪贴板；优先级 文件 → 图片 → 文本 */
  notesPaste(): Promise<ClipboardPayload>
  /** 用系统默认程序打开便签引用的文件；reveal=true 改为在资源管理器里定位 */
  notesOpenFile(payload: { noteId: string; reveal?: boolean }): Promise<void>
  /** 清理没有便签引用的图片；dryRun=true 只统计不删 */
  notesCleanupAssets(payload: { dryRun: boolean }): Promise<{ removed: number; bytes: number }>
  /** 便签内容导出临时 Markdown 文件落盘并返回绝对路径 */
  notesExportTempFile(payload: { title?: string; content: string }): Promise<{ path: string }>
  /** 仓库根相对路径 -> 绝对路径；主进程解析，渲染层不自己拼路径 */
  pathResolve(payload: { workDir: string; path: string }): Promise<string>
  /** 资源管理器：列出目录下文件与文件夹 */
  fsListDir(payload: { workDir: string; dirPath?: string }): Promise<ExplorerItem[]>
  /** 资源管理器：读取文件预览内容 */
  fsReadFile(payload: { workDir: string; relativePath: string }): Promise<ExplorerFileContent>
  /** 资源管理器：智能定位与查找文件相对路径 */
  fsLocateFile(payload: { workDir: string; target: string }): Promise<ExplorerLocateResult>
  /** 资源管理器：在系统文件管理器中定位高亮 */
  fsReveal(payload: { workDir: string; relativePath: string }): Promise<void>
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
  /** 启动后台初始化任务产出的工作目录快照（分支与变更数） */
  workDirInitGet(): Promise<WorkDirInitSnapshot>
  /** 立即刷新指定目录的分支与变更数，完成后返回最新快照 */
  workDirInitRefresh(dirs: string[]): Promise<WorkDirInitSnapshot>
  /** 订阅启动初始化快照变化（每完成一个目录推一次） */
  onWorkDirInitChanged(cb: (snapshot: WorkDirInitSnapshot) => void): () => void
  /** 工作目录及其子目录的变更文件清单（不含 .gitignore 忽略的文件） */
  gitChangesList(workDir: string): Promise<ChangeFile[]>
  /**
   * 持有某目录的变更监听引用：Git 面板可见时申请，隐藏时释放。
   * 与主终端拉起时的自动监听共用同一份引用计数，终端退出后面板仍能实时收到推送。
   */
  gitChangesWatch(workDir: string): Promise<void>
  /** 释放面板的监听引用；终端仍持有引用时继续监听，最后一个引用释放才停 */
  gitChangesUnwatch(workDir: string): Promise<void>
  /**
   * 请主进程重算并推送一次清单（走 ChangesService 的串行化，不直接取返回）。
   * 面板可见期的兜底轮询与窗口聚焦补拉用它，避免与 watcher 推送乱序覆盖；清单没变时不重推。
   */
  gitChangesRefresh(workDir: string): Promise<void>
  /** 取单个文件改动前后的全文；binary / truncated 时正文可能为空或只给前一段 */
  gitDiff(req: { workDir: string; path: string; origPath?: string }): Promise<GitDiffResult>
  /** 在资源管理器里选中该文件；文件已删除时退化成打开它所在的目录 */
  gitReveal(req: { workDir: string; path: string }): Promise<void>
  /**
   * 对清单里的文件做一次 git 操作；paths 是仓库根相对路径，一次可以带多个。
   * 失败不抛异常，返回 ok=false + 原因（渲染层直接显示）。
   */
  gitAct(req: { workDir: string; action: GitChangeAction; paths: string[] }): Promise<GitActResult>
  /** 提交已暂存区；message 为空或暂存区为空时返回 ok=false */
  gitCommit(req: { workDir: string; message: string }): Promise<GitCommitResult>
  /** 推送当前分支：有上游直接 push，没有上游时首次 push -u origin <分支> */
  gitPush(workDir: string): Promise<GitPushResult>
  /** 当前分支领先上游（尚未推送）的提交；没有上游或不在分支上时 commits 为空 */
  gitPendingPush(workDir: string): Promise<GitPendingPush>
  /**
   * 把尚未推送的提交回退掉：hashes 必须是待推送清单里的提交，
   * 主进程按从新到旧的顺序逐个 reset 到该提交的父提交。
   */
  gitResetCommits(req: {
    workDir: string
    hashes: string[]
    mode: GitResetMode
  }): Promise<GitResetResult>
  /** 补丁目录里的补丁文件清单（按修改时间从新到旧） */
  gitPatchList(workDir: string): Promise<GitPatchFile[]>
  /** 把选中的提交逐个导出成补丁文件（每个提交一个 .patch） */
  gitPatchCreate(req: { workDir: string; hashes: string[] }): Promise<GitPatchResult>
  /** 把补丁应用到工作区（git apply，不产生提交） */
  gitPatchApply(req: { workDir: string; name: string }): Promise<GitPatchResult>
  /** 删除补丁文件；不可恢复 */
  gitPatchDelete(req: { workDir: string; names: string[] }): Promise<GitPatchResult>
  /** 读取补丁正文用于预览 */
  gitPatchRead(req: { workDir: string; name: string }): Promise<GitPatchContent>
  /** 日志分页：全部分支 / 当前分支 / 指定分支，支持提交信息与作者搜索 */
  gitLog(query: GitLogQuery): Promise<GitLogPage>
  /** 日志页左侧分支树：本地与远程分支、当前分支与上游 */
  gitBranchList(workDir: string): Promise<GitBranches>
  /**
   * 基于 base 新建本地分支（不切换工作区）。
   * 远端已有同名分支时，新分支指向该远程分支并建立追踪，而不是基于来源分支。
   */
  gitBranchCreate(req: { workDir: string; name: string; base: string }): Promise<GitBranchOpResult>
  /** 基于 base 新建本地分支并立即切换；远端同名分支的规则与 gitBranchCreate 一致 */
  gitBranchCreateSwitch(req: { workDir: string; name: string; base: string }): Promise<GitBranchOpResult>
  /** 重命名本地分支；重命名当前分支后 HEAD 跟随 */
  gitBranchRename(req: { workDir: string; from: string; to: string }): Promise<GitBranchOpResult>
  /** fetch --all --prune；无交互，失败提示去终端 */
  gitFetch(workDir: string): Promise<GitActResult>
  /** 切换分支：本地直接 switch；远程分支自动建同名本地跟踪分支。needsStash=true 时询问用户是否暂存后切换 */
  gitBranchSwitch(req: {
    workDir: string
    name: string
    remote: boolean
    /** true = 先把本地改动 stash，切换成功后再恢复 */
    stashFirst?: boolean
  }): Promise<GitBranchSwitchResult>
  /** 删除本地分支；当前分支与未合并分支会被拒绝 */
  gitBranchDelete(req: { workDir: string; name: string }): Promise<GitBranchOpResult>
  /** 把指定分支合并进当前分支；产生冲突时返回失败并提示去冲突页 */
  gitBranchMerge(req: { workDir: string; name: string }): Promise<GitActResult>
  /** 推送指定本地分支；没有上游时首次 push -u origin <分支> */
  gitBranchPush(req: { workDir: string; name: string }): Promise<GitPushResult>
  /** 拉取当前分支的远程更新（非交互，冲突时提示去冲突页） */
  gitBranchPull(workDir: string): Promise<GitActResult>
  /** 当前分支（HEAD）与指定分支的差异文件清单，base 为两者的 merge-base */
  gitCompareBranchList(req: { workDir: string; right: string }): Promise<GitCompareList>
  /** 分支对比单文件的三方内容与合并块（base / 当前分支 / 对比分支） */
  gitCompareBranchFile(req: {
    workDir: string
    right: string
    path: string
  }): Promise<GitCompareFileContent>
  /** 把分支对比的合并结果写回工作区；delete=true 表示采用对比分支的删除；不自动暂存或提交 */
  gitCompareApply(req: {
    workDir: string
    right: string
    path: string
    content: string
    delete?: boolean
  }): Promise<GitActResult>
  /** 提交详情（文件列表与正文） */
  gitCommitDetail(req: { workDir: string; hash: string }): Promise<GitCommitDetail>
  /** 提交内单文件改动前后全文 */
  gitCommitFileDiff(req: {
    workDir: string
    hash: string
    path: string
    origPath?: string
  }): Promise<GitDiffResult>
  /** 冲突清单（按 workDir 范围，含双方均已删除） */
  gitConflictList(workDir: string): Promise<GitConflictFile[]>
  /** 冲突文件三方内容与合并块 */
  gitConflictContent(req: { workDir: string; path: string }): Promise<GitConflictContent>
  /** 合并 / 变基 / 拣选状态与冲突数 */
  gitConflictStatus(workDir: string): Promise<GitMergeState>
  /** 采用一侧或标记已解决；paths 可以是冲突文件或其所在目录 */
  gitConflictResolve(req: {
    workDir: string
    paths: string[]
    side: GitResolveSide
  }): Promise<GitResolveResult>
  /** 合并结果写回工作区；markResolved=true 时顺带 git add */
  gitConflictSave(req: {
    workDir: string
    path: string
    content: string
    markResolved: boolean
  }): Promise<GitResolveResult>
  /** 终止进行中的合并 / 变基 / 拣选 / 还原；没有进行中的操作时返回失败 */
  gitMergeAbort(workDir: string): Promise<GitActResult>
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
  /** 长期记忆：获取记忆概览（全局与项目规则、未总结会话等） */
  memoryGetOverview(workDir?: string): Promise<MemoryOverview>
  /** 长期记忆：获取所有工作目录待总结会话总数 */
  memoryGetGlobalPendingCount(): Promise<number>
  /** 长期记忆：获取指定工作目录待总结会话总数 */
  memoryGetDirPendingCount(workDir: string): Promise<number>
  /** 长期记忆：获取全局 + 指定项目的待确认候选条数 */
  memoryGetPendingCandidatesCount(workDir?: string): Promise<number>
  /** 长期记忆：更新会话状态（如标记为 summarized 或 skipped） */
  memorySetSessionStatus(req: { workDir: string; sessionId: string; status: SessionMemoryStatus; summaryFile?: string }): Promise<void>
  /** 长期记忆：生成总结提示词；curl 方言由主进程按当前终端环境真实探测 */
  memorySummarizePrompt(req: MemorySummarizePromptRequest): Promise<string>
  /** 长期记忆：给列表里的会话改名；能对应到终端/历史时一并更新，返回实际落库的目标 id 与归一化名称 */
  memoryRenameSession(req: { workDir: string; sessionId: string; name: string }): Promise<{ sessionId: string; name: string }>
  /** 长期记忆：新增或编辑一条记忆条目（带 id 为编辑，否则新增） */
  memoryEntryUpsert(req: { workDir?: string; entry: MemoryEntryInput }): Promise<MemoryEntrySaveResult>
  /** 长期记忆：删除一条记忆条目 */
  memoryEntryDelete(req: { workDir?: string; id: string }): Promise<{ ok: boolean; message?: string }>
  /** 长期记忆：整组替换某个 scope + kind 下的条目（CLI 精简回写用） */
  memoryEntryReplace(req: { workDir?: string; scope: MemoryScope; kind: MemoryEntryKind; entries: MemoryEntryInput[] }): Promise<MemoryEntryReplaceResult>
  /** 长期记忆：列出当前工作目录的待确认精简提案（按 updatedAt 倒序） */
  memoryOptimizeProposals(workDir: string): Promise<MemoryOptimizeProposal[]>
  /** 长期记忆：打开提案对比；before 取打开时的实时数据，不存在或不属于当前目录会报错 */
  memoryOptimizeProposalView(req: { workDir: string; id: string }): Promise<MemoryOptimizeProposalView>
  /** 长期记忆：应用提案（用户点「同意并应用」）；失败时提案保留并返回 message */
  memoryOptimizeApply(req: { workDir: string; id: string; updatedAt?: number }): Promise<MemoryOptimizeApplyResult>
  /** 长期记忆：放弃提案；只删除提案文件，不动记忆数据 */
  memoryOptimizeDiscard(req: { workDir: string; id: string }): Promise<{ ok: boolean; message?: string }>
  /** 订阅精简提案暂存推送：记忆页据此立刻显示待确认入口，不必重启或手动刷新 */
  onMemoryOptimizeProposalStaged(cb: (p: { workDir: string; proposalId: string }) => void): () => void
  /** 长期记忆：采纳或忽略候选；采纳失败（超长、类型不支持）时返回 ok:false */
  memoryResolveCandidate(req: { workDir: string; id: string; action: 'accept' | 'reject' }): Promise<{ ok: boolean; code?: string; message?: string }>
  /** 长期记忆：当前项目的索引状态 */
  memoryIndexStatus(workDir: string): Promise<MemoryIndexStatus>
  /** 长期记忆：清掉当前项目与全局索引后全量重建 */
  memoryRebuildIndex(workDir: string): Promise<{ ok: boolean; docs: number; updated: number; path: string }>
  /** 长期记忆：检索测试，返回命中片段与使用的引擎 */
  memorySearchTest(req: { workDir: string; query: string }): Promise<MemorySearchResult>
  /** 定时任务：读取全部任务 */
  scheduleList(): Promise<ScheduledTask[]>
  /** 定时任务：新建或保存一条任务，返回保存后的整表 */
  scheduleSave(task: ScheduledTask): Promise<ScheduledTask[]>
  /** 定时任务：删除一条任务，返回删除后的整表 */
  scheduleRemove(id: string): Promise<ScheduledTask[]>
  /** 定时任务：立即运行一次；返回的是提交后的整表，运行结果稍后随 changed 推送 */
  scheduleRunNow(id: string): Promise<ScheduledTask[]>
  /** 定时任务：任务整表变化推送 */
  onScheduleChanged(cb: (tasks: ScheduledTask[]) => void): () => void
}
