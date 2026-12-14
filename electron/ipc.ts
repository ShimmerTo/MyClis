import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, shell } from 'electron'
import type { WebContents } from 'electron'
import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { stat } from 'fs/promises'
import { tmpdir } from 'os'
import { join, dirname, resolve, isAbsolute, relative, sep } from 'path'
import { CH, DEFAULT_NOTES_DIR, normalizeSessionName, TITLEBAR_OVERLAY_HEIGHT, WIN_DIALECT, WSL_DIALECT, WSL_HOST_DIALECT } from '../shared/types'
import type {
  AppConfig,
  CliDetectRequest,
  CliId,
  CliStatus,
  DiscoverReq,
  ExternalEditorId,
  FlowControlAction,
  FlowRunState,
  GitActResult,
  GitChangeAction,
  GitLogQuery,
  GitResetMode,
  GitResolveSide,
  MobileConfig,
  MobileTunnelState,
  NoteKind,
  NoteRemarkLink,
  NoteStatus,
  NoteWindowDraftPayload,
  NotifyRobotKind,
  OutputBundle,
  ScheduledTask,
  SessionStartPayload,
  SessionSummary,
  SkillDialect,
  TermMenuAction,
  TerminalInfo,
  TerminalKind,
  TerminalPhase,
  TranscriptReq,
  WslStatus
} from '../shared/types'
import { permissionLabelOf, profileLabel } from '../shared/profile'
import { buildChildControlInjection, buildFlowBubbleProtocol, buildFlowInjection, buildMemoryAutoSummaryInjection, buildMemoryFeedbackInjection, buildMemoryInjection, buildMemoryOptimizePrompt, buildMemorySummarizePrompt, buildMemoryWriteInjection, buildPresentInjection, buildRenameInjection, buildTeamInjection, memoryInjectionEnabled } from '../shared/skillPrompts'
import { validateFlow } from '../shared/flow'
import { validateTeam } from '../shared/team'
import { NOTIFY_KINDS } from '../shared/notify'
import { flowTaskName } from '../shared/sessionTitle'
import { loadConfig, saveConfig } from './config/store'
import { refreshUiZoom } from './uiZoom'
import { cancelDataDirectoryMigration, dataDirectoryErrorMessage, getDataDirectory, prepareDataDirectoryMigration } from './config/dataDirectory'
import { DEFAULT_CONFIG, normalizeNotifications, validateAppConfig } from './config/schema'
import { UpdateManager } from './update/manager'
import { detectAll, getCliBin, invalidateCliResolved } from './cli/detect'
import { applyLatest, attachLatest, installWslNode, manageCli } from './cli/management'
import { detectCliModels, testCliModel } from './cli/models'
import { buildLaunch, tuningOf } from './cli/launch'
import { allEnvs, bridgeClientOf, cachedFsHomes, canonWorkDir, envForShell, envKey, envLabelOf, hookEnvs, invalidateWslEnv, probeBridgeFromWsl, windowsEnv, type CliEnv } from './cli/env'
import { getAdapter } from './cli/registry'
import { TerminalManager } from './pty/terminals'
import { clearHookScripts, installManagedHooks, piExtensionPath, uninstallManagedHooks, writeEndpoint } from './hooks/managed'
import { decideApproval, isQuestionToolEvent, parseHookReport } from './hooks/report'
import { openNativeTerminal } from './pty/external'
import { wslStatus } from './pty/shells'
import { releaseWake, setAwake } from './wake'
import { LATEST_TTL, readCache, readLatest, writeCache, writeLatest } from './cli/cache'

import { toShellLine, warnOnce } from './util'
import { startBridge, bridgePort } from './bridge/server'
import type { BridgeHandlers } from './bridge/server'
import { writeBridgeInfo } from './bridge/info'
import { mobileInfo, mobileStatus, notifyMobile, startMobile, stopMobile } from './bridge/mobileServer'
import type { MobileHandlers } from './bridge/mobileServer'
import { configureNotify, disposeNotify, notifyStatus, notifyTask, setNotifyListener, testNotify } from './notify/robots'
import type { TaskNotifyInfo } from './notify/robots'
import {
  disposeTunnel,
  installTunnel,
  markTunnelError,
  resolveTunnelTool,
  setTunnelListener,
  startTunnel,
  stopTunnel,
  tunnelInstalled,
  tunnelRunning,
  tunnelState
} from './bridge/tunnel'
import {
  disposeHud,
  executeAction,
  getWindowsList,
  isEmergencyTripped,
  reportStatus,
  resetEmergencyTrip,
  takeScreenshot
} from './computer'
import type {
  ComputerActionRequest,
  ComputerScreenshotOptions,
  ComputerStatusReport
} from './computer'
import {
  getMemoryOverview,
  getGlobalPendingMemoryCount,
  getDirPendingMemoryCount,
  getPendingCandidateCount,
  getMemoryContext,
  listEntries,
  searchMemory,
  saveMemoryEntry,
  removeMemoryEntry,
  replaceAllMemoryEntries,
  upsertPitfallEntry,
  setSessionStatus,
  addTaskArchive,
  registerSession,
  updateSessionTitle,
  addMemoryCandidate,
  resolveMemoryCandidate,
  addMemoryFeedback,
  listTaskArchives,
  replaceTaskArchives
} from './memory/service'
import { applyOptimizeProposal, discardOptimizeProposal, listOptimizeProposals, stageOptimizeProposal, viewOptimizeProposal } from './memory/proposals'
import { buildMemorySnapshot } from './memory/snapshot'
import { resolveProjectMemoryDir } from './memory/paths'
import { memoryIndexStatus, rebuildMemoryIndex } from './memory/index'
import type { TaskSummary } from './memory/types'
import type { MemoryFeedbackInput } from './memory/service'
import type { MemoryEntryInput, MemoryEntryKind, MemoryOptimizeTarget, MemoryScope, MemorySummarizePromptRequest, SessionMemoryStatus } from '../shared/types'
import { ReviewRunner } from './review/runner'
import { FlowEngine } from './flow/engine'
import type { FlowBubbleRequest, FlowNodeReport } from './flow/engine'
import { generateSkillFiles } from './skills/generator'
import { injectSkills } from './skills/injector'
import { clearCliRules, writeCliRules } from './skills/rules'
import { branchOf, ChangesService } from './git/changes'
import { commitStaged, pendingPushCommits, pushBranch, resetCommits } from './git/commit'
import { commitDetail, commitFileDiff, logPage } from './git/log'
import {
  applyPatch,
  createPatches,
  deletePatches,
  listPatches,
  readPatch
} from './git/patch'
import {
  branchList,
  createAndSwitchBranch,
  createBranch,
  deleteBranch,
  fetchAll,
  mergeBranchIntoCurrent,
  pullCurrent,
  pushNamedBranch,
  renameBranch,
  switchBranch
} from './git/branch'
import { applyCompareResult, compareBranchFile, compareBranchList } from './git/compare'
import {
  abortMergeOf,
  conflictContent,
  listConflicts,
  mergeStateOf,
  resolveConflicts,
  saveConflictResult
} from './git/conflict'
import { repairWorktreeGitDir } from './git/worktree'
import { registerStartupTask, runStartupTasks } from './startup'
import { WorkDirInitService } from './startup/workdirs'
import { detectEditors, openInEditor } from './editors'
import { HistoryStore } from './sessions/history'
import { discoverSessions } from './sessions/discover'
import { locateSessionFile } from './sessions/sessionFiles'
import { readTranscript } from './sessions/transcripts'
import { OutputStore } from './outputs/store'
import { installOutputsProtocol } from './outputs/protocol'
import { PROMPT_LEAD, removePromptFile, writePromptFile } from './prompts/promptFile'
import { createPrompt, createPromptTag, deletePrompt, deletePromptTag, listPromptHistory, listPrompts, listPromptTags, readPrompt, readPromptHistory, renamePrompt, renamePromptTag, restorePromptHistory, safePromptName, savePrompt, savePromptForced, setPromptTags } from './prompts/store'
import { PROMPT_SEARCH_MAX_QUERY_LENGTH, knowledgeSnippet, searchPrompts } from './prompts/search'
import {
  applyPromptOptimize,
  discardPromptOptimize,
  initPromptOptimizer,
  isPromptOptimizeJobId,
  listPromptOptimizeJobs,
  readPromptOptimizeJob,
  shutdownPromptOptimizer,
  startPromptOptimize
} from './prompts/optimize'
import { ensureSessionWorkspace, workspaceRelativePath, writeBootScript } from './sessions/workspace'
import { NotesStore } from './notes/store'
import { ScheduledTaskService } from './scheduled'
import { noteFilePathOf, resolveNotePath } from './notes/paths'
import { registerNoteCapture } from './notes/capture'
import { disposeNoteWindow, openNoteWindow, setNoteWindowPinned, takeNoteDraft } from './notes/window'
import { disposePromptWindow, notifyPromptWindowFlushed, openPromptWindow, takePromptWindowTarget } from './prompts/window'
import { cleanupUnusedAssets, clipboardFilePaths, exportNoteTempFile, readClipboardForNote, readInlineImage, saveClipboardImage } from './notes/assets'
import { explorerService, installExplorerProtocol } from './explorer'
import { registerSsh } from './ssh'
import { registerDatabase } from './database'

let manager: TerminalManager | null = null
let updates: UpdateManager | null = null
const PASTE_DIR = join(tmpdir(), 'clichilds-paste')

/** 取路径最后一段，用于通知标题/正文 */
const dirBase = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p

function cleanupPasteImages(): void {
  try {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
    for (const name of readdirSync(PASTE_DIR)) {
      const path = join(PASTE_DIR, name)
      if (statSync(path).isFile() && statSync(path).mtimeMs < cutoff) rmSync(path, { force: true })
    }
  } catch {
    // 临时目录不存在或个别文件被占用时忽略
  }
}

export function getTerminalManager(): TerminalManager {
  if (!manager) throw new Error('TerminalManager 未初始化')
  return manager
}

/** 更新管理（启动时先问它要不要装已经下载好的安装包） */
export function getUpdateManager(): UpdateManager | null {
  return updates
}

/** bridge 地址；启动会话前保证 bridge 已监听 */
function bridgeUrl(): string {
  return `http://127.0.0.1:${bridgePort()}`
}

/**
 * 托管 hooks 在每个环境上的实际落地情况（envKey → 说明）。
 * 装不成必须让用户看见 —— 面板上标「已上报」而底下根本收不到事件，比不装更糟。
 */
const hookNotes = new Map<string, string>()

/**
 * 该环境写进 CLI 的命令正文要用哪种 shell 方言。
 * 发行版里不是无脑写 `curl`：NAT 网络下发行版自己的 127.0.0.1 打不到宿主上的 bridge，
 * 只有 Windows 的 curl.exe 打得通（实测 200），所以先探一次、再决定命令名与正文写法 ——
 * 不探就照旧写 curl，主 CLI 的改名、下发、查询会一个都发不出去。
 */
export async function dialectOf(env: CliEnv): Promise<SkillDialect> {
  if (env.runtime !== 'wsl') return WIN_DIALECT
  return (await bridgeClientOf(env, bridgePort())) === 'curl.exe' ? WSL_HOST_DIALECT : WSL_DIALECT
}

/**
 * 当前检测/启动面向的环境。选了 WSL 但本机没有可用发行版时，返回一个带 resolveError
 * 的 WSL 环境 —— 面板据此如实显示「进不去发行版」，绝不退成 Windows 结果糊弄用户。
 */
export async function detectEnv(request?: CliDetectRequest): Promise<CliEnv> {
  const cfg = loadConfig()
  const terminal = request?.terminal ?? cfg.terminal
  const distro = request?.wslDistro ?? cfg.wslDistro
  const force = request?.force === true
  if (terminal !== 'wsl') return windowsEnv()
  const env = await envForShell(terminal, distro, force)
  if (env) return env
  return {
    runtime: 'wsl',
    distro,
    home: '',
    posixHome: '',
    resolveError: '本机没有可用的 WSL 发行版（wsl --list 查不到发行版），请启用 WSL 或在设置里切回 PowerShell'
  }
}

/**
 * 保存配置后彻底没人用的 CLI 类型：某个档案被删掉或改了类型，且新配置里再没有别的档案用它。
 * 这些 CLI 的目录里可能还留着上一代命令，不摘掉就是一批能调用却已失效的重复命令。
 * 仍被某个档案引用（只是没当主 CLI）的不算 —— 换主 CLI 不该顺手清掉别人的命令。
 */
function removedCliIds(previous: AppConfig, next: AppConfig): CliId[] {
  const nextById = new Map(next.cliConfigs.map((profile) => [profile.id, profile.cli]))
  const still = new Set(next.cliConfigs.map((profile) => profile.cli))
  const gone = new Set<CliId>()
  for (const profile of previous.cliConfigs) {
    if (nextById.get(profile.id) === profile.cli) continue
    gone.add(profile.cli)
  }
  return [...gone].filter((id) => !still.has(id))
}

/**
 * 把当前配置渲染成 skills，只注入「当前终端环境里真正会用到的那个 CLI」。
 *
 * 以前是「Windows 常驻 + 选中的发行版」×「配置里出现过的每一个 CLI」双重全量：选了 WSL
 * 也会把 Windows 家目录下每个 CLI 的目录重写一遍，用户在 Windows 侧清掉的目录下次启动
 * 又被写回来。实际上本应用拉起的 CLI 全在同一个环境（runner 里子终端跟着主会话的终端选择
 * 走），命令文件也只有主 CLI 会用到 —— 子 CLI 是被自动投递任务的，不敲 /myclis-*。
 *
 * 命令正文仍按环境出方言（PowerShell + curl.exe / bash + curl），因为发行版里的 CLI
 * 照着 curl.exe 写命令发不出去。
 *
 * extra 是本次确定要启动的 CLI（launch 带的主 CLI），无条件写入；
 * prune 是「不再注入」的旧 CLI，只摘本应用写过的命令，不重新写一份进去。
 */
async function syncSkills(
  cfg: AppConfig,
  extra: Iterable<CliId> = [],
  prune: Iterable<CliId> = [],
  options?: { onlyExplicit?: boolean }
): Promise<void> {
  const env = await envForShell(cfg.terminal, cfg.wslDistro ?? '')
  if (!env || !env.home) {
    console.error('跳过该环境的命令注入', {
      terminal: cfg.terminal,
      distro: cfg.wslDistro,
      reason: env?.resolveError ?? '本机没有可用的 WSL 发行版'
    })
    return
  }
  const mainId = cfg.launch.mainCliId?.trim() ?? ''
  const mainCli = cfg.cliConfigs.find((profile) => profile.id === mainId)?.cli
  const targets = new Set<CliId>(options?.onlyExplicit ? [] : (mainCli ? [mainCli] : []))
  for (const id of extra) targets.add(id)
  const files = generateSkillFiles(cfg, bridgeUrl(), await dialectOf(env))
  for (const id of targets) {
    const adapter = getAdapter(id)
    if (!adapter) continue
    // 这个环境里没装这个 CLI 就别建目录：写进去它永远读不到，只会在用户家目录里留垃圾
    if (!(await getCliBin(id, env))) {
      console.error('跳过该 CLI 的命令注入：当前环境里没检测到它', { cli: id, env: envLabelOf(env) })
      continue
    }
    try {
      injectSkills(adapter, files, env.home)
    } catch (error) {
      console.error(`注入 CLI 命令失败 (${id}):`, error)
      // 若当前 CLI 是本次会话明确要用的 CLI，抛出错误；否则仅记录日志，避免无关 CLI 阻断当前会话
      if (Array.from(extra).includes(id) || (!options?.onlyExplicit && id === mainCli)) {
        throw error
      }
    }
  }
  for (const id of prune) {
    if (targets.has(id)) continue
    const adapter = getAdapter(id)
    if (adapter) {
      try {
        injectSkills(adapter, [], env.home)
      } catch (error) {
        console.error(`清理 CLI 命令失败 (${id}):`, error)
      }
    }
  }
}

/**
 * IPC 通道统一注册处（所有通道在这里汇总，模块实现放各自目录）。
 */
/** 这些阶段算「会话还活着」：done / error 是终态；纯 shell 面板不算任务 */
const WAKE_PHASES: TerminalPhase[] = ['booting', 'ready', 'delivering', 'running']

/**
 * 有 CLI 会话在跑就阻止系统睡眠，全部结束立刻释放。
 * 用户关掉开关时按系统电源策略走，不在后台留 blocker。
 */
function syncWake(sessions: SessionSummary[]): void {
  const busy = sessions.some((item) => item.role !== 'shell' && WAKE_PHASES.includes(item.runtime.phase))
  setAwake(loadConfig().preventSleep !== false && busy)
}

export function registerIpc(getWin: () => BrowserWindow | null): () => void {
  cleanupPasteImages()
  let disposed = false
  const syncManagedSkills = async (): Promise<void> => {
    if (!disposed) await syncSkills(loadConfig())
  }
  // 托管 hooks：开关开着就把上报脚本写进 CLI 的用户配置，关掉就摘干净。
  // 端口每次都重写 —— CLI 那边的长会话是现读 endpoint 文件的，应用重启换了端口也还能报上来。
  // 每个环境各写自己那套配置：Windows 与发行版的家目录相对结构一致，command 的路径形态不同。
  const syncManagedHooks = async (cfg: AppConfig = loadConfig()): Promise<void> => {
    try {
      if (!cfg.agentHooks.enabled) {
        for (const env of await hookEnvs(cfg.terminal, cfg.wslDistro)) uninstallManagedHooks(env)
        clearHookScripts()
        // 规则文件与 hooks 同进同退：任务上报关了，塞进用户级 rules 文件里的 bridge 地址也该一并撤掉
        clearCliRules((await allEnvs(cfg.terminal, cfg.wslDistro)).map((env) => env.home).filter((home): home is string => !!home))
        hookNotes.clear()
        return
      }
      writeEndpoint(bridgePort())
      hookNotes.clear()
      for (const env of await hookEnvs(cfg.terminal, cfg.wslDistro)) {
        if (!env.home) {
          hookNotes.set(envKey(env), `无法进入该环境写托管 hooks：${env.resolveError ?? '家目录未解析'}`)
          continue
        }
        // 发行版内可达性必须实测：NAT 网络下 127.0.0.1 打不通，写进去只是一堆收不到事件的死条目
        if (env.runtime === 'wsl') {
          const probe = await probeBridgeFromWsl(env, bridgePort())
          if (!probe.ok) {
            hookNotes.set(envKey(env), probe.reason ?? '发行版内访问不到本机 bridge，未装 WSL 侧托管 hooks')
            continue
          }
        }
        // 只给该环境里真装了的 CLI 写配置：没装的东西凭空多出一份用户配置是脏的
        const statuses = await detectAll(env)
        const installed = statuses.filter((status) => status.installed).map((status) => status.id)
        if (!installed.length) {
          hookNotes.set(envKey(env), `${envLabelOf(env)} 内没有已安装的 CLI，未写托管 hooks`)
          continue
        }
        installManagedHooks(installed, env)
      }
    } catch (error) {
      console.error('同步托管 hooks 失败', error)
    }
  }
  const ssh = registerSsh(getWin)
  const database = registerDatabase(getWin, ssh.service, () => loadConfig().workDirs)
  // 编排引擎创建后再赋值：会话列表据此补「还有节点在推进」标记，任务名旁才能转圈
  let flowActive: ((sessionId: string) => boolean) | undefined
  const decorateSessions = (list: SessionSummary[]): SessionSummary[] =>
    flowActive
      ? list.map((session) => session.role === 'main'
          ? { ...session, flowRunning: flowActive!(session.workspaceSessionId ?? session.id) }
          : session)
      : list
  const send: (channel: string, payload: unknown) => void = (channel, payload) => {
    const body = channel === CH.sessionsChanged ? decorateSessions(payload as SessionSummary[]) : payload
    getWin()?.webContents.send(channel, body)
    // 会话状态一变就重算「要不要阻止系统睡眠」；全部结束或退出应用必须释放
    if (channel === CH.sessionsChanged) syncWake(body as SessionSummary[])
    // 手机端只收信号不收数据：由手机页面收到后自己回拉对应接口
    if (channel === CH.sessionsChanged) notifyMobile('sessions')
    else if (channel === CH.notesChanged) notifyMobile('notes')
    else if (channel === CH.historyChanged) notifyMobile('history')
    else if (channel === CH.outputsChanged) notifyMobile('outputs')
  }
  const terminals = new TerminalManager(send)
  manager = terminals
  const history = new HistoryStore(send)
  const changes = new ChangesService(send)
  const workDirInit = new WorkDirInitService(send, changes)
  // 启动后在后台预取工作目录的分支与变更数；后续其它启动预热任务也在这里注册
  registerStartupTask({
    id: 'workdir-init',
    title: '工作目录分支与变更预取',
    run: () => workDirInit.refresh(loadConfig().workDirs)
  })
  const notes = new NotesStore(send)
  const noteCapture = registerNoteCapture(getWin)
  const memorySummaryTermIds = new Set<string>()
  /** 明确「不纳入长期记忆」的会话 termId：启动时登记、退出后清理，不依赖可被删除/裁剪的 history 记录 */
  const memoryDisabledTermIds = new Set<string>()
  // CLI 精简会话的授权：凭该会话 id 回写时才允许暂存提案。
  // 授权只对本目录、本目标生效，且会话结束时立刻撤销（resume 复用 workspaceSessionId 也不能继承旧授权）。
  // 注意授权不再消费：任务归档 merge 允许分批连续提交，每批都走同一份授权。提案真正写入前
  // 仍要用户在记忆页点「同意」，所以授权本身不再承担「大删放行」的职责。
  const memoryOptimizeGrants = new Map<string, { workDir: string; target: MemoryOptimizeTarget; expiresAt: number }>()
  const grantMemoryOptimize = (sessionId: string, workDir: string, target: MemoryOptimizeTarget): void => {
    if (!sessionId) return
    const now = Date.now()
    for (const [key, grant] of memoryOptimizeGrants) {
      if (grant.expiresAt <= now) memoryOptimizeGrants.delete(key)
    }
    // 上限兜底：用户反复点精简也不能让这张表无限增长
    while (memoryOptimizeGrants.size >= 50) {
      const oldest = memoryOptimizeGrants.keys().next().value
      if (oldest === undefined) break
      memoryOptimizeGrants.delete(oldest)
    }
    // 目录判等统一走 canonWorkDir：`\\wsl.localhost\...`、`D:\...` 与 `/mnt/d/...` 必须视为同一目录
    memoryOptimizeGrants.set(sessionId, { workDir: canonWorkDir(workDir), target, expiresAt: now + 12 * 60 * 60 * 1000 })
  }
  const revokeMemoryOptimize = (sessionId?: string): void => {
    if (sessionId) memoryOptimizeGrants.delete(sessionId)
  }
  /** 只校验不消费：同一次精简会话可以分批提交，授权仍在主终端退出时撤销 */
  const verifyMemoryOptimizeGrant = (sessionId: string, workDir: string, target: MemoryOptimizeTarget): boolean => {
    if (!sessionId) return false
    const grant = memoryOptimizeGrants.get(sessionId)
    if (!grant || grant.expiresAt <= Date.now() || grant.workDir !== canonWorkDir(workDir)) return false
    if (grant.target.target !== target.target) return false
    if (target.target === 'entries') {
      if (grant.target.target !== 'entries' || grant.target.scope !== target.scope || grant.target.kind !== target.kind) {
        return false
      }
    }
    return true
  }

  terminals.onTerminalExit((info) => {
    // 终端都没了就不再补发开始通知：60 秒兜底定时器不能给已退出的任务发消息
    takePendingStart(info.id)
    // 纯 shell 会话不是任务，不进历史
    if (info.role !== 'shell') history.recordExit(info)
    // 主终端退出：该工作目录不再需要实时监听变更
    if (info.role === 'main') {
      // 精简授权随会话结束立即撤销：resume 会复用 workspaceSessionId，不能继承上一轮的大删授权
      revokeMemoryOptimize(info.workspaceSessionId)
      revokeMemoryOptimize(info.id)
      flowEngine.detach(info.id)
      ssh.revokeMain(info.id)
      database.revokeMain(info.id)
      changes.untrack(info.workDir)
      try {
        const rec = history.find(info.id)
        const nativeId = info.nativeSessionId || rec?.nativeSessionId
        // 明确「不纳入长期记忆」的会话，退出时也不要补登记
        if (nativeId && !memoryDisabledTermIds.has(info.id)) {
          const cfg = loadConfig()
          const isSummary = memorySummaryTermIds.has(info.id) || rec?.isMemorySummary === true
          registerSession(cfg, {
            id: nativeId,
            workDir: info.workDir,
            startedAt: rec?.startedAt || Date.now(),
            endedAt: Date.now(),
            status: isSummary ? 'skipped' : undefined,
            title: rec?.manualName || rec?.title || rec?.initialQuery || nativeId,
            cli: info.cli,
            nativeSessionId: nativeId
          })
        }
      } catch {
        // 容错防崩
      }
      memoryDisabledTermIds.delete(info.id)
    }
  })
  terminals.onNativeId((termId, nativeSessionId) => {
    history.recordNativeId(termId, nativeSessionId)
    try {
      const term = terminals.get(termId)
      if (term && term.role === 'main' && nativeSessionId) {
        const cfg = loadConfig()
        const rec = history.find(termId)
        const isSummary = memorySummaryTermIds.has(termId) || rec?.isMemorySummary === true
        // 明确「不纳入长期记忆」的会话，拿到原生 id 时也不要补登记
        if (!memoryDisabledTermIds.has(termId)) {
          registerSession(cfg, {
            id: nativeSessionId,
            workDir: term.workDir,
            startedAt: rec?.startedAt || Date.now(),
            status: isSummary ? 'skipped' : 'pending',
            title: rec?.manualName || rec?.title || rec?.initialQuery || (isSummary ? '长期记忆复盘归档' : nativeSessionId),
            cli: term.cli,
            nativeSessionId
          })
        }
      }
    } catch {
      // 容错防崩
    }
  })
  terminals.onSessionHead((termId, head) => {
    history.recordSessionHead(termId, head)
    try {
      const term = terminals.get(termId)
      const rec = history.find(termId)
      const nativeId = term?.nativeSessionId || rec?.nativeSessionId
      if (term && term.role === 'main' && nativeId) {
        const title = head.title || head.initialQuery
        // 手动名优先：CLI 后续上报的标题不能把用户改过的名字覆盖掉
        if (title && !rec?.manualName) {
          const cfg = loadConfig()
          updateSessionTitle(cfg, {
            workDir: term.workDir,
            sessionId: nativeId,
            title
          })
        }
      }
    } catch {
      // 容错防崩
    }
    // 首问触发的 head 只有 initialQuery、没有 title：要等真正的标题落地再补发，
    // 否则开始通知又会退化成提问首行
    if ((head.title ?? '').trim()) flushPendingStartNotify(termId)
  })
  // CLI 停止输出：走系统通知提醒用户回来（开关在设置页，默认开）
  terminals.onIdle((info, silentMs) => {
    if (!loadConfig().notifications?.cliIdle || !Notification.isSupported()) return
    const label = info.profileLabel ?? `${info.cli}${info.model ? ` · ${info.model}` : ''}`
    const seconds = Math.max(1, Math.round(silentMs / 1000))
    const note = new Notification({
      title: `${label} 已停止输出`,
      body: `${dirBase(info.workDir)} · 已静默 ${seconds} 秒，点击回到 MyClis`
    })
    note.on('click', () => {
      const win = getWin()
      if (!win) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    })
    note.show()
  })
  // 任务开始/结束：只推主 CLI 每一轮；标题优先手动名与历史标题，其次本轮提问首行
  const taskNotifyInfo = (info: TerminalInfo, prompt: string): TaskNotifyInfo => {
    const rec = history.find(info.id)
    const askLine = prompt.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
    return {
      title: rec?.manualName || rec?.title || rec?.initialQuery || info.flowTask || askLine,
      cliLabel: `${info.profileLabel ?? info.cli}${info.model ? `（${info.model}）` : ''}`,
      workDir: info.workDir,
      sessionId: info.workspaceSessionId || info.id
    }
  }
  /** 开始通知挂起队列：等 CLI 上报真实标题再发，避免通知里只有提问首行 */
  const pendingStartNotifies = new Map<string, { info: TerminalInfo; prompt: string; timer: ReturnType<typeof setTimeout> }>()
  const TITLE_WAIT_MS = 60_000
  const takePendingStart = (termId: string): { info: TerminalInfo; prompt: string } | null => {
    const pending = pendingStartNotifies.get(termId)
    if (!pending) return null
    pendingStartNotifies.delete(termId)
    clearTimeout(pending.timer)
    return { info: pending.info, prompt: pending.prompt }
  }
  const sendStartNotify = (info: TerminalInfo, prompt: string): void => {
    const task = taskNotifyInfo(info, prompt)
    for (const kind of NOTIFY_KINDS) void notifyTask(kind, 'start', task)
  }
  /** 标题已经落地：把这一轮挂起的开始通知补发（onSessionHead 回调执行时本函数已完成初始化） */
  const flushPendingStartNotify = (termId: string): void => {
    const pending = takePendingStart(termId)
    if (pending) sendStartNotify(pending.info, pending.prompt)
  }
  /** 已经有真实任务名（手动名 / CLI 上报标题 / 编排任务名）；提问首行只作超时兜底 */
  const hasSettledTitle = (info: TerminalInfo): boolean => {
    const rec = history.find(info.id)
    return Boolean((rec?.manualName || rec?.title || info.flowTask || '').trim())
  }
  terminals.onTaskStart((info, prompt) => {
    if (hasSettledTitle(info)) {
      sendStartNotify(info, prompt)
      return
    }
    takePendingStart(info.id)
    const timer = setTimeout(() => {
      const pending = takePendingStart(info.id)
      if (pending) sendStartNotify(pending.info, pending.prompt)
    }, TITLE_WAIT_MS)
    pendingStartNotifies.set(info.id, { info, prompt, timer })
  })
  terminals.onTaskEnd((info, prompt, durationMs) => {
    // 没等到标题就结束的任务只发结束通知，不补发已经过期的开始通知
    takePendingStart(info.id)
    const task = taskNotifyInfo(info, prompt)
    for (const kind of NOTIFY_KINDS) void notifyTask(kind, 'end', task, durationMs)
  })
  const outputs = new OutputStore(terminals, send)
  // 视频产物的播放：协议只按 artifactId 反查已发布的视频路径，渲染层传不了任意路径
  installOutputsProtocol((id) => outputs.videoPath(id))
  // 资源管理器媒体协议：支持音视频与文件的安全流式回放
  installExplorerProtocol()
  const runner = new ReviewRunner(terminals, history, outputs)
  // 编排运行态按 workspaceSessionId 落盘，pty id 只作本次挂载用
  const flowEngine = new FlowEngine(terminals, runner, (state) => {
    send(CH.flowRunChanged, state)
    // 节点状态变化会改变「任务名转圈」，同步刷新一次会话列表
    send(CH.sessionsChanged, terminals.sessions())
  })
  flowActive = (sessionId) => flowEngine.isActive(sessionId)
  // 用户在终端里按 Esc / Ctrl+C：编排主终端要立刻把当前节点收成中断态，
  // 子终端则把台账从「执行中」收敛成失败。两边共用一个入口，界面才不会一直转圈。
  terminals.onUserInterrupt((termId) => {
    if (!runner.userInterrupted(termId)) flowEngine.userInterrupted(termId)
  })

  // bridge：skills 触发 -> 按主会话快照拉起子终端；之后的查询、等待、重试都按 runId 走。
  // 端口固定 127.0.0.1 随机。
  /**
   * 改名统一出口：校验名称 → 落还在跑的终端（顺带广播存活快照）→ 写历史记录，两处显示才一致。
   * allowEnded=false（bridge 上报）只认还在跑的主会话：改名是把名字写到某条会话上，
   * 猜错目标比直接失败更糟；界面里点到的可能是已经结束的历史会话，那时只改记录。
   */
  const renameSession = (
    sessionId: string,
    rawName: string,
    allowEnded: boolean
  ): { sessionId: string; name: string } => {
    const id = sessionId.trim()
    const name = normalizeSessionName(rawName)
    if (!name) throw new Error('会话名称不能为空')
    if (terminals.mainById(id)) terminals.rename(id, name)
    else if (!allowEnded) throw new Error(`会话标识无效、或它不是主会话：${id}`)
    else if (!history.find(id)) throw new Error('会话记录不存在或已被移除')
    history.recordManualName(id, name)
    // 改名立即回填长期记忆注册表：注册表 title 是 AI 总结的数据源，不能等下次会话结束才更新
    try {
      const term = terminals.mainById(id)
      const rec = history.find(id)
      const workDir = term?.workDir || rec?.workDir
      const nativeId = term?.nativeSessionId || rec?.nativeSessionId
      if (workDir && nativeId) {
        updateSessionTitle(loadConfig(), { workDir, sessionId: nativeId, title: name })
      }
    } catch {
      // 记忆目录异常不应影响改名本身
    }
    return { sessionId: id, name }
  }
  /** 知识库桥接接口的标签入参：只保留非空字符串 id，其余静默丢弃 */
  const knowledgeTagIds = (raw: unknown): string[] =>
    Array.isArray(raw)
      ? raw.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim())
      : []
  /** 知识库桥接的统一错误口径：业务/参数错误回 {ok:false}，不抛成 500 */
  const knowledgeCall = async (run: () => Promise<object>): Promise<{ ok: boolean; error?: string } & object> => {
    try {
      const data = await run()
      // ok 固定放最后：成功路径的语义只有一种，避免依赖被测对象的字段展开顺序
      return { ...data, ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  const bridgeHandlers: BridgeHandlers = {
    onTrigger: (kind, request) => runner.run(kind, request),
    onPresent: async (request) => {
      const bundle = outputs.publish(request)
      return { bundleId: bundle.id, count: bundle.artifacts.length }
    },
    onRunStatus: (runId) => runner.status(runId),
    onRunWait: (runId, timeoutMs, signal) => runner.wait(runId, timeoutMs, signal),
    onRunRetry: (runId) => runner.retry(runId),
    onChildren: (sessionId) => runner.children(sessionId),
    onChildResume: (sessionId, termId) => runner.resumeChild(sessionId, termId),
    onChildApproval: (sessionId, termId, approvalId, option) => runner.chooseApproval(sessionId, termId, approvalId, option),
    // 改名：只认在跑的主会话，不回退到「该目录最近的会话」
    onRename: (sessionId, name) => renameSession(sessionId, name, false),
    onSsh: (req, res) => ssh.service.handleHttp(req, res),
    onDatabase: (req, res) => database.service.handleHttp(req, res),
    // CLI 侧 hook 上报：认得出就补到终端状态上，PreToolUse 另外回裁决
    onHookReport: async (payload) => {
      const event = parseHookReport(payload)
      if (!event) {
        // 认不出事件名此前是纯静默的：排查时只能看到「hook 没生效」，看不到为什么
        const keys = payload && typeof payload === 'object' ? Object.keys(payload as Record<string, unknown>) : []
        warnOnce('hook-report-unparsed', 'hook 上报认不出事件名，已丢弃', { keys: keys.slice(0, 12).join(',') })
        return undefined
      }
      // 认领到的终端才知道是哪个 CLI 报的：codex / pi 不认裁决，回 allow 也没用
      const claim = terminals.applyHookEvent(event)
      // 只有按 sessionId 精确命中的才裁决：按工作目录兜底认领到的可能是同目录里另一家 CLI，
      // 拿它的裁决格式回给这一家，就是 qodercli 收到 agy 的顶层 {decision:allow} 然后报「JSON 不合法」。
      const cli = claim.cli
      // 区分 Claude Code 系（Qoder/CodeBuddy）与 Plain 系（agy）：
      // 1. Claude Code 的 PreToolUse 必定携带 tool_use_id（如 toolu_xxx）；
      // 2. server.ts 会为 URL 带参上报的 agy 补位 hook_event_name，因此绝不能以 hook_event_name 存在作为 ClaudeStyle 判据；
      //    PreToolUse 下是否存在 tool_use_id 是唯一精确的协议区隔特征。
      const isClaudeStyle = Boolean(
        payload &&
        typeof payload === 'object' &&
        'tool_use_id' in (payload as Record<string, unknown>)
      )
      if (!claim.byId || !cli) {
        // 未精确认领或无法识别 CLI 时：
        // 仅对 plain 格式（如 agy），PreToolUse 显式回退 ask 避免 Fail-Closed 阻断；
        // 若为 Qoder / CodeBuddy 等 Claude Code 协议 CLI，保持回 undefined 由 Bridge 回空对象 {}
        if (event.name === 'PreToolUse' && !isClaudeStyle) {
          return { decision: 'ask' }
        }
        return undefined
      }
      // 认领到的终端才知道是哪个 CLI 报的：codex / pi 不认裁决，回 allow 也没用
      const adapter = getAdapter(cli)
      if (!adapter) {
        if (event.name === 'PreToolUse' && !isClaudeStyle) {
          return { decision: 'ask' }
        }
        return undefined
      }
      // 提问不是「要不要执行命令」：自动同意绝不能替用户回答，命中提问工具时不回 allow。
      // plain 协议（agy）在 PreToolUse 缺裁决会被判 Fail-Closed，所以回 ask 转交原生问询；
      // Claude 系回 undefined，让 bridge 回空对象、CLI 照常弹自己的提问框。
      if (isQuestionToolEvent(event, adapter.hookQuestionTools)) {
        return event.name === 'PreToolUse' && !isClaudeStyle ? { decision: 'ask' } : undefined
      }
      // 放行要同时满足三件事：上报认领到了某个终端、开关开着、这一家认裁决（codex / pi 卡在最后一条）
      const cfg = loadConfig().agentHooks
      const allow = cfg.enabled && cfg.autoApprove[cli] === true
      return decideApproval(
        event,
        allow,
        adapter.hookSupportsDecision !== false,
        adapter.hookDecisionFormat ?? 'hookSpecificOutput'
      )
    },
    onComputerScreenshot: (sessionId, displayId, workDir) =>
      takeScreenshot({ sessionId, displayId, workDir }),
    onComputerAction: (req) =>
      executeAction(req as ComputerActionRequest),
    onComputerWindows: () =>
      getWindowsList(),
    onComputerStatus: async (req) => {
      await reportStatus(req as ComputerStatusReport)
      return { ok: true }
    },
    onMemoryContext: async (workDir) => {
      // 空 workDir 会被 paths 回落成 slug "project"，在项目记忆根下凭空建一个 project 目录
      if (!workDir.trim()) {
        return {
          ok: false,
          code: 'NO_WORKDIR',
          message: '缺少 workDir：请传当前工作目录的绝对路径',
          userProfile: '',
          projectPitfalls: '',
          tasksIndex: '',
          entries: [],
          globalDir: '',
          projectDir: ''
        }
      }
      const cfg = loadConfig()
      return getMemoryContext(cfg, workDir)
    },
    onMemorySearch: async (workDir, query) => {
      if (!workDir.trim()) {
        return { ok: false, code: 'NO_WORKDIR', message: '缺少 workDir：请传当前工作目录的绝对路径', results: [] }
      }
      const cfg = loadConfig()
      return searchMemory(cfg, workDir, query)
    },
    onMemoryEntries: async (workDir, scope, kind) => {
      if (!workDir.trim()) {
        return { ok: false, code: 'NO_WORKDIR', message: '缺少 workDir：请传当前工作目录的绝对路径', entries: [] }
      }
      const cfg = loadConfig()
      const filter: { scope?: MemoryScope; kind?: MemoryEntryKind } = {}
      if (scope === 'global' || scope === 'project') filter.scope = scope
      if (kind === 'pitfall' || kind === 'user') filter.kind = kind
      return { ok: true, entries: listEntries(cfg, workDir, filter) }
    },
    onMemoryEntry: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, code: 'BAD_REQUEST', message: '请求体必须是 JSON 对象' }
      }
      const p = payload as { workDir?: string; entry?: MemoryEntryInput }
      if (!p.entry || typeof p.entry !== 'object') {
        return { ok: false, code: 'BAD_REQUEST', message: '缺少 entry：新增/编辑请走 {"entry": {...}}' }
      }
      // 用户画像只允许通过候选进入：bridge 面向 AI，页面内编辑走独立 IPC，不受这条限制
      if (p.entry.kind === 'user') {
        return {
          ok: false,
          code: 'BAD_REQUEST',
          message: '用户画像不能由 AI 直接写入：请提交 POST /memory/candidate（kind=user-profile），由用户确认后生效'
        }
      }
      return saveMemoryEntry(loadConfig(), { workDir: p.workDir, entry: p.entry })
    },
    onMemoryEntryDelete: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, code: 'BAD_REQUEST', message: '请求体必须是 JSON 对象' }
      }
      const cfg = loadConfig()
      const p = payload as { workDir?: string; id?: string }
      if (!p.id?.trim()) return { ok: false, code: 'BAD_REQUEST', message: '缺少 id' }
      // 用户画像只能由用户在记忆页删除，AI 只能提交候选或改写规则条目
      const target = listEntries(cfg, p.workDir ?? '', {}).find((entry) => entry.id === p.id)
      if (target?.kind === 'user') {
        return { ok: false, code: 'BAD_REQUEST', message: '用户画像不能由 AI 删除：请由用户在记忆页操作' }
      }
      return removeMemoryEntry(cfg, { workDir: p.workDir, id: p.id })
    },
    onMemoryEntriesReplace: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, code: 'BAD_REQUEST', message: '请求体必须是 JSON 对象' }
      }
      const p = payload as {
        workDir?: string
        scope?: MemoryScope
        kind?: MemoryEntryKind
        entries?: unknown
        sessionId?: string
        confirmDeleteAll?: boolean
      }
      if (p.scope !== 'global' && p.scope !== 'project') {
        return { ok: false, code: 'BAD_REQUEST', message: 'scope 只能是 global 或 project' }
      }
      if (p.kind !== 'pitfall' && p.kind !== 'user') {
        return { ok: false, code: 'BAD_REQUEST', message: 'kind 只能是 pitfall 或 user' }
      }
      // 用户画像必须逐条确认，不允许 AI 整组改写；这里保留原有拒绝口径
      if (p.kind === 'user') {
        return {
          ok: false,
          code: 'BAD_REQUEST',
          message: '用户画像不支持整组替换：请在记忆页逐条维护，或提交候选由用户确认'
        }
      }
      // 全局规则层已移除：整组替换只对项目防错规则开放
      if (p.scope !== 'project') {
        return { ok: false, code: 'BAD_REQUEST', message: '防错规则只能存在项目层：scope 必须是 project' }
      }
      const workDir = String(p.workDir ?? '').trim()
      if (!workDir) return { ok: false, code: 'NO_WORKDIR', message: '项目条目缺少 workDir' }
      const sessionId = String(p.sessionId ?? '').trim()
      const target: MemoryOptimizeTarget = { target: 'entries', scope: p.scope, kind: 'pitfall' }
      // 精简回写只允许由记忆页发起的精简会话提交；授权只校验不消费，成功后也只暂存提案
      if (!verifyMemoryOptimizeGrant(sessionId, workDir, target)) {
        return {
          ok: false,
          code: 'NO_OPTIMIZE_GRANT',
          message: '精简提案只能由记忆页发起的精简会话提交'
        }
      }
      try {
        const staged = stageOptimizeProposal(loadConfig(), workDir, {
          sessionId,
          target,
          entries: p.entries,
          clearedAll: p.confirmDeleteAll === true
        })
        send(CH.memoryOptimizeProposalStaged, { workDir, proposalId: staged.proposal.id })
        return {
          ok: true,
          staged: true,
          proposalId: staged.proposal.id,
          count: staged.count,
          deleted: staged.deleted,
          message: '已生成待确认提案，用户在记忆页点「同意」后才会写入'
        }
      } catch (error) {
        return {
          ok: false,
          code: 'BAD_REQUEST',
          message: `暂存精简提案失败：${error instanceof Error ? error.message : String(error)}`
        }
      }
    },
    onMemoryPitfall: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, code: 'BAD_REQUEST', message: '请求体必须是 JSON 对象' }
      }
      const cfg = loadConfig()
      const p = payload as { workDir?: string; category: string; rule: string; scope?: string }
      // 全局规则层已移除：防错规则只能写进当前项目，旧调用传 global 时明确拒绝并给出正确写法
      if (p.scope !== 'project') {
        return { ok: false, code: 'BAD_REQUEST', message: '防错规则只能存在项目层：scope 必须是 project' }
      }
      try {
        return upsertPitfallEntry(cfg, { workDir: p.workDir, category: p.category, rule: p.rule, scope: 'project' })
      } catch (error) {
        // 写盘异常仍回 200 + ok:false：让 AI 知道「这条没写进去」但不诱导它反复重试
        return {
          ok: false,
          code: 'MEMORY_WRITE_FAILED',
          message: error instanceof Error ? error.message : String(error)
        }
      }
    },
    onMemoryCandidate: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, code: 'BAD_REQUEST', message: '请求体必须是 JSON 对象' }
      }
      const p = payload as {
        workDir?: string
        kind: 'user-profile' | 'pitfall' | 'skill'
        scope: 'global' | 'project'
        category?: string
        name?: string
        content: string
        evidence?: string
        sourceSessionId?: string
      }
      if (p.scope === 'project' && !p.workDir?.trim()) {
        return { ok: false, code: 'NO_WORKDIR', message: '项目候选缺少 workDir' }
      }
      const cfg = loadConfig()
      return addMemoryCandidate(cfg, p.workDir?.trim() || '', p)
    },
    onMemoryTask: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, code: 'BAD_REQUEST', message: '请求体必须是 JSON 对象' }
      }
      const cfg = loadConfig()
      const p = payload as { workDir: string; task: TaskSummary; sessionId?: string }
      if (!p.workDir?.trim()) return { ok: false, code: 'NO_WORKDIR', message: '缺少 workDir：任务归档没有写入' }
      if (!p.task || typeof p.task !== 'object' || !p.task.slug?.trim() || !p.task.oneLineSummary?.trim()) {
        return { ok: false, code: 'BAD_REQUEST', message: 'task.slug 与 task.oneLineSummary 不能为空' }
      }
      try {
        return addTaskArchive(cfg, p.workDir, p.task, p.sessionId, history.list())
      } catch (error) {
        return { ok: false, code: 'MEMORY_WRITE_FAILED', message: error instanceof Error ? error.message : String(error) }
      }
    },
    onMemoryTasks: async (workDir) => {
      if (!workDir.trim()) {
        return { ok: false, code: 'NO_WORKDIR', message: '缺少 workDir：请传当前工作目录的绝对路径', tasks: [] }
      }
      const cfg = loadConfig()
      return { ok: true, tasks: listTaskArchives(cfg, workDir) }
    },
    onMemoryTasksReplace: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, code: 'BAD_REQUEST', message: '请求体必须是 JSON 对象' }
      }
      const p = payload as {
        workDir?: string
        files?: unknown
        sessionId?: string
        mode?: string
        confirmDeleteAll?: boolean
      }
      const workDir = String(p.workDir ?? '').trim()
      if (!workDir) return { ok: false, code: 'NO_WORKDIR', message: '缺少 workDir：任务归档没有写入' }
      const sessionId = String(p.sessionId ?? '').trim()
      const target: MemoryOptimizeTarget = { target: 'tasks' }
      if (!verifyMemoryOptimizeGrant(sessionId, workDir, target)) {
        return {
          ok: false,
          code: 'NO_OPTIMIZE_GRANT',
          message: '精简提案只能由记忆页发起的精简会话提交'
        }
      }
      try {
        const staged = stageOptimizeProposal(loadConfig(), workDir, {
          sessionId,
          target,
          files: p.files,
          mode: p.mode === 'merge' ? 'merge' : 'replace',
          clearedAll: p.confirmDeleteAll === true
        })
        send(CH.memoryOptimizeProposalStaged, { workDir, proposalId: staged.proposal.id })
        return {
          ok: true,
          staged: true,
          proposalId: staged.proposal.id,
          count: staged.count,
          deleted: staged.deleted,
          message: '已生成待确认提案，用户在记忆页点「同意」后才会写入'
        }
      } catch (error) {
        return {
          ok: false,
          code: 'BAD_REQUEST',
          message: `暂存精简提案失败：${error instanceof Error ? error.message : String(error)}`
        }
      }
    },
    onMemorySessionStatus: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, code: 'BAD_REQUEST', message: '请求体必须是 JSON 对象' }
      }
      const cfg = loadConfig()
      const p = payload as { workDir: string; sessionId: string; status: SessionMemoryStatus; summaryFile?: string }
      if (!p.workDir?.trim()) return { ok: false, code: 'NO_WORKDIR', message: '缺少 workDir：会话状态没有写入' }
      try {
        setSessionStatus(cfg, p, history.list())
        return { ok: true }
      } catch (error) {
        return { ok: false, code: 'MEMORY_WRITE_FAILED', message: error instanceof Error ? error.message : String(error) }
      }
    },
    // AI 自主评价：返回 ok:false 但不重试，评价失败不能影响任务交付
    onMemoryFeedback: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, code: 'BAD_REQUEST', message: '请求体必须是 JSON 对象' }
      }
      const cfg = loadConfig()
      return addMemoryFeedback(cfg, payload as MemoryFeedbackInput, history.list())
    },
    // 知识库：AI 通过 bridge 检索/查看/新建/修改文档。
    // 参数/文件类错误转成 {ok:false}（仍回 200），避免 CLI 把一次性错误当可重试故障反复重试。
    onKnowledgeList: async (query) =>
      knowledgeCall(async () => {
        const names = await searchPrompts(query)
        const infos = await listPrompts()
        const byName = new Map(infos.map((item) => [item.name, item]))
        const items: Array<{ name: string; size: number; updatedAt: number; tags: unknown; snippet: string }> = []
        for (const name of names) {
          const info = byName.get(name)
          let content = ''
          try {
            content = (await readPrompt(name)).content
          } catch {
            // 单个文件读不到只丢摘要，不让整次检索失败
          }
          items.push({
            name,
            size: info?.size ?? 0,
            updatedAt: info?.updatedAt ?? 0,
            tags: info?.tags ?? [],
            snippet: knowledgeSnippet(content, query)
          })
        }
        return { total: items.length, items }
      }),
    onKnowledgeRead: async (name) => knowledgeCall(async () => readPrompt(name)),
    onKnowledgeCreate: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, error: '请求体必须是 JSON 对象' }
      }
      const p = payload as { name?: string; content?: unknown; tagIds?: unknown }
      if (p.content !== undefined && typeof p.content !== 'string') {
        return { ok: false, error: 'content 必须是字符串' }
      }
      return knowledgeCall(async () =>
        createPrompt({
          name: String(p.name ?? ''),
          content: typeof p.content === 'string' ? p.content : '',
          tagIds: knowledgeTagIds(p.tagIds)
        })
      )
    },
    onKnowledgeSave: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, error: '请求体必须是 JSON 对象' }
      }
      const p = payload as { name?: string; content?: unknown }
      if (typeof p.content !== 'string') {
        return { ok: false, error: '缺少 content：保存必须提交完整正文' }
      }
      const content = p.content
      // 必须用 savePromptForced：留档失败宁可报错，也不能覆盖掉唯一的历史版本
      return knowledgeCall(async () => savePromptForced({ name: String(p.name ?? ''), content }))
    },
    onKnowledgeTags: async () => knowledgeCall(async () => ({ tags: await listPromptTags() })),
    onKnowledgeCreateTag: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, error: '请求体必须是 JSON 对象' }
      }
      const p = payload as { name?: string }
      return knowledgeCall(async () => ({ tag: await createPromptTag(String(p.name ?? '')) }))
    },
    onKnowledgeSetTags: async (payload) => {
      if (!payload || typeof payload !== 'object') {
        return { ok: false, error: '请求体必须是 JSON 对象' }
      }
      const p = payload as { name?: string; tagIds?: unknown }
      return knowledgeCall(async () => ({
        prompt: await setPromptTags({ name: String(p.name ?? ''), tagIds: knowledgeTagIds(p.tagIds) })
      }))
    },
    // 编排上报：引擎只认当前 running 的总结节点，其余 200 丢弃，避免 CLI 侧报错
    onFlowNode: (payload) => flowEngine.report(payload as FlowNodeReport),
    // 编排气泡：创建 / 长轮询 / 一次性查询；归属与轮次校验都在引擎里，失败抛 HttpError
    onFlowBubbleCreate: async (payload) => flowEngine.createBubble(payload as FlowBubbleRequest),
    onFlowBubbleWait: (sessionId, bubbleId, timeoutMs, signal) =>
      flowEngine.waitBubble(sessionId, bubbleId, timeoutMs, signal),
    onFlowBubbleGet: (sessionId, bubbleId) => flowEngine.getBubble(sessionId, bubbleId)
  }
  void startBridge(bridgeHandlers)
    .then(() => {
      void syncManagedSkills()
      void syncManagedHooks()
    })
    .catch((error: unknown) => {
      console.error('启动本机 bridge 或同步命令失败', error)
      if (!disposed) void dialog.showMessageBox({ type: 'warning', title: '命令未同步',
        message: '启动时同步命令失败，请在「命令」页检查并重新同步。不会结束现有 CLI 会话。' })
        .catch((cause: unknown) => console.error('显示命令同步提醒失败', cause))
    })

  ipcMain.handle(CH.bridgeInfo, () => ({ port: bridgePort(), baseUrl: `http://127.0.0.1:${bridgePort()}`,
    appVersion: app.getVersion(), appPath: app.getAppPath(), packaged: app.isPackaged }))
  ipcMain.handle(CH.skillsSync, async () => {
    await startBridge(bridgeHandlers)
    await syncManagedSkills()
    await syncManagedHooks()
  })

  // ---- 配置 ----
  ipcMain.handle(CH.dataDirectoryGet, () => getDataDirectory())
  ipcMain.handle(CH.dataDirectoryMigrate, (event, payload: { dir: string; migrateData?: boolean }) => {
    const win = getWin()
    if (disposed || !win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('不允许从此窗口切换数据目录')
    }
    try {
      if (!prepareDataDirectoryMigration(payload?.dir, payload?.migrateData !== false)) return
      // 只交付 NSIS 安装版，没有便携启动器要重启：普通 relaunch 即可
      try {
        app.relaunch()
      } catch (error) {
        cancelDataDirectoryMigration()
        throw error
      }
      app.quit()
    } catch (error) {
      throw new Error(dataDirectoryErrorMessage(error))
    }
  })
  ipcMain.handle(CH.configGet, () => noteCapture.config())
  ipcMain.handle(CH.configSet, async (event, cfg: AppConfig) => {
    // 保存前的磁盘快照：既决定哪些重活必须重跑，也用来兜住渲染层旧快照回写的 lastTarget
    const previous = loadConfig()
    const win = getWin()
    if (cfg.notes?.selectionCaptureEnabled !== (await noteCapture.config()).notes.selectionCaptureEnabled &&
      (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)) {
      throw new Error('不允许从此窗口设置全局便签收集')
    }
    const errors = validateAppConfig(cfg)
    // 通知凭证/目标来自用户输入：保存前统一 trim 与结构归一，避免带空格或坏结构落盘
    cfg.notifications = normalizeNotifications(cfg.notifications)
    for (const [i, profile] of cfg.cliConfigs.entries()) {
      const adapter = getAdapter(profile.cli)
      if (adapter && !adapter.permissionOptions.some((option) => option.id === profile.permissionMode)) {
        errors.push(`CLI 设置第 ${i + 1} 项的运行权限不属于 ${adapter.label}`)
      }
    }
    if (errors.length > 0) {
      throw new Error(errors.join('；'))
    }
    // 每个 await 步骤都记耗时：日志只含步骤名与毫秒数，用来定位「保存卡顿」卡在哪一步
    const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
      const startedAt = Date.now()
      try {
        return await fn()
      } finally {
        const ms = Date.now() - startedAt
        if (ms > 500) console.warn('[configSet] 慢步骤', label, ms + 'ms')
      }
    }
    await timed('bridge', () => startBridge(bridgeHandlers))
    // CLI 命令注入内部要探测 WSL 环境，单次可能等上几十秒：只有会改变注入结果、或需要摘除旧 CLI 命令时才重跑
    const skillsChanged =
      JSON.stringify(previous.cliConfigs) !== JSON.stringify(cfg.cliConfigs) ||
      JSON.stringify(previous.launch.mainCliId) !== JSON.stringify(cfg.launch.mainCliId) ||
      JSON.stringify(previous.launch.designCliIds) !== JSON.stringify(cfg.launch.designCliIds) ||
      JSON.stringify(previous.launch.codeWriterCliIds) !== JSON.stringify(cfg.launch.codeWriterCliIds) ||
      JSON.stringify(previous.launch.codeReviewCliIds) !== JSON.stringify(cfg.launch.codeReviewCliIds) ||
      JSON.stringify(previous.commands) !== JSON.stringify(cfg.commands) ||
      JSON.stringify(previous.injections) !== JSON.stringify(cfg.injections) ||
      JSON.stringify(previous.memory?.enabled) !== JSON.stringify(cfg.memory?.enabled) ||
      JSON.stringify(previous.terminal) !== JSON.stringify(cfg.terminal) ||
      JSON.stringify(previous.wslDistro) !== JSON.stringify(cfg.wslDistro)
    // CLI 档案被删除或改类型时，也要到旧 CLI 目录删除不再启用的命令。
    const removed = removedCliIds(previous, cfg)
    if (skillsChanged || removed.length > 0) await timed('skills', () => syncSkills(cfg, [], removed))
    // hooks 只在开关/策略真的变了时动用户配置，避免每次保存都重写一遍 settings.json
    if (JSON.stringify(previous.agentHooks) !== JSON.stringify(cfg.agentHooks)) {
      await timed('hooks', () => syncManagedHooks(cfg))
    }
    // 目录撤销只和目录清单有关：保存通知等其它配置时跳过，避免白等 SSH / 数据库快照
    const workDirsChanged = JSON.stringify(previous.workDirs) !== JSON.stringify(cfg.workDirs)
    if (workDirsChanged) {
      await timed('sshRevoke', () => ssh.revokeRemovedProjects(previous.workDirs, cfg.workDirs))
      await timed('dbRevoke', () => database.revokeRemovedProjects(previous.workDirs, cfg.workDirs))
    }
    // lastTarget 只由主进程在收到机器人消息时写入。前面的 await 期间机器人可能刚写了新会话，
    // previous 是旧快照引用，据它覆盖会冲掉新值：落盘前重新读一次磁盘，以最新值为准。
    const latestNotify = loadConfig().notifications
    cfg.notifications.dingtalk.lastTarget = latestNotify.dingtalk.lastTarget
    cfg.notifications.feishu.lastTarget = latestNotify.feishu.lastTarget
    const saved = await timed('noteCapture', () => noteCapture.save(cfg))
    // 界面缩放改了要立刻作用到已打开的应用窗口：便签、知识库浮窗与主窗口同一份配置
    if (previous.ui.zoom !== saved.ui.zoom) refreshUiZoom()
    // 机器人长连接随配置更新：凭证/开关变化会重建；force 让「保存」同时成为失败连接的重试信号
    await timed('notify', async () => {
      configureNotify(saved, true)
    })
    // 目录清单变了就重跑后台初始化；防抖兜住设置页逐字编辑路径的写入
    if (workDirsChanged) workDirInit.schedule(cfg.workDirs)
    // 手机端段（端口/域名/口令/开关）变了才重启服务，放在 save 之后：服务此时读到的是新配置。
    // restartMobile 内部吞掉端口占用等失败，绝不让预期状态阻断整份配置保存。
    // 只比服务自身字段：仅切换穿透开关不该重启 HTTP 服务、断掉所有 SSE 连接
    const serverChanged = previous.mobile.port !== cfg.mobile.port ||
      previous.mobile.host !== cfg.mobile.host ||
      previous.mobile.token !== cfg.mobile.token ||
      previous.mobile.enabled !== cfg.mobile.enabled
    if (serverChanged) void restartMobile().then(() => syncTunnel(previous.mobile, cfg.mobile))
    else if (JSON.stringify(previous.mobile.tunnel) !== JSON.stringify(cfg.mobile.tunnel)) {
      syncTunnel(previous.mobile, cfg.mobile)
    }
    return saved
  })

  // ---- 目录选择 ----
  ipcMain.handle(CH.dirPick, async (_e, opts?: { create?: boolean }) => {
    const win = getWin()
    if (!win) return null
    const properties: ('openDirectory' | 'createDirectory')[] = ['openDirectory']
    if (opts?.create) properties.push('createDirectory')
    const res = await dialog.showOpenDialog(win, { properties })
    return res.canceled ? null : res.filePaths[0]
  })

  ipcMain.handle(CH.dirOpen, async (_e, dir: string) => {
    if (!dir) throw new Error('目录路径为空')
    const message = await shell.openPath(dir)
    if (message) throw new Error(message)
  })

  // ---- 工作目录卡片上的桌面 IDE ----
  ipcMain.handle(CH.editorsDetect, () => detectEditors())
  ipcMain.handle(CH.editorOpen, (_e, payload: { editor: ExternalEditorId; dir: string }) =>
    openInEditor(payload.editor, payload.dir)
  )

  // 目录创建时间：导轨默认排序用。异步 stat —— 挂死的网络盘不能按住主进程；取不到（不存在 / 文件系统没有创建时间）记 0
  ipcMain.handle(CH.dirTimes, async (_e, p: { dirs?: string[] }) => {
    const out: Record<string, number> = {}
    await Promise.all(
      (p?.dirs ?? []).map(async (dir) => {
        try {
          out[dir] = (await stat(dir)).birthtimeMs || 0
        } catch {
          out[dir] = 0
        }
      })
    )
    return out
  })

  ipcMain.handle(CH.pasteFiles, (): string[] => {
    try {
      const files = clipboardFilePaths()
      if (files.length > 0) return files
      const img = clipboard.readImage()
      if (img.isEmpty()) return []
      mkdirSync(PASTE_DIR, { recursive: true })
      const file = join(PASTE_DIR, `paste-${Date.now()}-${randomUUID().slice(0, 8)}.png`)
      writeFileSync(file, img.toPNG())
      return [file]
    } catch (error) {
      console.error('读取终端剪贴板失败', error)
      throw new Error('读取剪贴板文件或图片失败')
    }
  })

  // ---- CLI 检测：面板跟随终端选择，选了 WSL 就检测发行版内的原生安装 ----
  /**
   * CLI 检测分两级出结果：
   * 1. 「装没装 + 当前版本号」—— 同步探测，第一次没缓存时必须等它（启动页在转圈）；
   * 2. 「npm 上有没有新版本」—— 一律异步，受网络影响最大（官方源不通要跑满两级超时），
   *    单独落盘一份缓存，查到后推一次给面板，首屏用上次查到的值先显示。
   */

  /** 渲染层当前在看的环境：后台刷新只推这一个，别把发行版的结论推给 Windows 面板 */
  let panelEnv: CliEnv | null = null

  /** 补上 hook 能力与「托管 hooks 在这个环境装没装上」的说明 */
  const detail = (env: CliEnv, rawStatuses: CliStatus[]): CliStatus[] => {
    // 托管 hooks 装不成（进不去发行版 / NAT 网络打不通 bridge）要在面板上如实标出来
    const note = hookNotes.get(envKey(env))
    // 自动同意那一行要不要禁用，只有主进程知道：能力写在 adapter 上，环境限制也在它身上
    const detailed = rawStatuses.map((status) => {
      const adapter = getAdapter(status.id)
      const target = adapter?.hookConfig?.(env.home)
      // pi 没有用户配置可写，靠命令行加载扩展上报，也算这套 hook 能用
      const installable = !!adapter?.hookConfig || !!adapter?.hookExtensionArgs
      const envAllowed = !target?.environments || target.environments.includes(env.runtime)
      return {
        ...status,
        hookDecision: adapter?.hookSupportsDecision !== false,
        hookEnvAvailable: installable && envAllowed,
        // 调优能力每轮都从适配器补：缓存里的旧状态可能没有这两个字段
        effortOptions: adapter?.effortOptions ?? [],
        contextWindow: adapter?.contextWindow
      }
    })
    return note ? detailed.map((status) => ({ ...status, diagnostics: [...(status.diagnostics ?? []), note] })) : detailed
  }

  /**
   * 探一次并把结论落进缓存。
   * 安装 / 升级这类会改变安装情况的动作必须走这里：缓存不刷新的话，下次启动铺给用户的
   * 还是上一次的旧结论（装好了却显示没装）。它们同时要给 force —— 验收不能复用
   * 安装开始之前那一趟的结论。
   */
  const detectFresh = async (env: CliEnv, force = false): Promise<CliStatus[]> => {
    const statuses = await detectAll(env, force)
    const unreachable = env.runtime === 'wsl' && (!env.home || Boolean(env.resolveError) || statuses.every((s) => s.envUnavailable))
    if (!unreachable) {
      writeCache(env, statuses)
    }
    return statuses
  }

  /** 首屏口径：有没有新版用上一次查到的值（过期就不给），不发网络、不起子进程 */
  const withCachedLatest = (statuses: CliStatus[]): CliStatus[] => {
    const latest = readLatest()
    const now = Date.now()
    return statuses.map((status) => {
      const hit = latest[status.id]
      return applyLatest(status, hit && now - hit.at < LATEST_TTL ? hit.version : undefined)
    })
  }

  /** 异步补远端版本号：网络与原生升级核对都在这趟里，落盘后推一次完整状态给面板 */
  const refreshLatest = async (env: CliEnv, statuses: CliStatus[]): Promise<void> => {
    const full = await attachLatest(statuses)
    const at = Date.now()
    const latest = readLatest()
    for (const status of full) {
      if (status.latestVersion) latest[status.id] = { version: status.latestVersion, at }
    }
    writeLatest(latest)
    const unreachable = env.runtime === 'wsl' && (!env.home || Boolean(env.resolveError) || full.every((s) => s.envUnavailable))
    if (!unreachable) {
      writeCache(env, full)
    }
    if (panelEnv && envKey(panelEnv) === envKey(env)) send(CH.cliStatusChanged, detail(env, full))
  }

  /** 一个环境的完整刷新：探测 → 补版本号 → 落缓存 → 推面板 */
  const refreshEnv = async (env: CliEnv): Promise<void> => {
    try {
      await refreshLatest(env, await detectFresh(env))
    } catch (error) {
      console.error('后台刷新 CLI 状态失败', error)
    }
  }

  /**
   * 把所有环境刷一遍：Windows 常驻 + 当前选中的发行版。
   * 同一环境的并发探测在 detectAll 里合并，所以这趟不会跟面板首屏、托管 hooks 重复起子进程。
   */
  const refreshAllEnvs = (): void => {
    void (async () => {
      try {
        const cfg = loadConfig()
        for (const env of await allEnvs(cfg.terminal, cfg.wslDistro)) await refreshEnv(env)
      } catch (error) {
        console.error('批量刷新 CLI 状态失败', error)
      }
    })()
  }

  ipcMain.handle(CH.cliDetect, async (_e, request?: CliDetectRequest) => {
    const isForce = request?.force === true
    if (isForce) {
      invalidateWslEnv(request?.wslDistro)
      invalidateCliResolved()
    }
    const env = await detectEnv(request)
    panelEnv = env
    const cached = isForce ? null : readCache(env)
    if (cached) {
      // 有缓存先把结论返回让面板立刻有内容，探测与查新版本都在后台补
      const result = detail(env, withCachedLatest(cached))
      Promise.resolve().then(() => refreshEnv(env))
      return result
    }
    // 强制重新检测或一份缓存都没有：这趟必须等现场探测完成，并直接返回新鲜结果
    const statuses = await detectFresh(env, isForce)
    Promise.resolve().then(async () => {
      try {
        await refreshLatest(env, statuses)
      } catch (error) {
        console.error('后台查询最新版本失败', error)
      }
    })
    return detail(env, withCachedLatest(statuses))
  })
  ipcMain.handle(CH.cliManage, async (_e, request: { cli: CliId; action: 'install' | 'upgrade' }) => {
    const env = await detectEnv()
    return manageCli(request, () => detectFresh(env, true), env)
  })
  // 发行版内缺 Linux 版 Node.js 时的一键安装：装完 Node 可顺带续装那个本来要装的 CLI
  ipcMain.handle(CH.cliNodeInstall, async (_e, request: { cli?: CliId }) => {
    const env = await detectEnv()
    return installWslNode(env, request?.cli, () => detectFresh(env, true))
  })
  // 模型测试：起一次 CLI 子进程拿结果，失败原因一律回给渲染层展示
  ipcMain.handle(
    CH.cliModelTest,
    async (_e, req: { cli: CliId; model: string; reasoningEffort?: string; contextWindow?: number }) =>
      testCliModel(
        {
          cli: req.cli,
          model: typeof req.model === 'string' ? req.model : '',
          reasoningEffort: typeof req.reasoningEffort === 'string' ? req.reasoningEffort : undefined,
          contextWindow: typeof req.contextWindow === 'number' ? req.contextWindow : undefined
        },
        await detectEnv()
      )
  )
  // 模型检测：执行各 CLI 适配器声明的官方列模型命令，获取可用模型列表
  ipcMain.handle(CH.cliDetectModels, async (_e, cli: CliId) =>
    detectCliModels(cli, await detectEnv())
  )

  // ---- 会话：进入主界面（主终端） ----
  // 定时任务没有渲染层调用方，用 event=null 复用同一套启动逻辑；此时不允许跨目录便签，也不抢焦点
  const sessionStartHandler = async (
    event: Electron.IpcMainInvokeEvent | null,
    payload: SessionStartPayload,
    /** 手机端发布任务时置 true：让桌面主窗口弹出并切到该会话；定时任务与 IPC 启动不传 */
    opts?: { focusDesktop?: boolean }
  ): Promise<{ sessionId: string }> => {
      if (payload.allowCrossDirNotes === true) {
        const win = getWin()
        if (!event || !win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('不允许从此窗口跨目录发送便签')
        if (!payload.noteIds?.length || !payload.initialPrompt?.trim() || payload.resumeSessionId) throw new Error('请选择待执行便签并新建会话')
      }
      const cfg = loadConfig()
      // 恢复旧对话时按历史记录回到原编排；界面不需要重复传 flowId
      const resumePrior = payload.resumeSessionId
        ? history.list().find((item) => item.nativeSessionId === payload.resumeSessionId)
        : undefined
      const requestedFlowId = typeof payload.flowId === 'string' ? payload.flowId.trim() : ''
      const flowId = (payload.resumeSessionId ? resumePrior?.flowId?.trim() || requestedFlowId : requestedFlowId) || ''
      const flow = flowId ? cfg.flows.find((item) => item.id === flowId) : undefined
      // 编排会话的主 CLI 不接收任务正文：任务名优先用渲染层按便签算好的结构化字段，
      // 老调用方没有该字段时才退回正文首行，最后兜流程名。
      const flowTask = flow
        ? flowTaskName(payload.flowTask) || flowTaskName(payload.initialPrompt) || `编排：${flow.name}`
        : undefined
      // 编排被删掉了：新会话直接报错；恢复旧对话则降级为普通会话，不能因为一张图把对话锁死
      if (flowId && !flow && !payload.resumeSessionId) throw new Error(`编排不存在或已被删除：${flowId}`)
      if (flowId && !flow) console.warn(`编排 ${flowId} 已不存在，本次恢复按普通会话继续`)

      // 团队与编排互斥：编排已带流程时，团队不再生效
      const requestedTeamId = typeof payload.teamId === 'string' ? payload.teamId.trim() : ''
      const teamId = flowId ? '' : ((payload.resumeSessionId ? resumePrior?.teamId?.trim() || requestedTeamId : requestedTeamId) || '')
      const team = teamId ? (cfg.teams ?? []).find((item) => item.id === teamId) : undefined
      // 团队被删掉了：新会话直接报错；恢复旧对话降级为普通会话，不能因为团队配置把旧对话锁死
      if (teamId && !team && !payload.resumeSessionId) throw new Error(`CLI 团队不存在或已被删除：${teamId}`)
      if (teamId && !team) console.warn(`CLI 团队 ${teamId} 已不存在，本次恢复按普通会话继续`)
      // 团队成员被删/主 CLI 失效时不拦恢复，但要退出团队模式，避免把坏名册注入进去
      const teamErrors = team ? validateTeam(team, { profileIds: cfg.cliConfigs.map((item) => item.id) }) : []
      const activeTeam = team && teamErrors.length === 0 ? team : undefined
      if (team && !activeTeam) {
        if (!payload.resumeSessionId) throw new Error(`团队校验未通过：${teamErrors.join('；')}`)
        console.warn(`CLI 团队 ${team.id} 校验未通过，本次恢复按普通会话继续：${teamErrors.join('；')}`)
      }
      // 新会话的主 CLI 由启动面板选择（编排的开始节点只是流程入口）；团队模式由团队配置锁定；恢复旧会话沿用原档案
      const teamStart = activeTeam && !payload.resumeSessionId ? activeTeam.mainProfileId?.trim() : undefined
      const workDir = payload.workDir?.trim() ?? ''
      // 目录没了 node-pty 只会抛一句看不懂的 spawn 错误，这里先拦住
      if (!workDir || workDir === DEFAULT_NOTES_DIR || !existsSync(resolve(workDir))) throw new Error(`工作目录不存在：${workDir || '（未选择）'}`)
      // 子项目只在提示词里出现：去重、排除主项目与便签占位目录，目录不存在就不让它悄悄混进提示词
      const dirKey = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase()
      const workKey = dirKey(workDir)
      const seenExtra = new Set<string>()
      const extraWorkDirs: string[] = []
      for (const raw of payload.extraWorkDirs ?? []) {
        const dir = typeof raw === 'string' ? raw.trim() : ''
        if (!dir || dir === DEFAULT_NOTES_DIR) continue
        const key = dirKey(dir)
        if (key === workKey || seenExtra.has(key)) continue
        if (!existsSync(resolve(dir))) throw new Error(`子项目目录不存在：${dir}`)
        seenExtra.add(key)
        extraWorkDirs.push(dir)
      }
      if (payload.noteIds !== undefined) notes.validateSelection(workDir, payload.noteIds, payload.allowCrossDirNotes === true)
      const startProfileId = teamStart || payload.profileId
      let profile = cfg.cliConfigs.find((item) => item.id === startProfileId)
      if (!profile) throw new Error(`未知 CLI 设置：${startProfileId}`)

      // 恢复会话时，必须以此会话原本的 CLI 启动，严禁跨 CLI 错乱恢复
      if (payload.resumeSessionId && resumePrior && resumePrior.cli !== profile.cli) {
        const match = cfg.cliConfigs.find((p) => p.cli === resumePrior.cli)
        if (match) {
          console.warn(`继续会话纠正：原会话 CLI 为 ${resumePrior.cli}，传入档案为 ${profile.cli}，已自动纠正为 ${resumePrior.cli} 档案`)
          profile = match
        } else {
          throw new Error(`继续会话失败：此会话原本由 ${resumePrior.cli} 创建，当前未找到该 CLI 的可用配置`)
        }
      }
      // 编排在服务端再校验一遍：配置可能来自旧版本或被手改过，坏图不能让终端白起。
      // 恢复会话以快照为准（engine 负责读 snapshot.json），当前配置被改坏不该拦住旧对话。
      if (flow && !payload.resumeSessionId) {
        const errors = validateFlow(flow, { cliIds: cfg.cliConfigs.map((item) => item.id) })
        if (errors.length > 0) throw new Error(`编排校验未通过：${errors.join('；')}`)
      }

      const adapter = getAdapter(profile.cli)
      if (!adapter) throw new Error(`未知 CLI：${profile.cli}`)
      // 启动环境跟随终端选择：WSL 终端里必须用发行版内的原生安装，Windows 路径敲进 bash 只会报错
      const env = await detectEnv({ terminal: cfg.terminal, wslDistro: cfg.wslDistro })
      if (env.resolveError) throw new Error(env.resolveError)
      const dialect = await dialectOf(env)
      const bin = await getCliBin(profile.cli, env)
      if (!bin) throw new Error(`未检测到 ${envLabelOf(env)} 内的 ${adapter.label}，请先在该环境安装`)
      const model = profile.model?.trim() ?? ''
      const profilesById = new Map(cfg.cliConfigs.map((item) => [item.id, item]))
      const pickMany = (ids: string[]) =>
        ids.map((id) => profilesById.get(id)).filter((item): item is NonNullable<typeof item> => !!item)
      // 团队注入与 taskAssignments.team 用同一份档案快照：成员显示名、模型与擅长类型一次解析好
      const teamMembers = activeTeam
        ? activeTeam.members.flatMap((member) => {
            const memberProfile = profilesById.get(member.profileId)
            if (!memberProfile) return []
            const memberAdapter = getAdapter(memberProfile.cli)
            return [{
              profileId: memberProfile.id,
              label: memberAdapter
                ? profileLabel(
                    memberProfile,
                    memberAdapter.label,
                    permissionLabelOf(memberAdapter.permissionOptions, memberProfile.permissionMode)
                  )
                : memberProfile.cli,
              model: memberProfile.model,
              specialties: member.specialties
            }]
          })
        : []
      const taskAssignments = {
        design: pickMany(cfg.launch.designCliIds),
        // 编排会话由流程图显式指定目标，不再受「代码编写/检查」默认档案限制
        write: flow ? cfg.cliConfigs : pickMany(cfg.launch.codeWriterCliIds),
        review: flow ? cfg.cliConfigs : pickMany(cfg.launch.codeReviewCliIds),
        // 团队会话：主 CLI 自主调度时只允许拉起名册里的成员
        team: pickMany(activeTeam?.members.map((member) => member.profileId) ?? []),
        custom: Object.fromEntries(cfg.commands
          .filter((command) => command.enabled && !command.builtinKind && command.allowChildClis === true)
          .map((command) => [command.id, pickMany(command.childCliIds ?? [])]))
      }

      // 1) 保证 bridge 就绪 2) 按本次启动/恢复的 CLI 增删对应 commands（不扩散至无关 CLI）
      await startBridge(bridgeHandlers)
      await syncSkills(cfg, [profile.cli], [], { onlyExplicit: true })

      // 启动注入只给主终端；子 CLI 由 review/runner 拉起，不带。
      // 会话 id 先定下来：注入里的发布地址要用它，终端创建也用它，两边必须是同一个。
      if (payload.resumeSessionId && terminals.sessions().some((session) =>
        session.cli === profile.cli && session.nativeSessionId === payload.resumeSessionId)) {
        throw new Error('该原生会话仍在运行，请返回已有终端，不能重复恢复')
      }
      if (payload.allowCrossDirNotes === true) notes.validateSelection(workDir, payload.noteIds!, true)
      const termId = randomUUID()
      const prior = payload.resumeSessionId ? history.list().find((item) =>
        item.cli === profile.cli && item.nativeSessionId === payload.resumeSessionId) : undefined
      // 恢复旧对话时，显式传入的新任务名优先于历史名；没传才沿用原任务名，
      // 避免派生的「编排：流程名」覆盖旧名，也避免换便签重跑后历史仍显示上一次的任务。
      const nextFlowTask = flow
        ? (flowTaskName(payload.flowTask) ? flowTask : prior?.flowTask || flowTask)
        : undefined
      const workspaceSessionId = prior?.workspaceSessionId ?? prior?.sessionId ?? termId
      ensureSessionWorkspace(workDir, workspaceSessionId)
      // 端口兜底：历史会话里的旧端口已失效，注入让 CLI 连不上时读这份文件取当前地址
      writeBridgeInfo(workDir, bridgeUrl())
      // 会话级「不纳入长期记忆」要在注入组装前解析：默认开启的自主总结 / 评价 / 写入协议
      // 都必须在会话关闭时一并撤掉，否则 AI 仍会归档、登记，与「不纳入」的承诺冲突。
      const sessionMemoryOn = (payload.memoryEnabled ?? prior?.memoryEnabled) !== false
      // CLI 精简要按启动环境（PowerShell / WSL）生成命令，渲染层拿不到最终方言，统一在这里组装
      const optimizeTarget = !payload.resumeSessionId ? payload.memoryOptimize : undefined
      // 用户画像必须逐条确认，不参与整组精简；渲染层已不提供入口，这里再拦一道防手改请求
      if (optimizeTarget?.target === 'entries' && (optimizeTarget as { kind?: string }).kind === 'user') {
        throw new Error('用户画像不支持整组精简，请在记忆页逐条维护')
      }
      // 复盘/精简会话自身不能再被评价、写记忆、再精简，否则会循环污染记忆库
      const isMemorySummary =
        payload.isMemorySummary === true ||
        (typeof payload.initialPrompt === 'string' &&
          (payload.initialPrompt.includes('【长期记忆专用存储库物理路径') ||
           payload.initialPrompt.includes('【核心总结准则与防错铁律】') ||
           payload.initialPrompt.includes('【核心复盘准则与防错铁律】') ||
           payload.initialPrompt.includes('全方位复盘与长期记忆知识沉淀') ||
           payload.initialPrompt.includes('流式复盘与知识沉淀')))
      // 气泡协议只在该 CLI 环境真能访问到 bridge 时注入；WSL 探测失败就整段不加，节点照常执行
      const bubbleBridge = flow
        ? env.runtime === 'wsl' && !(await probeBridgeFromWsl(env, bridgePort())).ok
          ? undefined
          : { url: bridgeUrl(), dialect }
        : undefined
      // 编排现场必须在终端创建前写好：启动注入与首个节点文档都要能从会话目录读到
      let flowState: FlowRunState | null = null
      if (flow) {
        // 接住返回值：resume 时注入要按快照判断有没有 summary 节点，不能用当前配置
        flowState = flowEngine.prepareSession({
          workspaceSessionId,
          workDir,
          flow,
          isResume: !!payload.resumeSessionId,
          inputPrompt: payload.initialPrompt,
          extraWorkDirs,
          bubbleBridge
        })
      }
      repairWorktreeGitDir(workDir)
      for (const extraDir of extraWorkDirs) repairWorktreeGitDir(extraDir)
      const sessionDir = workspaceRelativePath(workspaceSessionId)
      const present = cfg.injections.find((item) => item.builtinKind === 'present' && item.enabled)
      const rename = cfg.injections.find(
        (item) => (item.builtinKind === 'rename' || item.builtinKind === 'taskname') && item.enabled
      )
      const shouldInjectRename = rename && (
        !rename.targetClis ||
        rename.targetClis.length === 0 ||
        rename.targetClis.includes(profile.cli)
      )
      // 子项目不在当前工作目录里：把绝对路径写进系统提示（反斜杠换成 /，命令行带 backslash 会被 shell 吃掉）
      const subPrompt = extraWorkDirs.length > 0
        ? `本次任务同时关联以下子项目目录（绝对路径）：${extraWorkDirs.map((d) => d.replace(/\\/g, '/')).join('、')}。主项目就是当前工作目录 ${workDir.replace(/\\/g, '/')}；子项目不在当前工作目录内，需要读写它们的文件时直接用上面的绝对路径，不要 cd 过去，也不要把它们当作当前工作目录。`
        : ''
      const memoryEnabled = cfg.memory?.enabled === true
      const memoryWriteEnabled = memoryInjectionEnabled(cfg) && sessionMemoryOn && !optimizeTarget && !isMemorySummary
      // 自主评价随长期记忆总开关与会话记忆开关生效；条目内联进注入，配置被清空时回落默认四条。
      // 编排会话的主 CLI 只做调度、不碰业务代码，评价条目（是否检查出问题/帮助开发）必然失真；
      // 复盘与精简会话本身就在整理记忆，同样不能自我评价，因此只给普通会话与团队会话注入。
      const memoryFeedbackEnabled =
        memoryEnabled && sessionMemoryOn && cfg.memory?.feedback?.enabled === true && !flow && !isMemorySummary && !optimizeTarget
      // AI 自主总结独立开关，默认开启；编排 / 复盘 / 精简会话不注入，口径与自主评价一致
      const memoryAutoSummaryEnabled =
        memoryEnabled && sessionMemoryOn && cfg.memory?.feedback?.autoSummary !== false && !flow && !isMemorySummary && !optimizeTarget

      // agy 没有 --append-system-prompt，注入落在它每次会话都会加载的全局 rules 文件里；
      // 那份文件对该 CLI 的所有会话生效，所以只写用户画像，避免把本项目的规则带进别的项目。
      const memorySnapshot = memoryEnabled
        ? buildMemorySnapshot(cfg, workDir, adapter.rulesFile ? 'user' : 'full')
        : undefined
      const extraPrompt = [
        `本会话目录是 ${sessionDir}，已在工作目录下创建。所有临时文件、请求、审批和产出只写这里，requests、results、prompts 在其下。命令文档中的 <本会话目录> 必须替换为这个路径，不要扫描其他会话目录或旧的公共目录。`,
        subPrompt,
        buildChildControlInjection(bridgeUrl(), termId, dialect, sessionDir),
        present ? buildPresentInjection(bridgeUrl(), termId, dialect, sessionDir) : '',
        shouldInjectRename ? buildRenameInjection(bridgeUrl(), termId, dialect, sessionDir) : '',
        memoryEnabled ? buildMemoryInjection(memorySnapshot?.text ?? '', bridgeUrl(), workDir, dialect) : '',
        memoryWriteEnabled ? buildMemoryWriteInjection(bridgeUrl(), workDir, termId, dialect, sessionDir, cfg.memory?.prompts?.write) : '',
        memoryAutoSummaryEnabled
          ? buildMemoryAutoSummaryInjection(bridgeUrl(), workDir, termId, dialect, sessionDir, cfg.memory?.prompts?.autoSummary)
          : '',
        memoryFeedbackEnabled
          ? buildMemoryFeedbackInjection(bridgeUrl(), workDir, termId, dialect, sessionDir, cfg.memory?.prompts?.feedback)
          : '',
        flow
          ? buildFlowInjection(bridgeUrl(), termId, dialect, sessionDir)
          : activeTeam && teamMembers.length > 0
            ? buildTeamInjection(
                bridgeUrl(),
                termId,
                { name: activeTeam.name, prompt: activeTeam.prompt },
                teamMembers,
                dialect,
                sessionDir
              )
            : '',
        // 主 CLI 的气泡协议只在本轮快照确实含总结节点时注入；没有 summary 就用不上
        bubbleBridge && flowState?.flow?.nodes.some((node) => node.kind === 'summary')
          ? buildFlowBubbleProtocol(bubbleBridge.url, termId, sessionDir, dialect, profile.id)
          : ''
      ].filter(Boolean).join(' ')
      // 没有 --append-system-prompt 的 CLI（agy）改走它会自动加载的那份用户级规则文件：
      // 内容照样是本次会话的这份，只是落点从命令行换成了 md（见 skills/rules.ts 的整块替换策略）
      writeCliRules(adapter, env.home, extraPrompt)

      // 层1 投递：正文写进工作目录内的临时文件，命令行只带引导语和相对路径。
      // 适配器没声明 initialPromptArgs 时退回粘贴链路（autoPrompt 照旧）。
      const initialPrompt = payload.initialPrompt?.trim() || undefined
      // 团队界面的开始节点要回看入口提示词：新建团队会话时留一份原文，resume 不覆盖旧文件
      if (!payload.resumeSessionId && activeTeam && initialPrompt) {
        try {
          const dir = join(workDir, workspaceRelativePath(workspaceSessionId))
          mkdirSync(dir, { recursive: true })
          const file = join(dir, 'entry.md')
          writeFileSync(`${file}.tmp`, initialPrompt, 'utf-8')
          renameSync(`${file}.tmp`, file)
        } catch (error) {
          console.error('写团队入口提示词失败', error)
        }
      }
      // 编排会话的主 CLI 只负责调度：任务正文不投给它，改由引擎写成流程输入文档交给节点子 CLI
      const optimizePrompt = optimizeTarget
        ? buildMemoryOptimizePrompt({
            bridgeUrl: bridgeUrl(),
            workDir,
            sessionDir,
            dialect,
            target: optimizeTarget,
            projectMemoryDir: resolveProjectMemoryDir(cfg, workDir),
            sessionId: workspaceSessionId
          })
        : ''
      const mainPrompt = flow ? undefined : (optimizePrompt || initialPrompt)
      const promptFile =
        mainPrompt && adapter.delivery?.initialPromptArgs ? writePromptFile(workDir, mainPrompt, workspaceSessionId) : undefined
      // 原生 id 与启动行一起定下来，别在中间留可失败的 await
      const launch = buildLaunch(
        adapter,
        bin,
        model,
        profile.permissionMode,
        payload.resumeSessionId,
        extraPrompt,
        promptFile ? { file: promptFile.rel, lead: PROMPT_LEAD } : undefined,
        // 上报扩展只在开了「任务上报」时才挂进命令行（pi 这类没有 settings hooks 的 CLI）
        cfg.agentHooks.enabled ? piExtensionPath(env) : undefined,
        tuningOf(profile)
      )
      // 精简会话的启动提示词里带着 sessionId，AI 可能在 create 返回后立刻回写，
      // 所以授权先登记、起不来再撤销，避免抢在登记前被安全阀拦下。
      if (optimizeTarget) grantMemoryOptimize(workspaceSessionId, workDir, optimizeTarget)
      let info
      try {
        const sessionLabel = profileLabel(profile, adapter.label, permissionLabelOf(adapter.permissionOptions, profile.permissionMode))
        const mainEnv = {
          ...ssh.createMainEnv(termId, workDir, sessionLabel, bridgeUrl()),
          ...database.createMainEnv(termId, workDir, sessionLabel)
        }
        info = await terminals.create({
          id: termId,
          workspaceSessionId,
          role: 'main',
          mainEnv,
          profileId: profile.id,
          permissionMode: profile.permissionMode,
          label: profileLabel(
            profile,
            adapter.label,
            permissionLabelOf(adapter.permissionOptions, profile.permissionMode)
          ),
          cli: profile.cli,
          model: model || undefined,
          workDir,
          extraWorkDirs,
          shell: cfg.terminal,
          wslDistro: cfg.wslDistro,
          cliHome: env.home,
          initialCommand: writeBootScript(workDir, workspaceSessionId, toShellLine(launch.args, cfg.terminal), cfg.terminal),
          concealBoot: true,
          nativeSessionId: launch.nativeSessionId,
          // 接旧对话时把它手动改过的名称一起带过来，否则改名只在历史里看得见
          manualName: prior?.manualName,
          handshake: adapter.startupHandshake,
          delivery: adapter.delivery,
          // 层1 时这里只作指纹用，不再往输入框粘贴
          autoPrompt: mainPrompt,
          promptFile: promptFile?.abs,
          flowId: flow?.id,
          // 恢复旧会话没有显式新任务名时沿用原记录；编排已删除则留空，别把旧任务名带进普通会话
          flowTask: nextFlowTask,
          teamId: activeTeam?.id,
          taskAssignments
        })
      } catch (error) {
        // 终端没起来（shell 不可用、pty spawn 失败）时临时文件不能留在用户仓库里
        removePromptFile(promptFile?.abs)
        if (flow) flowEngine.discard(workspaceSessionId)
        memoryOptimizeGrants.delete(workspaceSessionId)
        ssh.revokeMain(termId)
        database.revokeMain(termId)
        throw error
      }
      if (isMemorySummary) {
        memorySummaryTermIds.add(termId)
      }
      // sessionMemoryOn 已在注入组装前解析：写历史与启动登记共用同一个值，避免两处口径分叉。
      if (!sessionMemoryOn) memoryDisabledTermIds.add(termId)

      history.recordStart(info, {
        permissionMode: profile.permissionMode,
        resumedFrom: payload.resumeSessionId,
        isMemorySummary,
        memoryEnabled: sessionMemoryOn,
        // 编排 / 团队已删除时用空串覆盖旧值，否则历史会一直指向不存在的配置
        flowId: flow?.id ?? (payload.resumeSessionId ? '' : undefined),
        // 与 flowId 同口径：恢复时编排已不存在就清空旧任务名，让历史回退到原生标题
        flowTask: flow ? nextFlowTask : payload.resumeSessionId ? '' : undefined,
        teamId: activeTeam?.id ?? (payload.resumeSessionId ? '' : undefined)
      })
      // 明确「不纳入长期记忆」的会话不登记：否则待总结清单、侧栏计数与概览都会把它算进去
      if (info.nativeSessionId && sessionMemoryOn) {
        try {
          registerSession(cfg, {
            id: info.nativeSessionId,
            workDir: info.workDir,
            startedAt: Date.now(),
            status: isMemorySummary ? 'skipped' : 'pending',
            title:
              prior?.manualName ||
              nextFlowTask ||
              prior?.title ||
              prior?.initialQuery ||
              (optimizeTarget
                ? '长期记忆精简归档'
                : isMemorySummary
                  ? '长期记忆复盘归档'
                  : info.nativeSessionId),
            cli: info.cli,
            nativeSessionId: info.nativeSessionId
          })
        } catch {
          // 容错防崩
        }
      }
      if (prior) runner.reparentChildren(prior.sessionId, info.id, workspaceSessionId)
      // 历史记录先落，再让引擎开工：首个子任务的结果要挂到这条主会话下面
      if (flow) flowEngine.attach(workspaceSessionId, info.id)
      if (payload.noteIds?.length) {
        try {
          notes.bindExecution(payload.noteIds, { workspaceSessionId, cli: profile.cli, profileId: profile.id })
        } catch (error) {
          // PTY 已创建，便签持久化失败不能让调用方误判启动失败并再次拉起。
          console.error('会话已启动，但关联便签最近执行失败', { sessionId: info.id, error })
          void Promise.resolve().then(() => dialog.showMessageBox({
            type: 'warning',
            title: '便签关联未保存',
            message: 'CLI 会话已启动，但未能保存便签的最近执行关联。',
            detail: '请继续使用已启动的终端，不要重复启动。便签仍可能指向上一次执行，请检查便签存储目录权限与磁盘空间。',
            buttons: ['知道了']
          })).catch((error: unknown) => console.error('显示便签关联警告失败', error))
        }
      }
      // 主终端一拉起就开始盯着工作目录的 git 变更
      changes.track(workDir)
      // 便签窗口这类独立窗口、以及手机端发布的任务，都要让桌面主窗口弹出并切到该会话：
      // 统一到这一处判定，避免同一优先级在多处各写一套（定时任务 event=null 且不传 opts，保持后台不抢焦点）。
      const mainWin = getWin()
      const focusFromOtherWindow = Boolean(event && mainWin && event.sender !== mainWin.webContents)
      const shouldFocus = Boolean(mainWin) && (focusFromOtherWindow || opts?.focusDesktop === true)
      if (shouldFocus && mainWin) {
        if (mainWin.isMinimized()) mainWin.restore()
        mainWin.show()
        mainWin.focus()
        mainWin.webContents.send(CH.sessionFocus, { sessionId: info.id, workDir, cli: profile.cli, profileId: profile.id })
      }
      return { sessionId: info.id }
  }
  ipcMain.handle(CH.sessionStart, (event, payload: SessionStartPayload) => sessionStartHandler(event, payload))

  // ---- 手机端独立服务：监听局域网固定端口，提供移动端页面与开放接口 ----
  /** 首次启动生成访问口令并落盘：不能放 normalizeMobile，否则每次 loadConfig 都会变 */
  const ensureMobileToken = (): void => {
    const cfg = loadConfig()
    if (!cfg.mobile.token) {
      cfg.mobile.token = randomUUID()
      saveConfig(cfg)
    }
  }
  ensureMobileToken()

  /** 产出按会话 id 存放：全局视图要合并所有活会话与历史会话名下已知的产出 */
  const outputSessionIds = (): string[] => {
    const ids = new Set<string>()
    for (const session of terminals.sessions()) {
      ids.add(session.id)
      if (session.workspaceSessionId) ids.add(session.workspaceSessionId)
    }
    for (const record of history.list()) {
      ids.add(record.sessionId)
      if (record.workspaceSessionId) ids.add(record.workspaceSessionId)
    }
    return [...ids]
  }
  const allOutputBundles = (sessionId?: string): OutputBundle[] => {
    if (sessionId) return outputs.list(sessionId)
    const seen = new Set<string>()
    const list: OutputBundle[] = []
    for (const id of outputSessionIds()) {
      for (const bundle of outputs.list(id)) {
        if (seen.has(bundle.id)) continue
        seen.add(bundle.id)
        list.push(bundle)
      }
    }
    return list.sort((a, b) => b.createdAt - a.createdAt).slice(0, 30)
  }
  // artifactId 全局唯一：按请求的 sessionId 找不到时，在已知会话里反查所属会话再读一次
  const readOutput = (sessionId: string, artifactId: string): ReturnType<OutputStore['read']> => {
    try {
      return outputs.read(sessionId, artifactId)
    } catch {
      for (const id of outputSessionIds()) {
        if (id === sessionId) continue
        try {
          return outputs.read(id, artifactId)
        } catch {
          // 继续找下一个会话
        }
      }
      throw new Error('输出文件不存在')
    }
  }

  const mobileHandlers: MobileHandlers = {
    config: () => loadConfig(),
    sessions: () => decorateSessions(terminals.sessions()),
    history: () => history.list(),
    notes: () => notes.list(),
    transcript: (req) => readTranscript(req),
    outputs: (sessionId) => allOutputBundles(sessionId),
    output: (sessionId, artifactId) => readOutput(sessionId, artifactId),
    videoPath: (sessionId, artifactId) => {
      const bundle = outputs.list(sessionId).find((item) => item.artifacts.some((a) => a.id === artifactId))
      const artifact = bundle?.artifacts.find((item) => item.id === artifactId)
      return artifact?.media === 'video' ? outputs.locate(sessionId, artifactId) : undefined
    },
    readAsset: (sessionId, artifactId, src) => outputs.readAsset(sessionId, artifactId, src),
    notesAdd: (input) => notes.add(input),
    notesUpdate: (input) => notes.update(input),
    notesRemove: (id) => notes.remove(id),
    // 手机端发布：沿用定时任务同款后台启动路径，但带 focusDesktop 让桌面自动弹出并切到该会话
    launch: (input) => sessionStartHandler(null, {
      workDir: input.workDir,
      profileId: input.profileId,
      initialPrompt: input.initialPrompt,
      noteIds: input.noteIds,
      flowId: input.flowId,
      teamId: input.teamId,
      flowTask: input.flowTask
    }, { focusDesktop: true }),
    kill: (sessionId) => terminals.kill(sessionId),
    // 手机端对话输入：必须走 sendChatMessage（粘贴正文 + 单独回车），
    // 直接用 terminals.write 把「正文+\r」一次写进去，TUI 会把回车当换行吞掉，消息停在输入框
    input: (sessionId, data) => terminals.sendChatMessage(sessionId, data),
    onStatus: (status) => send(CH.mobileStatusChanged, status),
    tunnelUrl: () => tunnelState(loadConfig()).publicUrl
  }
  /** 配置里手机端段变化后重启服务：失败不抛（端口占用是预期状态，不能阻断 configSet） */
  function restartMobile(): Promise<void> {
    // 不要先同步 stopMobile：doStart 内的 closeCurrent 会等旧 server 真正释放端口再 listen，
    // 同步 close 后立即 listen 同端口会自撞 EADDRINUSE。
    return startMobile(mobileHandlers)
  }

  /**
   * 手机端配置变化后同步隧道：关掉开关就杀进程；端口换了按新端口重连；
   * 刚打开开关但工具还没装时保持安静，绝不擅自下载 50MB。
   */
  function syncTunnel(previous: MobileConfig, next: MobileConfig): void {
    // 服务关了或端口没监听成功：隧道指向空端口没有意义，直接收掉
    if (!next.enabled || !mobileStatus().ok) {
      if (tunnelRunning()) void stopTunnel()
      return
    }
    if (next.tunnel?.enabled !== true) {
      if (tunnelRunning()) void stopTunnel()
      return
    }
    if (tunnelRunning()) {
      if (previous.port === next.port) return
      const targetPort = next.port
      void stopTunnel().then(() => {
        // stop 最长 4 秒才落地，期间用户可能又改端口、关开关或关服务；
        // 这里必须重读最新配置，不能拿旧快照把隧道重新拉起来
        const now = loadConfig()
        if (!now.mobile.enabled || now.mobile.tunnel?.enabled !== true) return
        if (now.mobile.port !== targetPort || !mobileStatus().ok) return
        void startTunnel(targetPort)
      })
      return
    }
    // 开关从关到开是明确意图：现场重探一次，避免 30 秒缓存把刚装好的工具挡掉；
    // 其它配置变化保持缓存，减少无谓的探测子进程
    const opening = previous.tunnel?.enabled !== true && next.tunnel?.enabled === true
    void resolveTunnelTool(opening).then((tool) => {
      if (!tool) return
      const now = loadConfig()
      if (!now.mobile.enabled || now.mobile.tunnel?.enabled !== true) return
      if (now.mobile.port !== next.port || !mobileStatus().ok) return
      void startTunnel(now.mobile.port)
    })
  }

  // 下载进度会连续回调：200ms 合并一次，避免每次 emit 都读配置 + 推 IPC
  let tunnelNotifyTimer: ReturnType<typeof setTimeout> | null = null
  function notifyTunnel(): void {
    if (tunnelNotifyTimer) return
    tunnelNotifyTimer = setTimeout(() => {
      tunnelNotifyTimer = null
      send(CH.mobileTunnelChanged, tunnelState(loadConfig()))
      notifyMobile('tunnel')
    }, 200)
  }
  setTunnelListener(notifyTunnel)

  const tunnelStateNow = (): MobileTunnelState => tunnelState(loadConfig())
  ipcMain.handle(CH.mobileTunnelInfo, () => tunnelStateNow())
  ipcMain.handle(CH.mobileTunnelInstall, async () => {
    await installTunnel()
    const cfg = loadConfig()
    // 装完顺手跑一次：用户点「安装并启动」就是现在要用
    if (tunnelInstalled() && cfg.mobile.tunnel?.enabled === true && mobileStatus().ok) {
      await startTunnel(cfg.mobile.port)
    }
    return tunnelStateNow()
  })
  ipcMain.handle(CH.mobileTunnelStart, async () => {
    const cfg = loadConfig()
    if (!mobileStatus().ok) {
      // 写进模块状态：否则离开页面再回来就只剩「已安装，未运行」，用户看不到原因
      markTunnelError('手机端服务未运行，请先启用手机端服务')
      return tunnelStateNow()
    }
    await startTunnel(cfg.mobile.port)
    return tunnelStateNow()
  })
  ipcMain.handle(CH.mobileTunnelStop, async () => {
    await stopTunnel()
    return tunnelStateNow()
  })

  // 机器人长连接：状态变化推渲染层，配置在启动时拉起，保存配置后按需重连
  setNotifyListener((status) => send(CH.notifyStatusChanged, status))
  ipcMain.handle(CH.notifyStatus, () => notifyStatus())
  ipcMain.handle(CH.notifyTest, (_e, kind: NotifyRobotKind) => {
    if (!NOTIFY_KINDS.includes(kind)) throw new Error('未知的通知渠道')
    return testNotify(kind)
  })
  configureNotify(loadConfig())

  // 随应用启动：配置开着且工具已装才拉起，启动失败只影响设置页状态，不阻断应用
  void startMobile(mobileHandlers).then(() => {
    const cfg = loadConfig()
    if (!cfg.mobile.enabled || cfg.mobile.tunnel?.enabled !== true || !mobileStatus().ok) return
    // 系统里可能已经装过 cloudflared（PATH / winget / MSI），先异步解析再决定是否拉起
    void resolveTunnelTool().then((tool) => {
      if (!tool) return
      const now = loadConfig()
      if (!now.mobile.enabled || now.mobile.tunnel?.enabled !== true || !mobileStatus().ok) return
      void startTunnel(now.mobile.port)
    })
  })
  ipcMain.handle(CH.mobileInfo, () => mobileInfo(loadConfig(), tunnelStateNow()))
  ipcMain.handle(CH.mobileResetToken, () => {
    const cfg = loadConfig()
    cfg.mobile.token = randomUUID()
    saveConfig(cfg)
    // 重启让服务换用新口令（旧链接立即失效），并推状态刷新页面
    void restartMobile()
    // 公网链接里带口令：重置后必须立刻推一次，桌面与手机地址条才不会继续显示旧 token
    notifyTunnel()
    return mobileInfo(loadConfig(), tunnelStateNow())
  })

  // ---- 定时任务：任务由数据目录独立落盘；到点后复用会话启动逻辑，后台拉起、不抢焦点 ----
  const scheduled = new ScheduledTaskService(
    send,
    (task) =>
      sessionStartHandler(null, {
        workDir: task.workDir,
        profileId: task.profileId,
        initialPrompt: task.prompt,
        memoryEnabled: task.memoryEnabled
      }),
    // 会话拉起只代表 pty 已创建；这里把终端 runtime 的投递失败原因交回调度器落盘
    (sessionId) => {
      const runtime = terminals.runtimeOf(sessionId)
      if (!runtime) return undefined
      if (runtime.phase === 'error') {
        return { state: 'failed', reason: runtime.message || '任务投递失败，请打开终端查看' }
      }
      if (runtime.phase === 'booting' || runtime.phase === 'delivering') return { state: 'pending' }
      return { state: 'ok' }
    }
  )
  scheduled.init()
  ipcMain.handle(CH.scheduleList, () => scheduled.list())
  ipcMain.handle(CH.scheduleSave, (_e, task: ScheduledTask) => scheduled.save(task))
  ipcMain.handle(CH.scheduleRemove, (_e, id: string) => scheduled.remove(id))
  ipcMain.handle(CH.scheduleRunNow, (_e, id: string) => scheduled.runNow(id))

  ipcMain.handle(CH.sessionList, () => decorateSessions(terminals.sessions()))

  // ---- CLI 编排：运行态查询与中断/继续/跳过/重试 ----
  // 优先取内存里的运行态；历史会话的运行上下文已卸载时按会话目录读归档。
  // 恢复过的会话历史里存的是旧 pty id，要用 workspaceSessionId 再兜一次才能对上仍在跑的上下文。
  const flowRunOf = (
    payload?: { sessionId?: string; workDir?: string; workspaceSessionId?: string } | null
  ): FlowRunState | null =>
    flowEngine.get(String(payload?.sessionId ?? '')) ??
    flowEngine.get(String(payload?.workspaceSessionId ?? '')) ??
    flowEngine.getArchived(String(payload?.workDir ?? ''), String(payload?.workspaceSessionId ?? ''))

  ipcMain.handle(CH.flowRunGet, (_e, payload: { sessionId?: string; workDir?: string; workspaceSessionId?: string }) =>
    flowRunOf(payload))
  ipcMain.handle(CH.flowControl, (_e, payload: { sessionId?: string; action?: FlowControlAction }) => {
    const action = payload?.action
    if (action !== 'interrupt' && action !== 'resume' && action !== 'skip' && action !== 'retry' && action !== 'complete') {
      throw new Error(`未知的编排操作：${String(action)}`)
    }
    return flowEngine.control(String(payload?.sessionId ?? ''), action)
  })
  ipcMain.handle(CH.flowUpdateNode, (_e, payload: { sessionId?: string; nodeId?: string; profileIds?: string[] }) => {
    if (!Array.isArray(payload?.profileIds)) throw new Error('缺少执行 CLI 列表')
    return flowEngine.updateNodeTargets(
      String(payload?.sessionId ?? ''),
      String(payload?.nodeId ?? ''),
      payload.profileIds.map((id) => String(id ?? ''))
    )
  })
  // 编排产出的结果文件是本地绝对路径，不能走 externalOpen（那里只放行 http/https）
  ipcMain.handle(CH.flowOpenOutput, async (_e, payload: { sessionId?: string; path?: string; workDir?: string; workspaceSessionId?: string }) => {
    const state = flowRunOf(payload)
    // 团队/历史会话可能拿不到内存或归档运行态：仍按调用方给的会话目录校验，不直接拒绝
    const workDir = state?.workDir ?? String(payload?.workDir ?? '').trim()
    const wsid = state?.workspaceSessionId ?? String(payload?.workspaceSessionId ?? '').trim()
    if (!workDir || !wsid) throw new Error('缺少会话目录信息，无法打开产出文件')
    const rawPath = String(payload?.path ?? '').trim()
    if (!rawPath) throw new Error('缺少产出文件路径')
    const base = resolve(workDir, workspaceRelativePath(wsid))
    // 绝对路径（子任务 resultFile）与相对路径统一换算后再做包含校验
    const target = isAbsolute(rawPath) ? resolve(rawPath) : resolve(base, rawPath)
    const inside = relative(base, target)
    // 只允许打开本次会话目录内的文件：结果文件与固定产出都落在这里
    if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
      throw new Error('只允许打开本次编排会话目录内的产出文件')
    }
    if (!existsSync(target) || !statSync(target).isFile()) throw new Error('产出文件不存在或已被删除')
    const error = await shell.openPath(target)
    if (error) throw new Error(`打开产出文件失败：${error}`)
  })
  ipcMain.handle(CH.flowAnswerBubble, (_e, payload: {
    sessionId?: string
    bubbleId?: string
    action?: 'answer' | 'dismiss'
    optionId?: string
  }) => {
    const action = payload?.action
    if (action !== 'answer' && action !== 'dismiss') throw new Error(`未知的气泡操作：${String(action)}`)
    return flowEngine.answerBubble({
      sessionId: String(payload?.sessionId ?? ''),
      bubbleId: String(payload?.bubbleId ?? ''),
      action,
      optionId: payload?.optionId ? String(payload.optionId) : undefined
    })
  })

  // ---- 会话历史与 transcript ----
  ipcMain.handle(CH.historyList, () => history.list())
  ipcMain.handle(CH.historyDelete, (_e, sessionId: string) => {
    const record = history.find(sessionId)
    const workspaceSessionId = record?.workspaceSessionId ?? record?.sessionId ?? sessionId
    history.remove(sessionId)
    if (workspaceSessionId) notes.unbindSession(workspaceSessionId)
  })
  ipcMain.handle(CH.sessionRename, (_e, payload: { sessionId?: string; name?: string }) =>
    renameSession(String(payload?.sessionId ?? ''), String(payload?.name ?? ''), true))
  ipcMain.handle(CH.sessionDiscover, async (_e, req: DiscoverReq) => {
    const mine = new Set<string>()
    for (const record of history.list()) {
      if (record.nativeSessionId) mine.add(`${record.cli}|${record.nativeSessionId}`)
      for (const child of record.children) {
        if (child.nativeSessionId) mine.add(`${child.cli}|${child.nativeSessionId}`)
      }
    }
    // Windows 与发行版各有各的会话目录：只扫一边，另一半的历史就凭空消失了
    const cfg = loadConfig()
    return discoverSessions(req, mine, await allEnvs(cfg.terminal, cfg.wslDistro))
  })
  ipcMain.handle(CH.transcriptRead, (_e, req: TranscriptReq) => readTranscript(req))

  // ---- 知识库：数据目录 prompts/ 下的 .md 文件，全部走异步读写 ----
  ipcMain.handle(CH.promptList, () => listPrompts())
  ipcMain.handle(CH.promptRead, (_e, name: string) => readPrompt(String(name ?? '')))
  ipcMain.handle(CH.promptCreate, (_e, payload: { name?: string; content?: string; tagIds?: string[] }) =>
    createPrompt({
      name: String(payload?.name ?? ''),
      content: payload?.content ?? '',
      tagIds: Array.isArray(payload?.tagIds) ? payload.tagIds.map((id) => String(id ?? '')) : []
    }))
  ipcMain.handle(CH.promptSave, (_e, payload: { name?: string; content?: string }) => {
    if (typeof payload?.content !== 'string') throw new Error('缺少提示词正文')
    return savePrompt({ name: String(payload?.name ?? ''), content: payload.content })
  })
  ipcMain.handle(CH.promptRename, (_e, payload: { from?: string; to?: string }) =>
    renamePrompt({ from: String(payload?.from ?? ''), to: String(payload?.to ?? '') }))
  ipcMain.handle(CH.promptDelete, (_e, name: string) => deletePrompt(String(name ?? '')))
  // 知识库浮窗：打开/切换文档、页面就绪后取走待打开的文档名
  ipcMain.handle(CH.promptWindowOpen, (_e, name: string) => openPromptWindow(String(name ?? '')))
  ipcMain.handle(CH.promptWindowTake, () => takePromptWindowTarget())
  // 关窗握手：浮窗页面写完未落盘内容后回执，主进程才真正关窗（有超时兜底）
  ipcMain.on(CH.promptWindowFlushed, () => notifyPromptWindowFlushed())
  ipcMain.handle(CH.promptSearch, (_e, query: unknown) => {
    if (typeof query !== 'string') throw new Error('搜索关键词必须是字符串')
    const text = query.trim()
    if (text.length > PROMPT_SEARCH_MAX_QUERY_LENGTH) {
      throw new Error(`搜索关键词不能超过 ${PROMPT_SEARCH_MAX_QUERY_LENGTH} 个字符`)
    }
    return searchPrompts(text)
  })
  ipcMain.handle(CH.promptTagList, () => listPromptTags())
  ipcMain.handle(CH.promptTagCreate, (_e, name: string) => createPromptTag(String(name ?? '')))
  ipcMain.handle(CH.promptTagRename, (_e, payload: { id?: string; name?: string }) =>
    renamePromptTag({ id: String(payload?.id ?? ''), name: String(payload?.name ?? '') }))
  ipcMain.handle(CH.promptTagDelete, (_e, id: string) => deletePromptTag(String(id ?? '')))
  ipcMain.handle(CH.promptSetTags, (_e, payload: { name?: string; tagIds?: string[] }) =>
    setPromptTags({
      name: String(payload?.name ?? ''),
      tagIds: Array.isArray(payload?.tagIds) ? payload.tagIds.map((id) => String(id ?? '')) : []
    }))
  ipcMain.handle(CH.promptHistoryList, (_e, name: string) => listPromptHistory(String(name ?? '')))
  ipcMain.handle(CH.promptHistoryRead, (_e, payload: { name?: string; id?: string }) =>
    readPromptHistory({ name: String(payload?.name ?? ''), id: String(payload?.id ?? '') }))
  ipcMain.handle(CH.promptHistoryRestore, (_e, payload: { name?: string; id?: string }) =>
    restorePromptHistory({ name: String(payload?.name ?? ''), id: String(payload?.id ?? '') }))

  // ---- 提示词格式优化：一次性 CLI 任务 + 待人工确认的覆盖 ----
  // 启动时扫描残留（running/applying → failed），之后每次状态变化都推摘要数组
  void initPromptOptimizer((list) => send(CH.promptOptimizeChanged, list)).catch((error: unknown) => {
    console.error('初始化提示词优化任务失败', error)
  })
  ipcMain.handle(CH.promptOptimizeStart, (_e, payload: { name?: string; profileId?: string }) => {
    const name = safePromptName(String(payload?.name ?? ''))
    const profileId = String(payload?.profileId ?? '').trim()
    if (!profileId) throw new Error('请选择要使用的 CLI 档案')
    return startPromptOptimize({ name, profileId })
  })
  ipcMain.handle(CH.promptOptimizeList, () => listPromptOptimizeJobs())
  ipcMain.handle(CH.promptOptimizeRead, (_e, id: string) => {
    const value = String(id ?? '').trim()
    if (!isPromptOptimizeJobId(value)) throw new Error('优化任务标识无效')
    return readPromptOptimizeJob(value)
  })
  ipcMain.handle(CH.promptOptimizeApply, (_e, payload: { id?: string; force?: boolean }) => {
    const id = String(payload?.id ?? '').trim()
    if (!isPromptOptimizeJobId(id)) throw new Error('优化任务标识无效')
    if (payload?.force !== undefined && typeof payload.force !== 'boolean') {
      throw new Error('force 参数必须是布尔值')
    }
    return applyPromptOptimize({ id, force: payload.force === true })
  })
  ipcMain.handle(CH.promptOptimizeDiscard, (_e, id: string) => {
    const value = String(id ?? '').trim()
    if (!isPromptOptimizeJobId(value)) throw new Error('优化任务标识无效')
    return discardPromptOptimize(value)
  })

  // ---- 便签：整表读、增改删清；主进程每次变更后整表推给渲染层 ----
  ipcMain.handle(CH.notesList, () => notes.list())
  ipcMain.on(CH.notesSelection, (event, payload: Parameters<typeof noteCapture.selectLocal>[0]) => {
    const win = getWin()
    if (disposed || !win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return
    noteCapture.selectLocal(payload)
  })
  ipcMain.handle(CH.notesReorder, (_e, payload: { workDir: string; ids: string[] }) => notes.reorder(payload.workDir, payload.ids))
  ipcMain.handle(CH.notesMove, (_e, payload: { id: string; workDir: string; beforeId?: string }) => notes.move(payload))
  // 便签独立窗口：打开（可带已有便签ID、正文与预选工作目录）、取走攒着的草稿
  ipcMain.handle(CH.noteWindowOpen, (_e, payload?: NoteWindowDraftPayload | string) => {
    openNoteWindow(payload)
  })
  ipcMain.handle(CH.noteDraftTake, () => takeNoteDraft())
  ipcMain.handle(CH.noteWindowPin, (_e, payload?: { pinned?: boolean }) => setNoteWindowPinned(payload?.pinned === true))
  ipcMain.handle(
    CH.notesAdd,
    (
      _e,
      payload: { workDir: string; kind: NoteKind; content: string; title?: string; remark?: NoteRemarkLink }
    ) => notes.add(payload)
  )
  ipcMain.handle(CH.notesUpdate, (_e, payload: { id: string; title?: string; content?: string; status?: NoteStatus }) =>
    notes.update(payload)
  )
  ipcMain.handle(CH.notesRemove, (_e, id: string) => notes.remove(id))
  ipcMain.handle(CH.notesClear, (_e, payload?: { workDir?: string }) => notes.clear(payload?.workDir))
  // 正文内图片：只读图片扩展名，渲染层拿到的是 dataUrl，不接触 file://
  ipcMain.handle(CH.notesInlineImage, (_e, payload?: { src?: string; workDir?: string }) =>
    readInlineImage(payload?.src ?? '', payload?.workDir)
  )
  ipcMain.handle(CH.notesSaveImage, () => saveClipboardImage())
  ipcMain.handle(CH.notesPaste, () => readClipboardForNote())
  // 打开/定位便签引用的文件：路径同样由主进程从便签表里取，渲染层只给 id
  ipcMain.handle(CH.notesOpenFile, async (_e, payload: { noteId: string; reveal?: boolean }) => {
    const note = notes.list().find((item) => item.id === payload.noteId)
    // remark 类取关联的产出文档（文件或网址）
    const raw = note ? noteFilePathOf(note) : null
    if (!note || !raw) throw new Error('这条便签没有可打开的文件')
    // 网址不能按本地路径补全，直接交给系统浏览器
    if (/^https?:\/\//i.test(raw.trim())) {
      await shell.openExternal(raw.trim())
      return
    }
    // 与预览共用同一套解析：换行、引号、file://、WSL 路径与相对路径都在这里收口
    const target = resolveNotePath(raw, { workDir: note.workDir, distro: loadConfig().wslDistro })
    if (!target) throw new Error('这条便签的文件路径为空')

    if (payload.reveal) {
      if (existsSync(target)) {
        shell.showItemInFolder(target)
        return
      }
      // 文件已被移走时退化为打开所在目录；目录也没了才报错（否则点击毫无反应）
      const parent = dirname(target)
      if (existsSync(parent)) {
        const message = await shell.openPath(parent)
        if (message) throw new Error(message)
        return
      }
      throw new Error(`文件与所在目录都不存在：${target}`)
    }
    if (!existsSync(target)) throw new Error(`文件不存在（可能被移动、改名或删除）：${target}`)
    const message = await shell.openPath(target)
    if (message) throw new Error(message)
  })
  ipcMain.handle(CH.notesCleanupAssets, (_e, payload: { dryRun: boolean }) =>
    cleanupUnusedAssets(notes.list(), payload?.dryRun !== false)
  )
  ipcMain.handle(CH.notesExportTempFile, (_e, payload: { title?: string; content: string }) =>
    exportNoteTempFile(payload.title, payload.content ?? '')
  )
  // 仓库根相对路径 -> 绝对路径：git 变更清单里的 path 是仓库根相对，
  // 而工作目录可能是仓库的子目录，只有 ChangesService 知道真正的根
  ipcMain.handle(CH.pathResolve, (_e, payload: { workDir: string; path: string }) =>
    changes.resolvePath(payload.workDir, payload.path)
  )
  ipcMain.handle(CH.fsListDir, (_e, payload: { workDir: string; dirPath?: string }) =>
    explorerService.listDir(payload.workDir, payload.dirPath)
  )
  ipcMain.handle(CH.fsReadFile, (_e, payload: { workDir: string; relativePath: string }) =>
    explorerService.readFile(payload.workDir, payload.relativePath)
  )
  ipcMain.handle(CH.fsLocateFile, (_e, payload: { workDir: string; target: string }) =>
    explorerService.locateFile(payload.workDir, payload.target)
  )
  ipcMain.handle(CH.fsReveal, (_e, payload: { workDir: string; relativePath: string }) =>
    explorerService.reveal(payload.workDir, payload.relativePath)
  )
  ipcMain.handle(CH.outputList, (_e, sessionId: string) => outputs.list(sessionId))
  ipcMain.handle(CH.outputRead, (_e, req: { sessionId: string; artifactId: string }) =>
    outputs.read(req.sessionId, req.artifactId)
  )
  ipcMain.handle(CH.outputAsset, (_e, req: { sessionId: string; artifactId: string; src: string }) =>
    outputs.readAsset(req.sessionId, req.artifactId, req.src)
  )
  // 在资源管理器里定位产物：路径由主进程从产出表里取，渲染层只给 id
  ipcMain.handle(CH.outputReveal, async (_e, req: { sessionId: string; artifactId: string }) => {
    // 产物路径可能来自 WSL 形态的历史记录，定位前同样先归一
    const target = resolveNotePath(outputs.locate(req.sessionId, req.artifactId), {
      distro: loadConfig().wslDistro
    })
    // 文件还在就选中它；已被删除（或权限不足）就退化成打开所在目录
    if (existsSync(target)) shell.showItemInFolder(target)
    else await shell.openPath(dirname(target))
  })
  ipcMain.handle(CH.externalOpen, async (_e, url: string) => {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('只允许打开 http/https 链接')
    await shell.openExternal(parsed.toString())
  })

  // ---- 自动更新 ----
  updates = new UpdateManager({
    root: getDataDirectory,
    currentVersion: app.getVersion(),
    packaged: app.isPackaged,
    emit: (state) => send(CH.updateChanged, state),
    config: () => loadConfig().update ?? DEFAULT_CONFIG.update,
    quit: () => app.quit()
  })
  ipcMain.handle(CH.updateState, () => updates!.stateSnapshot())
  ipcMain.handle(CH.updateCheck, async () => {
    try {
      return await updates!.check(true)
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : '检查更新失败')
    }
  })
  ipcMain.handle(CH.updateDownload, async () => {
    try {
      return await updates!.download()
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : '下载更新失败')
    }
  })
  ipcMain.handle(CH.updateInstall, () => {
    updates!.install()
    // 安装程序会先等 UAC 提示，这里同步退出：留在前台会挡住 Installer 覆盖程序文件
    app.quit()
  })
  ipcMain.handle(CH.updateDismiss, async (_e, version: string) => {
    if (typeof version !== 'string' || !version.trim()) throw new Error('版本号无效')
    const cfg = loadConfig()
    saveConfig({ ...cfg, update: { ...cfg.update, lastDismissedVersion: version.trim() } })
    send(CH.updateChanged, updates!.stateSnapshot())
  })
  // ---- 工作目录变更清单与单文件 diff ----
  ipcMain.handle(CH.gitChangesList, (_e, workDir: string) => changes.list(workDir))
  /**
   * 渲染层持有的目录监听引用：Git 面板可见时申请、隐藏时释放，与主终端共用 ChangesService 的引用计数，
   * 终端退出后面板仍能收到推送。按发送方窗口记账并去重：同一窗口对同一目录只 track 一次，
   * 窗口销毁时统一回收，避免渲染层 effect cleanup 丢失（崩溃 / 强刷）后引用永久泄漏。
   */
  const panelWatched = new Map<WebContents, Set<string>>()
  const panelWatchedRegistered = new WeakSet<WebContents>()
  const releasePanelWatches = (wc: WebContents): void => {
    const dirs = panelWatched.get(wc)
    if (!dirs) return
    panelWatched.delete(wc)
    for (const dir of dirs) changes.untrack(dir)
  }
  const gitDirArg = (value: unknown): string => {
    const dir = typeof value === 'string' ? value.trim() : ''
    return dir && isAbsolute(dir) ? dir : ''
  }
  ipcMain.handle(CH.gitChangesWatch, (e, workDir: unknown) => {
    const dir = gitDirArg(workDir)
    if (!dir) return
    let dirs = panelWatched.get(e.sender)
    if (!dirs) {
      dirs = new Set()
      panelWatched.set(e.sender, dirs)
      if (!panelWatchedRegistered.has(e.sender)) {
        panelWatchedRegistered.add(e.sender)
        e.sender.once('destroyed', () => releasePanelWatches(e.sender))
        // 渲染进程崩溃但窗口没关时 WebContents 仍然存活，destroyed 不会来；同样要回收
        e.sender.once('render-process-gone', () => releasePanelWatches(e.sender))
        // 主 frame 重新导航（含开发期 Ctrl+R 热重载）时旧渲染层的 cleanup 不会执行，这里统一回收；
        // 同文档内导航（hash 变化）页面不会重新挂载，不能释放，否则之后没人重新 watch
        e.sender.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
          if (isMainFrame && !isInPlace) releasePanelWatches(e.sender)
        })
      }
    }
    if (dirs.has(dir)) return
    dirs.add(dir)
    changes.track(dir)
  })
  ipcMain.handle(CH.gitChangesUnwatch, (e, workDir: unknown) => {
    const dir = gitDirArg(workDir)
    if (!dir) return
    const dirs = panelWatched.get(e.sender)
    // 只释放本窗口真正持有的引用：重复或伪造的 unwatch 不能把终端的监听一起减掉
    if (!dirs || !dirs.delete(dir)) return
    changes.untrack(dir)
  })
  // 兜底轮询 / 聚焦补拉走主进程串行化重算，清单只由 git:changes 推送进入渲染层，避免与 watcher 推送乱序覆盖；
  // 清单没变时不重推，避免周期性重建右侧 diff
  ipcMain.handle(CH.gitChangesRefresh, async (_e, workDir: unknown) => {
    const dir = gitDirArg(workDir)
    if (dir) await changes.refreshList(dir, true)
  })
  ipcMain.handle(
    CH.gitDiff,
    (_e, req: { workDir: string; path: string; origPath?: string }) =>
      changes.diff(req.workDir, req.path, req.origPath)
  )
  ipcMain.handle(CH.gitReveal, async (_e, req: { workDir: string; path: string }) => {
    const absolute = await changes.resolvePath(req.workDir, req.path)
    // 文件还在就在资源管理器里选中它；已删除（或权限不足）就退化成打开所在目录
    if (existsSync(absolute)) shell.showItemInFolder(absolute)
    else await shell.openPath(dirname(absolute))
  })
  ipcMain.handle(
    CH.gitChangeAct,
    (_e, req: { workDir: string; action: GitChangeAction; paths: string[] }): Promise<GitActResult> =>
      changes.act(req.workDir, req.action, req.paths ?? [])
  )
  ipcMain.handle(CH.gitBranch, (_e, workDir: string): Promise<string | null> => branchOf(workDir))
  // ---- Git 窗口：提交 / 推送 / 日志 / 冲突解决 ----
  ipcMain.handle(CH.gitCommit, async (_e, req: { workDir: string; message: string }) => {
    const root = await changes.repoRoot(req.workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    const result = await commitStaged(root, String(req.message ?? ''))
    if (result.ok) await changes.refreshList(req.workDir)
    return result
  })
  ipcMain.handle(CH.gitPush, async (_e, workDir: string) => {
    const root = await changes.repoRoot(workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    return pushBranch(root)
  })
  ipcMain.handle(CH.gitPendingPush, async (_e, workDir: string) => {
    const root = await changes.repoRoot(workDir)
    if (!root) return { branch: null, commits: [] }
    return pendingPushCommits(root)
  })
  ipcMain.handle(
    CH.gitResetCommits,
    async (_e, req: { workDir: string; hashes: string[]; mode: GitResetMode }) => {
      const root = await changes.repoRoot(req.workDir)
      if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
      const result = await resetCommits(root, req.hashes ?? [], req.mode)
      // 回退会动工作区与暂存区，清单必须立刻重算
      await changes.refreshList(req.workDir)
      return result
    }
  )
  ipcMain.handle(CH.gitPatchList, async (_e, workDir: string) => {
    const root = await changes.repoRoot(workDir)
    if (!root) return []
    return listPatches(root)
  })
  ipcMain.handle(CH.gitPatchCreate, async (_e, req: { workDir: string; hashes: string[] }) => {
    const root = await changes.repoRoot(req.workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    return createPatches(root, req.hashes ?? [])
  })
  ipcMain.handle(CH.gitPatchApply, async (_e, req: { workDir: string; name: string }) => {
    const root = await changes.repoRoot(req.workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    const result = await applyPatch(root, String(req.name ?? ''))
    // 应用成功会改工作区，清单要跟着重算
    await changes.refreshList(req.workDir)
    return result
  })
  ipcMain.handle(CH.gitPatchDelete, async (_e, req: { workDir: string; names: string[] }) => {
    const root = await changes.repoRoot(req.workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    return deletePatches(root, req.names ?? [])
  })
  ipcMain.handle(CH.gitPatchRead, async (_e, req: { workDir: string; name: string }) => {
    const root = await changes.repoRoot(req.workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    return readPatch(root, String(req.name ?? ''))
  })
  ipcMain.handle(CH.gitLog, async (_e, query: GitLogQuery) => {
    const root = await changes.repoRoot(query.workDir)
    if (!root) throw new Error('当前目录不在 git 仓库里')
    return logPage(root, query)
  })
  ipcMain.handle(CH.gitBranchList, async (_e, workDir: string) => {
    const root = await changes.repoRoot(workDir)
    if (!root) return { current: null, local: [], remote: [] }
    return branchList(root)
  })
  ipcMain.handle(
    CH.gitBranchCreate,
    async (_e, req: { workDir: string; name: string; base: string }) => {
      const root = await changes.repoRoot(req.workDir)
      if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
      return createBranch(root, String(req.name ?? ''), String(req.base ?? ''))
    }
  )
  ipcMain.handle(
    CH.gitBranchCreateSwitch,
    async (_e, req: { workDir: string; name: string; base: string }) => {
      const root = await changes.repoRoot(req.workDir)
      if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
      const result = await createAndSwitchBranch(root, String(req.name ?? ''), String(req.base ?? ''))
      // 切换了工作区，变更清单必须立刻重算（与 gitBranchSwitch 保持一致）
      if (result.ok) await changes.refreshList(req.workDir)
      return result
    }
  )
  ipcMain.handle(
    CH.gitBranchRename,
    async (_e, req: { workDir: string; from: string; to: string }) => {
      const root = await changes.repoRoot(req.workDir)
      if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
      return renameBranch(root, String(req.from ?? ''), String(req.to ?? ''))
    }
  )
  ipcMain.handle(CH.gitFetch, async (_e, workDir: string) => {
    const root = await changes.repoRoot(workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    return fetchAll(root)
  })
  ipcMain.handle(
    CH.gitBranchSwitch,
    async (_e, req: { workDir: string; name: string; remote: boolean; stashFirst?: boolean }) => {
      const root = await changes.repoRoot(req.workDir)
      if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
      const result = await switchBranch(
        root,
        String(req.name ?? ''),
        req.remote === true,
        req.stashFirst === true
      )
      if (result.ok) await changes.refreshList(req.workDir)
      return result
    }
  )
  ipcMain.handle(CH.gitBranchDelete, async (_e, req: { workDir: string; name: string }) => {
    const root = await changes.repoRoot(req.workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    return deleteBranch(root, String(req.name ?? ''))
  })
  ipcMain.handle(CH.gitBranchMerge, async (_e, req: { workDir: string; name: string }) => {
    const root = await changes.repoRoot(req.workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    const result = await mergeBranchIntoCurrent(root, String(req.name ?? ''))
    // 冲突失败时工作区也被改动了，必须同样刷新，冲突页才能立刻看到文件
    await changes.refreshList(req.workDir)
    return result
  })
  ipcMain.handle(CH.gitBranchPush, async (_e, req: { workDir: string; name: string }) => {
    const root = await changes.repoRoot(req.workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    return pushNamedBranch(root, String(req.name ?? ''))
  })
  ipcMain.handle(CH.gitBranchPull, async (_e, workDir: string) => {
    const root = await changes.repoRoot(workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    const result = await pullCurrent(root)
    // 拉取产生冲突时同样要刷新，冲突页才能立刻看到未合并条目
    await changes.refreshList(workDir)
    return result
  })
  ipcMain.handle(CH.gitCompareBranchList, async (_e, req: { workDir: string; right: string }) => {
    const root = await changes.repoRoot(req.workDir)
    if (!root) throw new Error('当前目录不在 git 仓库里')
    return compareBranchList(root, String(req.right ?? ''))
  })
  ipcMain.handle(
    CH.gitCompareBranchFile,
    async (_e, req: { workDir: string; right: string; path: string }) => {
      const root = await changes.repoRoot(req.workDir)
      if (!root) throw new Error('当前目录不在 git 仓库里')
      return compareBranchFile(root, String(req.right ?? ''), String(req.path ?? ''))
    }
  )
  ipcMain.handle(
    CH.gitCompareApply,
    async (_e, req: { workDir: string; right: string; path: string; content: string; delete?: boolean }) => {
      const root = await changes.repoRoot(req.workDir)
      if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
      try {
        const result = await applyCompareResult(
          root,
          String(req.right ?? ''),
          String(req.path ?? ''),
          String(req.content ?? ''),
          req.delete === true
        )
        if (result.ok) await changes.refreshList(req.workDir)
        return result
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    }
  )
  ipcMain.handle(CH.gitCommitDetail, async (_e, req: { workDir: string; hash: string }) => {
    const root = await changes.repoRoot(req.workDir)
    if (!root) throw new Error('当前目录不在 git 仓库里')
    return commitDetail(root, req.hash)
  })
  ipcMain.handle(
    CH.gitCommitFileDiff,
    async (_e, req: { workDir: string; hash: string; path: string; origPath?: string }) => {
      const root = await changes.repoRoot(req.workDir)
      if (!root) return { path: req.path, oldText: '', newText: '' }
      return commitFileDiff(root, req.hash, req.path, req.origPath)
    }
  )
  ipcMain.handle(CH.gitConflictList, (_e, workDir: string) => listConflicts(workDir))
  ipcMain.handle(CH.gitConflictContent, (_e, req: { workDir: string; path: string }) =>
    conflictContent(req.workDir, req.path)
  )
  ipcMain.handle(CH.gitConflictStatus, (_e, workDir: string) => mergeStateOf(workDir))
  ipcMain.handle(
    CH.gitConflictResolve,
    async (_e, req: { workDir: string; paths: string[]; side: GitResolveSide }) => {
      const result = await resolveConflicts(req.workDir, req.paths ?? [], req.side)
      if (result.done.length > 0) await changes.refreshList(req.workDir)
      return result
    }
  )
  ipcMain.handle(
    CH.gitConflictSave,
    async (_e, req: { workDir: string; path: string; content: string; markResolved: boolean }) => {
      const result = await saveConflictResult(
        req.workDir,
        req.path,
        String(req.content ?? ''),
        req.markResolved === true
      )
      if (result.done.length > 0) await changes.refreshList(req.workDir)
      return result
    }
  )
  ipcMain.handle(CH.gitMergeAbort, async (_e, workDir: string) => {
    const result = await abortMergeOf(workDir)
    // 终止合并会回滚工作区，变更清单必须立刻重算
    if (result.ok) await changes.refreshList(workDir)
    return result
  })
  ipcMain.handle(CH.workDirInitGet, () => workDirInit.get())
  ipcMain.handle(CH.workDirInitRefresh, async (_e, dirs: string[]) => {
    // 只接受已配置的工作目录，避免渲染层借刷新接口对任意路径派生 git 进程。
    // 匹配口径与设置页一致：去首尾空白、忽略尾部分隔符与大小写，最终用配置里的原路径。
    const key = (dir: string): string => dir.trim().replace(/[\\/]+$/, '').toLowerCase()
    const allowed = new Map(loadConfig().workDirs.filter(Boolean).map((dir) => [key(dir), dir]))
    const list = (Array.isArray(dirs) ? dirs : [])
      .map((dir) => (typeof dir === 'string' ? allowed.get(key(dir)) : undefined))
      .filter((dir): dir is string => Boolean(dir))
    await workDirInit.refresh(list)
    return workDirInit.get()
  })

  /** 开一个纯 shell 终端并返回它的 pty id（渲染层拿它登记成独立页卡） */
  const openShell = async (workDir: string, kind?: TerminalKind): Promise<string> => {
    const info = await terminals.create({
      role: 'shell',
      cli: 'shell',
      workDir,
      shell: kind ?? loadConfig().terminal,
      wslDistro: loadConfig().wslDistro
    })
    return info.id
  }

  ipcMain.handle(CH.termOpenShell, (_e, payload: { workDir: string; kind?: TerminalKind }): Promise<string> =>
    openShell(payload.workDir, payload.kind)
  )

  /** 用系统原生窗口打开同一份终端：同目录、同 Shell，CLI 会话还带上同一行启动命令 */
  ipcMain.handle(CH.termOpenExternal, async (_e, payload: { id: string }): Promise<void> => {
    const target = manager?.externalTarget(payload.id)
    if (!target) throw new Error('这个终端已经结束了，无法用原生窗口打开')
    await openNativeTerminal(target)
  })

  /**
   * WSL 可用性与发行版清单：设置页据此决定 WSL 选项能不能选、有哪些发行版。
   * force=true 会重跑一次 wsl.exe —— WSL 后来才启动的场景必须走它，否则一直用启动时的旧结论。
   */
  ipcMain.handle(CH.wslStatus, (_e, force?: boolean): Promise<WslStatus> => {
    if (force === true) {
      invalidateWslEnv()
      invalidateCliResolved()
    }
    return wslStatus(force === true)
  })

  /**
   * 关闭一个子终端并按原参数重开一个：CLI 子任务交给 runner（任务规格在它那儿），
   * 手动开的纯 shell 用同一个工作目录与 Shell 重建。主终端不参与（页卡栏管它）。
   */
  ipcMain.handle(CH.childResume, (_e, payload: { sessionId: string; termId: string }) =>
    runner.resumeChild(payload.sessionId, payload.termId))

  ipcMain.handle(CH.termRestart, async (_e, payload: { id: string }): Promise<void> => {
    const info = terminals.get(payload.id)
    if (!info) return
    if (info.role === 'shell') {
      await openShell(info.workDir, info.shell)
      terminals.kill(payload.id)
      return
    }
    if (info.role === 'child') {
      await runner.restart(payload.id)
      return
    }
    throw new Error('主终端不支持重开')
  })

  // 交接记录落盘：%TEMP%/clichilds-handoff/ 下的 txt，返回绝对路径给新 CLI 读
  ipcMain.handle(CH.handoffWrite, (_e, p: { name: string; text: string }): { path: string } => {
    const dir = join(tmpdir(), 'clichilds-handoff')
    mkdirSync(dir, { recursive: true })
    const safe = (p.name || 'session').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 60) || 'session'
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const file = join(dir, `${safe}-${stamp}.txt`)
    writeFileSync(file, p.text, 'utf8')
    return { path: file }
  })

  // ---- 窗口控制与最大化状态 ----
  ipcMain.handle(CH.windowMinimize, () => {
    getWin()?.minimize()
  })
  ipcMain.handle(CH.windowMaximize, () => {
    const win = getWin()
    if (!win) return
    if (win.isMaximized()) {
      win.unmaximize()
    } else {
      win.maximize()
    }
  })
  ipcMain.handle(CH.windowClose, () => {
    getWin()?.close()
  })
  ipcMain.handle(CH.windowIsMaximized, () => {
    return getWin()?.isMaximized() ?? false
  })

  // ---- 窗口标题栏配色（自绘顶栏后保留空操作以向下兼容） ----
  ipcMain.on(CH.titleBarTheme, () => {
    // 已改为渲染层自绘顶栏，保留该通道为空操作以兼容历史调用
  })

  // ---- 终端 IO ----
  ipcMain.on(CH.termWrite, (_e, p: { id: string; data: string }) => manager?.write(p.id, p.data))

  // 终端右键菜单：原生菜单（终端复制通常要靠鼠标选中，这里给出无需拖拽的复制/粘贴入口）
  ipcMain.on(CH.termMenu, (e, p: { id: string; hasSelection: boolean }) => {
    // 便签归属工作目录：终端实例池在渲染层没有 workDir，只能由主进程按 pty id 查
    const workDir = manager?.get(p.id)?.workDir
    const action = (key: TermMenuAction): (() => void) => (): void => {
      e.sender.send(CH.termMenuAction, { id: p.id, action: key, workDir })
    }
    const menu = Menu.buildFromTemplate([
      { label: '复制选中', accelerator: 'CmdOrCtrl+Shift+C', enabled: p.hasSelection, click: action('copy') },
      { label: '粘贴', accelerator: 'CmdOrCtrl+Shift+V', click: action('paste') },
      { label: '存储到便签', enabled: p.hasSelection, click: action('saveNote') },
      { type: 'separator' },
      { label: '全选', accelerator: 'CmdOrCtrl+Shift+A', click: action('selectAll') },
      { label: '清屏', click: action('clear') },
      { type: 'separator' },
      { label: '字号放大', accelerator: 'CmdOrCtrl+Plus', click: action('zoomIn') },
      { label: '字号缩小', accelerator: 'CmdOrCtrl+-', click: action('zoomOut') }
    ])
    menu.popup({ window: BrowserWindow.fromWebContents(e.sender) ?? undefined })
  })
  ipcMain.on(
    CH.termResize,
    (_e, p: { id: string; cols: number; rows: number }) => manager?.resize(p.id, p.cols, p.rows)
  )
  ipcMain.on(CH.termKill, (_e, p: { id: string }) => manager?.kill(p.id))
  ipcMain.on(CH.termRetryPrompt, (_e, p: { id: string }) => {
    if (terminals.get(p.id)?.role === 'child') runner.retryPrompt(p.id)
    else terminals.retryPrompt(p.id)
  })
  ipcMain.handle(CH.termAttach, (_e, id: string) => manager?.attach(id) ?? '')
  ipcMain.on(CH.termDetach, (_e, p: { id: string }) => manager?.detach(p.id))
  ipcMain.handle(CH.termPreview, (_e, ids: string[]) =>
    manager?.preview(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []) ?? {}
  )

  ipcMain.handle(CH.computerScreenshot, (_e, opts?: ComputerScreenshotOptions) => takeScreenshot(opts))
  ipcMain.handle(CH.computerResetEmergency, () => resetEmergencyTrip())
  ipcMain.handle(CH.computerGetEmergency, () => isEmergencyTripped())

  // ---- 长期记忆 ----
  /** 供长期记忆服务使用的会话历史：排除明确「不纳入长期记忆」的会话，避免被自动补全成待总结、计入侧栏红点 */
  const memoryEligibleHistory = (): ReturnType<typeof history.list> =>
    history.list().filter((rec) => rec.memoryEnabled !== false)

  ipcMain.handle(CH.memoryGetOverview, async (_e, p?: { workDir?: string }) => {
    const cfg = loadConfig()
    return getMemoryOverview(cfg, p?.workDir, memoryEligibleHistory(), async (cli, nativeSessionId) => {
      const adapter = getAdapter(cli as any)
      if (!adapter) return undefined
      for (const home of cachedFsHomes()) {
        const found = await locateSessionFile(adapter, nativeSessionId, home)
        if (found) return found.file
      }
      return undefined
    })
  })

  ipcMain.handle(CH.memoryGetGlobalPendingCount, async () => {
    const cfg = loadConfig()
    return getGlobalPendingMemoryCount(cfg, memoryEligibleHistory())
  })

  ipcMain.handle(CH.memoryGetDirPendingCount, async (_e, req: { workDir: string }) => {
    const cfg = loadConfig()
    return getDirPendingMemoryCount(cfg, req?.workDir || '', memoryEligibleHistory())
  })

  ipcMain.handle(CH.memoryGetPendingCandidatesCount, async (_e, p?: { workDir?: string }) => {
    const cfg = loadConfig()
    return getPendingCandidateCount(cfg, p?.workDir)
  })

  // 总结提示词在主进程组装：方言（PowerShell / bash）以当前终端配置为准，渲染层不再猜
  ipcMain.handle(CH.memorySummarizePrompt, async (_e, req: MemorySummarizePromptRequest) => {
    const cfg = loadConfig()
    const workDir = String(req?.workDir ?? '').trim()
    if (!workDir) throw new Error('缺少工作目录：无法生成总结提示词')
    const sessions = Array.isArray(req?.sessions)
      ? req.sessions.filter((item) => item && typeof item.sessionId === 'string' && item.sessionId.trim())
      : []
    if (!sessions.length) throw new Error('请先选择要总结的会话')
    const env = await detectEnv({ terminal: cfg.terminal, wslDistro: cfg.wslDistro })
    const dialect = await dialectOf(env)
    // 提示词生成早于终端创建，拿不到 workspaceSessionId：给本次总结单独开一个临时目录，
    // 评价 JSON 由 AI 写在这里再 @文件提交，避免内联空 used 被执行。
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const sessionDir = join('.clichilds', 'memory-summary', `${stamp}-${randomUUID().slice(0, 6)}`)
    try {
      mkdirSync(join(workDir, sessionDir), { recursive: true })
    } catch (error) {
      throw new Error(`创建总结会话目录失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return buildMemorySummarizePrompt({
      bridgeUrl: bridgeUrl(),
      workDir,
      projectMemoryDir: resolveProjectMemoryDir(cfg, workDir),
      dialect,
      sessions,
      sessionDir: sessionDir.replace(/\\/g, '/'),
      extraRequirement: typeof req?.extraRequirement === 'string' ? req.extraRequirement : undefined
    })
  })


  ipcMain.handle(CH.memorySetSessionStatus, async (_e, req: { workDir: string; sessionId: string; status: SessionMemoryStatus; summaryFile?: string }) => {
    const cfg = loadConfig()
    setSessionStatus(cfg, req, history.list())
  })

  ipcMain.handle(CH.memoryRenameSession, async (_e, req: { workDir?: string; sessionId?: string; name?: string }) => {
    const workDir = String(req?.workDir ?? '').trim()
    const sessionId = String(req?.sessionId ?? '').trim()
    const name = normalizeSessionName(String(req?.name ?? ''))
    if (!name) throw new Error('会话名称不能为空')
    if (!workDir) throw new Error('缺少工作目录：无法更新记忆会话名称')
    if (!sessionId) throw new Error('缺少会话标识')
    // 记忆列表用的是注册表 id（通常是原生会话 id）：先换成终端/历史记录里的主键，
    // 能对应上就走统一改名出口，任务面板与记忆列表的名字保持一致
    const live = terminals.sessions().find(
      (item) => item.role === 'main' && (item.id === sessionId || item.nativeSessionId === sessionId)
    )
    const rec = history.list().find(
      (item) => item.sessionId === sessionId || item.nativeSessionId === sessionId
    )
    const targetId = live?.id ?? rec?.sessionId
    if (targetId) {
      try {
        renameSession(targetId, name, true)
      } catch {
        // 终端/历史都不可写时仍要保住注册表标题：列表改名是这里的首要目标
      }
    }
    // 即便历史已被删除，也按列表所在的工作目录把注册表标题改掉
    updateSessionTitle(loadConfig(), {
      workDir,
      sessionId: rec?.nativeSessionId || live?.nativeSessionId || sessionId,
      title: name
    })
    return { sessionId: targetId ?? sessionId, name }
  })

  ipcMain.handle(CH.memoryEntryUpsert, async (_e, req: { workDir?: string; entry: MemoryEntryInput }) => {
    const cfg = loadConfig()
    return saveMemoryEntry(cfg, req)
  })

  ipcMain.handle(CH.memoryEntryDelete, async (_e, req: { workDir?: string; id: string }) => {
    const cfg = loadConfig()
    return removeMemoryEntry(cfg, req)
  })

  ipcMain.handle(
    CH.memoryEntryReplace,
    async (_e, req: { workDir?: string; scope: MemoryScope; kind: MemoryEntryKind; entries: MemoryEntryInput[] }) => {
      const cfg = loadConfig()
      return replaceAllMemoryEntries(cfg, req)
    }
  )

  ipcMain.handle(CH.memoryOptimizeProposals, async (_e, req: { workDir?: string }) => {
    const workDir = String(req?.workDir ?? '').trim()
    if (!workDir) throw new Error('缺少工作目录：无法读取待确认的精简提案')
    return listOptimizeProposals(workDir)
  })

  ipcMain.handle(CH.memoryOptimizeProposalView, async (_e, req: { workDir?: string; id?: string }) => {
    const workDir = String(req?.workDir ?? '').trim()
    const id = String(req?.id ?? '').trim()
    if (!workDir) throw new Error('缺少工作目录：无法打开精简提案对比')
    if (!id) throw new Error('缺少提案 id')
    return viewOptimizeProposal(loadConfig(), workDir, id)
  })

  ipcMain.handle(CH.memoryOptimizeApply, async (_e, req: { workDir?: string; id?: string; updatedAt?: number }) => {
    const workDir = String(req?.workDir ?? '').trim()
    const id = String(req?.id ?? '').trim()
    if (!workDir) return { ok: false, message: '缺少工作目录：提案没有应用' }
    if (!id) return { ok: false, message: '缺少提案 id' }
    return applyOptimizeProposal(loadConfig(), workDir, id, req?.updatedAt)
  })

  ipcMain.handle(CH.memoryOptimizeDiscard, async (_e, req: { workDir?: string; id?: string }) => {
    const workDir = String(req?.workDir ?? '').trim()
    const id = String(req?.id ?? '').trim()
    if (!workDir) return { ok: false, message: '缺少工作目录：提案没有删除' }
    if (!id) return { ok: false, message: '缺少提案 id' }
    return discardOptimizeProposal(workDir, id)
  })

  ipcMain.handle(CH.memoryResolveCandidate, async (_e, req: { workDir: string; id: string; action: 'accept' | 'reject' }) => {
    const cfg = loadConfig()
    return resolveMemoryCandidate(cfg, req, (candidate) => {
      if (!candidate.name) return { ok: false, code: 'BAD_REQUEST', message: '流程候选缺少命令名' }
      const current = loadConfig()
      const name = candidate.name.replace(/^\//, '').trim().toLowerCase()
      if (current.commands.some((command) => command.name.replace(/^\//, '').trim().toLowerCase() === name)) {
        return { ok: false, code: 'NAME_CONFLICT', message: `命令名 ${name} 已存在，请改名后重试` }
      }
      // 不要原地改 current：loadConfig 返回的是缓存对象，校验失败会把脏命令留在内存里
      const next: AppConfig = {
        ...current,
        commands: [
          ...current.commands,
          {
            id: `cmd-${randomUUID()}`,
            name,
            enabled: false,
            prompt: candidate.content,
            description: `来自会话 ${candidate.sourceSessionId || '未知'} 的流程候选`
          }
        ]
      }
      // saveConfig 不校验，必须自己过一遍：prompt 超长或用了未知变量会写坏配置
      const errors = validateAppConfig(next)
      if (errors.length > 0) {
        return { ok: false, code: 'INVALID_CONFIG', message: errors.join('；') }
      }
      try {
        saveConfig(next)
      } catch (error) {
        return { ok: false, code: 'SAVE_FAILED', message: error instanceof Error ? error.message : String(error) }
      }
      void syncManagedSkills()
      return { ok: true }
    })
  })

  ipcMain.handle(CH.memoryIndexStatus, async (_e, workDir: string) => {
    const cfg = loadConfig()
    return memoryIndexStatus(cfg, workDir)
  })

  ipcMain.handle(CH.memoryRebuildIndex, async (_e, workDir: string) => {
    const cfg = loadConfig()
    return rebuildMemoryIndex(cfg, workDir)
  })

  ipcMain.handle(CH.memorySearchTest, async (_e, req: { workDir: string; query: string }) => {
    const cfg = loadConfig()
    return searchMemory(cfg, req.workDir, req.query)
  })

  /*
   * 后台定期刷新 CLI 安装情况：装/卸 CLI 大多发生在应用之外（用户在自己的终端里 npm -g），
   * 不轮询的话面板上的结论会一直停在启动那一刻。只刷新缓存并推当前环境，前台无感。
   * 60 秒一档：比它更密也只是反复起同一批子进程；定时器 unref，不拦着应用退出。
   * 启动时先跑一遍，配上缓存，用户看到的版本号从「第二秒起」就是最新的。
   */
  const cliRefreshTimer = setInterval(refreshAllEnvs, 60_000)
  cliRefreshTimer.unref?.()
  refreshAllEnvs()
  // 启动初始化任务不阻塞窗口：这里只点火，结果通过 workDirInitChanged 推给设置页
  void runStartupTasks()

  // 退出应用必须把 blocker 放掉，否则系统会一直不睡
  return () => {
    disposed = true
    // 手机端服务监听 0.0.0.0，必须显式关掉，否则端口/句柄残留会让下次启动误报占用
    stopMobile()
    // 穿透进程是外部二进制，不主动杀会在退出后继续占着连接
    disposeTunnel()
    // 钉钉/飞书长连接是 ws，退出不断开会拖住退出
    disposeNotify()
    if (tunnelNotifyTimer) {
      clearTimeout(tunnelNotifyTimer)
      tunnelNotifyTimer = null
    }
    // 退出前终止所有优化任务，避免后台 CLI 进程拖住退出
    shutdownPromptOptimizer()
    clearInterval(cliRefreshTimer)
    scheduled.dispose()
    workDirInit.dispose()
    releaseWake()
    updates?.dispose()
    noteCapture.dispose()
    // 还没等到标题的挂起通知：退出后没有发送通道，定时器也要清掉
    for (const pending of pendingStartNotifies.values()) clearTimeout(pending.timer)
    pendingStartNotifies.clear()
    disposeNoteWindow()
    disposePromptWindow()
    database.dispose()
    ssh.dispose()
    disposeHud()
    // 用户级规则是全局生效的：应用都退了，里面那串 bridge 地址就成了指向死端口的过期指引，必须摘掉。
    // 同步执行、不 await —— before-quit 之后没有下一轮事件循环等异步。
    try {
      clearCliRules([windowsEnv().home, ...cachedFsHomes()].filter((home): home is string => !!home))
    } catch (error: unknown) {
      console.error('清理用户级规则文件失败', error instanceof Error ? error.message : String(error))
    }
  }
}
