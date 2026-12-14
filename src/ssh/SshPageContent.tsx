import { useState } from 'react'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { formatLocalDate, ModalFrame } from '../components/approval'
import { useSettings } from '../store'
import { SshConnections } from './Connections'
import { ApprovalPendingBadge } from './SshBadges'
import { pushSshToast, refreshSsh, setSshUi, sshApi, sshError, useSshScope, useSshScopes, useSshStore } from './store'
import { runtimeLabel, SshStoreNotice, sshRequestKey } from './ui'
import './ssh.css'

/**
 * SSH 内容页，由宿主提供菜单和 AppShell；不自动连接或请求授权。
 * 整页与状态栏弹窗共用同一份内容，「新建连接」只在整页标题栏上。
 */
export function SshPageContent({ workDir }: { workDir?: string }): JSX.Element {
  const { cfg, loadError: settingsError } = useSettings()
  const { snapshot, loadError } = useSshStore()
  const dirs = [...new Set([...(cfg?.workDirs ?? []), ...(workDir ? [workDir] : [])])].filter(Boolean)
  const { scopes } = useSshScopes(dirs)
  return <div className="ssh-ui ssh-page">
    <SshStoreNotice />
    {settingsError && <p className="ssh-error" role="alert">工作目录列表读取失败：SSH 连接本身照常可用，但下面勾不了项目。</p>}
    {snapshot && <>
      {loadError && <p className="ssh-warning">状态没同步上，下面显示的是最后一次拿到的信息，请刷新后再操作。</p>}
      <SshConnections snapshot={snapshot} dirs={dirs} scopes={scopes} />
    </>}
  </div>
}

/** 状态栏 SSH 入口的图标：两台叠放的服务器（与左侧菜单 SSH 项同一形状，缩到 16 网格细线） */
function IconSsh(): JSX.Element {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="1.5" y="2.8" width="13" height="5" rx="1.4" />
      <rect x="1.5" y="10.2" width="13" height="5" rx="1.4" />
      <path d="M4.3 5.3h.01M4.3 12.7h.01" />
    </svg>
  )
}

/** 工作台状态入口：始终可打开，持续显示当前项目全部已启用免审批数。支持直接挂接停靠面板 onClick 回调。 */
export function SshStatusTrigger({
  workDir,
  active,
  onClick
}: {
  workDir: string
  active?: boolean
  onClick?: () => void
}): JSX.Element {
  const { snapshot, loadError } = useSshStore()
  const { scope, error } = useSshScope(workDir)
  const [open, setOpen] = useState(false)
  const access = snapshot?.config.scopes.find((item) => item.scopeId === scope?.scopeId)
  const connectionIds = access?.connectionIds ?? []
  const allowCount = connectionIds.filter((id) => snapshot?.config.connections.find((profile) => profile.id === id)?.commandPolicy === 'allow').length
  const runtimes = snapshot?.connections.filter((connection) => connection.scopeId === scope?.scopeId && !!scope) ?? []
  const connected = runtimes.filter((runtime) => runtime.state === 'connected').length
  const unresolved = runtimes.find((runtime) => ['host_key_required', 'auth_required', 'connecting', 'failed'].includes(runtime.state))
  const pending = snapshot?.requests.filter((request) => request.scopeId === scope?.scopeId && request.state === 'pending_approval').length ?? 0
  const running = snapshot?.requests.filter((request) => request.scopeId === scope?.scopeId && ['ready', 'executing'].includes(request.state)).length ?? 0
  const status = loadError || error || snapshot?.error ? '有报错' : connected ? `已连接 ${connected}` : unresolved ? '等待处理' : '未连接'
  return <>
    <span className="ssh-trigger-wrap">
      <button
        className={`right-rail-btn ssh-status-trigger ${active ? 'is-active' : ''} ${allowCount ? 'ssh-warning' : ''}`}
        type="button"
        onClick={onClick ?? (() => setOpen(true))}
        title={`${workDir}\nSSH ${connected}/${connectionIds.length}（已连接/已关联） · ${status} · 等你批准 ${pending} 条 · 正在执行 ${running} 条`}
        aria-label={`SSH：已连接 ${connected} / 已关联 ${connectionIds.length}`}
      >
        <IconSsh />
        <span className="status-count">{connected}/{connectionIds.length}</span>
      </button>
      <ApprovalPendingBadge className="ssh-trigger-alert" />
    </span>
    {!onClick && open && (
      <ModalFrame title="SSH" className="ssh-manager-modal" backdropClose onClose={() => setOpen(false)}>
        <ErrorBoundary label="SSH 面板">
          <SshPageContent workDir={workDir} />
        </ErrorBoundary>
      </ModalFrame>
    )}
  </>
}

/**
 * SSH 停靠面板视图：只列当前项目已关联的服务器，不再把整页连接管理与目录勾选塞进浮框。
 * 与 Database 停靠面板共用一套 dock-resource 结构，两侧内容宽度保持一致。
 */
export function SshDockContent({
  workDir,
  onClose
}: {
  workDir: string
  onClose: () => void
}): JSX.Element {
  const { snapshot, loadError, approvalHistory } = useSshStore()
  const { scope, error, loading: scopeLoading } = useSshScope(workDir)
  const [busyId, setBusyId] = useState('')
  const access = snapshot?.config.scopes.find((item) => item.scopeId === scope?.scopeId)
  const connectionIds = access?.connectionIds ?? []
  const profiles = (snapshot?.config.connections ?? []).filter((profile) => connectionIds.includes(profile.id))
  const problem = loadError || error || snapshot?.error?.message
  const statusHint = problem ? '状态异常' : scopeLoading ? '读取中…' : `已关联 ${profiles.length} 台`

  /** 已连接就直接开终端；没连先连一次，需要密码或指纹时叫出全局认证弹窗 */
  const openTerminal = async (connectionId: string): Promise<void> => {
    if (busyId) return
    setBusyId(connectionId)
    try {
      const latest = await sshApi().getSnapshot()
      const connected = latest.connections.find(
        (runtime) => runtime.connectionId === connectionId && runtime.state === 'connected'
      )
      let runtimeId = connected?.id
      if (!runtimeId) {
        const info = await sshApi().connect({ connectionId })
        if (info.state === 'connected') runtimeId = info.id
        else if (info.state === 'failed') {
          pushSshToast('error', `连接失败：${info.error?.message ?? '请检查地址、端口和登录方式'}`)
          return
        } else {
          const after = await sshApi().getSnapshot()
          const challenge = after.challenges.find((item) => item.runtimeId === info.id)
          if (challenge) setSshUi({ challengeId: challenge.id })
          else pushSshToast('info', '连接还没就绪，请稍后再试')
          return
        }
      }
      const terminal = await sshApi().terminalOpen(runtimeId)
      setSshUi({ terminalId: terminal.id })
    } catch (cause) {
      pushSshToast('error', sshError(cause))
    } finally {
      setBusyId('')
      void refreshSsh()
    }
  }

  return (
    <div className="dock-content ssh-dock">
      <header className="dock-head ssh-dock-head">
        <div className="dock-head-title">
          <IconSsh />
          <b>SSH</b>
          <span className="hint">{statusHint}</span>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="dock-tool-btn close"
          onClick={onClose}
          title="收起 SSH 面板"
          aria-label="收起 SSH 面板"
        >
          ✕
        </button>
      </header>
      <div className="dock-body ssh-dock-body">
        <ErrorBoundary label="SSH 面板">
          {problem && <p className="dock-error" role="alert">{problem}</p>}
          {scopeLoading && !problem && <p className="dock-empty">正在读取项目关联的 SSH 服务器…</p>}
          {!snapshot && !problem && !scopeLoading && <p className="dock-empty">正在读取 SSH 状态…</p>}
          {snapshot && !problem && !scopeLoading && profiles.length === 0 && (
            <div className="dock-empty">
              <p>当前项目还没有关联 SSH 服务器。</p>
              <p className="hint">到「SSH 主机」页把服务器关联到这个项目；这里只显示已关联的服务器。</p>
            </div>
          )}
          <div className="dock-resource-list">
            {profiles.map((profile) => {
              const runtimes = snapshot?.connections.filter((runtime) => runtime.connectionId === profile.id) ?? []
              const connected = runtimes.some((runtime) => runtime.state === 'connected')
              const unresolved = runtimes.find((runtime) =>
                ['connecting', 'auth_required', 'host_key_required', 'failed'].includes(runtime.state)
              )
              const pending = snapshot?.requests.filter(
                (request) =>
                  request.connectionId === profile.id &&
                  request.scopeId === scope?.scopeId &&
                  request.state === 'pending_approval'
              ) ?? []
              const stateText = connected ? '已连接' : unresolved ? runtimeLabel(unresolved.state) : '未连接'
              const stateClass = connected ? 'is-on' : unresolved?.state === 'failed' ? 'is-err' : ''
              return (
                <div className="dock-resource-group" key={profile.id}>
                  <div className="dock-resource" title={`${profile.username}@${profile.host}:${profile.port}`}>
                    <span className="dock-resource-icon"><IconSsh /></span>
                    <div className="dock-resource-main">
                      <div className="dock-resource-title">
                        <b>{profile.name}</b>
                        <span className={`dock-resource-state ${stateClass}`}>{stateText}</span>
                        {pending.length > 0 && <span className="dock-resource-tag">待批准 {pending.length}</span>}
                      </div>
                      <div className="dock-resource-sub">
                        {profile.username}@{profile.host}:{profile.port}
                        {profile.environment ? ` · ${profile.environment}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="dock-resource-btn"
                      disabled={!!busyId}
                      onClick={() => void openTerminal(profile.id)}
                    >
                      {busyId === profile.id ? '连接中…' : '打开终端'}
                    </button>
                  </div>
                  {pending.length > 0 && (
                    <div className="dock-approval-list">
                      {pending.map((request) => (
                        <button
                          key={sshRequestKey(request)}
                          type="button"
                          className="dock-approval"
                          title={`查看并审批这条 SSH 命令：${request.command}`}
                          onClick={() => setSshUi({ approvalId: sshRequestKey(request) })}
                        >
                          <span className="dock-approval-text">{request.command}</span>
                          <span className="dock-approval-meta">
                            {request.sessionLabel}
                            {request.expiresAt !== undefined ? ` · ${formatLocalDate(request.expiresAt)} 前有效` : ''}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
          <section className="unit-card ssh-history-card ssh-ui" aria-label="历史审批记录">
            <div className="ssh-card-head">
              <span className="ssh-icon-box" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M2.5 8a5.5 5.5 0 1 0 1.7-4M2.5 2.5V6H6" />
                  <path d="M8 5v3.3l2 1.2" />
                </svg>
              </span>
              <div className="ssh-card-title">
                <b>历史审批记录</b>
                <span className="ssh-card-sub">本次运行 {approvalHistory.length} 条 · 重启清空</span>
              </div>
            </div>
            <div className="ssh-card-body">
              {approvalHistory.length === 0 ? (
                <p className="ssh-muted">本次运行暂无记录。批准或拒绝 SSH 命令后会显示在这里。</p>
              ) : (
                <ul className="ssh-history-list">
                  {approvalHistory.map((entry) => (
                    <li className="ssh-history-item" key={entry.key}>
                      <div className="ssh-history-main">
                        <span className="ssh-history-cmd" title={entry.command}>{entry.command}</span>
                        <span className="ssh-history-meta">
                          {entry.sessionLabel} · {entry.target}
                        </span>
                      </div>
                      <span className={`ssh-state-tag ${entry.decision === 'approve' ? 'ssh-state-ok' : 'ssh-state-err'}`}>
                        {entry.decision === 'approve' ? '已批准' : '已拒绝'}
                      </span>
                      <time className="ssh-history-time" dateTime={new Date(entry.decidedAt).toISOString()}>
                        {formatLocalDate(entry.decidedAt)}
                      </time>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        </ErrorBoundary>
      </div>
    </div>
  )
}
