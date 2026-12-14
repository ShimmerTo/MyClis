import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { DEFAULT_NOTES_DIR } from '@shared/types'
import type { AppConfig, CliStatus, ScheduleRepeat, ScheduledTask } from '@shared/types'
import {
  SCHEDULE_REPEATS,
  WEEKDAY_LABELS,
  describeSchedule,
  formatRunAt,
  localInputOf,
  nextRunAt,
  parseClock,
  parseLocalInput
} from '@shared/schedule'
import { profileFullLabel } from '@shared/profile'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { ProfileChoiceGrid } from '../components/ProfileChoiceGrid'
import { Section } from '../components/SettingsSections'
import { SelectCombo } from '../components/SelectCombo'
import { toastOk, toastFail } from '../components/ToastHost'
import { dirBase, ipcErrorText, sameDir } from '../notes'
import { useScheduledTasks, useSettings } from '../store'

/** 最近一次运行状态的中文文案；从未运行时不显示 */
const STATUS_LABEL: Record<NonNullable<ScheduledTask['lastStatus']>, string> = {
  running: '运行中',
  success: '上次已启动',
  error: '上次失败'
}

/** 一次性任务是否已错过执行时间（只看计划，不看是否真的跑过） */
function isPastOnce(task: ScheduledTask, now: number): boolean {
  if (task.repeat !== 'once') return false
  const ts = parseLocalInput(task.runAt)
  return ts === null || ts <= now
}

type IconName = 'clock' | 'calendar' | 'edit' | 'play' | 'trash' | 'info' | 'file' | 'plus'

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
    case 'clock':
      return (
        <svg {...base}>
          <circle cx="8" cy="8" r="6.2" />
          <path d="M8 4.4V8l2.4 1.6" />
        </svg>
      )
    case 'calendar':
      return (
        <svg {...base}>
          <rect x="2" y="3.2" width="12" height="10.4" rx="1.4" />
          <path d="M2 6.4h12M5.4 2v2.4M10.6 2v2.4" />
        </svg>
      )
    case 'edit':
      return (
        <svg {...base}>
          <path d="M11.3 2.4a1.4 1.4 0 0 1 2 2L5 12.7 2.5 13.5l.8-2.5 8-8.6Z" />
        </svg>
      )
    case 'play':
      return (
        <svg {...base}>
          <path d="M5 3.2 12.4 8 5 12.8V3.2Z" />
        </svg>
      )
    case 'trash':
      return (
        <svg {...base}>
          <path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M4.8 4.5l.5 8h5.4l.5-8" />
        </svg>
      )
    case 'info':
      return (
        <svg {...base}>
          <path d="M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z" />
          <path d="M8 7.4v3.4M8 5.2h.01" />
        </svg>
      )
    case 'file':
      return (
        <svg {...base}>
          <path d="M4 1.8h5l3 3v9.4H4V1.8Z" />
          <path d="M9 1.8v3h3M6 8.4h4M6 10.8h4" />
        </svg>
      )
    case 'plus':
      return (
        <svg {...base}>
          <path d="M8 3v10M3 8h10" />
        </svg>
      )
  }
}

/** Octop 开关：真实 checkbox 藏在视觉轨道下，保留键盘聚焦与空格切换 */
function Switch(props: {
  checked: boolean
  title: string
  disabled?: boolean
  onChange: (checked: boolean) => void
}): JSX.Element {
  return (
    <label className={`oc-sched-switch${props.checked ? ' on' : ''}`} title={props.title}>
      <input
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        aria-label={props.title}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      <span className="oc-sched-switch-track" aria-hidden="true" />
    </label>
  )
}

/** 列表行状态标签：文案取真实运行状态，配色按设计稿 ok / warn / err / info */
function stateTag(task: ScheduledTask): { kind: string; text: string; title?: string } {
  if (task.lastStatus === 'running') return { kind: 'info', text: STATUS_LABEL.running }
  if (task.lastStatus === 'error') return { kind: 'err', text: STATUS_LABEL.error }
  if (task.lastStatus === 'success') {
    return { kind: 'ok', text: STATUS_LABEL.success, title: '仅表示 CLI 会话已拉起，不代表提示词投递成功' }
  }
  if (!task.enabled) return { kind: 'off', text: '已停用' }
  return { kind: 'warn', text: '待触发' }
}

/** 新建 / 编辑定时任务的弹窗；task 为 null 表示新建 */
function TaskEditor(props: {
  task: ScheduledTask | null
  cfg: AppConfig
  clis: CliStatus[]
  onClose: () => void
  onSaved: (tasks: ScheduledTask[], message: string) => void
}): JSX.Element {
  const workDirs = props.cfg.workDirs.filter((dir) => dir.trim() && !sameDir(dir, DEFAULT_NOTES_DIR))
  const profileExists = (id: string): boolean => props.cfg.cliConfigs.some((profile) => profile.id === id)
  const fallbackProfile = props.cfg.cliConfigs.find(
    (profile) => props.clis.some((cli) => cli.id === profile.cli && cli.installed)
  )
  // 编辑已有任务时保留原值：目录/档案失效要提示用户重选，不能静默改绑到其它目标
  const originalDirMissing =
    !!props.task && !workDirs.some((dir) => sameDir(dir, props.task!.workDir))
  const originalProfileMissing = !!props.task && !profileExists(props.task.profileId)
  const initialProfile = props.task
    ? props.task.profileId
    : profileExists(props.cfg.launch.mainCliId)
      ? props.cfg.launch.mainCliId
      : fallbackProfile?.id ?? ''

  const [name, setName] = useState(props.task?.name ?? '')
  const [workDir, setWorkDir] = useState(() => {
    if (props.task) return props.task.workDir
    return workDirs.find((dir) => sameDir(dir, props.cfg.launch.workDir)) ?? workDirs[0] ?? ''
  })
  const [profileId, setProfileId] = useState(initialProfile)
  const [prompt, setPrompt] = useState(props.task?.prompt ?? '')
  const [repeat, setRepeat] = useState<ScheduleRepeat>(props.task?.repeat ?? 'once')
  const [runAt, setRunAt] = useState(() =>
    props.task?.runAt || localInputOf(Date.now() + 5 * 60 * 1000)
  )
  const [time, setTime] = useState(props.task?.time || '09:00:00')
  const [weekday, setWeekday] = useState(props.task?.weekday ?? new Date().getDay())
  const [monthDay, setMonthDay] = useState(props.task?.monthDay ?? new Date().getDate())
  // 到点启动的会话是否纳入长期记忆待总结清单；旧任务没有该字段时默认开
  const [memoryEnabled, setMemoryEnabled] = useState(props.task?.memoryEnabled ?? true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  // 原目标失效且用户还没重选：保存按钮保持禁用，避免把失效值或默认值静默写回去
  const dirNeedsPick = !!props.task && originalDirMissing && sameDir(workDir, props.task.workDir)
  const profileNeedsPick = !!props.task && originalProfileMissing && profileId === props.task.profileId

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) props.onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, props])

  const selectedProfile = props.cfg.cliConfigs.find((profile) => profile.id === profileId)
  const cliInstalled = !!selectedProfile && props.clis.some(
    (cli) => cli.id === selectedProfile.cli && cli.installed
  )
  const draft: ScheduledTask = {
    id: props.task?.id ?? '',
    name: name.trim(),
    enabled: props.task?.enabled ?? true,
    workDir,
    profileId,
    prompt: prompt.trim(),
    repeat,
    runAt,
    time,
    weekday,
    monthDay,
    memoryEnabled,
    nextRunAt: null,
    createdAt: props.task?.createdAt ?? 0,
    updatedAt: 0
  }
  const preview = nextRunAt(draft, Date.now())

  const save = async (): Promise<void> => {
    if (busy) return
    if (dirNeedsPick) {
      setErr('原工作目录已不在清单，请重新选择后再保存')
      return
    }
    if (profileNeedsPick) {
      setErr('原 CLI 档案已删除，请重新选择后再保存')
      return
    }
    if (!workDir.trim()) {
      setErr('请选择工作目录')
      return
    }
    if (!profileId.trim()) {
      setErr('请选择 CLI 档案')
      return
    }
    if (!cliInstalled) {
      setErr('所选 CLI 当前未安装或不可用，请换一个档案')
      return
    }
    if (!prompt.trim()) {
      setErr('请填写要投递的提示词')
      return
    }
    if (repeat === 'once' && parseLocalInput(runAt) === null) {
      setErr('请选择有效的执行日期与时间')
      return
    }
    if (repeat !== 'once' && parseClock(time) === null) {
      setErr('请填写有效的执行时刻（时:分:秒）')
      return
    }
    setBusy(true)
    setErr('')
    try {
      const tasks = await window.clichilds.scheduleSave(draft)
      props.onSaved(tasks, props.task ? '定时任务已保存' : '定时任务已创建')
    } catch (error: unknown) {
      setErr(ipcErrorText(error))
      setBusy(false)
    }
  }

  return createPortal(
    <div
      className="picker-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) props.onClose()
      }}
    >
      <div className="picker-panel schedule-picker oc-sched-modal" role="dialog" aria-modal="true" aria-label={props.task ? '编辑定时任务' : '新建定时任务'}>
        <div className="picker-head">
          <h2>{props.task ? '编辑定时任务' : '新建定时任务'}</h2>
          <span className="hint">到点后在所选目录启动 CLI，并把提示词作为首条消息投递</span>
          <span className="spacer" />
          <span className="hint">{props.cfg.cliConfigs.length} 个档案</span>
        </div>

        <div className="picker-body">
          <Section title="基本信息" hint="任务名留空时取提示词前 24 字">
            <div className="schedule-form-row">
              <label htmlFor="schedule-name">任务名</label>
              <input
                id="schedule-name"
                value={name}
                placeholder="如：每日代码检查"
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="schedule-form-row">
              <label htmlFor="schedule-dir">工作目录</label>
              {workDirs.length === 0 ? (
                <span className="error">还没有工作目录，请先到「工作目录」页添加</span>
              ) : (
                <SelectCombo
                  id="schedule-dir"
                  value={workDir}
                  onChange={(val) => setWorkDir(val)}
                  options={[
                    ...(dirNeedsPick
                      ? [
                          {
                            value: props.task!.workDir,
                            label: `${props.task!.workDir}（已不在清单，请重新选择）`,
                            disabled: true
                          }
                        ]
                      : []),
                    ...workDirs.map((dir) => ({ value: dir, label: dir }))
                  ]}
                />
              )}
            </div>
            {dirNeedsPick && (
              <p className="error">原工作目录已不在清单，请重新选择后再保存。</p>
            )}
          </Section>

          <Section title="CLI 与模型" hint="模型与权限跟随所选档案">
            <ProfileChoiceGrid
              profiles={props.cfg.cliConfigs}
              clis={props.clis}
              selectedIds={profileId ? [profileId] : []}
              onChange={(ids) => setProfileId(ids[0] ?? '')}
            />
            {profileNeedsPick && (
              <p className="error">原 CLI 档案已删除，请重新选择后再保存。</p>
            )}
            {selectedProfile && (
              <p className="hint schedule-profile-hint">
                {profileFullLabel(selectedProfile, props.clis)}
                {cliInstalled ? '' : ' · 当前不可用'}
              </p>
            )}
          </Section>

          <Section title="执行计划" hint="时间精确到小时、分钟、秒">
            <div className="schedule-form-row">
              <label>重复方式</label>
              <div className="schedule-seg">
                {SCHEDULE_REPEATS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={repeat === item.id ? 'on' : ''}
                    title={item.hint}
                    onClick={() => setRepeat(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            {repeat === 'once' ? (
              <div className="schedule-form-row">
                <label htmlFor="schedule-run-at">执行时间</label>
                <input
                  id="schedule-run-at"
                  type="datetime-local"
                  step="1"
                  value={runAt}
                  onChange={(event) => setRunAt(event.target.value)}
                />
              </div>
            ) : (
              <div className="schedule-form-row">
                <label htmlFor="schedule-time">执行时刻</label>
                <input
                  id="schedule-time"
                  type="time"
                  step="1"
                  value={time}
                  onChange={(event) => setTime(event.target.value)}
                />
              </div>
            )}
            {repeat === 'weekly' && (
              <div className="schedule-form-row">
                <label htmlFor="schedule-weekday">星期</label>
                <SelectCombo
                  id="schedule-weekday"
                  value={String(weekday)}
                  onChange={(val) => setWeekday(Number(val))}
                  options={WEEKDAY_LABELS.map((label, index) => ({
                    value: String(index),
                    label
                  }))}
                />
              </div>
            )}
            {repeat === 'monthly' && (
              <div className="schedule-form-row">
                <label htmlFor="schedule-month-day">每月几号</label>
                <input
                  id="schedule-month-day"
                  type="number"
                  min={1}
                  max={31}
                  value={monthDay}
                  onChange={(event) => setMonthDay(Number(event.target.value))}
                />
                <span className="hint">当月没有这一天时按最后一天执行</span>
              </div>
            )}
            <p className="hint">
              {preview !== null
                ? `预计下一次：${formatRunAt(preview)}`
                : repeat === 'once'
                  ? '所选时间已过：保存后会立即补跑一次'
                  : '时间格式不完整，暂时无法计算下一次'}
            </p>
          </Section>

          <Section title="提示词" hint="应用退出后不会自动触发；重新打开会补跑错过的一次性任务">
            <textarea
              className="note-textarea schedule-prompt-input"
              rows={7}
              value={prompt}
              placeholder="到点后投递给 CLI 的内容，比如：检查当前工作目录的代码并输出报告"
              onChange={(event) => setPrompt(event.target.value)}
            />
          </Section>

          <Section title="长期记忆" hint="控制到点启动的会话是否进入长期记忆复盘体系">
            <div className="oc-sched-switch-row">
              <div className="k">
                纳入长期记忆
                <small>开启后，到点启动的会话会进入「长期记忆 → 待总结会话」清单，由记忆复盘沉淀；关闭后不登记为待总结会话，也不计入待总结数量。</small>
              </div>
              <Switch
                checked={memoryEnabled}
                title={memoryEnabled ? '关闭：该会话不纳入长期记忆' : '开启：该会话纳入长期记忆'}
                onChange={(checked) => setMemoryEnabled(checked)}
              />
            </div>
          </Section>
        </div>

        <div className="picker-foot">
          {err ? <span className="error">{err}</span> : <span className="hint">保存后按计划自动启动；可随时停用或立即运行</span>}
          <span className="spacer" />
          <button type="button" disabled={busy} onClick={props.onClose}>取消</button>
          <button
            type="button"
            className="primary"
            disabled={busy || workDirs.length === 0 || dirNeedsPick || profileNeedsPick}
            onClick={() => void save()}
          >
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}

export default function ScheduledTasksPage({ onNav }: { onNav: (v: View) => void }): JSX.Element {
  const { cfg, clis } = useSettings()
  const tasks = useScheduledTasks((error: unknown) => toastFail(ipcErrorText(error)))
  const [modal, setModal] = useState<{ task: ScheduledTask | null } | null>(null)
  const [pendingRemove, setPendingRemove] = useState<ScheduledTask | null>(null)
  const [pendingEnable, setPendingEnable] = useState<ScheduledTask | null>(null)
  const [busyId, setBusyId] = useState('')
  const [selectedId, setSelectedId] = useState('')

  /** 选中任务按 id 绑定；删除后选中项失效时回落到第一条，避免右栏显示已删任务 */
  const selectedTask = tasks.find((task) => task.id === selectedId) ?? tasks[0] ?? null
  const activeId = selectedTask?.id ?? ''

  /** 真正翻转 enabled；已过期的一次性任务启用后会立即补跑，由 toggle 先弹确认 */
  const applyToggle = async (task: ScheduledTask): Promise<void> => {
    if (busyId) return
    const enabling = !task.enabled
    const runsImmediately = enabling && isPastOnce(task, Date.now())
    setBusyId(task.id)
    try {
      await window.clichilds.scheduleSave({ ...task, enabled: enabling })
      toastOk(!enabling ? '已停用定时任务' : runsImmediately ? '已启用，任务将立即运行一次' : '已启用定时任务')
    } catch (error: unknown) {
      toastFail(ipcErrorText(error))
    } finally {
      setBusyId('')
    }
  }
  /** 停用 / 启用：已过期的一次性任务启用后会立刻补跑，先让用户确认 */
  const toggle = (task: ScheduledTask): void => {
    if (busyId) return
    if (!task.enabled && isPastOnce(task, Date.now())) {
      setPendingEnable(task)
      return
    }
    void applyToggle(task)
  }
  /** 立即运行：不等待会话真正启动，运行状态由主进程后续推送 */
  const runNow = async (task: ScheduledTask): Promise<void> => {
    if (busyId) return
    setBusyId(task.id)
    try {
      await window.clichilds.scheduleRunNow(task.id)
      toastOk('已开始运行定时任务')
    } catch (error: unknown) {
      toastFail(ipcErrorText(error))
    } finally {
      setBusyId('')
    }
  }
  const remove = async (task: ScheduledTask): Promise<void> => {
    try {
      await window.clichilds.scheduleRemove(task.id)
      toastOk('已删除定时任务')
    } catch (error: unknown) {
      toastFail(ipcErrorText(error))
    } finally {
      setPendingRemove(null)
    }
  }

  const detailProfile = selectedTask && cfg
    ? cfg.cliConfigs.find((item) => item.id === selectedTask.profileId)
    : undefined
  const detailDirMissing = Boolean(selectedTask && cfg && !cfg.workDirs.some((dir) => sameDir(dir, selectedTask.workDir)))
  const detailNext = selectedTask
    ? selectedTask.lastStatus === 'running'
      ? '运行中'
      : selectedTask.enabled
        ? formatRunAt(selectedTask.nextRunAt)
        : selectedTask.repeat === 'once' && selectedTask.lastRunAt
          ? '已执行'
          : '已停用'
    : ''

  return (
    <AppShell
      view="schedules"
      onNav={onNav}
      title="定时任务"
      desc="按计划自动启动 CLI 并投递提示词；支持一次性、每天、每周与每月"
      actions={
        <button type="button" className="oc-btn-primary" onClick={() => setModal({ task: null })}>
          <Icon name="plus" size={14} />新建定时任务
        </button>
      }
    >
      <div className="oc-sched-page">
        <div className="oc-sched-split">
          {/* 左：任务列表 */}
          <section className="oc-sched-card oc-sched-list-card">
            <div className="oc-sched-card-head">
              <span className="oc-icon-box"><Icon name="clock" /></span>
              <div className="oc-card-head-main">
                <h3>任务列表</h3>
                <div className="sub">应用退出后不会自动触发；重新打开会补跑错过的一次性任务</div>
              </div>
              <span className="oc-badge-mini">{tasks.length}</span>
            </div>
            <div className="oc-sched-card-body tight">
              <p className="hint" style={{ margin: '0 0 10px' }}>
                「上次已启动」仅表示 CLI 会话已拉起，不代表提示词投递完成；投递失败会写入最近错误。
              </p>
              {tasks.length === 0 ? (
                <div className="oc-sched-empty">还没有定时任务 —— 新建一条，选择工作目录、CLI 档案、提示词与执行时间。</div>
              ) : (
                <div className="oc-sched-list">
                  {tasks.map((task) => {
                    const profile = cfg?.cliConfigs.find((item) => item.id === task.profileId)
                    const dirMissing = cfg ? !cfg.workDirs.some((dir) => sameDir(dir, task.workDir)) : false
                    const state = stateTag(task)
                    const on = task.id === activeId
                    return (
                      <article key={task.id} className={`oc-sched-row${on ? ' on' : ''}`}>
                        <span className={`oc-icon-box${on ? '' : ' neutral'}`}><Icon name="calendar" /></span>
                        <div
                          className="oc-sched-row-main"
                          role="button"
                          tabIndex={0}
                          onClick={() => setSelectedId(task.id)}
                          onKeyDown={(event) => {
                            if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                              event.preventDefault()
                              setSelectedId(task.id)
                            }
                          }}
                        >
                          <div className="oc-sched-row-title">{task.name}</div>
                          <div className="oc-sched-row-sub">
                            {describeSchedule(task)} · <span title={task.workDir}>目录 {dirBase(task.workDir)}{dirMissing ? '（已不在清单）' : ''}</span> · {cfg ? (profile ? profileFullLabel(profile, clis) : 'CLI 档案已删除') : '—'} · 记忆 {task.memoryEnabled === false ? '关' : '开'}
                            {task.lastError ? <span className="oc-dot err" style={{ marginLeft: 6 }} title={task.lastError} /> : null}
                          </div>
                          <div className="oc-sched-row-desc" title={task.prompt}>{task.prompt}</div>
                        </div>
                        <div className="oc-sched-row-side">
                          <span className={`oc-tag ${state.kind}`} title={state.title}>
                            <span className={`oc-dot ${state.kind}`} />{state.text}
                          </span>
                          <Switch
                            checked={task.enabled}
                            title={task.enabled ? '停用任务' : '启用任务'}
                            disabled={busyId === task.id || task.lastStatus === 'running'}
                            onChange={() => toggle(task)}
                          />
                        </div>
                        <div className="oc-sched-row-actions">
                          <button
                            type="button"
                            className="oc-sched-icon-btn"
                            title="编辑任务"
                            disabled={busyId === task.id || task.lastStatus === 'running'}
                            onClick={() => setModal({ task })}
                          >
                            <Icon name="edit" size={14} />
                          </button>
                          <button
                            type="button"
                            className="oc-sched-icon-btn"
                            title="立即运行"
                            disabled={busyId === task.id || task.lastStatus === 'running'}
                            onClick={() => void runNow(task)}
                          >
                            <Icon name="play" size={14} />
                          </button>
                          <button
                            type="button"
                            className="oc-sched-icon-btn danger"
                            title="删除任务（需二次确认）"
                            disabled={busyId === task.id}
                            onClick={() => setPendingRemove(task)}
                          >
                            <Icon name="trash" size={14} />
                          </button>
                        </div>
                      </article>
                    )
                  })}
                </div>
              )}
            </div>
          </section>

          {/* 右：任务详情（选中态按 id 绑定，数据全部取自真实任务） */}
          <section className="oc-sched-card oc-sched-detail">
            <div className="oc-sched-card-head">
              <span className="oc-icon-box"><Icon name="file" /></span>
              <div className="oc-card-head-main">
                <h3>任务详情</h3>
                <div className="sub">选中任务后查看完整配置</div>
              </div>
            </div>
            {!selectedTask ? (
              <div className="oc-sched-card-body tight">
                <div className="oc-sched-empty">暂无定时任务详情</div>
              </div>
            ) : (
              <>
                <div className="oc-sched-card-body tight">
                  <div className="oc-sched-kv"><span className="k">任务名</span><span className="v">{selectedTask.name}</span></div>
                  <div className="oc-sched-kv"><span className="k">执行计划</span><span className="v">{describeSchedule(selectedTask)}</span></div>
                  <div className="oc-sched-kv"><span className="k">下一次</span><span className="v">{detailNext}</span></div>
                  <div className="oc-sched-kv"><span className="k">主 CLI / 模型</span><span className="v">{cfg ? (detailProfile ? profileFullLabel(detailProfile, clis) : 'CLI 档案已删除') : '—'}</span></div>
                  <div className="oc-sched-kv"><span className="k">工作目录</span><span className="v" title={selectedTask.workDir}>{dirBase(selectedTask.workDir)}{detailDirMissing ? '（已不在清单）' : ''}</span></div>
                  <div className="oc-sched-kv">
                    <span className="k">状态</span>
                    <span className="v">
                      <span className={`oc-tag ${selectedTask.enabled ? 'ok' : 'off'}`}>
                        <span className={`oc-dot ${selectedTask.enabled ? 'ok' : ''}`} />{selectedTask.enabled ? '已启用' : '已停用'}
                      </span>
                    </span>
                  </div>
                  <div className="oc-sched-kv">
                    <span className="k">纳入长期记忆</span>
                    <span className="v">{selectedTask.memoryEnabled === false ? '关（会话不进入待总结清单）' : '开'}</span>
                  </div>
                  <div className="oc-sched-kv"><span className="k">上次运行</span><span className="v">{selectedTask.lastRunAt ? formatRunAt(selectedTask.lastRunAt) : '—'}</span></div>
                  {selectedTask.lastError ? (
                    <div className="oc-sched-kv"><span className="k">最近错误</span><span className="v" style={{ color: 'var(--err)' }} title={selectedTask.lastError}>{selectedTask.lastError}</span></div>
                  ) : null}
                  <div className="oc-sched-prompt-box">{selectedTask.prompt}</div>
                  <div className="oc-sched-callout">
                    <Icon name="info" size={14} />
                    <span>到点自动触发，也可点行尾「立即运行」手动执行；上次结果已落盘。</span>
                  </div>
                </div>
                <div className="oc-sched-card-foot">
                  <span className="hint">时间精确到小时、分钟、秒</span>
                  <span className="spacer" />
                  <button type="button" className="oc-btn-soft" onClick={() => setModal({ task: selectedTask })}>
                    <Icon name="edit" size={13} />编辑任务
                  </button>
                </div>
              </>
            )}
          </section>
        </div>
      </div>

      {pendingEnable && (
        <ConfirmDialog
          title="启用一次性任务"
          confirmText="启用并运行"
          onCancel={() => setPendingEnable(null)}
          onConfirm={() => {
            const task = pendingEnable
            setPendingEnable(null)
            void applyToggle(task)
          }}
        >
          任务「{pendingEnable.name}」的执行时间 {formatRunAt(parseLocalInput(pendingEnable.runAt))} 已过，
          启用后会立即运行一次并拉起 CLI 会话。是否继续？
        </ConfirmDialog>
      )}

      {pendingRemove && (
        <ConfirmDialog
          title="删除定时任务"
          confirmText="删除"
          onCancel={() => setPendingRemove(null)}
          onConfirm={() => void remove(pendingRemove)}
        >
          将删除「{pendingRemove.name}」及它的运行状态记录（删什么）；到点不再自动触发，已启动的会话与历史运行结果不受影响（后果）；此操作不可撤销，只能重新创建（是否可逆）。
        </ConfirmDialog>
      )}

      {modal && cfg && (
        <TaskEditor
          task={modal.task}
          cfg={cfg}
          clis={clis}
          onClose={() => setModal(null)}
          onSaved={(_next, message) => {
            setModal(null)
            toastOk(message)
          }}
        />
      )}
    </AppShell>
  )
}
