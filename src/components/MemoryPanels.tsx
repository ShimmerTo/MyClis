import { useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type {
  MemoryCandidate,
  MemoryConfig,
  MemoryEntry,
  MemoryEntryKind,
  MemoryFeedbackConfig,
  MemoryIndexStatus,
  MemoryOverview,
  MemoryPromptConfig,
  MemoryScope,
  MemorySearchHit,
  SessionMemoryRecord,
  SessionMemoryStatus
} from '@shared/types'
import {
  DEFAULT_MEMORY_AUTO_SUMMARY_PROMPT,
  DEFAULT_MEMORY_FEEDBACK_PROMPT,
  DEFAULT_MEMORY_WRITE_PROMPT,
  MEMORY_PROMPT_PLACEHOLDER_HINT
} from '@shared/skillPrompts'
import {
  MemoryEntryList,
  MemorySwitch,
  SessionTitle,
  TIME_FILTER_OPTIONS,
  formatEntryDateText,
  iconSvg,
  type MemoryTimeFilter
} from './MemoryParts'

/** 记忆索引栏的视图：项目规则 / 用户画像 / 待确认候选 / 任务归档 + 「全部」聚合 */
export type MemoryViewTab = 'all' | 'project' | 'user' | 'candidates' | 'tasks'

export const MEMORY_VIEW_TABS: { value: MemoryViewTab; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'project', label: '项目规则' },
  { value: 'user', label: '用户画像' },
  { value: 'candidates', label: '待确认候选' },
  { value: 'tasks', label: '任务归档' }
]

export interface MemoryIndexPanelProps {
  overview: MemoryOverview | null
  memoryEnabled: boolean
  activeTab: MemoryViewTab
  onTabChange: (tab: MemoryViewTab) => void
  activeScope: MemoryScope
  activeKind: MemoryEntryKind
  timeFilter: MemoryTimeFilter
  onTimeFilterChange: (value: MemoryTimeFilter) => void
  dayRange: { start: string; end: string } | null
  visibleEntries: MemoryEntry[]
  activeEntriesCount: number
  visibleCandidates: MemoryCandidate[]
  taskIndexView: { text: string; kept: number; total: number; filtered: boolean }
  activeLabel: string
  indexStatus: MemoryIndexStatus | null
  searchQuery: string
  onSearchQueryChange: (value: string) => void
  searchEngine: 'fts' | 'scan' | ''
  searchHits: MemorySearchHit[]
  searchBusy: boolean
  onSearchTest: () => void
  onRebuildIndex: () => void
  memFilter: string
  onMemFilterChange: (value: string) => void
  selectedEntryId: string | null
  onSelectEntry: (id: string | null) => void
  entryBusy: boolean
  onOpenEntryEditor: (scope: MemoryScope, kind: MemoryEntryKind, entry?: MemoryEntry) => void
  onDeleteEntry: (entry: MemoryEntry) => Promise<void>
  onOpenOptimize: () => void
  onOpenOptimizeTasks: () => void
  onResolveCandidate: (id: string, action: 'accept' | 'reject') => void
}

/** 记忆索引分区：检索栏 + 类型胶囊 + 左右分栏（索引列表 / 详情卡），贴 Octop 08-memory 设计图 */
export function MemoryIndexPanel(props: MemoryIndexPanelProps): JSX.Element {
  /** 候选总数（未受时间筛选影响）：pill 徽标与候选空态文案共用同一口径 */
  const pendingCandidateTotal = props.overview?.candidates.filter((item) => item.status === 'pending').length ?? 0
  const keyword = props.memFilter.trim().toLowerCase()
  const filteredEntries = useMemo(
    () =>
      keyword
        ? props.visibleEntries.filter(
            (entry) =>
              entry.content.toLowerCase().includes(keyword) || entry.category.toLowerCase().includes(keyword)
          )
        : props.visibleEntries,
    [props.visibleEntries, keyword]
  )

  const isEntryView =
    props.activeTab === 'all' || props.activeTab === 'project' || props.activeTab === 'user'
  const selectedEntry = isEntryView
    ? filteredEntries.find((entry) => entry.id === props.selectedEntryId) ?? null
    : null
  const selectedCandidate =
    props.activeTab === 'candidates'
      ? props.visibleCandidates.find((item) => item.id === props.selectedEntryId) ?? null
      : null

  const openEditorFor = (entry: MemoryEntry): void => {
    // 「全部」视图下条目 scope/kind 混排，必须按条目自身归属传参，不能套用当前 tab 的派生值
    props.onOpenEntryEditor(entry.scope, entry.kind, entry)
  }

  return (
    <div className="mem-panel-stack">
      {/* 检索工具栏：本地过滤只作用于当前列表，后端检索测试保留在「任务归档」视图内 */}
      <div className="mem-toolbar">
        <div className="mem-search">
          {iconSvg(
            <>
              <circle cx="11" cy="11" r="7" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </>
          )}
          <input
            className="mem-input"
            value={props.memFilter}
            onChange={(e) => props.onMemFilterChange(e.target.value)}
            placeholder="检索防错规则 / 用户画像"
            style={{ border: 'none', background: 'transparent', boxShadow: 'none', paddingLeft: 2 }}
          />
        </div>
        <div className="mem-pills">
          {MEMORY_VIEW_TABS.map((item) => (
            <button
              key={item.value}
              type="button"
              className={`mem-pill${props.activeTab === item.value ? ' on' : ''}`}
              onClick={() => props.onTabChange(item.value)}
            >
              {item.label}
              {item.value === 'candidates' && pendingCandidateTotal > 0 && (
                <span className="mem-pill-count">{pendingCandidateTotal}</span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* 时间筛选与操作按钮：作用于全部视图，沿用原有档位与回调 */}
      <div className="mem-filter-bar">
        <span className="mem-label">时间筛选</span>
        <div className="mem-pills compact">
          {TIME_FILTER_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`mem-pill${props.timeFilter === option.value ? ' on' : ''}`}
              onClick={() => props.onTimeFilterChange(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        {props.dayRange && (
          <span className="mem-filter-count">
            {props.activeTab === 'tasks'
              ? `任务归档 ${props.taskIndexView.kept}/${props.taskIndexView.total} 行`
              : props.activeTab === 'candidates'
                ? `候选 ${props.visibleCandidates.length} 条`
                : `显示 ${filteredEntries.length}/${props.activeEntriesCount} 条`}
          </span>
        )}
        <span className="spacer" />
        {isEntryView && (
          <button type="button" className="mem-btn primary" onClick={() => props.onOpenEntryEditor(props.activeScope, props.activeKind)}>
            + 新增条目
          </button>
        )}
        {/* 精简只支持单一目标视图：'all' 混排两类条目、candidates 与 user 都不该出现歧义按钮 */}
        {(props.activeTab === 'project' || props.activeTab === 'tasks') && (
          <button
            type="button"
            className="mem-btn"
            disabled={props.activeTab === 'tasks' ? (props.overview?.taskCount ?? 0) === 0 : props.activeEntriesCount === 0}
            onClick={() => (props.activeTab === 'tasks' ? props.onOpenOptimizeTasks() : props.onOpenOptimize())}
            title={
              props.activeTab === 'tasks'
                ? '选择 CLI 合并压缩任务归档并重建索引'
                : `选择 CLI 按使用次数与创建时间精简「${props.activeLabel}」`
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

      {/* 常驻占用与只读镜像提示：只做提示，不影响任何写入 */}
      {props.overview && props.memoryEnabled && (
        <div className="mem-usage">
          <span className={props.overview.usage.projectChars > props.overview.usage.warnProject ? 'is-over' : undefined}>
            项目规则 {props.overview.usage.projectChars} / 建议 {props.overview.usage.warnProject} 字
          </span>
          <span className={props.overview.usage.userChars > props.overview.usage.warnUser ? 'is-over' : undefined}>
            用户画像 {props.overview.usage.userChars} / 建议 {props.overview.usage.warnUser} 字
          </span>
          <span className={props.overview.usage.snapshotTruncated ? 'is-over' : undefined}>
            启动快照 {props.overview.usage.snapshotChars} / {props.overview.usage.snapshotMax} 字
            （agy 注入层 {props.overview.usage.snapshotGlobalChars}）{props.overview.usage.snapshotTruncated ? '（已截断）' : ''}
          </span>
        </div>
      )}
      {props.overview && !props.overview.storeReady && (
        <div className="mem-alert">
          <span className="strong">长期记忆库不可用（SQLite 未就绪）</span>
          <span>
            当前展示的是旧 Markdown 镜像的只读副本；新增、编辑、删除与精简都会被拒绝。请重启应用，或检查记忆库文件权限与原生模块是否完整。
          </span>
        </div>
      )}

      {/* 左右分栏：左索引列表 / 右详情卡 */}
      <div className="mem-split">
        <div className="mem-card mem-index-card">
          <div className="mem-card-head">
            <span className="mem-icon-box">{iconSvg(<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />)}</span>
            <div className="mem-row-main">
              <h3>记忆索引</h3>
              <div className="sub">按主题分组，仅作目录</div>
            </div>
            <span className="mem-badge">
              {isEntryView ? filteredEntries.length : props.activeTab === 'candidates' ? props.visibleCandidates.length : props.taskIndexView.total}
            </span>
          </div>
          <div className="mem-card-body tight">
            {isEntryView ? (
              <MemoryEntryList
                entries={filteredEntries}
                busy={props.entryBusy}
                selectedId={props.selectedEntryId}
                onSelect={(entry) => props.onSelectEntry(entry.id)}
                onEdit={openEditorFor}
                onDelete={props.onDeleteEntry}
                emptyText={props.dayRange || keyword ? '当前范围没有条目' : undefined}
              />
            ) : props.activeTab === 'candidates' ? (
              <CandidateList
                items={props.visibleCandidates}
                totalPending={pendingCandidateTotal}
                dayFiltered={Boolean(props.dayRange)}
                selectedId={props.selectedEntryId}
                onSelect={props.onSelectEntry}
                onResolve={props.onResolveCandidate}
              />
            ) : (
              <TasksIndexView
                view={props.taskIndexView}
                indexStatus={props.indexStatus}
                searchQuery={props.searchQuery}
                onSearchQueryChange={props.onSearchQueryChange}
                searchEngine={props.searchEngine}
                searchHits={props.searchHits}
                searchBusy={props.searchBusy}
                onSearchTest={props.onSearchTest}
                onRebuildIndex={props.onRebuildIndex}
              />
            )}
          </div>
        </div>

        <div className="mem-card mem-detail-card">
          <div className="mem-card-head">
            <span className="mem-icon-box">{iconSvg(<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />)}</span>
            <div className="mem-row-main">
              <h3>{selectedEntry ? selectedEntry.category || '未分组' : selectedCandidate ? '候选详情' : '详情'}</h3>
              <div className="sub">
                {selectedEntry
                  ? selectedEntry.kind === 'user'
                    ? 'type: user'
                    : 'type: pitfall'
                  : selectedCandidate
                    ? `type: ${selectedCandidate.kind}`
                    : '选中左侧条目查看详情'}
              </div>
            </div>
          </div>
          <div className="mem-card-body">
            {selectedEntry ? (
              <EntryDetail
                entry={selectedEntry}
                busy={props.entryBusy}
                onEdit={() => openEditorFor(selectedEntry)}
                onDelete={() => void props.onDeleteEntry(selectedEntry)}
              />
            ) : selectedCandidate ? (
              <CandidateDetail item={selectedCandidate} onResolve={props.onResolveCandidate} />
            ) : (
              <div className="mem-empty">从左侧列表选中一条，查看正文与归属信息</div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** 条目详情：只绑定 MemoryEntry 真实字段，不伪造文件名 / evidence / reference */
function EntryDetail({
  entry,
  busy,
  onEdit,
  onDelete
}: {
  entry: MemoryEntry
  busy: boolean
  onEdit: () => void
  onDelete: () => void
}): JSX.Element {
  // 与列表行一致的就地二次确认：删除会连使用记录一起清空，必须点两次
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    setConfirming(false)
  }, [entry.id])
  return (
    <>
      <div className="mem-label">描述</div>
      <div className="mem-bubble">{entry.content}</div>
      <div className="mem-label">归属</div>
      <div className="mem-kv"><span className="k">类型</span><span>{entry.kind === 'user' ? '用户画像' : '防错规则'}</span></div>
      <div className="mem-kv"><span className="k">范围</span><span>{entry.kind === 'user' ? '跨项目（画像）' : '本项目'}</span></div>
      <div className="mem-kv"><span className="k">分组</span><span>{entry.category || '未分组'}</span></div>
      <div className="mem-kv"><span className="k">使用次数</span><span>{entry.usedCount ?? 0}</span></div>
      <div className="mem-kv"><span className="k">最近命中</span><span>{formatEntryDateText(entry.lastUsedAt) ?? '—'}</span></div>
      <div className="mem-kv"><span className="k">添加时间</span><span>{formatEntryDateText(entry.createdAt) ?? '—'}</span></div>
      <div className="mem-kv"><span className="k">更新时间</span><span>{formatEntryDateText(entry.updatedAt) ?? '—'}</span></div>
      <div className="mem-divider" />
      <div className="mem-detail-foot">
        <span className="mem-tag ok">{entry.usedCount > 0 ? `已使用 ${entry.usedCount} 次` : '未使用'}</span>
        <span className="spacer" />
        <button type="button" className="mem-btn sm" disabled={busy} onClick={onEdit}>编辑</button>
        <button
          type="button"
          className="mem-btn sm danger"
          disabled={busy}
          style={confirming ? { background: 'var(--err)', color: '#fff', borderColor: 'var(--err)' } : undefined}
          title={confirming ? '再次点击确认删除，使用记录一并清除' : '删除这条记忆'}
          onClick={() => {
            if (!confirming) {
              setConfirming(true)
              return
            }
            onDelete()
          }}
        >
          {confirming ? '确认删除' : '删除'}
        </button>
      </div>
    </>
  )
}

function CandidateList({
  items,
  totalPending,
  dayFiltered,
  selectedId,
  onSelect,
  onResolve
}: {
  items: MemoryCandidate[]
  totalPending: number
  dayFiltered: boolean
  selectedId: string | null
  onSelect: (id: string | null) => void
  onResolve: (id: string, action: 'accept' | 'reject') => void
}): JSX.Element {
  if (items.length === 0) {
    return (
      <div className="mem-empty">
        {dayFiltered && totalPending > 0
          ? '当前时间范围内没有待确认的候选。'
          : '没有待确认的候选。AI 总结时发现的用户偏好与可复用流程会先出现在这里。'}
      </div>
    )
  }
  return (
    <div className="mem-list-scroll">
      <div className="mem-list">
        {items.map((item) => (
          <div
            key={item.id}
            className={`mem-row${selectedId === item.id ? ' on' : ''}`}
            role="button"
            tabIndex={0}
            onClick={() => onSelect(item.id)}
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault()
                onSelect(item.id)
              }
            }}
          >
            <span className="mem-icon-box neutral">{iconSvg(<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />)}</span>
            <div className="mem-row-main">
              <div className="mem-row-title">{item.content}</div>
              <div className="mem-row-sub">
                {item.kind === 'user-profile' ? '用户画像' : item.kind === 'pitfall' ? '防错规则' : '可复用流程'} ·{' '}
                {item.scope === 'global' ? '跨项目' : '本项目'} · {formatEntryDateText(item.createdAt) ?? '—'}
              </div>
            </div>
            <span className={`mem-tag ${item.kind === 'user-profile' ? 'info' : 'brand'}`}>
              {item.kind === 'user-profile' ? '用户画像' : item.kind === 'pitfall' ? '防错规则' : '可复用流程'}
            </span>
            <div className="mem-row-actions" onClick={(e) => e.stopPropagation()}>
              <button type="button" className="mem-link-btn" onClick={() => onResolve(item.id, 'accept')}>采纳</button>
              <button type="button" className="mem-link-btn" onClick={() => onResolve(item.id, 'reject')}>忽略</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

function CandidateDetail({
  item,
  onResolve
}: {
  item: MemoryCandidate
  onResolve: (id: string, action: 'accept' | 'reject') => void
}): JSX.Element {
  return (
    <>
      <div className="mem-label">描述</div>
      <div className="mem-bubble">{item.content}</div>
      <div className="mem-label">归属</div>
      <div className="mem-kv"><span className="k">类型</span><span>{item.kind === 'user-profile' ? '用户画像' : item.kind === 'pitfall' ? '防错规则' : '可复用流程'}</span></div>
      <div className="mem-kv"><span className="k">范围</span><span>{item.scope === 'global' ? '跨项目' : '本项目'}</span></div>
      <div className="mem-kv"><span className="k">分组</span><span>{item.category || '—'}</span></div>
      <div className="mem-kv"><span className="k">命令名</span><span>{item.name || '—'}</span></div>
      <div className="mem-kv"><span className="k">依据</span><span>{item.evidence || '—'}</span></div>
      <div className="mem-kv"><span className="k">来源会话</span><span>{item.sourceSessionId || '—'}</span></div>
      <div className="mem-divider" />
      <div className="mem-detail-foot">
        <button type="button" className="mem-btn sm primary" onClick={() => onResolve(item.id, 'accept')}>采纳</button>
        <button type="button" className="mem-btn sm" onClick={() => onResolve(item.id, 'reject')}>忽略</button>
      </div>
    </>
  )
}

function TasksIndexView({
  view,
  indexStatus,
  searchQuery,
  onSearchQueryChange,
  searchEngine,
  searchHits,
  searchBusy,
  onSearchTest,
  onRebuildIndex
}: {
  view: { text: string; kept: number; total: number; filtered: boolean }
  indexStatus: MemoryIndexStatus | null
  searchQuery: string
  onSearchQueryChange: (value: string) => void
  searchEngine: 'fts' | 'scan' | ''
  searchHits: MemorySearchHit[]
  searchBusy: boolean
  onSearchTest: () => void
  onRebuildIndex: () => void
}): JSX.Element {
  return (
    <>
      <div className="mem-toolbar compact">
        <input
          className="mem-input"
          value={searchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
          placeholder="检索测试：输入关键词（至少 2 字）"
          onKeyDown={(e) => {
            if (e.key === 'Enter') onSearchTest()
          }}
          style={{ flex: 1, minWidth: 200 }}
        />
        <button type="button" className="mem-btn primary" disabled={searchBusy || !searchQuery.trim()} onClick={onSearchTest}>
          {searchBusy ? '检索中…' : '检索'}
        </button>
        <button type="button" className="mem-btn" disabled={searchBusy} onClick={onRebuildIndex} title="清掉当前项目索引后重建，不影响其它项目">
          重建索引
        </button>
      </div>
      {indexStatus && (
        <div className="mem-hint" style={{ color: indexStatus.ok ? undefined : 'var(--err)' }}>
          {indexStatus.ok
            ? `索引 ${indexStatus.docs} 条 / ${indexStatus.files} 个文件${searchEngine ? ` · 引擎 ${searchEngine}` : ''}`
            : '索引不可用，检索自动退回扫描'}
        </div>
      )}
      {searchHits.length > 0 && (
        <div className="mem-hits">
          {searchHits.map((hit, index) => (
            <div key={`${hit.file}-${index}`} className="mem-hit">
              <div className="mem-row-sub">
                {hit.source}
                {typeof hit.score === 'number' ? ` · ${hit.score.toFixed(2)}` : ''}
              </div>
              <div style={{ whiteSpace: 'pre-wrap' }}>{hit.matchText}</div>
            </div>
          ))}
        </div>
      )}
      <div className="mem-md">
        {view.filtered && view.kept === 0 ? (
          <div className="mem-empty">{view.total === 0 ? '暂无任务归档索引记录' : '当前时间范围内没有任务归档'}</div>
        ) : view.text.trim() ? (
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{view.text}</ReactMarkdown>
        ) : (
          <div className="mem-empty">暂无任务归档索引记录</div>
        )}
      </div>
    </>
  )
}

export interface PendingSessionsPanelProps {
  overview: MemoryOverview | null
  onOpenPath: (dir: string) => void
  sessionsLoading: boolean
  sessionListTab: 'pending' | 'summarized' | 'skipped'
  onSessionListTabChange: (tab: 'pending' | 'summarized' | 'skipped') => void
  actionBusySessionIds: Set<string>
  renamingSessionId: string | null
  onStartRename: (id: string) => void
  onRenameDone: (session: SessionMemoryRecord, name: string | null) => void
  onViewDetail: (session: SessionMemoryRecord) => void
  onSummarize: (session: SessionMemoryRecord) => void
  onUpdateStatus: (id: string, status: SessionMemoryStatus) => void
  onBatchSummarize: () => void
  batchBusy: boolean
}

/** 待总结会话分区：设计图未画，按同一视觉语言补齐（三态列表 + 复盘入口 + 打开记忆库） */
export function PendingSessionsPanel(props: PendingSessionsPanelProps): JSX.Element {
  const tabs: { value: 'pending' | 'summarized' | 'skipped'; label: string; count: number }[] = [
    { value: 'pending', label: '待总结', count: props.overview?.pendingSessions?.length ?? 0 },
    { value: 'summarized', label: '已总结', count: props.overview?.summarizedSessions?.length ?? 0 },
    { value: 'skipped', label: '跳过', count: props.overview?.skippedSessions?.length ?? 0 }
  ]
  const list =
    props.sessionListTab === 'pending'
      ? props.overview?.pendingSessions ?? []
      : props.sessionListTab === 'summarized'
        ? props.overview?.summarizedSessions ?? []
        : props.overview?.skippedSessions ?? []

  return (
    <div className="mem-panel-stack">
      <div className="mem-toolbar">
        <span className="spacer" />
        {props.overview?.currentProjectMemoryDir && (
          <button type="button" className="mem-btn" onClick={() => props.onOpenPath(props.overview!.currentProjectMemoryDir)}>
            {iconSvg(<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />)}
            打开本项目记忆库
          </button>
        )}
      </div>

      <div className="mem-filter-bar">
        <div className="mem-pills compact">
          {tabs.map((tab) => (
            <button
              key={tab.value}
              type="button"
              className={`mem-pill${props.sessionListTab === tab.value ? ' on' : ''}`}
              onClick={() => props.onSessionListTabChange(tab.value)}
            >
              {tab.label}
              <span className="mem-pill-count">{props.sessionsLoading ? '…' : tab.count}</span>
            </button>
          ))}
        </div>
        <span className="spacer" />
        {props.sessionListTab === 'pending' && list.length > 0 && (
          <button
            type="button"
            className="mem-btn primary"
            disabled={props.sessionsLoading || props.actionBusySessionIds.size > 0 || props.batchBusy}
            onClick={props.onBatchSummarize}
            title="按会话创建时间升序排列，由 AI 依序复盘并归档所有未总结会话"
          >
            {iconSvg(<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />)}
            一键总结
          </button>
        )}
      </div>

      {props.sessionsLoading ? (
        <div className="mem-loading"><span className="term-boot-spin" aria-hidden="true" />正在加载会话列表…</div>
      ) : list.length === 0 ? (
        <div className="mem-empty">
          {props.sessionListTab === 'pending'
            ? '当前项目没有待处理的未总结会话，所有历史任务已完全归档。'
            : props.sessionListTab === 'summarized'
              ? '当前项目暂无已总结的归档会话。'
              : '当前项目暂无已跳过的会话。'}
        </div>
      ) : (
        <div className="mem-session-list">
          {list.map((sess) => {
            const isBusy =
              props.actionBusySessionIds.has(sess.id) ||
              (sess.nativeSessionId ? props.actionBusySessionIds.has(sess.nativeSessionId) : false)
            return (
              <div key={sess.id} className="mem-card mem-session-card">
                <div className="mem-card-body">
                  <div className="mem-session-head">
                    <SessionTitle
                      session={sess}
                      editing={props.renamingSessionId === sess.id}
                      onStartRename={() => props.onStartRename(sess.id)}
                      onDone={(name) => props.onRenameDone(sess, name)}
                    />
                    {props.sessionListTab === 'summarized' && <span className="mem-tag ok">已总结</span>}
                    {props.sessionListTab === 'skipped' && <span className="mem-tag">已跳过</span>}
                    {sess.summaryFile && <span className="mem-row-sub">归档: {sess.summaryFile}</span>}
                  </div>
                  <div className="mem-row-sub mem-session-meta">
                    <span>会话 ID: {sess.id}</span>
                    <span>开始时间: {new Date(sess.startedAt).toLocaleString()}</span>
                    {sess.endedAt && <span>结束时间: {new Date(sess.endedAt).toLocaleString()}</span>}
                  </div>
                  <div className="mem-session-actions">
                    <button type="button" className="mem-btn sm" onClick={() => props.onViewDetail(sess)} title="查看对话详情">
                      {iconSvg(<><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></>)}
                      详情
                    </button>
                    {(props.sessionListTab === 'pending' || props.sessionListTab === 'skipped') && (
                      <button type="button" className="mem-btn sm primary" onClick={() => props.onSummarize(sess)} title="由 AI 对该会话执行深度复盘与记忆归档">
                        {iconSvg(<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />)}
                        AI 总结
                      </button>
                    )}
                    {props.sessionListTab === 'pending' && (
                      <>
                        <button type="button" className="mem-btn sm" disabled={isBusy} onClick={() => props.onUpdateStatus(sess.id, 'summarized')} title="人工手动将该会话标记为已总结">
                          标记为已总结
                        </button>
                        <button type="button" className="mem-btn sm" disabled={isBusy} onClick={() => props.onUpdateStatus(sess.id, 'skipped')} title="跳过此会话（闲聊无代码产出，无需沉淀）">
                          跳过
                        </button>
                      </>
                    )}
                    {props.sessionListTab === 'summarized' && (
                      <button type="button" className="mem-btn sm" disabled={isBusy} onClick={() => props.onUpdateStatus(sess.id, 'pending')} title="将该会话从已总结列表中移出，重新变回待总结状态">
                        改为待总结
                      </button>
                    )}
                    {props.sessionListTab === 'skipped' && (
                      <button type="button" className="mem-btn sm" disabled={isBusy} onClick={() => props.onUpdateStatus(sess.id, 'pending')} title="将该会话从跳过列表中恢复，重新变回待总结状态">
                        恢复为待总结
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export interface ConfigPanelProps {
  memory: MemoryConfig
  feedbackConfig: MemoryFeedbackConfig
  promptConfig: MemoryPromptConfig
  overview: MemoryOverview | null
  onToggleEnabled: (next: boolean) => void
  onPickGlobalDir: () => void
  onPickProjectRootDir: () => void
  onOpenPath: (dir: string) => void
  onToggleFeedback: (next: boolean) => void
  onToggleAutoSummary: (next: boolean) => void
  onChangePrompts: (patch: Partial<MemoryPromptConfig>) => void
}

/** 配置分区：设计图未画，补齐存储与总开关、AI 自主总结与评价两个独立开关 */
export function ConfigPanel(props: ConfigPanelProps): JSX.Element {
  return (
    <div className="mem-panel-stack">
      <div className="mem-card">
        <div className="mem-card-head">
          <span className="mem-icon-box">{iconSvg(<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />)}</span>
          <div className="mem-row-main"><h3>存储与总开关</h3><div className="sub">跨会话长期记忆的启用状态与数据目录</div></div>
        </div>
        <div className="mem-card-body">
          <div className="mem-config-row">
            <div className="strong">开启跨会话长期记忆</div>
            <MemorySwitch checked={props.memory.enabled} onChange={props.onToggleEnabled} />
          </div>
          <DirRow
            label="全局记忆存储目录"
            value={props.overview?.globalDir || '默认路径计算中…'}
            onChange={props.onPickGlobalDir}
            onOpen={() => props.onOpenPath(props.overview?.globalDir || '')}
            disabled={!props.overview?.globalDir}
          />
          <DirRow
            label="项目记忆存储根目录"
            value={props.overview?.projectRootDir || '默认路径计算中…'}
            onChange={props.onPickProjectRootDir}
            onOpen={() => props.onOpenPath(props.overview?.projectRootDir || '')}
            disabled={!props.overview?.projectRootDir}
          />
        </div>
      </div>

      <div className="mem-card">
        <div className="mem-card-head">
          <span className="mem-icon-box neutral">{iconSvg(<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />)}</span>
          <div className="mem-row-main"><h3>AI 自主总结与评价</h3><div className="sub">两个独立开关：总结归档会话、评价上报使用次数</div></div>
        </div>
        <div className="mem-card-body">
          <div className="mem-config-row">
            <div>
              <div className="strong">开启 AI 自主总结（默认开启）</div>
              <div className="mem-hint">
                开启后主 CLI 启动时追加总结协议：任务交付前登记任务归档并把会话标记为已总结或跳过，会话随即移出「待总结会话」列表；没有可归档内容时用 skipped。
              </div>
            </div>
            <MemorySwitch
              checked={props.feedbackConfig.autoSummary !== false}
              disabled={!props.memory.enabled}
              onChange={props.onToggleAutoSummary}
            />
          </div>
          <div className="mem-config-row">
            <div>
              <div className="strong">开启 AI 自主评价</div>
              <div className="mem-hint">
                开启后主 CLI 启动时追加评价协议：任务交付前列出本轮实际参考或遵守过的踩坑条目，通过 Bridge 记录使用次数。使用次数用于「防错规则与任务归档」的 CLI 精简排序，不影响任务本身。
              </div>
            </div>
            <MemorySwitch
              checked={props.feedbackConfig.enabled}
              disabled={!props.memory.enabled}
              onChange={props.onToggleFeedback}
            />
          </div>
          {!props.memory.enabled && (
            <div className="mem-hint">长期记忆总开关已关闭，自主总结与自主评价都不会注入到 CLI；开启记忆后这两个开关才生效。</div>
          )}
        </div>
      </div>

      {/* 待确认的 CLI 精简结果已移到长期记忆页顶部常驻提示，不再埋在配置分区里 */}

      <div className="mem-card">
        <div className="mem-card-head">
          <span className="mem-icon-box">{iconSvg(<path d="M4 19.5V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v13.5M8 8h8M8 12h8M8 16h5" />)}</span>
          <div className="mem-row-main">
            <h3>注入提示词</h3>
            <div className="sub">注入给主 CLI 的总结与评价协议正文，可直接修改；留空或点「恢复默认」用内置正文</div>
          </div>
        </div>
        <div className="mem-card-body">
          <PromptEditor config={props.promptConfig} onChange={props.onChangePrompts} />
        </div>
      </div>
    </div>
  )
}

type MemoryPromptKey = keyof MemoryPromptConfig

interface MemoryPromptSpec {
  /** tab 上的短名 */
  tab: string
  /** 编辑区上方的完整名称 */
  title: string
  hint: string
  defaultValue: string
}

const MEMORY_PROMPT_KEYS: MemoryPromptKey[] = ['write', 'autoSummary', 'feedback']

const MEMORY_PROMPT_SPECS: Record<MemoryPromptKey, MemoryPromptSpec> = {
  write: {
    tab: '写入引导',
    title: '长期记忆写入引导',
    hint: '注入时机：用户要求总结、复盘、归档，或编排的总结步骤交到主 CLI 手上；先按协议判断 scope 再写入条目与任务归档。',
    defaultValue: DEFAULT_MEMORY_WRITE_PROMPT
  },
  autoSummary: {
    tab: '自主总结',
    title: 'AI 自主总结协议',
    hint: '注入时机：开启「AI 自主总结」后，每轮任务交付结束时；先写任务归档，再标记会话状态。',
    defaultValue: DEFAULT_MEMORY_AUTO_SUMMARY_PROMPT
  },
  feedback: {
    tab: '自主评价',
    title: 'AI 自主评价协议',
    hint: '注入时机：开启「AI 自主评价」后，每轮任务交付结束时；上报本轮实际参考的条目并累计使用次数。',
    defaultValue: DEFAULT_MEMORY_FEEDBACK_PROMPT
  }
}

/** 配置里留空表示用内置默认：编辑框按这个口径回填展示正文 */
function shownMemoryPrompts(config: MemoryPromptConfig): Record<MemoryPromptKey, string> {
  const shown = {} as Record<MemoryPromptKey, string>
  for (const key of MEMORY_PROMPT_KEYS) {
    const value = config[key] ?? ''
    shown[key] = value.trim() ? value : MEMORY_PROMPT_SPECS[key].defaultValue
  }
  return shown
}

/**
 * 三个协议用 tab 切换，编辑按 Markdown 展示，可切到预览；
 * 草稿本地保留，停止输入 700ms 后保存，内容与内置默认一致时回落为空串，后续升级内置正文能自动生效。
 */
function PromptEditor({
  config,
  onChange
}: {
  config: MemoryPromptConfig
  onChange: (patch: Partial<MemoryPromptConfig>) => void
}): JSX.Element {
  const [activeKey, setActiveKey] = useState<MemoryPromptKey>('write')
  const [mode, setMode] = useState<'edit' | 'preview'>('edit')
  const [drafts, setDrafts] = useState<Record<MemoryPromptKey, string>>(() => shownMemoryPrompts(config))
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts
  const shownRef = useRef(shownMemoryPrompts(config))
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const timers = useRef<Partial<Record<MemoryPromptKey, number>>>({})

  const commit = (key: MemoryPromptKey, next: string): void => {
    const fallback = MEMORY_PROMPT_SPECS[key].defaultValue
    const shown = next.trim() ? next : fallback
    // 内容没变就不落盘：卸载 flush 与「改回原值」都不该再写一次配置
    if (shownRef.current[key] === shown) return
    shownRef.current = { ...shownRef.current, [key]: shown }
    onChangeRef.current(next.trim() && next.trim() !== fallback.trim() ? { [key]: next } : { [key]: '' })
  }

  // 外部值变化（恢复默认 / 表单重置）时同步草稿；正在输入时外部值不会变，不会被打断
  useEffect(() => {
    const next = shownMemoryPrompts(config)
    const merged = { ...draftsRef.current }
    let changed = false
    for (const key of MEMORY_PROMPT_KEYS) {
      if (shownRef.current[key] === next[key]) continue
      merged[key] = next[key]
      changed = true
    }
    if (!changed) return
    shownRef.current = next
    draftsRef.current = merged
    setDrafts(merged)
  }, [config])

  // 离开配置面板时把还没到防抖时间的草稿立刻落盘，避免最后一段输入丢失
  useEffect(
    () => () => {
      for (const key of MEMORY_PROMPT_KEYS) {
        const timer = timers.current[key]
        if (timer === undefined) continue
        window.clearTimeout(timer)
        commit(key, draftsRef.current[key])
      }
      timers.current = {}
    },
    []
  )

  const schedule = (key: MemoryPromptKey, next: string): void => {
    // ref 先同步：输入后立刻卸载时，cleanup 也要拿到最后一段草稿
    draftsRef.current = { ...draftsRef.current, [key]: next }
    setDrafts(draftsRef.current)
    const running = timers.current[key]
    if (running !== undefined) window.clearTimeout(running)
    timers.current[key] = window.setTimeout(() => {
      delete timers.current[key]
      commit(key, next)
    }, 700)
  }

  const spec = MEMORY_PROMPT_SPECS[activeKey]
  const draft = drafts[activeKey]
  const custom = draft.trim() !== '' && draft.trim() !== spec.defaultValue.trim()

  return (
    <div className="mem-prompt-tabs-wrap">
      <div className="mem-prompt-tabs-row">
        <div className="mem-tabs mem-prompt-tabs" role="tablist" aria-label="记忆提示词">
          {MEMORY_PROMPT_KEYS.map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              id={`mem-prompt-tab-${key}`}
              aria-selected={key === activeKey}
              aria-controls="mem-prompt-panel"
              className={`mem-tab${key === activeKey ? ' on' : ''}`}
              onClick={() => setActiveKey(key)}
            >
              {MEMORY_PROMPT_SPECS[key].tab}
            </button>
          ))}
        </div>
        <div className="mem-prompt-tools">
          <span className={`mem-prompt-state${custom ? ' is-custom' : ''}`}>{custom ? '已自定义' : '内置默认'}</span>
          <div className="mem-prompt-mode" role="group" aria-label="显示方式">
            <button type="button" className={mode === 'edit' ? 'on' : ''} onClick={() => setMode('edit')}>
              编辑
            </button>
            <button type="button" className={mode === 'preview' ? 'on' : ''} onClick={() => setMode('preview')}>
              预览
            </button>
          </div>
          <button
            type="button"
            className="mem-btn sm"
            disabled={!custom}
            onClick={() => schedule(activeKey, spec.defaultValue)}
            title="清空自定义内容，恢复内置默认提示词"
          >
            恢复默认
          </button>
        </div>
      </div>
      <div className="mem-prompt-title">{spec.title}</div>
      {mode === 'edit' ? (
        <textarea
          className="mem-prompt-editor"
          value={draft}
          spellCheck={false}
          placeholder="留空则注入内置默认正文"
          onChange={(e) => schedule(activeKey, e.target.value)}
          role="tabpanel"
          id="mem-prompt-panel"
          aria-labelledby={`mem-prompt-tab-${activeKey}`}
        />
      ) : (
        <div
          className="mem-md mem-prompt-preview"
          role="tabpanel"
          id="mem-prompt-panel"
          aria-labelledby={`mem-prompt-tab-${activeKey}`}
        >
          {draft.trim() ? (
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{draft}</ReactMarkdown>
          ) : (
            <p className="mem-prompt-preview-empty">留空时将注入内置默认正文</p>
          )}
        </div>
      )}
      <div className="mem-hint">{spec.hint}</div>
      <div className="mem-hint">
        {MEMORY_PROMPT_PLACEHOLDER_HINT}；实际注入时会按当前会话与终端方言替换，换行压成一行。
      </div>
    </div>
  )
}

function DirRow({
  label,
  value,
  onChange,
  onOpen,
  disabled
}: {
  label: string
  value: string
  onChange: () => void
  onOpen: () => void
  disabled: boolean
}): JSX.Element {
  return (
    <div className="mem-dir-row">
      <div className="mem-config-row">
        <span className="strong">{label}</span>
        <div className="mem-row-actions">
          <button type="button" className="mem-btn sm" onClick={onChange}>
            {iconSvg(<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />)}
            更改目录
          </button>
          <button type="button" className="mem-btn sm" onClick={onOpen} disabled={disabled} title="在系统资源管理器中打开此文件夹">
            {iconSvg(<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3" />)}
            打开
          </button>
        </div>
      </div>
      <div className="mem-path">{value}</div>
    </div>
  )
}

