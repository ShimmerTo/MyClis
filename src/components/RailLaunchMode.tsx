import { useEffect, useRef, useState } from 'react'
import type { AppConfig } from '@shared/types'
import { validateFlow } from '@shared/flow'
import { validateTeam } from '@shared/team'
import { adoptConfig, saveConfig, useSettings } from '../store'
import { toastFail } from './ToastHost'
import type { View } from './AppShell'

const MODE_ICON = (
  <svg
    width="15"
    height="15"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
  </svg>
)

/**
 * 左侧栏底部的运行方式入口：普通会话 / 团队 / 编排。
 * 选择会写进配置并广播，启动首页通过 useLaunchForm 的同名字段实时跟随。
 */
export function RailLaunchMode({ onNav }: { onNav: (v: View) => void }): JSX.Element | null {
  const { cfg } = useSettings()
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    // 外点关闭：触发按钮在 wrapRef 内，点它交给按钮自己 toggle
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node | null
      if (target && wrapRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      // 有模态弹窗时 Esc 优先归弹窗
      if (document.querySelector('.picker-overlay')) return
      setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (!cfg) return null

  const flows = cfg.flows ?? []
  const teams = cfg.teams ?? []
  const profileIds = cfg.cliConfigs.map((p) => p.id)
  const teamErrors = new Map(teams.map((team) => [team.id, validateTeam(team, { profileIds })]))
  const flowErrors = new Map(flows.map((flow) => [flow.id, validateFlow(flow, { cliIds: profileIds })]))

  const activeTeam =
    cfg.launch.lastMode === 'team' ? teams.find((team) => team.id === cfg.launch.lastTeamId) : undefined
  const activeFlow =
    cfg.launch.lastMode === 'flow' ? flows.find((flow) => flow.id === cfg.launch.lastFlowId) : undefined
  const teamOk = !!activeTeam && (teamErrors.get(activeTeam.id) ?? []).length === 0
  const flowOk = !!activeFlow && (flowErrors.get(activeFlow.id) ?? []).length === 0
  const label = teamOk ? `团队「${activeTeam!.name}」` : flowOk ? `编排「${activeFlow!.name}」` : '普通会话'

  const apply = (patch: Partial<AppConfig['launch']>): void => {
    const next: AppConfig = { ...cfg, launch: { ...cfg.launch, ...patch } }
    void saveConfig(next)
      .then(() => {
        adoptConfig(next)
        setOpen(false)
      })
      .catch((e: unknown) => toastFail(e instanceof Error ? e.message : String(e)))
  }

  return (
    <div className="rail-mode-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`shell-rail-footer-btn${teamOk || flowOk ? ' is-active' : ''}`}
        title={`运行方式：${label}，点击切换`}
        aria-label={`运行方式：${label}，点击切换`}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((v) => !v)}
      >
        {MODE_ICON}
      </button>
      {open && (
        <div className="rail-mode-flyout" role="menu" aria-label="运行方式">
          <div className="rail-mode-head">
            <b>运行方式</b>
            <span className="hint">当前：{label}</span>
          </div>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!teamOk && !flowOk}
            className={`rail-mode-item${!teamOk && !flowOk ? ' on' : ''}`}
            onClick={() => apply({ lastMode: 'normal' })}
          >
            <span className="rail-mode-item-title">普通会话</span>
            <small>自由对话与分发</small>
          </button>
          {teams.map((team) => {
            const errors = teamErrors.get(team.id) ?? []
            const hasErr = errors.length > 0
            return (
              <button
                key={team.id}
                type="button"
                role="menuitemradio"
                aria-checked={teamOk && activeTeam?.id === team.id}
                className={`rail-mode-item${teamOk && activeTeam?.id === team.id ? ' on' : ''}${hasErr ? ' missing' : ''}`}
                disabled={hasErr}
                title={hasErr ? `不可用：${errors[0]}` : undefined}
                onClick={() => apply({ lastMode: 'team', lastTeamId: team.id })}
              >
                <span className="rail-mode-item-title">{team.name}</span>
                <small>{hasErr ? '校验未通过' : `CLI 团队 · ${team.members.length} 人`}</small>
              </button>
            )
          })}
          {flows.map((flow) => {
            const errors = flowErrors.get(flow.id) ?? []
            const hasErr = errors.length > 0
            return (
              <button
                key={flow.id}
                type="button"
                role="menuitemradio"
                aria-checked={flowOk && activeFlow?.id === flow.id}
                className={`rail-mode-item${flowOk && activeFlow?.id === flow.id ? ' on' : ''}${hasErr ? ' missing' : ''}`}
                disabled={hasErr}
                title={hasErr ? `不可用：${errors[0]}` : undefined}
                onClick={() => apply({ lastMode: 'flow', lastFlowId: flow.id })}
              >
                <span className="rail-mode-item-title">{flow.name}</span>
                <small>{hasErr ? '校验未通过' : '自动编排'}</small>
              </button>
            )
          })}
          <button
            type="button"
            className="rail-mode-manage"
            onClick={() => {
              setOpen(false)
              onNav('run')
            }}
          >
            管理团队与编排
          </button>
        </div>
      )}
    </div>
  )
}
