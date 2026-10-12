import type { ReactNode } from 'react'

/**
 * 加载蒙层：盖在所在容器上，给一个转圈 + 正在做什么的文案。
 * 原来这类等待只用「按钮置灰」表达，页面看着像卡住，所以统一改成蒙层。
 * full=true 时铺满整个窗口（整页加载），否则需要父容器是定位上下文（.loading-host）。
 */
export function LoadingOverlay(props: {
  text: string
  sub?: string
  full?: boolean
}): JSX.Element {
  return (
    <div className={`loading-mask${props.full ? ' full' : ''}`} role="status" aria-live="polite">
      <div className="loading-box">
        <span className="term-boot-spin" aria-hidden="true" />
        <span className="loading-text">{props.text}</span>
        {props.sub ? <span className="loading-sub">{props.sub}</span> : null}
      </div>
    </div>
  )
}

/** 需要盖蒙层的区域：自己是定位上下文，蒙层按它铺满 */
export function LoadingHost(props: { busy: boolean; text: string; sub?: string; children: ReactNode }): JSX.Element {
  return (
    <div className="loading-host">
      {props.children}
      {props.busy ? <LoadingOverlay text={props.text} sub={props.sub} /> : null}
    </div>
  )
}
