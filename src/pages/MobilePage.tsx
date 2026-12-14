import { useEffect, useState } from 'react'
import type { MobileInfo, MobileTunnelState } from '@shared/types'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { UrlPreview } from '../components/UrlPreview'
import { toastOk, toastFail } from '../components/ToastHost'
import { ipcErrorText } from '../notes'
import { saveConfig, useSettings } from '../store'

type MobileIconName = 'signal' | 'link' | 'cloud' | 'sliders' | 'key' | 'device'

/** 页内小图标：与其它 Octop 页一致，1.8 描边、跟随 currentColor */
function MobileIcon({ name }: { name: MobileIconName }): JSX.Element {
  const paths: Record<MobileIconName, JSX.Element> = {
    signal: (
      <>
        <path d="M5 12.55a11 11 0 0 1 14 0" />
        <path d="M8.5 16.1a6 6 0 0 1 7 0" />
        <circle cx="12" cy="20" r="0.6" fill="currentColor" />
      </>
    ),
    link: (
      <>
        <path d="M10.5 13.5a4.5 4.5 0 0 0 6.36 0l2.12-2.12a4.5 4.5 0 0 0-6.36-6.36l-1.06 1.06" />
        <path d="M13.5 10.5a4.5 4.5 0 0 0-6.36 0L5.02 12.62a4.5 4.5 0 0 0 6.36 6.36l1.06-1.06" />
      </>
    ),
    cloud: <path d="M17.5 19a4.5 4.5 0 0 0 .53-8.97A6 6 0 0 0 6.2 9.6 4.25 4.25 0 0 0 6.75 19h10.75z" />,
    sliders: (
      <>
        <line x1="4" y1="8" x2="20" y2="8" />
        <line x1="4" y1="16" x2="20" y2="16" />
        <circle cx="9" cy="8" r="2" />
        <circle cx="15" cy="16" r="2" />
      </>
    ),
    key: (
      <>
        <circle cx="8" cy="15" r="4" />
        <path d="m11 12 8-8" />
        <path d="m15.5 5.5 3 3" />
        <path d="m13 8 2.5 2.5" />
      </>
    ),
    device: (
      <>
        <rect x="7" y="2.5" width="10" height="19" rx="2.5" />
        <line x1="10.5" y1="18.5" x2="13.5" y2="18.5" />
      </>
    )
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  )
}

/** 开关：真实 checkbox 藏在视觉轨道下，保留键盘聚焦与空格切换（与定时任务页同款） */
function MobileSwitch(props: { checked: boolean; title: string; onChange: (checked: boolean) => void }): JSX.Element {
  return (
    <label className={`oc-mobile-switch${props.checked ? ' on' : ''}`} title={props.title}>
      <input
        type="checkbox"
        checked={props.checked}
        aria-label={props.title}
        onChange={(e) => props.onChange(e.target.checked)}
      />
      <span className="oc-mobile-switch-track" aria-hidden="true" />
    </label>
  )
}

/**
 * 「更多 · 手机端」设置页：展示移动端服务状态与带口令的访问地址，编辑固定端口 / 自定义域名 / 服务开关，
 * 重置访问口令，并在应用内 iframe 预览移动端页面。页头直接落在页面上，表单扁平克制。
 */
export default function MobilePage({ onNav }: { onNav: (v: View) => void }): JSX.Element {
  const { cfg } = useSettings()
  const [info, setInfo] = useState<MobileInfo | null>(null)
  const [tunnel, setTunnel] = useState<MobileTunnelState | null>(null)
  const [port, setPort] = useState('')
  const [host, setHost] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [confirmReset, setConfirmReset] = useState(false)

  const refresh = (): void => {
    void window.clichilds.mobileInfo().then(setInfo).catch((error: unknown) => toastFail(ipcErrorText(error)))
  }
  const refreshTunnel = (): void => {
    void window.clichilds.mobileTunnelInfo().then(setTunnel).catch((error: unknown) => toastFail(ipcErrorText(error)))
  }
  useEffect(() => {
    refresh()
    refreshTunnel()
    const offStatus = window.clichilds.onMobileStatusChanged(refresh)
    // 下载进度 / 地址就绪 / 进程退出都会推过来，直接覆盖本地快照
    const offTunnel = window.clichilds.onMobileTunnelChanged(setTunnel)
    return () => {
      offStatus()
      offTunnel()
    }
  }, [])
  // 配置由主进程保存后整份广播回来：回填表单，避免用户逐字编辑时被轮询覆盖
  useEffect(() => {
    if (!cfg) return
    setPort(String(cfg.mobile.port))
    setHost(cfg.mobile.host)
    setEnabled(cfg.mobile.enabled)
  }, [cfg?.mobile.port, cfg?.mobile.host, cfg?.mobile.enabled])

  // 预览固定走 127.0.0.1：本机访问自己的局域网 IP 可能被防火墙 / 环回策略拦（docs 记过网关 IP 超时）
  const previewUrl = info
    ? `http://127.0.0.1:${info.port}/?token=${encodeURIComponent(info.token)}`
    : ''
  const allUrls = info ? [...info.lanUrls, ...(info.customUrl ? [info.customUrl] : [])] : []
  const statusText = info
    ? info.ok
      ? '服务运行中'
      : info.error
        ? `启动失败：${info.error}`
        : '服务已关闭'
    : '读取中…'
  const hasError = Boolean(info && !info.ok && info.error)

  const copy = (text: string): void => {
    void navigator.clipboard.writeText(text)
      .then(() => toastOk('已复制'))
      .catch(() => toastFail('复制失败'))
  }

  const save = async (): Promise<void> => {
    if (!cfg) return
    const parsed = Number(port)
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      toastFail('端口需为 1024 ~ 65535 的整数')
      return
    }
    try {
      await saveConfig({ ...cfg, mobile: { ...cfg.mobile, port: parsed, host: host.trim(), enabled } })
      toastOk('已保存，服务按新配置重启')
      refresh()
    } catch (error) {
      toastFail(ipcErrorText(error))
    }
  }

  const resetToken = async (): Promise<void> => {
    setConfirmReset(false)
    try {
      await window.clichilds.mobileResetToken()
      toastOk('口令已重置，旧链接立即失效')
      refresh()
      // 公网链接里的 token 也要立刻换成新的，否则复制出去的是失效链接
      refreshTunnel()
    } catch (error) {
      toastFail(ipcErrorText(error))
    }
  }

  const tunnelEnabled = cfg?.mobile.tunnel?.enabled === true
  const tunnelBusy = tunnel?.phase === 'downloading' || tunnel?.phase === 'starting'
  const tunnelStarting = tunnel?.phase === 'starting'
  const tunnelRunningNow = tunnel?.phase === 'running'
  // 服务没起来时隧道指向空端口，必然 502：按钮禁用，避免用户反复点
  const serviceDown = Boolean(info && !info.ok)
  const tunnelText = !tunnel
    ? '读取中…'
    : tunnel.phase === 'downloading'
      ? `正在下载 ${Math.round(tunnel.progress * 100)}%`
      : tunnel.phase === 'starting'
        ? '正在建立隧道…'
        : tunnel.phase === 'running'
          ? '运行中'
          : tunnel.phase === 'error'
            ? '启动失败'
            : tunnel.installed
              ? '已安装，未运行'
              : '未安装'

  /** 「随应用启动」开关：立即落盘，主进程保存后会同步启停隧道 */
  const saveTunnelEnabled = async (next: boolean): Promise<void> => {
    if (!cfg) return
    try {
      await saveConfig({ ...cfg, mobile: { ...cfg.mobile, tunnel: { enabled: next } } })
      toastOk(next ? '已开启：应用启动时自动运行穿透' : '已关闭：应用启动时不再自动穿透')
    } catch (error) {
      toastFail(ipcErrorText(error))
    }
  }

  /** 安装即视为要用：先落盘「随应用启动」，装完由主进程直接拉起一次 */
  const installTunnel = async (): Promise<void> => {
    if (!cfg) return
    try {
      if (!tunnelEnabled) {
        await saveConfig({ ...cfg, mobile: { ...cfg.mobile, tunnel: { enabled: true } } })
      }
      const next = await window.clichilds.mobileTunnelInstall()
      setTunnel(next)
      if (next.error) toastFail(next.error)
      else toastOk(next.phase === 'running' ? '已安装并启动穿透' : 'cloudflared 已安装')
    } catch (error) {
      toastFail(ipcErrorText(error))
    }
  }

  const startTunnelNow = async (): Promise<void> => {
    try {
      const next = await window.clichilds.mobileTunnelStart()
      setTunnel(next)
      if (next.error) toastFail(next.error)
    } catch (error) {
      toastFail(ipcErrorText(error))
    }
  }

  const stopTunnelNow = async (): Promise<void> => {
    try {
      setTunnel(await window.clichilds.mobileTunnelStop())
    } catch (error) {
      toastFail(ipcErrorText(error))
    }
  }

  const statusTag = info?.ok ? 'ok' : hasError ? 'err' : 'off'
  const tunnelTag = tunnel?.phase === 'running' ? 'ok' : tunnel?.phase === 'error' ? 'err'
    : tunnelBusy ? 'info' : 'off'

  return (
    <AppShell
      view="mobile"
      onNav={onNav}
      title="手机端"
      desc="在局域网内用手机查看运行中的 CLI 任务与便签，并可发布、终止任务"
    >
      <div className="oc-mobile-page">
        <div className="oc-mobile-grid">
          <div className="oc-mobile-col">
            {/* 服务状态 */}
            <section className="oc-mobile-card">
              <div className="oc-mobile-card-head">
                <span className="oc-icon-box"><MobileIcon name="signal" /></span>
                <div className="oc-card-head-main">
                  <h3>服务状态</h3>
                  <div className="sub">手机与电脑需处于同一局域网</div>
                </div>
                <span className={`oc-tag ${statusTag}`}>
                  <i className={`oc-dot ${statusTag}`} aria-hidden="true" />
                  {statusText}
                </span>
              </div>
              <div className="oc-mobile-card-body">
                <div className="oc-mobile-meta">
                  <span>监听端口<b>{info ? info.port : '—'}</b></span>
                  <span className="oc-mobile-meta-sep" aria-hidden="true" />
                  <span>可用地址<b>{allUrls.length}</b></span>
                  <span className="oc-mobile-meta-sep" aria-hidden="true" />
                  <span>服务开关<b>{enabled ? '已启用' : '已关闭'}</b></span>
                </div>
                <p className="oc-mobile-hint">
                  Windows 防火墙需放行 MyClis 的入站连接。地址里的口令等同操作权限，请妥善保管。
                </p>
              </div>
            </section>

            {/* 访问地址 */}
            <section className="oc-mobile-card">
              <div className="oc-mobile-card-head">
                <span className="oc-icon-box"><MobileIcon name="link" /></span>
                <div className="oc-card-head-main">
                  <h3>访问地址</h3>
                  <div className="sub">在手机浏览器打开，口令已拼在链接里</div>
                </div>
                <span className="oc-badge-num">{allUrls.length}</span>
              </div>
              <div className="oc-mobile-card-body">
                {allUrls.length === 0 ? (
                  <p className="oc-mobile-hint">服务未就绪，暂无可用地址。</p>
                ) : (
                  <div className="oc-mobile-urls">
                    {allUrls.map((url) => (
                      <div className="oc-mobile-url" key={url}>
                        <code title={url}>{url}</code>
                        <button type="button" className="oc-btn" onClick={() => copy(url)}>复制</button>
                      </div>
                    ))}
                  </div>
                )}
                <p className="oc-mobile-hint">
                  多个网卡会列出多个地址，手机上打不通时换另一个试试；自定义域名需由局域网 DNS / hosts 指向本机。
                </p>
              </div>
            </section>

            {/* 页面预览 */}
            <section className="oc-mobile-card">
              <div className="oc-mobile-card-head">
                <span className="oc-icon-box"><MobileIcon name="device" /></span>
                <div className="oc-card-head-main">
                  <h3>页面预览</h3>
                  <div className="sub">与本机服务同源，改动即时可见</div>
                </div>
              </div>
              {previewUrl ? (
                <div className="oc-mobile-card-body flush oc-mobile-preview">
                  <UrlPreview url={previewUrl} title="手机端页面预览" />
                </div>
              ) : (
                <div className="oc-mobile-card-body">
                  <p className="oc-mobile-hint">服务未就绪，暂不能预览。</p>
                </div>
              )}
            </section>
          </div>

          <div className="oc-mobile-col">
            {/* 内网穿透 */}
            <section className="oc-mobile-card">
              <div className="oc-mobile-card-head">
                <span className="oc-icon-box"><MobileIcon name="cloud" /></span>
                <div className="oc-card-head-main">
                  <h3>内网穿透</h3>
                  <div className="sub">跨局域网时映射到公网，免登录、随机域名</div>
                </div>
                <span className={`oc-tag ${tunnelTag}`} title={tunnel?.phase === 'error' ? tunnel.error : undefined}>
                  <i className={`oc-dot ${tunnelTag}`} aria-hidden="true" />
                  {tunnelText}
                </span>
              </div>
              <div className="oc-mobile-card-body">
                {tunnel?.phase === 'error' && tunnel.error ? (
                  <p className="oc-mobile-err" role="alert">{tunnel.error}</p>
                ) : null}
                {tunnel?.publicUrl ? (
                  <div className="oc-mobile-urls">
                    <div className="oc-mobile-url">
                      <code title={tunnel.publicUrl}>{tunnel.publicUrl}</code>
                      <button type="button" className="oc-btn" onClick={() => copy(tunnel.publicUrl)}>复制</button>
                    </div>
                  </div>
                ) : null}
                {tunnel?.phase === 'downloading' ? (
                  <div
                    className="oc-mobile-progress"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(tunnel.progress * 100)}
                  >
                    <div style={{ width: `${Math.round(tunnel.progress * 100)}%` }} />
                  </div>
                ) : null}
                <div className="oc-mobile-actions">
                  {tunnel && !tunnel.installed && !tunnelBusy ? (
                    <button type="button" className="oc-btn-primary" disabled={serviceDown} onClick={() => void installTunnel()}>安装并启动</button>
                  ) : null}
                  {tunnel?.installed && !tunnelRunningNow && !tunnelBusy ? (
                    <button type="button" className="oc-btn-primary" disabled={serviceDown} onClick={() => void startTunnelNow()}>启动穿透</button>
                  ) : null}
                  {tunnelRunningNow || tunnelStarting ? (
                    <button type="button" className="oc-btn" onClick={() => void stopTunnelNow()}>{tunnelStarting ? '取消启动' : '停止穿透'}</button>
                  ) : null}
                  <button
                    type="button"
                    className="oc-btn"
                    onClick={() => void window.clichilds.externalOpen('https://trycloudflare.com/#install')}
                  >
                    安装说明
                  </button>
                </div>
                {serviceDown ? (
                  <p className="oc-mobile-hint">手机端服务未运行，先在下方的「设置」里启用并保存，再启动穿透。</p>
                ) : null}
                <div className="oc-mobile-switch-row">
                  <span className="k">
                    随应用启动自动运行
                    <small>重启后域名会变；应用退出时隧道自动关闭</small>
                  </span>
                  <MobileSwitch
                    checked={tunnelEnabled}
                    title="随应用启动自动运行内网穿透"
                    onChange={(v) => void saveTunnelEnabled(v)}
                  />
                </div>
                <p className="oc-mobile-hint">
                  cloudflared 下载到应用数据目录；公网地址里的口令等同操作权限，不要转发给无关的人。
                </p>
              </div>
            </section>

            {/* 设置 */}
            <section className="oc-mobile-card">
              <div className="oc-mobile-card-head">
                <span className="oc-icon-box"><MobileIcon name="sliders" /></span>
                <div className="oc-card-head-main">
                  <h3>设置</h3>
                  <div className="sub">保存后服务按新配置重启</div>
                </div>
              </div>
              <div className="oc-mobile-card-body">
                <label className="oc-mobile-field">
                  <span>端口<small>尽量固定；被占用时启动失败，菜单会亮红点</small></span>
                  <input
                    className="oc-mobile-input"
                    type="number"
                    min={1024}
                    max={65535}
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                  />
                </label>
                <label className="oc-mobile-field">
                  <span>自定义域名<small>可选，仅用于生成链接文案，不改监听地址</small></span>
                  <input
                    className="oc-mobile-input"
                    type="text"
                    placeholder="如 myclis.local"
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                  />
                </label>
                <div className="oc-mobile-switch-row">
                  <span className="k">
                    启用服务
                    <small>关闭后手机端页面与接口立即不可访问</small>
                  </span>
                  <MobileSwitch checked={enabled} title="启用手机端服务" onChange={setEnabled} />
                </div>
                <div className="oc-mobile-actions">
                  <button type="button" className="oc-btn-primary" disabled={!cfg} onClick={() => void save()}>保存并重启</button>
                </div>
              </div>
            </section>

            {/* 访问口令 */}
            <section className="oc-mobile-card">
              <div className="oc-mobile-card-head">
                <span className="oc-icon-box"><MobileIcon name="key" /></span>
                <div className="oc-card-head-main">
                  <h3>访问口令</h3>
                  <div className="sub">等同操作权限，请勿外传</div>
                </div>
              </div>
              <div className="oc-mobile-card-body">
                <div className="oc-mobile-url">
                  <code title={info?.token}>{info?.token || '读取中…'}</code>
                  <button type="button" className="oc-btn-soft" onClick={() => info && copy(info.token)}>复制</button>
                  <button type="button" className="oc-btn danger" onClick={() => setConfirmReset(true)}>重置</button>
                </div>
                <p className="oc-mobile-hint">重置后旧链接立即失效，手机需重新用新地址打开。</p>
              </div>
            </section>
          </div>
        </div>
      </div>
      {confirmReset && (
        <ConfirmDialog
          title="重置访问口令"
          confirmText="重置"
          onCancel={() => setConfirmReset(false)}
          onConfirm={() => void resetToken()}
        >
          重置后当前所有手机访问链接立即失效，需要重新复制新地址打开。确定继续吗？
        </ConfirmDialog>
      )}
    </AppShell>
  )
}
