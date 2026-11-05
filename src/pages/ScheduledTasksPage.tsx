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
import { AppShell, Chips } from '../components/AppShell'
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
      <div className="picker-panel schedule-picker" role="dialog" aria-modal="true" aria-label={props.task ? '编辑定时任务' : '新建定时任务'}>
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
  const enabledCount = tasks.filter((task) => task.enabled).length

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

  return (
    <AppShell
      view="schedules"
      onNav={onNav}
      title="定时任务"
      desc="按计划自动启动 CLI 并投递提示词；支持一次性、每天、每周与每月"
      chips={<Chips items={[{ text: `任务 ${tasks.length}`, ok: tasks.length > 0 }, { text: `启用 ${enabledCount}`, ok: enabledCount > 0 }]} />}
    >
      <Section
        title="任务列表"
        hint={`${enabledCount} 个启用 / 共 ${tasks.length} 个`}
        action={<button type="button" className="primary" onClick={() => setModal({ task: null })}>新建任务</button>}
      >
        <p className="hint">
          「上次已启动」仅表示 CLI 会话已拉起，不代表提示词投递完成；投递失败会写入最近错误。
        </p>
        {tasks.length === 0 ? (
          <div className="empty">还没有定时任务 —— 新建一条，选择工作目录、CLI 档案、提示词与执行时间。</div>
        ) : (
          <div className="schedule-list">
            {tasks.map((task) => {
              const profile = cfg?.cliConfigs.find((item) => item.id === task.profileId)
              const dirMissing = cfg ? !cfg.workDirs.some((dir) => sameDir(dir, task.workDir)) : false
              const running = task.lastStatus === 'running'
              const nextText = running
                ? '运行中'
                : task.enabled
                  ? formatRunAt(task.nextRunAt)
                  : task.repeat === 'once' && task.lastRunAt
                    ? '已执行'
                    : '已停用'
              return (
                <article key={task.id} className={`schedule-card${task.enabled || running ? '' : ' is-off'}`}>
                  <div className="schedule-card-main">
                    <div className="schedule-card-title">
                      <b>{task.name}</b>
                      <span className={`schedule-plan ${task.enabled || running ? '' : 'is-off'}`}>{describeSchedule(task)}</span>
                      {task.lastStatus && (
                        <span
                          className={`schedule-state ${task.lastStatus}`}
                          title={task.lastStatus === 'success' ? '仅表示 CLI 会话已拉起，不代表提示词投递成功' : undefined}
                        >
                          {STATUS_LABEL[task.lastStatus]}
                        </span>
                      )}
                    </div>
                    <div className="schedule-meta">
                      <span>下一次：{nextText}</span>
                      <span title={task.workDir}>目录：{dirBase(task.workDir)}{dirMissing ? '（已不在清单）' : ''}</span>
                      <span>{profile ? profileFullLabel(profile, clis) : 'CLI 档案已删除'}</span>
                      {task.lastRunAt ? <span>上次运行：{formatRunAt(task.lastRunAt)}</span> : null}
                    </div>
                    <p className="schedule-prompt" title={task.prompt}>{task.prompt}</p>
                    {task.lastError ? <p className="error schedule-error" title={task.lastError}>最近错误：{task.lastError}</p> : null}
                  </div>
                  <div className="schedule-actions">
                    <button type="button" disabled={busyId === task.id || task.lastStatus === 'running'} onClick={() => void runNow(task)}>
                      立即运行
                    </button>
                    <button type="button" disabled={busyId === task.id || task.lastStatus === 'running'} onClick={() => toggle(task)}>
                      {running ? '运行中' : task.enabled ? '停用' : '启用'}
                    </button>
                    <button type="button" disabled={busyId === task.id || task.lastStatus === 'running'} onClick={() => setModal({ task })}>编辑</button>
                    <button type="button" className="danger" disabled={busyId === task.id} onClick={() => setPendingRemove(task)}>删除</button>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </Section>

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
          将删除「{pendingRemove.name}」及它的运行状态记录；已启动的会话不受影响。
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
