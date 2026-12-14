import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  MemoryEntry,
  MemoryEntryKind,
  MemoryOptimizeTarget,
  MemoryScope,
  SessionMemoryRecord
} from '@shared/types'
import { RULE_ADVICE_MAX } from '@shared/memoryLimits'

/** 规范 SVG 线性图标生成器，保持整体视觉高度统一 */
export const iconSvg = (d: JSX.Element): JSX.Element => (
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

/** 防错规则与用户画像的分类建议：与迁移出的历史分类保持同一口径 */
export const PITFALL_CATEGORY_SUGGESTIONS = [
  '环境与构建',
  '架构与依赖',
  '数据库与存储',
  '跨平台与IPC',
  '业务逻辑规则',
  '其他经验'
]
export const USER_CATEGORY_SUGGESTIONS = ['沟通与语言', '技术栈与环境', '代码与协作偏好', '明确禁止/反感']

/** CLI 精简可选目标：项目规则 + 任务归档（用户画像必须逐条确认，不参与整组精简） */
export const OPTIMIZE_TARGETS: { key: string; label: string; target: MemoryOptimizeTarget }[] = [
  { key: 'project-pitfall', label: '项目防错规则', target: { target: 'entries', scope: 'project', kind: 'pitfall' } },
  { key: 'tasks', label: '任务归档', target: { target: 'tasks' } }
]

/** 精简目标的中文名：待确认列表与对比弹窗共用一份口径 */
export function formatOptimizeTargetLabel(target: MemoryOptimizeTarget): string {
  if (target.target === 'tasks') return '任务归档'
  return '项目防错规则'
}

/** 精简对比的状态口径：条目与任务归档共用 */
export type MemoryDiffStatus = 'kept' | 'unchanged' | 'updated' | 'added' | 'removed'

/** 状态展示名 */
export const DIFF_STATUS_LABEL: Record<MemoryDiffStatus, string> = {
  kept: '保留',
  unchanged: '未变',
  updated: '修改',
  added: '新增',
  removed: '删除'
}

/** 状态配色：保留/未变用弱化色，修改用强调色，新增/删除沿用成功/失败色 */
export function diffStatusColor(status: MemoryDiffStatus): string {
  if (status === 'added') return 'var(--ok)'
  if (status === 'removed') return 'var(--err)'
  if (status === 'updated') return 'var(--accent)'
  return 'var(--text-dim)'
}

/** 文件大小展示：任务归档对比里只用于粗略判断内容量 */
export function formatBytes(size?: number): string {
  if (size === undefined || !Number.isFinite(size)) return '—'
  if (size < 1024) return `${size} B`
  return `${(size / 1024).toFixed(1)} KB`
}

/** 格式化日期为 zh-CN 本地化字符串；缺失或异常日期返回 null 保证不抛错 */
export function formatEntryDateText(dateStr?: string): string | null {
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
export function buildEntryMetaText(entry: MemoryEntry): string {
  const parts: string[] = [`使用 ${entry.usedCount ?? 0} 次`]
  const lastUsed = formatEntryDateText(entry.lastUsedAt)
  if (lastUsed) {
    parts.push(`最近 ${lastUsed}`)
  }
  const created = formatEntryDateText(entry.createdAt)
  if (created) {
    parts.push(`添加 ${created}`)
  }
  const updated = formatEntryDateText(entry.updatedAt)
  if (updated) {
    parts.push(`更新 ${updated}`)
  }
  parts.push(formatEntryAge(entry.createdAt))
  return parts.join(' · ')
}

/** 时间筛选档位：只影响「防错规则与任务归档」栏的展示，不写回存储 */
export type MemoryTimeFilter = 'all' | 'today' | 'yesterday' | 'week'

/** 栏内筛选按钮：默认「全部」不设时间条件 */
export const TIME_FILTER_OPTIONS: { value: MemoryTimeFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'today', label: '今天改动' },
  { value: 'yesterday', label: '昨天改动' },
  { value: 'week', label: '一周内改动' }
]

/** 本地日历日 key：yyyy-mm-dd，用本地时区字段拼出，避免 ISO/UTC 切片造成跨日偏差 */
export function localDayKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 把 ISO 时间戳或 yyyy-mm-dd 日期统一成本地日历日 key；缺失或异常返回空串 */
export function toLocalDayKey(raw?: string): string {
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
export function getDayRange(filter: MemoryTimeFilter, today: string): { start: string; end: string } | null {
  if (filter === 'all') return null
  if (filter === 'today') return { start: today, end: today }
  if (filter === 'yesterday') {
    const yesterday = shiftDayKey(today, -1)
    return { start: yesterday, end: yesterday }
  }
  return { start: shiftDayKey(today, -6), end: today }
}

/** 判断某个日历日是否落在区间内；「全部」直接放行，缺失时间按今天算（与「今天添加」兜底一致） */
export function matchDay(dayKey: string, range: { start: string; end: string } | null, today: string): boolean {
  if (!range) return true
  const key = dayKey || today
  return key >= range.start && key <= range.end
}

/**
 * 清理任务归档索引表：AI 复盘写入的行之间常夹空行，Markdown 会把表格截断成普通段落。
 * 表头、分隔行与所有以 | 开头的行合并成连续表格块；表格结束处的空行原样保留。
 */
export function normalizeTasksIndexTable(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let tableOpen = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed.startsWith('|')) {
      out.push(line.replace(/\s+$/, ''))
      tableOpen = true
      continue
    }
    if (trimmed === '' && tableOpen) {
      // 只有后续紧跟表格行时才吞掉空行，表格彻底结束的位置保留分隔
      let next = i + 1
      while (next < lines.length && lines[next].trim() === '') next++
      if (next < lines.length && lines[next].trim().startsWith('|')) continue
      tableOpen = false
    } else if (trimmed !== '') {
      tableOpen = false
    }
    out.push(line)
  }
  return out.join('\n')
}

/**
 * 按 INDEX.md 表格的「日期」列逐行过滤任务归档。
 * 表头与分隔行必须保留，否则 Markdown 表格会散架；无日期的数据行无法证明落在区间内，筛选时排除。
 */
export function filterTasksIndexByDay(
  text: string,
  range: { start: string; end: string } | null,
  today: string
): { text: string; kept: number; total: number; filtered: boolean } {
  const normalized = normalizeTasksIndexTable(text)
  if (!range) return { text: normalized, kept: 0, total: 0, filtered: false }
  let kept = 0
  let total = 0
  const lines = normalized.split('\n').filter((line) => {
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
export function compareMemoryEntries(a: MemoryEntry, b: MemoryEntry): number {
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
      className="mem-input"
      value={value}
      spellCheck={false}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(value.trim() || null)
        else if (e.key === 'Escape') finish(null)
      }}
      style={{ flex: 1, minWidth: 160, maxWidth: 420, fontSize: 13, borderColor: 'var(--accent)' }}
    />
  )
}

/** 会话标题：平时显示标题与改名按钮，编辑态替换为输入框 */
export function SessionTitle({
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
      <span className="mem-row-title">{session.title || session.id}</span>
      <button
        type="button"
        className="mem-link-btn"
        onClick={onStartRename}
        title="给会话改名（同步更新长期记忆里的标题）"
        aria-label="给会话改名"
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
export function MemorySwitch({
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

/** 条目列表：按分组展示 SQLite 条目，点击整行选中详情；行内编辑；删除需要二次确认 */
export function MemoryEntryList({
  entries,
  busy,
  selectedId,
  onSelect,
  onEdit,
  onDelete,
  emptyText = '暂无条目'
}: {
  entries: MemoryEntry[]
  busy: boolean
  selectedId?: string | null
  onSelect?: (entry: MemoryEntry) => void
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
    return <div className="mem-empty">{emptyText}</div>
  }

  return (
    <div className="mem-list-scroll">
      {sortedGroups.map(([category, list]) => (
        <div key={category} className="mem-group">
          <div className="mem-group-head">
            <span className="mem-group-title">{category}</span>
            <span className="mem-group-count">{list.length} 条</span>
          </div>
          <div className="mem-list">
            {list.map((entry) => {
              const confirming = confirmId === entry.id
              return (
                <div
                  key={entry.id}
                  className={`mem-row${selectedId === entry.id ? ' on' : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelect?.(entry)}
                  onKeyDown={(e) => {
                    // 行级键盘只在事件直接落在本行时处理，避免抢走内部按钮的空格/回车
                    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault()
                      onSelect?.(entry)
                    }
                  }}
                >
                  <span className={`mem-icon-box${entry.kind === 'user' ? ' neutral' : ''}`}>
                    {entry.kind === 'user'
                      ? iconSvg(
                          <>
                            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                            <circle cx="12" cy="7" r="4" />
                          </>
                        )
                      : iconSvg(<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />)}
                  </span>
                  <div className="mem-row-main">
                    <div className="mem-row-title">{entry.content}</div>
                    <div className="mem-row-sub">
                      {entry.kind === 'user' ? '用户偏好' : '防错规则'} · {buildEntryMetaText(entry)}
                    </div>
                  </div>
                  <span className={`mem-tag ${entry.kind === 'user' ? 'info' : 'brand'}`}>
                    {entry.kind === 'user' ? '用户偏好' : '防错规则'}
                  </span>
                  <div className="mem-row-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="mem-link-btn"
                      disabled={busy}
                      onClick={() => onEdit(entry)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className={`mem-link-btn${confirming ? ' danger' : ''}`}
                      disabled={busy}
                      onClick={() => {
                        if (!confirming) {
                          setConfirmId(entry.id)
                          return
                        }
                        void onDelete(entry).then(() => setConfirmId(null))
                      }}
                      title={confirming ? '再次点击确认删除，使用记录一并清除' : '删除这条记忆'}
                    >
                      {confirming ? '确认删除' : '删除'}
                    </button>
                  </div>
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
export function EntryEditorModal({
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
      className="picker-overlay mem-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose()
      }}
    >
      <div className="picker-panel" role="dialog" aria-modal="true" aria-label="编辑记忆条目" style={{ maxWidth: 540 }}>
        <div className="picker-head">
          <h2>{editor.id ? '编辑条目' : '新增条目'}</h2>
          <span className="hint">
            {editor.kind === 'user' ? '用户画像' : '项目防错规则'}
          </span>
        </div>
        <div className="picker-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <label style={{ fontSize: 12, color: 'var(--text-dim)' }}>
            分组
            <input
              className="mem-input"
              list={`memory-entry-categories-${editor.kind}`}
              value={editor.category}
              onChange={(e) => onChange({ category: e.target.value })}
              placeholder="选择或输入分组名"
              style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 4, fontSize: 13 }}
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
              className="mem-textarea"
              value={editor.content}
              rows={5}
              onChange={(e) => onChange({ content: e.target.value })}
              placeholder={`一句话结论：触发场景 -> 必须遵守的做法（只记会复现的坑，不记一次性功能实现；不超过 ${RULE_ADVICE_MAX} 字，不要写 [标签] 前缀）`}
              style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 4, fontSize: 13, lineHeight: 1.6 }}
            />
          </label>
        </div>
        <div className="picker-foot">
          <span className="hint">保存后立即写入 SQLite，PITFALLS.md / USER.md 自动同步为导出镜像</span>
          <span className="spacer" />
          <button type="button" className="mem-btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="button" className="mem-btn primary" disabled={busy || !editor.content.trim()} onClick={onSave}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}
