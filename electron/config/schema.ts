import {
  CHILD_TIMEOUT_MAX_MINUTES,
  CHILD_TIMEOUT_MIN_MINUTES,
  DEFAULT_CHILD_TIMEOUT_MINUTES,
  DEFAULT_POLL_INTERVAL_MINUTES,
  DEFAULT_COMPUTER_CONFIG,
  POLL_INTERVAL_MIN_MINUTES,
  POLL_INTERVAL_MAX_MINUTES,
  PANE_COLUMNS_MIN,
  PANE_COLUMNS_MAX,
  REVIEWER_HEIGHT_MIN,
  REVIEWER_HEIGHT_MAX,
  REVIEWER_WIDTH_MIN,
  REVIEWER_WIDTH_MAX
} from '../../shared/types'
import type {
  AppConfig,
  CliId,
  CliModelLists,
  CommandConfig,
  ComputerConfig,
  InjectionConfig,
  LaunchConfig,
  ReviewerLayout,
  ReviewerSizeMode,
  SkillPrompts,
  UiConfig
} from '../../shared/types'
import { DEFAULT_COMMANDS, DEFAULT_INJECTIONS } from '../../shared/skillPrompts'

/** 可配置模型清单的 CLI 类型（也是 CliModelLists 的全部键） */
export const CLI_IDS: CliId[] = ['codex', 'qoder', 'codebuddy', 'pi', 'agy']
const CLI_ID_SET = new Set<CliId>(CLI_IDS)

/** 单个 CLI 类型的模型清单上限，挡住粘贴整份目录之类的误操作 */
const MODELS_PER_CLI = 100
const MODEL_LENGTH = 120

const EMPTY_MODELS: CliModelLists = { codex: [], qoder: [], codebuddy: [], pi: [], agy: [] }

/** 每个 CLI 的工具审批缺省都允许放行 */
const HOOK_APPROVE_ALL: Record<CliId, boolean> = { codex: true, qoder: true, codebuddy: true, pi: true, agy: true }
const HOOK_APPROVE_NONE: Record<CliId, boolean> = { codex: false, qoder: false, codebuddy: false, pi: false, agy: false }

/**
 * 内置默认模型清单：命令行里真正认的 model id，不是面板上的显示名。
 * agy 取 `agy models` 里各系列的默认推理档（high）；codebuddy 取 `--model` 帮助里列的全量清单。
 * 只用来兜空 —— 用户那份非空时以用户清单为准，不会被默认覆盖回去。
 */
const DEFAULT_MODELS: CliModelLists = {
  codex: [],
  qoder: [],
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

export const DEFAULT_CONFIG: AppConfig = {
  workDirs: [],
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
  review: { childTimeoutMinutes: DEFAULT_CHILD_TIMEOUT_MINUTES, pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES },
  theme: 'dark',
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
    diffMode: 'unified',
    statusBarMode: 'always',
    // 缺省开：CLI 产出文档时自动展开输出抽屉并定位到它
    autoOpenOutput: true
  },
  notes: { panelMode: 'pinned', selectionCaptureEnabled: false },
  notifications: { cliIdle: true },
  preventSleep: true,
  // 缺省开：托管 hook 只往 CLI 用户配置里追加指向本应用脚本的条目，卸载按同一标记摘干净；
  // 每个 CLI 的工具审批缺省都自动同意（认不到裁决的那几家由运行时拦下）
  agentHooks: { enabled: true, autoApprove: HOOK_APPROVE_ALL },
  update: { autoDownload: false, lastDismissedVersion: '' },
  closeToTray: true,
  computer: structuredClone(DEFAULT_COMPUTER_CONFIG)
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
  for (const kind of ['design', 'write', 'review', 'rename']) {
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
  }
  if (!injectionKinds.has('present')) errors.push('缺少内置默认注入：present')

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
  if (typeof cfg.ui?.autoOpenOutput !== 'boolean') errors.push('产出自动弹窗开关无效')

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
    diffMode: src.diffMode === 'split' ? 'split' : 'unified',
    // 旧配置没有这个字段：缺省常驻（与改动前的行为一致）
    statusBarMode: src.statusBarMode === 'hidden' || src.statusBarMode === 'hover' ? src.statusBarMode : 'always',
    // 旧配置没有这个字段：缺省自动弹出输出抽屉
    autoOpenOutput: src.autoOpenOutput !== false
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

/**
 * 与默认值合并；只接受当前统一 CLI 配置契约，不兼容旧字段。
 * 唯一的例外：launch.codeWriterCliId 这个标量刚改成数组，磁盘上的旧配置还带着它，
 * 静默清空会让 /myclis-code 下次保存时被注入器一并删掉，所以要认它一次。
 */
type LegacyConfig = Partial<AppConfig> & { skillPrompts?: Partial<SkillPrompts> }

export function mergeConfig(raw: LegacyConfig | null): AppConfig {
  if (!raw) return structuredClone(DEFAULT_CONFIG)
  const cliConfigs = (Array.isArray(raw.cliConfigs) ? raw.cliConfigs : []).map((item) => ({
    ...item,
    alias: typeof item.alias === 'string' ? item.alias : '',
    model: item.model ?? '',
    permissionMode: item.permissionMode || 'default'
  }))
  const validIds = new Set(cliConfigs.map((x) => x.id))
  const workDirs = Array.isArray(raw.workDirs) ? raw.workDirs : []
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
    const saved = incomingInjections.find(
      (item) => item?.builtinKind === builtin.builtinKind || item?.id === builtin.id
    )
    return {
      ...builtin,
      name: String(saved?.name || builtin.name).trim(),
      description: String(saved?.description ?? builtin.description),
      enabled: typeof saved?.enabled === 'boolean' ? saved.enabled : true
    }
  })
  return {
    workDirs,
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
        : DEFAULT_POLL_INTERVAL_MINUTES
    },
    theme: raw.theme ?? DEFAULT_CONFIG.theme,
    ui: normalizeUi(raw.ui),
    notes: {
      panelMode: raw.notes?.panelMode === 'blur' ? 'blur' : 'pinned',
      // 全局划词（UIA 浮窗）已下线：入口只有设置页开关，这里一律归成 false，
      // 旧配置里存过 true 的也不再拉起监听进程。字段与校验保留，配置格式不变。
      selectionCaptureEnabled: false
    },
    notifications: {
      ...DEFAULT_CONFIG.notifications,
      ...(raw.notifications ?? {}),
      cliIdle: raw.notifications?.cliIdle !== false
    },
    // 缺省 = 有任务在跑时不让系统睡
    preventSleep: raw.preventSleep !== false,
    agentHooks: normalizeAgentHooks(raw.agentHooks),
    update: {
      autoDownload: raw.update?.autoDownload === true,
      lastDismissedVersion: typeof raw.update?.lastDismissedVersion === 'string' ? raw.update.lastDismissedVersion : ''
    },
    // 缺省 = 隐藏到托盘（与旧行为一致）；显式 false 才直接退出
    closeToTray: raw.closeToTray !== false,
    computer: normalizeComputer(raw.computer)
  }
}
