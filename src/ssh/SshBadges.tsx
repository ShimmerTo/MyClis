import { useMemo } from 'react'
import type { DbRequestKey } from '@shared/database'
import type { SshRequestKey } from '../../packages/ssh/src/contracts'
import { requestKey, showDatabaseRequest, useDatabase } from '../database/store'
import { setSshUi, useSshStore } from './store'
import { sshRequestKey } from './ui'

/** 一枚可点击的 SSH 待办红点；count 为 0 时不渲染，避免卡片上出现空壳。 */
export function SshBadge({ count, title, onClick, className }: {
  count: number
  title: string
  onClick: () => void
  className?: string
}): JSX.Element | null {
  if (count <= 0) return null
  return (
    <button
      type="button"
      className={`ssh-badge ${className ?? ''}`}
      title={title}
      aria-label={title}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      <span className="ssh-badge-dot" aria-hidden="true" />
    </button>
  )
}

/** SSH 与 Database 两路待审批请求；sessionId 为空表示全局口径。 */
export interface PendingApprovalLists {
  ssh: SshRequestKey[]
  db: DbRequestKey[]
}

export function pendingApprovalCount({ ssh, db }: PendingApprovalLists): number {
  return ssh.length + db.length
}

/** 唯一优先级：先 SSH 再 Database。右侧栏、窗口栏、终端标签三处入口共用，避免各写一套。 */
export function openFirstPendingApproval({ ssh, db }: PendingApprovalLists): void {
  if (ssh.length > 0) {
    setSshUi({ approvalId: sshRequestKey(ssh[0]) })
    return
  }
  if (db.length > 0) showDatabaseRequest(requestKey(db[0]))
}

/** 订阅两路审批队列并按会话收窄；没有 sessionId 时统计全部待审批。 */
export function usePendingApprovalLists(sessionId?: string): PendingApprovalLists {
  const { snapshot } = useSshStore()
  const { snapshot: database } = useDatabase()
  return useMemo(
    () => ({
      ssh: (snapshot?.requests ?? []).filter(
        (request) => request.state === 'pending_approval' && (!sessionId || request.sessionId === sessionId)
      ),
      db: (database?.requests ?? []).filter(
        (request) => request.state === 'pending_approval' && (!sessionId || request.sessionId === sessionId)
      )
    }),
    [snapshot, database, sessionId]
  )
}

/** SSH + Database 合并待审批徽章：计数为 0 时不渲染，点击按统一优先级打开对应审批。 */
export function ApprovalPendingBadge({ sessionId, className, title, onActivate }: {
  sessionId?: string
  className?: string
  title?: string
  onActivate?: () => void
}): JSX.Element | null {
  const lists = usePendingApprovalLists(sessionId)
  const count = pendingApprovalCount(lists)
  if (count <= 0) return null
  return (
    <SshBadge
      count={count}
      className={className}
      title={title ?? `SSH / Database 待审批 ${count} 条，点击处理`}
      onClick={() => {
        onActivate?.()
        openFirstPendingApproval(lists)
      }}
    />
  )
}

/**
 * 会话卡片上的 SSH 待办：待审批按会话自己的 pty id 精确归属；
 * 认证请求与开着的终端只带项目 scopeId，只能按卡片目录认，认不出就不显示。
 */
export function SshCardBadges({ sessionId, scopeId }: { sessionId?: string; scopeId?: string | null }): JSX.Element | null {
  const { snapshot } = useSshStore()
  if (!snapshot) return null
  const approvals = snapshot.requests.filter((request) => request.sessionId === sessionId && request.state === 'pending_approval')
  const challenges = scopeId ? snapshot.challenges.filter((item) => item.scopeId === scopeId) : []
  const terminals = scopeId ? snapshot.terminals.filter((item) => item.scopeId === scopeId) : []
  if (!approvals.length && !challenges.length && !terminals.length) return null
  return (
    <span className="ssh-card-badges">
      <SshBadge
        count={approvals.length}
        title={`等你批准的命令 ${approvals.length} 条，点击处理`}
        onClick={() => setSshUi({ approvalId: sshRequestKey(approvals[0]) })}
      />
      <SshBadge
        count={challenges.length}
        title={`等你输密码或确认指纹 ${challenges.length} 件，点击处理`}
        onClick={() => setSshUi({ challengeId: challenges[0].id })}
      />
      <SshBadge
        count={terminals.length}
        title={`开着的终端 ${terminals.length} 个，点击显示`}
        onClick={() => setSshUi({ terminalId: terminals[0].id })}
      />
    </span>
  )
}
