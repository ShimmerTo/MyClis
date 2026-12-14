import type { GitTab } from '@shared/types'
import { HeadControls, useChanges } from './ChangesDrawer'
import { GitShell } from './git/GitShell'
import { useGitSession } from './git/useGitSession'

/** 目录页的变更重查间隔：监听事件之外的低频兜底 */
const POLL_MS = 30_000

/**
 * 目录页点 Git 图标打开的页面：与终端右栏同一套 Git 窗口（提交 / 日志 / 冲突），
 * 只是铺满整个主区、表头换成「返回」。不需要终端在跑 —— git 查询本来就只依赖目录。
 */
export function DirChangesPane(props: {
  workDir: string
  dark: boolean
  split: boolean
  /** 入口直达的页卡（目录卡的冲突提示直开冲突页）；不传时沿用该目录上次停留页卡 */
  initialTab?: GitTab
  onSplitChange: (split: boolean) => void
  onBack: () => void
}): JSX.Element {
  // 目录页本身就是整页视图，再叠一层整屏只会串到工作台的状态，这里禁用整屏；
  // 页面常显，直接把「可见」传给 Hook，挂载即订阅主进程的目录监听（不依赖终端存活）
  const changes = useChanges(props.workDir, props.split, props.onSplitChange, POLL_MS, false, false, true)
  const session = useGitSession(changes, props.initialTab)
  const conflictCount = session.conflicts.length

  return (
    <section className="dir-changes">
      <header className="output-head">
        <button className="dir-back" onClick={props.onBack} title="返回工作目录清单">
          ← 返回
        </button>
        <b>Git</b>
        <span className="hint">
          {session.count} 个文件变动
          {conflictCount > 0 ? ` · ${conflictCount} 个冲突` : ''}
          {session.diff?.truncated ? ' · 正文过长已截断' : ''}
        </span>
        {session.actError ? (
          <span className="chg-act-error" title={session.actError}>
            {session.actError}
          </span>
        ) : null}
        <span className="spacer" />
        <HeadControls session={session} withSplit={session.tab === 'commit'} />
      </header>
      <GitShell session={session} dark={props.dark} />
    </section>
  )
}
