import { useEffect, useState, useRef } from 'react'
import type { ComputerConfig } from '@shared/types'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { Section } from '../components/SettingsSections'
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
      desc="管理 AI 桌面自动化权限、驱动参数、安全急停策略与 CLI 接入指南"
      actions={
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {saveOk && <span style={{ color: 'var(--success, #10b981)', fontSize: 13 }}>✓ 配置已保存</span>}
          {emergencyTripped && (
            <button
              type="button"
              className="danger"
              style={{ fontSize: 12, padding: '3px 8px' }}
              onClick={handleResetEmergency}
              title="点击解除急停熔断，恢复正常控制"
            >
              ⚠️ 解除急停熔断
            </button>
          )}
          <button
            type="button"
            className="secondary"
            disabled={testingShot || !computer.enabled}
            onClick={handleTestScreenshot}
            style={{ fontSize: 12, padding: '3px 10px' }}
          >
            {testingShot ? '截屏中…' : '📸 测试当前截屏'}
          </button>
          <span
            style={{
              padding: '2px 8px',
              borderRadius: 4,
              fontSize: 12,
              background: emergencyTripped
                ? 'rgba(239, 68, 68, 0.2)'
                : computer.enabled
                  ? 'rgba(16, 185, 129, 0.15)'
                  : 'rgba(239, 68, 68, 0.15)',
              color: emergencyTripped
                ? 'var(--danger, #ef4444)'
                : computer.enabled
                  ? 'var(--success, #10b981)'
                  : 'var(--danger, #ef4444)',
              fontWeight: 500
            }}
          >
            {emergencyTripped
              ? '● 已触发急停熔断（操作已锁）'
              : computer.enabled
                ? '● 驱动已就绪（全自动模式）'
                : '○ 操控功能已禁用'}
          </span>
        </div>
      }
    >
      {loadError && <p className="error" role="alert">{loadError}</p>}
      <ErrorBoundary label="AI电脑控制页面">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          {/* 测试截屏快速反馈结果 */}
          {shotResult && (
            <div
              style={{
                padding: '12px 16px',
                borderRadius: 8,
                background: 'rgba(16, 185, 129, 0.08)',
                border: '1px solid rgba(16, 185, 129, 0.3)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 12
              }}
            >
              <div>
                <b style={{ color: 'var(--success, #10b981)', fontSize: 13 }}>✓ 最新截屏测试成功</b>
                <div style={{ fontSize: 12, color: 'var(--text-secondary, #94a3b8)', marginTop: 2 }}>
                  物理尺寸: {shotResult.width} × {shotResult.height} px · 屏幕缩放比: {shotResult.scaleFactor}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary, #64748b)', marginTop: 2, wordBreak: 'break-all' }}>
                  保存路径: {shotResult.path}
                </div>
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

          {/* 核心配置与急停安全 */}
          <Section title="控制与安全设置" hint="配置全自动执行参数与物理急停熔断机制">
            <div className="row">
              <label className="field" htmlFor="computer-enabled">总开关</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  id="computer-enabled"
                  type="checkbox"
                  checked={computer.enabled}
                  onChange={(e) => patch({ enabled: e.target.checked })}
                />
                <label htmlFor="computer-enabled" style={{ cursor: 'pointer' }}>
                  允许 AI CLI 调度 Windows 原生键鼠与屏幕自动化
                </label>
              </div>
            </div>

            <div className="row">
              <label className="field" htmlFor="failsafe-corner">急停保护 (Fail-Safe)</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  id="failsafe-corner"
                  type="checkbox"
                  checked={computer.failSafeCorner}
                  onChange={(e) => patch({ failSafeCorner: e.target.checked })}
                />
                <label htmlFor="failsafe-corner" style={{ cursor: 'pointer' }}>
                  鼠标快速移至屏幕左上角 (0, 0) 时立即强制熔断并中止操作
                </label>
              </div>
            </div>

            <div className="row">
              <label className="field">急停快捷键</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <kbd style={{
                  padding: '3px 8px',
                  borderRadius: 4,
                  background: 'var(--bg-card, rgba(255, 255, 255, 0.08))',
                  border: '1px solid var(--border-color, rgba(255, 255, 255, 0.15))',
                  fontSize: 12,
                  fontFamily: 'monospace'
                }}>
                  {computer.emergencyHotkey}
                </kbd>
                <span className="hint">任何时刻按下此组合键强行打断 AI 控制并释放键鼠控制权</span>
              </div>
            </div>

            <div className="row">
              <label className="field" htmlFor="action-delay">动作安全延时</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  id="action-delay"
                  type="number"
                  min={0}
                  max={5000}
                  step={10}
                  style={{ width: 100 }}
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
                <span>毫秒 (ms)</span>
                <span className="hint">单步键鼠动作之间的停顿间隔，给 Windows UI 留出必要的渲染与响应时间（推荐 50ms）</span>
              </div>
            </div>

            <div className="row">
              <label className="field" htmlFor="use-clipboard">文本极速注入</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  id="use-clipboard"
                  type="checkbox"
                  checked={computer.useClipboardForText}
                  onChange={(e) => patch({ useClipboardForText: e.target.checked })}
                />
                <label htmlFor="use-clipboard" style={{ cursor: 'pointer' }}>
                  长文本或代码输入时优先使用 Windows 剪贴板 + Ctrl+V 注入（抗输入法拼音冲突与字符丢失）
                </label>
              </div>
            </div>

            <div className="row">
              <label className="field" htmlFor="auto-foreground">窗口自动置顶</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  id="auto-foreground"
                  type="checkbox"
                  checked={computer.autoForegroundWindow}
                  onChange={(e) => patch({ autoForegroundWindow: e.target.checked })}
                />
                <label htmlFor="auto-foreground" style={{ cursor: 'pointer' }}>
                  点击目标应用前自动将其呼叫至最前台激活（SetForegroundWindow），防止被无关弹窗遮挡
                </label>
              </div>
            </div>
          </Section>

          {/* 工作机制与原理说明 */}
          <Section title="工作机制与架构说明" hint="大模型视觉闭环 + Windows 原生驱动执行流程">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 14 }}>
              <div style={{
                padding: '14px 16px',
                borderRadius: 8,
                background: 'var(--bg-card, rgba(255, 255, 255, 0.04))',
                border: '1px solid var(--border-color, rgba(255, 255, 255, 0.1))'
              }}>
                <h3 style={{ fontSize: 14, margin: '0 0 6px 0', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span>👁️</span> 视觉识别闭环 (Vision Loop)
                </h3>
                <p className="hint" style={{ margin: 0, lineHeight: 1.6 }}>
                  AI CLI 通过截屏端点获取当前显示器画面，利用多模态大模型视觉能力分析目标窗口中的按钮、输入框或错误弹窗，即使界面改版或缩放也能自适应识别。
                </p>
              </div>

              <div style={{
                padding: '14px 16px',
                borderRadius: 8,
                background: 'var(--bg-card, rgba(255, 255, 255, 0.04))',
                border: '1px solid var(--border-color, rgba(255, 255, 255, 0.1))'
              }}>
                <h3 style={{ fontSize: 14, margin: '0 0 6px 0', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span>⚡</span> Win32 原生驱动 (Native Driver)
                </h3>
                <p className="hint" style={{ margin: 0, lineHeight: 1.6 }}>
                  直接调用 Windows user32.dll，支持精确坐标点击、物理按键组合与高 DPI 缩放映射，执行毫秒级响应，零外部进程开销。
                </p>
              </div>

              <div style={{
                padding: '14px 16px',
                borderRadius: 8,
                background: 'var(--bg-card, rgba(255, 255, 255, 0.04))',
                border: '1px solid var(--border-color, rgba(255, 255, 255, 0.1))'
              }}>
                <h3 style={{ fontSize: 14, margin: '0 0 6px 0', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span>🛡️</span> 全自动执行与急停保护 (Fail-Safe)
                </h3>
                <p className="hint" style={{ margin: 0, lineHeight: 1.6 }}>
                  无需频繁弹窗打扰，操作连贯丝滑；一旦发生误操作，将鼠标甩至左上角 (0, 0) 或按下 Ctrl+Alt+Q，底层驱动将瞬时切断并恢复人工控制。
                </p>
              </div>
            </div>
          </Section>

          {/* CLI 接入协议与端点说明 */}
          <Section title="CLI 协同与 Bridge 接口契约" hint="本地 HTTP Bridge (127.0.0.1) 提供的标准调用接口">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{
                padding: '12px 16px',
                borderRadius: 6,
                background: 'var(--bg-code, rgba(0, 0, 0, 0.2))',
                border: '1px solid var(--border-color, rgba(255, 255, 255, 0.08))',
                fontSize: 13,
                fontFamily: 'monospace'
              }}>
                <div style={{ color: 'var(--accent, #38bdf8)', fontWeight: 600, marginBottom: 4 }}>
                  GET /computer/screenshot
                </div>
                <div className="hint" style={{ fontSize: 12, marginBottom: 6 }}>
                  获取当前屏幕高清截图并落盘到当前任务的 results 目录，返回图片物理路径与宽高分辨率。
                </div>
                <div style={{ color: 'var(--text-secondary, #94a3b8)', fontSize: 12 }}>
                  响应：{`{ "ok": true, "path": ".clichilds/<id>/results/screen.png", "width": 1920, "height": 1080 }`}
                </div>
              </div>

              <div style={{
                padding: '12px 16px',
                borderRadius: 6,
                background: 'var(--bg-code, rgba(0, 0, 0, 0.2))',
                border: '1px solid var(--border-color, rgba(255, 255, 255, 0.08))',
                fontSize: 13,
                fontFamily: 'monospace'
              }}>
                <div style={{ color: 'var(--accent, #38bdf8)', fontWeight: 600, marginBottom: 4 }}>
                  POST /computer/action
                </div>
                <div className="hint" style={{ fontSize: 12, marginBottom: 6 }}>
                  下发底层操作系统动作：click (点击), move (移动), drag (拖拽), type (文本注入), press (组合键), focus (激活窗口)。可选附带 description 字段实时显示于屏幕底部浮窗。
                </div>
                <div style={{ color: 'var(--text-secondary, #94a3b8)', fontSize: 12 }}>
                  请求体：{`{ "action": "click", "description": "点击登录按钮", "params": { "x": 800, "y": 450 } }`}
                </div>
              </div>

              <div style={{
                padding: '12px 16px',
                borderRadius: 6,
                background: 'var(--bg-code, rgba(0, 0, 0, 0.2))',
                border: '1px solid var(--border-color, rgba(255, 255, 255, 0.08))',
                fontSize: 13,
                fontFamily: 'monospace'
              }}>
                <div style={{ color: 'var(--accent, #38bdf8)', fontWeight: 600, marginBottom: 4 }}>
                  POST /computer/status
                </div>
                <div className="hint" style={{ fontSize: 12, marginBottom: 6 }}>
                  AI 实时意图上报通道：上报当前正在执行或准备执行的内容，实时展示于 Windows 屏幕居中底部的悬浮胶囊提示条中；发送 status: "done" 时自动收起。
                </div>
                <div style={{ color: 'var(--text-secondary, #94a3b8)', fontSize: 12 }}>
                  请求体：{`{ "status": "正在分析屏幕截图中的提交按钮..." }`}
                </div>
              </div>

              <div style={{
                padding: '12px 16px',
                borderRadius: 6,
                background: 'var(--bg-code, rgba(0, 0, 0, 0.2))',
                border: '1px solid var(--border-color, rgba(255, 255, 255, 0.08))',
                fontSize: 13,
                fontFamily: 'monospace'
              }}>
                <div style={{ color: 'var(--accent, #38bdf8)', fontWeight: 600, marginBottom: 4 }}>
                  GET /computer/windows
                </div>
                <div className="hint" style={{ fontSize: 12, marginBottom: 6 }}>
                  枚举当前 Windows 桌面可见应用窗口（窗口句柄 HWND、标题、所属进程名），辅助定位目标应用。
                </div>
              </div>
            </div>
          </Section>
        </div>
      </ErrorBoundary>
    </AppShell>
  )
}
