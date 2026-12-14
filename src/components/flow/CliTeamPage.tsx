import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppConfig, CliStatus, CliTeam, CliTeamMember } from '@shared/types'
import {
  MAX_TEAM_MEMBERS,
  MAX_TEAM_NAME,
  MAX_TEAM_PROMPT,
  MAX_TEAM_SPECIALTIES,
  validateTeam
} from '@shared/team'
import { profileFullLabel } from '@shared/profile'
import { generateFlowId } from './useFlowGraph'
import { ConfirmDialog } from '../ConfirmDialog'
import { toast, toastOk, toastFail } from '../ToastHost'
import { SelectCombo } from '../SelectCombo'

/** 一次待确认的删除：本页所有删除动作都先挂成这个对象 */
interface PendingDelete {
  title: string
  message: string
  confirmText: string
  run: () => void
}

interface CliTeamPageProps {
  cfg: AppConfig
  clis: CliStatus[]
  onSave: (teams: CliTeam[]) => void
}

/** 默认团队名：避开配置里已有的同名团队 */
function nextTeamName(teams: CliTeam[]): string {
  const names = new Set(teams.map((team) => team.name))
  let index = teams.length + 1
  while (names.has(`团队-${index}`)) index += 1
  return `团队-${index}`
}

function createTeam(cfg: AppConfig): CliTeam {
  return {
    id: generateFlowId('team'),
    name: nextTeamName(cfg.teams ?? []),
    mainProfileId: cfg.cliConfigs[0]?.id ?? '',
    prompt: '',
    members: [],
    updatedAt: Date.now()
  }
}

/**
 * CLI 团队配置页：给主 CLI 配一段协作提示词与若干「擅长某类任务」的子 CLI。
 * 启动任务选中团队时，名册与自主调度协议会随主 CLI 启动注入，由主 CLI 自主分配子任务。
 */
export function CliTeamPage({ cfg, clis, onSave }: CliTeamPageProps): JSX.Element {
  const teams = cfg.teams ?? []
  const profileIds = useMemo(() => cfg.cliConfigs.map((profile) => profile.id), [cfg.cliConfigs])
  const [draft, setDraft] = useState<CliTeam | null>(() => teams[0] ?? null)
  // 待确认的删除动作：弹窗开着时忽略新的删除请求，避免连按叠加
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null)
  // 工具栏「更多」菜单：新建/删除收进来，与编排页保持同一套结构与交互
  const [moreOpen, setMoreOpen] = useState(false)
  const moreWrapRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!moreOpen) return
    const onDown = (event: MouseEvent): void => {
      if (moreWrapRef.current?.contains(event.target as Node)) return
      setMoreOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMoreOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [moreOpen])
  const askDelete = useCallback((request: PendingDelete) => {
    setPendingDelete((prev) => prev ?? request)
  }, [])

  // 当前团队被外部删掉（例如配置回滚）时退回第一份；全删光就回到空态
  useEffect(() => {
    if (!draft) return
    if (teams.some((team) => team.id === draft.id)) return
    setDraft(teams[0] ?? null)
  }, [teams, draft])

  const setTeam = useCallback((updater: CliTeam | ((prev: CliTeam) => CliTeam)) => {
    setDraft((prev) => {
      if (!prev) return prev
      const next = typeof updater === 'function' ? updater(prev) : updater
      if (next === prev) return prev
      return { ...next, updatedAt: Date.now() }
    })
  }, [])

  const errors = useMemo(
    () => (draft ? validateTeam(draft, { profileIds }) : []),
    [draft, profileIds]
  )
  const savedTeam = draft ? teams.find((team) => team.id === draft.id) : undefined
  const isDirty = !!draft && (!savedTeam || savedTeam.updatedAt !== draft.updatedAt)
  // 错误横幅最多列 3 条，剩下的给个总量
  const errorSummary =
    errors.slice(0, 3).join('；') + (errors.length > 3 ? `；…还有 ${errors.length - 3} 处` : '')

  /** 新建团队：先落一份最小团队，成员由用户补充；校验未通过时启动面板会禁用它 */
  const handleCreate = (): void => {
    const team = createTeam(cfg)
    onSave([...teams, team])
    setDraft(team)
    toastOk(`已新建「${team.name}」`)
  }

  /** 切换当前编辑的团队 */
  const handleSelect = (id: string): void => {
    const target = teams.find((team) => team.id === id)
    if (target) setDraft(target)
  }

  const handleSave = (): void => {
    if (!draft) return
    if (errors.length > 0) {
      toastFail(`保存失败：${errors[0]}`)
      return
    }
    const nextTeams = teams.some((team) => team.id === draft.id)
      ? teams.map((team) => (team.id === draft.id ? draft : team))
      : [...teams, draft]
    onSave(nextTeams)
    toastOk(savedTeam ? '团队已保存' : `已新建「${draft.name}」`)
  }

  // Ctrl+S / Cmd+S 保存：与编排页一致，输入框里也生效
  const saveRef = useRef(handleSave)
  useEffect(() => {
    saveRef.current = handleSave
  }, [handleSave])
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 's') return
      e.preventDefault()
      saveRef.current()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  /** 删除整份团队（先确认） */
  const requestDeleteTeam = (): void => {
    if (!draft || !savedTeam) return
    askDelete({
      title: '删除团队',
      message: `将删除 CLI 团队「${savedTeam.name}」（主 CLI + ${savedTeam.members.length} 个子 CLI 配置）。已用该团队启动的会话不受影响，此操作不可撤销。`,
      confirmText: '删除团队',
      run: () => {
        const nextTeams = teams.filter((team) => team.id !== savedTeam.id)
        onSave(nextTeams)
        setDraft(nextTeams[0] ?? null)
        toastOk('已删除团队')
      }
    })
  }

  /** 添加一个成员：优先挑没被占用的非主 CLI 档案，没有时允许复用主 CLI 档案 */
  const handleAddMember = (): void => {
    if (!draft) return
    if (draft.members.length >= MAX_TEAM_MEMBERS) {
      toast(`一个团队最多 ${MAX_TEAM_MEMBERS} 个成员`)
      return
    }
    const used = new Set(draft.members.map((member) => member.profileId))
    const profile =
      cfg.cliConfigs.find((item) => item.id !== draft.mainProfileId && !used.has(item.id)) ??
      cfg.cliConfigs.find((item) => !used.has(item.id))
    if (!profile) {
      toast('没有可添加的子 CLI：先到「CLI 配置」添加更多档案，或调整现有成员')
      return
    }
    const member: CliTeamMember = {
      id: generateFlowId('member'),
      profileId: profile.id,
      specialties: ''
    }
    setTeam((prev) => ({ ...prev, members: [...prev.members, member] }))
  }

  const updateMember = (id: string, patch: Partial<CliTeamMember>): void => {
    setTeam((prev) => ({
      ...prev,
      members: prev.members.map((member) => (member.id === id ? { ...member, ...patch } : member))
    }))
  }

  /** 移除成员前确认：擅长说明会一起丢失 */
  const requestRemoveMember = (member: CliTeamMember): void => {
    const profile = cfg.cliConfigs.find((item) => item.id === member.profileId)
    const label = profile ? profileFullLabel(profile, clis) : member.profileId || '未选择档案的成员'
    askDelete({
      title: '移除团队成员',
      message: `将把「${label}」从团队中移除，为它填写的擅长任务说明会一起删除。`,
      confirmText: '移除成员',
      run: () => {
        setTeam((prev) => ({
          ...prev,
          members: prev.members.filter((item) => item.id !== member.id)
        }))
      }
    })
  }

  return (
    <div className="flow-page">
      <header className="flow-toolbar">
        <div className="flow-toolbar-left">
          <label className="flow-toolbar-label">当前团队</label>
          <SelectCombo
            className="flow-select flow-select-flow"
            value={draft?.id ?? ''}
            disabled={teams.length === 0 && !draft}
            onChange={(val) => handleSelect(val)}
            options={[
              ...teams.map((team) => ({ value: team.id, label: team.name })),
              ...(draft && !teams.some((team) => team.id === draft.id)
                ? [{ value: draft.id, label: `${draft.name}（未保存）` }]
                : []),
              ...(!draft ? [{ value: '', label: '尚无团队' }] : [])
            ]}
          />

          <input
            type="text"
            className="flow-input flow-input-name"
            placeholder="团队名称"
            maxLength={MAX_TEAM_NAME}
            disabled={!draft}
            value={draft?.name ?? ''}
            onChange={(e) => {
              const name = e.target.value
              setTeam((prev) => ({ ...prev, name }))
            }}
          />

          {/* 与编排页同一套三态徽标：错误 > 未保存 > 已保存 */}
          {draft && (errors.length > 0 ? (
            <span className="flow-status-chip danger" title={errors[0]}>校验错误 {errors.length}</span>
          ) : isDirty ? (
            <span className="flow-status-chip">未保存修改</span>
          ) : (
            <span className="flow-status-chip ok">已保存</span>
          ))}
        </div>

        <div className="flow-toolbar-right">
          <button type="button" className="oc-btn" onClick={handleCreate}>
            + 新建团队
          </button>
          <div className="flow-more-wrap" ref={moreWrapRef}>
            <button
              type="button"
              className="oc-icon-btn"
              aria-label="更多团队操作"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              title="更多团队操作"
              onClick={() => setMoreOpen((open) => !open)}
            >
              ⋯
            </button>
            {moreOpen && (
              <div className="flow-more-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="danger"
                  disabled={!savedTeam}
                  onClick={() => {
                    setMoreOpen(false)
                    requestDeleteTeam()
                  }}
                >
                  删除团队
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            className="oc-btn-primary"
            disabled={!draft || errors.length > 0}
            onClick={handleSave}
            title={errors.length > 0 ? `存在校验错误：${errors[0]}` : '保存当前团队修改（Ctrl+S）'}
          >
            保存团队
          </button>
        </div>
      </header>

      {draft && errors.length > 0 && (
        <div className="flow-error-banner" role="alert">
          <span className="flow-error-icon">⚠</span>
          <span className="flow-error-text">
            团队存在 {errors.length} 处问题：{errorSummary}
          </span>
          <span className="flow-error-hint">（已拦截保存）</span>
        </div>
      )}

      <div className="team-body">
        {!draft ? (
          <div className="team-empty">
            <p>还没有 CLI 团队。</p>
            <p className="flow-field-hint">
              团队 = 一个主 CLI + 若干子 CLI。启动任务时，主 CLI 会按成员擅长的任务类型自主分配
              方案校验、代码开发、测试、代码检查等工作。
            </p>
            <button type="button" className="flow-btn-primary" onClick={handleCreate}>
              + 新建团队
            </button>
          </div>
        ) : (
          <div className="team-grid">
            <section className="team-card">
              <div className="flow-field-group">
                <label className="flow-field-label">主 CLI</label>
                <SelectCombo
                  className="flow-select"
                  value={draft.mainProfileId}
                  placeholder="请选择主 CLI…"
                  onChange={(mainProfileId) => {
                    setTeam((prev) => ({ ...prev, mainProfileId }))
                  }}
                  options={[
                    { value: '', label: '请选择主 CLI…' },
                    ...cfg.cliConfigs.map((profile) => ({
                      value: profile.id,
                      label: profileFullLabel(profile, clis)
                    }))
                  ]}
                />
                <p className="flow-field-hint">
                  主 CLI 负责接收任务、拆解分工并汇总结果；它使用的模型与运行权限就是该档案在
                  「CLI 配置」里的设置。
                </p>
              </div>

              <div className="flow-field-group">
                <label className="flow-field-label">团队协作提示词</label>
                <textarea
                  className="flow-textarea"
                  rows={8}
                  maxLength={MAX_TEAM_PROMPT}
                  value={draft.prompt}
                  placeholder="例如：你是团队负责人。先分析任务并拆成子任务，再按成员擅长的类型派发；每完成一步汇总产出，关键改动必须交叉检查后再交付。"
                  onChange={(e) => {
                    const prompt = e.target.value
                    setTeam((prev) => ({ ...prev, prompt }))
                  }}
                />
                <p className="flow-field-hint">
                  随会话启动注入主 CLI（{draft.prompt.length}/{MAX_TEAM_PROMPT}
                  ）；成员名册与调度协议会自动附加，这里只需写协作要求与偏好。
                </p>
              </div>
            </section>

            <section className="team-card">
              <div className="flow-field-header">
                <label className="flow-field-label">
                  子 CLI 成员（{draft.members.length}/{MAX_TEAM_MEMBERS}）
                </label>
                <button type="button" className="flow-btn flow-btn-sm" onClick={handleAddMember}>
                  + 添加子 CLI
                </button>
              </div>

              {draft.members.length === 0 ? (
                <p className="flow-field-hint">
                  还没有成员。至少添加一个子 CLI 才能保存团队。
                </p>
              ) : (
                <div className="team-member-list">
                  {draft.members.map((member, index) => {
                    const profile = cfg.cliConfigs.find((item) => item.id === member.profileId)
                    const usedByOthers = new Set(
                      draft.members.filter((item) => item.id !== member.id).map((item) => item.profileId)
                    )
                    return (
                      <div key={member.id} className="team-member-card">
                        <div className="flow-target-head">
                          <span className="team-member-badge">#{index + 1}</span>
                          <SelectCombo
                            className="flow-select flow-select-sm"
                            variant="compact"
                            value={member.profileId}
                            placeholder="请选择子 CLI…"
                            onChange={(profileId) => updateMember(member.id, { profileId })}
                            options={[
                              { value: '', label: '请选择子 CLI…' },
                              ...cfg.cliConfigs.map((item) => {
                                const isMain = item.id === draft.mainProfileId
                                const duplicated = item.id !== member.profileId && usedByOthers.has(item.id)
                                return {
                                  value: item.id,
                                  label: `${profileFullLabel(item, clis)}${isMain ? '（主 CLI）' : ''}${duplicated ? '（已加入）' : ''}`,
                                  disabled: duplicated
                                }
                              })
                            ]}
                          />
                          <button
                            type="button"
                            className="flow-btn-icon-del"
                            title="移除成员"
                            aria-label={`移除 ${profile ? profileFullLabel(profile, clis) : `成员 ${index + 1}`}`}
                            onClick={() => requestRemoveMember(member)}
                          >
                            ✕
                          </button>
                        </div>
                        <div className="team-member-field">
                          <label className="team-member-label" htmlFor={`team-member-specialties-${member.id}`}>
                            擅长任务与特点
                          </label>
                          <textarea
                            id={`team-member-specialties-${member.id}`}
                            className="flow-textarea team-member-specialties"
                            rows={6}
                            maxLength={MAX_TEAM_SPECIALTIES}
                            value={member.specialties ?? ''}
                            placeholder="擅长的任务类型，如：方案校验、代码开发、测试、代码检查"
                            onChange={(e) => updateMember(member.id, { specialties: e.target.value })}
                          />
                          <p className="flow-field-hint">
                            主 CLI 会据此决定把什么任务交给它（{(member.specialties ?? '').length}/{MAX_TEAM_SPECIALTIES}）。
                          </p>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {pendingDelete && (
        <ConfirmDialog
          title={pendingDelete.title}
          confirmText={pendingDelete.confirmText}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            const run = pendingDelete.run
            setPendingDelete(null)
            run()
          }}
        >
          <p>{pendingDelete.message}</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
