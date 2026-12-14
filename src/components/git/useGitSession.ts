import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  GitConflictFile,
  GitMergeState,
  GitPendingPush,
  GitResetMode,
  GitTab
} from '@shared/types'
import { conflictKindOf, needsStage } from '@shared/git'
import type { ChangesSession } from '../ChangesDrawer'
import { toastFail, toastOk } from '../ToastHost'
import { errorText } from './gitUtils'

/** 每个工作目录记住上次停留的页卡；本次会话内有效，不跨重启 */
const tabByDir = new Map<string, GitTab>()

/** Git 窗口会话：在变更会话之上叠加页卡、提交与冲突状态 */
export interface GitSession extends ChangesSession {
  tab: GitTab
  setTab: (tab: GitTab) => void
  /** 冲突清单（含双方均已删除），由实时变更清单过滤而来 */
  conflicts: GitConflictFile[]
  /** 合并 / 变基 / 拣选状态；null 表示尚未取到 */
  mergeState: GitMergeState | null
  commitMessage: string
  setCommitMessage: (value: string) => void
  commitError: string
  commitBusy: boolean
  pushBusy: boolean
  /** 终止进行中的合并 / 变基 / 拣选 / 还原 */
  abortBusy: boolean
  /** 提交勾选的未暂存文件（自动 git add 后再提交）；pushAfter=true 时提交成功后接着推送 */
  submitCommit: (pushAfter: boolean) => Promise<void>
  /** 单独推送当前分支；返回是否推送成功 */
  push: () => Promise<boolean>
  /** 尚未推送的提交（最新在前）；null = 还没取到 */
  pending: GitPendingPush | null
  /** 取待推送清单失败的原因；空串表示没有失败 */
  pendingError: string
  /** 待推送提交数：提交页卡红点与推送按钮徽标都读它 */
  pendingCount: number
  /** 重新取一次待推送清单 */
  refreshPending: () => void
  /** 推送弹窗是否打开；点「推送」先开弹窗，确认后才真推 */
  pushDialogOpen: boolean
  openPushDialog: () => void
  closePushDialog: () => void
  /** 把待推送提交回退掉（主进程从新到旧逐个 reset）；返回是否全部成功 */
  resetPending: (hashes: string[], mode: GitResetMode) => Promise<boolean>
  /** 终止进行中的合并 / 变基，成功后刷新状态与变更清单 */
  abortMerge: () => Promise<void>
  /** 日志数据版本：提交成功后 +1，日志页据此重新拉取 */
  logTick: number
  /** 冲突解决 / 保存后通知状态刷新 */
  noteConflictsChanged: () => void
}

/**
 * 把变更会话扩展成 Git 窗口会话。
 * initialTab 给入口直达指定页卡用（如目录卡的冲突提示直开冲突页），
 * 不传时沿用该目录上次停留的页卡。
 */
export function useGitSession(changes: ChangesSession, initialTab?: GitTab): GitSession {
  const workDir = changes.workDir
  const [tab, setTabState] = useState<GitTab>(() => (workDir && tabByDir.get(workDir)) || 'commit')
  const [commitMessage, setCommitMessage] = useState('')
  const [commitError, setCommitError] = useState('')
  const [commitBusy, setCommitBusy] = useState(false)
  const [pushBusy, setPushBusy] = useState(false)
  const [abortBusy, setAbortBusy] = useState(false)
  const [logTick, setLogTick] = useState(0)
  const [mergeState, setMergeState] = useState<GitMergeState | null>(null)
  const [pending, setPending] = useState<GitPendingPush | null>(null)
  const [pendingError, setPendingError] = useState('')
  const [pushDialogOpen, setPushDialogOpen] = useState(false)
  const mergeSeq = useRef(0)
  const pendingSeq = useRef(0)
  const commitLock = useRef(false)
  const pushLock = useRef(false)
  const abortLock = useRef(false)

  const conflicts = useMemo<GitConflictFile[]>(() => {
    const list: GitConflictFile[] = []
    for (const file of changes.files) {
      const conflictKind = conflictKindOf(file.x, file.y)
      if (conflictKind) list.push({ ...file, conflictKind })
    }
    return list
  }, [changes.files])

  // 换工作目录时恢复该目录的页卡；新目录默认提交页，合并状态先清空避免沿用上一个目录
  useEffect(() => {
    setTabState((workDir && tabByDir.get(workDir)) || 'commit')
    setCommitMessage('')
    setCommitError('')
    setMergeState(null)
    setPending(null)
    setPendingError('')
    setPushDialogOpen(false)
  }, [workDir])

  // 入口指定了页卡（冲突提示直开冲突页）时优先按入口走，并记成该目录的下次默认
  useEffect(() => {
    if (!initialTab) return
    setTabState(initialTab)
    if (workDir) tabByDir.set(workDir, initialTab)
  }, [initialTab, workDir])

  const setTab = (next: GitTab): void => {
    setTabState(next)
    if (workDir) tabByDir.set(workDir, next)
  }

  const refreshMergeState = useCallback((): void => {
    const dir = workDir
    if (!dir) {
      setMergeState(null)
      return
    }
    const seq = ++mergeSeq.current
    window.clichilds
      .gitConflictStatus(dir)
      .then((state) => {
        if (seq === mergeSeq.current) setMergeState(state)
      })
      .catch(() => {
        if (seq === mergeSeq.current) setMergeState(null)
      })
  }, [workDir])

  // 提交页也要显示「终止合并」：不再要求先切到冲突页，清单变化或切页卡时都重查一次
  useEffect(() => {
    refreshMergeState()
  }, [refreshMergeState, tab, conflicts.length, changes.count])

  const refreshPending = useCallback((): void => {
    const dir = workDir
    if (!dir) {
      setPending(null)
      setPendingError('')
      return
    }
    const seq = ++pendingSeq.current
    window.clichilds
      .gitPendingPush(dir)
      .then((result) => {
        if (seq !== pendingSeq.current) return
        setPending(result)
        setPendingError('')
      })
      .catch((e: unknown) => {
        if (seq !== pendingSeq.current) return
        // 失败必须留痕：静默清空会让红点与徽标消失，用户以为没有待推送
        setPending(null)
        setPendingError(errorText(e))
      })
  }, [workDir])

  // 待推送数是页卡红点与推送按钮徽标的数据源：提交成功、切页卡、窗口回到前台都重查一次。
  // 只读本地引用（不 fetch），所以不需要跟着变更清单高频重算。
  useEffect(() => {
    refreshPending()
  }, [refreshPending, logTick, tab])

  // 只监听 focus：visibilitychange 在切回前台时也会触发，两个一起挂会让同一次回来发两次请求
  useEffect(() => {
    if (!workDir) return
    const onFocus = (): void => {
      if (!document.hidden) refreshPending()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [workDir, refreshPending])

  const runPush = async (prefix = ''): Promise<boolean> => {
    if (!workDir) return false
    if (pushLock.current) return false
    pushLock.current = true
    setPushBusy(true)
    setCommitError('')
    try {
      const result = await window.clichilds.gitPush(workDir)
      if (!result.ok) {
        const message = `${prefix}${result.error ?? '推送失败'}`
        setCommitError(message)
        toastFail(message)
        return false
      }
      toastOk(`已推送到 ${result.upstream ?? '远端'}`)
      refreshPending()
      return true
    } catch (e) {
      const message = `${prefix}${errorText(e)}`
      setCommitError(message)
      toastFail(message)
      return false
    } finally {
      pushLock.current = false
      setPushBusy(false)
    }
  }

  const submitCommit = async (pushAfter: boolean): Promise<void> => {
    if (!workDir) return
    if (!commitMessage.trim()) {
      toastFail('提交信息不能为空')
      return
    }
    if (commitLock.current) return
    commitLock.current = true
    setCommitBusy(true)
    setCommitError('')
    try {
      // 勾选里工作区还有改动的文件先自动 git add（含 MM 部分暂存），勾选即可直接提交
      const pendingStage = changes.files.filter(
        (file) => changes.checked.has(file.path) && needsStage(file)
      )
      if (pendingStage.length > 0) {
        const staged = await window.clichilds.gitAct({
          workDir,
          action: 'stage',
          paths: pendingStage.map((file) => file.path)
        })
        if (!staged.ok) {
          const message = staged.error ?? '暂存勾选文件失败'
          setCommitError(message)
          toastFail(message)
          return
        }
      }
      const result = await window.clichilds.gitCommit({ workDir, message: commitMessage })
      if (!result.ok) {
        const message = result.error ?? '提交失败'
        setCommitError(message)
        toastFail(message)
        return
      }
      setCommitMessage('')
      setLogTick((tick) => tick + 1)
      // 暂存区已清空，勾选状态随之失效；合并提交后也要刷新合并状态
      changes.setCheckedMany([...changes.checked], false)
      refreshMergeState()
      toastOk(result.summary ? `已提交 ${result.summary}` : '已提交')
      if (pushAfter) await runPush('提交已成功，但推送失败：')
    } catch (e) {
      const message = errorText(e)
      setCommitError(message)
      toastFail(message)
    } finally {
      commitLock.current = false
      setCommitBusy(false)
    }
  }

  /** 终止进行中的合并 / 变基：主进程回滚工作区并刷新清单，状态这里重取 */
  const abortMerge = async (): Promise<void> => {
    if (!workDir) return
    if (abortLock.current) return
    abortLock.current = true
    setAbortBusy(true)
    setCommitError('')
    try {
      const result = await window.clichilds.gitMergeAbort(workDir)
      if (!result.ok) {
        const message = result.error ?? '终止合并失败'
        setCommitError(message)
        toastFail(message)
        return
      }
      // 先乐观清空，避免重取完成前再点一次又报「没有进行中的合并」
      setMergeState({ state: 'none', conflicts: 0 })
      refreshMergeState()
      toastOk('已终止合并，工作区已回退到操作前')
    } catch (e) {
      const message = errorText(e)
      setCommitError(message)
      toastFail(message)
    } finally {
      abortLock.current = false
      setAbortBusy(false)
    }
  }

  /**
   * 回退待推送提交：主进程按从新到旧逐个 reset 到该提交的父提交。
   * 成功后日志、合并状态与待推送清单都要重取，页卡红点与徽标才会立刻对上。
   */
  const resetPending = async (hashes: string[], mode: GitResetMode): Promise<boolean> => {
    if (!workDir) return false
    if (hashes.length === 0) return false
    try {
      const result = await window.clichilds.gitResetCommits({ workDir, hashes, mode })
      if (!result.ok) {
        const message = result.error ?? '回退失败'
        setCommitError(message)
        toastFail(message)
        refreshPending()
        return false
      }
      setLogTick((tick) => tick + 1)
      refreshPending()
      refreshMergeState()
      toastOk(`已回退 ${result.reverted?.length ?? hashes.length} 个提交`)
      return true
    } catch (e) {
      const message = errorText(e)
      setCommitError(message)
      toastFail(message)
      refreshPending()
      return false
    }
  }

  return {
    ...changes,
    tab,
    setTab,
    conflicts,
    mergeState,
    commitMessage,
    setCommitMessage,
    commitError,
    commitBusy,
    pushBusy,
    abortBusy,
    submitCommit,
    push: runPush,
    pending,
    pendingError,
    pendingCount: pending?.commits.length ?? 0,
    refreshPending,
    pushDialogOpen,
    openPushDialog: () => {
      refreshPending()
      setPushDialogOpen(true)
    },
    closePushDialog: () => setPushDialogOpen(false),
    resetPending,
    abortMerge,
    logTick,
    noteConflictsChanged: refreshMergeState
  }
}