/**
 * 启动后台任务注册表。
 *
 * 应用 ready 后在后台并发执行，单个任务失败只记日志，不影响窗口与其它任务。
 * 任务之间必须相互独立；后续要加「启动即预热」的事情（索引、缓存、探测等），
 * 在这里注册一个任务即可，不需要再往 main.ts / ipc.ts 的启动路径里塞分支。
 */
export interface StartupTask {
  id: string
  title: string
  run: () => Promise<void>
}

const tasks: StartupTask[] = []

export function registerStartupTask(task: StartupTask): void {
  if (tasks.some((item) => item.id === task.id)) return
  tasks.push(task)
}

export async function runStartupTasks(): Promise<void> {
  // 一个慢任务不能顺延其它独立任务：并发点火，逐个记录失败
  const results = await Promise.allSettled(tasks.map((task) => task.run()))
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.error(`启动任务失败：${tasks[index].title}`, result.reason)
    }
  })
}
