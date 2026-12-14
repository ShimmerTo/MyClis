import { execFile } from 'child_process'
import { statSync } from 'fs'
import { resolve } from 'path'

/** 主进程里所有 git 命令的统一出口参数 */
export interface GitRunOptions {
  /** 超时毫秒；默认 8 秒，push 这类网络操作显式放大 */
  timeout?: number
  /** 追加到 process.env 的环境变量（push 用它禁用交互提示） */
  env?: NodeJS.ProcessEnv
  /** 串行队列的键：同一个工作树内的写操作必须共用一把锁；默认按 cwd 归并 */
  repo?: string
}

/**
 * 只读子命令白名单：不写 index / refs，可以和写操作并行执行。
 *
 * 只列白名单，其余一律按写操作处理 —— 判错的代价只是多排一次队，绝不会出错；
 * 反过来把写命令当只读放行，才会重新引出 index.lock 冲突。
 */
const READ_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'rev-list',
  'symbolic-ref',
  'cat-file',
  'ls-files',
  'ls-tree',
  'reflog',
  'for-each-ref',
  'merge-base',
  'describe',
  'remote',
  'version',
  'check-ignore',
  'check-ref-format',
  'shortlog',
  'blame',
  'grep',
  'format-patch',
  'count-objects',
  'var',
  'help'
])

/**
 * 网络命令：既不写 index 也不该排队 —— fetch / push 动辄几十秒，
 * 让它们占着队列会把同一工作树里的提交一起堵死。
 */
const NETWORK_SUBCOMMANDS = new Set(['fetch', 'push', 'remote', 'ls-remote'])

/**
 * 跳过 `-c k=v` / `-C dir` / `--git-dir=…` 这类前置全局选项，取出真正的子命令。
 * push 走的是 `-c credential.interactive=false push`，不跳过 `-c` 的值就会把配置项当成子命令。
 */
function subcommandOf(args: string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (
      arg === '-c' ||
      arg === '-C' ||
      arg === '--git-dir' ||
      arg === '--work-tree' ||
      arg === '--namespace'
    ) {
      i += 1
      continue
    }
    if (arg.startsWith('-')) continue
    return arg
  }
  return ''
}

/** 该命令是否需要独占 index（写操作） */
function isWriteCommand(args: string[]): boolean {
  const sub = subcommandOf(args)
  return !READ_SUBCOMMANDS.has(sub) && !NETWORK_SUBCOMMANDS.has(sub)
}

/**
 * 同一个工作树的写操作队列。
 *
 * `.git/<worktree>/index.lock` 是独占的，git 不会排队等锁，第二个进程直接
 * `fatal: Unable to create '…index.lock': File exists`。界面上表现为「点提交报错，
 * 再点几次才成功」—— 因为上一次的 status / add 刚好写完了。
 */
const queues = new Map<string, Promise<void>>()

/** 队列键：同一条路径的不同写法（大小写、斜杠、相对路径）必须归并到同一个键 */
function queueKey(cwd: string, repo?: string): string {
  const key = resolve(repo ?? cwd)
  return process.platform === 'win32' ? key.toLowerCase() : key
}

/** 把任务挂到该工作树队列尾部；返回的 Promise 是任务自身的成败，不影响后续任务 */
function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const run = prev.then(task, task)
  const tail = run.then(
    () => undefined,
    () => undefined
  )
  queues.set(key, tail)
  void tail.then(() => {
    // 队列跑空就摘掉，别让 Map 跟着打开过的目录一直长
    if (queues.get(key) === tail) queues.delete(key)
  })
  return run
}

/** 锁被外部进程占用时的最大重试次数；按 60ms 递增退避，总计约 2.5 秒 */
const LOCK_ATTEMPTS = 8

/**
 * 写命令的默认超时。
 * 只读查询 8 秒足够，写命令不能这么短：超时会 kill 掉 git，而 kill 在写 index 中途发生
 * 就会留下永不消失的 index.lock —— 之后所有提交都失败，只能手动删文件。
 */
const WRITE_TIMEOUT_MS = 60_000

/** 锁文件存在超过这个时长就认定是残留：重试等不到它自己消失，直接交给用户处理 */
const LOCK_STALE_MS = 15_000

/** git 抢锁失败的原始报错（index.lock / refs/heads/x.lock 同一套措辞） */
function isLockHeld(e: unknown): boolean {
  const raw = e instanceof Error ? e.message : String(e)
  return /Unable to create '[^']*\.lock'|Unable to create [^\s:]*\.lock/i.test(raw)
}

/** 从报错里取出被占用的锁文件绝对路径；取不到返回空串 */
function lockPathOf(raw: string): string {
  const quoted = /Unable to create '([^']+\.lock)'/i.exec(raw)
  if (quoted) return quoted[1]
  const bare = /Unable to create ([^\s:]+\.lock)/i.exec(raw)
  return bare?.[1] ?? ''
}

/** 锁文件已经存在多久（毫秒）；文件读不到返回 null */
function lockAgeMs(raw: string): number | null {
  const path = lockPathOf(raw)
  if (!path) return null
  try {
    return Date.now() - statSync(path).mtimeMs
  } catch {
    return null
  }
}

/** 退避等待 */
function sleep(ms: number): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, ms)
  })
}

/**
 * 执行一条 git 命令，返回 stdout。
 * 统一 windowsHide 与 maxBuffer，失败时 reject，由调用方用 gitMessage 取人话。
 *
 * 写命令走「按工作树串行 + 抢锁重试」：本应用自己的 status / add / commit 不再互相踩，
 * 终端里的 CLI、IDE 等外部进程短暂占锁时也能自动等过去。
 */
export function gitRun(args: string[], cwd: string, options: GitRunOptions = {}): Promise<string> {
  if (!isWriteCommand(args)) return spawnText(args, cwd, options)

  const effective: GitRunOptions = { timeout: WRITE_TIMEOUT_MS, ...options }
  const key = queueKey(cwd, options.repo)
  return (async () => {
    let last: unknown
    for (let attempt = 1; attempt <= LOCK_ATTEMPTS; attempt += 1) {
      try {
        return await enqueue(key, () => spawnText(args, cwd, effective))
      } catch (e) {
        last = e
        if (!isLockHeld(e)) throw e
        const raw = e instanceof Error ? e.message : String(e)
        const age = lockAgeMs(raw)
        // 残留锁不会自己消失，重试只是空等，交回调用方去提示用户删文件
        if (age !== null && age > LOCK_STALE_MS) break
        if (attempt === LOCK_ATTEMPTS) break
        await sleep(60 * attempt + Math.floor(Math.random() * 60))
      }
    }
    throw last
  })()
}

/**
 * 执行一条 git 命令，返回原始字节。
 * 补丁这类要原样落盘的内容必须走这里：默认的 utf8 字符串往返会把 GBK 等非 UTF-8 仓库内容换成 U+FFFD。
 */
export function gitRunBuffer(
  args: string[],
  cwd: string,
  options: GitRunOptions = {}
): Promise<Buffer> {
  return new Promise((done, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: options.timeout ?? 8000,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        encoding: 'buffer',
        env: gitEnv(options)
      },
      (err, stdout) => (err ? reject(err) : done(Buffer.from(stdout as Buffer)))
    )
  })
}

/**
 * 环境变量：`GIT_OPTIONAL_LOCKS=0` 让 git 放弃所有「可选」的加锁动作 ——
 * 关键是 `git status` 不再回写刷新后的 index（40k 文件的仓库每次要重写 5MB 的 index，
 * 全程持有 index.lock）。强制锁（add / commit / reset 写 index）不受影响，语义不变。
 */
function gitEnv(options: GitRunOptions): NodeJS.ProcessEnv {
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...options.env }
}

/** 真正拉起子进程 */
function spawnText(args: string[], cwd: string, options: GitRunOptions): Promise<string> {
  return new Promise((done, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: options.timeout ?? 8000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: gitEnv(options)
      },
      (err, stdout) => (err ? reject(err) : done(stdout))
    )
  })
}

/**
 * git 命令的错误串是「Command failed: git …\n<stderr>」，UI 只需要 stderr 里那句人话。
 * 取不到就整条回退，别让用户看到一整段命令行。
 * 抢锁失败单独翻译：原始措辞是纯英文的 fatal，用户看不出「等一下再点」还是「要删文件」。
 */
export function gitMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('Command failed'))

  if (isLockHeld(e)) {
    const path = lockPathOf(raw)
    const age = lockAgeMs(raw)
    if (age !== null && age > LOCK_STALE_MS) {
      return `索引被残留的锁文件挡住：${path}（已存在 ${Math.round(age / 1000)} 秒）。多半是上次被中断的 git 进程留下的，确认没有 git 正在运行后删掉这个文件再试。`
    }
    return `另一个 git 进程正在写这个仓库（${path || 'index.lock'}），已自动重试仍被占用，请稍等一两秒再操作。`
  }

  return lines[0] ?? raw
}
