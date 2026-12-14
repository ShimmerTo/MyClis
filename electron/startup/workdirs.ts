import { stat } from 'fs/promises'
import { CH } from '../../shared/types'
import type { WorkDirInitEntry, WorkDirInitSnapshot } from '../../shared/types'
import { branchOf, branchOriginOf } from '../git/changes'
import type { ChangesService } from '../git/changes'

/** 同时跑几个目录：git status 在大仓库上很重，串行太慢、全并发又会拖慢终端启动 */
const CONCURRENCY = 2

/**
 * 工作目录启动初始化：应用启动后在后台预取每个目录的分支与未提交变更数。
 *
 * 设置页一打开就能直接显示结果，不必等一轮 git 子进程；后续要加「目录级预热」
 * 的其他数据，往 inspect 里补字段即可，快照通过 workDirInitChanged 增量推送。
 */
export class WorkDirInitService {
  private snapshot: WorkDirInitSnapshot = { running: false, entries: [] }
  private timer?: NodeJS.Timeout
  /** 配置连续变更时只认最后一轮，旧一轮的结果不再写回 */
  private generation = 0

  constructor(
    private send: (channel: string, payload: unknown) => void,
    private changes: ChangesService
  ) {}

  /** 当前快照；设置页首次挂载时先取它 */
  get(): WorkDirInitSnapshot {
    return this.snapshot
  }

  /** 配置变更后延迟刷新：设置页逐字编辑路径时不会连续拉起 git */
  schedule(dirs: string[], delayMs = 600): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.refresh(dirs)
    }, delayMs)
  }

  /** 退出应用：撤销还没触发的防抖刷新 */
  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.generation += 1
  }

  /** 立即跑一轮：启动任务与手动刷新都走这里 */
  async refresh(dirs: string[]): Promise<void> {
    const unique = [...new Set(dirs.map((dir) => dir.trim()).filter(Boolean))]
    const generation = ++this.generation
    this.snapshot = {
      running: true,
      startedAt: Date.now(),
      entries: unique.map((dir) => ({
        dir,
        status: 'pending',
        branch: null,
        branchFrom: null,
        changeCount: 0,
        conflictCount: 0
      }))
    }
    this.broadcast()

    let next = 0
    const workers = Array.from({ length: Math.min(CONCURRENCY, unique.length) }, async () => {
      for (;;) {
        const index = next
        next += 1
        if (index >= unique.length) return
        if (generation !== this.generation) return
        const dir = unique[index]
        const entry = await this.inspect(dir)
        if (generation !== this.generation) return
        this.snapshot = {
          ...this.snapshot,
          entries: this.snapshot.entries.map((item) => (item.dir === dir ? entry : item))
        }
        this.broadcast()
      }
    })
    await Promise.all(workers)
    if (generation !== this.generation) return
    this.snapshot = { ...this.snapshot, running: false, finishedAt: Date.now() }
    this.broadcast()
  }

  private async inspect(dir: string): Promise<WorkDirInitEntry> {
    try {
      const info = await stat(dir)
      if (!info.isDirectory()) throw new Error('路径不是目录')
      // branchOf 与 summary 互不依赖，先并行；来源分支依赖 branch，只能随后再查
      const [branch, summary] = await Promise.all([branchOf(dir), this.changes.summary(dir)])
      const branchFrom = await branchOriginOf(dir, branch)
      return {
        dir,
        status: 'done',
        branch,
        branchFrom,
        changeCount: summary.total,
        conflictCount: summary.conflicts
      }
    } catch (error) {
      return {
        dir,
        status: 'error',
        branch: null,
        branchFrom: null,
        changeCount: 0,
        conflictCount: 0,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  private broadcast(): void {
    this.send(CH.workDirInitChanged, this.snapshot)
  }
}
