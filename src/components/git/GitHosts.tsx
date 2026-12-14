import { HeadControls, IconChanges } from '../ChangesDrawer'
import { GitShell } from './GitShell'
import type { GitSession } from './useGitSession'

/** 停靠面板里的 Git 窗口：表头 + 三页卡 */
export function GitDockContent({
  session,
  dark,
  onClose
}: {
  session: GitSession
  dark: boolean
  onClose: () => void
}): JSX.Element {
  const conflictCount = session.conflicts.length
  return (
    <div className="dock-content changes-dock git-dock">
      <header className="dock-head changes-dock-head">
        <div className="dock-head-title">
          <IconChanges />
          <b>Git</b>
          <span className="hint">
            {session.count} 个文件变动{conflictCount > 0 ? ` · ${conflictCount} 个冲突` : ''}
          </span>
        </div>
        {session.actError ? (
          <span className="chg-act-error" title={session.actError}>
            {session.actError}
          </span>
        ) : null}
        <span className="spacer" />
        <HeadControls session={session} withSplit={session.tab === 'commit'} />
        <button type="button" className="dock-tool-btn close" onClick={onClose} title="收起 Git 面板">
          ✕
        </button>
      </header>
      <GitShell session={session} dark={dark} />
    </div>
  )
}

/** 整屏 Git 窗口：盖住工作区，提交页仍保留树与 diff 的连续浏览 */
export function GitMaxDrawer({
  session,
  dark,
  onClose
}: {
  session: GitSession
  dark: boolean
  /** 工作台里收起面板要同时同步停靠面板；不传时只收面板自身 */
  onClose?: () => void
}): JSX.Element | null {
  if (!session.maximized || !session.open) return null
  const conflictCount = session.conflicts.length
  return (
    <aside className="changes-max">
      <header className="output-head">
        <b>Git</b>
        <span className="hint">
          {session.count} 个文件变动{conflictCount > 0 ? ` · ${conflictCount} 个冲突` : ''}
        </span>
        {session.actError ? (
          <span className="chg-act-error" title={session.actError}>
            {session.actError}
          </span>
        ) : null}
        <span className="spacer" />
        <HeadControls session={session} withSplit={session.tab === 'commit'} />
        <button
          className="output-min"
          onClick={() => {
            if (onClose) {
              onClose()
              return
            }
            session.setMaximized(false)
            session.setOpen(false)
          }}
          title="收起 Git 面板"
        >
          —
        </button>
      </header>
      <GitShell session={session} dark={dark} />
    </aside>
  )
}