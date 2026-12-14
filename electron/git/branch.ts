import type {
  GitActResult,
  GitBranchInfo,
  GitBranchOpResult,
  GitBranchSwitchResult,
  GitBranches,
  GitPushResult
} from '../../shared/types'
import { gitMessage, gitRun } from './exec'

/** 网络与合并类操作统一禁用交互：需要口令 / SSH 密码时直接失败，交给终端处理 */
function nonInteractiveEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_EDITOR: 'true' }
  if (!process.env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes'
  return env
}

/** 分支名清洗：去换行 / NUL，不允许以 - 开头（会被 git 当成选项） */
function cleanBranchName(raw: string): string | null {
  const name = String(raw ?? '')
    .replace(/[\r\n\0]/g, '')
    .trim()
  if (!name || name.startsWith('-')) return null
  return name
}

/** 当前分支短名；分离 HEAD 返回 null */
async function currentBranch(root: string): Promise<string | null> {
  try {
    return (await gitRun(['symbolic-ref', '--short', '-q', 'HEAD'], root, { timeout: 3000 })).trim() || null
  } catch {
    return null
  }
}

/** 工作区是否有未提交改动（含未跟踪文件） */
async function hasLocalChanges(root: string): Promise<boolean> {
  try {
    const out = await gitRun(['status', '--porcelain=v1', '--untracked-files=normal'], root, { timeout: 10_000 })
    return out.trim().length > 0
  } catch {
    return false
  }
}

/** 是否有未合并条目（合并 / 拉取产生冲突） */
async function hasUnmerged(root: string): Promise<boolean> {
  try {
    const out = await gitRun(['diff', '--name-only', '--diff-filter=U'], root, { timeout: 10_000 })
    return out.trim().length > 0
  } catch {
    return false
  }
}

/** 当前 stash 引用（没有则为空串），用于确认本次 push 是否真的新建了条目 */
async function stashRef(root: string): Promise<string> {
  try {
    return (await gitRun(['rev-parse', '--verify', '--quiet', 'refs/stash'], root, { timeout: 3000 })).trim()
  } catch {
    return ''
  }
}

/** 本地分支是否已存在 */
async function localBranchExists(root: string, name: string): Promise<boolean> {
  try {
    await gitRun(['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`], root, { timeout: 5000 })
    return true
  } catch {
    return false
  }
}

/** 分支名合法性：非空、不以 - 开头、通过 git check-ref-format --branch */
async function branchNameError(root: string, raw: string): Promise<string | null> {
  const value = raw.trim()
  if (!value) return '分支名不能为空'
  if (value.startsWith('-')) return '分支名不能以 - 开头'
  try {
    // check-ref-format --branch 会展开 @{-1} 这类 reflog 表达式，输出与输入不一致说明不是字面分支名
    const normalized = (await gitRun(['check-ref-format', '--branch', value], root, { timeout: 3000 })).trim()
    if (normalized !== value) return '分支名不合法'
  } catch {
    return '分支名不合法'
  }
  return null
}

/** 仓库配置的全部 remote 名 */
async function remoteNames(root: string): Promise<string[]> {
  try {
    const out = await gitRun(['remote'], root, { timeout: 3000 })
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

/** 起点所属的 remote：远程分支按最长前缀识别，本地分支取其 upstream；识别不到时优先 origin */
async function preferredRemote(root: string, base: string, remotes: string[]): Promise<string | null> {
  const byPrefix = remotes
    .filter((remote) => base.startsWith(`${remote}/`))
    .sort((a, b) => b.length - a.length)[0]
  if (byPrefix) return byPrefix
  try {
    const upstream = await upstreamOf(root, base)
    if (upstream) {
      const matched = remotes
        .filter((remote) => upstream.startsWith(`${remote}/`))
        .sort((a, b) => b.length - a.length)[0]
      if (matched) return matched
    }
  } catch {
    // base 没有上游，按默认 remote 处理
  }
  return remotes.includes('origin') ? 'origin' : remotes[0] ?? null
}

/**
 * 新分支的起点：远端已有同名分支时指向该远程分支并建立追踪（优先起点所属的 remote），
 * 否则退回基于来源分支创建。返回 git 可直接使用的起点 ref 与是否需要建立追踪。
 */
async function resolveNewBranchStart(
  root: string,
  name: string,
  base: string
): Promise<{ start: string; track: boolean }> {
  const remotes = await remoteNames(root)
  if (remotes.length > 0) {
    const preferred = await preferredRemote(root, base, remotes)
    // 查找顺序固定为：起点所属 remote -> origin -> 其余 remote（去重）
    const ordered = [
      ...(preferred ? [preferred] : []),
      ...(remotes.includes('origin') ? ['origin'] : []),
      ...remotes
    ].filter((remote, index, list) => list.indexOf(remote) === index)
    for (const remote of ordered) {
      const ref = `${remote}/${name}`
      try {
        await gitRun(['rev-parse', '--verify', '--quiet', `refs/remotes/${ref}^{commit}`], root, {
          timeout: 5000
        })
        return { start: ref, track: true }
      } catch {
        // 该 remote 没有同名分支，试下一个
      }
    }
  }
  return { start: base, track: false }
}

/** 新建分支前的公共校验：起点存在、本地没有同名分支；名字合法性由调用方先校验 */
async function newBranchError(root: string, name: string, base: string): Promise<string | null> {
  if (!base || base.startsWith('-')) return '起点分支不合法'
  try {
    await gitRun(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], root, { timeout: 5000 })
  } catch {
    return `起点 ${base} 不存在`
  }
  if (await localBranchExists(root, name)) return `本地分支 ${name} 已存在，请换一个名字`
  return null
}

/**
 * 读取分支实际的上游（如 origin/foo）；没有追踪时返回 undefined。
 * 必须按 refs/heads 精确读取：分支名为 @ 时 `${name}@{u}` 会被 git 当成 HEAD 的上游。
 */
async function upstreamOf(root: string, name: string): Promise<string | undefined> {
  try {
    const out = (
      await gitRun(['for-each-ref', '--format=%(upstream:short)', `refs/heads/${name}`], root, {
        timeout: 3000
      })
    ).trim()
    return out || undefined
  } catch {
    return undefined
  }
}

/** 新建分支的公共准备：校验名字与起点，再解析远端同名起点 */
async function prepareNewBranch(
  root: string,
  rawName: string,
  rawBase: string
): Promise<{ name: string; start: string; track: boolean } | { error: string }> {
  const name = rawName.trim()
  const base = rawBase.trim()
  const nameError = await branchNameError(root, name)
  if (nameError) return { error: nameError }
  const invalid = await newBranchError(root, name, base)
  if (invalid) return { error: invalid }
  const { start, track } = await resolveNewBranchStart(root, name, base)
  return { name, start, track }
}

/**
 * 分支树数据：本地 refs/heads 与远程 refs/remotes 分开，带当前分支与 upstream。
 * origin/HEAD 这类符号引用不列出来（不是可点击的真实分支）。
 */
export async function branchList(root: string): Promise<GitBranches> {
  let current: string | null = null
  try {
    current = (await gitRun(['symbolic-ref', '--short', '-q', 'HEAD'], root, { timeout: 3000 })).trim() || null
  } catch {
    current = null
  }

  const out = await gitRun(
    [
      'for-each-ref',
      '--format=%(refname)%09%(refname:short)%09%(upstream:short)%09%(symref)',
      'refs/heads',
      'refs/remotes'
    ],
    root,
    { timeout: 15_000 }
  )

  const local: GitBranchInfo[] = []
  const remote: GitBranchInfo[] = []
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [full, short, upstream, symref] = line.split('\t')
    if (!full || !short) continue
    if (full.startsWith('refs/heads/')) {
      local.push({ name: short, current: short === current, upstream: upstream || undefined })
    } else if (full.startsWith('refs/remotes/')) {
      // Git 2.5x 起 refname:short 会把符号引用 origin/HEAD 缩成 origin，
      // 只判 /HEAD 后缀会漏掉，必须按完整 refname 或 symref 过滤
      if (symref || full.endsWith('/HEAD')) continue
      remote.push({ name: short, remote: short.split('/')[0], current: false })
    }
  }
  local.sort((a, b) => a.name.localeCompare(b.name))
  remote.sort((a, b) => a.name.localeCompare(b.name))
  return { current, local, remote }
}

/**
 * 基于 base 新建本地分支；只建分支，不切换工作区。
 * 远端已有同名分支时指向该远程分支并建立追踪，而不是基于来源分支；
 * 远端没有同名分支时基于来源分支创建，且显式不继承来源的追踪关系。
 */
export async function createBranch(root: string, rawName: string, rawBase: string): Promise<GitBranchOpResult> {
  const prepared = await prepareNewBranch(root, rawName, rawBase)
  if ('error' in prepared) return { ok: false, error: prepared.error }
  const { name, start, track } = prepared
  try {
    await gitRun(track ? ['branch', '--track', name, start] : ['branch', '--no-track', name, start], root, {
      timeout: 10_000
    })
    return { ok: true, branch: name, upstream: await upstreamOf(root, name) }
  } catch (e) {
    return { ok: false, error: gitMessage(e) }
  }
}

/** 新建并切换分支的 git 参数：--no-track 必须放在 -c <name> 之后，否则会被 -c 当成分支名 */
function switchCreateArgs(name: string, start: string, track: boolean): string[] {
  return track
    ? ['switch', '-c', name, '--track', start]
    : ['switch', '-c', name, '--no-track', start]
}

/**
 * 基于 base 新建本地分支并立即切换过去。
 * 远端已有同名分支时新分支指向该远程分支并建立追踪，否则基于来源分支创建（不继承追踪关系）。
 */
export async function createAndSwitchBranch(
  root: string,
  rawName: string,
  rawBase: string
): Promise<GitBranchOpResult> {
  const prepared = await prepareNewBranch(root, rawName, rawBase)
  if ('error' in prepared) return { ok: false, error: prepared.error }
  const { name, start, track } = prepared
  try {
    await gitRun(switchCreateArgs(name, start, track), root, { timeout: 30_000 })
    return { ok: true, branch: name, upstream: await upstreamOf(root, name) }
  } catch (e) {
    const message = gitMessage(e)
    if (/would be overwritten|local changes|untracked working tree files/i.test(message)) {
      return { ok: false, error: '工作区有未提交改动，切换时会覆盖这些改动；请先提交或暂存后再试' }
    }
    return { ok: false, error: `创建并切换分支失败：${message}` }
  }
}

/** 重命名本地分支；重命名当前分支时 HEAD 会跟着指向新名字 */
export async function renameBranch(root: string, rawFrom: string, rawTo: string): Promise<GitBranchOpResult> {
  const from = rawFrom.trim()
  const to = rawTo.trim()
  if (!from || from.startsWith('-')) return { ok: false, error: '原分支名不合法' }
  const nameError = await branchNameError(root, to)
  if (nameError) return { ok: false, error: nameError }
  try {
    await gitRun(['branch', '-m', from, to], root, { timeout: 10_000 })
    return { ok: true, branch: to }
  } catch (e) {
    return { ok: false, error: gitMessage(e) }
  }
}

/** 获取全部远程更新并清理已删除的远程追踪分支；禁止交互，失败提示去终端 */
export async function fetchAll(root: string): Promise<GitActResult> {
  try {
    await gitRun(['fetch', '--all', '--prune'], root, { timeout: 120_000, env: nonInteractiveEnv() })
    return { ok: true }
  } catch (e) {
    return { ok: false, error: `${gitMessage(e)}（如需输入账号或口令，请在终端中手动 fetch）` }
  }
}

/**
 * 切换到指定分支。
 * 本地分支直接 switch；远程分支自动建同名本地跟踪分支（origin/foo -> foo）。
 * 本地有改动挡住切换时返回 needsStash，由界面询问是否 stash 后再切；
 * stashFirst=true 时先 stash，切换成功再 pop，pop 失败保留 stash 并给出 stashWarning。
 */
export async function switchBranch(
  root: string,
  rawName: string,
  remote: boolean,
  stashFirst: boolean
): Promise<GitBranchSwitchResult> {
  const name = cleanBranchName(rawName)
  if (!name) return { ok: false, error: '分支名不合法' }

  if (remote) {
    try {
      await gitRun(['rev-parse', '--verify', '--quiet', `refs/remotes/${name}^{commit}`], root, { timeout: 5000 })
    } catch {
      return { ok: false, error: `远程分支 ${name} 不存在` }
    }
  } else {
    try {
      await gitRun(['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`], root, { timeout: 5000 })
    } catch {
      return { ok: false, error: `分支 ${name} 不存在` }
    }
  }

  // 远程分支对应到本地短名：origin/feature/x -> feature/x
  const localName = remote ? name.split('/').slice(1).join('/') : name
  if (remote && !localName) return { ok: false, error: '远程分支名不合法' }

  const current = await currentBranch(root)
  if (current && current === localName) {
    return { ok: true, branch: localName }
  }

  let stashed = false
  let stashWarning: string | undefined
  if (stashFirst) {
    try {
      const dirty = await hasLocalChanges(root)
      if (dirty) {
        // 记录 stash 引用前后是否变化：只有确实生成了新条目，后面才允许 pop，
        // 否则极端竞态下会把用户此前的旧 stash 弹出来
        const before = await stashRef(root)
        await gitRun(
          ['stash', 'push', '-u', '-m', `myclis: 切换分支前自动暂存（${new Date().toLocaleString()}）`],
          root,
          { timeout: 60_000 }
        )
        const after = await stashRef(root)
        stashed = Boolean(after) && after !== before
      }
    } catch (e) {
      return { ok: false, error: `暂存本地改动失败：${gitMessage(e)}` }
    }
  }

  try {
    if (remote && !(await localBranchExists(root, localName))) {
      await gitRun(['switch', '-c', localName, '--track', name], root, { timeout: 30_000 })
    } else {
      await gitRun(['switch', localName], root, { timeout: 30_000 })
    }
  } catch (e) {
    // 切换失败必须把 stash 恢复，不能把用户改动锁在 stash 里
    if (stashed) {
      try {
        await gitRun(['stash', 'pop'], root, { timeout: 60_000 })
      } catch (popError) {
        return {
          ok: false,
          error: gitMessage(e),
          stashWarning: `切换失败，自动恢复改动时也失败，改动仍保留在 stash 中：${gitMessage(popError)}`
        }
      }
    }
    const needsStash = !stashFirst && (await hasLocalChanges(root))
    return { ok: false, error: gitMessage(e), needsStash }
  }

  if (stashed) {
    try {
      await gitRun(['stash', 'pop'], root, { timeout: 60_000 })
      stashWarning = undefined
    } catch (e) {
      stashWarning = `已切换到 ${localName}，但恢复暂存的改动时发生冲突；改动仍保留在 stash 中，解决冲突后执行 git stash drop 清理：${gitMessage(e)}`
    }
  }

  return { ok: true, branch: localName, stashWarning }
}

/** 删除本地分支：当前分支、未合并分支都会被 git 拒绝（安全删除，不做强制） */
export async function deleteBranch(root: string, rawName: string): Promise<GitBranchOpResult> {
  const name = cleanBranchName(rawName)
  if (!name) return { ok: false, error: '分支名不合法' }
  if (!(await localBranchExists(root, name))) return { ok: false, error: `本地分支 ${name} 不存在` }
  const current = await currentBranch(root)
  if (current === name) return { ok: false, error: '不能删除当前所在的分支，请先切换到其它分支' }
  try {
    await gitRun(['branch', '-d', name], root, { timeout: 10_000 })
    return { ok: true, branch: name }
  } catch (e) {
    const message = gitMessage(e)
    if (/not fully merged/i.test(message)) {
      return { ok: false, error: `分支 ${name} 还有未合并的提交，已阻止删除；如果确认不要这些提交，请在终端执行 git branch -D ${name}` }
    }
    return { ok: false, error: message }
  }
}

/** 把指定分支合并进当前分支；产生冲突时提示去冲突页处理 */
export async function mergeBranchIntoCurrent(root: string, rawName: string): Promise<GitActResult> {
  const name = cleanBranchName(rawName)
  if (!name) return { ok: false, error: '分支名不合法' }
  const current = await currentBranch(root)
  if (!current) return { ok: false, error: '当前不在任何分支上，无法合并' }
  if (current === name) return { ok: false, error: '不能把当前分支合并到它自己' }
  try {
    await gitRun(['rev-parse', '--verify', '--quiet', `${name}^{commit}`], root, { timeout: 5000 })
  } catch {
    return { ok: false, error: `分支 ${name} 不存在` }
  }
  try {
    await gitRun(['merge', '--no-edit', name], root, { timeout: 60_000, env: nonInteractiveEnv() })
    return { ok: true }
  } catch (e) {
    if (await hasUnmerged(root)) {
      return { ok: false, error: `合并 ${name} 时产生冲突，请到「冲突」页逐文件解决` }
    }
    return { ok: false, error: gitMessage(e) }
  }
}

/** 推送指定本地分支：有上游推到该上游，没有则首次 push -u origin <分支> */
export async function pushNamedBranch(root: string, rawName: string): Promise<GitPushResult> {
  const name = cleanBranchName(rawName)
  if (!name) return { ok: false, error: '分支名不合法' }
  if (!(await localBranchExists(root, name))) return { ok: false, error: `本地分支 ${name} 不存在` }

  let upstream = ''
  try {
    upstream = (await gitRun(['rev-parse', '--abbrev-ref', `${name}@{u}`], root, { timeout: 3000 })).trim()
  } catch {
    upstream = ''
  }
  if (!upstream) {
    try {
      await gitRun(['remote', 'get-url', 'origin'], root, { timeout: 3000 })
    } catch {
      return { ok: false, error: '没有配置 origin 远端，请在终端中手动推送' }
    }
  }

  try {
    // 有上游时明确推到上游那个远程分支名，避免本地名与上游名不同时推错分支
    const remoteName = upstream ? upstream.split('/')[0] : 'origin'
    const remoteBranch = upstream ? upstream.split('/').slice(1).join('/') : name
    const args = upstream
      ? ['-c', 'credential.interactive=false', 'push', remoteName, `${name}:${remoteBranch}`]
      : ['-c', 'credential.interactive=false', 'push', '-u', 'origin', name]
    await gitRun(args, root, { timeout: 120_000, env: nonInteractiveEnv() })
    return { ok: true, upstream: upstream || `origin/${name}` }
  } catch (e) {
    return { ok: false, error: `${gitMessage(e)}（如需输入账号或口令，请在终端中手动执行 git push）` }
  }
}

/** 拉取当前分支的远程更新（默认合并策略）；冲突时提示去冲突页 */
export async function pullCurrent(root: string): Promise<GitActResult> {
  const current = await currentBranch(root)
  if (!current) return { ok: false, error: '当前不在任何分支上，无法拉取' }
  try {
    // 强制使用合并策略：即使仓库配置了 pull.rebase，也不在这里触发变基
    await gitRun(['pull', '--no-rebase', '--no-edit'], root, { timeout: 120_000, env: nonInteractiveEnv() })
    return { ok: true }
  } catch (e) {
    if (await hasUnmerged(root)) {
      return { ok: false, error: `拉取 ${current} 时产生冲突，请到「冲突」页逐文件解决` }
    }
    return { ok: false, error: `${gitMessage(e)}（如需输入账号或口令，请在终端中手动 pull）` }
  }
}