import type { useExplorer } from './useExplorer'

interface Props {
  session: ReturnType<typeof useExplorer>
}

/** 资源管理器文件夹图标 */
export function IconExplorer(): JSX.Element {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M1.5 13.5h13a1 1 0 0 0 1-1V5.5a1 1 0 0 0-1-1h-6.2a1 1 0 0 1-.8-.4L6.3 2.9a1 1 0 0 0-.8-.4H1.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1z" />
    </svg>
  )
}

/** 状态栏底部的资源管理器浮窗切换入口按钮（仅图标，无文本标签，无边框包裹） */
export function ExplorerTrigger({ session }: Props): JSX.Element {
  return (
    <button
      type="button"
      className={`explorer-trigger${session.open ? ' is-active' : ''}`}
      title={session.open ? '收起项目资源管理器' : '打开项目资源管理器（浏览项目文件与预览）'}
      aria-label="项目资源管理器"
      onClick={() => session.setOpen(!session.open)}
    >
      <IconExplorer />
    </button>
  )
}
