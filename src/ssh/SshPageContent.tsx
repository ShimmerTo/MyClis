import { useState } from 'react'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { ModalFrame } from '../components/approval'
import { useSettings } from '../store'
import { SshConnections } from './Connections'
import { useSshScope, useSshScopes, useSshStore } from './store'
import { SshStoreNotice } from './ui'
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
 * SSH 停靠面板视图：右侧栏内嵌展开，非弹窗模式，支持实时调宽与就地操作。
 */
export function SshDockContent({
  workDir,
  onClose
}: {
  workDir: string
  onClose: () => void
}): JSX.Element {
  const { snapshot, loadError } = useSshStore()
  const { scope, error } = useSshScope(workDir)
  const access = snapshot?.config.scopes.find((item) => item.scopeId === scope?.scopeId)
  const connectionIds = access?.connectionIds ?? []
  const runtimes = snapshot?.connections.filter((connection) => connection.scopeId === scope?.scopeId && !!scope) ?? []
  const connected = runtimes.filter((runtime) => runtime.state === 'connected').length
  const statusHint = loadError || error || snapshot?.error ? '状态异常' : `已连接 ${connected} / 已关联 ${connectionIds.length}`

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
          <SshPageContent workDir={workDir} />
        </ErrorBoundary>
      </div>
    </div>
  )
}
