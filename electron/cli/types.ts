import type {
  ChatEntry,
  CliContextWindowSpec,
  CliDetectedModel,
  CliEffortOption,
  CliId,
  CliPermissionOption
} from '../../shared/types'

export interface UsageSample {
  /** 同一模型请求的稳定 id，用于避免同一 usage 在多条记录中重复累计 */
  key?: string
  /** 该 CLI 实际在用的模型展示名（配置里写的可能和 TUI 切过的不一致） */
  model?: string
  input: number
  output: number
  cachedInput?: number
  reasoning?: number
  total: number
  cost?: number
  credit?: number
  exact: boolean
  /** CLI 已提供会话累计值，直接覆盖而不是累加 */
  cumulative?: boolean
}

/** 思考强度与上下文长度的统一入参；各适配器只取自己支持的字段 */
export interface CliTuning {
  /** 思考强度档位 id；留空 = CLI 默认 */
  reasoningEffort?: string
  /** 上下文长度（tokens）；留空 = 模型/CLI 默认 */
  contextWindow?: number
}

/** 思考强度的中文展示名：各 CLI 只需要挑选自己支持的档位 */
const EFFORT_LABELS: Record<string, string> = {
  off: '关闭',
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: '超强'
}

/** 按给定顺序生成思考强度选项，标签统一由 EFFORT_LABELS 提供 */
export function effortOptions(ids: string[]): CliEffortOption[] {
  return ids.map((id) => ({ id, label: EFFORT_LABELS[id] ?? id }))
}

/** skills / 自定义命令的注入目标 */
export interface SkillTarget {
  kind: 'skills' | 'prompts'
  /** 绝对目录 */
  dir: string
}

/**
 * 模型测试用的探针提示词。只要求模型回一句话，不要求内容；
 * 保持无空格无引号，避免各 Shell 的引号规则参与进来。
 */
export const MODEL_TEST_PROMPT = 'ping'

/** transcript 头部能捞到的会话元信息（回填列表用） */
export interface SessionHead {
  cwd?: string
  startedAt?: number
  title?: string
}

/**
 * 托管 hooks 要挂的应用事件。与各家的命令行事件名不必相同，
 * 对应关系由适配器在 hookEventMap 里声明。
 */
export type ManagedHookEvent =
  | 'SessionStart'
  | 'SessionEnd'
  | 'UserPromptSubmit'
  | 'Stop'
  | 'PostInvocation'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Notification'
  | 'PermissionRequest'

/** 一个应用事件在本 CLI 里落在哪个事件、什么形态 */
export interface HookBinding {
  /** CLI 自己的 hook 事件名 */
  cliEvent: string
  /** 工具类事件的工具名匹配式；agy 用 `*` 表示所有工具 */
  matcher?: string
  /** true = 该事件下直接挂 handler 列表，不再包 matcher 分组（agy 的 Stop / PreInvocation） */
  flat?: boolean
}

/**
 * 层1 投递的引用：正文已写进工作目录内的临时文件，命令行只带这一句引导语和文件路径。
 * 这样换行、引号、长度上限、粘贴折叠四件事都不再影响投递。
 */
export interface PromptFileRef {
  /** 临时文件路径（相对工作目录，避开各 Shell 对反斜杠的处理差异） */
  file: string
  /** 单行引导语，会原样进命令行，必须短且不含 shell 特殊字符 */
  lead: string
}

/**
 * 自动投递契约：每个 CLI 自己声明「任务怎么送进去、怎么证明收到了」。
 * 整体省略 = 不支持自动投递（不再隐式按「输出静默」投递）。
 */
export interface DeliveryProfile {
  /**
   * 【层1】初始提示怎么拼进启动命令行（拼在最末位，新会话与 resume 同源）。
   * 省略 = 该 CLI 只能靠粘贴投递。
   */
  initialPromptArgs?: (ref: PromptFileRef) => string[]
  /**
   * 层1 的文件形态：
   * inline = CLI 自己把文件内容内联进首条用户消息（pi / codex）；
   * tool-read = CLI 只拿到 @path，由模型自己读（codebuddy / qoder）。
   * 决定确认时能不能比对正文指纹。
   */
  promptFileMode?: 'inline' | 'tool-read'
  /** 【层3，仅粘贴兜底用】输入框就绪锚点，作用于最近一屏而非 spawn 以来的累积文本 */
  ready?: RegExp
  /** 锚点命中后需稳定存在的时长，避开发起瞬间的握手抢键；默认 2500 */
  readyStableMs?: number
  /** 输出静默多久算就绪；默认 1200 */
  readyQuietMs?: number
  /** 没有 ready 时是否允许「静默即就绪」；默认 false（不再由缺字段隐式表达） */
  allowSilentFallback?: boolean
  /** 等就绪的硬超时；默认 60000 */
  readyTimeoutMs?: number
  /** 【层4，仅粘贴兜底用】长粘贴被 TUI 折叠时的证据 */
  foldedEcho?: RegExp
  /** 等屏幕证据的窗口；默认 7000 */
  echoTimeoutMs?: number
  /** 【层2】提交后用 transcript 做接收确认的窗口；默认 30000，0 = 不做 */
  transcriptConfirmMs?: number
}

/**
 * 官方模型目录能力：「这个 CLI 怎么列出它自己支持的模型」。
 *
 * 命令形态与输出格式各家完全不同（逐行 / 空格对齐表格 / JSON / 帮助文本里的括号列表），
 * 所以整段解析都留在适配器里；通用层只负责在目标环境里执行、管超时与退出码、
 * 去重和报错，不认识任何一家的具体格式 —— 通用层出现「哪家 CLI」的分支就是设计走歪了。
 *
 * 省略 modelCatalog 的适配器 = 该 CLI 不支持自动获取，设置页只能手工维护清单。
 */
export interface ModelCatalogProfile {
  /**
   * 生成「列出可用模型」的完整 argv，首个元素通常是 bin 本身。
   * 只返回参数，不做引号处理 —— 落成命令行由通用层按当前环境（cmd.exe / bash）加引号。
   */
  args: (bin: string) => string[]
  /**
   * 把该命令的 stdout 解析成模型清单（id 供 --model 传参，label 供界面展示）。
   * 认不出任何模型就返回空数组，由通用层统一报「提取不到模型」；
   * 格式本身坏了（如 JSON 截断）可以直接抛错，通用层会转成可读中文错误，不会冒到界面上。
   */
  parse: (stdout: string) => CliDetectedModel[]
}

export interface CliAdapter {
  id: CliId
  label: string
  /** PATH 上可能命中多个，取第一个真实存在的 */
  candidates: string[]
  /**
   * 额外已知安装位置（qoder 的 PATH `qoder` 是 IDE 启动器，故用显式路径兜底）。
   * home 是目标环境的家目录（Windows 绝对路径或 WSL 的 UNC）；
   * WSL 探测不看这里 —— 发行版内没有 .cmd 这回事，只认 `command -v` 的原生命名。
   */
  knownExes: (home: string) => string[]
  /** 此 CLI 实际支持的权限模式，供设置页动态展示 */
  permissionOptions: CliPermissionOption[]
  /** 思考强度档位；省略 = 该 CLI 没有可用的强度参数（设置页隐藏） */
  effortOptions?: CliEffortOption[]
  /** 上下文长度输入说明；省略 = 该 CLI 没有上下文参数（设置页隐藏） */
  contextWindow?: CliContextWindowSpec
  /**
   * 生成启动命令（模型为空则省略模型参数，权限为空/无效则使用 default）。
   * extraPrompt 是应用要追加给 CLI 的系统提示（启动注入），各 CLI 自己挑参数与位置。
   * tuning 是思考强度与上下文长度，各 CLI 只拼自己支持的参数。
   */
  launchArgs: (bin: string, model: string, permissionMode?: string, extraPrompt?: string, tuning?: CliTuning) => string[]
  /** 本 CLI 用户级配置下，skills/自定义命令可写入的目录（相对目标环境家目录，结构两边一致） */
  skillTargets: (home: string) => SkillTarget[]
  /**
   * 托管 hooks 写进哪个文件、以什么形态。只有支持 hooks 的 CLI 才给 ——
   * 安装时只追加指向本应用脚本的那几条，卸载只摘这几条，用户自己的配置不动。
   * settings = 挂在用户 settings.json 的 `hooks` 字段里（codebuddy / qoder）；
   * hooks-json = 独立的 hooks.json，根底下就是 `hooks`（codex）；
   * named-hooks-json = hooks.json 的顶层是 hook 名，事件挂在名字下（agy）。
   * environments 收窄这套 hooks 在哪些环境里真能拿到东西：agy 实测在 Windows 上只执行命令、
   * 不把 payload 写进 stdin，挂上去只是每次调用前空跑一趟，那就不在 Windows 侧写。
   */
  hookConfig?: (home: string) => {
    path: string
    style: 'settings' | 'hooks-json' | 'named-hooks-json'
    environments?: ('windows' | 'wsl')[]
  }
  /** named-hooks-json 形态下，本应用那几条 hook 用的名字 */
  hookName?: string
  /**
   * 各家的 hook 事件集不同：这里声明「应用要的事件在本 CLI 里叫什么、什么形态」。
   * 没列出来的事件就是这一家不支持 —— 挂上去只会每次白白跑一趟上报。
   * 省略 = 全部同名同形态（qoder / codebuddy / codex）。
   */
  hookEventMap?: Partial<Record<ManagedHookEvent, HookBinding>>
  /**
   * hooks 需要功能开关才生效的 CLI（codex 要 `[features] codex_hooks = true`）。
   * 开关在 TOML 里，所以给的是文件与键路径；打开时记下原值，卸载时按原值还原。
   */
  hookFeature?: (home: string) => { path: string; section: string; key: string }
  /**
   * 有没有 permission_prompt / idle_prompt 这类 Notification 事件（待审批的另一路来源）。
   * 省略 = 有（codebuddy / qoder）；codex 没有这套事件，别为它白跑一趟 POST。
   */
  hookNotification?: boolean
  /**
   * hook 的裁决响应这个 CLI 认不认。
   * hookSpecificOutput = Claude 系那套 `hookSpecificOutput.permissionDecision`（qoder）；
   * plain = 顶层就是 `decision` 字段（agy）；
   * codebuddy = PreToolUse 用 `hookSpecificOutput.permissionDecision`，PermissionRequest 用
   * `hookSpecificOutput.decision.behavior` —— REPL 这类「工具里再调工具」的内层高危审批只走 PermissionRequest，
   * 少挂一边就会出现「开了自动同意，遇到 rm -rf 仍然弹确认」。
   * codex 的 PreToolUse 只实现了 deny（allow 属「解析但不支持」），pi 的 tool_call 只能 block ——
   * 这两家挂 PreToolUse 只用来上报，不回裁决。
   */
  hookSupportsDecision?: boolean
  hookDecisionFormat?: 'hookSpecificOutput' | 'plain' | 'codex' | 'codebuddy'
  /**
   * 本机哪几个工具是「停下来问用户选哪个」（AskUserQuestion 这类）。
   * 它不弹权限框、不上报 notification，CLI 只是停在选项上等你点；
   * 只能从 PreToolUse 的工具名认出来，认不出就会把它画成「正在执行工具」或干脆一个静态点。
   */
  hookQuestionTools?: string[]
  /**
   * 没有 settings hooks、只有扩展机制的 CLI（pi）走这里：把上报扩展脚本拼进启动参数。
   * 好处是不碰用户目录（扩展随命令行加载），关掉开关只是不再带这个参数。
   */
  hookExtensionArgs?: (script: string) => string[]
  /**
   * 启动握手：CLI 启动期对特定界面自动按键。
   * 返回要发送的按键，或 undefined 不处理。由终端在输出稳定后调用。
   */
  startupHandshake?: (visibleText: string) => string | undefined
  /** 自动投递契约（就绪判据、投递方式、确认窗口）。省略 = 不支持自动投递 */
  delivery?: DeliveryProfile

  /**
   * 用指定模型跑一次非交互最小测试的命令行（省略 = 设置页不提供测试按钮）。
   * 模型为空表示测 CLI 自己的默认模型；原则上不带权限参数，
   * 但 headless 下会因工具权限被自动拒绝而拿不到任何输出的 CLI（实测 agy / WSL 就是如此）可以带。
   */
  testArgs?: (bin: string, model: string, tuning?: CliTuning) => string[]
  /**
   * 一次性非交互执行参数：file 为相对工作目录的投递文件名（固定 'task.md'），lead 为 ASCII 引导语。
   * 只接收 bin / model / ref，不接收档案权限 —— 权限必须由适配器按最小能力固定写死。
   */
  oneShotArgs?: (bin: string, model: string, ref: PromptFileRef, tuning?: CliTuning) => string[]
  /**
   * 官方模型目录（自动列出该 CLI 可用模型）。省略 = 该 CLI 不支持自动获取。
   * 命令行与输出解析都由适配器声明，通用层只问「支持不支持」并统一处理超时/退出码/空结果。
   */
  modelCatalog?: ModelCatalogProfile
  /**
   * spawn 前要合并进子进程环境的额外变量（异步：端口这类要现探测的资源在这里取）。
   * 由终端统一合并，通用层不出现具体 CLI 的判断。
   */
  launchEnv?: () => Promise<Record<string, string>>

  /**
   * 预分配原生 session id 的参数片段，追加在 launchArgs 之后。
   * 没有这个能力（codex）就省略，改由文件系统观测反推。
   */
  sessionIdArgs?: (sessionId: string) => string[]
  /**
   * 恢复某个原生会话。各 CLI 的全局参数与子命令顺序不同（codex 要求全局 flag 排在
   * `resume` 之前），所以由适配器自己拼完整命令行。
   */
  resumeArgs?: (
    bin: string,
    model: string,
    permissionMode: string | undefined,
    sessionId: string,
    extraPrompt?: string,
    tuning?: CliTuning
  ) => string[]
  /**
   * 该 CLI 存放会话 transcript 的根目录。返回的永远是主进程 fs 能直接用的形态
   * （WSL 即 `\\wsl.localhost\<distro>\home\<user>\...`），POSIX 形态由使用点现转。
   */
  sessionRoot: (home: string) => string
  /**
   * 用原生 id 匹配 transcript 文件名。目录名对 cwd 的编码规则三家各不相同，
   * 所以一律「在 root 下递归找文件名」，不猜目录。
   */
  sessionFileMatch: (sessionId: string) => RegExp
  /** 从 sessionRoot 往下递归的最大层数（codex 按年月日分目录，需要更深） */
  sessionScanDepth?: number
  /**
   * 递归扫描会话目录时，是否允许进入某个子目录。
   * 默认全部允许；agy 这类在 brain/<id> 下存在庞大项目树的 CLI 可在此剪枝（只进 .system_generated 与 logs）。
   */
  shouldDescendDirectory?: (name: string, depth: number) => boolean
  /** 把一行已解析的 jsonl 记录归一化进 out；无关记录直接返回 */
  parseTranscript?: (line: Record<string, unknown>, out: ChatEntry[]) => void
  /** 从原生 transcript 的一行提取 token/cost 使用事件。 */
  parseUsage?: (line: Record<string, unknown>) => UsageSample | undefined
  /** 从文件前几行提取 cwd / 开始时间 / 标题 */
  readSessionHead?: (lines: string[]) => SessionHead
  /**
   * 按会话 id 给出 cwd 与标题。只有 transcript 里没有这些字段的 CLI 才需要 ——
   * agy 的正文落在 `brain/<id>/` 下，cwd 只在它自己的 sqlite 会话索引里。
   * 拿不到就返回空表，别用文件改动时间之类的猜。
   */
  readSessionIndex?: (home: string) => Map<string, SessionHead>
  /**
   * 该 CLI 每次会话都自动加载的用户级规则文件（md）。
   * 没有追加系统提示参数的 CLI 走它做启动注入（agy 加载的是 `~/.gemini/GEMINI.md`）：
   * 由注入器按起止标记整块写入，重复写不叠加、换会话就替换、卸载时整块摘掉。
   */
  rulesFile?: (home: string) => string
  /**
   * 自带更新子命令、又不通过 npm 分发的 CLI（qoder / agy）：升级就是跑 `<bin> update`。
   * probe 用来在每次升级前核对这个二进制的帮助里确实写着 update —— 版本换了能力可能没了，
   * 照着旧默认直接执行只会得到一个看不懂的失败。
   */
  nativeUpdate?: { args: string[]; probe: RegExp }
}
