import {
  CHILD_TIMEOUT_MAX_MINUTES,
  CHILD_TIMEOUT_MIN_MINUTES,
  DEFAULT_CHILD_TIMEOUT_MINUTES,
  DEFAULT_FLOW_NODE_TIMEOUT_MINUTES,
  DEFAULT_POLL_INTERVAL_MINUTES,
  FLOW_NODE_TIMEOUT_MAX_MINUTES,
  FLOW_NODE_TIMEOUT_MIN_MINUTES,
  DEFAULT_COMPUTER_CONFIG,
  DEFAULT_MEMORY_CONFIG,
  POLL_INTERVAL_MIN_MINUTES,
  POLL_INTERVAL_MAX_MINUTES,
  PANE_COLUMNS_MIN,
  PANE_COLUMNS_MAX,
  REVIEWER_HEIGHT_MIN,
  REVIEWER_HEIGHT_MAX,
  REVIEWER_WIDTH_MIN,
  REVIEWER_WIDTH_MAX,
  DOCK_WIDTH_MIN,
  DOCK_WIDTH_MAX,
  DOCK_WIDTH_DEFAULT,
  UI_ZOOM_MIN,
  UI_ZOOM_MAX,
  UI_ZOOM_DEFAULT,
  CONTEXT_WINDOW_MIN,
  CONTEXT_WINDOW_MAX,
  PALETTES
} from '../../shared/types'
import type {
  AppConfig,
  CliId,
  CliModelLists,
  CliTeam,
  CliTeamMember,
  CommandConfig,
  ComputerConfig,
  DockPanelKey,
  FlowConfig,
  FlowDocRef,
  FlowEdge,
  FlowNode,
  FlowNodeKind,
  InjectionConfig,
  LaunchConfig,
  MemoryConfig,
  MemoryFeedbackConfig,
  MemoryPromptConfig,
  MobileConfig,
  MobileTunnelConfig,
  NotificationConfig,
  NotifyLastTarget,
  NotifyRobotConfig,
  ReviewerLayout,
  ReviewerSizeMode,
  SkillPrompts,
  ThemePalette,
  UiConfig,
  WorkDirGroup
} from '../../shared/types'
import { DEFAULT_COMMANDS, DEFAULT_INJECTIONS } from '../../shared/skillPrompts'
import { normalizePromptRefList } from '../../shared/flow'

/** 可配置模型清单的 CLI 类型（也是 CliModelLists 的全部键） */
export const CLI_IDS: CliId[] = ['codex', 'qoder', 'qodercn', 'codebuddy', 'pi', 'agy']
const CLI_ID_SET = new Set<CliId>(CLI_IDS)

/** 单个 CLI 类型的模型清单上限，挡住粘贴整份目录之类的误操作 */
const MODELS_PER_CLI = 100
const MODEL_LENGTH = 120
/** 记忆提示词模板的单段长度上限：留空 = 内置正文，超限视为误粘贴 */
const MEMORY_PROMPT_MAX_CHARS = 20000

const EMPTY_MODELS: CliModelLists = { codex: [], qoder: [], qodercn: [], codebuddy: [], pi: [], agy: [] }

/** 每个 CLI 的工具审批缺省都允许放行 */
const HOOK_APPROVE_ALL: Record<CliId, boolean> = {
  codex: true,
  qoder: true,
  qodercn: true,
  codebuddy: true,
  pi: true,
  agy: true
}
const HOOK_APPROVE_NONE: Record<CliId, boolean> = {
  codex: false,
  qoder: false,
  qodercn: false,
  codebuddy: false,
  pi: false,
  agy: false
}

/**
 * 内置默认模型清单：命令行里真正认的 model id，不是面板上的显示名。
 * agy 取 `agy models` 里各系列的默认推理档（high）；codebuddy 取 `--model` 帮助里列的全量清单。
 * 只用来兜空 —— 用户那份非空时以用户清单为准，不会被默认覆盖回去。
 */
const DEFAULT_MODELS: CliModelLists = {
  codex: [],
  qoder: [],
  qodercn: [],
  pi: [],
  agy: [
    'gemini-3.8-flash-high',
    'gemini-3.7-flash-high',
    'gemini-3.6-flash-high',
    'gemini-3.1-pro-high'
  ],
  codebuddy: [
    'hy4-preview',
    'hy3',
    'hy3-x',
    'space-bunny',
    'deepseek-v4.1-flash',
    'glm-5.3',
    'glm-5.3-flash',
    'glm-5.2',
    'glm-5.1',
    'glm-5v-turbo',
    'minimax-m3',
    'minimax-m2.7',
    'kimi-k3-1',
    'kimi-k2.8-preview',
    'kimi-k2.7',
    'kimi-k2.6',
    'deepseek-v4-pro'
  ]
}

/** 品牌色默认值：取 PALETTES 的第一套（rose），避免字面量在两处各写一遍 */
const DEFAULT_PALETTE: ThemePalette = PALETTES[0].id

export const DEFAULT_CONFIG: AppConfig = {
  workDirs: [],
  workDirGroups: [],
  terminal: 'powershell',
  wslDistro: '',
  cliConfigs: [],
  cliModels: structuredClone(DEFAULT_MODELS),
  launch: {
    mainCliId: '',
    workDirs: [],
    workDir: '',
    designCliIds: [],
    codeWriterCliIds: [],
    codeReviewCliIds: []
  },
  commands: structuredClone(DEFAULT_COMMANDS),
  injections: structuredClone(DEFAULT_INJECTIONS),
  review: {
    childTimeoutMinutes: DEFAULT_CHILD_TIMEOUT_MINUTES,
    pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
    flowNodeTimeoutMinutes: DEFAULT_FLOW_NODE_TIMEOUT_MINUTES
  },
  theme: 'dark',
  palette: DEFAULT_PALETTE,
  ui: {
    reviewerLayout: 'pane',
    horizontalWidthMode: 'fixed',
    horizontalWidth: 480,
    verticalHeightMode: 'equal',
    verticalHeight: 320,
    paneColumns: 2,
    workbenchMode: 'tabs',
    // 1400x900 窗口下的观感：输出栏 36% 高、变更栏 42% 高
    outputDrawerHeight: 324,
    changesDrawerHeight: 378,
    dockWidth: DOCK_WIDTH_DEFAULT,
    dockPanel: null,
    dockExpandMode: 'inline',
    diffMode: 'unified',
    statusBarMode: 'always',
    // 缺省开：CLI 产出文档时自动展开输出抽屉并定位到它
    autoOpenOutput: true,
    // 缺省不最大化：浮窗默认停靠/底部抽屉，用户最大化过才记住
    floatMaximized: false,
    // 界面缩放缺省 100%：与 Chromium 原始大小一致
    zoom: UI_ZOOM_DEFAULT
  },
  notes: { panelMode: 'pinned', selectionCaptureEnabled: false, windowPinned: false },
  notifications: {
    cliIdle: true,
    taskStart: true,
    taskEnd: true,
    dingtalk: { enabled: false, appId: '', appSecret: '', target: '', targetType: 'group' },
    feishu: { enabled: false, appId: '', appSecret: '', target: '', targetType: 'group' }
  },
  preventSleep: true,
  // 缺省开：托管 hook 只往 CLI 用户配置里追加指向本应用脚本的条目，卸载按同一标记摘干净；
  // 每个 CLI 的工具审批缺省都自动同意（认不到裁决的那几家由运行时拦下）
  agentHooks: { enabled: true, autoApprove: HOOK_APPROVE_ALL },
  update: { autoDownload: false, lastDismissedVersion: '' },
  closeToTray: true,
  computer: structuredClone(DEFAULT_COMPUTER_CONFIG),
  memory: structuredClone(DEFAULT_MEMORY_CONFIG),
  // CLI 编排画布：默认一张都没有，用户在设置页新建
  flows: [],
  // CLI 团队：默认一个都没有，用户在设置页新建
  teams: [],
  // 手机端独立服务：默认开、固定端口、口令首次启动生成后落盘
  // 内网穿透缺省关：只有用户点了「安装」并在设置页勾选随应用启动才会自动跑
  mobile: { port: 8788, host: '', token: '', enabled: true, tunnel: { enabled: false } }
}

/** 保存前的结构校验；返回错误消息列表（空 = 通过） */
export function validateAppConfig(cfg: AppConfig): string[] {
  const errors: string[] = []
  // workDirs 可为空（启动时才强制选择），只查已有条目的合法性
  if (!Array.isArray(cfg.workDirs)) {
    errors.push('工作目录列表无效')
  } else {
    cfg.workDirs.forEach((d, i) => {
      if (!d || !d.trim()) errors.push(`第 ${i + 1} 个工作目录为空`)
    })
    const seen = new Set<string>()
    for (const d of cfg.workDirs) {
      const key = d.trim().toLowerCase()
      if (seen.has(key)) errors.push(`工作目录重复：${d}`)
      seen.add(key)
    }
  }
  // 分组只做展示：id / 名称不能空，目录必须都在 workDirs 里，同一个目录不能跨组重复
  if (!Array.isArray(cfg.workDirGroups)) {
    errors.push('工作目录分组无效')
  } else {
    const groupIds = new Set<string>()
    const groupNames = new Set<string>()
    const groupedDirs = new Set<string>()
    // 与 workDirs 去重同一口径：Windows 路径大小写不敏感；workDirs 本身非法时按空清单兜底
    const dirKey = (dir: string): string => dir.trim().toLowerCase()
    const workDirKeys = new Set((Array.isArray(cfg.workDirs) ? cfg.workDirs : []).map(dirKey))
    for (const [i, group] of cfg.workDirGroups.entries()) {
      const id = group?.id?.trim() ?? ''
      if (!id) errors.push(`工作目录分组第 ${i + 1} 项缺少 id`)
      else if (groupIds.has(id)) errors.push(`工作目录分组 id 重复：${id}`)
      if (id) groupIds.add(id)
      const name = group?.name?.trim() ?? ''
      if (!name) errors.push(`工作目录分组第 ${i + 1} 项缺少名称`)
      else {
        const nameKey = name.toLowerCase()
        if (groupNames.has(nameKey)) errors.push(`工作目录分组名称重复：${name}`)
        groupNames.add(nameKey)
      }
      if (!Array.isArray(group?.dirs)) {
        errors.push(`工作目录分组「${name || i + 1}」的目录列表无效`)
        continue
      }
      for (const dir of group.dirs) {
        const key = dirKey(dir)
        if (!workDirKeys.has(key)) errors.push(`工作目录分组「${name}」包含不在目录清单里的目录：${dir}`)
        if (groupedDirs.has(key)) errors.push(`工作目录重复出现在多个分组：${dir}`)
        groupedDirs.add(key)
      }
    }
  }
  // 启动页选中的项目：必须是已配置的工作目录，且不重复；一项都没选是允许的（此时不能启动）
  if (!Array.isArray(cfg.launch?.workDirs)) {
    errors.push('启动页选中的项目无效')
  } else {
    const seen = new Set<string>()
    for (const d of cfg.launch.workDirs) {
      if (!d || !d.trim()) errors.push('启动页选中的项目存在空条目')
      else if (!cfg.workDirs.includes(d)) errors.push(`启动页选中的项目不在工作目录列表里：${d}`)
      if (seen.has(d)) errors.push(`启动页重复选中项目：${d}`)
      seen.add(d)
    }
  }

  if (cfg.terminal !== 'powershell' && cfg.terminal !== 'wsl') {
    errors.push('终端必须是 powershell / wsl')
  }

  for (const cli of CLI_IDS) {
    const models = cfg.cliModels?.[cli]
    if (!Array.isArray(models)) {
      errors.push(`可用模型缺少 ${cli} 的清单`)
      continue
    }
    if (models.length > MODELS_PER_CLI) errors.push(`可用模型 ${cli} 超过 ${MODELS_PER_CLI} 条`)
    for (const model of models) {
      if (typeof model !== 'string' || !model.trim()) errors.push(`可用模型 ${cli} 存在空条目`)
      else if (model.length > MODEL_LENGTH) errors.push(`可用模型 ${cli} 的「${model.slice(0, 20)}…」超过 ${MODEL_LENGTH} 字符`)
    }
  }

  const ids = new Set<string>()
  for (const [i, item] of cfg.cliConfigs.entries()) {
    if (!item.id.trim()) errors.push(`CLI 设置第 ${i + 1} 项缺少 id`)
    if (ids.has(item.id)) errors.push(`CLI 设置 id 重复：${item.id}`)
    ids.add(item.id)
    if (!CLI_ID_SET.has(item.cli)) errors.push(`CLI 设置第 ${i + 1} 项类型无效`)
    if (!item.permissionMode?.trim()) errors.push(`CLI 设置第 ${i + 1} 项未选择运行权限`)
    if (item.reasoningEffort !== undefined) {
      if (typeof item.reasoningEffort !== 'string' || !item.reasoningEffort.trim()) {
        errors.push(`CLI 设置第 ${i + 1} 项的思考强度为空`)
      } else if (item.reasoningEffort.length > 32) {
        errors.push(`CLI 设置第 ${i + 1} 项的思考强度超过 32 字符`)
      }
    }
    if (item.contextWindow !== undefined) {
      if (!Number.isSafeInteger(item.contextWindow) ||
        item.contextWindow < CONTEXT_WINDOW_MIN ||
        item.contextWindow > CONTEXT_WINDOW_MAX) {
        errors.push(
          `CLI 设置第 ${i + 1} 项的上下文长度必须是 ${CONTEXT_WINDOW_MIN}~${CONTEXT_WINDOW_MAX} 之间的整数`
        )
      }
    }
  }

  const checkRefs = (refs: string[], label: string): void => {
    const seen = new Set<string>()
    for (const id of refs) {
      if (!ids.has(id)) errors.push(`${label}引用了不存在的 CLI 设置：${id}`)
      if (seen.has(id)) errors.push(`${label}重复选择了 CLI 设置：${id}`)
      seen.add(id)
    }
  }
  if (cfg.launch.mainCliId && !ids.has(cfg.launch.mainCliId)) errors.push('主 CLI 引用了不存在的 CLI 设置')
  checkRefs(cfg.launch.designCliIds, '方案校验')
  checkRefs(cfg.launch.codeWriterCliIds, '代码编写')
  checkRefs(cfg.launch.codeReviewCliIds, '代码检查')

  const commandIds = new Set<string>()
  const commandNames = new Set<string>()
  const builtinKinds = new Set<string>()
  for (const [i, command] of cfg.commands.entries()) {
    if (!command.id?.trim()) errors.push(`命令第 ${i + 1} 项缺少 id`)
    if (commandIds.has(command.id)) errors.push(`命令 id 重复：${command.id}`)
    commandIds.add(command.id)
    const name = command.name?.replace(/^\//, '').trim() ?? ''
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name)) {
      errors.push(`命令名无效：${command.name || '（空）'}；只能使用小写字母、数字和连字符`)
    }
    if (name.toLowerCase() === 'myclis-db') errors.push('myclis-db 是 Database 保留命令名')
    if (commandNames.has(name.toLowerCase())) errors.push(`命令名重复：${name}`)
    commandNames.add(name.toLowerCase())
    if (!command.builtinKind) {
      if (command.allowChildClis !== undefined && typeof command.allowChildClis !== 'boolean') {
        errors.push(`命令 ${name} 的自主调用开关无效`)
      }
      if (command.childCliIds !== undefined && !Array.isArray(command.childCliIds)) {
        errors.push(`命令 ${name} 的子 CLI 选择无效`)
      } else {
        checkRefs(command.childCliIds ?? [], `命令 ${name}`)
      }
    }
    if (typeof command.prompt !== 'string') errors.push(`命令 ${name} 的提示词必须是字符串`)
    else {
      if (command.prompt.length > 8000) errors.push(`命令 ${name} 的提示词过长（上限 8000 字符）`)
      const unknown = [...command.prompt.matchAll(/\{([^}]+)\}/g)]
        .map((m) => m[1])
        .filter((key) => key !== 'query')
      if (unknown.length > 0) errors.push(`命令 ${name} 使用了未知变量：${[...new Set(unknown)].join('、')}`)
      if (!command.builtinKind && !command.prompt.trim()) errors.push(`自定义命令 ${name} 的提示词不能为空`)
    }
    if (command.builtinKind) {
      if (builtinKinds.has(command.builtinKind)) errors.push(`内置命令重复：${command.builtinKind}`)
      builtinKinds.add(command.builtinKind)
    }
  }
  for (const kind of ['design', 'write', 'review']) {
    if (!builtinKinds.has(kind)) errors.push(`缺少内置命令：${kind}`)
  }

  const injectionIds = new Set<string>()
  const injectionKinds = new Set<string>()
  for (const [i, item] of cfg.injections.entries()) {
    if (!item.id?.trim()) errors.push(`默认注入第 ${i + 1} 项缺少 id`)
    if (injectionIds.has(item.id)) errors.push(`默认注入 id 重复：${item.id}`)
    injectionIds.add(item.id)
    if (item.builtinKind) {
      if (injectionKinds.has(item.builtinKind)) errors.push(`内置默认注入重复：${item.builtinKind}`)
      injectionKinds.add(item.builtinKind)
    }
    if (item.targetClis) {
      if (!Array.isArray(item.targetClis)) errors.push(`默认注入 ${item.id} 的 targetClis 需为数组`)
      else {
        for (const c of item.targetClis) {
          if (!CLI_ID_SET.has(c)) errors.push(`默认注入 ${item.id} 包含未知 CLI：${c}`)
        }
      }
    }
  }
  if (!injectionKinds.has('present')) errors.push('缺少内置默认注入：present')

  // AI 自主总结与评价是两个独立开关；旧配置缺 autoSummary 时按默认开启，不因此判为无效
  if (typeof cfg.memory?.feedback?.enabled !== 'boolean') {
    errors.push('AI 自主评价开关无效')
  }
  const feedbackAutoSummary = cfg.memory?.feedback?.autoSummary
  if (feedbackAutoSummary !== undefined && typeof feedbackAutoSummary !== 'boolean') {
    errors.push('AI 自主总结开关无效')
  }
  // 记忆提示词模板：留空表示用内置正文；超长上限挡住误粘贴整份文档
  const promptChecks: Array<[keyof MemoryPromptConfig, string]> = [
    ['write', '记忆写入引导'],
    ['autoSummary', 'AI 自主总结协议'],
    ['feedback', 'AI 自主评价协议']
  ]
  for (const [key, label] of promptChecks) {
    const value = cfg.memory?.prompts?.[key]
    if (value !== undefined && typeof value !== 'string') {
      errors.push(`${label}提示词无效`)
    } else if (typeof value === 'string' && value.length > MEMORY_PROMPT_MAX_CHARS) {
      errors.push(`${label}提示词不能超过 ${MEMORY_PROMPT_MAX_CHARS} 字`)
    }
  }

  const timeout = cfg.review?.childTimeoutMinutes
  if (
    !Number.isFinite(timeout) ||
    timeout < CHILD_TIMEOUT_MIN_MINUTES ||
    timeout > CHILD_TIMEOUT_MAX_MINUTES
  ) {
    errors.push(
      `子任务结果超时需在 ${CHILD_TIMEOUT_MIN_MINUTES} ~ ${CHILD_TIMEOUT_MAX_MINUTES} 分钟之间`
    )
  }

  const interval = cfg.review?.pollIntervalMinutes
  if (!Number.isInteger(interval) || interval < POLL_INTERVAL_MIN_MINUTES || interval > POLL_INTERVAL_MAX_MINUTES) {
    errors.push(`主 CLI 轮询间隔需为 ${POLL_INTERVAL_MIN_MINUTES} ~ ${POLL_INTERVAL_MAX_MINUTES} 分钟的整数`)
  }

  // 两种展示形式各自的固定尺寸；均分模式不看尺寸，越界值会被 mergeConfig 夹回区间，这里只挡住没夹住的
  // 窗格没有尺寸设置：最多两排、高度与宽度都均分铺满
  const cellSizes: [string, boolean, number, number, number][] = [
    ['横向每格宽度', cfg.ui?.horizontalWidthMode === 'fixed', cfg.ui?.horizontalWidth, REVIEWER_WIDTH_MIN, REVIEWER_WIDTH_MAX],
    ['纵向每格高度', cfg.ui?.verticalHeightMode === 'fixed', cfg.ui?.verticalHeight, REVIEWER_HEIGHT_MIN, REVIEWER_HEIGHT_MAX]
  ]
  for (const [label, fixed, value, min, max] of cellSizes) {
    if (!fixed) continue
    if (!Number.isFinite(value) || value < min || value > max) errors.push(`${label}需在 ${min} ~ ${max} px 之间`)
  }
  const columns = cfg.ui?.paneColumns
  if (!Number.isInteger(columns) || columns < PANE_COLUMNS_MIN || columns > PANE_COLUMNS_MAX) {
    errors.push(`窗格每行格数需为 ${PANE_COLUMNS_MIN} ~ ${PANE_COLUMNS_MAX} 的整数`)
  }
  // 抽屉高度来自渲染层拖拽，越界值会让抽屉顶掉整个终端区
  const drawers: [string, number][] = [
    ['输出抽屉高度', cfg.ui?.outputDrawerHeight],
    ['变更抽屉高度', cfg.ui?.changesDrawerHeight]
  ]
  for (const [label, value] of drawers) {
    if (!Number.isFinite(value) || value < 120 || value > 2000) errors.push(`${label}需在 120 ~ 2000 px 之间`)
  }
  if (!Number.isFinite(cfg.ui?.dockWidth) || (cfg.ui?.dockWidth ?? 0) < DOCK_WIDTH_MIN || (cfg.ui?.dockWidth ?? 0) > DOCK_WIDTH_MAX) {
    errors.push(`停靠面板宽度需在 ${DOCK_WIDTH_MIN} ~ ${DOCK_WIDTH_MAX} px 之间`)
  }
  if (
    cfg.ui?.dockPanel !== null &&
    cfg.ui?.dockPanel !== undefined &&
    cfg.ui?.dockPanel !== 'notes' &&
    cfg.ui?.dockPanel !== 'changes' &&
    cfg.ui?.dockPanel !== 'output' &&
    cfg.ui?.dockPanel !== 'explorer' &&
    cfg.ui?.dockPanel !== 'ssh' &&
    cfg.ui?.dockPanel !== 'database'
  ) {
    errors.push('停靠面板标识无效')
  }
  if (cfg.ui?.dockExpandMode !== undefined && cfg.ui?.dockExpandMode !== 'inline' && cfg.ui?.dockExpandMode !== 'drawer') {
    errors.push('终端侧边栏展开方式无效')
  }
  if (typeof cfg.ui?.autoOpenOutput !== 'boolean') errors.push('产出自动弹窗开关无效')
  if (typeof cfg.ui?.floatMaximized !== 'boolean') errors.push('浮窗最大化默认值无效')
  const zoom = cfg.ui?.zoom
  if (!Number.isInteger(zoom) || zoom < UI_ZOOM_MIN || zoom > UI_ZOOM_MAX) {
    errors.push(`界面缩放需为 ${UI_ZOOM_MIN} ~ ${UI_ZOOM_MAX} 的整数（%）`)
  }

  // 手机端服务：端口/开关类型要挡住；自定义域名带 scheme 或端口时由 normalizeMobile 清空，不在此重复拦
  const mobile = cfg.mobile
  if (!Number.isInteger(mobile?.port) || (mobile?.port ?? 0) < 1024 || (mobile?.port ?? 0) > 65535) {
    errors.push('手机端端口需在 1024 ~ 65535 之间')
  }
  if (typeof mobile?.host !== 'string') errors.push('手机端自定义域名无效')
  if (typeof mobile?.token !== 'string') errors.push('手机端访问口令无效')
  if (typeof mobile?.enabled !== 'boolean') errors.push('手机端服务开关无效')
  if (typeof mobile?.tunnel?.enabled !== 'boolean') errors.push('内网穿透自动运行开关无效')

  if (cfg.notes?.panelMode !== 'pinned' && cfg.notes?.panelMode !== 'blur') {
    errors.push('便签浮窗行为无效')
  }
  if (typeof cfg.notes?.selectionCaptureEnabled !== 'boolean') errors.push('全局便签收集开关无效')
  if (typeof cfg.update?.autoDownload !== 'boolean') errors.push('自动下载更新开关无效')
  if (typeof cfg.update?.lastDismissedVersion !== 'string') errors.push('已读版本号无效')
  if (typeof cfg.computer?.enabled !== 'boolean') errors.push('AI电脑控制启用开关无效')
  if (typeof cfg.computer?.failSafeCorner !== 'boolean') errors.push('急停角点保护开关无效')
  if (
    !Number.isFinite(cfg.computer?.actionDelayMs) ||
    cfg.computer.actionDelayMs < 0 ||
    cfg.computer.actionDelayMs > 5000
  ) {
    errors.push('动作安全延时需在 0 ~ 5000 毫秒之间')
  }
  return errors
}

/**
 * 抽屉高度：只接受合理区间内的有限数，缺省与越界都回落到默认值（旧配置没有这两个字段）
 */
function drawerHeight(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.round(Math.min(2000, Math.max(120, value)))
}

/** 子任务结果超时（分钟）：旧配置没有这个字段，缺省与越界都回落到默认值 */
function childTimeoutMinutes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CHILD_TIMEOUT_MINUTES
  return Math.round(Math.min(CHILD_TIMEOUT_MAX_MINUTES, Math.max(CHILD_TIMEOUT_MIN_MINUTES, value)))
}

/** 编排里需要 LLM 出力的节点（目前是总结节点）的耐心上限（分钟）；语义与子任务超时不同，单独一个区间 */
function flowNodeTimeoutMinutes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_FLOW_NODE_TIMEOUT_MINUTES
  return Math.round(Math.min(FLOW_NODE_TIMEOUT_MAX_MINUTES, Math.max(FLOW_NODE_TIMEOUT_MIN_MINUTES, value)))
}

/**
 * 可用模型清单：去空、去重、截断，四个 CLI 类型一个都不能少（旧配置里没有这个字段）。
 * 某一类一条都没存（新装 / 老配置 / 用户在设置页清空过）就补内置默认，
 * 让用户打开设置页就有候选可用；自己维护过的清单原样保留。
 */
function normalizeModelLists(raw: unknown): CliModelLists {
  const source = (raw ?? {}) as Record<string, unknown>
  const out = structuredClone(EMPTY_MODELS)
  for (const cli of CLI_IDS) {
    const saved = Array.isArray(source[cli]) ? source[cli] : []
    const list = saved.length > 0 ? saved : DEFAULT_MODELS[cli]
    const seen = new Set<string>()
    for (const item of list) {
      if (typeof item !== 'string') continue
      const model = item.trim().slice(0, MODEL_LENGTH)
      if (!model || seen.has(model)) continue
      if (out[cli].length >= MODELS_PER_CLI) break
      seen.add(model)
      out[cli].push(model)
    }
  }
  return out
}

/**
 * 托管 hooks：每个 CLI 一个工具审批开关。
 * 旧格式是全局的 `approvalPolicy: 'off' | 'allow'`，迁移时把它摊到每一家上；
 * 缺的键按默认补（新装 / 后来才支持的 CLI），非布尔值一律回落到默认。
 */
function normalizeAgentHooks(
  raw: (Partial<AppConfig['agentHooks']> & { approvalPolicy?: unknown }) | undefined
): AppConfig['agentHooks'] {
  const source = (raw ?? {}) as Record<string, unknown>
  const saved = source.autoApprove
  const record = saved && typeof saved === 'object' ? (saved as Record<string, unknown>) : undefined
  // 只写在总开关上的旧策略：off 就是全部不干预，其余（allow / 缺省）全部自动同意
  const base = structuredClone(source.approvalPolicy === 'off' ? HOOK_APPROVE_NONE : HOOK_APPROVE_ALL)
  for (const cli of CLI_IDS) {
    const value = record?.[cli]
    base[cli] = typeof value === 'boolean' ? value : base[cli]
  }
  return { enabled: source.enabled !== false, autoApprove: base }
}

/** 子 CLI 展示形式：旧配置里的 tile 就是现在的横向（horizontal） */
function normalizeReviewerLayout(value: unknown): ReviewerLayout {
  if (value === 'horizontal' || value === 'tile') return 'horizontal'
  if (value === 'vertical') return 'vertical'
  return 'pane'
}

/** 每格尺寸策略：只有显式的 equal 才是均分 */
function normalizeSizeMode(value: unknown): ReviewerSizeMode {
  return value === 'equal' ? 'equal' : 'fixed'
}

/** 固定尺寸（px）：非法与越界都夹回区间内（旧配置的 tileWidth 就是横向宽度） */
function normalizeCellSize(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.round(Math.min(max, Math.max(min, value)))
}

/** 窗格每行格数：非法与越界都夹回区间内 */
function normalizePaneColumns(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CONFIG.ui.paneColumns
  return Math.round(Math.min(PANE_COLUMNS_MAX, Math.max(PANE_COLUMNS_MIN, value)))
}

/** 停靠面板宽度：240 ~ 720，缺省或越界回落到默认 360 */
function normalizeDockWidth(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DOCK_WIDTH_DEFAULT
  return Math.round(Math.min(DOCK_WIDTH_MAX, Math.max(DOCK_WIDTH_MIN, value)))
}

/** 界面缩放（%）：缺省或不合法回落到 100，越界夹回区间（运行时换算也走这一套口径） */
export function normalizeUiZoom(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return UI_ZOOM_DEFAULT
  return Math.round(Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, value)))
}

/** 停靠面板展开项：只认白名单键 */
function normalizeDockPanel(value: unknown): DockPanelKey | null {
  if (
    value === 'notes' ||
    value === 'changes' ||
    value === 'output' ||
    value === 'explorer' ||
    value === 'ssh' ||
    value === 'database'
  ) {
    return value
  }
  return null
}

/** 品牌色归一化：只认白名单里的 id，非法/缺失/旧配置没有该字段一律回落到默认 rose */
function normalizePalette(value: unknown): ThemePalette {
  return PALETTES.some((p) => p.id === value) ? (value as ThemePalette) : DEFAULT_PALETTE
}

/** 界面配置：旧配置缺字段按默认值补，越界的尺寸夹回区间，不把坏值写回磁盘 */
function normalizeUi(raw: Partial<UiConfig> | undefined): UiConfig {
  // 旧字段（tileWidthMode / tileWidth）仍认一次：磁盘上的老配置带着它们
  const src: Partial<UiConfig> & { tileWidth?: unknown; tileWidthMode?: unknown } = raw ?? {}
  const legacyWidth = src.tileWidth
  const legacyWidthMode = src.tileWidthMode
  return {
    reviewerLayout: normalizeReviewerLayout(src.reviewerLayout),
    horizontalWidthMode: normalizeSizeMode(src.horizontalWidthMode ?? legacyWidthMode),
    horizontalWidth: normalizeCellSize(
      src.horizontalWidth ?? legacyWidth,
      DEFAULT_CONFIG.ui.horizontalWidth,
      REVIEWER_WIDTH_MIN,
      REVIEWER_WIDTH_MAX
    ),
    verticalHeightMode: normalizeSizeMode(src.verticalHeightMode),
    verticalHeight: normalizeCellSize(
      src.verticalHeight,
      DEFAULT_CONFIG.ui.verticalHeight,
      REVIEWER_HEIGHT_MIN,
      REVIEWER_HEIGHT_MAX
    ),
    paneColumns: normalizePaneColumns(src.paneColumns),
    // 执行页固定页卡模式：隐藏式卡片已从设置项移除，旧配置里存的 hover 一并归到 tabs
    workbenchMode: 'tabs',
    outputDrawerHeight: drawerHeight(src.outputDrawerHeight, DEFAULT_CONFIG.ui.outputDrawerHeight),
    changesDrawerHeight: drawerHeight(src.changesDrawerHeight, DEFAULT_CONFIG.ui.changesDrawerHeight),
    dockWidth: normalizeDockWidth(src.dockWidth),
    dockPanel: normalizeDockPanel(src.dockPanel),
    dockExpandMode: src.dockExpandMode === 'drawer' ? 'drawer' : 'inline',
    diffMode: src.diffMode === 'split' ? 'split' : 'unified',
    // 旧配置没有这个字段：缺省常驻（与改动前的行为一致）
    statusBarMode: src.statusBarMode === 'hidden' || src.statusBarMode === 'hover' ? src.statusBarMode : 'always',
    // 旧配置没有这个字段：缺省自动弹出输出抽屉
    autoOpenOutput: src.autoOpenOutput !== false,
    // 旧配置没有这个字段：缺省浮窗不最大化，与改动前一致
    floatMaximized: src.floatMaximized === true,
    // 旧配置没有这个字段：缺省 100%（改动前固定 110%，此处按需求调回原始大小）
    zoom: normalizeUiZoom(src.zoom)
  }
}

/** 手机端服务配置归一化：端口夹到合法区间，host 去掉非法字符，token 原样保留（不在这里生成） */
function normalizeMobile(raw: Partial<MobileConfig> | undefined): MobileConfig {
  const source = raw ?? {}
  const port = typeof source.port === 'number' && Number.isFinite(source.port)
    ? Math.round(Math.min(65535, Math.max(1024, source.port)))
    : DEFAULT_CONFIG.mobile.port
  // 自定义域名只作为链接文案：拒绝 scheme、端口、路径、空格与引号反斜杠百分号，避免拼出非法 URL
  let host = typeof source.host === 'string' ? source.host.trim() : ''
  if (/[/\\'"%:\s]/.test(host) || host.length > 253) host = ''
  // 旧配置没有 tunnel 段：缺省不自动运行，避免升级后静默把服务暴露到公网
  const tunnel = source.tunnel as Partial<MobileTunnelConfig> | undefined
  return {
    port,
    host,
    token: typeof source.token === 'string' ? source.token : '',
    enabled: source.enabled !== false,
    tunnel: { enabled: tunnel?.enabled === true }
  }
}

/** AI 电脑控制配置归一化 */
function normalizeComputer(raw: Partial<ComputerConfig> | undefined): ComputerConfig {
  const source = raw ?? {}
  const delay = typeof source.actionDelayMs === 'number' && Number.isFinite(source.actionDelayMs)
    ? Math.round(Math.min(5000, Math.max(0, source.actionDelayMs)))
    : DEFAULT_COMPUTER_CONFIG.actionDelayMs
  return {
    enabled: source.enabled !== false,
    failSafeCorner: source.failSafeCorner !== false,
    emergencyHotkey: typeof source.emergencyHotkey === 'string' && source.emergencyHotkey.trim()
      ? source.emergencyHotkey.trim()
      : DEFAULT_COMPUTER_CONFIG.emergencyHotkey,
    actionDelayMs: delay,
    useClipboardForText: source.useClipboardForText !== false,
    autoForegroundWindow: source.autoForegroundWindow !== false
  }
}

/** 最近收到的会话归一：id/type 不合法或 at 非有限数字时整条丢弃 */
function normalizeLastTarget(raw: unknown): NotifyLastTarget | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const source = raw as Partial<NotifyLastTarget>
  const id = typeof source.id === 'string' ? source.id.trim() : ''
  if (!id) return undefined
  if (source.type !== 'group' && source.type !== 'user') return undefined
  if (typeof source.at !== 'number' || !Number.isFinite(source.at)) return undefined
  const title = typeof source.title === 'string' ? source.title.trim() : ''
  return {
    id,
    type: source.type,
    title: title || undefined,
    at: source.at
  }
}

/** 单个机器人凭证与接收目标归一化；缺字段一律回落默认值 */
function normalizeRobot(raw: unknown): NotifyRobotConfig {
  const source = typeof raw === 'object' && raw !== null ? (raw as Partial<NotifyRobotConfig>) : {}
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  return {
    enabled: source.enabled === true,
    appId: text(source.appId),
    appSecret: text(source.appSecret),
    target: text(source.target),
    targetType: source.targetType === 'user' ? 'user' : 'group',
    lastTarget: normalizeLastTarget(source.lastTarget)
  }
}

/** 通知配置归一：读取配置与保存前共用，防止磁盘旧值或畸形 IPC 载荷落盘 */
export function normalizeNotifications(raw: unknown): NotificationConfig {
  const source = typeof raw === 'object' && raw !== null ? (raw as Partial<NotificationConfig>) : {}
  return {
    cliIdle: source.cliIdle !== false,
    taskStart: source.taskStart !== false,
    taskEnd: source.taskEnd !== false,
    dingtalk: normalizeRobot(source.dingtalk),
    feishu: normalizeRobot(source.feishu)
  }
}

function normalizeMemory(raw?: unknown): MemoryConfig {
  const source = typeof raw === 'object' && raw !== null ? (raw as Partial<MemoryConfig>) : {}
  const feedback =
    typeof source.feedback === 'object' && source.feedback !== null
      ? (source.feedback as Partial<MemoryFeedbackConfig>)
      : {}
  const prompts =
    typeof source.prompts === 'object' && source.prompts !== null
      ? (source.prompts as Partial<MemoryPromptConfig>)
      : {}
  // 注入正文按用户输入的原始排版保存，渲染注入时再压成单行（保留换行便于编辑）
  const cleanPrompt = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  return {
    enabled: source.enabled === true,
    globalDir: typeof source.globalDir === 'string' ? source.globalDir.trim() : '',
    projectRootDir: typeof source.projectRootDir === 'string' ? source.projectRootDir.trim() : '',
    feedback: {
      enabled: feedback.enabled === true,
      // 旧配置没有这一项：默认开启，避免升级后所有会话都停在待总结
      autoSummary: feedback.autoSummary !== false
    },
    prompts: {
      write: cleanPrompt(prompts.write),
      autoSummary: cleanPrompt(prompts.autoSummary),
      feedback: cleanPrompt(prompts.feedback)
    }
  }
}

/**
 * 与默认值合并；只接受当前统一 CLI 配置契约，不兼容旧字段。
 * 唯一的例外：launch.codeWriterCliId 这个标量刚改成数组，磁盘上的旧配置还带着它，
 * 静默清空会让 /myclis-code 下次保存时被注入器一并删掉，所以要认它一次。
 */
type LegacyConfig = Partial<AppConfig> & { skillPrompts?: Partial<SkillPrompts> }

/** 逐文档引用的结构归一化；旧版存节点 id 的字符串引用单独返回给 CLI 节点做兼容展开 */
function normalizeReferences(value: unknown): { references: FlowDocRef[]; legacyRefs: string[] } {
  const references: FlowDocRef[] = []
  const legacyRefs: string[] = []
  for (const rawRef of Array.isArray(value) ? value : []) {
    if (typeof rawRef === 'string') {
      if (rawRef.trim()) legacyRefs.push(rawRef.trim())
      continue
    }
    if (!rawRef || typeof rawRef !== 'object') continue
    const ref = rawRef as Partial<FlowDocRef>
    if (typeof ref.nodeId === 'string' && ref.nodeId.trim() && typeof ref.targetId === 'string' && ref.targetId.trim()) {
      references.push({ nodeId: ref.nodeId.trim(), targetId: ref.targetId.trim() })
    }
  }
  return { references, legacyRefs }
}

/**
 * CLI 编排配置的容错归一化：坏节点 / 坏连线直接丢弃，避免一张烂图让整个配置读不出来。
 * 这里只做结构校验，图语义（有环、可达性等）交给 shared/flow.ts 的 validateFlow。
 */
function normalizeFlows(value: unknown): FlowConfig[] {
  if (!Array.isArray(value)) return []
  const kinds = new Set<FlowNodeKind>(['start', 'cli', 'judge', 'confirm', 'summary', 'end'])
  const flows: FlowConfig[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Partial<FlowConfig>
    if (typeof raw.id !== 'string' || !raw.id.trim()) continue
    const nodes: FlowNode[] = []
    const nodeIds = new Set<string>()
    // 旧版 references 存的是节点 id；等所有节点就绪后按目标展开成逐文档引用
    const legacyRefsByNode = new Map<string, string[]>()
    for (const entry of Array.isArray(raw.nodes) ? raw.nodes : []) {
      if (!entry || typeof entry !== 'object') continue
      const node = entry as Partial<FlowNode>
      if (typeof node.id !== 'string' || !node.id.trim() || nodeIds.has(node.id)) continue
      if (!kinds.has(node.kind as FlowNodeKind)) continue
      const kind = node.kind as FlowNodeKind
      const normalized: FlowNode = {
        id: node.id,
        kind,
        title: typeof node.title === 'string' ? node.title : '',
        x: typeof node.x === 'number' && Number.isFinite(node.x) ? node.x : 0,
        y: typeof node.y === 'number' && Number.isFinite(node.y) ? node.y : 0
      }
      if (kind === 'cli') {
        const targets = (Array.isArray(node.cli?.targets) ? node.cli!.targets : [])
          .filter((target) => target && typeof target.id === 'string' && typeof target.profileId === 'string')
          .map((target) => {
            const outputFile = typeof target.outputFile === 'string' ? target.outputFile.trim() : ''
            const promptRefs = normalizePromptRefList(target.promptRefs)
            const contextWindow = typeof target.contextWindow === 'number' &&
              Number.isSafeInteger(target.contextWindow) &&
              target.contextWindow >= CONTEXT_WINDOW_MIN &&
              target.contextWindow <= CONTEXT_WINDOW_MAX
              ? target.contextWindow
              : undefined
            return {
              id: target.id,
              profileId: target.profileId,
              prompt: typeof target.prompt === 'string' ? target.prompt : '',
              ...(outputFile ? { outputFile } : {}),
              ...(promptRefs.length > 0 ? { promptRefs } : {}),
              ...(contextWindow !== undefined ? { contextWindow } : {})
            }
          })
        const { references, legacyRefs } = normalizeReferences(node.cli?.references)
        normalized.cli = {
          targets,
          readOnly: node.cli?.readOnly === true,
          ...(references.length > 0 ? { references } : {})
        }
        if (legacyRefs.length > 0) legacyRefsByNode.set(normalized.id, legacyRefs)
      }
      if (kind === 'judge') {
        const { references } = normalizeReferences(node.judge?.references)
        const promptRefs = normalizePromptRefList(node.judge?.promptRefs)
        const maxRuns = typeof node.judge?.maxRuns === 'number' && Number.isFinite(node.judge.maxRuns)
          ? Math.min(50, Math.max(1, Math.floor(node.judge.maxRuns)))
          : undefined
        normalized.judge = {
          profileId: typeof node.judge?.profileId === 'string' ? node.judge.profileId : '',
          prompt: typeof node.judge?.prompt === 'string' ? node.judge.prompt : '',
          ...(promptRefs.length > 0 ? { promptRefs } : {}),
          ...(references.length > 0 ? { references } : {}),
          ...(maxRuns !== undefined ? { maxRuns } : {})
        }
      }
      if (kind === 'confirm') normalized.confirm = { question: typeof node.confirm?.question === 'string' ? node.confirm.question : '' }
      if (kind === 'summary') normalized.summary = { prompt: typeof node.summary?.prompt === 'string' ? node.summary.prompt : '' }
      nodes.push(normalized)
      nodeIds.add(node.id)
    }
    // 旧版按节点引用 → 展开为该节点每个执行目标一份文档引用
    for (const [ownerId, refNodeIds] of legacyRefsByNode) {
      const owner = nodes.find((item) => item.id === ownerId)
      if (!owner?.cli) continue
      const refs = owner.cli.references ?? []
      for (const refNodeId of refNodeIds) {
        const refNode = nodes.find((item) => item.id === refNodeId)
        for (const target of refNode?.cli?.targets ?? []) {
          if (!refs.some((ref) => ref.nodeId === refNodeId && ref.targetId === target.id)) {
            refs.push({ nodeId: refNodeId, targetId: target.id })
          }
        }
      }
      if (refs.length > 0) owner.cli.references = refs
    }
    // 清掉悬空/重复引用：节点或执行目标已不存在时引用没有任何意义，留着只会永久拦住保存
    for (const node of nodes) {
      const refs = node.cli?.references ?? node.judge?.references
      if (!refs) continue
      const seen = new Set<string>()
      const next = refs.filter((ref) => {
        const refNode = nodes.find((item) => item.id === ref.nodeId)
        if (!(refNode?.cli?.targets ?? []).some((target) => target.id === ref.targetId)) return false
        const key = ref.nodeId + '#' + ref.targetId
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      if (node.cli) {
        if (next.length > 0) node.cli.references = next
        else delete node.cli.references
      } else if (node.judge) {
        if (next.length > 0) node.judge.references = next
        else delete node.judge.references
      }
    }
    const edges: FlowEdge[] = []
    for (const entry of Array.isArray(raw.edges) ? raw.edges : []) {
      if (!entry || typeof entry !== 'object') continue
      const edge = entry as Partial<FlowEdge>
      if (typeof edge.id !== 'string' || !edge.id.trim()) continue
      if (typeof edge.from !== 'string' || typeof edge.to !== 'string') continue
      if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) continue
      edges.push({
        id: edge.id,
        from: edge.from,
        to: edge.to,
        rank: typeof edge.rank === 'number' && Number.isFinite(edge.rank) ? edge.rank : 0,
        ...(edge.branch === 'pass' || edge.branch === 'fail' ? { branch: edge.branch } : {})
      })
    }
    flows.push({
      id: raw.id,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : '未命名编排',
      nodes,
      edges,
      updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now()
    })
  }
  return flows
}

/**
 * CLI 团队配置的容错归一化：坏成员直接丢弃，保证一份坏团队不阻塞整个配置读取。
 * profile 是否仍存在交给启动前校验（与编排一致），否则删档案时连配置都保存不了。
 */
function normalizeTeams(value: unknown): CliTeam[] {
  if (!Array.isArray(value)) return []
  const teams: CliTeam[] = []
  const teamIds = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Partial<CliTeam>
    if (typeof raw.id !== 'string' || !raw.id.trim() || teamIds.has(raw.id)) continue
    const members: CliTeamMember[] = []
    const memberIds = new Set<string>()
    for (const entry of Array.isArray(raw.members) ? raw.members : []) {
      if (!entry || typeof entry !== 'object') continue
      const member = entry as Partial<CliTeamMember>
      if (typeof member.id !== 'string' || !member.id.trim() || memberIds.has(member.id)) continue
      memberIds.add(member.id)
      members.push({
        id: member.id,
        profileId: typeof member.profileId === 'string' ? member.profileId : '',
        specialties: typeof member.specialties === 'string' ? member.specialties : ''
      })
    }
    teamIds.add(raw.id)
    teams.push({
      id: raw.id,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : '未命名团队',
      mainProfileId: typeof raw.mainProfileId === 'string' ? raw.mainProfileId : '',
      prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
      members,
      updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now()
    })
  }
  return teams
}

/**
 * 分组的容错归一化：坏分组直接丢弃，指向已删除目录的条目一并摘掉。
 * 老配置没有这个字段，统一补成空数组（= 全部目录按未分组展示）。
 */
function normalizeWorkDirGroups(value: unknown, workDirs: string[]): WorkDirGroup[] {
  if (!Array.isArray(value)) return []
  // 小写 key -> workDirs 里的规范写法：分组里的成员统一落回清单中的原路径
  const canonical = new Map(workDirs.map((dir) => [dir.trim().toLowerCase(), dir.trim()]))
  const ids = new Set<string>()
  const usedDirs = new Set<string>()
  const groups: WorkDirGroup[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Partial<WorkDirGroup>
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (!id || !name || ids.has(id)) continue
    const dirs: string[] = []
    for (const dir of Array.isArray(raw.dirs) ? raw.dirs : []) {
      if (typeof dir !== 'string') continue
      const key = dir.trim().toLowerCase()
      const canonicalDir = canonical.get(key)
      if (!canonicalDir || usedDirs.has(key)) continue
      usedDirs.add(key)
      dirs.push(canonicalDir)
    }
    ids.add(id)
    groups.push({ id, name, dirs })
  }
  return groups
}

export function mergeConfig(raw: LegacyConfig | null): AppConfig {
  if (!raw) return structuredClone(DEFAULT_CONFIG)
  const cliConfigs = (Array.isArray(raw.cliConfigs) ? raw.cliConfigs : []).map((item) => ({
    ...item,
    alias: typeof item.alias === 'string' ? item.alias : '',
    model: item.model ?? '',
    permissionMode: item.permissionMode || 'default',
    reasoningEffort: typeof item.reasoningEffort === 'string' && item.reasoningEffort.trim()
      ? item.reasoningEffort.trim()
      : undefined,
    contextWindow: typeof item.contextWindow === 'number' &&
      Number.isSafeInteger(item.contextWindow) &&
      item.contextWindow >= CONTEXT_WINDOW_MIN &&
      item.contextWindow <= CONTEXT_WINDOW_MAX
      ? item.contextWindow
      : undefined
  }))
  const validIds = new Set(cliConfigs.map((x) => x.id))
  const workDirs = Array.isArray(raw.workDirs) ? raw.workDirs : []
  const workDirGroups = normalizeWorkDirGroups(raw.workDirGroups, workDirs)
  const source = raw.launch ?? DEFAULT_CONFIG.launch
  const designCliIds = Array.isArray(source.designCliIds) ? source.designCliIds : []
  const codeReviewCliIds = Array.isArray(source.codeReviewCliIds) ? source.codeReviewCliIds : []
  const legacyWriter = (source as Partial<LaunchConfig & { codeWriterCliId?: unknown }>).codeWriterCliId
  const codeWriterCliIds = Array.isArray(source.codeWriterCliIds)
    ? source.codeWriterCliIds
    : typeof legacyWriter === 'string' && validIds.has(legacyWriter)
      ? [legacyWriter]
      : []
  // 上次选中的项目被删掉后就没有意义了：清掉，启动页回到「未选择」状态（启动按钮禁用）
  const savedWorkDir = typeof source.workDir === 'string' ? source.workDir : ''
  const savedWorkDirs = Array.isArray(source.workDirs) ? source.workDirs : []
  // 旧配置只存了单个 workDir：把它迁成「只选了这一个项目」
  const launchWorkDirs = [
    ...new Set(savedWorkDirs.filter((d): d is string => typeof d === 'string' && workDirs.includes(d)))
  ]
  const mergedWorkDirs = launchWorkDirs.length > 0
    ? launchWorkDirs
    : workDirs.includes(savedWorkDir) ? [savedWorkDir] : []
  const launch: LaunchConfig = {
    mainCliId: validIds.has(source.mainCliId ?? '') ? source.mainCliId! : (cliConfigs[0]?.id ?? ''),
    workDirs: mergedWorkDirs,
    workDir: mergedWorkDirs[0] ?? '',
    designCliIds: designCliIds.filter((id) => validIds.has(id)),
    codeWriterCliIds: [...new Set(codeWriterCliIds)].filter((id) => validIds.has(id)),
    codeReviewCliIds: codeReviewCliIds.filter((id) => validIds.has(id))
  }
  const flows = normalizeFlows(raw.flows)
  const teams = normalizeTeams(raw.teams)
  // 上次选中的编排 / 团队被删掉后清空；两者可以共存，由 lastMode 决定启动页回填哪个
  const lastFlowId = typeof source.lastFlowId === 'string' &&
    flows.some((flow) => flow.id === source.lastFlowId)
    ? source.lastFlowId
    : undefined
  const lastTeamId = typeof source.lastTeamId === 'string' &&
    teams.some((team) => team.id === source.lastTeamId)
    ? source.lastTeamId
    : undefined
  // 旧配置没有 lastMode：按原逻辑推断（有编排选编排，否则有团队选团队）
  const savedMode = source.lastMode === 'normal' || source.lastMode === 'flow' || source.lastMode === 'team'
    ? source.lastMode
    : lastFlowId ? 'flow' : lastTeamId ? 'team' : 'normal'
  // 选中的编排 / 团队已被删掉时，回落到仍可用的模式，避免启动页停在不可用的选项上
  const lastMode: NonNullable<LaunchConfig['lastMode']> = savedMode === 'flow' && !lastFlowId
    ? (lastTeamId ? 'team' : 'normal')
    : savedMode === 'team' && !lastTeamId
      ? (lastFlowId ? 'flow' : 'normal')
      : savedMode
  launch.lastMode = lastMode
  if (lastFlowId) launch.lastFlowId = lastFlowId
  if (lastTeamId) launch.lastTeamId = lastTeamId
  const legacyPrompts = raw.skillPrompts ?? {}
  const incoming = Array.isArray(raw.commands) ? raw.commands : []
  const commands: CommandConfig[] = []
  for (const builtin of DEFAULT_COMMANDS) {
    const saved = incoming.find((item) => item?.builtinKind === builtin.builtinKind || item?.id === builtin.id)
    // 旧配置只存过 design/write/review 三类正文，后来的内置命令没有可迁移的历史
    const legacyKey = builtin.builtinKind === 'design' || builtin.builtinKind === 'write' || builtin.builtinKind === 'review'
      ? builtin.builtinKind
      : undefined
    const legacy = legacyKey ? legacyPrompts[legacyKey] : undefined
    commands.push({
      ...builtin,
      ...saved,
      id: builtin.id,
      builtinKind: builtin.builtinKind,
      name: String(saved?.name || builtin.name).replace(/^\//, '').trim(),
      prompt: String(saved?.prompt ?? legacy ?? '').replace(/\{resultDir\}/g, '<本会话目录>/results'),
      enabled: typeof saved?.enabled === 'boolean' ? saved.enabled : true
    })
  }
  for (const item of incoming) {
    if (!item || item.builtinKind || DEFAULT_COMMANDS.some((builtin) => builtin.id === item.id)) continue
    commands.push({
      id: String(item.id || ''),
      name: String(item.name || '').replace(/^\//, '').trim(),
      enabled: item.enabled !== false,
      prompt: String(item.prompt || '').replace(/\{resultDir\}/g, '<本会话目录>/results'),
      allowChildClis: item.allowChildClis === true,
      childCliIds: [...new Set(Array.isArray(item.childCliIds) ? item.childCliIds : [])]
        .filter((id) => typeof id === 'string' && validIds.has(id))
    })
  }
  const incomingInjections = Array.isArray(raw.injections) ? raw.injections : []
  const injections: InjectionConfig[] = DEFAULT_INJECTIONS.map((builtin) => {
    const saved = incomingInjections.find((item) => {
      if (!item) return false
      if (item.builtinKind === builtin.builtinKind || item.id === builtin.id) return true
      if (builtin.builtinKind === 'rename' && (item.builtinKind === 'taskname' || item.id === 'builtin-taskname')) {
        return true
      }
      return false
    })
    const rawTargetClis = Array.isArray(saved?.targetClis)
      ? (saved!.targetClis.filter((id: unknown) => typeof id === 'string' && CLI_ID_SET.has(id as CliId)) as CliId[])
      : undefined
    const targetClis = rawTargetClis ?? builtin.targetClis
    return {
      ...builtin,
      name: String(saved?.name || builtin.name).trim(),
      description: String(saved?.description ?? builtin.description),
      enabled: typeof saved?.enabled === 'boolean' ? saved.enabled : builtin.enabled,
      ...(targetClis ? { targetClis } : {})
    }
  })
  return {
    workDirs,
    workDirGroups,
    // cmd / gitbash 已经不支持了：磁盘上留着这两个值的旧配置一律回落到 PowerShell
    terminal: raw.terminal === 'powershell' || raw.terminal === 'wsl' ? raw.terminal : DEFAULT_CONFIG.terminal,
    wslDistro: typeof raw.wslDistro === 'string' ? raw.wslDistro.trim() : '',
    cliConfigs,
    cliModels: normalizeModelLists(raw.cliModels),
    launch,
    commands,
    injections,
    review: {
      childTimeoutMinutes: childTimeoutMinutes(raw.review?.childTimeoutMinutes),
      pollIntervalMinutes: typeof raw.review?.pollIntervalMinutes === 'number' && Number.isFinite(raw.review.pollIntervalMinutes)
        ? Math.round(Math.min(POLL_INTERVAL_MAX_MINUTES, Math.max(POLL_INTERVAL_MIN_MINUTES, raw.review.pollIntervalMinutes)))
        : DEFAULT_POLL_INTERVAL_MINUTES,
      flowNodeTimeoutMinutes: flowNodeTimeoutMinutes(raw.review?.flowNodeTimeoutMinutes)
    },
    theme: raw.theme ?? DEFAULT_CONFIG.theme,
    palette: normalizePalette(raw.palette),
    ui: normalizeUi(raw.ui),
    notes: {
      panelMode: raw.notes?.panelMode === 'blur' ? 'blur' : 'pinned',
      // 全局划词（UIA 浮窗）已下线：入口只有设置页开关，这里一律归成 false，
      // 旧配置里存过 true 的也不再拉起监听进程。字段与校验保留，配置格式不变。
      selectionCaptureEnabled: false,
      windowPinned: raw.notes?.windowPinned === true
    },
    notifications: normalizeNotifications(raw.notifications),
    // 缺省 = 有任务在跑时不让系统睡
    preventSleep: raw.preventSleep !== false,
    agentHooks: normalizeAgentHooks(raw.agentHooks),
    update: {
      autoDownload: raw.update?.autoDownload === true,
      lastDismissedVersion: typeof raw.update?.lastDismissedVersion === 'string' ? raw.update.lastDismissedVersion : ''
    },
    // 缺省 = 隐藏到托盘（与旧行为一致）；显式 false 才直接退出
    closeToTray: raw.closeToTray !== false,
    computer: normalizeComputer(raw.computer),
    memory: normalizeMemory(raw.memory),
    flows,
    teams,
    // 顶层新增段必须显式补：漏了应用重启后 loadConfig 会把手机端端口/口令/域名整段丢掉
    mobile: normalizeMobile(raw.mobile)
  }
}
