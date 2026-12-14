import { unlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type {
  GitCommitResult,
  GitLogEntry,
  GitPendingPush,
  GitPushResult,
  GitResetMode,
  GitResetResult
} from '../../shared/types'
import { gitMessage, gitRun } from './exec'
import { LOG_FORMAT, isHash, parseEntry } from './log'

/** 当前分支短名；分离 HEAD 或读取失败时返回 null */
async function currentBranch(root: string): Promise<string | null> {
  try {
    const name = (await gitRun(['symbolic-ref', '--short', 'HEAD'], root, { timeout: 3000 })).trim()
    return name || null
  } catch {
    return null
  }
}

/** 当前分支的上游（形如 origin/master）；没有追踪关系时返回空串 */
async function upstreamOf(root: string): Promise<string> {
  try {
    return (
      await gitRun(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], root, { timeout: 3000 })
    ).trim()
  } catch {
    return ''
  }
}

/**
 * 提交已暂存区。
 * 提交信息写进系统临时文件再用 -F 交给 git，避免正文里的引号、换行与命令行注入。
 * 只读暂存区差额，不自动 add：所有进入提交的内容必须先在变更树里暂存过。
 *
 * 抢 index.lock 的串行与重试在 git/exec.ts 里统一处理（写命令按工作树排队 + 抢锁退避），
 * 这里不重复实现；超时给到 2 分钟，是为了让 pre-commit 钩子跑完 —— 中途 kill 会留下残留锁。
 */
export async function commitStaged(root: string, message: string): Promise<GitCommitResult> {
  const text = message.trim()
  if (!text) return { ok: false, error: '提交信息不能为空' }

  try {
    const staged = (await gitRun(['diff', '--cached', '--name-only', '-z'], root)).trim()
    if (!staged) return { ok: false, error: '暂存区没有文件，先暂存要提交的更改' }
  } catch (e) {
    return { ok: false, error: gitMessage(e) }
  }

  const file = join(tmpdir(), `myclis-commit-${process.pid}-${Date.now()}.txt`)
  try {
    await writeFile(file, `${text}\n`, 'utf8')
    await gitRun(['commit', '-F', file], root, { timeout: 120_000 })
  } catch (e) {
    return { ok: false, error: gitMessage(e) }
  } finally {
    await unlink(file).catch(() => undefined)
  }

  try {
    const summary = (await gitRun(['show', '-s', '--format=%h %s', 'HEAD'], root)).trim()
    return { ok: true, summary }
  } catch {
    return { ok: true }
  }
}

/**
 * 推送当前分支。
 * 完全禁止交互：GIT_TERMINAL_PROMPT=0；用户没有自定义 GIT_SSH_COMMAND 时补 BatchMode，
 * 需要口令/SSH 密码时直接失败并提示去终端，绝不把界面挂在等待输入上。
 * 没有上游时按用户确认的口径首次 push -u origin <当前分支>。
 */
export async function pushBranch(root: string): Promise<GitPushResult> {
  const branch = (await currentBranch(root)) ?? ''
  if (!branch) return { ok: false, error: '当前不在任何分支上（分离 HEAD），请在终端中手动推送' }

  const upstream = await upstreamOf(root)

  if (!upstream) {
    try {
      await gitRun(['remote', 'get-url', 'origin'], root, { timeout: 3000 })
    } catch {
      return { ok: false, error: '没有配置 origin 远端，请在终端中手动推送' }
    }
  }

  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
  if (!process.env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes'

  try {
    const args = upstream
      ? ['-c', 'credential.interactive=false', 'push']
      : ['-c', 'credential.interactive=false', 'push', '-u', 'origin', branch]
    await gitRun(args, root, { timeout: 120_000, env })
    return { ok: true, upstream: upstream || `origin/${branch}` }
  } catch (e) {
    return { ok: false, error: `${gitMessage(e)}（如需输入账号或口令，请在终端中手动执行 git push）` }
  }
}

/** 待推送清单最多取这么多条；超出时只用于展示，回退仍以清单内的提交为准 */
const PENDING_LIMIT = 500

/**
 * 当前分支领先上游（尚未推送）的提交清单，最新的排在最前。
 * 只读本地引用，不联网：远端有更新但没 fetch 时这里不会体现。
 * 不在分支上、或分支没有上游时 commits 为空 —— 首次推送整条分支，界面上单独提示。
 */
export async function pendingPushCommits(root: string): Promise<GitPendingPush> {
  const branch = await currentBranch(root)
  if (!branch) return { branch: null, commits: [] }

  const upstream = await upstreamOf(root)
  if (!upstream) return { branch, commits: [] }

  try {
    const out = await gitRun(
      [
        'log',
        '--no-color',
        '--date=iso-strict',
        `--format=${LOG_FORMAT}`,
        `--max-count=${PENDING_LIMIT}`,
        `${upstream}..HEAD`
      ],
      root,
      { timeout: 20_000 }
    )
    const commits = out
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map(parseEntry)
      .filter((entry): entry is GitLogEntry => entry !== null)
    return { branch, upstream, commits }
  } catch (e) {
    throw new Error(gitMessage(e))
  }
}

const RESET_MODES: GitResetMode[] = ['soft', 'mixed', 'hard']

/**
 * 把尚未推送的提交从本地分支回退掉：按从新到旧的顺序逐个 reset 到该提交的父提交。
 * 只接受待推送清单里的提交 —— 已经推上去的提交回退后要强推才能同步，不在界面里做。
 * soft = 改动留在暂存区，mixed = 改动留在工作区，hard = 改动直接丢弃（不可逆）。
 * 中途失败时停下并报告已回退的部分，不做补偿性恢复（恢复只会把用户刚丢掉的改动找回来）。
 */
export async function resetCommits(
  root: string,
  hashes: string[],
  mode: GitResetMode
): Promise<GitResetResult> {
  if (!RESET_MODES.includes(mode)) return { ok: false, error: '回退方式不合法' }

  const wanted = [...new Set((Array.isArray(hashes) ? hashes : []).map((hash) => String(hash ?? '').trim()).filter(Boolean))]
  if (wanted.length === 0) return { ok: false, error: '没有选择要回退的提交' }
  if (wanted.some((hash) => !isHash(hash))) return { ok: false, error: '提交 hash 不合法' }

  const pending = await pendingPushCommits(root)
  if (!pending.branch) return { ok: false, error: '当前不在任何分支上（分离 HEAD），无法回退' }
  if (!pending.upstream) {
    return { ok: false, error: '当前分支没有上游，无法确认哪些提交尚未推送，已拒绝回退' }
  }

  const picked = new Set<string>()
  for (const hash of wanted) {
    const hit = pending.commits.find((entry) => entry.hash === hash || entry.shortHash === hash)
    if (!hit) return { ok: false, error: `提交 ${hash} 不在待推送清单里，已拒绝回退` }
    picked.add(hit.hash)
  }

  // pending.commits 本身是最新在前，按它的顺序过滤即「从新到旧逐个回退」
  const ordered = pending.commits.filter((entry) => picked.has(entry.hash))
  // 回退到某提交之前时，比它更新的提交会一起被回退；reverted 要报全部被移除的提交，而不是只报选中的
  let reverted: string[] = []
  for (const entry of ordered) {
    try {
      await gitRun(['reset', `--${mode}`, `${entry.hash}^`], root, { timeout: 60_000 })
      const at = pending.commits.findIndex((item) => item.hash === entry.hash)
      reverted = pending.commits.slice(0, at + 1).map((item) => item.shortHash)
    } catch (e) {
      const done = reverted.length > 0 ? `已回退 ${reverted.join('、')}` : '没有提交被回退'
      return { ok: false, error: `${gitMessage(e)}（${done}）`, reverted }
    }
  }
  return { ok: true, reverted }
}