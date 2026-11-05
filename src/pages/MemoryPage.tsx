import { useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type {
  CliId,
  MemoryConfig,
  MemoryEntry,
  MemoryEntryKind,
  MemoryFeedbackConfig,
  MemoryIndexStatus,
  MemoryOptimizeTarget,
  MemoryOverview,
  MemoryScope,
  MemorySearchHit,
  SessionMemoryRecord,
  SessionMemoryStatus
} from '@shared/types'
import { RULE_ADVICE_MAX } from '@shared/memoryLimits'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { Section } from '../components/SettingsSections'
import { refreshDirPendingMemoryCount, refreshGlobalPendingMemoryCount, refreshPendingCandidateCount, saveConfig, useSettings } from '../store'
import { toast, toastOk, toastFail } from '../components/ToastHost'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { ProfileChoiceGrid } from '../components/ProfileChoiceGrid'
import { TranscriptModal } from '../components/TranscriptModal'
import { FlowRunner } from '../components/flow/FlowRunner'
import { SelectCombo } from '../components/SelectCombo'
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

/** 记忆页统一样式的开关；禁用以外的展示与交互和总开关保持一致 */
function MemorySwitch({
  checked,
  onChange,
  disabled
}: {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
}): JSX.Element {
  return (
    <label
      className="switch"
      style={{ position: 'relative', display: 'inline-block', width: 44, height: 24, flexShrink: 0, opacity: disabled ? 0.5 : 1 }}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        style={{ opacity: 0, width: 0, height: 0 }}
      />
      <span
        style={{
          position: 'absolute',
          cursor: disabled ? 'not-allowed' : 'pointer',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: checked ? 'var(--accent)' : 'var(--border)',
          borderRadius: 24,
          transition: '0.2s'
        }}
      >
        <span
          style={{
            position: 'absolute',
            height: 18,
            width: 18,
            left: checked ? 22 : 3,
            bottom: 3,
            background: '#fff',
            borderRadius: '50%',
            transition: '0.2s'
          }}
        />
      </span>
    </label>
  )
}

/** 防错规则与用户画像的分类建议：与迁移出的历史分类保持同一口径 */
const PITFALL_CATEGORY_SUGGESTIONS = [
  '环境与构建',
  '架构与依赖',
  '数据库与存储',
  '跨平台与IPC',
  '业务逻辑规则',
  '其他经验'
]
const USER_CATEGORY_SUGGESTIONS = ['沟通与语言', '技术栈与环境', '代码与协作偏好', '明确禁止/反感']

/** CLI 精简可选目标：规则两个 tab + 任务归档（用户画像必须逐条确认，不参与整组精简） */
const OPTIMIZE_TARGETS: { key: string; label: string; target: MemoryOptimizeTarget }[] = [
  { key: 'project-pitfall', label: '项目防错规则', target: { target: 'entries', scope: 'project', kind: 'pitfall' } },
  { key: 'global-pitfall', label: '全局通用规则', target: { target: 'entries', scope: 'global', kind: 'pitfall' } },
  { key: 'tasks', label: '任务归档', target: { target: 'tasks' } }
]

/** 格式化日期为 zh-CN 本地化字符串；缺失或异常日期返回 null 保证不抛错 */
function formatEntryDate(dateStr?: string): string | null {
  if (!dateStr) return null
  const d = new Date(dateStr)
  if (Number.isNaN(d.getTime())) return null
  return d.toLocaleDateString('zh-CN')
}

/** 计算条目已存在天数；当天创建或异常按 0 天兜底显示「今天添加」，其余显示「已存在 N 天」 */
function formatEntryAge(createdAt?: string): string {
  if (!createdAt) return '今天添加'
  const time = new Date(createdAt).getTime()
  if (Number.isNaN(time)) return '今天添加'
  const days = Math.floor((Date.now() - time) / 86400000)
  if (days <= 0) return '今天添加'
  return `已存在 ${days} 天`
}

/** 组装条目副信息行文案：使用 N 次 · 最近 YYYY/M/D · 添加 YYYY/M/D · 更新 YYYY/M/D · 已存在 N 天 */
function buildEntryMetaText(entry: MemoryEntry): string {
  const parts: string[] = [`使用 ${entry.usedCount ?? 0} 次`]
  const lastUsed = formatEntryDate(entry.lastUsedAt)
  if (lastUsed) {
    parts.push(`最近 ${lastUsed}`)
  }
  const created = formatEntryDate(entry.createdAt)
  if (created) {
    parts.push(`添加 ${created}`)
  }
  const updated = formatEntryDate(entry.updatedAt)
  if (updated) {
    parts.push(`更新 ${updated}`)
  }
  parts.push(formatEntryAge(entry.createdAt))
  return parts.join(' · ')
}

/** 时间筛选档位：只影响「防错规则与任务归档」栏的展示，不写回存储 */
type MemoryTimeFilter = 'all' | 'today' | 'yesterday' | 'week'

/** 栏内筛选按钮：默认「全部」不设时间条件 */
const TIME_FILTER_OPTIONS: { value: MemoryTimeFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'today', label: '今天改动' },
  { value: 'yesterday', label: '昨天改动' },
  { value: 'week', label: '一周内改动' }
]

/** 本地日历日 key：yyyy-mm-dd，用本地时区字段拼出，避免 ISO/UTC 切片造成跨日偏差 */
function localDayKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 把 ISO 时间戳或 yyyy-mm-dd 日期统一成本地日历日 key；缺失或异常返回空串 */
function toLocalDayKey(raw?: string): string {
  if (!raw) return ''
  const trimmed = raw.trim()
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
  if (dateOnly) return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`
  const time = new Date(trimmed).getTime()
  if (Number.isNaN(time)) return ''
  return localDayKey(new Date(time))
}

/** 在本地日历上把 dayKey 平移 delta 天：交给 Date 处理跨月、跨年与闰年 */
function shiftDayKey(dayKey: string, delta: number): string {
  const [y, m, d] = dayKey.split('-').map(Number)
  return localDayKey(new Date(y, m - 1, d + delta))
}

/** 筛选区间 [start, end]（含端点，均为本地日历日 key）；「全部」返回 null；today 由调用方统一传入，避免两次取时差 */
function getDayRange(filter: MemoryTimeFilter, today: string): { start: string; end: string } | null {
  if (filter === 'all') return null
  if (filter === 'today') return { start: today, end: today }
  if (filter === 'yesterday') {
    const yesterday = shiftDayKey(today, -1)
    return { start: yesterday, end: yesterday }
  }
  return { start: shiftDayKey(today, -6), end: today }
}

/** 判断某个日历日是否落在区间内；「全部」直接放行，缺失时间按今天算（与「今天添加」兜底一致） */
function matchDay(dayKey: string, range: { start: string; end: string } | null, today: string): boolean {
  if (!range) return true
  const key = dayKey || today
  return key >= range.start && key <= range.end
}

/**
 * 按 INDEX.md 表格的「日期」列逐行过滤任务归档。
 * 表头与分隔行必须保留，否则 Markdown 表格会散架；无日期的数据行无法证明落在区间内，筛选时排除。
 */
function filterTasksIndexByDay(
  text: string,
  range: { start: string; end: string } | null,
  today: string
): { text: string; kept: number; total: number; filtered: boolean } {
  if (!range) return { text, kept: 0, total: 0, filtered: false }
  let kept = 0
  let total = 0
  const lines = text.split('\n').filter((line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) return true
    const first = trimmed.split('|')[1]?.trim() ?? ''
    if (first === '日期' || /^:?-{3,}:?$/.test(first)) return true
    total += 1
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(first)
    if (match && matchDay(match[1], range, today)) {
      kept += 1
      return true
    }
    return false
  })
  return { text: lines.join('\n'), kept, total, filtered: true }
}

/** 单条记忆条目排序：usedCount 降序 -> updatedAt 降序（缺失按 createdAt）-> content 升序稳定排序 */
function compareMemoryEntries(a: MemoryEntry, b: MemoryEntry): number {
  const countA = a.usedCount ?? 0
  const countB = b.usedCount ?? 0
  if (countB !== countA) {
    return countB - countA
  }
  const getTime = (entry: MemoryEntry): number => {
    const raw = entry.updatedAt || entry.createdAt
    if (!raw) return 0
    const t = new Date(raw).getTime()
    return Number.isNaN(t) ? 0 : t
  }
  const timeA = getTime(a)
  const timeB = getTime(b)
  if (timeB !== timeA) {
    return timeB - timeA
  }
  return (a.content || '').localeCompare(b.content || '')
}

/** 条目列表：按分组展示 SQLite 条目，行内编辑；删除需要二次确认 */
function MemoryEntryList({
  entries,
  busy,
  onEdit,
  onDelete,
  emptyText = '暂无条目'
}: {
  entries: MemoryEntry[]
  busy: boolean
  onEdit: (entry: MemoryEntry) => void
  onDelete: (entry: MemoryEntry) => Promise<void>
  emptyText?: string
}): JSX.Element {
  const [confirmId, setConfirmId] = useState<string | null>(null)
  useEffect(() => {
    setConfirmId(null)
  }, [entries])

  const sortedGroups = useMemo(() => {
    if (entries.length === 0) return []
    const groups = new Map<string, MemoryEntry[]>()
    for (const entry of entries) {
      const list = groups.get(entry.category) ?? []
      list.push(entry)
      groups.set(entry.category, list)
    }
    for (const list of groups.values()) {
      list.sort(compareMemoryEntries)
    }
    return [...groups.entries()].sort(([categoryA, listA], [categoryB, listB]) => {
      const sumA = listA.reduce((sum, item) => sum + (item.usedCount ?? 0), 0)
      const sumB = listB.reduce((sum, item) => sum + (item.usedCount ?? 0), 0)
      if (sumB !== sumA) {
        return sumB - sumA
      }
      return categoryA.localeCompare(categoryB)
    })
  }, [entries])

  if (entries.length === 0) {
    return <div style={{ color: 'var(--text-dim)', textAlign: 'center', padding: '32px 0', fontSize: 12 }}>{emptyText}</div>
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxHeight: 'min(62vh, 560px)', overflowY: 'auto', paddingRight: 4 }}>
      {sortedGroups.map(([category, list]) => (
        <div key={category}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>{category}</span>
            <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>{list.length} 条</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {list.map((entry) => {
              const confirming = confirmId === entry.id
              return (
                <div
                  key={entry.id}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 8,
                    border: confirming ? '1px solid var(--err)' : '1px solid var(--border)',
                    borderRadius: 6,
                    padding: '7px 10px',
                    background: 'var(--bg)'
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--text)', whiteSpace: 'pre-wrap' }}>
                      {entry.content}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 2 }}>
                      {buildEntryMetaText(entry)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => onEdit(entry)}
                    style={{ fontSize: 12, padding: '2px 8px', flexShrink: 0 }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className={confirming ? 'primary' : 'secondary'}
                    disabled={busy}
                    onClick={() => {
                      if (!confirming) {
                        setConfirmId(entry.id)
                        return
                      }
                      void onDelete(entry).then(() => setConfirmId(null))
                    }}
                    style={{ fontSize: 12, padding: '2px 8px', flexShrink: 0 }}
                    title={confirming ? '再次点击确认删除，使用记录一并清除' : '删除这条记忆'}
                  >
                    {confirming ? '确认删除' : '删除'}
                  </button>
                </div>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}

/** 条目编辑弹窗：新增与编辑共用，保存时一次性提交给主进程 */
function EntryEditorModal({
  editor,
  busy,
  onChange,
  onSave,
  onClose
}: {
  editor: { scope: MemoryScope; kind: MemoryEntryKind; id?: string; category: string; content: string }
  busy: boolean
  onChange: (diff: Partial<typeof editor>) => void
  onSave: () => void
  onClose: () => void
}): JSX.Element {
  const suggestions = editor.kind === 'user' ? USER_CATEGORY_SUGGESTIONS : PITFALL_CATEGORY_SUGGESTIONS
  return (
    <div
      className="picker-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose()
      }}
    >
      <div className="picker-panel" role="dialog" aria-modal="true" aria-label="编辑记忆条目" style={{ maxWidth: 540 }}>
        <div className="picker-head">
          <h2>{editor.id ? '编辑条目' : '新增条目'}</h2>
          <span className="hint">
            {editor.kind === 'user' ? '用户画像' : editor.scope === 'global' ? '全局通用规则' : '项目防错规则'}
          </span>
        </div>
        <div className="picker-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <label style={{ fontSize: 12, color: 'var(--text-dim)' }}>
            分组
            <input
              list={`memory-entry-categories-${editor.kind}`}
              value={editor.category}
              onChange={(e) => onChange({ category: e.target.value })}
              placeholder="选择或输入分组名"
              style={{
                display: 'block',
                width: '100%',
                boxSizing: 'border-box',
                marginTop: 4,
                background: 'var(--bg-input)',
                color: 'var(--text)',
                border: '1px solid var(--border)',
                borderRadius: 6,
                padding: '5px 8px',
                fontSize: 13
              }}
            />
            <datalist id={`memory-entry-categories-${editor.kind}`}>
              {suggestions.map((item) => (
                <option key={item} value={item} />
              ))}
            </datalist>
          </label>
          <label style={{ fontSize: 12, color: 'var(--text-dim)' }}>
            正文
            <textarea
              value={editor.content}
              rows={5}
              onChange={(e) => onChange({ content: e.target.value })}
              placeholder={`一句话结论：触发场景 -> 必须遵守的做法（不超过 ${RULE_ADVICE_MAX} 字，不要写 [标签] 前缀）`}
              style={{
                display: 'block',
                width: '100%',
                boxSizing: 'border-box',
                marginTop: 4,
                background: 'var(--bg-input)',
                color: 'var(--text)',
                border: '1px solid var(--border)',
                borderRadius: 6,
                padding: '8px 10px',
                fontSize: 13,
                lineHeight: 1.6,
                resize: 'vertical'
              }}
            />
          </label>
        </div>
        <div className="picker-foot">
          <span className="hint">保存后立即写入 SQLite，PITFALLS.md / USER.md 自动同步为导出镜像</span>
          <span className="spacer" />
          <button type="button" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="button" className="primary" disabled={busy || !editor.content.trim()} onClick={onSave}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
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
  const [activeTab, setActiveTab] = useState<'project' | 'global' | 'user' | 'candidates' | 'tasks'>('project')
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
  /** 用户确认「精简可能删除过半」：勾选后主进程才签发大删授权 */
  const [optimizeAck, setOptimizeAck] = useState<boolean>(false)
  /** 页面保存时发现 AI 已改过文件：保留草稿，让用户选择载入最新还是覆盖 */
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
  /** 「防错规则与任务归档」栏的时间筛选：全部 5 个 tab 共用同一档位 */
  const [timeFilter, setTimeFilter] = useState<MemoryTimeFilter>('all')
  /** 正在行内改名的会话 id（三张列表共用） */
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null)
  const okTimer = useRef<number | undefined>(undefined)
  const reqSeqRef = useRef<number>(0)

  const memory: MemoryConfig = cfg?.memory ?? {
    enabled: false,
    globalDir: '',
    projectRootDir: '',
    feedback: { enabled: false }
  }
  const feedbackConfig: MemoryFeedbackConfig = memory.feedback ?? { enabled: false }
  /** 待确认候选数：标签上的徽标与列表共用同一口径 */
  const pendingCandidateCount = overview?.candidates.filter((item) => item.status === 'pending').length ?? 0

  /** 规则区当前 tab 对应的 SQLite 查询条件与数据 */
  const activeScope: MemoryScope = activeTab === 'global' || activeTab === 'user' ? 'global' : 'project'
  const activeKind: MemoryEntryKind = activeTab === 'user' ? 'user' : 'pitfall'
  const activeEntries =
    activeTab === 'project'
      ? overview?.projectEntries ?? []
      : activeTab === 'global'
        ? overview?.globalEntries ?? []
        : activeTab === 'user'
          ? overview?.userEntries ?? []
          : []

  /** 时间筛选派生数据：5 个 tab 共用同一区间，按本地日历日比较；用 useMemo 固定数组引用，避免每次重渲染重置子组件的删除确认态 */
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
    activeTab === 'project' ? '项目防错规则' : activeTab === 'global' ? '全局通用规则' : activeTab === 'user' ? '用户画像' : ''
  /** 精简弹窗当前目标的规模：条目按列表、任务按归档文件数 */
  const optimizeEntryCount =
    optimizeTarget.target === 'tasks'
      ? overview?.taskCount ?? 0
      : optimizeTarget.scope === 'global'
        ? overview?.globalEntries.length ?? 0
        : overview?.projectEntries.length ?? 0
  const optimizeTargetLabel =
    optimizeTarget.target === 'tasks'
      ? '任务归档'
      : optimizeTarget.scope === 'global'
        ? '全局通用规则'
        : '项目防错规则'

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

  useEffect(() => {
    if (selectedWorkDir) {
      void loadOverview(selectedWorkDir)
    }
  }, [selectedWorkDir])

  // 更新配置并持久化保存：必须等 saveConfig 真正落盘，
  // 否则紧接着的 sessionStart 可能读到尚未写入的 enabled=false，精简会话拿不到记忆协议。
  const patchMemory = async (diff: Partial<MemoryConfig>): Promise<void> => {
    if (!cfg) return
    const nextMemory = { ...memory, ...diff }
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
        (k) => k === 'globalDir' || k === 'enabled' || k === 'feedback'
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

      await window.clichilds.sessionStart({
        workDir: selectedWorkDir,
        profileId: summaryProfileId,
        initialPrompt: prompt,
        isMemorySummary: true
      })
      toastOk('已启动总结会话，正在前往工作台查看…')
      setSummarizingSession(null)
      setSummaryExtraRequirement('')
      void refreshGlobalPendingMemoryCount()
      onNav('run')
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

      await window.clichilds.sessionStart({
        workDir: selectedWorkDir,
        profileId: batchSummaryProfileId,
        initialPrompt: prompt,
        isMemorySummary: true
      })
      toastOk(`已启动一键批量总结（共 ${sessionsWithTranscript.length} 个会话），正在前往工作台查看…`)
      setBatchSummarizingModalOpen(false)
      setBatchSummaryExtraRequirement('')
      void refreshGlobalPendingMemoryCount()
      onNav('run')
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

  /** 重建索引：只清当前项目与全局，不影响其它项目 */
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

  /** 打开 CLI 精简弹窗：默认跟随当前 tab 的目标范围 */
  const handleOpenOptimize = (scope: MemoryScope, kind: 'pitfall'): void => {
    setOptimizeTarget({ target: 'entries', scope, kind })
    setOptimizeAck(false)
    setOptimizeOpen(true)
  }

  const handleOpenOptimizeTasks = (): void => {
    setOptimizeTarget({ target: 'tasks' })
    setOptimizeAck(false)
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
      await window.clichilds.sessionStart({
        workDir: selectedWorkDir,
        profileId: optimizeProfileId,
        memoryOptimize: optimizeTarget,
        isMemorySummary: true
      })
      toastOk(`已启动 CLI 精简（${optimizeTargetLabel}），正在前往工作台查看…`)
      setOptimizeOpen(false)
      onNav('run')
    } catch (err: unknown) {
      toastFail(`启动 CLI 精简失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setOptimizeBusy(false)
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
              <SelectCombo
                value={selectedWorkDir}
                onChange={(val) => {
                  // 换目录时关闭编辑器：避免把 A 项目的条目写到 B 项目
                  setEntryEditor(null)
                  setSelectedWorkDir(val)
                  // 不切换会话时，手动选择也要被记住
                  rememberMemoryWorkDir(val)
                }}
                style={{ minWidth: 260 }}
                options={sortWorkDirs(cfg?.workDirs || []).map((dir) => ({
                  value: dir,
                  label: dir
                }))}
              />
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

        {/* 3. AI 自主评价：会话结束时列出本轮真正用到的踩坑条目 */}
        <Section title="AI 自主评价">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 2px 10px 0', gap: 16 }}>
            <div>
              <div style={{ fontWeight: 600, fontSize: 14 }}>开启 AI 自主评价</div>
              <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 4, lineHeight: 1.6 }}>
                开启后主 CLI 启动时追加评价协议：任务交付前列出本轮实际参考或遵守过的踩坑条目，
                通过 Bridge 记录使用次数。使用次数用于「防错规则与任务归档」的 CLI 精简排序，不影响任务本身。
              </div>
            </div>
            <MemorySwitch
              checked={feedbackConfig.enabled}
              disabled={!memory.enabled}
              onChange={(next) => patchFeedback({ enabled: next })}
            />
          </div>
          {!memory.enabled && (
            <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 10 }}>
              长期记忆总开关已关闭，自主评价不会注入到 CLI；开启记忆后此开关才生效。
            </div>
          )}
        </Section>

        {/* 4. 记忆规则与任务索引查看/编辑 */}
        <Section
          title="防错规则与任务归档"
          action={
            (activeTab === 'project' || activeTab === 'global' || activeTab === 'user' || activeTab === 'tasks') && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {activeTab !== 'user' && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => (activeTab === 'tasks' ? handleOpenOptimizeTasks() : handleOpenOptimize(activeScope, 'pitfall'))}
                    disabled={activeTab === 'tasks' ? (overview?.taskCount ?? 0) === 0 : activeEntries.length === 0}
                    style={{ fontSize: 12, padding: '3px 10px', display: 'flex', alignItems: 'center', gap: 5 }}
                    title={
                      activeTab === 'tasks'
                        ? '选择 CLI 合并压缩任务归档并重建索引'
                        : `选择 CLI 按使用次数精简「${activeLabel}」`
                    }
                  >
                    {iconSvg(
                      <>
                        <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
                        <circle cx="12" cy="12" r="3" />
                      </>
                    )}
                    CLI 精简
                  </button>
                )}
              </div>
            )
          }
        >
          {/* Tab 切换 */}
          <div style={{ display: 'flex', gap: 6, borderBottom: '1px solid var(--border)', paddingBottom: 8, marginBottom: 12 }}>
            <button
              type="button"
              className={activeTab === 'project' ? 'primary' : 'secondary'}
              onClick={() => setActiveTab('project')}
              style={{ fontSize: 12, padding: '4px 12px' }}
            >
              项目防错规则
            </button>
            <button
              type="button"
              className={activeTab === 'global' ? 'primary' : 'secondary'}
              onClick={() => setActiveTab('global')}
              style={{ fontSize: 12, padding: '4px 12px' }}
            >
              全局通用规则
            </button>
            <button
              type="button"
              className={activeTab === 'user' ? 'primary' : 'secondary'}
              onClick={() => setActiveTab('user')}
              style={{ fontSize: 12, padding: '4px 12px' }}
            >
              用户画像
            </button>
            <button
              type="button"
              className={activeTab === 'candidates' ? 'primary' : 'secondary'}
              onClick={() => setActiveTab('candidates')}
              style={{ fontSize: 12, padding: '4px 12px', position: 'relative' }}
            >
              待确认候选
              {pendingCandidateCount > 0 ? ` (${pendingCandidateCount})` : ''}
              {pendingCandidateCount > 0 && <span className="memory-tab-dot" aria-hidden="true" />}
            </button>
            <button
              type="button"
              className={activeTab === 'tasks' ? 'primary' : 'secondary'}
              onClick={() => setActiveTab('tasks')}
              style={{ fontSize: 12, padding: '4px 12px' }}
            >
              任务归档索引
            </button>
          </div>

          {/* 时间筛选：作用于本栏全部 5 个 tab，默认「全部」不设条件 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
            <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>时间筛选</span>
            {TIME_FILTER_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                className={timeFilter === option.value ? 'primary' : 'secondary'}
                onClick={() => setTimeFilter(option.value)}
                style={{ fontSize: 12, padding: '4px 12px' }}
              >
                {option.label}
              </button>
            ))}
            {dayRange && (
              <span style={{ fontSize: 11, color: 'var(--text-dim)', marginLeft: 4 }}>
                {activeTab === 'tasks'
                  ? `任务归档 ${taskIndexView.kept}/${taskIndexView.total} 行`
                  : activeTab === 'candidates'
                    ? `候选 ${visibleCandidates.length} 条`
                    : `显示 ${visibleEntries.length}/${activeEntries.length} 条`}
              </span>
            )}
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

          {/* 库不可用时页面退回只读镜像：必须显式提示，避免用户以为条目只是「变少了」 */}
          {overview && !overview.storeReady && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                marginBottom: 10,
                padding: '8px 10px',
                border: '1px solid var(--err)',
                borderRadius: 6,
                fontSize: 11,
                lineHeight: 1.6,
                color: 'var(--text)',
                background: 'var(--bg)'
              }}
            >
              <span style={{ fontWeight: 600 }}>长期记忆库不可用（SQLite 未就绪）</span>
              <span style={{ color: 'var(--text-dim)' }}>
                当前展示的是旧 Markdown 镜像的只读副本；新增、编辑、删除与精简都会被拒绝。请重启应用，或检查记忆库文件权限与原生模块是否完整。
              </span>
            </div>
          )}

          {/* 规则列表：SQLite 条目按分组展示，新增、编辑、删除都走条目接口 */}
          {(activeTab === 'project' || activeTab === 'global' || activeTab === 'user') && (
            <div>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  marginBottom: 8,
                  flexWrap: 'wrap'
                }}
              >
                <div style={{ fontSize: 11, color: 'var(--text-dim)', lineHeight: 1.6 }}>
                  {activeTab === 'user'
                    ? '只记录跨项目稳定的偏好（语言、技术栈、协作禁忌）。AI 只能提交候选，不能直接改这里。'
                    : `共 ${activeEntries.length} 条${dayRange ? `，筛选后 ${visibleEntries.length} 条` : ''}；使用次数由 AI 自主评价与会话总结共同累计，用于 CLI 精简排序。`}
                </div>
                <button
                  type="button"
                  className="primary"
                  onClick={() => handleOpenEntryEditor(activeScope, activeKind)}
                  style={{ fontSize: 12, padding: '3px 10px', flexShrink: 0 }}
                >
                  + 新增条目
                </button>
              </div>
              <MemoryEntryList
                entries={visibleEntries}
                busy={entryBusy}
                onEdit={(entry) => handleOpenEntryEditor(activeScope, activeKind, entry)}
                onDelete={handleDeleteEntry}
                emptyText={dayRange ? '当前时间范围内没有条目' : undefined}
              />
            </div>
          )}

          {/* 待确认候选 */}
          {activeTab === 'candidates' && (
            <div>
              {visibleCandidates.length === 0 ? (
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
                  {dayRange && pendingCandidateCount > 0
                    ? '当前时间范围内没有待确认的候选。'
                    : '没有待确认的候选。AI 总结时发现的用户偏好与可复用流程会先出现在这里。'}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 420, overflowY: 'auto', paddingRight: 4 }}>
                  {visibleCandidates.map((item) => (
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
                {taskIndexView.filtered && taskIndexView.kept === 0 ? (
                  <div style={{ color: 'var(--text-dim)', textAlign: 'center', padding: '32px 0' }}>
                    {taskIndexView.total === 0 ? '暂无任务归档索引记录' : '当前时间范围内没有任务归档'}
                  </div>
                ) : taskIndexView.text.trim() ? (
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{taskIndexView.text}</ReactMarkdown>
                ) : (
                  <div style={{ color: 'var(--text-dim)', textAlign: 'center', padding: '32px 0' }}>
                    暂无任务归档索引记录
                  </div>
                )}
              </div>
            </div>
          )}
        </Section>

        {/* 5. AI 总结弹窗 */}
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

        {/* 6. 查看会话详情弹窗：编排任务直接回放运行画布，与历史会话详情保持一致 */}
        {viewingDetailSession && (
          viewingDetailSession.flowId && !detailShowTranscript ? (
            <div
              className="picker-overlay memory-flow-overlay"
              onMouseDown={(e) => {
                if (e.target === e.currentTarget) setViewingDetailSession(null)
              }}
            >
              <div className="memory-flow-panel" role="dialog" aria-modal="true" aria-label="编排运行详情">
                <FlowRunner
                  key={viewingDetailSession.id}
                  sessionId={viewingDetailSession.id}
                  sessions={[]}
                  archive={{
                    workDir: viewingDetailSession.workDir,
                    workspaceSessionId: viewingDetailSession.workspaceSessionId ?? viewingDetailSession.id
                  }}
                  onExit={() => setViewingDetailSession(null)}
                  onShowTranscript={() => setDetailShowTranscript(true)}
                />
              </div>
            </div>
          ) : (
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
              onClose={() => {
                setViewingDetailSession(null)
                setDetailShowTranscript(false)
              }}
            />
          )
        )}

        {/* 7. AI 批量复盘与一键总结弹窗 */}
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

        {/* 8. 条目编辑弹窗：新增与编辑共用 */}
        {entryEditor && (
          <EntryEditorModal
            editor={entryEditor}
            busy={entryBusy}
            onChange={(diff) => setEntryEditor((prev) => (prev ? { ...prev, ...diff } : prev))}
            onSave={() => void handleSaveEntry()}
            onClose={() => setEntryEditor(null)}
          />
        )}

        {/* 9. CLI 精简弹窗：选 CLI，按使用次数合并压缩条目 */}
        {optimizeOpen && (
          <div
            className="picker-overlay"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !optimizeBusy) setOptimizeOpen(false)
            }}
          >
            <div
              className="picker-panel"
              role="dialog"
              aria-modal="true"
              aria-label="CLI 精简长期记忆"
              style={{ maxWidth: 560 }}
            >
              <div className="picker-head">
                <h2>CLI 精简长期记忆</h2>
                <span className="hint">按使用次数合并、压缩条目，回写时直接覆盖</span>
              </div>
              <div className="picker-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)', marginBottom: 6 }}>精简目标</div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {OPTIMIZE_TARGETS.map((target) => {
                      const selected =
                        target.target.target === optimizeTarget.target &&
                        (target.target.target === 'tasks' ||
                          (optimizeTarget.target === 'entries' &&
                            target.target.scope === optimizeTarget.scope &&
                            target.target.kind === optimizeTarget.kind))
                      return (
                        <button
                          key={target.key}
                          type="button"
                          className={selected ? 'primary' : 'secondary'}
                          onClick={() => {
                            setOptimizeTarget(target.target)
                            setOptimizeAck(false)
                          }}
                          style={{ fontSize: 12, padding: '3px 10px' }}
                        >
                          {target.label}
                        </button>
                      )
                    })}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-dim)', marginTop: 6 }}>
                    {optimizeTarget.target === 'tasks'
                      ? `当前 ${optimizeEntryCount} 个任务归档。AI 会先列出摘要、合并重复归档，回写时直接覆盖 tasks/ 并重建 INDEX。`
                      : `当前 ${optimizeEntryCount} 条。AI 会先读取条目及使用次数，使用多的保留并压缩，使用为 0 且无独立价值的删除或合并。`}
                  </div>
                </div>

                <label
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 8,
                    fontSize: 12,
                    lineHeight: 1.6,
                    padding: '8px 10px',
                    border: '1px solid var(--border)',
                    borderRadius: 6,
                    color: 'var(--text-dim)'
                  }}
                >
                  <input
                    type="checkbox"
                    checked={optimizeAck}
                    onChange={(e) => setOptimizeAck(e.target.checked)}
                    style={{ marginTop: 2 }}
                  />
                  <span>
                    我了解精简可能删除超过一半的{optimizeTarget.target === 'tasks' ? '任务归档' : '条目'}。
                    回写会直接覆盖当前整组，未提交的旧条目会被删除。
                  </span>
                </label>

                <section className="section" style={{ margin: 0, padding: '12px' }}>
                  <div className="section-head" style={{ marginBottom: 8, paddingBottom: 6 }}>
                    <h2>选择执行精简的 CLI</h2>
                    <span className="hint">单选</span>
                  </div>
                  {cfg && cfg.cliConfigs.length > 0 ? (
                    <ProfileChoiceGrid
                      profiles={cfg.cliConfigs}
                      clis={clis}
                      selectedIds={optimizeProfileId ? [optimizeProfileId] : []}
                      onChange={(ids) => setOptimizeProfileId(ids[0] ?? '')}
                    />
                  ) : (
                    <div className="empty">暂无可用 CLI 配置</div>
                  )}
                </section>
              </div>
              <div className="picker-foot">
                <span className="hint">启动后前往工作台查看；精简完成后回到本页点「刷新」</span>
                <span className="spacer" />
                <button type="button" disabled={optimizeBusy} onClick={() => setOptimizeOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={optimizeBusy || !optimizeProfileId || optimizeEntryCount === 0 || !optimizeAck}
                  onClick={() => void handleStartOptimize()}
                >
                  {optimizeBusy ? '正在启动…' : '开始精简'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </AppShell>
  )
}

