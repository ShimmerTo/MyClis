import { useEffect, useState } from 'react'
import type { CliId, CliStatus } from '@shared/types'
import { adoptCliStatus, refreshCliStatuses } from '../store'
import { ipcErrorText } from '../notes'
import { toastOk } from './ToastHost'
import { ConfirmDialog } from './ConfirmDialog'

const pending = new Set<CliId>()
const listeners = new Set<() => void>()
const notify = (): void => { for (const listener of listeners) listener() }

/** 发行版里没有可用的 Linux 版 Node.js/npm：装 CLI 前必须先把 Node 装上，否则 npm 那步一定空跑 */
function needsNode(status: CliStatus): boolean {
  return !status.installed && (status.nodeState === 'missing' || status.nodeState === 'shim')
}

export function CliManagement({ status }: { status: CliStatus }): JSX.Element {
  const [, update] = useState(0)
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(false)
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    const listener = (): void => update((value) => value + 1)
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }, [])
  const busy = pending.has(status.id)
  const withNode = needsNode(status)
  const distroName = status.envLabel?.replace(/^WSL · /, '') || '该发行版'
  const run = async (): Promise<void> => {
    if (pending.has(status.id)) return
    pending.add(status.id); notify(); setError('')
    try {
      if (withNode) {
        const result = await window.clichilds.cliNodeInstall({ cli: status.id })
        if (result.cli) adoptCliStatus(result.cli)
        else await refreshCliStatuses()
        toastOk(result.cli ? `Node.js ${result.version} 已就位 · ${result.cli.label} 当前版本：${result.cli.version ?? '未识别'}` : `Node.js ${result.version} 已装进 ${distroName}`)
        return
      }
      const result = await window.clichilds.cliManage({ cli: status.id, action: status.installed ? 'upgrade' : 'install' })
      adoptCliStatus(result)
      toastOk(`${result.label} 当前版本：${result.version ?? '未识别'}`)
    } catch (error) {
      setError(ipcErrorText(error))
    } finally {
      pending.delete(status.id); notify()
    }
  }
  const manage = (): void => {
    if (busy) return
    // 要动用户发行版里的 rc 文件和 PATH，先问一句再执行
    if (withNode) setConfirming(true)
    else void run()
  }
  return <div className="cli-management">
    <span>{status.envUnavailable ? '环境不可达（WSL 未就绪）' : status.version ? `当前 ${status.version}` : status.installed ? '当前版本未知' : '未安装'}</span>
    {status.latestVersion && !status.envUnavailable && <span className="hint">最新 {status.latestVersion}</span>}
    {status.canManage !== false && !status.envUnavailable && (!status.installed || status.updateAvailable || busy) && <button type="button" className={status.installed ? 'link cli-action' : undefined}
      disabled={busy || checking} aria-busy={busy} aria-label={busy ? '正在安装或升级' : status.installed ? '升级' : withNode ? '安装 Node.js 并安装' : '安装'}
      onClick={manage} title={withNode ? `先在 ${distroName} 内装好 Linux 版 Node.js，再安装本 CLI` : '点击后安装或升级此类 CLI，现有会话不关闭'}>
      {busy ? <span className="cli-action-spinner" aria-hidden="true" /> : status.installed ? '升级' : withNode ? '安装 Node.js 并安装' : '安装'}
    </button>}
    {(status.envUnavailable || checking || error || status.updateError || !status.latestVersion) && <button type="button" className="link cli-action"
      disabled={busy || checking} aria-busy={checking} aria-label={checking ? '正在重新检测' : '重新检测'} onClick={() => {
        setChecking(true)
        setError('')
        void refreshCliStatuses({ force: true }).catch((error: unknown) => setError(ipcErrorText(error))).finally(() => setChecking(false))
      }}>
      {checking ? <span className="cli-action-spinner" aria-hidden="true" /> : '重新检测'}
    </button>}
    {(error || status.updateError) && <span className="error">{error || status.updateError}</span>}
    {confirming && <ConfirmDialog title={`在 ${distroName} 内安装 Node.js`} confirmText="安装"
      onConfirm={() => { setConfirming(false); void run() }} onCancel={() => setConfirming(false)}>
      <p>{nodeInstallNotice(distroName, status.label)}</p>
      <ul>
        <li>先用官方 install.sh 在发行版内装上 nvm（落到 <code>~/.nvm</code>），再由 <code>nvm install --lts</code> 装 Node LTS；不装系统包、不需要 sudo</li>
        <li>发行版里若已有一份能用的 Linux 版 node（比如你自己按官方流程装过），直接沿用，一份字节都不下载</li>
        <li>nvm 自己往 <code>~/.bashrc</code> 补齐加载语句，我们不追加 rc 段落，也不改动 npm prefix</li>
        <li>Node 验收通过后接着安装 {status.label}</li>
      </ul>
      <p>已经开着的 {distroName} 终端不会自动刷新 PATH，要新开一个才认得 node。</p>
    </ConfirmDialog>}
  </div>
}

/** 环境级提示：发行版里没有可用 Node.js 时，在 CLI 面板顶部给一个「安装 Node.js」入口（不带 CLI，只修工具链） */
export function WslNodeRow({ clis }: { clis: CliStatus[] }): JSX.Element | null {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirming, setConfirming] = useState(false)
  const unavailable = clis.some((item) => item.envUnavailable)
  if (unavailable) {
    const distroName = clis.find((item) => item.envLabel)?.envLabel?.replace(/^WSL · /, '') || 'WSL'
    return <div className="cli-management">
      <span>{`无法连接 ${distroName}，WSL 可能尚未启动或正在冷启动。启动 WSL 后点击「重新检测」刷新。`}</span>
    </div>
  }
  const broken = clis.filter((item) => item.nodeState === 'missing' || item.nodeState === 'shim')
  if (broken.length === 0) return null
  const distroName = clis.find((item) => item.envLabel)?.envLabel?.replace(/^WSL · /, '') || '该发行版'
  const install = async (): Promise<void> => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const result = await window.clichilds.cliNodeInstall({})
      await refreshCliStatuses()
      toastOk(`Node.js ${result.version} 已装进 ${distroName}`)
    } catch (error) {
      setError(ipcErrorText(error))
    } finally {
      setBusy(false)
    }
  }
  return <div className="cli-management">
    <span>{`${distroName} 内没有可用的 Linux 版 Node.js/npm，面板里的 CLI 都装不上`}</span>
    <button type="button" className="link cli-action" disabled={busy} aria-busy={busy} aria-label={busy ? '正在安装 Node.js' : '安装 Node.js'}
      onClick={() => setConfirming(true)}>
      {busy ? <span className="cli-action-spinner" aria-hidden="true" /> : '安装 Node.js'}
    </button>
    {error && <span className="error">{error}</span>}
    {confirming && <ConfirmDialog title={`在 ${distroName} 内安装 Node.js`} confirmText="安装"
      onConfirm={() => { setConfirming(false); void install() }} onCancel={() => setConfirming(false)}>
      <p>{nodeInstallNotice(distroName)}</p>
      <ul>
        <li>先用官方 install.sh 在发行版内装上 nvm（落到 <code>~/.nvm</code>），再由 <code>nvm install --lts</code> 装 Node LTS；不装系统包、不需要 sudo</li>
        <li>发行版里若已有一份能用的 Linux 版 node（比如你自己按官方流程装过），直接沿用，一份字节都不下载</li>
        <li>nvm 自己往 <code>~/.bashrc</code> 补齐加载语句，我们不追加 rc 段落，也不改动 npm prefix</li>
      </ul>
      <p>已经开着的 {distroName} 终端不会自动刷新 PATH，要新开一个才认得 node。</p>
    </ConfirmDialog>}
  </div>
}

/** 确认弹窗开头那句为什么绕不过去：有 cli 时说明会接着装它，没有就只修工具链 */
function nodeInstallNotice(distroName: string, cliLabel?: string): string {
  return cliLabel
    ? `${distroName} 内没有可用的 Linux 版 Node.js/npm，直接装 ${cliLabel} 只会空跑一次 npm。本次会：`
    : `${distroName} 内没有可用的 Linux 版 Node.js/npm，装不上任何需要 npm 的 CLI。本次会：`
}
