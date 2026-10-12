import { ChangeTree, ChangesMaxDrawer, DiffPane, useChanges } from './ChangesDrawer'

/** 目录页的变更重查间隔：与目录卡片上的改动数同频 */
const POLL_MS = 30_000

/**
 * 目录页点 Git 图标打开的变更页：与终端底部变更栏同一份数据、同一套操作（暂存 / 放弃 / 定位），
 * 只是铺满整个主区、表头换成「返回」。不需要终端在跑 —— git 查询本来就只依赖目录。
 */
export function DirChangesPane(props: {
  workDir: string
  dark: boolean
  split: boolean
  onSplitChange: (split: boolean) => void
  onBack: () => void
}): JSX.Element {
  const session = useChanges(props.workDir, props.split, props.onSplitChange, POLL_MS)

  return (
    <section className="dir-changes">
      <header className="output-head">
        <button className="dir-back" onClick={props.onBack} title="返回工作目录清单">
          ← 返回
        </button>
        <b>变更</b>
        <span className="hint">
          {session.count} 个文件
          {session.diff?.truncated ? ' · 正文过长已截断' : ''}
        </span>
        {session.actError ? (
          <span className="chg-act-error" title={session.actError}>
            {session.actError}
          </span>
        ) : null}
        <span className="spacer" />
        <button
          className="chg-mode"
          title={session.split ? '当前：并排，点击切换为统一视图' : '当前：统一，点击切换为并排视图'}
          onClick={() => session.setSplit(!session.split)}
        >
          {session.split ? '并排' : '统一'}
        </button>
      </header>
      <div className="output-body">
        <ChangeTree session={session} />
        <DiffPane session={session} dark={props.dark} />
      </div>
      {/* 文件行上的「整屏查看」落到这里：CSS 把它定位成盖住整个面板 */}
      <ChangesMaxDrawer session={session} dark={props.dark} />
    </section>
  )
}
