import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { CH } from '../shared/types'
import type {
  AppConfig,
  ChangeFile,
  ClichildsApi,
  ClipboardPayload,
  CliDetectRequest,
  CliId,
  CliStatus,
  DiscoverReq,
  ExplorerFileContent,
  ExplorerItem,
  ExplorerLocateResult,
  ExternalEditorId,
  ExternalEditorStatus,
  FlowControlAction,
  FlowRunState,
  GitActResult,
  GitBranches,
  GitBranchOpResult,
  GitBranchSwitchResult,
  GitChangeAction,
  GitCompareFileContent,
  GitCompareList,
  GitCommitDetail,
  GitCommitResult,
  GitConflictContent,
  GitConflictFile,
  GitDiffResult,
  GitLogPage,
  GitLogQuery,
  GitMergeState,
  GitPatchContent,
  GitPatchFile,
  GitPatchResult,
  GitPendingPush,
  GitPushResult,
  GitResetMode,
  GitResetResult,
  GitResolveResult,
  GitResolveSide,
  HistoryRecord,
  MobileStatus,
  MobileTunnelState,
  Note,
  NoteInlineImageResult,
  NoteKind,
  NoteRemarkLink,
  NoteStatus,
  NoteWindowDraftPayload,
  NotifyRobotKind,
  NotifySendResult,
  NotifyStatus,
  OutputBundle,
  PromptContent,
  PromptHistoryContent,
  PromptHistoryEntry,
  PromptInfo,
  PromptOpResult,
  PromptOptimizeApplyResult,
  PromptOptimizeJob,
  PromptOptimizeJobDetail,
  PromptTag,
  ScheduledTask,
  SessionSummary,
  TermMenuAction,
  TerminalKind,
  TranscriptReq,
  UpdateState,
  WorkDirInitSnapshot,
  WslStatus
} from '../shared/types'

function subscribe<T>(channel: string, cb: (p: T) => void): () => void {
  const listener = (_e: unknown, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: ClichildsApi = {
  database: {
    getSnapshot: () => ipcRenderer.invoke(CH.databaseGetSnapshot),
    updateConfig: update => ipcRenderer.invoke(CH.databaseUpdateConfig, update),
    testConnection: id => ipcRenderer.invoke(CH.databaseTest, id),
    listTables: input => ipcRenderer.invoke(CH.databaseTables, input),
    tableDetail: input => ipcRenderer.invoke(CH.databaseTableDetail, input),
    submitQuery: query => ipcRenderer.invoke(CH.databaseSubmitQuery, query),
    browseTable: query => ipcRenderer.invoke(CH.databaseBrowseTable, query),
    deleteRows: input => ipcRenderer.invoke(CH.databaseDeleteRows, input),
    requestInspect: key => ipcRenderer.invoke(CH.databaseInspect, key),
    requestDecide: decision => ipcRenderer.invoke(CH.databaseDecide, decision),
    requestCancel: key => ipcRenderer.invoke(CH.databaseCancel, key),
    onChanged: callback => subscribe(CH.databaseChanged, callback)
  },
  databaseResolveScope: dir => ipcRenderer.invoke(CH.databaseResolveScope, dir),
  databasePickFile: () => ipcRenderer.invoke(CH.databasePickFile),
  ssh: {
    getSnapshot: () => ipcRenderer.invoke(CH.sshGetSnapshot),
    updateConfig: (update) => ipcRenderer.invoke(CH.sshUpdateConfig, update),
    connect: (request) => ipcRenderer.invoke(CH.sshConnect, request),
    disconnect: (id) => ipcRenderer.invoke(CH.sshDisconnect, id),
    authRespond: (response) => ipcRenderer.invoke(CH.sshAuthRespond, response),
    trustHostKey: (decision) => ipcRenderer.invoke(CH.sshTrustHostKey, decision),
    terminalOpen: (id) => ipcRenderer.invoke(CH.sshTerminalOpen, id),
    terminalClose: (id) => ipcRenderer.invoke(CH.sshTerminalClose, id),
    terminalWrite: (input) => ipcRenderer.invoke(CH.sshTerminalWrite, input),
    terminalResize: (input) => ipcRenderer.invoke(CH.sshTerminalResize, input),
    terminalAttach: (id) => ipcRenderer.invoke(CH.sshTerminalAttach, id),
    terminalDetach: (id) => ipcRenderer.invoke(CH.sshTerminalDetach, id),
    requestInspect: (key) => ipcRenderer.invoke(CH.sshRequestInspect, key),
    requestDecide: (decision) => ipcRenderer.invoke(CH.sshRequestDecide, decision),
    requestCancel: (key) => ipcRenderer.invoke(CH.sshRequestCancel, key),
    onChanged: (cb) => subscribe(CH.sshChanged, cb),
    onTerminalData: (cb) => subscribe(CH.sshTerminalData, cb),
    onTerminalExit: (cb) => subscribe(CH.sshTerminalExit, cb)
  },
  sshResolveScope: (workDir) => ipcRenderer.invoke(CH.sshResolveScope, workDir),
  sshPickIdentity: () => ipcRenderer.invoke(CH.sshPickIdentity),
  configGet: () => ipcRenderer.invoke(CH.configGet),
  configSet: (cfg: AppConfig) => ipcRenderer.invoke(CH.configSet, cfg),
  dataDirectoryGet: () => ipcRenderer.invoke(CH.dataDirectoryGet),
  dataDirectoryMigrate: (payload) => ipcRenderer.invoke(CH.dataDirectoryMigrate, payload),
  cliDetect: (req?: CliDetectRequest) => ipcRenderer.invoke(CH.cliDetect, req),
  cliManage: (req) => ipcRenderer.invoke(CH.cliManage, req),
  cliNodeInstall: (req) => ipcRenderer.invoke(CH.cliNodeInstall, req),
  notesReorder: (req) => ipcRenderer.invoke(CH.notesReorder, req),
  notesMove: (req: { id: string; workDir: string; beforeId?: string }) => ipcRenderer.invoke(CH.notesMove, req),
  cliModelTest: (req: { cli: CliId; model: string; reasoningEffort?: string; contextWindow?: number }) =>
    ipcRenderer.invoke(CH.cliModelTest, req),
  cliDetectModels: (cli: CliId) => ipcRenderer.invoke(CH.cliDetectModels, cli),
  dirPick: (opts?: { create?: boolean }) => ipcRenderer.invoke(CH.dirPick, opts),
  dirOpen: (dir: string) => ipcRenderer.invoke(CH.dirOpen, dir),
  editorsDetect: (): Promise<ExternalEditorStatus[]> => ipcRenderer.invoke(CH.editorsDetect),
  editorOpen: (payload: { editor: ExternalEditorId; dir: string }): Promise<void> =>
    ipcRenderer.invoke(CH.editorOpen, payload),
  dirTimes: (dirs: string[]) => ipcRenderer.invoke(CH.dirTimes, { dirs }),
  pasteFiles: (): Promise<string[]> => ipcRenderer.invoke(CH.pasteFiles),
  bridgeInfo: () => ipcRenderer.invoke(CH.bridgeInfo),
  mobileInfo: () => ipcRenderer.invoke(CH.mobileInfo),
  mobileResetToken: () => ipcRenderer.invoke(CH.mobileResetToken),
  mobileTunnelInfo: () => ipcRenderer.invoke(CH.mobileTunnelInfo),
  mobileTunnelInstall: () => ipcRenderer.invoke(CH.mobileTunnelInstall),
  mobileTunnelStart: () => ipcRenderer.invoke(CH.mobileTunnelStart),
  mobileTunnelStop: () => ipcRenderer.invoke(CH.mobileTunnelStop),
  notifyStatus: (): Promise<NotifyStatus> => ipcRenderer.invoke(CH.notifyStatus),
  notifyTest: (kind: NotifyRobotKind): Promise<NotifySendResult> => ipcRenderer.invoke(CH.notifyTest, kind),
  skillsSync: () => ipcRenderer.invoke(CH.skillsSync),
  sessionStart: (payload: {
    workDir: string
    profileId: string
    resumeSessionId?: string
    flowId?: string
    teamId?: string
    initialPrompt?: string
    flowTask?: string
    noteIds?: string[]
    allowCrossDirNotes?: boolean
    isMemorySummary?: boolean
  }) => ipcRenderer.invoke(CH.sessionStart, payload),
  sessionList: () => ipcRenderer.invoke(CH.sessionList),
  historyList: () => ipcRenderer.invoke(CH.historyList),
  historyDelete: (sessionId: string) => ipcRenderer.invoke(CH.historyDelete, sessionId),
  sessionRename: (payload: { sessionId: string; name: string }) => ipcRenderer.invoke(CH.sessionRename, payload),
  sessionDiscover: (req: DiscoverReq) => ipcRenderer.invoke(CH.sessionDiscover, req),
  transcriptRead: (req: TranscriptReq) => ipcRenderer.invoke(CH.transcriptRead, req),
  promptList: (): Promise<PromptInfo[]> => ipcRenderer.invoke(CH.promptList),
  promptSearch: (query: string): Promise<string[]> => ipcRenderer.invoke(CH.promptSearch, query),
  promptRead: (name: string): Promise<PromptContent> => ipcRenderer.invoke(CH.promptRead, name),
  promptCreate: (payload: { name: string; content?: string; tagIds?: string[] }): Promise<PromptContent> =>
    ipcRenderer.invoke(CH.promptCreate, payload),
  promptSave: (payload: { name: string; content: string }): Promise<PromptContent> =>
    ipcRenderer.invoke(CH.promptSave, payload),
  promptRename: (payload: { from: string; to: string }): Promise<PromptContent> =>
    ipcRenderer.invoke(CH.promptRename, payload),
  promptDelete: (name: string): Promise<PromptOpResult> => ipcRenderer.invoke(CH.promptDelete, name),
  openPromptWindow: (name: string): Promise<void> => ipcRenderer.invoke(CH.promptWindowOpen, name),
  takePromptWindowTarget: (): Promise<string | null> => ipcRenderer.invoke(CH.promptWindowTake),
  onPromptWindowTarget: (cb) => subscribe<string>(CH.promptWindowTarget, cb),
  onPromptWindowFlush: (cb) => subscribe(CH.promptWindowFlush, cb),
  notifyPromptWindowFlushed: (): void => {
    ipcRenderer.send(CH.promptWindowFlushed)
  },
  promptTagList: (): Promise<PromptTag[]> => ipcRenderer.invoke(CH.promptTagList),
  promptTagCreate: (name: string): Promise<PromptTag> => ipcRenderer.invoke(CH.promptTagCreate, name),
  promptTagRename: (payload: { id: string; name: string }): Promise<PromptTag> =>
    ipcRenderer.invoke(CH.promptTagRename, payload),
  promptTagDelete: (id: string): Promise<void> => ipcRenderer.invoke(CH.promptTagDelete, id),
  promptSetTags: (payload: { name: string; tagIds: string[] }): Promise<PromptInfo> =>
    ipcRenderer.invoke(CH.promptSetTags, payload),
  promptHistoryList: (name: string): Promise<PromptHistoryEntry[]> =>
    ipcRenderer.invoke(CH.promptHistoryList, name),
  promptHistoryRead: (payload: { name: string; id: string }): Promise<PromptHistoryContent> =>
    ipcRenderer.invoke(CH.promptHistoryRead, payload),
  promptHistoryRestore: (payload: { name: string; id: string }): Promise<PromptContent> =>
    ipcRenderer.invoke(CH.promptHistoryRestore, payload),
  promptOptimizeStart: (payload: { name: string; profileId: string }): Promise<PromptOptimizeJob> =>
    ipcRenderer.invoke(CH.promptOptimizeStart, payload),
  promptOptimizeList: (): Promise<PromptOptimizeJob[]> => ipcRenderer.invoke(CH.promptOptimizeList),
  promptOptimizeRead: (id: string): Promise<PromptOptimizeJobDetail> =>
    ipcRenderer.invoke(CH.promptOptimizeRead, id),
  promptOptimizeApply: (payload: { id: string; force?: boolean }): Promise<PromptOptimizeApplyResult> =>
    ipcRenderer.invoke(CH.promptOptimizeApply, payload),
  promptOptimizeDiscard: (id: string): Promise<void> => ipcRenderer.invoke(CH.promptOptimizeDiscard, id),
  onPromptOptimizeChanged: (cb) => subscribe<PromptOptimizeJob[]>(CH.promptOptimizeChanged, cb),
  flowRunGet: (payload: { sessionId?: string; workDir?: string; workspaceSessionId?: string }) =>
    ipcRenderer.invoke(CH.flowRunGet, payload),
  flowControl: (payload: { sessionId: string; action: FlowControlAction }) => ipcRenderer.invoke(CH.flowControl, payload),
  flowUpdateNode: (payload: { sessionId: string; nodeId: string; profileIds: string[] }) =>
    ipcRenderer.invoke(CH.flowUpdateNode, payload),
  flowOpenOutput: (payload: { sessionId?: string; path: string; workDir?: string; workspaceSessionId?: string }) =>
    ipcRenderer.invoke(CH.flowOpenOutput, payload),
  flowAnswerBubble: (payload: {
    sessionId: string
    bubbleId: string
    action: 'answer' | 'dismiss'
    optionId?: string
  }) => ipcRenderer.invoke(CH.flowAnswerBubble, payload),
  onFlowRunChanged: (cb) => subscribe<FlowRunState>(CH.flowRunChanged, cb),
  termWrite: (id: string, data: string) => ipcRenderer.send(CH.termWrite, { id, data }),
  termResize: (id: string, cols: number, rows: number) =>
    ipcRenderer.send(CH.termResize, { id, cols, rows }),
  termKill: (id: string) => ipcRenderer.send(CH.termKill, { id }),
  termRestart: (id: string) => ipcRenderer.invoke(CH.termRestart, { id }),
  childResume: (sessionId, termId) => ipcRenderer.invoke(CH.childResume, { sessionId, termId }),
  termRetryPrompt: (id: string) => ipcRenderer.send(CH.termRetryPrompt, { id }),
  termAttach: (id: string) => ipcRenderer.invoke(CH.termAttach, id),
  termDetach: (id: string) => ipcRenderer.send(CH.termDetach, { id }),
  termPreview: (ids: string[]) => ipcRenderer.invoke(CH.termPreview, ids),
  onSessionsChanged: (cb) => subscribe<SessionSummary[]>(CH.sessionsChanged, cb),
  onCliStatusChanged: (cb) => subscribe<CliStatus[]>(CH.cliStatusChanged, cb),
  onSessionFocus: (cb) => subscribe<{ sessionId: string; workDir: string; cli: CliId; profileId: string }>(CH.sessionFocus, cb),
  onHistoryChanged: (cb) => subscribe<HistoryRecord[]>(CH.historyChanged, cb),
  showTermMenu: (payload: { id: string; hasSelection: boolean }) =>
    ipcRenderer.send(CH.termMenu, payload),
  onTermMenuAction: (cb) => subscribe<{ id: string; action: TermMenuAction; workDir?: string }>(CH.termMenuAction, cb),
  onTermData: (cb) => subscribe<{ id: string; data: string }>(CH.termData, cb),
  onTermExit: (cb) => subscribe<{ id: string }>(CH.termExit, cb),
  notesList: (): Promise<Note[]> => ipcRenderer.invoke(CH.notesList),
  notesAdd: (payload: {
    workDir: string
    kind: NoteKind
    content: string
    title?: string
    remark?: NoteRemarkLink
  }): Promise<Note> => ipcRenderer.invoke(CH.notesAdd, payload),
  notesUpdate: (payload: { id: string; title?: string; content?: string; status?: NoteStatus }): Promise<void> =>
    ipcRenderer.invoke(CH.notesUpdate, payload),
  notesRemove: (id: string): Promise<void> => ipcRenderer.invoke(CH.notesRemove, id),
  notesClear: (payload?: { workDir?: string }): Promise<void> => ipcRenderer.invoke(CH.notesClear, payload),
  onNotesChanged: (cb) => subscribe<Note[]>(CH.notesChanged, cb),
  notesSelection: (payload) => ipcRenderer.send(CH.notesSelection, payload),
  onNotesCaptureState: (cb) => subscribe<boolean>(CH.notesCaptureState, cb),
  onNoteWindowDraft: (cb) => subscribe<NoteWindowDraftPayload>(CH.noteWindowDraft, cb),
  openNoteWindow: (payload) => ipcRenderer.invoke(CH.noteWindowOpen, payload),
  takeNoteDraft: (): Promise<NoteWindowDraftPayload> => ipcRenderer.invoke(CH.noteDraftTake),
  noteWindowPin: (payload: { pinned: boolean }): Promise<boolean> => ipcRenderer.invoke(CH.noteWindowPin, payload),
  notesInlineImage: (payload: { src: string; workDir?: string }): Promise<NoteInlineImageResult> =>
    ipcRenderer.invoke(CH.notesInlineImage, payload),
  notesSaveImage: (): Promise<string | null> => ipcRenderer.invoke(CH.notesSaveImage),
  notesPaste: (): Promise<ClipboardPayload> => ipcRenderer.invoke(CH.notesPaste),
  notesOpenFile: (payload: { noteId: string; reveal?: boolean }): Promise<void> =>
    ipcRenderer.invoke(CH.notesOpenFile, payload),
  notesCleanupAssets: (payload: { dryRun: boolean }): Promise<{ removed: number; bytes: number }> =>
    ipcRenderer.invoke(CH.notesCleanupAssets, payload),
  notesExportTempFile: (payload: { title?: string; content: string }): Promise<{ path: string }> =>
    ipcRenderer.invoke(CH.notesExportTempFile, payload),
  pathResolve: (payload: { workDir: string; path: string }): Promise<string> =>
    ipcRenderer.invoke(CH.pathResolve, payload),
  fsListDir: (payload: { workDir: string; dirPath?: string }): Promise<ExplorerItem[]> =>
    ipcRenderer.invoke(CH.fsListDir, payload),
  fsReadFile: (payload: { workDir: string; relativePath: string }): Promise<ExplorerFileContent> =>
    ipcRenderer.invoke(CH.fsReadFile, payload),
  fsLocateFile: (payload: { workDir: string; target: string }): Promise<ExplorerLocateResult> =>
    ipcRenderer.invoke(CH.fsLocateFile, payload),
  fsReveal: (payload: { workDir: string; relativePath: string }): Promise<void> =>
    ipcRenderer.invoke(CH.fsReveal, payload),
  // 拖入文件取本地路径：这是渲染进程能力（不是 IPC），且必须在 preload 里调 ——
  // 渲染层 contextIsolation 下拿不到 webUtils。非本地文件（网页拖来的）返回空串。
  getPathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
  outputList: (sessionId: string) => ipcRenderer.invoke(CH.outputList, sessionId),
  outputRead: (req: { sessionId: string; artifactId: string }) => ipcRenderer.invoke(CH.outputRead, req),
  outputAsset: (req: { sessionId: string; artifactId: string; src: string }) =>
    ipcRenderer.invoke(CH.outputAsset, req),
  outputReveal: (req: { sessionId: string; artifactId: string }) => ipcRenderer.invoke(CH.outputReveal, req),
  onOutputsChanged: (cb) => subscribe<{ sessionId: string; bundles: OutputBundle[] }>(CH.outputsChanged, cb),
  externalOpen: (url: string) => ipcRenderer.invoke(CH.externalOpen, url),
  updateState: (): Promise<UpdateState> => ipcRenderer.invoke(CH.updateState),
  updateCheck: (): Promise<UpdateState> => ipcRenderer.invoke(CH.updateCheck),
  updateDownload: (): Promise<UpdateState> => ipcRenderer.invoke(CH.updateDownload),
  updateInstall: (): Promise<void> => ipcRenderer.invoke(CH.updateInstall),
  updateDismiss: (version: string): Promise<void> => ipcRenderer.invoke(CH.updateDismiss, version),
  onUpdateChanged: (cb) => subscribe<UpdateState>(CH.updateChanged, cb),
  onMobileStatusChanged: (cb) => subscribe<MobileStatus>(CH.mobileStatusChanged, cb),
  onMobileTunnelChanged: (cb) => subscribe<MobileTunnelState>(CH.mobileTunnelChanged, cb),
  onNotifyStatusChanged: (cb) => subscribe<NotifyStatus>(CH.notifyStatusChanged, cb),
  gitBranch: (workDir: string) => ipcRenderer.invoke(CH.gitBranch, workDir),
  workDirInitGet: (): Promise<WorkDirInitSnapshot> => ipcRenderer.invoke(CH.workDirInitGet),
  workDirInitRefresh: (dirs: string[]): Promise<WorkDirInitSnapshot> =>
    ipcRenderer.invoke(CH.workDirInitRefresh, dirs),
  onWorkDirInitChanged: (cb) => subscribe<WorkDirInitSnapshot>(CH.workDirInitChanged, cb),
  gitChangesList: (workDir: string): Promise<ChangeFile[]> => ipcRenderer.invoke(CH.gitChangesList, workDir),
  gitChangesWatch: (workDir: string): Promise<void> => ipcRenderer.invoke(CH.gitChangesWatch, workDir),
  gitChangesUnwatch: (workDir: string): Promise<void> => ipcRenderer.invoke(CH.gitChangesUnwatch, workDir),
  gitChangesRefresh: (workDir: string): Promise<void> => ipcRenderer.invoke(CH.gitChangesRefresh, workDir),
  gitDiff: (req: { workDir: string; path: string; origPath?: string }): Promise<GitDiffResult> =>
    ipcRenderer.invoke(CH.gitDiff, req),
  gitReveal: (req: { workDir: string; path: string }): Promise<void> =>
    ipcRenderer.invoke(CH.gitReveal, req),
  gitAct: (req: { workDir: string; action: GitChangeAction; paths: string[] }): Promise<GitActResult> =>
    ipcRenderer.invoke(CH.gitChangeAct, req),
  gitCommit: (req: { workDir: string; message: string }): Promise<GitCommitResult> =>
    ipcRenderer.invoke(CH.gitCommit, req),
  gitPush: (workDir: string): Promise<GitPushResult> => ipcRenderer.invoke(CH.gitPush, workDir),
  gitPendingPush: (workDir: string): Promise<GitPendingPush> =>
    ipcRenderer.invoke(CH.gitPendingPush, workDir),
  gitResetCommits: (req: {
    workDir: string
    hashes: string[]
    mode: GitResetMode
  }): Promise<GitResetResult> => ipcRenderer.invoke(CH.gitResetCommits, req),
  gitPatchList: (workDir: string): Promise<GitPatchFile[]> =>
    ipcRenderer.invoke(CH.gitPatchList, workDir),
  gitPatchCreate: (req: { workDir: string; hashes: string[] }): Promise<GitPatchResult> =>
    ipcRenderer.invoke(CH.gitPatchCreate, req),
  gitPatchApply: (req: { workDir: string; name: string }): Promise<GitPatchResult> =>
    ipcRenderer.invoke(CH.gitPatchApply, req),
  gitPatchDelete: (req: { workDir: string; names: string[] }): Promise<GitPatchResult> =>
    ipcRenderer.invoke(CH.gitPatchDelete, req),
  gitPatchRead: (req: { workDir: string; name: string }): Promise<GitPatchContent> =>
    ipcRenderer.invoke(CH.gitPatchRead, req),
  gitLog: (query: GitLogQuery): Promise<GitLogPage> => ipcRenderer.invoke(CH.gitLog, query),
  gitBranchList: (workDir: string): Promise<GitBranches> =>
    ipcRenderer.invoke(CH.gitBranchList, workDir),
  gitBranchCreate: (req: { workDir: string; name: string; base: string }): Promise<GitBranchOpResult> =>
    ipcRenderer.invoke(CH.gitBranchCreate, req),
  gitBranchCreateSwitch: (req: {
    workDir: string
    name: string
    base: string
  }): Promise<GitBranchOpResult> => ipcRenderer.invoke(CH.gitBranchCreateSwitch, req),
  gitBranchRename: (req: { workDir: string; from: string; to: string }): Promise<GitBranchOpResult> =>
    ipcRenderer.invoke(CH.gitBranchRename, req),
  gitFetch: (workDir: string): Promise<GitActResult> => ipcRenderer.invoke(CH.gitFetch, workDir),
  gitBranchSwitch: (req: {
    workDir: string
    name: string
    remote: boolean
    stashFirst?: boolean
  }): Promise<GitBranchSwitchResult> => ipcRenderer.invoke(CH.gitBranchSwitch, req),
  gitBranchDelete: (req: { workDir: string; name: string }): Promise<GitBranchOpResult> =>
    ipcRenderer.invoke(CH.gitBranchDelete, req),
  gitBranchMerge: (req: { workDir: string; name: string }): Promise<GitActResult> =>
    ipcRenderer.invoke(CH.gitBranchMerge, req),
  gitBranchPush: (req: { workDir: string; name: string }): Promise<GitPushResult> =>
    ipcRenderer.invoke(CH.gitBranchPush, req),
  gitBranchPull: (workDir: string): Promise<GitActResult> =>
    ipcRenderer.invoke(CH.gitBranchPull, workDir),
  gitCompareBranchList: (req: { workDir: string; right: string }): Promise<GitCompareList> =>
    ipcRenderer.invoke(CH.gitCompareBranchList, req),
  gitCompareBranchFile: (req: {
    workDir: string
    right: string
    path: string
  }): Promise<GitCompareFileContent> => ipcRenderer.invoke(CH.gitCompareBranchFile, req),
  gitCompareApply: (req: {
    workDir: string
    right: string
    path: string
    content: string
    delete?: boolean
  }): Promise<GitActResult> => ipcRenderer.invoke(CH.gitCompareApply, req),
  gitCommitDetail: (req: { workDir: string; hash: string }): Promise<GitCommitDetail> =>
    ipcRenderer.invoke(CH.gitCommitDetail, req),
  gitCommitFileDiff: (req: {
    workDir: string
    hash: string
    path: string
    origPath?: string
  }): Promise<GitDiffResult> => ipcRenderer.invoke(CH.gitCommitFileDiff, req),
  gitConflictList: (workDir: string): Promise<GitConflictFile[]> =>
    ipcRenderer.invoke(CH.gitConflictList, workDir),
  gitConflictContent: (req: { workDir: string; path: string }): Promise<GitConflictContent> =>
    ipcRenderer.invoke(CH.gitConflictContent, req),
  gitConflictStatus: (workDir: string): Promise<GitMergeState> =>
    ipcRenderer.invoke(CH.gitConflictStatus, workDir),
  gitConflictResolve: (req: {
    workDir: string
    paths: string[]
    side: GitResolveSide
  }): Promise<GitResolveResult> => ipcRenderer.invoke(CH.gitConflictResolve, req),
  gitConflictSave: (req: {
    workDir: string
    path: string
    content: string
    markResolved: boolean
  }): Promise<GitResolveResult> => ipcRenderer.invoke(CH.gitConflictSave, req),
  gitMergeAbort: (workDir: string): Promise<GitActResult> =>
    ipcRenderer.invoke(CH.gitMergeAbort, workDir),
  onGitChanges: (cb) => subscribe<{ workDir: string; files: ChangeFile[] }>(CH.gitChanges, cb),
  termOpenShell: (workDir: string, kind?: TerminalKind) =>
    ipcRenderer.invoke(CH.termOpenShell, { workDir, kind }),
  termOpenExternal: (id: string) => ipcRenderer.invoke(CH.termOpenExternal, { id }),
  wslStatus: (force?: boolean): Promise<WslStatus> => ipcRenderer.invoke(CH.wslStatus, force === true),
  setTitleBarTheme: (payload: { color: string; symbolColor: string }) =>
    ipcRenderer.send(CH.titleBarTheme, payload),
  handoffWrite: (payload: { name: string; text: string }) =>
    ipcRenderer.invoke(CH.handoffWrite, payload),
  windowMinimize: () => ipcRenderer.invoke(CH.windowMinimize),
  windowMaximize: () => ipcRenderer.invoke(CH.windowMaximize),
  windowClose: () => ipcRenderer.invoke(CH.windowClose),
  windowIsMaximized: () => ipcRenderer.invoke(CH.windowIsMaximized),
  onWindowMaximizedChange: (cb) => subscribe<boolean>(CH.windowMaximizedChange, cb),
  computerScreenshot: (options) => ipcRenderer.invoke(CH.computerScreenshot, options),
  computerResetEmergency: () => ipcRenderer.invoke(CH.computerResetEmergency),
  computerGetEmergency: () => ipcRenderer.invoke(CH.computerGetEmergency),
  memoryGetOverview: (workDir?: string) => ipcRenderer.invoke(CH.memoryGetOverview, { workDir }),
  memoryGetGlobalPendingCount: () => ipcRenderer.invoke(CH.memoryGetGlobalPendingCount),
  memoryGetDirPendingCount: (workDir: string) => ipcRenderer.invoke(CH.memoryGetDirPendingCount, { workDir }),
  memoryGetPendingCandidatesCount: (workDir?: string) => ipcRenderer.invoke(CH.memoryGetPendingCandidatesCount, { workDir }),
  memorySummarizePrompt: (req) => ipcRenderer.invoke(CH.memorySummarizePrompt, req),
  memorySetSessionStatus: (req) => ipcRenderer.invoke(CH.memorySetSessionStatus, req),
  memoryRenameSession: (req) => ipcRenderer.invoke(CH.memoryRenameSession, req),
  memoryEntryUpsert: (req) => ipcRenderer.invoke(CH.memoryEntryUpsert, req),
  memoryEntryDelete: (req) => ipcRenderer.invoke(CH.memoryEntryDelete, req),
  memoryEntryReplace: (req) => ipcRenderer.invoke(CH.memoryEntryReplace, req),
  memoryOptimizeProposals: (workDir: string) => ipcRenderer.invoke(CH.memoryOptimizeProposals, { workDir }),
  memoryOptimizeProposalView: (req: { workDir: string; id: string }) =>
    ipcRenderer.invoke(CH.memoryOptimizeProposalView, req),
  memoryOptimizeApply: (req: { workDir: string; id: string; updatedAt?: number }) =>
    ipcRenderer.invoke(CH.memoryOptimizeApply, req),
  memoryOptimizeDiscard: (req: { workDir: string; id: string }) =>
    ipcRenderer.invoke(CH.memoryOptimizeDiscard, req),
  onMemoryOptimizeProposalStaged: (cb) =>
    subscribe<{ workDir: string; proposalId: string }>(CH.memoryOptimizeProposalStaged, cb),
  memoryResolveCandidate: (req) => ipcRenderer.invoke(CH.memoryResolveCandidate, req),
  memoryIndexStatus: (workDir) => ipcRenderer.invoke(CH.memoryIndexStatus, workDir),
  memoryRebuildIndex: (workDir) => ipcRenderer.invoke(CH.memoryRebuildIndex, workDir),
  memorySearchTest: (req) => ipcRenderer.invoke(CH.memorySearchTest, req),
  scheduleList: () => ipcRenderer.invoke(CH.scheduleList),
  scheduleSave: (task: ScheduledTask) => ipcRenderer.invoke(CH.scheduleSave, task),
  scheduleRemove: (id) => ipcRenderer.invoke(CH.scheduleRemove, id),
  scheduleRunNow: (id) => ipcRenderer.invoke(CH.scheduleRunNow, id),
  onScheduleChanged: (cb) => subscribe(CH.scheduleChanged, cb)
}

contextBridge.exposeInMainWorld('clichilds', api)

export type { CliStatus }
