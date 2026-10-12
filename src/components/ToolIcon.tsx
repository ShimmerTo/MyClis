/**
 * 工具图标（扳手 / 提问问号）。CLI 的 hook 报上「工具正在执行」时，各处转圈动画换成它转：
 * 任务列表行、工作台页卡、状态栏共用这一个形状。
 * 若工具为 ask_question 等提问工具（kind="question"），换成旋转的问号图标。
 */
export default function ToolIcon(props: {
  /** true = 图标旋转（工具执行中）；false = 静态 */
  spin?: boolean
  size?: number
  className?: string
  title?: string
  /** 'question' = 提问类工具（? 图标）；'tool' = 常规工具（扳手图标） */
  kind?: 'tool' | 'question'
}): JSX.Element {
  const classes = [props.className, props.spin ? 'icon-spin' : ''].filter(Boolean).join(' ')
  return (
    <svg
      className={classes || undefined}
      viewBox="0 0 16 16"
      width={props.size ?? 12}
      height={props.size ?? 12}
      aria-hidden="true"
      focusable="false"
    >
      {props.title ? <title>{props.title}</title> : null}
      {props.kind === 'question' ? (
        <>
          <circle cx="8" cy="8" r="6.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M6.3 6.2a1.8 1.8 0 1 1 2.4 1.7c-.5.2-.7.6-.7 1.1v.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <circle cx="8" cy="11.4" r="0.85" fill="currentColor" />
        </>
      ) : (
        <path
          d="M13.7 5.3a3.4 3.4 0 0 1-4.5 3.2l-4.5 4.5a1.7 1.7 0 0 1-2.4-2.4l4.5-4.5a3.4 3.4 0 0 1 4.2-4.2L8.9 4.6l2.5 2.5 2.3-2.3z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  )
}

