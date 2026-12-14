import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { CH } from '../shared/types'
import type { ScheduleRepeat, ScheduleRunStatus, ScheduledTask } from '../shared/types'
import { formatClock, nextRunAt, parseClock, parseLocalInput } from '../shared/schedule'
import { getDataDirectory } from './config/dataDirectory'

/** 到点后真正拉起会话的回调：由 ipc.ts 注入，内部复用 sessionStartHandler */
export type ScheduledTaskRunner = (task: ScheduledTask) => Promise<{ sessionId: string }>

/**
 * 已拉起会话的投递探测结果：
 * pending = CLI 仍在启动或投递中；ok = 已投递（或终端已关闭，不再观察）；failed = 确定没投递进 CLI。
 */
export type ScheduledDeliveryProbeResult =
  | { state: 'pending' }
  | { state: 'ok' }
  | { state: 'failed'; reason?: string }

/** 由 ipc.ts 注入：读取终端 runtime，把「会话已拉起」与「提示词真正投递」区分开 */
export type ScheduledDeliveryProbe = (sessionId: string) => ScheduledDeliveryProbeResult | undefined

const REPEATS: ScheduleRepeat[] = ['once', 'daily', 'weekly', 'monthly']
const STATUSES: ScheduleRunStatus[] = ['running', 'success', 'error']
const MAX_NAME = 80
/** 投递观察间隔与上限：终端自身的投递确认超时约 30~90 秒，这里留出余量 */
const DELIVERY_WATCH_POLL_MS = 2000
const DELIVERY_WATCH_LIMIT_MS = 120_000

/** 读盘时把一条旧数据归一成可用任务；字段残缺或计划无效的直接丢弃，不挡整表 */
function readTask(raw: unknown): ScheduledTask | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<ScheduledTask>
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  const workDir = typeof item.workDir === 'string' ? item.workDir.trim() : ''
  const profileId = typeof item.profileId === 'string' ? item.profileId.trim() : ''
  const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : ''
  if (!id || !workDir || !profileId || !prompt) return null
  const repeat: ScheduleRepeat = REPEATS.includes(item.repeat as ScheduleRepeat)
    ? (item.repeat as ScheduleRepeat)
    : 'once'
  const runAt = typeof item.runAt === 'string' ? item.runAt.trim() : ''
  const seconds = typeof item.time === 'string' ? parseClock(item.time) : null
  if (repeat === 'once' ? parseLocalInput(runAt) === null : seconds === null) return null
  const createdAt = Number.isFinite(item.createdAt) ? Number(item.createdAt) : Date.now()
  const nextRun = item.nextRunAt
  return {
    id,
    name: (typeof item.name === 'string' && item.name.trim()) || prompt.slice(0, 24),
    enabled: item.enabled !== false,
    workDir,
    profileId,
    prompt,
    repeat,
    runAt: repeat === 'once' ? runAt : '',
    time: seconds === null ? '' : formatClock(seconds),
    weekday: Math.min(6, Math.max(0, Math.round(Number(item.weekday) || 0))),
    monthDay: Math.min(31, Math.max(1, Math.round(Number(item.monthDay) || 1))),
    nextRunAt: nextRun === null ? null : Number.isFinite(nextRun) ? Number(nextRun) : null,
    createdAt,
    updatedAt: Number.isFinite(item.updatedAt) ? Number(item.updatedAt) : createdAt,
    lastRunAt: Number.isFinite(item.lastRunAt) ? Number(item.lastRunAt) : undefined,
    lastStatus: STATUSES.includes(item.lastStatus as ScheduleRunStatus)
      ? (item.lastStatus as ScheduleRunStatus)
      : undefined,
    lastError: typeof item.lastError === 'string' ? item.lastError : undefined,
    lastSessionId: typeof item.lastSessionId === 'string' ? item.lastSessionId : undefined,
    // 旧数据没有这个字段：默认开，不改变原有任务「会话进待总结清单」的行为
    memoryEnabled: item.memoryEnabled !== false
  }
}

/**
 * 定时任务服务：任务与运行态保存在数据目录的 scheduled-tasks.json。
 * 每秒检查一次到点任务，触发时回调 runner 拉起普通会话；不使用 AppConfig 存任务，
 * 避免主进程写入与渲染层整份保存配置互相覆盖。应用退出期间不触发。
 */
export class ScheduledTaskService {
  private tasks: ScheduledTask[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly running = new Set<string>()
  /** 每个任务最多一份投递观察定时器，重复运行/删除/退出时都要清掉 */
  private readonly deliveryTimers = new Map<string, ReturnType<typeof setInterval>>()
  private stopped = false
  private readonly file: string

  constructor(
    private readonly emit: (channel: string, payload: unknown) => void,
    private readonly runner: ScheduledTaskRunner,
    private readonly probeDelivery?: ScheduledDeliveryProbe
  ) {
    this.file = join(getDataDirectory(), 'scheduled-tasks.json')
  }

  /**
   * 启动调度：读盘、重算下一次触发、每秒 tick。
   * 周期任务按启动时刻重算，不补跑关闭期间错过的轮次；
   * 一次性任务保留原定的未来时间，已经过期的会在启动后补跑一次。
   */
  init(): void {
    if (this.timer) return
    this.load()
    const now = Date.now()
    for (const task of this.tasks) {
      // 上次进程退出时还没跑完的任务：会话已随进程结束，状态不能一直停在「运行中」
      if (task.lastStatus === 'running') {
        task.lastStatus = 'error'
        task.lastError = '上次运行在应用退出时中断'
        task.updatedAt = now
      }
      if (!task.enabled) {
        task.nextRunAt = null
      } else if (task.repeat === 'once') {
        if (task.nextRunAt === null) task.nextRunAt = nextRunAt(task, now) ?? now
      } else {
        task.nextRunAt = nextRunAt(task, now)
      }
    }
    if (!this.persist()) console.error('定时任务初次落盘失败，本次仍按内存状态运行')
    this.timer = setInterval(() => void this.tick(), 1000)
    this.timer.unref?.()
    void this.tick()
  }

  /** 停掉计时器；应用退出时由 ipc dispose 调用 */
  dispose(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const id of [...this.deliveryTimers.keys()]) this.stopDeliveryWatch(id)
  }

  /** 任务整表：启用的在前，再按下一次触发时间升序 */
  list(): ScheduledTask[] {
    return this.tasks
      .map((task) => ({ ...task }))
      .sort((a, b) => {
        const enabled = Number(b.enabled) - Number(a.enabled)
        if (enabled !== 0) return enabled
        return (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER)
      })
  }

  /** 新建或更新一条任务；id 为空视为新建。保存后立即重算下一次触发时间 */
  save(input: ScheduledTask): ScheduledTask[] {
    const prompt = String(input?.prompt ?? '').trim()
    if (!prompt) throw new Error('请填写要投递的提示词')
    const workDir = String(input?.workDir ?? '').trim()
    if (!workDir) throw new Error('请选择工作目录')
    const profileId = String(input?.profileId ?? '').trim()
    if (!profileId) throw new Error('请选择 CLI 档案')
    const repeat: ScheduleRepeat = REPEATS.includes(input.repeat) ? input.repeat : 'once'
    const runAt = String(input.runAt ?? '').trim()
    const seconds = parseClock(String(input.time ?? ''))
    if (repeat === 'once' && parseLocalInput(runAt) === null) throw new Error('请选择有效的执行时间')
    if (repeat !== 'once' && seconds === null) throw new Error('请填写有效的执行时刻（时:分:秒）')

    const now = Date.now()
    const before = this.tasks
    const existing = input.id ? before.find((task) => task.id === input.id) : undefined
    // 运行中的任务正在推进自己的计划；此时覆盖配置会让一次性任务在结束后被再次触发
    if (existing && this.running.has(existing.id)) throw new Error('任务正在运行，请等本次结束后再保存')
    const task: ScheduledTask = {
      id: existing?.id ?? (input.id?.trim() || randomUUID()),
      name: (String(input.name ?? '').trim() || prompt.replace(/\s+/g, ' ').slice(0, 24) || '未命名定时任务').slice(0, MAX_NAME),
      enabled: input.enabled !== false,
      workDir,
      profileId,
      prompt,
      repeat,
      runAt: repeat === 'once' ? runAt : '',
      time: repeat === 'once' || seconds === null ? '' : formatClock(seconds),
      weekday: Math.min(6, Math.max(0, Math.round(Number(input.weekday) || 0))),
      monthDay: Math.min(31, Math.max(1, Math.round(Number(input.monthDay) || 1))),
      nextRunAt: null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      lastRunAt: existing?.lastRunAt,
      lastStatus: existing?.lastStatus,
      lastError: existing?.lastError,
      lastSessionId: existing?.lastSessionId,
      memoryEnabled: input.memoryEnabled !== false
    }
    if (task.enabled) {
      task.nextRunAt = nextRunAt(task, now)
      // 用户把一次性任务设在过去：视为「现在就补跑一次」，而不是静默丢弃
      if (task.nextRunAt === null && task.repeat === 'once') task.nextRunAt = now
    }
    this.tasks = existing
      ? before.map((item) => (item.id === task.id ? task : item))
      : [task, ...before]
    if (!this.persist()) {
      this.tasks = before
      throw new Error('保存定时任务失败，请检查数据目录权限与磁盘空间')
    }
    this.push()
    return this.list()
  }

  /** 删除一条任务；不存在时保持整表不变 */
  remove(id: string): ScheduledTask[] {
    const before = this.tasks
    const next = before.filter((task) => task.id !== id)
    if (next.length === before.length) return this.list()
    this.tasks = next
    if (!this.persist()) {
      this.tasks = before
      throw new Error('删除定时任务失败，请检查数据目录权限与磁盘空间')
    }
    this.stopDeliveryWatch(id)
    this.push()
    return this.list()
  }

  /**
   * 立即运行一次。不等启动完成就返回，运行状态先置为 running，结果随 changed 推送；
   * 手动运行不改变周期任务的计划，已到期的一次性任务则在 execute 中先消费计划，
   * 避免下一秒又被 tick 自动触发。
   */
  runNow(id: string): ScheduledTask[] {
    const task = this.tasks.find((item) => item.id === id)
    if (!task) throw new Error('定时任务不存在')
    if (this.running.has(id)) throw new Error('任务正在运行，请等本次结束后再试')
    void this.execute(task, false)
    return this.list()
  }

  /** 每秒扫一遍；到点且不在运行中的任务逐个点火，互不阻塞 */
  private async tick(): Promise<void> {
    if (this.stopped) return
    const now = Date.now()
    for (const task of [...this.tasks]) {
      if (!task.enabled || task.nextRunAt === null || task.nextRunAt > now) continue
      if (this.running.has(task.id)) continue
      void this.execute(task, true)
    }
  }

  /** 真正触发一条任务：先推进计划并落盘，再拉起会话，避免启动耗时导致同一任务被重复触发 */
  private async execute(task: ScheduledTask, scheduled: boolean): Promise<void> {
    if (this.running.has(task.id)) return
    this.running.add(task.id)
    const startedAt = Date.now()
    task.lastRunAt = startedAt
    if (scheduled) {
      if (task.repeat === 'once') {
        // 一次性任务触发即消费：即使会话启动失败也不再自动重跑
        task.enabled = false
        task.nextRunAt = null
      } else {
        task.nextRunAt = nextRunAt(task, startedAt)
      }
    } else if (task.repeat === 'once') {
      // 已到期但还没被 tick 消费的一次性任务：手动运行即视为消费，避免下一秒又被自动触发
      if (task.enabled && task.nextRunAt !== null && task.nextRunAt <= startedAt) {
        task.enabled = false
        task.nextRunAt = null
      }
    } else if (task.enabled) {
      // 手动运行后把下一轮基准推到现在之后，避免同一秒内又被自动触发
      task.nextRunAt = nextRunAt(task, startedAt)
    }
    task.lastStatus = 'running'
    task.lastError = undefined
    task.updatedAt = startedAt
    // 计划推进落盘失败时仍继续启动会话，但把「重启后可能重复触发」记进最近错误
    const persistWarning = this.persist()
      ? undefined
      : '运行状态未能写入磁盘；重启后可能重复触发本次计划'
    if (persistWarning) task.lastError = persistWarning
    this.push()
    let status: ScheduleRunStatus = 'success'
    let errorText: string | undefined
    let sessionId: string | undefined
    try {
      const result = await this.runner(task)
      sessionId = result.sessionId
      // 会话拉起不等于提示词送达：继续观察终端 runtime，失败原因回写到任务
      this.watchDelivery(task.id, sessionId)
    } catch (error) {
      status = 'error'
      errorText = error instanceof Error ? error.message : String(error)
      console.error(`定时任务启动失败：${task.name}`, error)
    } finally {
      this.running.delete(task.id)
      // 运行期间任务可能被编辑或删除：结果只写回仍存在的那条
      const current = this.tasks.find((item) => item.id === task.id)
      if (current) {
        current.lastStatus = status
        current.lastError = [errorText, persistWarning].filter(Boolean).join('；') || undefined
        current.lastSessionId = sessionId
        current.updatedAt = Date.now()
        if (!this.persist()) {
          // 运行结果没落盘也不能静默：内存里补一条提示，界面至少能看见
          current.lastError = current.lastError
            ? `${current.lastError}；运行状态未能写入磁盘`
            : '运行状态未能写入磁盘；重启后状态可能回退'
        }
        this.push()
      }
    }
  }

  /**
   * 会话拉起后的投递观察：终端 runtime 明确进入 error 时把原因写回任务。
   * 成功/终端已关闭/超时就不再观察，避免长期占用定时器。
   */
  private watchDelivery(taskId: string, sessionId: string): void {
    const probe = this.probeDelivery
    if (!probe) return
    this.stopDeliveryWatch(taskId)
    const startedAt = Date.now()
    const timer = setInterval(() => {
      const current = this.tasks.find((item) => item.id === taskId)
      if (!current) {
        this.stopDeliveryWatch(taskId)
        return
      }
      let result: ScheduledDeliveryProbeResult | undefined
      try {
        result = probe(sessionId)
      } catch (error) {
        console.error('定时任务投递状态探测失败', error)
        this.stopDeliveryWatch(taskId)
        return
      }
      if (!result || result.state === 'ok') {
        this.stopDeliveryWatch(taskId)
        return
      }
      if (result.state === 'failed') {
        this.stopDeliveryWatch(taskId)
        current.lastStatus = 'error'
        current.lastError = result.reason || '任务投递失败，请打开终端查看'
        current.updatedAt = Date.now()
        this.persist()
        this.push()
        return
      }
      if (Date.now() - startedAt >= DELIVERY_WATCH_LIMIT_MS) this.stopDeliveryWatch(taskId)
    }, DELIVERY_WATCH_POLL_MS)
    timer.unref?.()
    this.deliveryTimers.set(taskId, timer)
  }

  /** 停止某条任务的投递观察 */
  private stopDeliveryWatch(taskId: string): void {
    const timer = this.deliveryTimers.get(taskId)
    if (timer) clearInterval(timer)
    this.deliveryTimers.delete(taskId)
  }

  /** 读盘：单条坏数据只丢自己，不牵连整表 */
  private load(): void {
    this.tasks = []
    if (!existsSync(this.file)) return
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf-8')) as unknown
      if (!Array.isArray(raw)) return
      this.tasks = raw.map(readTask).filter((task): task is ScheduledTask => !!task)
    } catch (error) {
      console.error('读取定时任务失败', error)
    }
  }

  /** 原子写盘：临时文件 + rename；失败只返回 false，由调用方决定是否回滚 */
  private persist(): boolean {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify(this.tasks, null, 2), 'utf-8')
      renameSync(tmp, this.file)
      return true
    } catch (error) {
      console.error('保存定时任务失败', error)
      return false
    }
  }

  /** 把最新整表推给渲染层 */
  private push(): void {
    this.emit(CH.scheduleChanged, this.list())
  }
}
