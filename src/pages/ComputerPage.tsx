import { useEffect, useState, useRef } from 'react'
import type { ComputerConfig } from '@shared/types'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { saveConfig, useSettings } from '../store'
import { toastOk, toastFail } from '../components/ToastHost'
import { ErrorBoundary } from '../components/ErrorBoundary'

interface Props {
  onNav: (v: View) => void
}

/** 限制延时数字在合法区间内 */
function clampDelay(val: string, fallback: number): number {
  const num = Number(val)
  if (!Number.isFinite(num)) return fallback
  return Math.round(Math.min(5000, Math.max(0, num)))
}

type IconName = 'monitor' | 'bot' | 'warning' | 'shield' | 'camera'

/** 本页内联线性图标：16 栅格，颜色跟随 currentColor，不引外部图标库 */
function Icon({ name, size = 17 }: { name: IconName; size?: number }): JSX.Element {
  const base = {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true
  } as const
  switch (name) {
    case 'monitor':
      return (
        <svg {...base}>
          <rect x="1.8" y="2.6" width="12.4" height="8.4" rx="1.4" />
          <path d="M6 13.4h4M8 11v2.4" />
        </svg>
      )
    case 'bot':
      return (
        <svg {...base}>
          <rect x="2.6" y="4" width="10.8" height="8.4" rx="2" />
          <path d="M8 1.8v2.2M5.6 8h.01M10.4 8h.01M6 10.4h4" />
        </svg>
      )
    case 'warning':
      return (
        <svg {...base}>
          <path d="M8 1.8 14.6 13H1.4L8 1.8Z" />
          <path d="M8 6v3.2M8 11.2h.01" />
        </svg>
      )
    case 'shield':
      return (
        <svg {...base}>
          <path d="M8 1.8 13 3.6v4.2c0 3-2.1 5.3-5 6.4-2.9-1.1-5-3.4-5-6.4V3.6L8 1.8Z" />
          <path d="m5.8 7.8 1.6 1.6 2.8-2.8" />
        </svg>
      )
    case 'camera':
      return (
        <svg {...base}>
          <path d="M2 5.4h2.4l1.2-1.8h4.8l1.2 1.8H14v7.2H2V5.4Z" />
          <circle cx="8" cy="9" r="2.4" />
        </svg>
      )
  }
}

/** Octop 开关：真实 checkbox 藏在视觉轨道下，保留键盘聚焦与空格切换 */
function Switch(props: {
  checked: boolean
  title: string
  onChange: (checked: boolean) => void
}): JSX.Element {
  return (
    <label className={`oc-computer-switch${props.checked ? ' on' : ''}`} title={props.title}>
      <input
        type="checkbox"
        checked={props.checked}
        aria-label={props.title}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      <span className="oc-computer-switch-track" aria-hidden="true" />
    </label>
  )
}

export default function ComputerPage({ onNav }: Props): JSX.Element {
  const { cfg, setCfg, loadError } = useSettings()
  const [saveOk, setSaveOk] = useState(false)
  const [delayDraft, setDelayDraft] = useState<string | null>(null)
  const [testingShot, setTestingShot] = useState(false)
  const [shotResult, setShotResult] = useState<{
    path: string
    width: number
    height: number
    scaleFactor: number
  } | null>(null)
  const [emergencyTripped, setEmergencyTripped] = useState(false)
  const okTimer = useRef<number | undefined>(undefined)

  const computer: ComputerConfig = cfg?.computer ?? {
    enabled: true,
    failSafeCorner: true,
    emergencyHotkey: 'Ctrl+Alt+Q',
    actionDelayMs: 50,
    useClipboardForText: true,
    autoForegroundWindow: true
  }

  // 挂载时检查当前是否处于急停熔断状态
  useEffect(() => {
    void window.clichilds.computerGetEmergency().then(setEmergencyTripped).catch(() => undefined)
  }, [])

  const patch = (diff: Partial<ComputerConfig>): void => {
    if (!cfg) return
    const nextComputer = { ...computer, ...diff }
    const nextCfg = { ...cfg, computer: nextComputer }
    setCfg(nextCfg)
    void saveConfig(nextCfg)
      .then(() => {
        setSaveOk(true)
        if (okTimer.current !== undefined) window.clearTimeout(okTimer.current)
        okTimer.current = window.setTimeout(() => setSaveOk(false), 2000)
      })
      .catch((err: unknown) => {
        toastFail(`保存失败: ${err instanceof Error ? err.message : String(err)}`)
      })
  }

  const handleTestScreenshot = async (): Promise<void> => {
    try {
      setTestingShot(true)
      const res = await window.clichilds.computerScreenshot()
      setShotResult(res)
      toastOk(`截屏成功！分辨率: ${res.width}x${res.height} (缩放比: ${res.scaleFactor})`)
    } catch (err: unknown) {
      toastFail(`截屏失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setTestingShot(false)
    }
  }

  const handleResetEmergency = async (): Promise<void> => {
    try {
      await window.clichilds.computerResetEmergency()
      setEmergencyTripped(false)
      toastOk('急停熔断状态已重置，控制已恢复正常')
    } catch (err: unknown) {
      toastFail(`重置失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return (
    <AppShell
      view="computer"
      onNav={onNav}
      title="AI电脑控制"
      desc="管理 AI 桌面自动化权限、安全急停策略与执行参数"
      actions={
        <div className="oc-computer-actions">
          {saveOk && <span className="oc-computer-saved">✓ 配置已保存</span>}
          {emergencyTripped && (
            <button
              type="button"
              className="oc-btn-danger"
              onClick={() => void handleResetEmergency()}
              title="点击解除急停熔断，恢复正常控制"
            >
              <Icon name="shield" size={14} />解除急停熔断
            </button>
          )}
          <button
            type="button"
            className="oc-btn-soft"
            disabled={testingShot || !computer.enabled}
            onClick={() => void handleTestScreenshot()}
          >
            <Icon name="camera" size={14} />{testingShot ? '截屏中…' : '测试当前截屏'}
          </button>
          <span className={`oc-tag ${emergencyTripped ? 'err' : computer.enabled ? 'ok' : 'off'}`}>
            <span className={`oc-dot ${emergencyTripped ? 'err' : computer.enabled ? 'ok' : ''}`} />
            {emergencyTripped
              ? '已触发急停熔断（操作已锁）'
              : computer.enabled
                ? '驱动已就绪（全自动模式）'
                : '操控功能已禁用'}
          </span>
        </div>
      }
    >
      {loadError && <p className="error" role="alert">{loadError}</p>}
      <ErrorBoundary label="AI电脑控制页面">
        <div className="oc-computer-page">
          {/* 测试截屏快速反馈结果（真实功能，保留） */}
          {shotResult && (
            <div className="oc-computer-shot">
              <div>
                <b>✓ 最新截屏测试成功</b>
                <div><small>物理尺寸: {shotResult.width} × {shotResult.height} px · 屏幕缩放比: {shotResult.scaleFactor}</small></div>
                <div><code>保存路径: {shotResult.path}</code></div>
              </div>
              <button
                type="button"
                className="link"
                style={{ fontSize: 12, whiteSpace: 'nowrap' }}
                onClick={() => setShotResult(null)}
              >
                关闭提示
              </button>
            </div>
          )}

          {/* 控制与安全设置 */}
          <section className="oc-computer-card">
            <div className="oc-computer-card-head">
              <span className="oc-icon-box"><Icon name="monitor" /></span>
              <div className="oc-card-head-main">
                <h3>控制与安全设置</h3>
                <div className="sub">总开关、急停保护、急停快捷键与动作安全延时</div>
              </div>
            </div>
            <div className="oc-computer-card-body">
              <div className="oc-computer-grid">
                <div className="oc-computer-switch-col">
                  <div className="oc-computer-switch-row">
                    <span className="k">启用 AI 电脑控制<small>允许 AI CLI 调度 Windows 原生键鼠与屏幕自动化</small></span>
                    <Switch checked={computer.enabled} title="启用 AI 电脑控制" onChange={(v) => patch({ enabled: v })} />
                  </div>
                  <div className="oc-computer-switch-row">
                    <span className="k">急停保护 (Fail-Safe)<small>鼠标快速移至屏幕左上角 (0, 0) 时立即强制熔断并中止操作</small></span>
                    <Switch checked={computer.failSafeCorner} title="急停保护 (Fail-Safe)" onChange={(v) => patch({ failSafeCorner: v })} />
                  </div>
                  <div className="oc-computer-switch-row">
                    <span className="k">文本极速注入<small>长文本或代码输入时优先使用 Windows 剪贴板 + Ctrl+V 注入（抗输入法拼音冲突与字符丢失）</small></span>
                    <Switch checked={computer.useClipboardForText} title="文本极速注入" onChange={(v) => patch({ useClipboardForText: v })} />
                  </div>
                  <div className="oc-computer-switch-row">
                    <span className="k">窗口自动置顶<small>点击目标应用前自动将其呼叫至最前台激活（SetForegroundWindow），防止被无关弹窗遮挡</small></span>
                    <Switch checked={computer.autoForegroundWindow} title="窗口自动置顶" onChange={(v) => patch({ autoForegroundWindow: v })} />
                  </div>
                </div>

                <div className="oc-computer-field-col">
                  <div>
                    <div className="oc-computer-label">急停快捷键</div>
                    <div className="oc-computer-inline">
                      <span className="oc-kbd" style={{ fontSize: 13, padding: '6px 12px' }}>{computer.emergencyHotkey}</span>
                      <span className="oc-computer-hint">任何时刻按下此组合键强行打断 AI 控制并释放键鼠控制权</span>
                    </div>
                  </div>
                  <div>
                    <div className="oc-computer-label">动作安全延时</div>
                    <div className="oc-computer-inline">
                      <input
                        className="oc-computer-input"
                        type="number"
                        min={0}
                        max={5000}
                        step={10}
                        aria-label="动作安全延时（毫秒）"
                        value={delayDraft !== null ? delayDraft : computer.actionDelayMs}
                        onFocus={() => setDelayDraft(String(computer.actionDelayMs))}
                        onChange={(e) => setDelayDraft(e.target.value)}
                        onBlur={() => {
                          if (delayDraft !== null) {
                            const next = clampDelay(delayDraft, computer.actionDelayMs)
                            setDelayDraft(null)
                            if (next !== computer.actionDelayMs) patch({ actionDelayMs: next })
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            (e.target as HTMLInputElement).blur()
                          }
                        }}
                      />
                      <span className="oc-computer-hint">毫秒 (ms)</span>
                    </div>
                    <div className="oc-computer-hint">单步键鼠动作之间的停顿间隔，给 Windows UI 留出必要的渲染与响应时间（推荐 50ms）</div>
                  </div>
                  <div className="oc-computer-callout">
                    <Icon name="warning" />
                    <div className="oc-computer-callout-main">
                      <div className="strong">物理急停熔断</div>
                      <div>触发后立即中断全部自动化动作；需手动解除才能恢复控制。</div>
                    </div>
                    {emergencyTripped && (
                      <button type="button" className="oc-btn-danger" onClick={() => void handleResetEmergency()}>
                        <Icon name="shield" size={14} />解除急停
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* 工作机制与架构说明 */}
          <section className="oc-computer-card">
            <div className="oc-computer-card-head">
              <span className="oc-icon-box"><Icon name="bot" /></span>
              <div className="oc-card-head-main">
                <h3>工作机制与架构说明</h3>
                <div className="sub">大模型视觉闭环 + Windows 原生驱动执行流程</div>
              </div>
            </div>
            <div className="oc-computer-card-body">
              <div className="oc-computer-mech-grid">
                <div className="oc-computer-mech">
                  <span className="oc-badge-num">1</span>
                  <span className="strong">采集画面</span>
                  <span className="dim">AI CLI 通过截屏端点获取当前显示器画面，利用多模态大模型视觉能力分析目标窗口中的按钮、输入框或错误弹窗，即使界面改版或缩放也能自适应识别。</span>
                </div>
                <div className="oc-computer-mech">
                  <span className="oc-badge-num">2</span>
                  <span className="strong">决策动作</span>
                  <span className="dim">模型输出下一步点击 / 输入 / 按键，带边界校验；直接调用 Windows user32.dll，支持精确坐标点击、物理按键组合与高 DPI 缩放映射。</span>
                </div>
                <div className="oc-computer-mech">
                  <span className="oc-badge-num">3</span>
                  <span className="strong">驱动执行</span>
                  <span className="dim">Windows 原生驱动毫秒级执行后回到第 1 步形成视觉闭环；误操作时鼠标甩至左上角 (0, 0) 或按下 Ctrl+Alt+Q，底层驱动瞬时切断并恢复人工控制。</span>
                </div>
              </div>
            </div>
          </section>
        </div>
      </ErrorBoundary>
    </AppShell>
  )
}
