import { useEffect, useRef, useState } from 'react'
import type { DbProfile, DbResult } from '@shared/database'
import { ApprovalHost, ModalFrame, type ApprovalViewModel } from '../components/approval'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { kindLabels } from './ConnectionEditor'
import { DatabasePageContent } from './DatabasePage'
import DatabaseManager from './DatabaseManager'
import DbKindIcon from './DbKindIcon'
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
 * Database 停靠面板视图：只列当前项目已关联的数据库，不再把整页连接管理塞进浮框。
 * 与 SSH 停靠面板共用一套 dock-resource 结构，两侧内容宽度保持一致。
 */
export function DatabaseDockContent({
  workDir,
  onClose
}: {
  workDir: string
  onClose: () => void
}): JSX.Element {
  const { snapshot, error } = useDatabase()
  const [resolved, setResolved] = useState<{ workDir: string; scopeId?: string; label?: string; error?: string }>()
  const [busyId, setBusyId] = useState('')
  const [testError, setTestError] = useState('')
  const [managerId, setManagerId] = useState<string>()
  useEffect(() => {
    let alive = true
    setManagerId(undefined)
    void window.clichilds.databaseResolveScope(workDir).then(scope => {
      if (alive) setResolved({ workDir, scopeId: scope.scopeId, label: scope.label })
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
  const statusHint = problem ? '状态异常' : loading ? '读取中…' : `已关联 ${connections.length} 个`
  const manager = snapshot?.config.connections.find(profile => profile.id === managerId)

  /** 测试连接沿用整页同一口径：结果落在快照 tests 里，刷新后回显 */
  const testConnection = async (profile: DbProfile): Promise<void> => {
    if (busyId) return
    setBusyId(profile.id)
    setTestError('')
    try {
      await window.clichilds.database.testConnection(profile.id)
    } catch (cause) {
      setTestError(`${profile.name}：${dbError(cause)}`)
    } finally {
      setBusyId('')
      void refreshDatabase()
    }
  }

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
          {problem && <p className="dock-error" role="alert">{problem}</p>}
          {testError && <p className="dock-error" role="alert">测试连接失败：{testError}</p>}
          {loading && !problem && <p className="dock-empty">正在读取数据库关联…</p>}
          {snapshot && current && connections.length === 0 && !problem && (
            <div className="dock-empty">
              <p>当前项目还没有关联数据库。</p>
              <p className="hint">到「Database」页把连接关联到这个项目；这里只显示已关联的数据库。</p>
            </div>
          )}
          <div className="dock-resource-list">
            {connections.map(profile => {
              const test = snapshot?.tests.find(item => item.connectionId === profile.id)
              const pending = snapshot?.requests.filter(
                request =>
                  request.connectionId === profile.id &&
                  request.scopeLabel === current?.label &&
                  request.state === 'pending_approval'
              ) ?? []
              const endpoint = profile.kind === 'sqlite'
                ? profile.filename
                : `${profile.host}:${profile.port} / ${profile.database}`
              return (
                <div className="dock-resource-group" key={profile.id}>
                  <div className="dock-resource" title={endpoint}>
                    <span className="dock-resource-icon"><DbKindIcon kind={profile.kind} /></span>
                    <div className="dock-resource-main">
                      <div className="dock-resource-title">
                        <b>{profile.name}</b>
                        <span className="dock-resource-state">{kindLabels[profile.kind]}</span>
                        {test && (
                          <span className={`dock-resource-state ${test.ok ? 'is-on' : 'is-err'}`}>
                            {test.ok ? `${test.durationMs} ms` : '连接失败'}
                          </span>
                        )}
                        {pending.length > 0 && <span className="dock-resource-tag">待批准 {pending.length}</span>}
                      </div>
                      <div className="dock-resource-sub">{endpoint}</div>
                    </div>
                    <div className="dock-resource-actions">
                      <button
                        type="button"
                        className="dock-resource-btn"
                        disabled={!!busyId}
                        onClick={() => void testConnection(profile)}
                      >
                        {busyId === profile.id ? '测试中…' : '测试'}
                      </button>
                      <button
                        type="button"
                        className="dock-resource-btn"
                        disabled={!!busyId}
                        onClick={() => setManagerId(profile.id)}
                      >
                        管理
                      </button>
                    </div>
                  </div>
                  {pending.length > 0 && (
                    <div className="dock-approval-list">
                      {pending.map(request => (
                        <button
                          key={requestKey(request)}
                          type="button"
                          className="dock-approval"
                          title={`查看并审批这条 SQL：${request.sql}`}
                          onClick={() => showDatabaseRequest(requestKey(request))}
                        >
                          <span className="dock-approval-text">{request.sql}</span>
                          <span className="dock-approval-meta">{request.sessionLabel} · 待批准</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </ErrorBoundary>
      </div>
      {manager && snapshot && (
        <ModalFrame title={manager.name} className="db-manager-modal" backdropClose onClose={() => setManagerId(undefined)}>
          <ErrorBoundary label="Database 管理面板">
            <DatabaseManager key={`${manager.id}:${manager.revision}`} profile={manager} onBack={() => setManagerId(undefined)} />
          </ErrorBoundary>
        </ModalFrame>
      )}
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

export function DatabaseHost(): JSX.Element {
  const { snapshot, error, detailId } = useDatabase()
  const [busy, setBusy] = useState(new Set<string>()), [errors, setErrors] = useState(new Map<string, string>())
  const locks = useRef(new Set<string>()), mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const requests = snapshot?.requests ?? []
  const views: ApprovalViewModel[] = requests.map(request => ({
    id: requestKey(request), title: 'Database：SQL 执行申请',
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
    <ApprovalHost source="database" views={views} detailId={detailId} onOpenDetail={showDatabaseRequest}
      onDecision={decide} busyIds={busy} errors={errors} disabled={!!error || !!snapshot?.error}
      renderOutcome={id => { const request = requests.find(r => requestKey(r) === id); return request ? <Outcome key={`${id}:${request.state}`} sessionId={request.sessionId} requestId={request.requestId} /> : null }} />
    {!detailId && <div className="db-notice"><DatabaseBadge /></div>}
  </>
}
