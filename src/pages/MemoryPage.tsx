import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type {
  CliId,
  MemoryConfig,
  MemoryIndexStatus,
  MemoryOverview,
  MemorySearchHit,
  SessionMemoryRecord,
  SessionMemoryStatus
} from '@shared/types'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { Section } from '../components/SettingsSections'
import { refreshDirPendingMemoryCount, refreshGlobalPendingMemoryCount, saveConfig, useSettings } from '../store'
import { toast } from '../components/ToastHost'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { ProfileChoiceGrid } from '../components/ProfileChoiceGrid'
import { TranscriptModal } from '../components/TranscriptModal'
import { sameDir, sortWorkDirs } from '../notes'
import { getMemoryWorkDir, rememberMemoryWorkDir } from '../memoryDir'

interface Props {
  onNav: (v: View) => void
}

/** 规范 SVG 线性图标生成器，保持整体视觉高度统一 */
const iconSvg = (d: JSX.Element): JSX.Element => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    style={{ flexShrink: 0 }}
  >
    {d}
  </svg>
)

/** 列表行内改名输入框：回车或失焦提交，Esc 放弃；settled 防止回车后失焦重复提交 */
function SessionRenameInput({ initial, onDone }: { initial: string; onDone: (name: string | null) => void }): JSX.Element {
  const [value, setValue] = useState(initial)
  const settled = useRef(false)
  const finish = (next: string | null): void => {
    if (settled.current) return
    settled.current = true
    onDone(next)
  }
  return (
    <input
      autoFocus
      value={value}
      spellCheck={false}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(value.trim() || null)
        else if (e.key === 'Escape') finish(null)
      }}
      style={{
        flex: 1,
        minWidth: 160,
        maxWidth: 420,
        background: 'var(--bg-input)',
        color: 'var(--text)',
        border: '1px solid var(--accent)',
        borderRadius: 4,
        padding: '3px 8px',
        fontSize: 13,
        outline: 'none'
      }}
    />
  )
}

/** 会话标题：平时显示标题与改名按钮，编辑态替换为输入框 */
function SessionTitle({
  session,
  editing,
  onStartRename,
  onDone
}: {
  session: SessionMemoryRecord
  editing: boolean
  onStartRename: () => void
  onDone: (name: string | null) => void
}): JSX.Element {
  if (editing) return <SessionRenameInput initial={session.title ?? ''} onDone={onDone} />
  return (
    <>
      <span style={{ fontWeight: 600, fontSize: 13, color: 'var(--text)' }}>{session.title || session.id}</span>
      <button
        type="button"
        className="secondary"
        onClick={onStartRename}
        title="给会话改名（同步更新长期记忆里的标题）"
        aria-label="给会话改名"
        style={{ fontSize: 11, padding: '1px 6px', display: 'inline-flex', alignItems: 'center', gap: 3 }}
      >
        {iconSvg(
          <>
            <path d="M12 20h9" />
            <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
          </>
        )}
        改名
      </button>
    </>
  )
}

export default function MemoryPage({ onNav }: Props): JSX.Element {
  const { cfg, clis, setCfg, loadError } = useSettings()
  const [saveOk, setSaveOk] = useState(false)
  const [metaLoading, setMetaLoading] = useState(true)
  const [sessionsLoading, setSessionsLoading] = useState(true)
  const [actionBusySessionIds, setActionBusySessionIds] = useState<Set<string>>(new Set())
  const [overview, setOverview] = useState<MemoryOverview | null>(null)
  const [selectedWorkDir, setSelectedWorkDir] = useState<string>('')
  const [editingProjectPitfalls, setEditingProjectPitfalls] = useState<string>('')
  const [editingGlobalPitfalls, setEditingGlobalPitfalls] = useState<string>('')
  const [editingUserProfile, setEditingUserProfile] = useState<string>('')
  const [activeTab, setActiveTab] = useState<'project' | 'global' | 'user' | 'candidates' | 'tasks'>('project')
  const [editingTab, setEditingTab] = useState<'project' | 'global' | 'user' | null>(null)
  const [newCategory, setNewCategory] = useState<string>('环境与构建')
  const [newRule, setNewRule] = useState<string>('')
  const [addingRule, setAddingRule] = useState<boolean>(false)
  /** 页面保存时发现 AI 已改过文件：保留草稿，让用户选择载入最新还是覆盖 */
  const [indexStatus, setIndexStatus] = useState<MemoryIndexStatus | null>(null)
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [searchEngine, setSearchEngine] = useState<'fts' | 'scan' | ''>('')
  const [searchHits, setSearchHits] = useState<MemorySearchHit[]>([])
  const [searchBusy, setSearchBusy] = useState<boolean>(false)
  const [conflict, setConflict] = useState<{
    scope: 'global' | 'project' | 'user'
    latestContent: string
    latestVersion: string
  } | null>(null)
  const [summarizingSession, setSummarizingSession] = useState<SessionMemoryRecord | null>(null)
  const [viewingDetailSession, setViewingDetailSession] = useState<SessionMemoryRecord | null>(null)
  const [summaryProfileId, setSummaryProfileId] = useState<string>('')
  const [summaryExtraRequirement, setSummaryExtraRequirement] = useState<string>('')
  const [summarizingBusy, setSummarizingBusy] = useState<boolean>(false)
  const [batchSummarizingModalOpen, setBatchSummarizingModalOpen] = useState<boolean>(false)
  const [batchSummaryProfileId, setBatchSummaryProfileId] = useState<string>('')
  const [batchSummaryExtraRequirement, setBatchSummaryExtraRequirement] = useState<string>('')
  const [batchSummarizingBusy, setBatchSummarizingBusy] = useState<boolean>(false)
  const [sessionListTab, setSessionListTab] = useState<'pending' | 'summarized' | 'skipped'>('pending')
  /** 正在行内改名的会话 id（三张列表共用） */
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null)
  const okTimer = useRef<number | undefined>(undefined)
  const reqSeqRef = useRef<number>(0)
  /** 编辑态的实时镜像：异步的 loadOverview 用它判断「现在能不能覆盖编辑框」 */
  const editingTabRef = useRef<'project' | 'global' | 'user' | null>(null)

  const memory: MemoryConfig = cfg?.memory ?? {
    enabled: false,
    globalDir: '',
    projectRootDir: ''
  }
  /** 待确认候选数：标签上的徽标与列表共用同一口径 */
  const pendingCandidateCount = overview?.candidates.filter((item) => item.status === 'pending').length ?? 0

  // 弹窗打开时预选默认主 CLI 或可用 CLI
  useEffect(() => {
    if ((summarizingSession || batchSummarizingModalOpen) && cfg) {
      const available = cfg.cliConfigs.filter((p) => clis.some((c) => c.id === p.cli && c.installed))
      const defId = available.find((p) => p.id === cfg.launch.mainCliId)?.id ?? available[0]?.id ?? ''
      if (summarizingSession) setSummaryProfileId(defId)
      if (batchSummarizingModalOpen) setBatchSummaryProfileId(defId)
    }
  }, [summarizingSession, batchSummarizingModalOpen, cfg, clis])

  // 初始化当前选中的工作目录：优先跟随最近一次会话目录，其次配置里的启动目录。
  // 记忆值只用于比较，回填的必须是 workDirs 里的原文，否则 select 会因为写法差异显示空白。
  useEffect(() => {
    if (!cfg?.workDirs || cfg.workDirs.length === 0 || selectedWorkDir) return
    const remembered = getMemoryWorkDir()
    const matched = remembered ? cfg.workDirs.find((dir) => sameDir(dir, remembered)) : undefined
    setSelectedWorkDir(matched ?? cfg.launch?.workDir ?? cfg.workDirs[0])
  }, [cfg?.workDirs, cfg?.launch?.workDir, selectedWorkDir])

  useEffect(() => {
    editingTabRef.current = editingTab
  }, [editingTab])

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
      // 编辑期间刷新不能覆盖草稿，也不能顺手把版本号刷新到最新：
      // 否则「旧草稿 + 新版本号」会绕过冲突检测，把 AI 刚写的规则整文件盖掉。
      const editing = editingTabRef.current
      setOverview((prev) => {
        if (!prev) return data
        const next = {
          ...data,
          pendingSessions: options?.skipSessions ? prev.pendingSessions : data.pendingSessions
        }
        if (!editing) return next
        return {
          ...next,
          globalPitfalls: prev.globalPitfalls,
          projectPitfalls: prev.projectPitfalls,
          globalPitfallsVersion: prev.globalPitfallsVersion,
          projectPitfallsVersion: prev.projectPitfallsVersion
        }
      })
      if (!editing) {
        setEditingProjectPitfalls(data.projectPitfalls)
        setEditingGlobalPitfalls(data.globalPitfalls)
        setEditingUserProfile(data.userProfile)
      }
      void refreshGlobalPendingMemoryCount()
    } catch (err: unknown) {
      if (currentSeq === reqSeqRef.current) {
        toast(`加载长期记忆数据失败: ${err instanceof Error ? err.message : String(err)}`)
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

  useEffect(() => {
    if (selectedWorkDir) {
      void loadOverview(selectedWorkDir)
    }
  }, [selectedWorkDir])

  // 更新配置并持久化保存
  const patchMemory = (diff: Partial<MemoryConfig>): void => {
    if (!cfg) return
    const nextMemory = { ...memory, ...diff }
    const nextCfg = { ...cfg, memory: nextMemory }
    setCfg(nextCfg)
    void saveConfig(nextCfg)
      .then(() => {
        setSaveOk(true)
        if (okTimer.current !== undefined) window.clearTimeout(okTimer.current)
        okTimer.current = window.setTimeout(() => setSaveOk(false), 2000)
        // 若仅更改全局配置项，跳过未总结会话列表刷新，避免卡死界面；
        // 若更改了 projectRootDir，只在未总结列表局部显示异步加载，全局配置保持可操作
        const isOnlyGlobal = Object.keys(diff).every((k) => k === 'globalDir' || k === 'enabled')
        void loadOverview(selectedWorkDir, { skipSessions: isOnlyGlobal })
      })
      .catch((err: unknown) => {
        toast(`保存记忆配置失败: ${err instanceof Error ? err.message : String(err)}`)
      })
  }

  // 选择全局存储目录
  const handlePickGlobalDir = async (): Promise<void> => {
    try {
      const picked = await window.clichilds.dirPick({ create: true })
      if (picked) {
        patchMemory({ globalDir: picked })
        toast(`已更新全局记忆目录: ${picked}`)
      }
    } catch (err: unknown) {
      toast(`选择目录出错: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 选择项目根目录
  const handlePickProjectRootDir = async (): Promise<void> => {
    try {
      const picked = await window.clichilds.dirPick({ create: true })
      if (picked) {
        patchMemory({ projectRootDir: picked })
        toast(`已更新项目记忆根目录: ${picked}`)
      }
    } catch (err: unknown) {
      toast(`选择目录出错: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 在系统文件管理器中打开目录
  const handleOpenPath = async (dirPath: string): Promise<void> => {
    if (!dirPath) return
    try {
      await window.clichilds.dirOpen(dirPath)
    } catch (err: unknown) {
      toast(`打开文件夹失败: ${err instanceof Error ? err.message : String(err)}`)
    }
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
      toast(status === 'summarized' ? '已标记会话为已总结' : status === 'pending' ? '已重新标记为待总结' : '已跳过该会话总结')
      void refreshGlobalPendingMemoryCount()
      void refreshDirPendingMemoryCount(selectedWorkDir)
      // 成功后绝不触发整表 reload（不调用 loadOverview），消除卡顿与闪烁重绘
    } catch (err: unknown) {
      toast(`更新会话状态失败: ${err instanceof Error ? err.message : String(err)}`)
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
        toast(`会话改名失败: ${err instanceof Error ? err.message : String(err)}`)
      })
  }

  // 打开 AI 总结弹窗：单会话按需解析 transcript 物理路径，兼顾性能与准确度
  const handleOpenSummarizeModal = async (sess: SessionMemoryRecord): Promise<void> => {
    setSummarizingSession(sess)
    if (!sess.transcriptFile && sess.cli && sess.nativeSessionId) {
      try {
        const res = await window.clichilds.transcriptRead({
          cli: sess.cli as CliId,
          nativeSessionId: sess.nativeSessionId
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

  // 启动 CLI 执行会话总结
  const handleStartSummarize = async (): Promise<void> => {
    if (!summarizingSession || !summaryProfileId || !cfg || !selectedWorkDir) return
    setSummarizingBusy(true)
    try {
      // 1. 若当前尚未开启长期记忆，自动开启并保存，确保技能与数据目录处于就绪状态
      if (!memory.enabled) {
        await patchMemory({ enabled: true })
      }

      const bridge = await window.clichilds.bridgeInfo()
      const bridgeUrl = bridge.baseUrl
      const sess = summarizingSession
      const extraReq = summaryExtraRequirement.trim()
        ? `\n用户特别指定的补充复盘要求：${summaryExtraRequirement.trim()}\n`
        : ''

      const toPosix = (p: string): string =>
        p.replace(/\\/g, '/').replace(/^([a-zA-Z]):/, (_, d) => `/mnt/${(d as string).toLowerCase()}`)

      const projectMemDir = overview?.currentProjectMemoryDir || ''
      const posixMemDir = projectMemDir ? toPosix(projectMemDir) : ''
      const sessTranscript = sess.transcriptFile || ''
      const posixTranscript = sessTranscript ? toPosix(sessTranscript) : ''

      const transcriptNotice = sessTranscript
        ? [
            `【待复盘历史会话的对话记录物理路径】`,
            `文件位置（Windows）：${sessTranscript}`,
            posixTranscript !== sessTranscript ? `文件位置（WSL/POSIX）：${posixTranscript}` : '',
            `执行 CLI：${sess.cli || '主终端'}，原生会话 ID：${sess.nativeSessionId || sess.id}`,
            `>> 请直接使用 view_file 或对应工具读取该文件还原上下文，无需在工程全仓模糊搜索！<<`
          ].filter(Boolean).join('\n')
        : [
            `【待复盘历史会话信息】`,
            `会话 ID：${sess.id}`,
            sess.cli ? `执行 CLI：${sess.cli}` : '',
            sess.nativeSessionId ? `原生会话 ID：${sess.nativeSessionId}` : ''
          ].filter(Boolean).join('\n')

      const dirNotice = projectMemDir
        ? [
            `【长期记忆专用存储库物理路径（注意：知识库保存在此处，不要写到代码工程根目录下）】`,
            `- 长期记忆项目根目录：${projectMemDir}（WSL：${posixMemDir}）`,
            `- 防错踩坑规则文件：${projectMemDir}/PITFALLS.md（WSL：${posixMemDir}/PITFALLS.md）`,
            `- 任务归档 Markdown 存放目录：${projectMemDir}/tasks/（WSL：${posixMemDir}/tasks/）`,
            `- 任务归档索引表文件：${projectMemDir}/tasks/INDEX.md（WSL：${posixMemDir}/tasks/INDEX.md）`
          ].join('\n')
        : ''

      const curlBody = JSON.stringify({
        workDir: selectedWorkDir.replace(/\\/g, '/'),
        sessionId: sess.id,
        status: 'summarized'
      })
      // 注意：末尾添加 < /dev/null 防止在 WSL/Bash 环境调用 Windows 二进制 curl.exe 时卡死等待 stdin
      const curlCmd = `curl.exe -sS -X POST ${bridgeUrl}/memory/session-status -H "content-type:application/json" -d "${curlBody.replace(/"/g, '\\"')}" < /dev/null`

      const prompt = [
        `请对历史会话【${sess.title || sess.id}】进行全方位复盘与长期记忆知识沉淀。`,
        transcriptNotice,
        dirNotice,
        extraReq,
        `【核心总结准则与防错铁律】\n` +
        `1. 重点提炼用户纠错与教训：必须通读历史会话记录，重点总结提炼任务中【用户明确提到的改动错误的点】、【用户反复强调/纠正的点】、以及多次试错排错暴露的根因与教训。\n` +
        `2. 区分踩坑总结（项目级）与全局总结（全局级）：\n` +
        `   - 若属于当前项目特有的业务逻辑、模块边界、配置或特有深坑，追加到本项目的 PITFALLS.md（或调用 POST /memory/pitfall，scope="project"）；\n` +
        `   - 若属于跨项目通用的编码范式、平台差异（如 Windows/WSL、路径与引号转义、并发锁竞争、通用 IPC 规范等），提炼至全局通用规则（或调用 POST /memory/pitfall，scope="global"）。\n` +
        `   - 单条规则不超过 100 字：只写【触发场景 + 必须遵守的规则】；现象、根因与排查过程写入 tasks/ 任务归档，不要塞进 PITFALLS。\n` +
        `3. 严禁无病呻吟与强行总结：\n` +
        `   - 若该会话任务是一次性顺利完成的常规改动、问答交流，且会话中用户未提出改错、未暴露出明确的踩坑教训，【绝不要在没有可总结内容时强行总结】！保持防错规则库高信噪比，严禁塞入无意义套话。\n` +
        `   - 无实质踩坑内容时，直接跳过防错规则的追加更新，仅在 tasks/ 库中客观记录任务归档（若会话完全无技术价值亦可直接跳过）。`,
        `执行步骤如下：`,
        `1. 阅读上述历史会话记录，定位是否存在用户明确指出的改动错误、反复强调的约束或排错返工教训；`,
        `2. 若有明确踩坑点，精炼为不可违反的操作规则写入项目或全局 PITFALLS.md（或通过 POST /memory/pitfall 写入）；若无实质踩坑内容，严禁强行总结，保持规则库不变；`,
        `3. 用户画像只提交候选：若发现跨项目稳定的偏好（回复语言、技术栈、协作禁忌等），调用 POST /memory/candidate 提交 kind="user-profile" 的候选，禁止直接修改 USER.md；若同一类问题在多个会话反复出现且步骤固定，可提交 kind="skill" 候选，并在 name 字段给出小写字母/数字/连字符组成的命令名；`,
        `4. 在长期记忆任务库（tasks/ 目录）中为本次任务创建客观简明的归档文档，并在 tasks/INDEX.md 中追加一行索引记录；`,
        `5. 总结归档完成后，调用以下命令将该会话在注册表中自动标记为已总结（summarized）：`,
        curlCmd
      ].filter(Boolean).join('\n\n')

      await window.clichilds.sessionStart({
        workDir: selectedWorkDir,
        profileId: summaryProfileId,
        initialPrompt: prompt,
        isMemorySummary: true
      })
      toast('已启动总结会话，正在前往工作台查看…')
      setSummarizingSession(null)
      setSummaryExtraRequirement('')
      void refreshGlobalPendingMemoryCount()
      onNav('run')
    } catch (err: unknown) {
      toast(`启动总结会话失败: ${err instanceof Error ? err.message : String(err)}`)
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
      }

      const bridge = await window.clichilds.bridgeInfo()
      const bridgeUrl = bridge.baseUrl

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
                nativeSessionId: sess.nativeSessionId
              })
              if (res.file) return { ...sess, transcriptFile: res.file }
            } catch {
              // 容错忽略
            }
          }
          return sess
        })
      )

      const toPosix = (p: string): string =>
        p.replace(/\\/g, '/').replace(/^([a-zA-Z]):/, (_, d) => `/mnt/${(d as string).toLowerCase()}`)

      const projectMemDir = overview?.currentProjectMemoryDir || ''
      const posixMemDir = projectMemDir ? toPosix(projectMemDir) : ''

      const dirNotice = projectMemDir
        ? [
            `【长期记忆专用存储库物理路径（注意：知识库保存在此处，不要写到代码工程根目录下）】`,
            `- 长期记忆项目根目录：${projectMemDir}（WSL：${posixMemDir}）`,
            `- 防错踩坑规则文件：${projectMemDir}/PITFALLS.md（WSL：${posixMemDir}/PITFALLS.md）`,
            `- 任务归档 Markdown 存放目录：${projectMemDir}/tasks/（WSL：${posixMemDir}/tasks/）`,
            `- 任务归档索引表文件：${projectMemDir}/tasks/INDEX.md（WSL：${posixMemDir}/tasks/INDEX.md）`
          ].join('\n')
        : ''

      const extraReq = batchSummaryExtraRequirement.trim()
        ? `\n用户特别指定的补充复盘要求：${batchSummaryExtraRequirement.trim()}\n`
        : ''

      // 组装每个会话的具体信息与专属完成标记命令
      const sessionSections = sessionsWithTranscript.map((sess, idx) => {
        const sessTranscript = sess.transcriptFile || ''
        const posixTranscript = sessTranscript ? toPosix(sessTranscript) : ''
        const transcriptText = sessTranscript
          ? [
              `- 对话记录物理路径（Windows）：${sessTranscript}`,
              posixTranscript !== sessTranscript ? `- 对话记录物理路径（WSL/POSIX）：${posixTranscript}` : '',
              `- 说明：请优先直接使用 view_file 或文件查看工具读取该文件还原历史上下文。`
            ].filter(Boolean).join('\n')
          : `- 说明：未获取到独立 transcript 文件，请根据会话 ID (${sess.id}) 与原生 ID (${sess.nativeSessionId || '无'}) 复盘。`

        const curlBody = JSON.stringify({
          workDir: selectedWorkDir.replace(/\\/g, '/'),
          sessionId: sess.id,
          status: 'summarized'
        })
        const curlCmd = `curl.exe -sS -X POST ${bridgeUrl}/memory/session-status -H "content-type:application/json" -d "${curlBody.replace(/"/g, '\\"')}" < /dev/null`

        return [
          `### 任务 ${idx + 1} / ${sessionsWithTranscript.length}：历史会话【${sess.title || sess.id}】`,
          `- 会话 ID：${sess.id}`,
          `- 原生会话 ID：${sess.nativeSessionId || '无'}（执行 CLI：${sess.cli || '主终端'}）`,
          `- 会话创建时间：${new Date(sess.startedAt).toLocaleString()}`,
          transcriptText,
          `> 该会话复盘与归档完成后，必须立即执行的标记命令：`,
          curlCmd
        ].join('\n')
      }).join('\n\n---\n\n')

      const prompt = [
        `请对当前项目的共 ${sessionsWithTranscript.length} 个历史会话进行【按创建时间升序排列】的长期记忆流式复盘与知识沉淀。`,
        dirNotice,
        extraReq,
        `【核心复盘准则与防错铁律】\n` +
        `1. 按时间先后顺序递进复盘：本次任务已将历史会话严格按照创建时间升序排列（最早创建的排在第一位）。先发生的任务先提炼，后续任务可以在前序已沉淀规则的基础上进行校验与深化，避免规则重复与矛盾。\n` +
        `2. 重点提炼用户纠错与教训：通读历史会话记录，重点总结提炼【用户明确提到的改动错误的点】、【用户反复强调/纠正的点】、以及多次试错排错暴露的根因与教训。\n` +
        `3. 区分踩坑总结（项目级）与全局总结（全局级）：\n` +
        `   - 若属于当前项目特有的业务逻辑、模块边界、配置或特有深坑，追加到本项目的 PITFALLS.md（或调用 POST /memory/pitfall，scope="project"）；\n` +
        `   - 若属于跨项目通用的编码范式、平台差异（如 Windows/WSL、路径与引号转义、并发锁竞争、通用 IPC 规范等），提炼至全局通用规则（或调用 POST /memory/pitfall，scope="global"）。\n` +
        `   - 单条规则不超过 100 字：只写【触发场景 + 必须遵守的规则】；现象、根因与排查过程写入 tasks/ 任务归档，不要塞进 PITFALLS。\n` +
        `4. 用户画像只提交候选：若发现跨项目稳定的偏好（回复语言、技术栈、协作禁忌等），调用 POST /memory/candidate 提交 kind="user-profile" 的候选，禁止直接修改 USER.md；若同一类问题在多个会话反复出现且步骤固定，可提交 kind="skill" 候选，并在 name 字段给出小写字母/数字/连字符组成的命令名；\n` +
        `5. 严禁无病呻吟与强行总结：\n` +
        `   - 若某个会话任务是一次性顺利完成的常规改动、问答交流，且会话中用户未提出改错、未暴露出明确踩坑教训，【绝不要在没有可总结内容时强行总结】！保持防错规则库高信噪比，严禁塞入无意义套话。直接跳过 PITFALLS 的追加，仅在 tasks/ 库中记录客观的任务归档；完全无技术价值的闲聊会话亦可跳过归档直接标记完成。\n` +
        `6. 【关键执行步骤】：必须按序执行，每复盘归档完成一个会话，必须【立即执行该会话专属的 curl 标记命令】将其置为已总结（summarized），然后再进入下一个会话，直至全部完成！`,
        `【待复盘历史会话清单（升序）】\n\n` + sessionSections
      ].filter(Boolean).join('\n\n')

      await window.clichilds.sessionStart({
        workDir: selectedWorkDir,
        profileId: batchSummaryProfileId,
        initialPrompt: prompt,
        isMemorySummary: true
      })
      toast(`已启动一键批量总结（共 ${sessionsWithTranscript.length} 个会话），正在前往工作台查看…`)
      setBatchSummarizingModalOpen(false)
      setBatchSummaryExtraRequirement('')
      void refreshGlobalPendingMemoryCount()
      onNav('run')
    } catch (err: unknown) {
      toast(`启动一键批量总结失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBatchSummarizingBusy(false)
    }
  }

  // 保存 PITFALLS 内容：带上打开页面时的版本号，AI 期间写过规则时提示冲突而不是静默覆盖
  const handleSavePitfalls = async (scope: 'global' | 'project'): Promise<void> => {
    const baseVersion = scope === 'global'
      ? overview?.globalPitfallsVersion
      : overview?.projectPitfallsVersion
    if (!baseVersion) {
      toast('规则版本尚未加载完成，请先刷新再保存')
      return
    }
    try {
      const content = scope === 'global' ? editingGlobalPitfalls : editingProjectPitfalls
      const result = await window.clichilds.memorySavePitfalls({
        workDir: selectedWorkDir,
        scope,
        content,
        baseVersion
      })
      if (!result.ok) {
        if (result.code === 'NO_WORKDIR') {
          toast('未选择工作目录，规则没有写入')
          return
        }
        setConflict({ scope, latestContent: result.latestContent, latestVersion: result.latestVersion })
        toast('规则文件已被 AI 更新，请先选择保留哪一份')
        return
      }
      toast(`✓ ${scope === 'global' ? '全局' : '项目'}防错规则已保存`)
      // 先同步清掉镜像，再触发刷新：否则 loadOverview 会以为仍处于编辑态，
      // 把刚保存的新版本号又钉回旧值，下一次保存必然误报冲突。
      editingTabRef.current = null
      setEditingTab(null)
      setConflict(null)
      void loadOverview(selectedWorkDir)
    } catch (err: unknown) {
      toast(`保存规则失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** 保存用户画像（只由人确认写入，AI 只能提交候选） */
  const handleSaveUserProfile = async (): Promise<void> => {
    const baseVersion = overview?.userProfileVersion
    if (!baseVersion) {
      toast('画像版本尚未加载完成，请先刷新再保存')
      return
    }
    try {
      const result = await window.clichilds.memorySaveUserProfile({
        content: editingUserProfile,
        baseVersion
      })
      if (!result.ok) {
        if (result.code === 'NO_WORKDIR') {
          toast('缺少工作目录，画像没有写入')
          return
        }
        setConflict({ scope: 'user', latestContent: result.latestContent, latestVersion: result.latestVersion })
        toast('画像已被其它操作更新，请先选择保留哪一份')
        return
      }
      toast('✓ 用户画像已保存')
      editingTabRef.current = null
      setEditingTab(null)
      setConflict(null)
      void loadOverview(selectedWorkDir)
    } catch (err: unknown) {
      toast(`保存画像失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** 采纳 / 忽略一条候选：先本地移除，再静默刷新占用与版本 */
  const handleResolveCandidate = async (id: string, action: 'accept' | 'reject'): Promise<void> => {
    try {
      const result = await window.clichilds.memoryResolveCandidate({ workDir: selectedWorkDir, id, action })
      if (!result.ok) {
        toast(result.message || '处理候选失败')
        return
      }
      setOverview((prev) =>
        prev ? { ...prev, candidates: prev.candidates.filter((item) => item.id !== id) } : prev
      )
      toast(action === 'accept' ? '✓ 已采纳' : '已忽略')
      void loadOverview(selectedWorkDir, { skipSessions: true })
    } catch (err: unknown) {
      toast(`处理候选失败: ${err instanceof Error ? err.message : String(err)}`)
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
      toast(`检索失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSearchBusy(false)
    }
  }

  /** 重建索引：只清当前项目与全局，不影响其它项目 */
  const handleRebuildIndex = async (): Promise<void> => {
    if (!selectedWorkDir) return
    try {
      setSearchBusy(true)
      const result = await window.clichilds.memoryRebuildIndex(selectedWorkDir)
      if (!result.ok) {
        toast('重建索引失败，检索会自动退回扫描')
        return
      }
      toast(`✓ 索引已重建（${result.docs} 条）`)
      await loadIndexStatus()
    } catch (err: unknown) {
      toast(`重建索引失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSearchBusy(false)
    }
  }

  /** 冲突处理：载入磁盘最新内容（放弃本地草稿），同时把版本号刷新到最新 */
  const handleConflictReload = (): void => {
    if (!conflict) return
    if (conflict.scope === 'global') {
      setEditingGlobalPitfalls(conflict.latestContent)
      setOverview((prev) => prev ? { ...prev, globalPitfallsVersion: conflict.latestVersion } : prev)
    } else if (conflict.scope === 'user') {
      setEditingUserProfile(conflict.latestContent)
      setOverview((prev) => prev ? { ...prev, userProfileVersion: conflict.latestVersion } : prev)
    } else {
      setEditingProjectPitfalls(conflict.latestContent)
      setOverview((prev) => prev ? { ...prev, projectPitfallsVersion: conflict.latestVersion } : prev)
    }
    setConflict(null)
    toast('已载入最新内容，本地草稿已放弃')
  }

  /** 冲突处理：用本地草稿覆盖最新版本（用户明确确认后才写） */
  const handleConflictOverwrite = async (): Promise<void> => {
    if (!conflict) return
    try {
      const content =
        conflict.scope === 'user'
          ? editingUserProfile
          : conflict.scope === 'global'
            ? editingGlobalPitfalls
            : editingProjectPitfalls
      const result =
        conflict.scope === 'user'
          ? await window.clichilds.memorySaveUserProfile({ content, baseVersion: conflict.latestVersion })
          : await window.clichilds.memorySavePitfalls({
              workDir: selectedWorkDir,
              scope: conflict.scope,
              content,
              baseVersion: conflict.latestVersion
            })
      if (!result.ok) {
        if (result.code === 'NO_WORKDIR') {
          toast('未选择工作目录，规则没有写入')
          return
        }
        toast('文件又被更新了，请重新选择')
        setConflict({ scope: conflict.scope, latestContent: result.latestContent, latestVersion: result.latestVersion })
        return
      }
      toast('✓ 已用本地草稿覆盖最新内容')
      setConflict(null)
      editingTabRef.current = null
      setEditingTab(null)
      void loadOverview(selectedWorkDir)
    } catch (err: unknown) {
      toast(`覆盖保存失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 快捷添加一条规则：交给主进程读改写。
  // 前端拼全文再覆盖会把页面打开后 AI 新写的规则冲掉，冲突拦截又会让「加一条」频繁失败。
  const handleAddRule = async (): Promise<void> => {
    if (!newRule.trim()) {
      toast('请输入具体的防错规则内容')
      return
    }
    if (editingTab !== null) {
      toast('请先保存或取消当前编辑，再快捷新增规则')
      return
    }
    try {
      setAddingRule(true)
      const result = await window.clichilds.memoryAddPitfallRule({
        workDir: selectedWorkDir,
        scope: 'project',
        category: newCategory,
        rule: newRule.trim()
      })
      if (!result.ok) {
        toast(result.code === 'NO_WORKDIR' ? '未选择工作目录，规则没有写入' : '规则内容不完整，规则没有写入')
        return
      }
      setNewRule('')
      toast(result.warning ? `✓ 已保存；${result.warning}` : '✓ 新增防错规则已保存')
      void loadOverview(selectedWorkDir)
    } catch (err: unknown) {
      toast(`添加规则失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setAddingRule(false)
    }
  }

  return (
    <AppShell
      view="memory"
      onNav={onNav}
      title="长期记忆"
      actions={
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {saveOk && (
            <span style={{ color: 'var(--ok)', fontSize: 13, display: 'flex', alignItems: 'center', gap: 4 }}>
              {iconSvg(<path d="M20 6L9 17l-5-5" />)} 配置已保存
            </span>
          )}
          <button
            type="button"
            className="secondary"
            onClick={() => void loadOverview(selectedWorkDir)}
            disabled={metaLoading || sessionsLoading}
            style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 5 }}
            title="刷新记忆数据"
          >
            {iconSvg(<path d="M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />)}
            {sessionsLoading ? '刷新中…' : '刷新'}
          </button>
          <span
            style={{
              padding: '2px 8px',
              borderRadius: 4,
              fontSize: 12,
              background: memory.enabled ? 'var(--ok-soft)' : 'var(--bg-hover)',
              color: memory.enabled ? 'var(--ok)' : 'var(--text-dim)',
              border: '1px solid var(--border)'
            }}
          >
            {memory.enabled ? '● 记忆已启用' : '○ 记忆已停用'}
          </span>
        </div>
      }
    >
      <div className="settings-container">
        {loadError && <div className="settings-error">{loadError}</div>}

        {/* 1. 总开关与目录存储设置 */}
        <Section title="存储与总开关">
          <div className="setting-row" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 0' }}>
            <div>
              <div style={{ fontWeight: 600, fontSize: 14 }}>开启跨会话长期记忆</div>
            </div>
            <label className="switch" style={{ position: 'relative', display: 'inline-block', width: 44, height: 24 }}>
              <input
                type="checkbox"
                checked={memory.enabled}
                onChange={(e) => patchMemory({ enabled: e.target.checked })}
                style={{ opacity: 0, width: 0, height: 0 }}
              />
              <span
                style={{
                  position: 'absolute',
                  cursor: 'pointer',
                  top: 0,
                  left: 0,
                  right: 0,
                  bottom: 0,
                  background: memory.enabled ? 'var(--accent)' : 'var(--border)',
                  borderRadius: 24,
                  transition: '0.2s'
                }}
              >
                <span
                  style={{
                    position: 'absolute',
                    height: 18,
                    width: 18,
                    left: memory.enabled ? 22 : 3,
                    bottom: 3,
                    background: '#fff',
                    borderRadius: '50%',
                    transition: '0.2s'
                  }}
                />
              </span>
            </label>
          </div>

          {/* 全局记忆目录 */}
          <div className="setting-row" style={{ padding: '12px 0', borderTop: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 600, fontSize: 13, whiteSpace: 'nowrap', color: 'var(--text)', lineHeight: '20px' }}>
                  全局记忆存储目录
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="secondary"
                  onClick={handlePickGlobalDir}
                  style={{ fontSize: 12, padding: '2px 8px', display: 'flex', alignItems: 'center', gap: 4 }}
                >
                  {iconSvg(<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />)}
                  更改目录
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => handleOpenPath(overview?.globalDir || '')}
                  disabled={!overview?.globalDir}
                  style={{ fontSize: 12, padding: '2px 8px', display: 'flex', alignItems: 'center', gap: 4 }}
                  title="在系统资源管理器中打开此文件夹"
                >
                  {iconSvg(<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3" />)}
                  打开
                </button>
              </div>
            </div>
            <div style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 12, color: 'var(--text)', background: 'var(--bg-input)', border: '1px solid var(--border)', padding: '6px 10px', borderRadius: 4, wordBreak: 'break-all' }}>
              {overview?.globalDir || '默认路径计算中…'}
            </div>
          </div>

          {/* 项目记忆根目录 */}
          <div className="setting-row" style={{ padding: '12px 0', borderTop: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 600, fontSize: 13, whiteSpace: 'nowrap', color: 'var(--text)', lineHeight: '20px' }}>
                  项目记忆存储根目录
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="secondary"
                  onClick={handlePickProjectRootDir}
                  style={{ fontSize: 12, padding: '2px 8px', display: 'flex', alignItems: 'center', gap: 4 }}
                >
                  {iconSvg(<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />)}
                  更改目录
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => handleOpenPath(overview?.projectRootDir || '')}
                  disabled={!overview?.projectRootDir}
                  style={{ fontSize: 12, padding: '2px 8px', display: 'flex', alignItems: 'center', gap: 4 }}
                  title="在系统资源管理器中打开此文件夹"
                >
                  {iconSvg(<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3" />)}
                  打开
                </button>
              </div>
            </div>
            <div style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 12, color: 'var(--text)', background: 'var(--bg-input)', border: '1px solid var(--border)', padding: '6px 10px', borderRadius: 4, wordBreak: 'break-all' }}>
              {overview?.projectRootDir || '默认路径计算中…'}
            </div>
          </div>
        </Section>

        {/* 2. 当前项目选择与未总结会话管理 */}
        <Section title="当前项目与未总结会话">
          {/* 工作目录选择下拉 */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>当前工作目录：</span>
              <select
                value={selectedWorkDir}
                onChange={(e) => {
                  // 切目录先把编辑态收干净：否则 A 项目的草稿会带着 A 的版本号去覆盖 B 项目的文件
                  editingTabRef.current = null
                  setEditingTab(null)
                  setConflict(null)
                  setSelectedWorkDir(e.target.value)
                  // 不切换会话时，手动选择也要被记住
                  rememberMemoryWorkDir(e.target.value)
                }}
                style={{
                  background: 'var(--bg-input)',
                  color: 'var(--text)',
                  border: '1px solid var(--border)',
                  borderRadius: 6,
                  padding: '4px 8px',
                  fontSize: 13,
                  outline: 'none',
                  cursor: 'pointer'
                }}
              >
                {sortWorkDirs(cfg?.workDirs || []).map((dir) => (
                  <option key={dir} value={dir}>{dir}</option>
                ))}
              </select>
            </div>
            {overview?.currentProjectMemoryDir && (
              <button
                type="button"
                className="secondary"
                onClick={() => handleOpenPath(overview.currentProjectMemoryDir)}
                style={{ fontSize: 12, padding: '2px 8px', display: 'flex', alignItems: 'center', gap: 4 }}
              >
                {iconSvg(<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />)}
                打开本项目记忆库文件夹
              </button>
            )}
          </div>

          {/* 会话列表（待总结 / 已总结） */}
          <div style={{ marginTop: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <button
                  type="button"
                  className={sessionListTab === 'pending' ? 'primary' : 'secondary'}
                  onClick={() => setSessionListTab('pending')}
                  style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 6 }}
                >
                  待总结
                  <span
                    style={{
                      padding: '1px 6px',
                      borderRadius: 10,
                      fontSize: 11,
                      background: sessionListTab === 'pending' ? 'rgba(255,255,255,0.2)' : 'var(--bg-hover)',
                      color: sessionListTab === 'pending' ? '#fff' : (overview?.pendingSessions?.length || 0) > 0 ? 'var(--err)' : 'var(--text-dim)'
                    }}
                  >
                    {sessionsLoading ? '…' : overview?.pendingSessions?.length || 0}
                  </span>
                </button>
                <button
                  type="button"
                  className={sessionListTab === 'summarized' ? 'primary' : 'secondary'}
                  onClick={() => setSessionListTab('summarized')}
                  style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 6 }}
                >
                  已总结
                  <span
                    style={{
                      padding: '1px 6px',
                      borderRadius: 10,
                      fontSize: 11,
                      background: sessionListTab === 'summarized' ? 'rgba(255,255,255,0.2)' : 'var(--bg-hover)',
                      color: sessionListTab === 'summarized' ? '#fff' : 'var(--text-dim)'
                    }}
                  >
                    {sessionsLoading ? '…' : overview?.summarizedSessions?.length || 0}
                  </span>
                </button>
                <button
                  type="button"
                  className={sessionListTab === 'skipped' ? 'primary' : 'secondary'}
                  onClick={() => setSessionListTab('skipped')}
                  style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 6 }}
                >
                  跳过
                  <span
                    style={{
                      padding: '1px 6px',
                      borderRadius: 10,
                      fontSize: 11,
                      background: sessionListTab === 'skipped' ? 'rgba(255,255,255,0.2)' : 'var(--bg-hover)',
                      color: sessionListTab === 'skipped' ? '#fff' : 'var(--text-dim)'
                    }}
                  >
                    {sessionsLoading ? '…' : overview?.skippedSessions?.length || 0}
                  </span>
                </button>
              </div>


              {sessionListTab === 'pending' && Boolean(overview?.pendingSessions && overview.pendingSessions.length > 0) && (
                <button
                  type="button"
                  className="primary"
                  disabled={sessionsLoading || actionBusySessionIds.size > 0 || summarizingBusy || batchSummarizingBusy}
                  onClick={() => setBatchSummarizingModalOpen(true)}
                  style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 4 }}
                  title="按会话创建时间升序排列，由 AI 依序复盘并归档所有未总结会话"
                >
                  {iconSvg(<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />)}
                  一键总结
                </button>
              )}
            </div>

            {sessionsLoading ? (
              <div
                style={{
                  padding: '36px 16px',
                  textAlign: 'center',
                  background: 'var(--bg)',
                  border: '1px dashed var(--border)',
                  borderRadius: 6,
                  color: 'var(--text-dim)',
                  fontSize: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 10
                }}
              >
                <span className="term-boot-spin" aria-hidden="true" style={{ width: 18, height: 18 }} />
                <span>正在加载会话列表…</span>
              </div>
            ) : sessionListTab === 'pending' ? (
              (!overview?.pendingSessions || overview.pendingSessions.length === 0) ? (
                <div
                  style={{
                    padding: '24px 16px',
                    textAlign: 'center',
                    background: 'var(--bg)',
                    border: '1px dashed var(--border)',
                    borderRadius: 6,
                    color: 'var(--text-dim)',
                    fontSize: 12
                  }}
                >
                  {iconSvg(<path d="M20 6L9 17l-5-5" />)}
                  <div style={{ marginTop: 6 }}>当前项目没有待处理的未总结会话，所有历史任务已完全归档。</div>
                </div>
              ) : (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    maxHeight: 320,
                    overflowY: 'auto',
                    paddingRight: 4
                  }}
                >
                  {overview.pendingSessions.map((sess: SessionMemoryRecord) => {
                    const isBusy = actionBusySessionIds.has(sess.id) || (sess.nativeSessionId ? actionBusySessionIds.has(sess.nativeSessionId) : false)
                    return (
                      <div
                        key={sess.id}
                        style={{
                          background: 'var(--bg)',
                          border: '1px solid var(--border)',
                          borderRadius: 6,
                          padding: '10px 14px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                          opacity: isBusy ? 0.7 : 1,
                          transition: 'opacity 0.2s ease'
                        }}
                      >
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <SessionTitle
                              session={sess}
                              editing={renamingSessionId === sess.id}
                              onStartRename={() => setRenamingSessionId(sess.id)}
                              onDone={(name) => handleRenameSession(sess, name)}
                            />
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 4, display: 'flex', gap: 12 }}>
                            <span>会话 ID: {sess.id}</span>
                            <span>开始时间: {new Date(sess.startedAt).toLocaleString()}</span>
                            {sess.endedAt && <span>结束时间: {new Date(sess.endedAt).toLocaleString()}</span>}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => setViewingDetailSession(sess)}
                            style={{ fontSize: 12, padding: '3px 8px', display: 'flex', alignItems: 'center', gap: 4 }}
                            title="查看对话详情"
                            aria-label="查看对话详情"
                          >
                            {iconSvg(
                              <>
                                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                                <circle cx="12" cy="12" r="3" />
                              </>
                            )}
                            详情
                          </button>
                          <button
                            type="button"
                            className="primary"
                            onClick={() => void handleOpenSummarizeModal(sess)}
                            style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 4 }}
                            title="弹窗选择 CLI 并输入要求，由 AI 执行深度复盘与记忆归档"
                          >
                            {iconSvg(<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />)}
                            AI 总结
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            disabled={isBusy}
                            onClick={() => handleUpdateSessionStatus(sess.id, 'summarized')}
                            style={{
                              fontSize: 12,
                              padding: '3px 8px',
                              display: 'flex',
                              alignItems: 'center',
                              gap: 4,
                              opacity: isBusy ? 0.6 : 1,
                              cursor: isBusy ? 'not-allowed' : 'pointer'
                            }}
                            title="人工手动将该会话标记为已总结"
                          >
                            {iconSvg(<path d="M20 6L9 17l-5-5" />)}
                            标记为已总结
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            disabled={isBusy}
                            onClick={() => handleUpdateSessionStatus(sess.id, 'skipped')}
                            style={{
                              fontSize: 12,
                              padding: '3px 8px',
                              display: 'flex',
                              alignItems: 'center',
                              gap: 4,
                              opacity: isBusy ? 0.6 : 1,
                              cursor: isBusy ? 'not-allowed' : 'pointer'
                            }}
                            title="跳过此会话（闲聊无代码产出，无需沉淀）"
                          >
                            {iconSvg(<><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></>)}
                            跳过
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )
            ) : sessionListTab === 'summarized' ? (
              (!overview?.summarizedSessions || overview.summarizedSessions.length === 0) ? (
                <div
                  style={{
                    padding: '24px 16px',
                    textAlign: 'center',
                    background: 'var(--bg)',
                    border: '1px dashed var(--border)',
                    borderRadius: 6,
                    color: 'var(--text-dim)',
                    fontSize: 12
                  }}
                >
                  {iconSvg(<path d="M20 6L9 17l-5-5" />)}
                  <div style={{ marginTop: 6 }}>当前项目暂无已总结的归档会话。</div>
                </div>
              ) : (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    maxHeight: 320,
                    overflowY: 'auto',
                    paddingRight: 4
                  }}
                >
                  {overview.summarizedSessions.map((sess: SessionMemoryRecord) => {
                    const isBusy = actionBusySessionIds.has(sess.id) || (sess.nativeSessionId ? actionBusySessionIds.has(sess.nativeSessionId) : false)
                    return (
                      <div
                        key={sess.id}
                        style={{
                          background: 'var(--bg)',
                          border: '1px solid var(--border)',
                          borderRadius: 6,
                          padding: '10px 14px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                          opacity: isBusy ? 0.7 : 1,
                          transition: 'opacity 0.2s ease'
                        }}
                      >
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <SessionTitle
                              session={sess}
                              editing={renamingSessionId === sess.id}
                              onStartRename={() => setRenamingSessionId(sess.id)}
                              onDone={(name) => handleRenameSession(sess, name)}
                            />
                            <span
                              style={{
                                fontSize: 10,
                                padding: '1px 5px',
                                borderRadius: 4,
                                background: 'rgba(16,185,129,0.12)',
                                color: '#10b981',
                                border: '1px solid rgba(16,185,129,0.25)'
                              }}
                            >
                              已总结
                            </span>
                            {sess.summaryFile && (
                              <span style={{ fontSize: 11, color: 'var(--text-dim)', fontStyle: 'italic' }}>
                                归档: {sess.summaryFile}
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 4, display: 'flex', gap: 12 }}>
                            <span>会话 ID: {sess.id}</span>
                            <span>开始时间: {new Date(sess.startedAt).toLocaleString()}</span>
                            {sess.endedAt && <span>结束时间: {new Date(sess.endedAt).toLocaleString()}</span>}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => setViewingDetailSession(sess)}
                            style={{ fontSize: 12, padding: '3px 8px', display: 'flex', alignItems: 'center', gap: 4 }}
                            title="查看对话详情"
                            aria-label="查看对话详情"
                          >
                            {iconSvg(
                              <>
                                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                                <circle cx="12" cy="12" r="3" />
                              </>
                            )}
                            详情
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            disabled={isBusy}
                            onClick={() => handleUpdateSessionStatus(sess.id, 'pending')}
                            style={{
                              fontSize: 12,
                              padding: '3px 8px',
                              display: 'flex',
                              alignItems: 'center',
                              gap: 4,
                              opacity: isBusy ? 0.6 : 1,
                              cursor: isBusy ? 'not-allowed' : 'pointer'
                            }}
                            title="将该会话从已总结列表中移出，重新变回待总结状态"
                          >
                            {iconSvg(
                              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                            )}
                            改为待总结
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )
            ) : (
              (!overview?.skippedSessions || overview.skippedSessions.length === 0) ? (
                <div
                  style={{
                    padding: '24px 16px',
                    textAlign: 'center',
                    background: 'var(--bg)',
                    border: '1px dashed var(--border)',
                    borderRadius: 6,
                    color: 'var(--text-dim)',
                    fontSize: 12
                  }}
                >
                  {iconSvg(<path d="M20 6L9 17l-5-5" />)}
                  <div style={{ marginTop: 6 }}>当前项目暂无已跳过的会话。</div>
                </div>
              ) : (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    maxHeight: 320,
                    overflowY: 'auto',
                    paddingRight: 4
                  }}
                >
                  {overview.skippedSessions.map((sess: SessionMemoryRecord) => {
                    const isBusy = actionBusySessionIds.has(sess.id) || (sess.nativeSessionId ? actionBusySessionIds.has(sess.nativeSessionId) : false)
                    return (
                      <div
                        key={sess.id}
                        style={{
                          background: 'var(--bg)',
                          border: '1px solid var(--border)',
                          borderRadius: 6,
                          padding: '10px 14px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                          opacity: isBusy ? 0.7 : 1,
                          transition: 'opacity 0.2s ease'
                        }}
                      >
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <SessionTitle
                              session={sess}
                              editing={renamingSessionId === sess.id}
                              onStartRename={() => setRenamingSessionId(sess.id)}
                              onDone={(name) => handleRenameSession(sess, name)}
                            />
                            <span
                              style={{
                                fontSize: 10,
                                padding: '1px 5px',
                                borderRadius: 4,
                                background: 'rgba(148,163,184,0.12)',
                                color: 'var(--text-dim)',
                                border: '1px solid var(--border)'
                              }}
                            >
                              已跳过
                            </span>
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 4, display: 'flex', gap: 12 }}>
                            <span>会话 ID: {sess.id}</span>
                            <span>开始时间: {new Date(sess.startedAt).toLocaleString()}</span>
                            {sess.endedAt && <span>结束时间: {new Date(sess.endedAt).toLocaleString()}</span>}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => setViewingDetailSession(sess)}
                            style={{ fontSize: 12, padding: '3px 8px', display: 'flex', alignItems: 'center', gap: 4 }}
                            title="查看对话详情"
                            aria-label="查看对话详情"
                          >
                            {iconSvg(
                              <>
                                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                                <circle cx="12" cy="12" r="3" />
                              </>
                            )}
                            详情
                          </button>
                          <button
                            type="button"
                            className="primary"
                            onClick={() => void handleOpenSummarizeModal(sess)}
                            style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 4 }}
                            title="由 AI 对该会话执行深度复盘与记忆归档"
                          >
                            {iconSvg(<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />)}
                            AI 总结
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            disabled={isBusy}
                            onClick={() => handleUpdateSessionStatus(sess.id, 'pending')}
                            style={{
                              fontSize: 12,
                              padding: '3px 8px',
                              display: 'flex',
                              alignItems: 'center',
                              gap: 4,
                              opacity: isBusy ? 0.6 : 1,
                              cursor: isBusy ? 'not-allowed' : 'pointer'
                            }}
                            title="将该会话从跳过列表中恢复，重新变回待总结状态"
                          >
                            {iconSvg(
                              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                            )}
                            恢复为待总结
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )
            )
}
          </div>
        </Section>

        {/* 3. 记忆规则与任务索引查看/编辑 */}
        <Section title="防错规则与任务归档">
          {/* Tab 切换 */}
          <div style={{ display: 'flex', gap: 6, borderBottom: '1px solid var(--border)', paddingBottom: 8, marginBottom: 12 }}>
            <button
              type="button"
              className={activeTab === 'project' ? 'primary' : 'secondary'}
              onClick={() => {
                setActiveTab('project')
                setEditingTab(null)
              }}
              style={{ fontSize: 12, padding: '4px 12px' }}
            >
              项目防错规则 (PITFALLS.md)
            </button>
            <button
              type="button"
              className={activeTab === 'global' ? 'primary' : 'secondary'}
              onClick={() => {
                setActiveTab('global')
                setEditingTab(null)
              }}
              style={{ fontSize: 12, padding: '4px 12px' }}
            >
              全局通用规则 (Global)
            </button>
            <button
              type="button"
              className={activeTab === 'user' ? 'primary' : 'secondary'}
              onClick={() => {
                setActiveTab('user')
                setEditingTab(null)
              }}
              style={{ fontSize: 12, padding: '4px 12px' }}
            >
              用户画像 (USER.md)
            </button>
            <button
              type="button"
              className={activeTab === 'candidates' ? 'primary' : 'secondary'}
              onClick={() => {
                setActiveTab('candidates')
                setEditingTab(null)
              }}
              style={{ fontSize: 12, padding: '4px 12px' }}
            >
              待确认候选
              {pendingCandidateCount > 0 ? ` (${pendingCandidateCount})` : ''}
            </button>
            <button
              type="button"
              className={activeTab === 'tasks' ? 'primary' : 'secondary'}
              onClick={() => {
                setActiveTab('tasks')
                setEditingTab(null)
              }}
              style={{ fontSize: 12, padding: '4px 12px' }}
            >
              任务归档索引 (INDEX.md)
            </button>
          </div>

          {/* 常驻记忆占用：只做提示，不影响任何写入 */}
          {overview && memory.enabled && (
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 11, color: 'var(--text-dim)', marginBottom: 10 }}>
              <span style={{ color: overview.usage.globalChars > overview.usage.warnGlobal ? 'var(--err)' : undefined }}>
                全局规则 {overview.usage.globalChars} / 建议 {overview.usage.warnGlobal} 字
              </span>
              <span style={{ color: overview.usage.projectChars > overview.usage.warnProject ? 'var(--err)' : undefined }}>
                项目规则 {overview.usage.projectChars} / 建议 {overview.usage.warnProject} 字
              </span>
              <span style={{ color: overview.usage.userChars > overview.usage.warnUser ? 'var(--err)' : undefined }}>
                用户画像 {overview.usage.userChars} / 建议 {overview.usage.warnUser} 字
              </span>
              <span style={{ color: overview.usage.snapshotTruncated ? 'var(--err)' : undefined }}>
                启动快照 {overview.usage.snapshotChars} / {overview.usage.snapshotMax} 字
                （agy 全局层 {overview.usage.snapshotGlobalChars}）{overview.usage.snapshotTruncated ? '（已截断）' : ''}
              </span>
            </div>
          )}

          {/* 保存冲突：AI 在页面停留期间改过同一份规则 */}
          {conflict && (
            <div
              style={{
                background: 'var(--err-soft)',
                border: '1px solid var(--err)',
                borderRadius: 6,
                padding: '10px 12px',
                marginBottom: 12,
                fontSize: 12,
                color: 'var(--text)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12
              }}
            >
              <span>{conflict.scope === 'global' ? '全局' : '项目'}规则在你编辑期间被 AI 更新过。你的修改还保留在编辑框里，请选择如何处理。</span>
              <span style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                <button type="button" className="secondary" style={{ fontSize: 12, padding: '3px 10px' }} onClick={handleConflictReload}>
                  载入最新（放弃草稿）
                </button>
                <button type="button" className="primary" style={{ fontSize: 12, padding: '3px 10px' }} onClick={() => void handleConflictOverwrite()}>
                  用草稿覆盖
                </button>
              </span>
            </div>
          )}

          {/* 项目规则快速添加单条条目 */}
          {activeTab === 'project' && (
            <div
              style={{
                background: 'var(--bg)',
                border: '1px solid var(--border)',
                borderRadius: 6,
                padding: '12px',
                marginBottom: 12
              }}
            >
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6, color: 'var(--text)' }}>
                {iconSvg(<path d="M12 5v14M5 12h14" />)}
                快捷新增规则
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <select
                  value={newCategory}
                  onChange={(e) => setNewCategory(e.target.value)}
                  style={{
                    background: 'var(--bg-input)',
                    color: 'var(--text)',
                    border: '1px solid var(--border)',
                    borderRadius: 6,
                    padding: '4px 8px',
                    fontSize: 12,
                    flexShrink: 0
                  }}
                >
                  <option value="环境与构建">环境与构建</option>
                  <option value="架构与依赖">架构与依赖</option>
                  <option value="数据库与存储">数据库与存储</option>
                  <option value="跨平台与IPC">跨平台与IPC</option>
                  <option value="业务逻辑规则">业务逻辑规则</option>
                  <option value="其他经验">其他经验</option>
                </select>
                <input
                  type="text"
                  placeholder="格式：[场景或模块] 报错原因 -> **必须遵守的操作规则**"
                  value={newRule}
                  onChange={(e) => setNewRule(e.target.value)}
                  style={{
                    flex: 1,
                    background: 'var(--bg-input)',
                    color: 'var(--text)',
                    border: '1px solid var(--border)',
                    borderRadius: 6,
                    padding: '4px 8px',
                    fontSize: 12
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleAddRule()
                  }}
                />
                <button
                  type="button"
                  className="primary"
                  onClick={handleAddRule}
                  disabled={addingRule || !newRule.trim()}
                  style={{ fontSize: 12, padding: '4px 10px', flexShrink: 0 }}
                >
                  {addingRule ? '添加中…' : '添加'}
                </button>
              </div>
              {newRule.trim().length > (overview?.usage.ruleSoftMax ?? 100) && (
                <div style={{ fontSize: 11, color: 'var(--warn)', marginTop: 6 }}>
                  当前 {newRule.trim().length} 字，建议单条不超过 {overview?.usage.ruleSoftMax ?? 100} 字（不拦截保存）
                </div>
              )}
            </div>
          )}

          {/* 项目防错规则区 */}
          {activeTab === 'project' && (
            <div>
              {editingTab !== 'project' ? (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => setEditingTab('project')}
                      style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 4 }}
                      title="切换为文本编辑"
                    >
                      {iconSvg(
                        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                      )}
                      编辑
                    </button>
                  </div>
                  <div className="memory-md-preview">
                    {editingProjectPitfalls?.trim() ? (
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>
                        {editingProjectPitfalls}
                      </ReactMarkdown>
                    ) : (
                      <div style={{ color: 'var(--text-dim)', textAlign: 'center', padding: '32px 0' }}>
                        暂无项目防错规则，可使用上方快速新增，或点击右上角「编辑」录入
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        setEditingProjectPitfalls(overview?.projectPitfalls || '')
                        setEditingTab(null)
                      }}
                      style={{ fontSize: 12, padding: '2px 10px' }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="primary"
                      onClick={() => handleSavePitfalls('project')}
                      style={{ fontSize: 12, padding: '2px 10px', display: 'flex', alignItems: 'center', gap: 4 }}
                    >
                      {iconSvg(<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />)}
                      保存修改
                    </button>
                  </div>
                  <textarea
                    value={editingProjectPitfalls}
                    onChange={(e) => setEditingProjectPitfalls(e.target.value)}
                    rows={14}
                    style={{
                      width: '100%',
                      boxSizing: 'border-box',
                      fontFamily: 'var(--font-mono, monospace)',
                      fontSize: 12,
                      lineHeight: 1.6,
                      padding: '8px 12px',
                      background: 'var(--bg-input)',
                      color: 'var(--text)',
                      border: '1px solid var(--border)',
                      borderRadius: 6,
                      resize: 'vertical'
                    }}
                  />
                </div>
              )}
            </div>
          )}

          {/* 全局防错规则区 */}
          {activeTab === 'global' && (
            <div>
              {editingTab !== 'global' ? (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => setEditingTab('global')}
                      style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 4 }}
                      title="切换为文本编辑"
                    >
                      {iconSvg(
                        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                      )}
                      编辑
                    </button>
                  </div>
                  <div className="memory-md-preview">
                    {editingGlobalPitfalls?.trim() ? (
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>
                        {editingGlobalPitfalls}
                      </ReactMarkdown>
                    ) : (
                      <div style={{ color: 'var(--text-dim)', textAlign: 'center', padding: '32px 0' }}>
                        暂无全局通用规则，点击右上角「编辑」录入
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        setEditingGlobalPitfalls(overview?.globalPitfalls || '')
                        setEditingTab(null)
                      }}
                      style={{ fontSize: 12, padding: '2px 10px' }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="primary"
                      onClick={() => handleSavePitfalls('global')}
                      style={{ fontSize: 12, padding: '2px 10px', display: 'flex', alignItems: 'center', gap: 4 }}
                    >
                      {iconSvg(<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />)}
                      保存全局修改
                    </button>
                  </div>
                  <textarea
                    value={editingGlobalPitfalls}
                    onChange={(e) => setEditingGlobalPitfalls(e.target.value)}
                    rows={14}
                    style={{
                      width: '100%',
                      boxSizing: 'border-box',
                      fontFamily: 'var(--font-mono, monospace)',
                      fontSize: 12,
                      lineHeight: 1.6,
                      padding: '8px 12px',
                      background: 'var(--bg-input)',
                      color: 'var(--text)',
                      border: '1px solid var(--border)',
                      borderRadius: 6,
                      resize: 'vertical'
                    }}
                  />
                </div>
              )}
            </div>
          )}

          {/* 用户画像 */}
          {activeTab === 'user' && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                {editingTab !== 'user' ? (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => setEditingTab('user')}
                    style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 4 }}
                    title="切换为文本编辑"
                  >
                    {iconSvg(<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />)}
                    编辑
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        setEditingUserProfile(overview?.userProfile || '')
                        setEditingTab(null)
                      }}
                      style={{ fontSize: 12, padding: '3px 10px' }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="primary"
                      onClick={() => void handleSaveUserProfile()}
                      style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 4 }}
                    >
                      {iconSvg(<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />)}
                      保存画像
                    </button>
                  </>
                )}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-dim)', marginBottom: 8 }}>
                只记录跨项目稳定的偏好（语言、技术栈、协作禁忌）。AI 只能提交候选，不能直接改这里。
              </div>
              {editingTab !== 'user' ? (
                <div className="memory-md-preview">
                  {overview?.userProfile?.trim() ? (
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{overview.userProfile}</ReactMarkdown>
                  ) : (
                    <div style={{ color: 'var(--text-dim)', textAlign: 'center', padding: '32px 0' }}>
                      暂无用户画像，可在「待确认候选」里采纳，或点右上角「编辑」手动录入
                    </div>
                  )}
                </div>
              ) : (
                <textarea
                  value={editingUserProfile}
                  onChange={(e) => setEditingUserProfile(e.target.value)}
                  rows={14}
                  style={{
                    width: '100%',
                    background: 'var(--bg-input)',
                    color: 'var(--text)',
                    border: '1px solid var(--border)',
                    borderRadius: 6,
                    padding: '10px 12px',
                    fontSize: 12,
                    fontFamily: 'var(--font-mono, monospace)',
                    lineHeight: 1.7,
                    resize: 'vertical'
                  }}
                />
              )}
            </div>
          )}

          {/* 待确认候选 */}
          {activeTab === 'candidates' && (
            <div>
              {pendingCandidateCount === 0 ? (
                <div
                  style={{
                    padding: '24px 16px',
                    textAlign: 'center',
                    background: 'var(--bg)',
                    border: '1px dashed var(--border)',
                    borderRadius: 6,
                    color: 'var(--text-dim)',
                    fontSize: 12
                  }}
                >
                  没有待确认的候选。AI 总结时发现的用户偏好与可复用流程会先出现在这里。
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 420, overflowY: 'auto', paddingRight: 4 }}>
                  {overview?.candidates
                    .filter((item) => item.status === 'pending')
                    .map((item) => (
                      <div
                        key={item.id}
                        style={{
                          background: 'var(--bg)',
                          border: '1px solid var(--border)',
                          borderRadius: 6,
                          padding: '10px 14px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--text-dim)' }}>
                          <span
                            style={{
                              padding: '1px 6px',
                              borderRadius: 4,
                              border: '1px solid var(--border)',
                              color: item.kind === 'user-profile' ? 'var(--accent)' : 'var(--text)'
                            }}
                          >
                            {item.kind === 'user-profile' ? '用户画像' : item.kind === 'pitfall' ? '防错规则' : '可复用流程'}
                          </span>
                          {item.category && <span>{item.category}</span>}
                          {item.name && <span style={{ fontFamily: 'var(--font-mono, monospace)' }}>/{item.name}</span>}
                          <span>{item.scope === 'global' ? '全局' : '本项目'}</span>
                          <span style={{ marginLeft: 'auto' }}>{new Date(item.createdAt).toLocaleString()}</span>
                        </div>
                        <div style={{ fontSize: 13, color: 'var(--text)', whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>{item.content}</div>
                        {item.evidence && <div style={{ fontSize: 11, color: 'var(--text-dim)' }}>依据：{item.evidence}</div>}
                        {item.sourceSessionId && (
                          <div style={{ fontSize: 11, color: 'var(--text-dim)' }}>来源会话：{item.sourceSessionId}</div>
                        )}
                        <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                          <button
                            type="button"
                            className="primary"
                            onClick={() => void handleResolveCandidate(item.id, 'accept')}
                            style={{ fontSize: 12, padding: '3px 10px' }}
                          >
                            采纳
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => void handleResolveCandidate(item.id, 'reject')}
                            style={{ fontSize: 12, padding: '3px 10px' }}
                          >
                            忽略
                          </button>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}

          {/* 任务归档索引表 */}
          {activeTab === 'tasks' && (
            <div>
              {/* 检索测试：验证索引命中质量，也能看出是否退化成扫描 */}
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="检索测试：输入关键词（至少 2 字）"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleSearchTest()
                  }}
                  style={{
                    flex: 1,
                    minWidth: 200,
                    background: 'var(--bg-input)',
                    color: 'var(--text)',
                    border: '1px solid var(--border)',
                    borderRadius: 6,
                    padding: '4px 8px',
                    fontSize: 12
                  }}
                />
                <button
                  type="button"
                  className="primary"
                  disabled={searchBusy || !searchQuery.trim()}
                  onClick={() => void handleSearchTest()}
                  style={{ fontSize: 12, padding: '4px 10px' }}
                >
                  {searchBusy ? '检索中…' : '检索'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={searchBusy}
                  onClick={() => void handleRebuildIndex()}
                  style={{ fontSize: 12, padding: '4px 10px' }}
                  title="清掉当前项目与全局索引后重建，不影响其它项目"
                >
                  重建索引
                </button>
                {indexStatus && (
                  <span style={{ fontSize: 11, color: indexStatus.ok ? 'var(--text-dim)' : 'var(--err)' }}>
                    {indexStatus.ok
                      ? `索引 ${indexStatus.docs} 条 / ${indexStatus.files} 个文件${searchEngine ? ` · 引擎 ${searchEngine}` : ''}`
                      : '索引不可用，检索自动退回扫描'}
                  </span>
                )}
              </div>
              {searchHits.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12, maxHeight: 220, overflowY: 'auto' }}>
                  {searchHits.map((hit, index) => (
                    <div
                      key={`${hit.file}-${index}`}
                      style={{ background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px' }}
                    >
                      <div style={{ fontSize: 11, color: 'var(--text-dim)', marginBottom: 2 }}>
                        {hit.source}
                        {typeof hit.score === 'number' ? ` · ${hit.score.toFixed(2)}` : ''}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text)', whiteSpace: 'pre-wrap' }}>{hit.matchText}</div>
                    </div>
                  ))}
                </div>
              )}
              <div className="memory-md-preview">
                {overview?.tasksIndex?.trim() ? (
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>
                    {overview.tasksIndex}
                  </ReactMarkdown>
                ) : (
                  <div style={{ color: 'var(--text-dim)', textAlign: 'center', padding: '32px 0' }}>
                    暂无任务归档索引记录
                  </div>
                )}
              </div>
            </div>
          )}
        </Section>

        {/* 4. AI 总结弹窗 */}
        {summarizingSession && (
          <div
            className="picker-overlay"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !summarizingBusy) setSummarizingSession(null)
            }}
          >
            <div
              className="picker-panel"
              role="dialog"
              aria-modal="true"
              aria-label="AI 会话复盘与总结"
              style={{ maxWidth: 560 }}
            >
              <div className="picker-head">
                <h2>AI 会话复盘与总结</h2>
                <span className="hint">选择一个已安装的 CLI 对此会话进行提炼归档</span>
              </div>
              <div className="picker-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 6, padding: '10px 12px' }}>
                  <div style={{ fontWeight: 650, fontSize: 13, color: 'var(--text)', marginBottom: 4 }}>
                    {summarizingSession.title || summarizingSession.id}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-dim)', display: 'flex', gap: 12 }}>
                    <span>会话 ID: {summarizingSession.id}</span>
                    <span>开始: {new Date(summarizingSession.startedAt).toLocaleString()}</span>
                    {summarizingSession.endedAt && <span>结束: {new Date(summarizingSession.endedAt).toLocaleString()}</span>}
                  </div>
                </div>

                <section className="section" style={{ margin: 0, padding: '12px' }}>
                  <div className="section-head" style={{ marginBottom: 8, paddingBottom: 6 }}>
                    <h2>选择执行总结的 CLI</h2>
                    <span className="hint">单选</span>
                  </div>
                  {cfg && cfg.cliConfigs.length > 0 ? (
                    <ProfileChoiceGrid
                      profiles={cfg.cliConfigs}
                      clis={clis}
                      selectedIds={summaryProfileId ? [summaryProfileId] : []}
                      onChange={(ids) => setSummaryProfileId(ids[0] ?? '')}
                    />
                  ) : (
                    <div className="empty">暂无可用 CLI 配置</div>
                  )}
                </section>

                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)', marginBottom: 4 }}>
                    补充复盘要求（可选）：
                  </div>
                  <textarea
                    rows={3}
                    placeholder="例如：重点关注用户指正的改动错误与反复强调的约束，若无踩坑点无需强行总结…"
                    value={summaryExtraRequirement}
                    onChange={(e) => setSummaryExtraRequirement(e.target.value)}
                    disabled={summarizingBusy}
                    style={{
                      width: '100%',
                      boxSizing: 'border-box',
                      background: 'var(--bg-input)',
                      color: 'var(--text)',
                      border: '1px solid var(--border)',
                      borderRadius: 6,
                      padding: '8px 10px',
                      fontSize: 12,
                      lineHeight: 1.5,
                      resize: 'none'
                    }}
                  />
                </div>
              </div>
              <div className="picker-foot">
                <span className="hint">启动后将自动跳转到工作台对应终端查看总结进度</span>
                <span className="spacer" />
                <button
                  type="button"
                  disabled={summarizingBusy}
                  onClick={() => setSummarizingSession(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={summarizingBusy || !summaryProfileId}
                  onClick={() => void handleStartSummarize()}
                >
                  {summarizingBusy ? '正在启动…' : '开始总结'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 5. 查看会话详情弹窗 */}
        {viewingDetailSession && (
          <TranscriptModal
            title={viewingDetailSession.title || viewingDetailSession.id}
            subtitle={`${viewingDetailSession.cli || '主终端'} · ${new Date(viewingDetailSession.startedAt).toLocaleString()}`}
            tabs={[{
              key: viewingDetailSession.id,
              label: viewingDetailSession.cli || '主终端',
              cli: (viewingDetailSession.cli as CliId) || 'codex',
              nativeSessionId: viewingDetailSession.nativeSessionId,
              cwd: selectedWorkDir
            }]}
            onClose={() => setViewingDetailSession(null)}
          />
        )}

        {/* 6. AI 批量复盘与一键总结弹窗 */}
        {batchSummarizingModalOpen && (
          <div
            className="picker-overlay"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !batchSummarizingBusy) setBatchSummarizingModalOpen(false)
            }}
          >
            <div
              className="picker-panel"
              role="dialog"
              aria-modal="true"
              aria-label="AI 批量复盘与一键总结"
              style={{ maxWidth: 580 }}
            >
              <div className="picker-head">
                <h2>AI 批量复盘与一键总结</h2>
                <span className="hint">按会话创建时间升序排列，由单一 AI 终端流水线式依序复盘沉淀</span>
              </div>
              <div className="picker-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {/* 待总结会话升序清单 */}
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>
                      待复盘会话清单（共 {overview?.pendingSessions?.length || 0} 个，按创建时间升序）：
                    </span>
                  </div>
                  <div
                    style={{
                      maxHeight: 160,
                      overflowY: 'auto',
                      border: '1px solid var(--border)',
                      borderRadius: 6,
                      background: 'var(--bg)',
                      padding: '6px 8px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6
                    }}
                  >
                    {[...(overview?.pendingSessions || [])]
                      .sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime())
                      .map((sess, idx) => (
                        <div
                          key={sess.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '6px 10px',
                            background: 'var(--bg-input)',
                            border: '1px solid var(--border)',
                            borderRadius: 4,
                            gap: 12
                          }}
                        >
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {idx + 1}. {sess.title || sess.id}
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 2 }}>
                              ID: {sess.id}
                            </div>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                            <div style={{ fontSize: 11, color: 'var(--text-dim)', textAlign: 'right' }}>
                              {new Date(sess.startedAt).toLocaleString()}
                            </div>
                            <button
                              type="button"
                              className="secondary"
                              onClick={() => setViewingDetailSession(sess)}
                              style={{ fontSize: 11, padding: '2px 6px', display: 'flex', alignItems: 'center', gap: 3 }}
                              title="查看对话详情"
                            >
                              {iconSvg(
                                <>
                                  <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                                  <circle cx="12" cy="12" r="3" />
                                </>
                              )}
                              详情
                            </button>
                          </div>
                        </div>
                      ))}
                  </div>
                </div>

                <section className="section" style={{ margin: 0, padding: '12px' }}>
                  <div className="section-head" style={{ marginBottom: 8, paddingBottom: 6 }}>
                    <h2>选择执行总结的 CLI</h2>
                    <span className="hint">单选</span>
                  </div>
                  {cfg && cfg.cliConfigs.length > 0 ? (
                    <ProfileChoiceGrid
                      profiles={cfg.cliConfigs}
                      clis={clis}
                      selectedIds={batchSummaryProfileId ? [batchSummaryProfileId] : []}
                      onChange={(ids) => setBatchSummaryProfileId(ids[0] ?? '')}
                    />
                  ) : (
                    <div className="empty">暂无可用 CLI 配置</div>
                  )}
                </section>

                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)', marginBottom: 4 }}>
                    补充复盘要求（可选）：
                  </div>
                  <textarea
                    rows={3}
                    placeholder="例如：重点关注改错与反复强调的约束；对常规顺利会话无需强行总结踩坑…"
                    value={batchSummaryExtraRequirement}
                    onChange={(e) => setBatchSummaryExtraRequirement(e.target.value)}
                    disabled={batchSummarizingBusy}
                    style={{
                      width: '100%',
                      boxSizing: 'border-box',
                      background: 'var(--bg-input)',
                      color: 'var(--text)',
                      border: '1px solid var(--border)',
                      borderRadius: 6,
                      padding: '8px 10px',
                      fontSize: 12,
                      lineHeight: 1.5,
                      resize: 'none'
                    }}
                  />
                </div>
              </div>
              <div className="picker-foot">
                <span className="hint">启动后将前往工作台终端查看复盘进度</span>
                <span className="spacer" />
                <button
                  type="button"
                  disabled={batchSummarizingBusy}
                  onClick={() => setBatchSummarizingModalOpen(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={batchSummarizingBusy || !batchSummaryProfileId}
                  onClick={() => void handleStartBatchSummarize()}
                >
                  {batchSummarizingBusy ? '正在启动…' : '开始一键总结'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </AppShell>
  )
}

