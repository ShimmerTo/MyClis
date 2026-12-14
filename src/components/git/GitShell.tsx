import type { GitTab } from '@shared/types'
import type { GitSession } from './useGitSession'
import { CommitPane } from './CommitPane'
import { LogPane } from './LogPane'
import { ConflictPane } from './ConflictPane'
import { PatchPane } from './PatchPane'

const TABS: { key: GitTab; label: string }[] = [
  { key: 'commit', label: '提交' },
  { key: 'log', label: '日志' },
  { key: 'conflict', label: '冲突' },
  { key: 'patch', label: '补丁' }
]

/**
 * Git 窗口主体：页卡 + 页内容。
 * 右栏停靠、整屏浮窗、目录详情页三处共用；外层各自保留自己的标题栏与关闭/返回按钮。
 * 「提交」页卡在有未推送提交时挂红点，「冲突」页卡在有冲突时挂数量。
 */
export function GitShell({ session, dark }: { session: GitSession; dark: boolean }): JSX.Element {
  const conflictCount = session.conflicts.length
  return (
    <div className="git-shell">
      <div className="git-tabs" role="tablist" aria-label="Git 页卡">
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={session.tab === item.key}
            className={`git-tab${session.tab === item.key ? ' on' : ''}`}
            onClick={() => session.setTab(item.key)}
          >
            {item.label}
            {item.key === 'commit' && session.pendingCount > 0 ? (
              <span className="git-tab-dot" title={`有 ${session.pendingCount} 个提交尚未推送`} />
            ) : null}
            {item.key === 'conflict' && conflictCount > 0 ? (
              <span className="git-tab-count">{conflictCount}</span>
            ) : null}
          </button>
        ))}
      </div>
      <div className="git-body">
        {session.tab === 'commit' ? <CommitPane session={session} dark={dark} /> : null}
        {session.tab === 'log' ? <LogPane session={session} dark={dark} /> : null}
        {session.tab === 'conflict' ? <ConflictPane session={session} /> : null}
        {session.tab === 'patch' ? <PatchPane session={session} /> : null}
      </div>
    </div>
  )
}