import { useEffect, useState } from 'react'
import { isConflictPair, needsStage } from '@shared/git'
import { ChangesViewBody } from '../ChangesDrawer'
import { ConfirmDialog } from '../ConfirmDialog'
import { PushDialog } from './PushDialog'
import type { GitSession } from './useGitSession'

/**
 * 提交页：左侧变更树 + 右侧 diff 沿用变更面板，底部加提交信息与提交/推送按钮。
 * 勾选的工作区改动（含 MM 部分暂存）在提交时自动暂存；同时显示终止进行中的合并 / 变基入口。
 */
export function CommitPane({ session, dark }: { session: GitSession; dark: boolean }): JSX.Element {
  const [confirmAbort, setConfirmAbort] = useState(false)
  const stagedCount = session.files.filter(
    (file) => !isConflictPair(file.x, file.y) && file.x !== ' ' && file.x !== '?'
  ).length
  const checkedStageable = session.files.filter(
    (file) => session.checked.has(file.path) && needsStage(file)
  ).length
  // index 里已经暂存、但本次没勾选的文件也会随 commit 一起提交，界面上要说清楚
  const stagedUnchecked = session.files.filter(
    (file) =>
      !isConflictPair(file.x, file.y) &&
      file.x !== ' ' &&
      file.x !== '?' &&
      !session.checked.has(file.path)
  ).length

  const canCommit =
    (stagedCount > 0 || checkedStageable > 0) &&
    session.commitMessage.trim().length > 0 &&
    !session.commitBusy &&
    !session.pushBusy &&
    !session.abortBusy

  const merging = session.mergeState !== null && session.mergeState.state !== 'none'

  // 确认框打开期间合并已被外部终止时自动收起，避免确认后只得到一条失败提示
  useEffect(() => {
    if (!merging) setConfirmAbort(false)
  }, [merging])

  return (
    <div className="git-commit-pane">
      <ChangesViewBody session={session} dark={dark} />
      <footer className="git-commit-bar">
        <textarea
          className="git-commit-input"
          value={session.commitMessage}
          placeholder="提交信息（Ctrl+Enter 提交）"
          spellCheck={false}
          onChange={(e) => session.setCommitMessage(e.target.value)}
          onKeyDown={(e) => {
            // 输入法选词回车不提交：部分 IME 确认候选词时 isComposing 为 false 但 keyCode 是 229
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              const native = e.nativeEvent
              if (native.isComposing || (native as KeyboardEvent).keyCode === 229) return
              e.preventDefault()
              if (canCommit) void session.submitCommit(false)
            }
          }}
        />
        <div className="git-commit-foot">
          <span className={`git-commit-meta${stagedCount === 0 && checkedStageable === 0 ? ' warn' : ''}`}>
            已暂存 {stagedCount} 个文件
          </span>
          {checkedStageable > 0 ? (
            <span className="git-commit-meta">勾选 {checkedStageable} 个文件，提交时自动暂存</span>
          ) : null}
          {checkedStageable > 0 && stagedUnchecked > 0 ? (
            <span className="git-commit-meta">另有 {stagedUnchecked} 个已暂存文件会一并提交</span>
          ) : null}
          {session.commitError ? (
            <span className="chg-act-error" title={session.commitError}>
              {session.commitError}
            </span>
          ) : null}
          <span className="spacer" />
          {merging ? (
            <button
              type="button"
              className="git-commit-btn"
              disabled={session.abortBusy || session.commitBusy || session.pushBusy}
              title="放弃当前合并 / 变基，把工作区回退到操作前"
              onClick={() => setConfirmAbort(true)}
            >
              {session.abortBusy ? '终止中…' : '终止合并'}
            </button>
          ) : null}
          <button
            type="button"
            className="git-commit-btn"
            disabled={!canCommit}
            onClick={() => void session.submitCommit(false)}
          >
            {session.commitBusy && !session.pushBusy ? '提交中…' : '提交'}
          </button>
          <button
            type="button"
            className="git-commit-btn primary"
            disabled={!canCommit}
            onClick={() => void session.submitCommit(true)}
          >
            提交并推送
          </button>
          <button
            type="button"
            className="git-commit-btn git-push-btn"
            disabled={session.pushBusy || session.commitBusy || session.abortBusy}
            title={
              session.pendingCount > 0
                ? `有 ${session.pendingCount} 个提交尚未推送，点击查看并推送`
                : '查看待推送提交并推送'
            }
            onClick={() => session.openPushDialog()}
          >
            {session.pushBusy ? '推送中…' : '推送'}
            {session.pendingCount > 0 ? (
              <span className="git-push-badge">{session.pendingCount}</span>
            ) : null}
          </button>
        </div>
      </footer>
      {session.pushDialogOpen ? <PushDialog session={session} /> : null}
      {confirmAbort ? (
        <ConfirmDialog
          title="终止合并"
          confirmText="终止合并"
          onCancel={() => setConfirmAbort(false)}
          onConfirm={() => {
            setConfirmAbort(false)
            void session.abortMerge()
          }}
        >
          将放弃当前合并 / 变基 / 拣选 / 还原并回退到操作前，已经做过的冲突解决改动会丢失且无法撤销。
        </ConfirmDialog>
      ) : null}
    </div>
  )
}
