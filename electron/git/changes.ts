import { execFile } from 'child_process'
import { closeSync, openSync, readSync, statSync, watch, type FSWatcher } from 'fs'
import { join } from 'path'
import {
  CH,
  type ChangeFile,
  type ChangeKind,
  type GitActResult,
  type GitChangeAction,
  type GitDiffResult
} from '../../shared/types'
import { MAX_IMAGE_BYTES, isImagePath, toDataUrl } from '../media'

import { repairWorktreeGitDir } from './worktree'

/**
 * 变更清单上限：没写 .gitignore 的大目录（构建产物、依赖）不至于把一次 IPC 撑爆。
 * 真到了这个量级，用户要看的是 .gitignore，不是逐行滚动。
 */
const MAX_FILES = 2000

/** diff 单侧正文上限：超过只给前一段，避免渲染层被巨型文件卡死 */
const MAX_DIFF_BYTES = 1_000_000

/**
 * 这些目录里的写入一律不触发重算：
 * - node_modules 在装依赖时会刷屏；
 * - .clichilds 为会话期间任务指令、审批、审查结果的密集写盘目录，重算只会增加噪声。
 * 只做触发过滤，最终清单仍以 git status 为准，所以不会漏报已跟踪文件。
 */
const NOISE = new Set(['node_modules', '.clichilds'])

/**
 * `.git` 下要放行的状态文件：提交、切分支、合并、reset、stash 都会写它们。
 * 整块丢掉 `.git` 的话，用户在终端里 commit 完，底部的「N 个文件变动」会一直停在旧数字上。
 */
const GIT_STATE = new Set(['HEAD', 'ORIG_HEAD', 'packed-refs', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'])
/** `.git` 下按目录放行的（refs/heads/master 这类），rebase 的中间状态也在这些目录里 */
const GIT_STATE_DIRS = new Set(['refs', 'rebase-merge', 'rebase-apply'])
/**
 * `.git` 下明确要丢的：objects / logs 事件量巨大；
 * index 不能放行 —— `git status` 自己会回写它（刷新 stat 缓存），放行就成了「重算触发重算」的自激循环。
 * 代价是 `git add` 单独执行时不会刷新（紧接着的 commit 会写 refs，那一步能补上）。
 */
const GIT_IGNORE = new Set(['objects', 'logs', 'index', 'index.lock'])

/** git 命令统一出口；失败（含 git 不存在）抛错由调用方兜底 */
function git(args: string[], cwd: string, timeout = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout))
    )
  })
}

/**
 * 当前分支名：非 Git 仓库 / 还没有提交 / git 不可用都返回 null。
 * 分离 HEAD 下 symbolic-ref 失败，退回短 SHA 并标成 HEAD@abc1234，避免把 HEAD 误当分支名。
 */
export async function branchOf(workDir: string): Promise<string | null> {
  try {
    const out = await git(['symbolic-ref', '--short', '-q', 'HEAD'], workDir, 3000)
    const branch = out.trim()
    if (branch) return branch
  } catch {
    // 分离 HEAD 或还没有提交：走下面的短 SHA 兜底
  }
  try {
    const short = (await git(['rev-parse', '--short', 'HEAD'], workDir, 3000)).trim()
    return short ? `HEAD@${short}` : null
  } catch {
    return null
  }
}

interface ReflogEntry {
  subject: string
  /** committer 时间戳（秒）；用来把分支创建记录与 HEAD 的 checkout 记录对上 */
  at: number
}

/** 解析 `--format=%gs%x1f%ct` 的 reflog 输出；坏行直接丢掉 */
function parseReflog(out: string): ReflogEntry[] {
  const list: ReflogEntry[] = []
  for (const line of out.split(/\r?\n/)) {
    const sep = line.lastIndexOf('\u001f')
    if (sep < 0) continue
    const subject = line.slice(0, sep).trim()
    const at = Number(line.slice(sep + 1).trim())
    if (subject) list.push({ subject, at: Number.isFinite(at) ? at : 0 })
  }
  return list
}

/**
 * `git checkout -b <name>` / `git switch -c <name>` 不带起点时，分支 reflog 只写
 * `branch: Created from HEAD`。同一时刻的 HEAD reflog 里会留下
 * `checkout: moving from <真实来源> to <name>`，用它把来源补出来；
 * 取不到时再退回「创建时刻 HEAD 所在的那个分支」（`git branch <name>` 场景）。
 */
async function headOriginOf(workDir: string, branch: string, createdAt: number): Promise<string | null> {
  const out = await git(['reflog', 'show', '--format=%gs%x1f%ct', 'HEAD'], workDir, 3000)
  const entries = parseReflog(out)
  const prefix = 'checkout: moving from '
  const suffix = ` to ${branch}`
  const sameMoment = entries.find(
    (entry) => entry.at === createdAt && entry.subject.startsWith(prefix) && entry.subject.endsWith(suffix)
  )
  const sourceOf = (subject: string): string => {
    const match = /^checkout: moving from (.+) to (.+)$/.exec(subject)
    return match?.[1]?.trim() ?? ''
  }
  const destOf = (subject: string): string => {
    const match = /^checkout: moving from (.+) to (.+)$/.exec(subject)
    return match?.[2]?.trim() ?? ''
  }
  if (sameMoment) return usableBranchName(sourceOf(sameMoment.subject), branch)
  // 没有同一刻的 checkout 记录：创建时 HEAD 停在最近一次 checkout 到的分支上
  const recent = entries
    .filter((entry) => entry.at <= createdAt && entry.subject.startsWith(prefix))
    .sort((a, b) => b.at - a.at)[0]
  return recent ? usableBranchName(destOf(recent.subject), branch) : null
}

/** 过滤掉 HEAD 自身与提交 SHA：它们不是「来源分支」 */
function usableBranchName(value: string, branch: string): string | null {
  const from = value.trim().replace(/\^0$/, '')
  if (!from || from === 'HEAD' || from === branch) return null
  if (/^[0-9a-f]{7,40}$/i.test(from)) return null
  return from
}

/**
 * 当前分支是从哪个分支创建的：读分支自己的 reflog 里的
 * `branch: Created from <来源>` 记录（`git reflog show --format=%gs`）。
 *
 * 找不到创建记录时返回 null（clone 来的默认分支第一条是 `clone: from …`）。
 * `git checkout -b` 记录的来源可能带 `^0`（如 `origin/master^0`），这里统一去掉。
 * reflog 受 `gc.reflogExpire`（默认约 90 天）约束，很老的创建记录被回收后同样返回 null。
 */
export async function branchOriginOf(workDir: string, branch: string | null): Promise<string | null> {
  if (!branch || branch === 'HEAD' || branch.startsWith('HEAD@')) return null
  try {
    const out = await git(['reflog', 'show', '--format=%gs%x1f%ct', branch], workDir, 3000)
    const created = parseReflog(out).find((entry) => entry.subject.startsWith('branch: Created from '))
    if (!created) return null
    const from = created.subject.slice('branch: Created from '.length).trim()
    if (from === 'HEAD') return await headOriginOf(workDir, branch, created.at)
    return usableBranchName(from, branch)
  } catch {
    return null
  }
}

/**
 * 路径是否该跳过。node_modules 里任意一段命中就跳过；
 * `.git` 里只放行状态文件与 refs，其余（objects / logs / index…）都当噪声。
 */
function isNoise(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/)
  if (segments.some((segment) => NOISE.has(segment))) return true
  const dotGit = segments.indexOf('.git')
  if (dotGit < 0) return false
  const rest = segments.slice(dotGit + 1)
  if (rest.length === 0) return true
  const [head, ...tail] = rest
  if (GIT_IGNORE.has(head)) return true
  if (GIT_STATE_DIRS.has(head)) return false
  return !(GIT_STATE.has(head) && tail.length === 0)
}

/**
 * 行尾归一化：Windows 检出普遍是 CRLF，而 git 对象里存的是 LF（autocrlf），
 * 不归一化就是"每一行都不一样"，整个文件会显示成全删全增。
 * 归一后两侧都是 LF，差异才是真正的差异。
 */
function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/**
 * git 命令的错误串是「Command failed: git …\n<stderr>」，UI 只需要 stderr 里那句人话。
 * 取不到就整条回退，别让用户看到一整段命令行。
 */
function gitMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('Command failed'))
  return lines[0] ?? raw
}

/** 只取 UI 需要的粗分类；`??` 之外的组合都归到 modified */
function kindOf(x: string, y: string): ChangeKind | null {
  const pair = x + y
  if (pair === '??') return 'untracked'
  if (pair === '!!') return null
  if (x === 'U' || y === 'U' || pair === 'AA' || pair === 'DD') return 'conflicted'
  if (x === 'R' || y === 'R') return 'renamed'
  if (x === 'A' || y === 'A') return 'added'
  if (x === 'D' || y === 'D') return 'deleted'
  if (x === 'T' || y === 'T') return 'typechange'
  return 'modified'
}

/**
 * 解析 `git status --porcelain=v1 -z`：条目以 NUL 分隔，
 * 重命名/复制占两项（先新路径，后原路径），路径一律相对仓库根。
 */
export function parsePorcelain(out: string): ChangeFile[] {
  const tokens = out.split('\0')
  const files: ChangeFile[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token.length < 4) continue
    const x = token[0]
    const y = token[1]
    const path = token.slice(3)
    const kind = kindOf(x, y)
    if (!kind) continue
    const file: ChangeFile = { path, x, y, kind }
    if (kind === 'renamed' || x === 'C' || y === 'C') {
      const orig = tokens[i + 1]
      if (orig) {
        file.origPath = orig
        i += 1
      }
    }
    files.push(file)
    if (files.length >= MAX_FILES) break
  }
  return files
}

/** 只数条目、不构造对象：设置页与启动预热只需要一个数字 */
function countPorcelain(out: string): number {
  const tokens = out.split('\0')
  let count = 0
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token.length < 4) continue
    const x = token[0]
    const y = token[1]
    if (!kindOf(x, y)) continue
    count += 1
    if (count >= MAX_FILES) break
    // 重命名/复制占两项：跳过紧跟的原路径，避免把它也数成一个文件
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1
  }
  return count
}

interface Entry {
  workDir: string
  refs: number
  watcher?: FSWatcher
  timer?: NodeJS.Timeout
  files: ChangeFile[]
  /** 是否有 git status 正在执行，避免大仓库慢 I/O 时并发派生多个进程 */
  running?: boolean
  /** 执行期间是否产生了新的变更事件，执行完毕后需补跑一次 */
  pending?: boolean
}

/**
 * 工作目录变更服务。
 *
 * 清单以 `git status` 为准（天然遵守 .gitignore，能区分新增/删除/重命名/冲突），
 * 目录监听只当"该重算了"的触发器：只用 fs.watch 自己攒文件列表会把忽略规则、
 * 构建产物、编辑器的临时写盘全算进来，噪声大且判定不出新增还是删除。
 *
 * 生命周期跟着主会话走：主终端拉起时 track，退出时 untrack（同一目录多开按引用计数）。
 */
export class ChangesService {
  private entries = new Map<string, Entry>()
  private roots = new Map<string, string | null>()

  constructor(private send: (channel: string, payload: unknown) => void) {}

  /** 主终端拉起：开始监听该工作目录 */
  track(workDir: string): void {
    // 监听前静默自愈 Git Worktree 路径指针，确保 Windows/WSL 双端通用且消除 git 报错
    repairWorktreeGitDir(workDir)
    const key = workDir
    const existing = this.entries.get(key)
    if (existing) {
      existing.refs += 1
      return
    }
    // 每次重新盯一个目录都重新解析仓库根：中途 git init 的目录不该一直算作非仓库
    this.roots.delete(key)
    const entry: Entry = { workDir: key, refs: 1, files: [] }
    this.entries.set(key, entry)
    try {
      const watcher = watch(key, { recursive: true, persistent: false }, (_event, filename) => {
        if (filename && isNoise(String(filename))) return
        this.schedule(entry)
      })
      watcher.on('error', () => {
        // 目录被删/无权限：监听失效，但不影响手动刷新
      })
      entry.watcher = watcher
    } catch {
      // 目录不存在或平台不支持递归监听：退化成只在打开时算一次
    }
    void this.refresh(entry)
  }

  /** 主终端退出：最后一个引用没了就停监听 */
  untrack(workDir: string): void {
    const entry = this.entries.get(workDir)
    if (!entry) return
    entry.refs -= 1
    if (entry.refs > 0) return
    entry.watcher?.close()
    if (entry.timer) clearTimeout(entry.timer)
    this.entries.delete(workDir)
  }

  /** 不依赖进度的即时查询：切标签/新建抽屉时先拿一份，别等 watcher */
  async list(workDir: string): Promise<ChangeFile[]> {
    const files = await this.compute(workDir)
    const entry = this.entries.get(workDir)
    if (entry) entry.files = files
    return files
  }

  /**
   * 只要未提交文件数：省掉排序与对象构造，给启动预热和设置页用。
   * 口径与 list().length 一致（含重命名/复制去重、上限 MAX_FILES）。
   */
  async count(workDir: string): Promise<number> {
    try {
      const out = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], workDir)
      return countPorcelain(out)
    } catch {
      return 0
    }
  }

  /**
   * 单文件改动前后全文：old 取 HEAD，new 取工作区。
   * 顺带把「非文本文件也要能看」的元信息一起带回去：绝对路径、字节数、git 记录的权限位，
   * 图片再给一份 data URL —— 渲染层拿不到工作区文件，只能由这里给。
   */
  async diff(workDir: string, path: string, origPath?: string): Promise<GitDiffResult> {
    const root = await this.root(workDir)
    if (!root) return { path, oldText: '', newText: '' }
    const absolutePath = join(root, ...path.split('/'))

    const oldPath = origPath ?? path
    let oldText = ''
    try {
      oldText = await git(['show', `HEAD:${oldPath}`], root)
    } catch {
      // 新增文件 / 未跟踪文件在 HEAD 里没有对应项
      oldText = ''
    }

    let newText = ''
    let binary = false
    let truncated = false
    let size: number | undefined
    try {
      const stat = statSync(absolutePath)
      if (stat.isFile()) {
        size = stat.size
        const readBytes = Math.min(stat.size, MAX_DIFF_BYTES)
        truncated = stat.size > MAX_DIFF_BYTES
        const buffer = Buffer.alloc(readBytes)
        const fd = openSync(absolutePath, 'r')
        try {
          readSync(fd, buffer, 0, readBytes, 0)
        } finally {
          closeSync(fd)
        }
        binary = buffer.subarray(0, 8000).includes(0)
        newText = binary ? '' : buffer.toString('utf8')
      }
    } catch {
      // 已删除的文件读不到：正文给空（diff 显示为整段删除），大小回落到 HEAD 里那份
      newText = ''
      size = await this.headSize(root, oldPath)
    }

    const mode = await this.indexMode(root, path)
    const dataUrl = await this.imageDataUrl(absolutePath, path)

    if (Buffer.byteLength(oldText) > MAX_DIFF_BYTES) {
      oldText = oldText.slice(0, MAX_DIFF_BYTES)
      truncated = true
    }

    return {
      path,
      oldText: normalizeEol(oldText),
      newText: normalizeEol(newText),
      binary: binary || undefined,
      truncated: truncated || undefined,
      absolutePath,
      size,
      mode,
      dataUrl
    }
  }

  /**
   * 对清单里的文件做一次 git 操作；paths 是仓库根相对路径。
   *
   * 命令一律在仓库根下跑：工作目录可能只是仓库的子目录，而清单里的 path 相对仓库根，
   * 用 workDir 当 cwd 时 pathspec 会匹配不到。路径放在 `--` 之后，带空格或以 `-` 开头都安全。
   *
   * 跑完必须自己重算并推送：`.git/index` 的写入被 isNoise 过滤，watcher 不会因此触发，
   * 否则「暂存 / 取消暂存」点了树不动，要等到下次 commit 才刷新。
   */
  async act(workDir: string, action: GitChangeAction, paths: string[]): Promise<GitActResult> {
    const targets = paths.filter((path) => path.trim().length > 0)
    if (targets.length === 0) return { ok: false, error: '没有指定文件' }
    const root = await this.root(workDir)
    if (!root) return { ok: false, error: '当前目录不在 git 仓库里' }
    try {
      if (action === 'stage') await git(['add', '--', ...targets], root)
      else if (action === 'unstage') await this.unstage(root, targets)
      // 放弃更改 = 把工作区恢复到 index（不是 HEAD）：已暂存的半成品改动不该一起丢掉
      else if (action === 'discard') await git(['checkout', '--', ...targets], root)
      // 未跟踪文件不在 index 里，checkout 动不了它，只能 clean；-d 让它也能吃未跟踪目录
      else await git(['clean', '-f', '-d', '--', ...targets], root)
    } catch (e) {
      return { ok: false, error: gitMessage(e) }
    }
    await this.refreshNow(workDir)
    return { ok: true }
  }

  /** 文件在磁盘上的绝对路径：清单里的 path 是仓库根相对 */
  async resolvePath(workDir: string, path: string): Promise<string> {
    const root = await this.root(workDir)
    return join(root ?? workDir, ...path.split('/'))
  }

  /**
   * 取消暂存：`git reset -q HEAD -- <path>` 把 index 拉回 HEAD。
   * 还没有任何提交时（刚 git init 就 add）reset 认不出 HEAD，退化成 `git rm -r --cached` 把条目从 index 摘掉 —— 效果一样：文件回到未跟踪。
   */
  private async unstage(root: string, paths: string[]): Promise<void> {
    try {
      await git(['reset', '-q', 'HEAD', '--', ...paths], root)
    } catch {
      await git(['rm', '-r', '--cached', '-q', '--', ...paths], root)
    }
  }

  /**
   * git 记录的权限位：100644 普通 / 100755 可执行 / 120000 符号链接。
   * Windows 上 stat 的 mode 恒为 100666（连 .exe 也没有执行位），仓库里真正的可执行标记只有 git 在记。
   * 未跟踪文件在 index 里没有记录，返回 undefined。
   */
  private async indexMode(root: string, path: string): Promise<string | undefined> {
    try {
      const out = await git(['ls-files', '-s', '--', path], root)
      const mode = out.split(/\s+/)[0]
      return /^\d{6}$/.test(mode) ? mode : undefined
    } catch {
      return undefined
    }
  }

  /** 已删除的文件读不到工作区，大小回落到 HEAD 里那份 */
  private async headSize(root: string, path: string): Promise<number | undefined> {
    try {
      const out = await git(['cat-file', '-s', `HEAD:${path}`], root)
      const size = Number.parseInt(out.trim(), 10)
      return Number.isFinite(size) ? size : undefined
    } catch {
      return undefined
    }
  }

  /** 图片给一份 data URL 让渲染层直接画；非图片、读不到或超上限都不给 */
  private async imageDataUrl(absolutePath: string, path: string): Promise<string | undefined> {
    if (!isImagePath(path)) return undefined
    try {
      const stat = statSync(absolutePath)
      if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) return undefined
      return toDataUrl(absolutePath)
    } catch {
      // 已删除 / 读不动：退化成只给路径与大小
      return undefined
    }
  }

  private async root(workDir: string): Promise<string | null> {
    if (this.roots.has(workDir)) return this.roots.get(workDir) ?? null
    let root: string | null = null
    try {
      root = (await git(['rev-parse', '--show-toplevel'], workDir)).trim() || null
    } catch {
      root = null
    }
    this.roots.set(workDir, root)
    return root
  }

  /** 以工作目录为范围（含子目录）取清单：路径仍是仓库根相对 */
  private async compute(workDir: string): Promise<ChangeFile[]> {
    try {
      const out = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], workDir)
      return parsePorcelain(out).sort((a, b) => a.path.localeCompare(b.path))
    } catch {
      return []
    }
  }

  /** 防抖：排队期间来的事件不必单独记账，那次重算发生在触发之后，天然看得到最新状态 */
  private schedule(entry: Entry): void {
    if (entry.timer) return
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void this.refresh(entry)
    }, 350)
  }

  /** 主动操作后的即时重算：目录没被监听（面板开着就一定被监听，这里兜住例外）也照样推一次 */
  private async refreshNow(workDir: string): Promise<void> {
    const entry = this.entries.get(workDir)
    if (entry) {
      await this.refresh(entry)
      return
    }
    const files = await this.compute(workDir)
    this.send(CH.gitChanges, { workDir, files })
  }

  private async refresh(entry: Entry): Promise<void> {
    if (!this.entries.has(entry.workDir)) return
    if (entry.running) {
      entry.pending = true
      return
    }
    entry.running = true
    try {
      const files = await this.compute(entry.workDir)
      entry.files = files
      // 每次都推：清单可能一字未变，但文件正文变了，渲染层要刷新右侧 diff。
      // 真正的写入已经过了 350ms 防抖，这里的频率就是"一轮编辑"的频率。
      this.send(CH.gitChanges, { workDir: entry.workDir, files })
    } finally {
      entry.running = false
      if (entry.pending && this.entries.has(entry.workDir)) {
        entry.pending = false
        this.schedule(entry)
      }
    }
  }
}
