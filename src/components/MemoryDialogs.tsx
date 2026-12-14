import type { ReactNode } from 'react'
import type {
  AppConfig,
  CliId,
  CliStatus,
  MemoryOptimizeProposalView,
  MemoryOptimizeTarget,
  SessionMemoryRecord
} from '@shared/types'
import { sessionTaskDir } from '../sessionDir'
import { ProfileChoiceGrid } from './ProfileChoiceGrid'
import { TranscriptModal } from './TranscriptModal'
import { FlowRunner } from './flow/FlowRunner'
import {
  DIFF_STATUS_LABEL,
  OPTIMIZE_TARGETS,
  diffStatusColor,
  formatBytes,
  formatOptimizeTargetLabel,
  iconSvg,
  type MemoryDiffStatus
} from './MemoryParts'

/** 弹窗公共外壳：picker-overlay 负责定位，mem-modal 只覆盖本页观感，不改全局定义 */
function ModalShell({
  label,
  maxWidth,
  busy,
  onClose,
  children
}: {
  label: string
  maxWidth?: number
  busy?: boolean
  onClose: () => void
  children: ReactNode
}): JSX.Element {
  return (
    <div
      className="picker-overlay mem-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose()
      }}
    >
      <div
        className="picker-panel"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        style={maxWidth ? { maxWidth } : undefined}
      >
        {children}
      </div>
    </div>
  )
}

/** AI 会话复盘与总结弹窗（单会话） */
export function SummarizeDialog({
  session,
  cfg,
  clis,
  profileId,
  onProfileChange,
  extraRequirement,
  onExtraRequirementChange,
  busy,
  onClose,
  onStart
}: {
  session: SessionMemoryRecord
  cfg: AppConfig | null
  clis: CliStatus[]
  profileId: string
  onProfileChange: (id: string) => void
  extraRequirement: string
  onExtraRequirementChange: (value: string) => void
  busy: boolean
  onClose: () => void
  onStart: () => void
}): JSX.Element {
  return (
    <ModalShell label="AI 会话复盘与总结" maxWidth={560} busy={busy} onClose={onClose}>
      <div className="picker-head">
        <h2>AI 会话复盘与总结</h2>
        <span className="hint">选择一个已安装的 CLI 对此会话进行提炼归档</span>
      </div>
      <div className="picker-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="mem-callout">
          <div className="strong">{session.title || session.id}</div>
          <div className="mem-row-sub" style={{ display: 'flex', gap: 12 }}>
            <span>会话 ID: {session.id}</span>
            <span>开始: {new Date(session.startedAt).toLocaleString()}</span>
            {session.endedAt && <span>结束: {new Date(session.endedAt).toLocaleString()}</span>}
          </div>
        </div>
        <CliPicker
          title="选择执行总结的 CLI"
          cfg={cfg}
          clis={clis}
          selectedId={profileId}
          onChange={onProfileChange}
        />
        <div>
          <div className="mem-label">补充复盘要求（可选）</div>
          <textarea
            className="mem-textarea"
            rows={3}
            placeholder="例如：重点关注用户指正的改动错误与反复强调的约束，若无踩坑点无需强行总结…"
            value={extraRequirement}
            onChange={(e) => onExtraRequirementChange(e.target.value)}
            disabled={busy}
          />
        </div>
      </div>
      <div className="picker-foot">
        <span className="hint">启动后将自动跳转到工作台对应终端查看总结进度</span>
        <span className="spacer" />
        <button type="button" className="mem-btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="mem-btn primary" disabled={busy || !profileId} onClick={onStart}>
          {busy ? '正在启动…' : '开始总结'}
        </button>
      </div>
    </ModalShell>
  )
}

/** 会话详情弹窗：编排任务回放运行画布，其余走 transcript 正文 */
export function SessionDetailDialog({
  session,
  showTranscript,
  selectedWorkDir,
  onClose,
  onShowTranscript
}: {
  session: SessionMemoryRecord
  showTranscript: boolean
  selectedWorkDir: string
  onClose: () => void
  onShowTranscript: () => void
}): JSX.Element {
  if (session.flowId && !showTranscript) {
    return (
      <div
        className="picker-overlay memory-flow-overlay"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose()
        }}
      >
        <div className="memory-flow-panel" role="dialog" aria-modal="true" aria-label="编排运行详情">
          <FlowRunner
            key={session.id}
            sessionId={session.id}
            sessions={[]}
            archive={{
              workDir: session.workDir,
              workspaceSessionId: session.workspaceSessionId ?? session.id
            }}
            onExit={onClose}
            onShowTranscript={onShowTranscript}
          />
        </div>
      </div>
    )
  }
  return (
    <TranscriptModal
      title={session.title || session.id}
      subtitle={`${session.cli || '主终端'} · ${new Date(session.startedAt).toLocaleString()}`}
      tabs={[
        {
          key: session.id,
          label: session.cli || '主终端',
          cli: (session.cli as CliId) || 'codex',
          nativeSessionId: session.nativeSessionId,
          cwd: selectedWorkDir
        }
      ]}
      taskDir={sessionTaskDir(session.workDir, session.workspaceSessionId)}
      onClose={onClose}
    />
  )
}

/** AI 批量复盘与一键总结弹窗 */
export function BatchSummarizeDialog({
  sessions,
  cfg,
  clis,
  profileId,
  onProfileChange,
  extraRequirement,
  onExtraRequirementChange,
  busy,
  onClose,
  onStart,
  onViewDetail
}: {
  sessions: SessionMemoryRecord[]
  cfg: AppConfig | null
  clis: CliStatus[]
  profileId: string
  onProfileChange: (id: string) => void
  extraRequirement: string
  onExtraRequirementChange: (value: string) => void
  busy: boolean
  onClose: () => void
  onStart: () => void
  onViewDetail: (session: SessionMemoryRecord) => void
}): JSX.Element {
  return (
    <ModalShell label="AI 批量复盘与一键总结" maxWidth={580} busy={busy} onClose={onClose}>
      <div className="picker-head">
        <h2>AI 批量复盘与一键总结</h2>
        <span className="hint">按会话创建时间升序排列，由单一 AI 终端流水线式依序复盘沉淀</span>
      </div>
      <div className="picker-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <div className="mem-label">待复盘会话清单（共 {sessions.length} 个，按创建时间升序）</div>
          <div className="mem-session-list compact">
            {[...sessions]
              .sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime())
              .map((sess, idx) => (
                <div key={sess.id} className="mem-batch-row">
                  <div className="mem-row-main">
                    <div className="mem-row-title">
                      {idx + 1}. {sess.title || sess.id}
                    </div>
                    <div className="mem-row-sub">ID: {sess.id} · {new Date(sess.startedAt).toLocaleString()}</div>
                  </div>
                  <button type="button" className="mem-btn sm" onClick={() => onViewDetail(sess)} title="查看对话详情">
                    {iconSvg(<><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></>)}
                    详情
                  </button>
                </div>
              ))}
          </div>
        </div>
        <CliPicker
          title="选择执行总结的 CLI"
          cfg={cfg}
          clis={clis}
          selectedId={profileId}
          onChange={onProfileChange}
        />
        <div>
          <div className="mem-label">补充复盘要求（可选）</div>
          <textarea
            className="mem-textarea"
            rows={3}
            placeholder="例如：重点关注改错与反复强调的约束；对常规顺利会话无需强行总结踩坑…"
            value={extraRequirement}
            onChange={(e) => onExtraRequirementChange(e.target.value)}
            disabled={busy}
          />
        </div>
      </div>
      <div className="picker-foot">
        <span className="hint">启动后将前往工作台终端查看复盘进度</span>
        <span className="spacer" />
        <button type="button" className="mem-btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="mem-btn primary" disabled={busy || !profileId} onClick={onStart}>
          {busy ? '正在启动…' : '开始一键总结'}
        </button>
      </div>
    </ModalShell>
  )
}

/** 精简结果对比弹窗：AI 提交的提案逐条对比，用户同意后才写入 */
export function ProposalCompareDialog({
  view,
  discardArmed,
  busy,
  onClose,
  onDiscard,
  onApply
}: {
  view: MemoryOptimizeProposalView
  discardArmed: boolean
  busy: boolean
  onClose: () => void
  onDiscard: () => void
  onApply: () => void
}): JSX.Element {
  return (
    <ModalShell label="精简结果对比" maxWidth={880} busy={busy} onClose={onClose}>
      <div className="picker-head">
        <h2>精简结果对比 · {formatOptimizeTargetLabel(view.proposal.target)}</h2>
        <span className="hint">当前数据还没有变化；点「同意并应用」后才会写入</span>
      </div>
      <div className="picker-body" style={{ gap: 10 }}>
        <div className="mem-diff-counts">
          <span>保留 {view.counts.kept}</span>
          <span style={{ color: 'var(--accent)' }}>修改 {view.counts.updated}</span>
          <span style={{ color: 'var(--ok)' }}>新增 {view.counts.added}</span>
          <span style={{ color: 'var(--err)' }}>删除 {view.counts.removed}</span>
        </div>
        {!view.entries?.length && !view.tasks?.length && (
          <div className="mem-empty">这份提案没有可对比的内容（当前分组或归档已为空），可以直接放弃。</div>
        )}
        {view.entries && view.entries.length > 0 && (
          <div className="mem-diff-list">
            {view.entries.map((diff, index) => {
              const status = diff.status as MemoryDiffStatus
              const categoryBefore = diff.before?.category ?? ''
              const categoryAfter = diff.after?.category ?? categoryBefore
              return (
                <div key={`${diff.before?.id ?? 'new'}-${index}`} className="mem-diff-item">
                  <div className="mem-diff-head">
                    <span style={{ color: diffStatusColor(status) }}>{DIFF_STATUS_LABEL[status]}</span>
                    <span className="mem-row-sub">
                      {categoryBefore && categoryBefore !== categoryAfter
                        ? `${categoryBefore} → ${categoryAfter}`
                        : categoryAfter || '未分组'}
                    </span>
                    {diff.before && <span className="mem-row-sub">使用 {diff.before.usedCount ?? 0} 次</span>}
                  </div>
                  {diff.before && (status === 'removed' || status === 'updated') && (
                    <div className="mem-diff-before">{diff.before.content}</div>
                  )}
                  {status === 'kept' ? (
                    <div className="mem-diff-keep">{diff.after?.content ?? diff.before?.content ?? ''}</div>
                  ) : (
                    diff.after && <div className="mem-diff-after">{diff.after.content}</div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {view.tasks && view.tasks.length > 0 && (
          <div className="mem-diff-list">
            {view.tasks.map((diff) => {
              const status = diff.status as MemoryDiffStatus
              return (
                <details key={diff.name} className="mem-diff-item">
                  <summary className="mem-diff-summary">
                    <span style={{ color: diffStatusColor(status) }}>{DIFF_STATUS_LABEL[status]}</span>
                    <span style={{ wordBreak: 'break-all' }}>{diff.name}</span>
                    <span className="mem-row-sub" style={{ marginLeft: 'auto' }}>
                      {formatBytes(diff.beforeSize)} → {formatBytes(diff.afterSize)}
                    </span>
                  </summary>
                  <div className="mem-diff-columns">
                    <div>
                      <div className="mem-label">精简前</div>
                      <pre className="mem-pre">
                        {diff.beforeContent ?? (status === 'added' ? '（新增文件，原目录没有）' : '（读不到原文件内容）')}
                      </pre>
                    </div>
                    <div>
                      <div className="mem-label">精简后</div>
                      <pre className="mem-pre">
                        {diff.afterContent ??
                          (status === 'removed'
                            ? '（该归档会被删除）'
                            : status === 'unchanged'
                              ? diff.beforeContent ?? '（内容未变）'
                              : '（无内容）')}
                      </pre>
                    </div>
                  </div>
                </details>
              )
            })}
          </div>
        )}
      </div>
      <div className="picker-foot">
        <span className="hint">放弃不会改动任何数据</span>
        <span className="spacer" />
        <button type="button" className="mem-btn" disabled={busy} onClick={onClose}>关闭</button>
        <button
          type="button"
          className="mem-btn"
          disabled={busy}
          style={discardArmed ? { color: 'var(--err)', borderColor: 'var(--err)' } : undefined}
          onClick={onDiscard}
        >
          {discardArmed ? '再点一次确认放弃' : '放弃'}
        </button>
        <button type="button" className="mem-btn primary" disabled={busy} onClick={onApply}>
          {busy ? '处理中…' : '同意并应用'}
        </button>
      </div>
    </ModalShell>
  )
}

/** CLI 精简弹窗：选 CLI 与目标，按使用次数合并压缩条目 */
export function OptimizeDialog({
  cfg,
  clis,
  profileId,
  onProfileChange,
  target,
  onTargetChange,
  entryCount,
  busy,
  onClose,
  onStart
}: {
  cfg: AppConfig | null
  clis: CliStatus[]
  profileId: string
  onProfileChange: (id: string) => void
  target: MemoryOptimizeTarget
  onTargetChange: (target: MemoryOptimizeTarget) => void
  entryCount: number
  busy: boolean
  onClose: () => void
  onStart: () => void
}): JSX.Element {
  return (
    <ModalShell label="CLI 精简长期记忆" maxWidth={560} busy={busy} onClose={onClose}>
      <div className="picker-head">
        <h2>CLI 精简长期记忆</h2>
        <span className="hint">AI 只生成精简结果，本页对比后点「同意」才写入</span>
      </div>
      <div className="picker-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <div className="mem-label">精简目标</div>
          <div className="mem-pills compact" style={{ marginTop: 6 }}>
            {OPTIMIZE_TARGETS.map((item) => {
              const selected =
                item.target.target === target.target &&
                (item.target.target === 'tasks' ||
                  (target.target === 'entries' &&
                    item.target.scope === target.scope &&
                    item.target.kind === target.kind))
              return (
                <button
                  key={item.key}
                  type="button"
                  className={`mem-pill${selected ? ' on' : ''}`}
                  onClick={() => onTargetChange(item.target)}
                >
                  {item.label}
                </button>
              )
            })}
          </div>
          <div className="mem-hint" style={{ marginTop: 6 }}>
            {target.target === 'tasks'
              ? `当前 ${entryCount} 个任务归档。AI 会先列出摘要、合并重复归档；结果在本页对比，同意后才覆盖 tasks/ 并重建 INDEX。`
              : `当前 ${entryCount} 条。AI 会读取条目、使用次数与创建时间：使用多的保留并压缩，使用为 0 但刚创建的属正常保留，创建久且用得少的重点核查后删除或合并；结果在本页对比，同意后才写入。`}
          </div>
        </div>
        <CliPicker
          title="选择执行精简的 CLI"
          cfg={cfg}
          clis={clis}
          selectedId={profileId}
          onChange={onProfileChange}
        />
      </div>
      <div className="picker-foot">
        <span className="hint">启动后前往工作台查看；完成后回到本页查看对比并确认</span>
        <span className="spacer" />
        <button type="button" className="mem-btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="mem-btn primary" disabled={busy || !profileId || entryCount === 0} onClick={onStart}>
          {busy ? '正在启动…' : '开始精简'}
        </button>
      </div>
    </ModalShell>
  )
}

/** 弹窗内共用的 CLI 单选区；沿用 ProfileChoiceGrid，保留原组件与选中态 */
function CliPicker({
  title,
  cfg,
  clis,
  selectedId,
  onChange
}: {
  title: string
  cfg: AppConfig | null
  clis: CliStatus[]
  selectedId: string
  onChange: (id: string) => void
}): JSX.Element {
  return (
    <section className="section mem-cli-section">
      <div className="section-head">
        <h2>{title}</h2>
        <span className="hint">单选</span>
      </div>
      {cfg && cfg.cliConfigs.length > 0 ? (
        <ProfileChoiceGrid
          profiles={cfg.cliConfigs}
          clis={clis}
          selectedIds={selectedId ? [selectedId] : []}
          onChange={(ids) => onChange(ids[0] ?? '')}
        />
      ) : (
        <div className="mem-empty">暂无可用 CLI 配置</div>
      )}
    </section>
  )
}
