import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DEFAULT_NOTES_DIR } from '@shared/types'
import type { CliConfig, CliId, CliStatus, Note } from '@shared/types'
import { validateFlow } from '@shared/flow'
import { validateTeam } from '@shared/team'
import {
  buildNotesPrompt, dirBase, noteKindLabel, noteStamp, noteTaskName, noteTitle, notesForDir,
  readNoteExecPref, rememberNoteExecPref, sameDir, sortWorkDirs
} from '../notes'
import { ProfileChoiceGrid } from './ProfileChoiceGrid'
import { toast } from './ToastHost'
import { SelectCombo } from './SelectCombo'
import { adoptConfig, saveConfig, useSettings } from '../store'

interface Props {
  workDirs: string[]
  profiles: CliConfig[]
  clis: CliStatus[]
  /** 默认选中：一般是当前标签的目录与档案，方便「再开一个」 */
  defaultWorkDir: string
  defaultProfileId: string
  /** 文案可覆盖：「用其他 CLI 继续」复用同一个选择器 */
  title?: string
  hint?: string
  submitLabel?: string
  /**
   * 底部便签勾选区。只有「＋新会话」开启 —— 本弹窗被「用其他 CLI 继续」复用，
   * 那条路径自己拼交接提示词、不接受注入文本，挂上去会变成「勾了却没注入」的静默丢弃。
   */
  allowNotes?: boolean
  /** 全部便签；默认按执行目录过滤，跨目录模式仅接受初选 ID */
  notes?: Note[]
  /** 「发送到 CLI」：预勾选便签；传入即为执行模式，不允许空任务 */
  initialNoteIds?: string[]
  /** 管理页批量发送：仅可选初选 ID 中仍未处理的便签，换执行目录不清选 */
  allowCrossDirNotes?: boolean
  /**
   * 显示「编排方式」选择（普通会话 / CLI 编排 / CLI 团队）。
   * 便签执行需要它：直接把任务送进某张编排图，而不是开一个普通会话。
   */
  allowOrchestration?: boolean
  onStart: (
    workDir: string,
    profileId: string,
    cli: CliId,
    initialPrompt?: string,
    noteIds?: string[],
    flowId?: string,
    teamId?: string,
    /** 编排任务名：由勾选便签结构化计算，避免投递文案首行的通用表头变成历史名称 */
    flowTask?: string
  ) => Promise<void>
  onClose: () => void
}

/** 新建标签：选工作目录 + 主 CLI，确认后按浏览器新标签的方式打开一个主会话 */
export function NewTabModal(props: Props): JSX.Element {
  // 默认便签是逻辑分组，不能成为终端 cwd，包括调用方误传默认目录的情况。
  const workDirs = sortWorkDirs(props.workDirs.filter((dir) => dir.trim() && !sameDir(dir, DEFAULT_NOTES_DIR)))
  const executionMode = !!props.initialNoteIds || !!props.allowCrossDirNotes
  const { cfg } = useSettings()

  // 编排方式仅在显式开启时展示（目前是便签执行），其余入口保持原来的简洁弹窗
  const flows = useMemo(
    () => (props.allowOrchestration ? cfg?.flows ?? [] : []),
    [props.allowOrchestration, cfg]
  )
  const teams = useMemo(
    () => (props.allowOrchestration ? cfg?.teams ?? [] : []),
    [props.allowOrchestration, cfg]
  )
  const flowValidation = useMemo(() => {
    const cliIds = cfg?.cliConfigs.map((item) => item.id) ?? []
    return new Map(flows.map((flow) => [flow.id, validateFlow(flow, { cliIds })]))
  }, [flows, cfg?.cliConfigs])
  const teamValidation = useMemo(() => {
    const profileIds = cfg?.cliConfigs.map((item) => item.id) ?? []
    return new Map(teams.map((team) => [team.id, validateTeam(team, { profileIds })]))
  }, [teams, cfg?.cliConfigs])
  const [pickFlowId, setPickFlowId] = useState('')
  const [pickTeamId, setPickTeamId] = useState('')

  /**
   * 执行便签这一路记住上次选的目录与 CLI：同一批便签连着发时不用每次重挑。
   * 只在挂载时读一次，之后用户在弹窗里的改动由各自的 state 管。
   */
  const [lastExec] = useState(() => readNoteExecPref())
  const [workDir, setWorkDir] = useState(() => {
    // 便签执行：调用方按便签归属算好的目录必须优先 —— 从哪个目录的便签发起就在哪个目录跑，
    // 不能被「上次执行记住的目录」抢走（用户选了别的目录的便签却弹回上次的目录就是这个坑）。
    // 只有便签落在默认逻辑分组（没有真实归属目录）时才回落到记住的偏好，普通新会话不受影响。
    const preferred = props.defaultWorkDir.trim() && !sameDir(props.defaultWorkDir, DEFAULT_NOTES_DIR)
      ? workDirs.find((dir) => sameDir(dir, props.defaultWorkDir)) ?? props.defaultWorkDir
      : ''
    if (preferred) return preferred
    if (executionMode) {
      const saved = workDirs.find((dir) => sameDir(dir, lastExec.workDir))
      if (saved) return saved
    }
    return (cfg?.launch.workDir && workDirs.find((dir) => sameDir(dir, cfg.launch.workDir))) ?? workDirs[0] ?? ''
  })
  const [profileId, setProfileId] = useState(() => {
    const available = props.profiles.filter((profile) => props.clis.some((cli) => cli.id === profile.cli && cli.installed))
    if (executionMode && available.some((profile) => profile.id === lastExec.profileId)) return lastExec.profileId
    return available.find((profile) => profile.id === props.defaultProfileId)?.id ?? available[0]?.id ?? props.defaultProfileId
  })

  const selectedFlow = flows.find((flow) => flow.id === pickFlowId)
  const selectedFlowErrors = selectedFlow ? flowValidation.get(selectedFlow.id) ?? [] : []
  const isFlowActive = Boolean(selectedFlow && selectedFlowErrors.length === 0)
  const selectedTeam = teams.find((team) => team.id === pickTeamId)
  const selectedTeamErrors = selectedTeam ? teamValidation.get(selectedTeam.id) ?? [] : []
  const isTeamActive = Boolean(selectedTeam && selectedTeamErrors.length === 0)
  // 团队模式的主 CLI 由团队配置锁定；普通会话与编排会话都由用户在这里选择
  const effectiveProfileId = isTeamActive && selectedTeam?.mainProfileId
    ? selectedTeam.mainProfileId
    : profileId

  const [busy, setBusy] = useState(false)
  const starting = useRef(false)
  const [err, setErr] = useState('')
  const available = useMemo(() => {
    if (!props.allowNotes) return []
    // 备注类便签是产出的附属说明，不作为可执行任务投给 CLI
    if (props.allowCrossDirNotes) {
      const initialIds = new Set(props.initialNoteIds ?? [])
      return (props.notes ?? []).filter(
        (note) => initialIds.has(note.id) && note.kind !== 'remark'
      )
    }
    return notesForDir(props.notes ?? [], workDir).filter(
      (note) => note.kind !== 'remark'
    )
  }, [props.allowNotes, props.allowCrossDirNotes, props.notes, props.initialNoteIds, workDir])
  const [checked, setChecked] = useState<Set<string>>(
    () => new Set(available.filter((note) => props.initialNoteIds?.includes(note.id)).map((note) => note.id))
  )
  const picked = available.filter((note) => checked.has(note.id))
  const panel = useRef<HTMLDivElement>(null)

  // 普通新会话仍按目录清选；管理页跨目录任务只更换执行位置，不改变便签归属。
  // 只认「后续切换」，挂载时不能清掉预勾选。
  const prevDir = useRef(workDir)
  useEffect(() => {
    if (prevDir.current === workDir) return
    prevDir.current = workDir
    if (!props.allowCrossDirNotes) setChecked(new Set())
  }, [workDir, props.allowCrossDirNotes])

  // 删除、状态变化或页面筛选都可能使初选 ID 失效；恢复可见时也不自动重新选中。
  useEffect(() => {
    const availableIds = new Set(available.map((note) => note.id))
    setChecked((old) => {
      const next = new Set([...old].filter((id) => availableIds.has(id)))
      return next.size === old.size ? old : next
    })
  }, [available])

  useEffect(() => {
    const opener = document.activeElement
    panel.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !busy) props.onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (opener instanceof HTMLElement) opener.focus()
    }
  }, [busy])

  const profile = props.profiles.find((p) => p.id === effectiveProfileId)
  const cliInstalled = !!profile && !!props.clis.find((c) => c.id === profile.cli)?.installed
  const ready = !!workDir.trim() && !sameDir(workDir, DEFAULT_NOTES_DIR) && cliInstalled && !busy && (!executionMode || picked.length > 0)
  const cliStatus = props.clis.find((c) => c.id === profile?.cli)
  const permissionOptions = cliStatus?.permissionOptions ?? []
  const [localPermissions, setLocalPermissions] = useState<Record<string, string>>({})
  const currentPermissionMode = profile ? (localPermissions[profile.id] ?? profile.permissionMode) : ''
  const currentPermission =
    permissionOptions.find((opt) => opt.id === currentPermissionMode) ?? permissionOptions[0]

  const updateProfilePermission = async (targetId: string, newMode: string): Promise<void> => {
    setLocalPermissions((old) => ({ ...old, [targetId]: newMode }))
    try {
      const cfg = await window.clichilds.configGet()
      const nextProfiles = cfg.cliConfigs.map((p: CliConfig) =>
        p.id === targetId ? { ...p, permissionMode: newMode } : p
      )
      await saveConfig({ ...cfg, cliConfigs: nextProfiles })
    } catch {
      // 容错处理
    }
  }

  const start = async (): Promise<void> => {
    if (starting.current) return
    if (!profile) {
      setErr('请选择主 CLI')
      return
    }
    if (executionMode && picked.length === 0) {
      setErr('请至少选择一条便签')
      return
    }
    if (!ready) return
    starting.current = true
    setBusy(true)
    setErr('')
    try {
      const { text, omitted } = buildNotesPrompt(picked, !!props.initialNoteIds)
      const effectivePicked = picked.slice(0, picked.length - omitted)
      const noteIds = effectivePicked.map((note) => note.id)
      if (executionMode && noteIds.length === 0) throw new Error('没有可发送的便签，请重新选择')
      if (omitted > 0) toast(`便签内容过长，已省略 ${omitted} 条`)
      const flowTask = isFlowActive && effectivePicked[0] ? noteTaskName(effectivePicked[0]) : undefined
      await props.onStart(
        workDir,
        profile.id,
        profile.cli,
        text || undefined,
        noteIds,
        isFlowActive ? selectedFlow?.id : undefined,
        isTeamActive ? selectedTeam?.id : undefined,
        flowTask
      )
      // 发成功了才记这一次的选择；团队模式主 CLI 由团队锁定，不覆盖普通会话的默认值
      if (executionMode && !isFlowActive && !isTeamActive) rememberNoteExecPref({ workDir, profileId: profile.id })
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      starting.current = false
      setBusy(false)
    }
  }

  return createPortal(
    <div
      className="picker-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) props.onClose()
      }}
    >
      <div className="picker-panel" ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label={props.title ?? '新建标签'}>
        <div className="picker-head">
          <h2>{props.title ?? '新建标签'}</h2>
          <span className="hint">{props.hint ?? '选工作目录与主 CLI，在新标签里打开主终端'}</span>
          <span className="spacer" />
          <span className="hint">{workDirs.length} 个目录</span>
        </div>

        <div className="picker-body">
          {props.allowOrchestration && (
            <section className="section">
              <div className="section-head">
                <h2>编排方式</h2>
                <span className="hint">
                  {isTeamActive
                    ? `已启用 CLI 团队「${selectedTeam!.name}」，主 CLI 按成员擅长自主调度`
                    : isFlowActive
                      ? `已启用「${selectedFlow!.name}」，主 CLI 在下方选择`
                      : '默认普通会话；选择已通过校验的编排或 CLI 团队可自动串联多个 CLI'}
                </span>
              </div>
              <div className="launch-switch-group">
                <button
                  type="button"
                  className={`launch-switch-pill ${!isFlowActive && !isTeamActive ? 'on' : ''}`}
                  disabled={busy}
                  onClick={() => {
                    setPickFlowId('')
                    setPickTeamId('')
                  }}
                >
                  <b>普通会话</b>
                  <small>自由对话与分发</small>
                </button>
                {flows.map((flow) => {
                  const errors = flowValidation.get(flow.id) ?? []
                  const hasErr = errors.length > 0
                  return (
                    <button
                      key={flow.id}
                      type="button"
                      className={`launch-switch-pill ${pickFlowId === flow.id && !hasErr ? 'on' : ''} ${hasErr ? 'missing' : ''}`}
                      disabled={busy || hasErr}
                      title={hasErr ? `不可用：${errors[0]}` : `启用编排「${flow.name}」`}
                      onClick={() => {
                        setPickTeamId('')
                        setPickFlowId(flow.id)
                      }}
                    >
                      <b>{flow.name}</b>
                      <small>{hasErr ? '校验未通过' : '自动编排'}</small>
                    </button>
                  )
                })}
                {teams.map((team) => {
                  const errors = teamValidation.get(team.id) ?? []
                  const hasErr = errors.length > 0
                  return (
                    <button
                      key={team.id}
                      type="button"
                      className={`launch-switch-pill ${pickTeamId === team.id && !hasErr ? 'on' : ''} ${hasErr ? 'missing' : ''}`}
                      disabled={busy || hasErr}
                      title={hasErr ? `不可用：${errors[0]}` : `启用 CLI 团队「${team.name}」`}
                      onClick={() => {
                        setPickFlowId('')
                        setPickTeamId(team.id)
                      }}
                    >
                      <b>{team.name}</b>
                      <small>{hasErr ? '校验未通过' : 'CLI 团队'}</small>
                    </button>
                  )
                })}
              </div>
            </section>
          )}

          <section className="section">
            <div className="section-head">
              <h2>工作目录</h2>
              <span className="hint">主终端在该目录运行</span>
            </div>
            {workDirs.length === 0 ? (
              <div className="empty">还没有工作目录 —— 到左侧「目录」页添加至少 1 个。</div>
            ) : (
              <div className="pick-grid">
                {workDirs.map((d) => (
                  <button
                    key={d}
                    type="button"
                    className={`pick-card ${workDir === d ? 'on' : ''}`}
                    disabled={busy}
                    onClick={() => setWorkDir(d)}
                    title={d}
                  >
                    <span className="pick-title">{d}</span>
                    <span className="pick-sub">{workDir === d ? '已选中' : '点击选择'}</span>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="section">
            <div className="section-head">
              <h2>主 CLI</h2>
              <span className="hint">
                {isTeamActive
                  ? '已按团队锁定'
                  : isFlowActive
                    ? '编排会话的主 CLI 由这里选择（负责总结与归档）'
                    : '只选一个'}
              </span>
            </div>
            <ProfileChoiceGrid
              profiles={props.profiles.map((p) =>
                localPermissions[p.id] ? { ...p, permissionMode: localPermissions[p.id] } : p
              )}
              clis={props.clis}
              selectedIds={effectiveProfileId ? [effectiveProfileId] : []}
              onChange={(ids) => {
                if (isTeamActive) return
                setProfileId(ids[0] ?? '')
              }}
            />
            {profile && permissionOptions.length > 0 && (
              <div className="main-cli-permission-bar">
                <span className="perm-label">运行权限</span>
                <SelectCombo
                  className={`main-permission-select ${currentPermission?.dangerous ? 'danger-select' : ''}`}
                  value={currentPermissionMode}
                  title={currentPermission?.description}
                  disabled={busy}
                  onChange={(val) => void updateProfilePermission(profile.id, val)}
                  options={permissionOptions.map((opt) => ({
                    value: opt.id,
                    label: `${opt.label}${opt.dangerous ? '（高危）' : ''}`
                  }))}
                />
                {currentPermission?.description && (
                  <span className="perm-desc">{currentPermission.description}</span>
                )}
              </div>
            )}
          </section>

          {props.allowNotes ? (
            <section className="section">
              <div className="section-head">
                <h2>注入便签</h2>
                <span className="hint">勾选的便签会在会话就绪后作为第一条消息发出</span>
                <span className="spacer" />
                <span className="hint">
                  {available.length} 条可选 · 已选 {picked.length}
                </span>
              </div>
              {props.allowCrossDirNotes && <p className="hint">仅展示本次选中的未处理便签，原归属如下；切换执行目录不会清空选择。</p>}
              {available.length === 0 ? (
                <div className="empty">{props.allowCrossDirNotes ? '本次选择中已无可执行的便签，请取消后重新选择。' :
                  props.initialNoteIds ? '该工作目录没有未处理的便签。' : '该工作目录还没有便签 —— 在终端/对话详情/产出/变更窗口里右键「加入便签」。'}</div>
              ) : (
                <div className="notes-pick">
                  {available.map((note) => {
                    const on = checked.has(note.id)
                    return (
                      <label key={note.id} className={`notes-pick-row ${on ? 'on' : ''}`} title={note.content}>
                        <input
                          type="checkbox"
                          checked={on}
                          disabled={busy}
                          onChange={() =>
                            setChecked((old) => {
                              const next = new Set(old)
                              if (next.has(note.id)) next.delete(note.id)
                              else next.add(note.id)
                              return next
                            })
                          }
                        />
                        <span className="notes-pick-title">{noteTitle(note)}</span>
                        <span className={`note-kind ${note.kind}`}>{noteKindLabel(note.kind)}</span>
                        {executionMode && <span className="hint notes-group-path"
                          title={sameDir(note.workDir, DEFAULT_NOTES_DIR) ? '存储于全局数据目录' : note.workDir}>原归属：{dirBase(note.workDir)}</span>}
                        <span className="notes-pick-time">{noteStamp(note.createdAt)}</span>
                      </label>
                    )
                  })}
                </div>
              )}
            </section>
          ) : null}
        </div>

        <div className="picker-foot">
          {err ? <span className="error">{err}</span> : <span className="hint">确认后立即拉起新的主终端</span>}          <span className="spacer" />
          <button type="button" disabled={busy} onClick={props.onClose}>
            取消
          </button>
          <button type="button" className="primary" disabled={!ready} onClick={() => void start()}>
            {busy ? '启动中…' : (props.submitLabel ?? '打开标签')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
