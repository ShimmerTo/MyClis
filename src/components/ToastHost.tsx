import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'

export type ToastKind = 'info' | 'ok' | 'fail'

type Listener = (message: string, kind: ToastKind) => void

const listeners = new Set<Listener>()
let seq = 0

const SHOW_MS = 2200

function emit(message: string, kind: ToastKind): void {
  for (const listener of listeners) listener(message, kind)
}

/**
 * 应用级轻提示。terminalPool 不是 React 组件，对话详情又会从启动页打开，
 * 所以提示不能挂在工作台里，必须由一个常驻宿主统一承载。
 */
export function toast(message: string): void {
  emit(message, 'info')
}

/** 成功提示：只有操作确实完成时才用，颜色与勾选图标帮助快速确认 */
export function toastOk(message: string): void {
  emit(message, 'ok')
}

/** 失败提示：catch 与校验拒绝都走这里，禁止只写 console 不反馈 */
export function toastFail(message: string): void {
  emit(message, 'fail')
}

/** 挂在 App 上的提示宿主（工作台分支与普通页面分支都要挂） */
export function ToastHost(): JSX.Element | null {
  const [item, setItem] = useState<{ id: number; text: string; kind: ToastKind } | null>(null)

  useEffect(() => {
    let timer = 0
    const listener: Listener = (message, kind) => {
      seq += 1
      setItem({ id: seq, text: message, kind })
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setItem(null), SHOW_MS)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      window.clearTimeout(timer)
    }
  }, [])

  if (!item) return null
  return createPortal(
    <div className="app-toast-host" role="status" key={item.id}>
      <div className={`app-toast app-toast--${item.kind}`}>
        <span className="app-toast-icon" aria-hidden="true" />
        <span className="app-toast-text">{item.text}</span>
      </div>
    </div>,
    document.body
  )
}
