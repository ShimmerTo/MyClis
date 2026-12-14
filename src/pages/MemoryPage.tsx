import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  CliId,
  MemoryConfig,
  MemoryEntry,
  MemoryEntryKind,
  MemoryFeedbackConfig,
  MemoryIndexStatus,
  MemoryOptimizeProposal,
  MemoryOptimizeProposalView,
  MemoryOptimizeTarget,
  MemoryOverview,
  MemoryPromptConfig,
  MemoryScope,
  MemorySearchHit,
  SessionMemoryRecord,
  SessionMemoryStatus
} from '@shared/types'
import { DEFAULT_MEMORY_PROMPT_CONFIG } from '@shared/types'
import { SelectCombo } from '../components/SelectCombo'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { refreshDirPendingMemoryCount, refreshGlobalPendingMemoryCount, refreshPendingCandidateCount, saveConfig, useSettings } from '../store'
import { toast, toastOk, toastFail } from '../components/ToastHost'
import { sameDir, sortWorkDirs } from '../notes'
import { getMemoryWorkDir, rememberMemoryWorkDir } from '../memoryDir'
import { MemoryIndexPanel, PendingSessionsPanel, ConfigPanel } from '../components/MemoryPanels'
import type { MemoryViewTab } from '../components/MemoryPanels'
import {
  SummarizeDialog,
  SessionDetailDialog,
  BatchSummarizeDialog,
  ProposalCompareDialog,
  OptimizeDialog
} from '../components/MemoryDialogs'
import {
  EntryEditorModal,
  PITFALL_CATEGORY_SUGGESTIONS,
  USER_CATEGORY_SUGGESTIONS,
  filterTasksIndexByDay,
  formatOptimizeTargetLabel,
  getDayRange,
  iconSvg,
  localDayKey,
  matchDay,
  toLocalDayKey,
  type MemoryTimeFilter
} from '../components/MemoryParts'

interface Props {
  onNav: (v: View) => void
  /** 会话已由主进程拉起：直接打开该会话的终端，不再跳到 CLI 编排页 */
  onOpenSession: (session: { sessionId: string; workDir: string; profileId: string; cli: CliId }) => void
  /** 页面是否真正可见：常驻页切走后只隐藏不卸载，重新可见时要补一次拉取 */
  active: boolean
}

export default function MemoryPage({ onNav, onOpenSession, active }: Props): JSX.Element {
  const { cfg, clis, setCfg, loadError } = useSettings()
  const [saveOk, setSaveOk] = useState(false)
  const [metaLoading, setMetaLoading] = useState(true)
  const [sessionsLoading, setSessionsLoading] = useState(true)
  const [actionBusySessionIds, setActionBusySessionIds] = useState<Set<string>>(new Set())
  const [overview, setOverview] = useState<MemoryOverview | null>(null)
  const [selectedWorkDir, setSelectedWorkDir] = useState<string>('')
  const [activeTab, setActiveTab] = useState<MemoryViewTab>('project')
  /** 一级分区：记忆索引（设计图主体）/ 待总结会话 / 配置（设计图缺，补齐） */
  const [panel, setPanel] = useState<'index' | 'sessions' | 'config'>('index')
  /** 检索栏本地过滤词，与后端检索测试的 searchQuery 相互独立 */
  const [memFilter, setMemFilter] = useState<string>('')
  /** 左列表选中的条目 id，驱动右侧详情卡 */
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null)
  /** 条目编辑器：null = 未打开；id 存在表示编辑 */
  const [entryEditor, setEntryEditor] = useState<{
    scope: MemoryScope
    kind: MemoryEntryKind
    id?: string
    category: string
    content: string
  } | null>(null)
  const [entryBusy, setEntryBusy] = useState<boolean>(false)
  /** CLI 精简弹窗 */
  const [optimizeOpen, setOptimizeOpen] = useState<boolean>(false)
  const [optimizeTarget, setOptimizeTarget] = useState<MemoryOptimizeTarget>({
    target: 'entries',
    scope: 'project',
    kind: 'pitfall'
  })
  const [optimizeProfileId, setOptimizeProfileId] = useState<string>('')
  const [optimizeBusy, setOptimizeBusy] = useState<boolean>(false)
  /** CLI 精简的待确认提案：AI 提交后先落盘，用户点「同意」才写入 */
  const [optimizeProposals, setOptimizeProposals] = useState<MemoryOptimizeProposal[]>([])
  /** 正在查看对比的提案；null = 弹窗关着 */
  const [proposalView, setProposalView] = useState<MemoryOptimizeProposalView | null>(null)
  const [proposalBusy, setProposalBusy] = useState<boolean>(false)
  /** 放弃提案的就地二次确认：第一次点击只进入确认态 */
  const [proposalDiscardArmed, setProposalDiscardArmed] = useState<boolean>(false)
  const [indexStatus, setIndexStatus] = useState<MemoryIndexStatus | null>(null)
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [searchEngine, setSearchEngine] = useState<'fts' | 'scan' | ''>('')
  const [searchHits, setSearchHits] = useState<MemorySearchHit[]>([])
  const [searchBusy, setSearchBusy] = useState<boolean>(false)
  const [summarizingSession, setSummarizingSession] = useState<SessionMemoryRecord | null>(null)
  const [viewingDetailSession, setViewingDetailSession] = useState<SessionMemoryRecord | null>(null)
  /** 编排归档读不到时退回对话正文：换一条会话就重置 */
  const [detailShowTranscript, setDetailShowTranscript] = useState(false)
  useEffect(() => {
    setDetailShowTranscript(false)
  }, [viewingDetailSession?.id])
  const [summaryProfileId, setSummaryProfileId] = useState<string>('')
  const [summaryExtraRequirement, setSummaryExtraRequirement] = useState<string>('')
  const [summarizingBusy, setSummarizingBusy] = useState<boolean>(false)
  const [batchSummarizingModalOpen, setBatchSummarizingModalOpen] = useState<boolean>(false)
  const [batchSummaryProfileId, setBatchSummaryProfileId] = useState<string>('')
  const [batchSummaryExtraRequirement, setBatchSummaryExtraRequirement] = useState<string>('')
  const [batchSummarizingBusy, setBatchSummarizingBusy] = useState<boolean>(false)
  const [sessionListTab, setSessionListTab] = useState<'pending' | 'summarized' | 'skipped'>('pending')
  /** 「防错规则与任务归档」栏的时间筛选：全部 tab 共用同一档位 */
  const [timeFilter, setTimeFilter] = useState<MemoryTimeFilter>('all')
  /** 正在行内改名的会话 id（三张列表共用） */
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null)
  const okTimer = useRef<number | undefined>(undefined)
  const reqSeqRef = useRef<number>(0)
  /** 提案列表的请求序号：快速切换目录时只采用最后一次的结果 */
  const proposalSeqRef = useRef<number>(0)
  /** 上一次可见状态：首次挂载由目录 effect 负责加载，这里只处理“隐藏后再次可见” */
  const wasActiveRef = useRef<boolean>(active)
  /** 订阅回调读取最新目录：订阅只建一次，避免切目录重订阅的瞬间丢事件 */
  const selectedWorkDirRef = useRef<string>(selectedWorkDir)
  selectedWorkDirRef.current = selectedWorkDir

  const memory: MemoryConfig = cfg?.memory ?? {
    enabled: false,
    globalDir: '',
    projectRootDir: '',
    feedback: { enabled: false, autoSummary: true },
    prompts: { ...DEFAULT_MEMORY_PROMPT_CONFIG }
  }
  const feedbackConfig: MemoryFeedbackConfig = memory.feedback ?? { enabled: false, autoSummary: true }
  const promptConfig: MemoryPromptConfig = memory.prompts ?? DEFAULT_MEMORY_PROMPT_CONFIG
  /** 连续编辑（输入防抖保存、恢复默认）时以最新内存值为底合并，避免旧闭包覆盖刚保存的字段 */
  const memoryRef = useRef(memory)
  memoryRef.current = memory

  /** 规则区当前 tab 对应的 SQLite 查询条件与数据；「全部」为两类条目的纯前端合并 */
  const activeScope: MemoryScope = activeTab === 'user' ? 'global' : 'project'
  const activeKind: MemoryEntryKind = activeTab === 'user' ? 'user' : 'pitfall'
  /** 「全部」视图是数组字面量，必须用 useMemo 固定引用，否则每次父级重渲染都会让下游列表重置删除确认态 */
  const activeEntries = useMemo(
    () =>
      activeTab === 'all'
        ? [...(overview?.projectEntries ?? []), ...(overview?.userEntries ?? [])]
        : activeTab === 'project'
          ? overview?.projectEntries ?? []
          : activeTab === 'user'
            ? overview?.userEntries ?? []
            : [],
    [activeTab, overview]
  )

  /** 时间筛选派生数据：各 tab 共用同一区间，按本地日历日比较；用 useMemo 固定数组引用，避免每次重渲染重置子组件的删除确认态 */
  const todayKey = localDayKey(new Date())
  const dayRange = useMemo(() => getDayRange(timeFilter, todayKey), [timeFilter, todayKey])
  const visibleEntries = useMemo(
    () => activeEntries.filter((entry) => matchDay(toLocalDayKey(entry.updatedAt || entry.createdAt), dayRange, todayKey)),
    [activeEntries, dayRange, todayKey]
  )
  const visibleCandidates = useMemo(
    () =>
      (overview?.candidates ?? [])
        .filter((item) => item.status === 'pending')
        .filter((item) => matchDay(toLocalDayKey(item.createdAt), dayRange, todayKey)),
    [overview, dayRange, todayKey]
  )
  const taskIndexView = useMemo(
    () => filterTasksIndexByDay(overview?.tasksIndex ?? '', dayRange, todayKey),
    [overview?.tasksIndex, dayRange, todayKey]
  )

  const activeLabel =
    activeTab === 'all'
      ? '全部记忆'
      : activeTab === 'project'
        ? '项目防错规则'
        : activeTab === 'user'
          ? '用户画像'
          : ''
  /** 精简弹窗当前目标的规模：条目按列表、任务按归档文件数 */
  const optimizeEntryCount =
    optimizeTarget.target === 'tasks' ? overview?.taskCount ?? 0 : overview?.projectEntries.length ?? 0
  // 弹窗打开时预选默认主 CLI 或可用 CLI
  useEffect(() => {
    if ((summarizingSession || batchSummarizingModalOpen || optimizeOpen) && cfg) {
      const available = cfg.cliConfigs.filter((p) => clis.some((c) => c.id === p.cli && c.installed))
      const defId = available.find((p) => p.id === cfg.launch.mainCliId)?.id ?? available[0]?.id ?? ''
      if (summarizingSession) setSummaryProfileId(defId)
      if (batchSummarizingModalOpen) setBatchSummaryProfileId(defId)
      if (optimizeOpen) setOptimizeProfileId(defId)
    }
  }, [summarizingSession, batchSummarizingModalOpen, optimizeOpen, cfg, clis])

  // 初始化当前选中的工作目录：优先跟随最近一次会话目录，其次配置里的启动目录。
  // 记忆值只用于比较，回填的必须是 workDirs 里的原文，否则 select 会因为写法差异显示空白。
  useEffect(() => {
    if (!cfg?.workDirs || cfg.workDirs.length === 0 || selectedWorkDir) return
    const remembered = getMemoryWorkDir()
    const matched = remembered ? cfg.workDirs.find((dir) => sameDir(dir, remembered)) : undefined
    setSelectedWorkDir(matched ?? cfg.launch?.workDir ?? cfg.workDirs[0])
  }, [cfg?.workDirs, cfg?.launch?.workDir, selectedWorkDir])

  // 加载记忆概览数据，增加时序序号防止快速切换目录时发生竞态覆盖
  const loadOverview = async (workDir?: string, options?: { skipSessions?: boolean }): Promise<void> => {
    const targetDir = workDir || selectedWorkDir
    if (!targetDir) {
      setMetaLoading(false)
      setSessionsLoading(false)
      return
    }
    const currentSeq = ++reqSeqRef.current
    if (!options?.skipSessions) {
      setSessionsLoading(true)
    }
    try {
      const data = await window.clichilds.memoryGetOverview(targetDir)
      if (currentSeq !== reqSeqRef.current) return
      // 条目级写入不依赖整页版本号：刷新时直接采用主进程返回的最新列表
      setOverview((prev) => {
        if (!prev) return data
        return {
          ...data,
          pendingSessions: options?.skipSessions ? prev.pendingSessions : data.pendingSessions
        }
      })
      void refreshGlobalPendingMemoryCount()
      void refreshPendingCandidateCount(targetDir)
    } catch (err: unknown) {
      if (currentSeq === reqSeqRef.current) {
        toastFail(`加载长期记忆数据失败: ${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      if (currentSeq === reqSeqRef.current) {
        setMetaLoading(false)
        if (!options?.skipSessions) {
          setSessionsLoading(false)
        }
      }
    }
  }

  /** 读取当前项目的待确认精简提案：失败只提示，不阻塞概览 */
  const loadOptimizeProposals = async (workDir?: string): Promise<void> => {
    const targetDir = workDir || selectedWorkDir
    const seq = ++proposalSeqRef.current
    if (!targetDir) {
      setOptimizeProposals([])
      return
    }
    try {
      const list = await window.clichilds.memoryOptimizeProposals(targetDir)
      if (seq !== proposalSeqRef.current) return
      setOptimizeProposals(Array.isArray(list) ? list : [])
    } catch (err: unknown) {
      if (seq !== proposalSeqRef.current) return
      toastFail(`加载待确认精简结果失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  useEffect(() => {
    if (selectedWorkDir) {
      void loadOverview(selectedWorkDir)
      void loadOptimizeProposals(selectedWorkDir)
    }
  }, [selectedWorkDir])

  // 页面常驻：切菜单只隐藏不卸载，切回或关掉终端/详情覆盖层时补一次拉取，
  // 否则离开期间 AI 写下的数据要重启才能看到。首次挂载由上面的目录 effect 负责。
  useEffect(() => {
    if (!active) {
      wasActiveRef.current = false
      return
    }
    if (wasActiveRef.current) return
    wasActiveRef.current = true
    if (selectedWorkDir) {
      void loadOverview(selectedWorkDir)
      void loadOptimizeProposals(selectedWorkDir)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, selectedWorkDir])

  // AI 精简会话提交提案后主进程会推送暂存事件：
  // 即使一直停在页面上，也能立刻出现「待确认」入口，不用等重启或手动刷新。
  useEffect(() => {
    return window.clichilds.onMemoryOptimizeProposalStaged((p) => {
      const dir = selectedWorkDirRef.current
      if (!dir || !sameDir(p.workDir, dir)) return
      void loadOptimizeProposals(dir)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 更新配置并持久化保存：必须等 saveConfig 真正落盘，
  // 否则紧接着的 sessionStart 可能读到尚未写入的 enabled=false，精简会话拿不到记忆协议。
  const patchMemory = async (diff: Partial<MemoryConfig>): Promise<void> => {
    if (!cfg) return
    const nextMemory = { ...memoryRef.current, ...diff }
    memoryRef.current = nextMemory
    const nextCfg = { ...cfg, memory: nextMemory }
    setCfg(nextCfg)
    try {
      await saveConfig(nextCfg)
      setSaveOk(true)
      if (okTimer.current !== undefined) window.clearTimeout(okTimer.current)
      okTimer.current = window.setTimeout(() => setSaveOk(false), 2000)
      // 若仅更改与会话列表无关的全局配置项，跳过未总结会话列表刷新，避免卡死界面；
      // 若更改了 projectRootDir，只在未总结列表局部显示异步加载，全局配置保持可操作
      const isOnlyGlobal = Object.keys(diff).every(
        (k) => k === 'globalDir' || k === 'enabled' || k === 'feedback' || k === 'prompts'
      )
      void loadOverview(selectedWorkDir, { skipSessions: isOnlyGlobal })
    } catch (err: unknown) {
      toastFail(`保存记忆配置失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 选择全局存储目录
  const handlePickGlobalDir = async (): Promise<void> => {
    try {
      const picked = await window.clichilds.dirPick({ create: true })
      if (picked) {
        patchMemory({ globalDir: picked })
        toastOk(`已更新全局记忆目录: ${picked}`)
      }
    } catch (err: unknown) {
      toastFail(`选择目录出错: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 选择项目根目录
  const handlePickProjectRootDir = async (): Promise<void> => {
    try {
      const picked = await window.clichilds.dirPick({ create: true })
      if (picked) {
        patchMemory({ projectRootDir: picked })
        toastOk(`已更新项目记忆根目录: ${picked}`)
      }
    } catch (err: unknown) {
      toastFail(`选择目录出错: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 在系统文件管理器中打开目录
  const handleOpenPath = async (dirPath: string): Promise<void> => {
    if (!dirPath) return
    try {
      await window.clichilds.dirOpen(dirPath)
    } catch (err: unknown) {
      toastFail(`打开文件夹失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // ---- AI 自主评价 ----

  /** 开关只改反馈配置，不动记忆总开关 */
  const patchFeedback = (diff: Partial<MemoryFeedbackConfig>): void => {
    patchMemory({ feedback: { ...feedbackConfig, ...diff } })
  }

  /** 顶部工作目录切换：换目录时关闭条目编辑器，避免把 A 项目的条目写到 B 项目 */
  const handleWorkDirChange = (val: string): void => {
    setEntryEditor(null)
    // 切目录后旧的检索命中与详情选中都属于上一个项目，一并复位
    setSelectedEntryId(null)
    setSearchHits([])
    setSearchQuery('')
    setSearchEngine('')
    setSelectedWorkDir(val)
    rememberMemoryWorkDir(val)
  }

  // 变更某个会话的状态（已总结 / 跳过）
  const handleUpdateSessionStatus = async (
    sessionId: string,
    status: SessionMemoryStatus
  ): Promise<void> => {
    if (!selectedWorkDir) return
    // 纯前端乐观即时更新：界面零延迟响应
    setOverview((prev) => {
      if (!prev) return prev
      const isTarget = (s: SessionMemoryRecord): boolean => s.id === sessionId || s.nativeSessionId === sessionId
      const found =
        prev.pendingSessions.find(isTarget) ||
        prev.summarizedSessions?.find(isTarget) ||
        prev.skippedSessions?.find(isTarget)

      const nextPending = prev.pendingSessions.filter((s) => !isTarget(s))
      const nextSummarized = (prev.summarizedSessions || []).filter((s) => !isTarget(s))
      const nextSkipped = (prev.skippedSessions || []).filter((s) => !isTarget(s))

      if (found) {
        if (status === 'pending') {
          nextPending.push({ ...found, status: 'pending', summaryFile: undefined })
          nextPending.sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime())
        } else if (status === 'summarized') {
          nextSummarized.unshift({ ...found, status: 'summarized' })
          nextSummarized.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
        } else if (status === 'skipped') {
          nextSkipped.unshift({ ...found, status: 'skipped' })
          nextSkipped.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
        }
      }

      return {
        ...prev,
        pendingSessions: nextPending,
        summarizedSessions: nextSummarized,
        skippedSessions: nextSkipped
      }
    })
    setActionBusySessionIds((prev) => new Set(prev).add(sessionId))
    try {
      await window.clichilds.memorySetSessionStatus({
        workDir: selectedWorkDir,
        sessionId,
        status
      })
      toastOk(status === 'summarized' ? '已标记会话为已总结' : status === 'pending' ? '已重新标记为待总结' : '已跳过该会话总结')
      void refreshGlobalPendingMemoryCount()
      void refreshDirPendingMemoryCount(selectedWorkDir)
      // 成功后绝不触发整表 reload（不调用 loadOverview），消除卡顿与闪烁重绘
    } catch (err: unknown) {
      toastFail(`更新会话状态失败: ${err instanceof Error ? err.message : String(err)}`)
      // 出错时才重新刷新列表恢复真实状态
      void loadOverview(selectedWorkDir)
    } finally {
      setActionBusySessionIds((prev) => {
        const next = new Set(prev)
        next.delete(sessionId)
        return next
      })
    }
  }

  /**
   * 记忆列表内联改名：先乐观更新三张列表，失败再回滚。
   * 主进程会尽量同步终端与历史记录，历史已删时只改长期记忆注册表。
   */
  const handleRenameSession = (sess: SessionMemoryRecord, rawName: string | null): void => {
    setRenamingSessionId(null)
    const name = (rawName ?? '').trim()
    if (!name || name === (sess.title ?? '') || !selectedWorkDir) return
    const isTarget = (item: SessionMemoryRecord): boolean =>
      item.id === sess.id || (!!sess.nativeSessionId && item.nativeSessionId === sess.nativeSessionId)
    const applyTitle = (title: string): void => {
      setOverview((prev) => {
        if (!prev) return prev
        const patch = (list?: SessionMemoryRecord[]): SessionMemoryRecord[] | undefined =>
          list?.map((item) => (isTarget(item) ? { ...item, title } : item))
        return {
          ...prev,
          pendingSessions: patch(prev.pendingSessions) ?? [],
          summarizedSessions: patch(prev.summarizedSessions),
          skippedSessions: patch(prev.skippedSessions)
        }
      })
    }
    const previous = sess.title ?? ''
    applyTitle(name)
    void window.clichilds
      .memoryRenameSession({ workDir: selectedWorkDir, sessionId: sess.id, name })
      .catch((err: unknown) => {
        applyTitle(previous)
        toastFail(`会话改名失败: ${err instanceof Error ? err.message : String(err)}`)
      })
  }

  // 打开 AI 总结弹窗：单会话按需解析 transcript 物理路径，兼顾性能与准确度
  const handleOpenSummarizeModal = async (sess: SessionMemoryRecord): Promise<void> => {
    setSummarizingSession(sess)
    if (!sess.transcriptFile && sess.cli && sess.nativeSessionId) {
      try {
        const res = await window.clichilds.transcriptRead({
          cli: sess.cli as CliId,
          nativeSessionId: sess.nativeSessionId,
          shell: sess.shell,
          wslDistro: sess.wslDistro
        })
        if (res.file) {
          setSummarizingSession((curr) => {
            if (curr && (curr.id === sess.id || curr.nativeSessionId === sess.nativeSessionId)) {
              return { ...curr, transcriptFile: res.file }
            }
            return curr
          })
        }
      } catch {
        // 容错忽略
      }
    }
  }

  /**
   * 总结 / 精简刚拉起的会话：直接切到它自己的终端。
   * 从档案反查 CLI；配置里查不到时退回 CLI 编排页，避免把未知 CLI 交给工作台。
   */
  const focusStartedSession = (started: { sessionId: string }, profileId: string): void => {
    const cli = cfg?.cliConfigs.find((item) => item.id === profileId)?.cli
    if (!cli) {
      toastFail('未找到该 CLI 档案，已返回 CLI 编排页，请重新选择')
      onNav('run')
      return
    }
    onOpenSession({ sessionId: started.sessionId, workDir: selectedWorkDir, profileId, cli })
  }

  // 启动 CLI 执行会话总结
  const handleStartSummarize = async (): Promise<void> => {
    if (!summarizingSession || !summaryProfileId || !cfg || !selectedWorkDir) return
    setSummarizingBusy(true)
    try {
      // 1. 若当前尚未开启长期记忆，自动开启并保存，确保技能与数据目录处于就绪状态
      if (!memory.enabled) {
        await patchMemory({ enabled: true })
        toast('长期记忆原为关闭，已自动开启；如需关闭请在记忆页调整')
      }

      const sess = summarizingSession
      // 提示词在主进程按真实终端方言组装，渲染层不再猜 curl 写法
      const prompt = await window.clichilds.memorySummarizePrompt({
        workDir: selectedWorkDir,
        sessions: [
          {
            sessionId: sess.workspaceSessionId || sess.id,
            statusSessionId: sess.id,
            nativeSessionId: sess.nativeSessionId,
            cli: sess.cli,
            title: sess.title,
            startedAt: sess.startedAt,
            transcriptFile: sess.transcriptFile
          }
        ],
        extraRequirement: summaryExtraRequirement.trim() || undefined
      })

      const started = await window.clichilds.sessionStart({
        workDir: selectedWorkDir,
        profileId: summaryProfileId,
        initialPrompt: prompt,
        isMemorySummary: true
      })
      toastOk('已启动总结会话，正在前往工作台查看…')
      setSummarizingSession(null)
      setSummaryExtraRequirement('')
      void refreshGlobalPendingMemoryCount()
      focusStartedSession(started, summaryProfileId)
    } catch (err: unknown) {
      toastFail(`启动总结会话失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSummarizingBusy(false)
    }
  }

  // 启动 CLI 执行一键批量会话总结（按创建时间升序）
  const handleStartBatchSummarize = async (): Promise<void> => {
    if (!overview?.pendingSessions?.length || !batchSummaryProfileId || !cfg || !selectedWorkDir) return
    setBatchSummarizingBusy(true)
    try {
      if (!memory.enabled) {
        await patchMemory({ enabled: true })
        toast('长期记忆原为关闭，已自动开启；如需关闭请在记忆页调整')
      }

      // 严格按创建时间升序排序（最早创建排在第一位）
      const sessionsToSummarize = [...overview.pendingSessions].sort(
        (a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime()
      )

      // 并行尝试补全 transcriptFile 路径
      const sessionsWithTranscript = await Promise.all(
        sessionsToSummarize.map(async (sess) => {
          if (sess.transcriptFile) return sess
          if (sess.cli && sess.nativeSessionId) {
            try {
              const res = await window.clichilds.transcriptRead({
                cli: sess.cli as CliId,
                nativeSessionId: sess.nativeSessionId,
                shell: sess.shell,
                wslDistro: sess.wslDistro
              })
              if (res.file) return { ...sess, transcriptFile: res.file }
            } catch {
              // 容错忽略
            }
          }
          return sess
        })
      )

      // 提示词在主进程按真实终端方言组装，并逐个会话附上专属的完成标记与评价命令
      const prompt = await window.clichilds.memorySummarizePrompt({
        workDir: selectedWorkDir,
        sessions: sessionsWithTranscript.map((sess) => ({
          sessionId: sess.workspaceSessionId || sess.id,
          statusSessionId: sess.id,
          nativeSessionId: sess.nativeSessionId,
          cli: sess.cli,
          title: sess.title,
          startedAt: sess.startedAt,
          transcriptFile: sess.transcriptFile
        })),
        extraRequirement: batchSummaryExtraRequirement.trim() || undefined
      })

      const started = await window.clichilds.sessionStart({
        workDir: selectedWorkDir,
        profileId: batchSummaryProfileId,
        initialPrompt: prompt,
        isMemorySummary: true
      })
      toastOk(`已启动一键批量总结（共 ${sessionsWithTranscript.length} 个会话），正在前往工作台查看…`)
      setBatchSummarizingModalOpen(false)
      setBatchSummaryExtraRequirement('')
      void refreshGlobalPendingMemoryCount()
      focusStartedSession(started, batchSummaryProfileId)
    } catch (err: unknown) {
      toastFail(`启动一键批量总结失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBatchSummarizingBusy(false)
    }
  }

  /** 采纳 / 忽略一条候选：先本地移除，再静默刷新占用与版本 */
  const handleResolveCandidate = async (id: string, action: 'accept' | 'reject'): Promise<void> => {
    try {
      const result = await window.clichilds.memoryResolveCandidate({ workDir: selectedWorkDir, id, action })
      if (!result.ok) {
        toastFail(result.message || '处理候选失败')
        return
      }
      setOverview((prev) =>
        prev ? { ...prev, candidates: prev.candidates.filter((item) => item.id !== id) } : prev
      )
      toastOk(action === 'accept' ? '✓ 已采纳' : '已忽略')
      void loadOverview(selectedWorkDir, { skipSessions: true })
      void refreshPendingCandidateCount(selectedWorkDir)
    } catch (err: unknown) {
      toastFail(`处理候选失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** 读取索引状态：只在打开任务归档 tab 时调用，避免每次进页面都开库 */
  const loadIndexStatus = async (): Promise<void> => {
    if (!selectedWorkDir) return
    try {
      setIndexStatus(await window.clichilds.memoryIndexStatus(selectedWorkDir))
    } catch {
      setIndexStatus(null)
    }
  }

  useEffect(() => {
    if (activeTab === 'tasks' && selectedWorkDir) void loadIndexStatus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, selectedWorkDir])

  /** 检索测试：验证索引命中质量，也能看出是否退化成扫描 */
  const handleSearchTest = async (): Promise<void> => {
    if (!selectedWorkDir || !searchQuery.trim()) return
    try {
      setSearchBusy(true)
      const result = await window.clichilds.memorySearchTest({ workDir: selectedWorkDir, query: searchQuery.trim() })
      setSearchEngine(result.engine)
      setSearchHits(result.results)
      void loadIndexStatus()
    } catch (err: unknown) {
      toastFail(`检索失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSearchBusy(false)
    }
  }

  /** 重建索引：只清当前项目索引，不影响其它项目 */
  const handleRebuildIndex = async (): Promise<void> => {
    if (!selectedWorkDir) return
    try {
      setSearchBusy(true)
      const result = await window.clichilds.memoryRebuildIndex(selectedWorkDir)
      if (!result.ok) {
        toastFail('重建索引失败，检索会自动退回扫描')
        return
      }
      toastOk(`✓ 索引已重建（${result.docs} 条）`)
      await loadIndexStatus()
    } catch (err: unknown) {
      toastFail(`重建索引失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSearchBusy(false)
    }
  }

  /** 打开条目编辑器；旧 Markdown 兜底产生的 legacy id 不入库，编辑时按新增处理 */
  const handleOpenEntryEditor = (scope: MemoryScope, kind: MemoryEntryKind, entry?: MemoryEntry): void => {
    setEntryEditor({
      scope: kind === 'user' ? 'global' : scope,
      kind,
      id: entry && !entry.id.startsWith('legacy-') ? entry.id : undefined,
      category:
        entry?.category ||
        (kind === 'user' ? USER_CATEGORY_SUGGESTIONS[2] : PITFALL_CATEGORY_SUGGESTIONS[5]),
      content: entry?.content || ''
    })
  }

  /** 保存条目：带 id 编辑，不带 id 新增；写入后刷新列表与占用统计 */
  const handleSaveEntry = async (): Promise<void> => {
    if (!entryEditor || !entryEditor.content.trim()) return
    setEntryBusy(true)
    try {
      const result = await window.clichilds.memoryEntryUpsert({
        workDir: selectedWorkDir,
        entry: {
          id: entryEditor.id,
          scope: entryEditor.scope,
          kind: entryEditor.kind,
          category: entryEditor.category.trim(),
          content: entryEditor.content.trim()
        }
      })
      if (!result.ok) {
        toastFail(result.message || '条目没有写入')
        return
      }
      toastOk(entryEditor.id ? '✓ 条目已更新' : '✓ 条目已新增')
      setEntryEditor(null)
      void loadOverview(selectedWorkDir, { skipSessions: true })
    } catch (err: unknown) {
      toastFail(`保存条目失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setEntryBusy(false)
    }
  }

  /** 删除条目：列表内已做二次确认，这里直接调用主进程 */
  const handleDeleteEntry = async (entry: MemoryEntry): Promise<void> => {
    try {
      const result = await window.clichilds.memoryEntryDelete({ workDir: selectedWorkDir, id: entry.id })
      if (!result.ok) {
        toastFail(result.message || '删除失败')
        return
      }
      toastOk('✓ 条目已删除')
      void loadOverview(selectedWorkDir, { skipSessions: true })
    } catch (err: unknown) {
      toastFail(`删除条目失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** 打开 CLI 精简弹窗：只有项目防错规则可精简 */
  const handleOpenOptimize = (): void => {
    setOptimizeTarget({ target: 'entries', scope: 'project', kind: 'pitfall' })
    setOptimizeOpen(true)
  }

  const handleOpenOptimizeTasks = (): void => {
    setOptimizeTarget({ target: 'tasks' })
    setOptimizeOpen(true)
  }

  /**
   * 启动 CLI 精简：提示词由主进程按当前终端方言生成（curl 命令、临时文件路径），
   * 这里只传精简目标，避免渲染层再手拼 PowerShell 不认的命令。
   */
  const handleStartOptimize = async (): Promise<void> => {
    if (!optimizeProfileId || !selectedWorkDir || !cfg) return
    setOptimizeBusy(true)
    try {
      if (!memory.enabled) {
        await patchMemory({ enabled: true })
        toast('长期记忆原为关闭，已自动开启；如需关闭请在记忆页调整')
      }
      const started = await window.clichilds.sessionStart({
        workDir: selectedWorkDir,
        profileId: optimizeProfileId,
        memoryOptimize: optimizeTarget,
        isMemorySummary: true
      })
      toastOk(`已启动 CLI 精简（${formatOptimizeTargetLabel(optimizeTarget)}）；完成后回到本页查看对比，同意后才写入`)
      setOptimizeOpen(false)
      focusStartedSession(started, optimizeProfileId)
    } catch (err: unknown) {
      toastFail(`启动 CLI 精简失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setOptimizeBusy(false)
    }
  }

  /** 打开待确认提案的前后对比 */
  const handleOpenProposal = async (proposal: MemoryOptimizeProposal): Promise<void> => {
    try {
      const view = await window.clichilds.memoryOptimizeProposalView({
        // 提案自带归属：对比期间切换了页面上的工作目录也不会查错目录
        workDir: proposal.workDir || selectedWorkDir,
        id: proposal.id
      })
      setProposalDiscardArmed(false)
      setProposalView(view)
    } catch (err: unknown) {
      toastFail(`读取精简对比失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** 用户点「同意并应用」：此时才真正写入记忆库或任务归档 */
  const handleApplyProposal = async (): Promise<void> => {
    if (!proposalView) return
    setProposalBusy(true)
    try {
      const result = await window.clichilds.memoryOptimizeApply({
        // 提案自带归属：对比期间切换了页面上的工作目录也不会写错目录
        workDir: proposalView.proposal.workDir || selectedWorkDir,
        id: proposalView.proposal.id,
        updatedAt: proposalView.proposal.updatedAt
      })
      if (!result.ok) {
        toastFail(result.message || '应用精简结果失败')
        // 提案在对比打开后被新一批提交覆盖：当前对比已过期，关掉并刷新，让用户重新确认
        if (result.code === 'STALE') {
          setProposalView(null)
          await loadOptimizeProposals(selectedWorkDir)
        }
        return
      }
      toastOk(`已应用精简结果：写入 ${result.written ?? 0} 项，删除 ${result.deleted ?? 0} 项`)
      setProposalView(null)
      setProposalDiscardArmed(false)
      await loadOptimizeProposals(selectedWorkDir)
      void loadOverview(selectedWorkDir, { skipSessions: true })
    } catch (err: unknown) {
      toastFail(`应用精简结果失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setProposalBusy(false)
    }
  }

  /** 放弃提案：第一次点击只进入确认态，再点一次才丢弃 */
  const handleDiscardProposal = async (): Promise<void> => {
    if (!proposalView) return
    if (!proposalDiscardArmed) {
      setProposalDiscardArmed(true)
      return
    }
    setProposalBusy(true)
    try {
      const result = await window.clichilds.memoryOptimizeDiscard({
        workDir: proposalView.proposal.workDir || selectedWorkDir,
        id: proposalView.proposal.id
      })
      if (!result.ok) {
        toastFail(result.message || '放弃精简结果失败')
        return
      }
      toast('已放弃该精简结果，数据没有变化')
      setProposalView(null)
      setProposalDiscardArmed(false)
      await loadOptimizeProposals(selectedWorkDir)
    } catch (err: unknown) {
      toastFail(`放弃精简结果失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setProposalBusy(false)
    }
  }

  // 对比弹窗与其它弹窗一致支持 Esc 关闭；写入过程中不响应，避免关掉后状态和实际写入不同步
  useEffect(() => {
    if (!proposalView) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || proposalBusy) return
      setProposalView(null)
      setProposalDiscardArmed(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [proposalView, proposalBusy])

  const workDirOptions = sortWorkDirs(cfg?.workDirs || []).map((dir) => ({ value: dir, label: dir }))

  return (
    <AppShell
      view="memory"
      onNav={onNav}
      title="长期记忆"
      desc="跨会话检索防错规则、近期任务归档与用户偏好，严格遵守前人防错准则"
      actions={
        <div className="mem-head-actions">
          {saveOk && (
            <span className="mem-head-ok">{iconSvg(<path d="M20 6L9 17l-5-5" />)} 配置已保存</span>
          )}
          <button type="button" className="mem-chip" onClick={() => setPanel('sessions')} title="查看待总结会话">
            <span className="mem-dot brand" />
            {overview?.pendingSessions?.length ?? 0} 个待总结会话
          </button>
          <button
            type="button"
            className="mem-btn primary sm"
            onClick={() => setBatchSummarizingModalOpen(true)}
            disabled={
              !overview?.pendingSessions?.length ||
              sessionsLoading ||
              actionBusySessionIds.size > 0 ||
              summarizingBusy ||
              batchSummarizingBusy
            }
            title="弹窗选择 CLI，由 AI 依序复盘并归档所有未总结会话"
          >
            {iconSvg(<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />)}
            记忆复盘
          </button>
          <button
            type="button"
            className="mem-btn sm"
            onClick={() => {
              void loadOverview(selectedWorkDir)
              void loadOptimizeProposals(selectedWorkDir)
            }}
            disabled={metaLoading || sessionsLoading}
            title="刷新记忆数据"
          >
            {iconSvg(<path d="M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />)}
            {sessionsLoading ? '刷新中…' : '刷新'}
          </button>
          <span className={`mem-status-chip${memory.enabled ? ' on' : ''}`}>
            {memory.enabled ? '● 记忆已启用' : '○ 记忆已停用'}
          </span>
        </div>
      }
    >
      <div className="mem-page">
        {loadError && <div className="settings-error">{loadError}</div>}

        {optimizeProposals.length > 0 && (
          <div className="mem-proposal-alert">
            <span className="mem-proposal-alert-icon">
              {iconSvg(<><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" /><circle cx="12" cy="12" r="3" /></>)}
            </span>
            <span className="mem-proposal-alert-text">
              <strong>待确认的 CLI 精简结果：{optimizeProposals.length} 份</strong>
              <span>AI 已提交精简结果，打开前后对比并点「同意并应用」后才会写入</span>
            </span>
            <span className="spacer" />
            {optimizeProposals.map((proposal) => (
              <button key={proposal.id} type="button" className="mem-btn sm primary"
                onClick={() => void handleOpenProposal(proposal)}>
                {formatOptimizeTargetLabel(proposal.target)} · 查看对比
              </button>
            ))}
          </div>
        )}

        {/* 一级分区：设计图主体 + 设计图缺的「待总结」「配置」 */}
        <div className="mem-tabs">
          <button type="button" className={`mem-tab${panel === 'index' ? ' on' : ''}`} onClick={() => setPanel('index')}>
            记忆索引
          </button>
          <button type="button" className={`mem-tab${panel === 'sessions' ? ' on' : ''}`} onClick={() => setPanel('sessions')}>
            待总结会话
            {(overview?.pendingSessions?.length ?? 0) > 0 && <span className="mem-tab-dot" aria-hidden="true" />}
          </button>
          <button type="button" className={`mem-tab${panel === 'config' ? ' on' : ''}`} onClick={() => setPanel('config')}>
            配置
          </button>
          <span className="mem-tabs-dir">
            <span className="mem-label">工作目录</span>
            <SelectCombo
              value={selectedWorkDir}
              onChange={handleWorkDirChange}
              style={{ minWidth: 240 }}
              options={workDirOptions}
            />
          </span>
        </div>

        {panel === 'index' && (
          <MemoryIndexPanel
            overview={overview}
            memoryEnabled={memory.enabled}
            activeTab={activeTab}
            onTabChange={setActiveTab}
            activeScope={activeScope}
            activeKind={activeKind}
            timeFilter={timeFilter}
            onTimeFilterChange={setTimeFilter}
            dayRange={dayRange}
            visibleEntries={visibleEntries}
            activeEntriesCount={activeEntries.length}
            visibleCandidates={visibleCandidates}
            taskIndexView={taskIndexView}
            activeLabel={activeLabel}
            indexStatus={indexStatus}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            searchEngine={searchEngine}
            searchHits={searchHits}
            searchBusy={searchBusy}
            onSearchTest={() => void handleSearchTest()}
            onRebuildIndex={() => void handleRebuildIndex()}
            memFilter={memFilter}
            onMemFilterChange={setMemFilter}
            selectedEntryId={selectedEntryId}
            onSelectEntry={setSelectedEntryId}
            entryBusy={entryBusy}
            onOpenEntryEditor={(scope, kind, entry) => handleOpenEntryEditor(scope, kind, entry)}
            onDeleteEntry={(entry) => handleDeleteEntry(entry)}
            onOpenOptimize={handleOpenOptimize}
            onOpenOptimizeTasks={handleOpenOptimizeTasks}
            onResolveCandidate={(id, action) => void handleResolveCandidate(id, action)}
          />
        )}

        {panel === 'sessions' && (
          <PendingSessionsPanel
            overview={overview}
            onOpenPath={(dir) => void handleOpenPath(dir)}
            sessionsLoading={sessionsLoading}
            sessionListTab={sessionListTab}
            onSessionListTabChange={setSessionListTab}
            actionBusySessionIds={actionBusySessionIds}
            renamingSessionId={renamingSessionId}
            onStartRename={setRenamingSessionId}
            onRenameDone={handleRenameSession}
            onViewDetail={setViewingDetailSession}
            onSummarize={(sess) => void handleOpenSummarizeModal(sess)}
            onUpdateStatus={(id, status) => void handleUpdateSessionStatus(id, status)}
            onBatchSummarize={() => setBatchSummarizingModalOpen(true)}
            batchBusy={summarizingBusy || batchSummarizingBusy}
          />
        )}

        {panel === 'config' && (
          <ConfigPanel
            memory={memory}
            feedbackConfig={feedbackConfig}
            promptConfig={promptConfig}
            overview={overview}
            onToggleEnabled={(next) => patchMemory({ enabled: next })}
            onPickGlobalDir={() => void handlePickGlobalDir()}
            onPickProjectRootDir={() => void handlePickProjectRootDir()}
            onOpenPath={(dir) => void handleOpenPath(dir)}
            onToggleFeedback={(next) => patchFeedback({ enabled: next })}
            onToggleAutoSummary={(next) => patchFeedback({ autoSummary: next })}
            onChangePrompts={(patch) => {
              // 连续编辑多个协议时以内存里的最新值为底，避免旧闭包覆盖刚保存的字段
              const current = memoryRef.current.prompts ?? DEFAULT_MEMORY_PROMPT_CONFIG
              void patchMemory({ prompts: { ...current, ...patch } })
            }}
          />
        )}
      </div>

      {/* 弹窗：全部移到 MemoryDialogs，主组件只负责状态与回调 */}
      {summarizingSession && (
        <SummarizeDialog
          session={summarizingSession}
          cfg={cfg}
          clis={clis}
          profileId={summaryProfileId}
          onProfileChange={setSummaryProfileId}
          extraRequirement={summaryExtraRequirement}
          onExtraRequirementChange={setSummaryExtraRequirement}
          busy={summarizingBusy}
          onClose={() => setSummarizingSession(null)}
          onStart={() => void handleStartSummarize()}
        />
      )}

      {viewingDetailSession && (
        <SessionDetailDialog
          session={viewingDetailSession}
          showTranscript={detailShowTranscript}
          selectedWorkDir={selectedWorkDir}
          onClose={() => {
            setViewingDetailSession(null)
            setDetailShowTranscript(false)
          }}
          onShowTranscript={() => setDetailShowTranscript(true)}
        />
      )}

      {batchSummarizingModalOpen && (
        <BatchSummarizeDialog
          sessions={overview?.pendingSessions ?? []}
          cfg={cfg}
          clis={clis}
          profileId={batchSummaryProfileId}
          onProfileChange={setBatchSummaryProfileId}
          extraRequirement={batchSummaryExtraRequirement}
          onExtraRequirementChange={setBatchSummaryExtraRequirement}
          busy={batchSummarizingBusy}
          onClose={() => setBatchSummarizingModalOpen(false)}
          onStart={() => void handleStartBatchSummarize()}
          onViewDetail={setViewingDetailSession}
        />
      )}

      {entryEditor && (
        <EntryEditorModal
          editor={entryEditor}
          busy={entryBusy}
          onChange={(diff) => setEntryEditor((prev) => (prev ? { ...prev, ...diff } : prev))}
          onSave={() => void handleSaveEntry()}
          onClose={() => setEntryEditor(null)}
        />
      )}

      {proposalView && (
        <ProposalCompareDialog
          view={proposalView}
          discardArmed={proposalDiscardArmed}
          busy={proposalBusy}
          onClose={() => {
            setProposalView(null)
            setProposalDiscardArmed(false)
          }}
          onDiscard={() => void handleDiscardProposal()}
          onApply={() => void handleApplyProposal()}
        />
      )}

      {optimizeOpen && (
        <OptimizeDialog
          cfg={cfg}
          clis={clis}
          profileId={optimizeProfileId}
          onProfileChange={setOptimizeProfileId}
          target={optimizeTarget}
          onTargetChange={setOptimizeTarget}
          entryCount={optimizeEntryCount}
          busy={optimizeBusy}
          onClose={() => setOptimizeOpen(false)}
          onStart={() => void handleStartOptimize()}
        />
      )}
    </AppShell>
  )
}
