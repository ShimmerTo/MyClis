import { useEffect, useRef, useState } from 'react'
import type { DbResult } from '@shared/database'
import { ApprovalHost, ModalFrame, type ApprovalViewModel } from '../components/approval'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { DatabasePageContent } from './DatabasePage'
import { dbError, refreshDatabase, requestKey, showDatabaseRequest, stateLabels, useDatabase } from './store'
import './database.css'

function Outcome({ sessionId, requestId }: { sessionId: string; requestId: string }): JSX.Element {
  const [result, setResult] = useState<DbResult | undefined>(), [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    void window.clichilds.database.requestInspect({ sessionId, requestId }).then(request => {
      if (alive) { setResult(request.result); setError(request.error?.message ?? '') }
    }).catch(cause => { if (alive) setError(dbError(cause)) })
    return () => { alive = false }
  }, [sessionId, requestId])
  return <>{error && <p className="error">{error}</p>}{result && <><p>{result.rows.length} 行 · 影响 {result.affectedRows} 行 · {result.durationMs} ms{result.truncated ? ' · 结果已截断' : ''}</p><pre className="db-result">{JSON.stringify({ columns: result.columns, rows: result.rows }, null, 2)}</pre></>}</>
}

/** 状态栏 Database 入口的图标：与左侧菜单「Database」同一形状（数据库圆柱），缩到 16 网格细线 */
function IconDb(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" aria-hidden="true" focusable="false">
      <ellipse cx="8" cy="3.4" rx="6" ry="2" />
      <path d="M2 3.4v9.2a6 2 0 0 0 12 0V3.4" />
      <path d="M2 8a6 2 0 0 0 12 0" />
    </svg>
  )
}

export function DatabaseStatusTrigger({
  workDir,
  active,
  onClick
}: {
  workDir: string
  active?: boolean
  onClick?: () => void
}): JSX.Element {
  const { snapshot, error } = useDatabase()
  const [resolved, setResolved] = useState<{ workDir: string; scopeId?: string; error?: string }>()
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let alive = true
    setOpen(false)
    void window.clichilds.databaseResolveScope(workDir).then(scope => {
      if (alive) setResolved({ workDir, scopeId: scope.scopeId })
    }).catch(() => {
      if (alive) setResolved({ workDir, error: '无法读取当前工作目录的数据库关联。' })
    })
    return () => { alive = false }
  }, [workDir])
  const current = resolved?.workDir === workDir ? resolved : undefined
  const problem = current?.error || error || snapshot?.error?.message
  const loading = !current || !snapshot
  const ids = snapshot?.config.scopes.find(scope => scope.scopeId === current?.scopeId)?.connectionIds ?? []
  const connections = snapshot?.config.connections.filter(profile => ids.includes(profile.id)) ?? []
  const status = problem ? '读取失败' : loading ? '加载中…' : `已关联 ${connections.length} 个数据库`
  const title = [workDir, status, ...connections.map(profile => `${profile.name} · ${profile.kind} · ${profile.database || profile.filename}`)].filter(Boolean).join('\n')
  return <>
    <button
      type="button"
      className={`right-rail-btn db-status-trigger ${active ? 'is-active' : ''}`}
      title={title}
      aria-label={`Database：${status}`}
      onClick={onClick ?? (() => setOpen(true))}
    >
      <IconDb />
      <span className="status-count">{problem ? '!' : loading ? '…' : connections.length}</span>
    </button>
    {!onClick && open && (
      <ModalFrame title="Database" className="db-manager-modal" backdropClose onClose={() => setOpen(false)}>
        <ErrorBoundary label="Database 面板">
          <DatabasePageContent workDir={workDir} />
        </ErrorBoundary>
      </ModalFrame>
    )}
  </>
}

/**
 * Database 停靠面板视图：右侧抽屉展开，就地查看与管理数据库关联，非弹窗模式。
 */
export function DatabaseDockContent({
  workDir,
  onClose
}: {
  workDir: string
  onClose: () => void
}): JSX.Element {
  const { snapshot, error } = useDatabase()
  const [resolved, setResolved] = useState<{ workDir: string; scopeId?: string; error?: string }>()
  useEffect(() => {
    let alive = true
    void window.clichilds.databaseResolveScope(workDir).then(scope => {
      if (alive) setResolved({ workDir, scopeId: scope.scopeId })
    }).catch(() => {
      if (alive) setResolved({ workDir, error: '无法读取当前工作目录的数据库关联。' })
    })
    return () => { alive = false }
  }, [workDir])
  const current = resolved?.workDir === workDir ? resolved : undefined
  const problem = current?.error || error || snapshot?.error?.message
  const loading = !current || !snapshot
  const ids = snapshot?.config.scopes.find(scope => scope.scopeId === current?.scopeId)?.connectionIds ?? []
  const connections = snapshot?.config.connections.filter(profile => ids.includes(profile.id)) ?? []
  const statusHint = problem ? '读取失败' : loading ? '加载中…' : `已关联 ${connections.length} 个数据库`

  return (
    <div className="dock-content db-dock">
      <header className="dock-head db-dock-head">
        <div className="dock-head-title">
          <IconDb />
          <b>Database</b>
          <span className="hint">{statusHint}</span>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="dock-tool-btn close"
          onClick={onClose}
          title="收起 Database 面板"
          aria-label="收起 Database 面板"
        >
          ✕
        </button>
      </header>
      <div className="dock-body db-dock-body">
        <ErrorBoundary label="Database 面板">
          <DatabasePageContent workDir={workDir} />
        </ErrorBoundary>
      </div>
    </div>
  )
}

/** Database 待批准申请徽章，支持常规与 44px 窄工具条紧凑形态 */
export function DatabaseBadge({ sessionId, compact }: { sessionId?: string; compact?: boolean }): JSX.Element | null {
  const { snapshot } = useDatabase()
  const requests = snapshot?.requests.filter(r => r.state === 'pending_approval' && (!sessionId || r.sessionId === sessionId)) ?? []
  if (!requests.length) return null
  const label = `DB 待批准 ${requests.length}`
  return (
    <button
      type="button"
      className={`db-badge${compact ? ' compact' : ''}`}
      title={compact ? `处理 Database 审批（${label}）` : '处理 Database 审批'}
      aria-label={label}
      onClick={event => {
        event.stopPropagation()
        showDatabaseRequest(requestKey(requests[0]))
      }}
    >
      {compact ? <span>{requests.length}</span> : label}
    </button>
  )
}

export function DatabaseHost({ activeSessionId, inlineContainer }: { activeSessionId?: string; inlineContainer?: HTMLElement | null }): JSX.Element {
  const { snapshot, error, detailId } = useDatabase()
  const [busy, setBusy] = useState(new Set<string>()), [errors, setErrors] = useState(new Map<string, string>())
  const locks = useRef(new Set<string>()), mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const requests = snapshot?.requests ?? []
  const views: ApprovalViewModel[] = requests.map(request => ({
    id: requestKey(request), contextKey: request.sessionId, title: 'Database：SQL 执行申请',
    sourceLabel: request.sessionLabel, contextItems: [
      { label: '项目', value: request.scopeLabel }, { label: '数据库', value: request.target },
      { label: '会话', value: `${request.sessionLabel} (${request.sessionId})` }, { label: '审批原因', value: request.policyReason }
    ], detailText: `${request.sql}\n\n参数：${JSON.stringify(request.params)}`, reason: request.reason,
    warnings: ['批准仅执行这一次；写入和结构变更可能不可撤销，超时或断连不代表回滚。'],
    pending: request.state === 'pending_approval', status: stateLabels[request.state], expiresAt: request.expiresAt, approveLabel: '批准本次 SQL'
  }))
  async function decide(id: string, decision: 'approve' | 'reject'): Promise<boolean> {
    const request = requests.find(r => requestKey(r) === id)
    if (!request?.nonce || request.state !== 'pending_approval' || locks.current.has(id)) return false
    locks.current.add(id); setBusy(new Set(locks.current))
    try {
      await window.clichilds.database.requestDecide({ sessionId: request.sessionId, requestId: request.requestId, nonce: request.nonce, digest: request.digest, decision })
      return true
    } catch (cause) { if (mounted.current) setErrors(old => new Map(old).set(id, dbError(cause))); return false }
    finally { locks.current.delete(id); if (mounted.current) setBusy(new Set(locks.current)); void refreshDatabase() }
  }
  return <>
    <ApprovalHost views={views} activeContext={activeSessionId} inlineContainer={inlineContainer} detailId={detailId} onOpenDetail={showDatabaseRequest}
      onDecision={decide} busyIds={busy} errors={errors} disabled={!!error || !!snapshot?.error}
      renderOutcome={id => { const request = requests.find(r => requestKey(r) === id); return request ? <Outcome key={`${id}:${request.state}`} sessionId={request.sessionId} requestId={request.requestId} /> : null }} />
    {!detailId && <div className="db-notice"><DatabaseBadge /></div>}
  </>
}
