import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GitResetMode } from '@shared/types'
import { ConfirmDialog } from '../ConfirmDialog'
import type { GitSession } from './useGitSession'
import { formatLogDate } from './gitUtils'

/** 回退方式：文案讲清改动留在哪，hard 单独标不可逆 */
const MODES: { key: GitResetMode; label: string; hint: string }[] = [
  { key: 'soft', label: '保留改动（留在暂存区）', hint: 'soft：提交被撤销，改动留在暂存区，可以重新提交' },
  { key: 'mixed', label: '保留改动（留在工作区）', hint: 'mixed：提交被撤销，改动退回工作区，需要重新暂存' },
  { key: 'hard', label: '不保留改动', hint: 'hard：提交被撤销，改动直接丢弃，无法恢复' }
]

/** 已经确认要执行的回退：hashes 是选中的提交，mode 是回退方式 */
interface ResetPlan {
  hashes: string[]
  mode: GitResetMode
}

/**
 * 推送弹窗：先列出当前分支尚未推送的提交，确认后才真正推送。
 * 每条提交都能单独回退，也能勾选多条批量回退（主进程按从新到旧的顺序逐个 reset）。
 * 回退某个提交时，比它更新的提交会一起被回退 —— 这是 reset 的固有语义，确认框里会算清楚。
 */
export function PushDialog({ session }: { session: GitSession }): JSX.Element {
  const pending = session.pending
  const commits = useMemo(() => pending?.commits ?? [], [pending])
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [mode, setMode] = useState<GitResetMode>('mixed')
  const [plan, setPlan] = useState<ResetPlan | null>(null)
  const [busy, setBusy] = useState(false)

  // 清单刷新后（回退完 / 外部提交）勾选里可能残留已不存在的提交，及时清掉
  useEffect(() => {
    setChecked((old) => {
      if (old.size === 0) return old
      const alive = new Set(commits.map((commit) => commit.hash))
      const next = new Set([...old].filter((hash) => alive.has(hash)))
      return next.size === old.size ? old : next
    })
  }, [commits])

  // Esc 只关最内层：回退确认框开着时归它处理；请求进行中也不关，避免后台还在跑就把窗口收掉
  useEffect(() => {
    if (plan) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      if (busy) return
      session.closePushDialog()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [session, plan, busy])

  const toggle = (hash: string): void => {
    setChecked((old) => {
      const next = new Set(old)
      if (next.has(hash)) next.delete(hash)
      else next.add(hash)
      return next
    })
  }

  const allChecked = commits.length > 0 && checked.size === commits.length

  // 合并 / 变基 / 拣选进行中时不让回退：reset 会把进行到一半的状态搅乱
  const merging = session.mergeState !== null && session.mergeState.state !== 'none'
  const resetBlocked = busy || session.pushBusy || merging
  const listReady = pending !== null && !session.pendingError

  const runReset = async (hashes: string[], resetMode: GitResetMode): Promise<void> => {
    setBusy(true)
    const ok = await session.resetPending(hashes, resetMode)
    setBusy(false)
    if (ok) setChecked(new Set())
  }

  /** 确认文案：把「最旧选中提交」和连带被回退的更新提交数量讲清楚 */
  const confirmBody = (): string => {
    if (!plan) return ''
    const picked = plan.hashes.length
    let lastIndex = 0
    commits.forEach((commit, index) => {
      if (plan.hashes.includes(commit.hash)) lastIndex = index
    })
    const total = lastIndex + 1
    const extra = total - picked
    const oldest = commits[lastIndex]?.shortHash ?? ''
    const tail =
      extra > 0 ? `，连同它之后更新的 ${extra} 个提交一起回退（共 ${total} 个）` : `（共 ${total} 个）`
    const keep =
      plan.mode === 'soft'
        ? '改动会留在暂存区。'
        : plan.mode === 'mixed'
          ? '改动会退回工作区。'
          : `hard 会同时丢弃工作区与暂存区里的改动，无法恢复；当前工作区有 ${session.count} 个未提交改动文件，会一并丢弃。`
    return `将把本地分支回退到 ${oldest} 之前${tail}。${keep}已经推送到远端的提交不受影响。`
  }

  return createPortal(
    <div
      className="confirm-overlay git-push-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) session.closePushDialog()
      }}
    >
      <div className="confirm-panel git-push-panel" role="dialog" aria-modal="true" aria-label="待推送提交">
        <b className="confirm-title">待推送提交</b>
        <div className="confirm-body git-push-body">
          {session.pendingError ? (
            <div className="git-push-head">
              <span className="chg-act-error" title={session.pendingError}>
                读取待推送清单失败：{session.pendingError}
              </span>
              <span className="spacer" />
              <button type="button" className="git-commit-btn" onClick={() => session.refreshPending()}>
                重试
              </button>
            </div>
          ) : pending === null ? (
            <p className="hint">读取中…</p>
          ) : !pending.branch ? (
            <p className="hint">当前不在任何分支上（分离 HEAD），请在终端中手动推送</p>
          ) : !pending.upstream ? (
            <p className="hint">
              分支 {pending.branch} 还没有上游，首次推送会把整条分支推上去（{pending.branch} → origin/
              {pending.branch}）。
            </p>
          ) : commits.length === 0 ? (
            <p className="hint">
              {pending.branch} 与 {pending.upstream} 一致，没有待推送的提交
            </p>
          ) : (
            <>
              <div className="git-push-head">
                <label className="git-push-all">
                  <input
                    type="checkbox"
                    checked={allChecked}
                    onChange={() => setChecked(allChecked ? new Set() : new Set(commits.map((c) => c.hash)))}
                  />
                  <span>
                    {pending.branch} → {pending.upstream}
                  </span>
                </label>
                <span className="git-push-count">共 {commits.length} 个待推送</span>
                <span className="spacer" />
                <button type="button" className="git-commit-btn" onClick={() => session.refreshPending()}>
                  刷新
                </button>
              </div>
              <div className="git-push-list">
                {commits.map((commit) => (
                  <div
                    key={commit.hash}
                    className={`git-push-row${checked.has(commit.hash) ? ' on' : ''}`}
                    onClick={() => toggle(commit.hash)}
                  >
                    <input
                      type="checkbox"
                      checked={checked.has(commit.hash)}
                      onClick={(event) => event.stopPropagation()}
                      onChange={() => toggle(commit.hash)}
                      aria-label={`选择 ${commit.shortHash}`}
                    />
                    <span className="git-push-hash">{commit.shortHash}</span>
                    <span className="git-push-subject" title={commit.subject}>
                      {commit.subject}
                    </span>
                    <span className="git-push-meta" title={`${commit.author} · ${formatLogDate(commit.date)}`}>
                      {commit.author}
                    </span>
                    <button
                      type="button"
                      className="git-commit-btn"
                      disabled={resetBlocked}
                      title={
                        merging
                          ? '合并 / 变基进行中，先处理完再回退'
                          : '回退这个提交；比它更新的提交会一并回退'
                      }
                      onClick={(event) => {
                        event.stopPropagation()
                        setPlan({ hashes: [commit.hash], mode })
                      }}
                    >
                      回退
                    </button>
                  </div>
                ))}
              </div>
              <p className="git-push-note">
                回退按从新到旧的顺序逐个执行；回退某个提交时，比它更新的提交会一并回退。
              </p>
              <div className="git-push-mode">
                <span className="git-push-mode-label">回退方式</span>
                <select
                  className="git-push-select"
                  value={mode}
                  onChange={(event) => setMode(event.target.value as GitResetMode)}
                >
                  {MODES.map((item) => (
                    <option key={item.key} value={item.key}>
                      {item.label}
                    </option>
                  ))}
                </select>
                <span className="git-push-mode-hint">{MODES.find((item) => item.key === mode)?.hint}</span>
              </div>
            </>
          )}
        </div>
        <div className="confirm-foot">
          <button
            type="button"
            className="danger"
            disabled={checked.size === 0 || resetBlocked}
            title={
              merging
                ? '合并 / 变基进行中，先处理完再回退'
                : checked.size === 0
                  ? '先勾选要回退的提交'
                  : `回退所选 ${checked.size} 个提交`
            }
            onClick={() => setPlan({ hashes: [...checked], mode })}
          >
            回退所选 {checked.size} 个
          </button>
          <span className="spacer" />
          <button type="button" onClick={() => session.closePushDialog()} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || session.pushBusy || !listReady}
            title={listReady ? '确认推送到远端' : '待推送清单还没取到，先重试'}
            onClick={() => {
              void session.push().then((ok) => {
                if (ok) session.closePushDialog()
              })
            }}
          >
            {session.pushBusy ? '推送中…' : `推送${commits.length > 0 ? ` ${commits.length} 个提交` : ''}`}
          </button>
        </div>
      </div>
      {plan ? (
        <ConfirmDialog
          title="回退提交"
          confirmText={plan.mode === 'hard' ? '回退并丢弃改动' : '回退'}
          onCancel={() => setPlan(null)}
          onConfirm={() => {
            const current = plan
            setPlan(null)
            void runReset(current.hashes, current.mode)
          }}
        >
          {confirmBody()}
        </ConfirmDialog>
      ) : null}
    </div>,
    document.body
  )
}
