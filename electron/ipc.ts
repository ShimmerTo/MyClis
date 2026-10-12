import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, shell } from 'electron'
import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { stat } from 'fs/promises'
import { execFile } from 'child_process'
import { tmpdir } from 'os'
import { join, dirname, resolve, isAbsolute } from 'path'
import { CH, DEFAULT_NOTES_DIR, normalizeSessionName, TITLEBAR_OVERLAY_HEIGHT, WIN_DIALECT, WSL_DIALECT, WSL_HOST_DIALECT } from '../shared/types'
import type {
  AppConfig,
  CliDetectRequest,
  CliId,
  CliStatus,
  DiscoverReq,
  GitActResult,
  GitChangeAction,
  NoteAssetResult,
  NoteKind,
  NoteRemarkLink,
  NoteStatus,
  SessionSummary,
  SkillDialect,
  TermMenuAction,
  TerminalKind,
  TerminalPhase,
  TranscriptReq,
  WslStatus
} from '../shared/types'
import { permissionLabelOf, profileLabel } from '../shared/profile'
import { buildChildControlInjection, buildPresentInjection, buildTaskNameInjection } from '../shared/skillPrompts'
import { loadConfig, saveConfig } from './config/store'
import { cancelDataDirectoryMigration, dataDirectoryErrorMessage, getDataDirectory, prepareDataDirectoryMigration } from './config/dataDirectory'
import { DEFAULT_CONFIG, validateAppConfig } from './config/schema'
import { UpdateManager } from './update/manager'
import { detectAll, getCliBin, invalidateCliResolved } from './cli/detect'
import { applyLatest, attachLatest, installWslNode, manageCli } from './cli/management'
import { testCliModel } from './cli/models'
import { buildLaunch } from './cli/launch'
import { allEnvs, bridgeClientOf, cachedFsHomes, envForShell, envKey, envLabelOf, hookEnvs, invalidateWslEnv, probeBridgeFromWsl, windowsEnv, type CliEnv } from './cli/env'
import { getAdapter } from './cli/registry'
import { TerminalManager } from './pty/terminals'
import { clearHookScripts, installManagedHooks, piExtensionPath, uninstallManagedHooks, writeEndpoint } from './hooks/managed'
import { decideApproval, parseHookReport } from './hooks/report'
import { openNativeTerminal } from './pty/external'
import { wslStatus } from './pty/shells'
import { releaseWake, setAwake } from './wake'
import { LATEST_TTL, readCache, readLatest, writeCache, writeLatest } from './cli/cache'

import { toShellLine, warnOnce } from './util'
import { startBridge, bridgePort } from './bridge/server'
import type { BridgeHandlers } from './bridge/server'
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
import { ReviewRunner } from './review/runner'
import { generateSkillFiles } from './skills/generator'
import { injectSkills } from './skills/injector'
import { clearCliRules, writeCliRules } from './skills/rules'
import { ChangesService } from './git/changes'
import { HistoryStore } from './sessions/history'
import { discoverSessions } from './sessions/discover'
import { readTranscript } from './sessions/transcripts'
import { OutputStore } from './outputs/store'
import { installOutputsProtocol } from './outputs/protocol'
import { PROMPT_LEAD, removePromptFile, writePromptFile } from './prompts/promptFile'
import { ensureSessionWorkspace, workspaceRelativePath } from './sessions/workspace'
import { NotesStore } from './notes/store'
import { registerNoteCapture } from './notes/capture'
import { disposeNoteWindow, openNoteWindow, setNoteWindowPinned, takeNoteDraft } from './notes/window'
import { cleanupUnusedAssets, clipboardFilePaths, installNotesProtocol, readClipboardForNote, readNoteAsset, saveClipboardImage } from './notes/assets'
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
  prune: Iterable<CliId> = []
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
  const targets = new Set<CliId>(mainCli ? [mainCli] : [])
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
    injectSkills(adapter, files, env.home)
  }
  for (const id of prune) {
    if (targets.has(id)) continue
    const adapter = getAdapter(id)
    if (adapter) injectSkills(adapter, [], env.home)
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
        // 规则文件与 hooks 同进同退：任务上报关了，塞进用户全局规则里的 bridge 地址也该一并撤掉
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
  const send: (channel: string, payload: unknown) => void = (channel, payload) => {
    getWin()?.webContents.send(channel, payload)
    // 会话状态一变就重算「要不要阻止系统睡眠」；全部结束或退出应用必须释放
    if (channel === CH.sessionsChanged) syncWake(payload as SessionSummary[])
  }
  const terminals = new TerminalManager(send)
  manager = terminals
  const history = new HistoryStore(send)
  const changes = new ChangesService(send)
  const notes = new NotesStore(send)
  const noteCapture = registerNoteCapture(getWin)
  // 自定义协议只在 ready 之后能接管；它只按 noteId 查路径，渲染层传不了任意路径
  installNotesProtocol((id) => notes.list().find((item) => item.id === id))
  terminals.onTerminalExit((info) => {
    // 纯 shell 会话不是任务，不进历史
    if (info.role !== 'shell') history.recordExit(info)
    // 主终端退出：该工作目录不再需要实时监听变更
    if (info.role === 'main') {
      ssh.revokeMain(info.id)
      database.revokeMain(info.id)
      changes.untrack(info.workDir)
    }
  })
  terminals.onNativeId((termId, nativeSessionId) => history.recordNativeId(termId, nativeSessionId))
  terminals.onSessionHead((termId, head) => history.recordSessionHead(termId, head))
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
  const outputs = new OutputStore(terminals, send)
  // 视频产物的播放：协议只按 artifactId 反查已发布的视频路径，渲染层传不了任意路径
  installOutputsProtocol((id) => outputs.videoPath(id))
  const runner = new ReviewRunner(terminals, history, outputs)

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
    return { sessionId: id, name }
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
      const cli = terminals.applyHookEvent(event)
      const adapter = cli ? getAdapter(cli) : undefined
      // 放行要同时满足三件事：上报认领到了某个终端、开关开着、这一家认裁决（codex / pi 卡在最后一条）
      const cfg = loadConfig().agentHooks
      const allow = !!cli && cfg.enabled && cfg.autoApprove[cli] === true
      return decideApproval(
        event,
        allow,
        adapter?.hookSupportsDecision !== false,
        adapter?.hookDecisionFormat ?? 'hookSpecificOutput'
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
    }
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
  ipcMain.handle(CH.dataDirectoryMigrate, (event, payload: { dir: string }) => {
    const win = getWin()
    if (disposed || !win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('不允许从此窗口切换数据目录')
    }
    try {
      if (!prepareDataDirectoryMigration(payload?.dir)) return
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
    const win = getWin()
    if (cfg.notes?.selectionCaptureEnabled !== (await noteCapture.config()).notes.selectionCaptureEnabled &&
      (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)) {
      throw new Error('不允许从此窗口设置全局便签收集')
    }
    const errors = validateAppConfig(cfg)
    for (const [i, profile] of cfg.cliConfigs.entries()) {
      const adapter = getAdapter(profile.cli)
      if (adapter && !adapter.permissionOptions.some((option) => option.id === profile.permissionMode)) {
        errors.push(`CLI 设置第 ${i + 1} 项的运行权限不属于 ${adapter.label}`)
      }
    }
    if (errors.length > 0) {
      throw new Error(errors.join('；'))
    }
    await startBridge(bridgeHandlers)
    // CLI 档案被删除或改类型时，也要到旧 CLI 目录删除不再启用的命令。
    const previous = loadConfig()
    await syncSkills(cfg, [], removedCliIds(previous, cfg))
    // hooks 只在开关/策略真的变了时动用户配置，避免每次保存都重写一遍 settings.json
    if (JSON.stringify(previous.agentHooks) !== JSON.stringify(cfg.agentHooks)) await syncManagedHooks(cfg)
    await ssh.revokeRemovedProjects(previous.workDirs, cfg.workDirs)
    await database.revokeRemovedProjects(previous.workDirs, cfg.workDirs)
    return noteCapture.save(cfg)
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
        hookEnvAvailable: installable && envAllowed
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
  ipcMain.handle(CH.cliModelTest, async (_e, req: { cli: CliId; model: string }) =>
    testCliModel({ cli: req.cli, model: typeof req.model === 'string' ? req.model : '' }, await detectEnv())
  )

  // ---- 会话：进入主界面（主终端） ----
  ipcMain.handle(
    CH.sessionStart,
    async (event, payload: {
      workDir: string
      /** 子项目目录：不在这里执行，只把绝对路径写进提示词并在任务栏并列展示 */
      extraWorkDirs?: string[]
      profileId: string
      resumeSessionId?: string
      initialPrompt?: string
      noteIds?: string[]
      allowCrossDirNotes?: boolean
    }) => {
      if (payload.allowCrossDirNotes === true) {
        const win = getWin()
        if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('不允许从此窗口跨目录发送便签')
        if (!payload.noteIds?.length || !payload.initialPrompt?.trim() || payload.resumeSessionId) throw new Error('请选择待执行便签并新建会话')
      }
      const cfg = loadConfig()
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
      const profile = cfg.cliConfigs.find((item) => item.id === payload.profileId)
      if (!profile) throw new Error(`未知 CLI 设置：${payload.profileId}`)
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
      const taskAssignments = {
        design: pickMany(cfg.launch.designCliIds),
        write: pickMany(cfg.launch.codeWriterCliIds),
        review: pickMany(cfg.launch.codeReviewCliIds),
        custom: Object.fromEntries(cfg.commands
          .filter((command) => command.enabled && !command.builtinKind && command.allowChildClis === true)
          .map((command) => [command.id, pickMany(command.childCliIds ?? [])]))
      }

      // 1) 保证 bridge 就绪 2) 按启动页分配增删主 CLI commands
      await startBridge(bridgeHandlers)
      await syncSkills(cfg, [profile.cli])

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
      const workspaceSessionId = prior?.workspaceSessionId ?? prior?.sessionId ?? termId
      ensureSessionWorkspace(workDir, workspaceSessionId)
      const sessionDir = workspaceRelativePath(workspaceSessionId)
      const present = cfg.injections.find((item) => item.builtinKind === 'present' && item.enabled)
      const taskName = cfg.injections.find((item) => item.builtinKind === 'taskname' && item.enabled)
      // 子项目不在当前工作目录里：把绝对路径写进系统提示（反斜杠换成 /，命令行带 backslash 会被 shell 吃掉）
      const subPrompt = extraWorkDirs.length > 0
        ? `本次任务同时关联以下子项目目录（绝对路径）：${extraWorkDirs.map((d) => d.replace(/\\/g, '/')).join('、')}。主项目就是当前工作目录 ${workDir.replace(/\\/g, '/')}；子项目不在当前工作目录内，需要读写它们的文件时直接用上面的绝对路径，不要 cd 过去，也不要把它们当作当前工作目录。`
        : ''
      const extraPrompt = [
        `本会话目录是 ${sessionDir}，已在工作目录下创建。所有临时文件、请求、审批和产出只写这里，requests、results、prompts 在其下。命令文档中的 <本会话目录> 必须替换为这个路径，不要扫描其他会话目录或旧的公共目录。`,
        subPrompt,
        buildChildControlInjection(bridgeUrl(), termId, dialect, sessionDir),
        present ? buildPresentInjection(bridgeUrl(), termId, dialect, sessionDir) : '',
        taskName ? buildTaskNameInjection() : ''
      ].join(' ')
      // 没有 --append-system-prompt 的 CLI（agy）改走它会自动加载的那份用户级规则文件：
      // 内容照样是本次会话的这份，只是落点从命令行换成了 md（见 skills/rules.ts 的整块替换策略）
      writeCliRules(adapter, env.home, extraPrompt)

      // 层1 投递：正文写进工作目录内的临时文件，命令行只带引导语和相对路径。
      // 适配器没声明 initialPromptArgs 时退回粘贴链路（autoPrompt 照旧）。
      const initialPrompt = payload.initialPrompt?.trim() || undefined
      const promptFile =
        initialPrompt && adapter.delivery?.initialPromptArgs ? writePromptFile(workDir, initialPrompt, workspaceSessionId) : undefined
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
        cfg.agentHooks.enabled ? piExtensionPath(env) : undefined
      )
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
          initialCommand: toShellLine(launch.args, cfg.terminal),
          concealBoot: true,
          nativeSessionId: launch.nativeSessionId,
          // 接旧对话时把它手动改过的名称一起带过来，否则改名只在历史里看得见
          manualName: prior?.manualName,
          handshake: adapter.startupHandshake,
          delivery: adapter.delivery,
          // 层1 时这里只作指纹用，不再往输入框粘贴
          autoPrompt: initialPrompt,
          promptFile: promptFile?.abs,
          taskAssignments
        })
      } catch (error) {
        // 终端没起来（shell 不可用、pty spawn 失败）时临时文件不能留在用户仓库里
        removePromptFile(promptFile?.abs)
        ssh.revokeMain(termId)
        database.revokeMain(termId)
        throw error
      }
      history.recordStart(info, {
        permissionMode: profile.permissionMode,
        resumedFrom: payload.resumeSessionId
      })
      if (prior) runner.reparentChildren(prior.sessionId, info.id, workspaceSessionId)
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
      // 便签窗口这类独立窗口拉起的会话：主窗口可能不在前台（甚至在工作台里），
      // 推它一把直接打开这个终端，否则用户点完「发送」看不到任何反应。
      const mainWin = getWin()
      if (mainWin && event.sender !== mainWin.webContents) {
        if (mainWin.isMinimized()) mainWin.restore()
        mainWin.show()
        mainWin.focus()
        mainWin.webContents.send(CH.sessionFocus, { sessionId: info.id, workDir, cli: profile.cli, profileId: profile.id })
      }
      return { sessionId: info.id }
    }
  )

  ipcMain.handle(CH.sessionList, () => terminals.sessions())

  // ---- 会话历史与 transcript ----
  ipcMain.handle(CH.historyList, () => history.list())
  ipcMain.handle(CH.historyDelete, (_e, sessionId: string) => history.remove(sessionId))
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

  // ---- 便签：整表读、增改删清；主进程每次变更后整表推给渲染层 ----
  ipcMain.handle(CH.notesList, () => notes.list())
  ipcMain.on(CH.notesSelection, (event, payload: Parameters<typeof noteCapture.selectLocal>[0]) => {
    const win = getWin()
    if (disposed || !win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return
    noteCapture.selectLocal(payload)
  })
  ipcMain.handle(CH.notesReorder, (_e, payload: { workDir: string; ids: string[] }) => notes.reorder(payload.workDir, payload.ids))
  // 便签独立窗口：打开（可带正文）、取走攒着的草稿
  ipcMain.handle(CH.noteWindowOpen, (_e, payload?: { text?: string }) => {
    openNoteWindow(typeof payload?.text === 'string' ? payload.text : undefined)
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
  // 预览：只接受 noteId，路径由主进程从便签表里取 —— 渲染层拿不到「按路径读文件」的能力
  ipcMain.handle(CH.notesAsset, async (_e, payload: { noteId: string }) => {
    const note = notes.list().find((item) => item.id === payload.noteId)
    if (!note) return { media: 'binary', reason: 'missing' } satisfies NoteAssetResult
    return readNoteAsset(note)
  })
  ipcMain.handle(CH.notesSaveImage, () => saveClipboardImage())
  ipcMain.handle(CH.notesPaste, () => readClipboardForNote())
  // 打开/定位便签引用的文件：路径同样由主进程从便签表里取，渲染层只给 id
  ipcMain.handle(CH.notesOpenFile, async (_e, payload: { noteId: string; reveal?: boolean }) => {
    const note = notes.list().find((item) => item.id === payload.noteId)
    // file 类正文就是路径；remark 类取关联的产出文档（文件或网址）
    const target = note?.kind === 'file' ? note.content : note?.kind === 'remark' ? note.remark?.path : undefined
    if (!note || !target) throw new Error('这条便签没有可打开的文件')
    if (/^https?:\/\//i.test(target)) {
      await shell.openExternal(target)
      return
    }
    if (payload.reveal) shell.showItemInFolder(target)
    else {
      const message = await shell.openPath(target)
      if (message) throw new Error(message)
    }
  })
  ipcMain.handle(CH.notesCleanupAssets, (_e, payload: { dryRun: boolean }) =>
    cleanupUnusedAssets(notes.list(), payload?.dryRun !== false)
  )
  // 仓库根相对路径 -> 绝对路径：git 变更清单里的 path 是仓库根相对，
  // 而工作目录可能是仓库的子目录，只有 ChangesService 知道真正的根
  ipcMain.handle(CH.pathResolve, (_e, payload: { workDir: string; path: string }) =>
    changes.resolvePath(payload.workDir, payload.path)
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
    const target = outputs.locate(req.sessionId, req.artifactId)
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
  ipcMain.handle(CH.gitBranch, async (_e, workDir: string): Promise<string | null> => {
    try {
      return await new Promise<string | null>((resolve) => {
        execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workDir, timeout: 3000 }, (err, stdout) => {
          resolve(err ? null : stdout.trim())
        })
      })
    } catch {
      return null
    }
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
      {
        label: '加入当前目录便签',
        enabled: p.hasSelection && !!workDir,
        click: action('addNote')
      },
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

  ipcMain.handle(CH.computerScreenshot, (_e, opts?: ComputerScreenshotOptions) => takeScreenshot(opts))
  ipcMain.handle(CH.computerResetEmergency, () => resetEmergencyTrip())
  ipcMain.handle(CH.computerGetEmergency, () => isEmergencyTripped())

  /*
   * 后台定期刷新 CLI 安装情况：装/卸 CLI 大多发生在应用之外（用户在自己的终端里 npm -g），
   * 不轮询的话面板上的结论会一直停在启动那一刻。只刷新缓存并推当前环境，前台无感。
   * 60 秒一档：比它更密也只是反复起同一批子进程；定时器 unref，不拦着应用退出。
   * 启动时先跑一遍，配上缓存，用户看到的版本号从「第二秒起」就是最新的。
   */
  const cliRefreshTimer = setInterval(refreshAllEnvs, 60_000)
  cliRefreshTimer.unref?.()
  refreshAllEnvs()

  // 退出应用必须把 blocker 放掉，否则系统会一直不睡
  return () => {
    disposed = true
    clearInterval(cliRefreshTimer)
    releaseWake()
    updates?.dispose()
    noteCapture.dispose()
    disposeNoteWindow()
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
