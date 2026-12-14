import { useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react'

/**
 * 日志页横向分栏的宽度拖拽：拖动只改内存，pointerup 才落盘。
 * 展示值按容器实际宽度钳制，右侧始终预留 reserve 宽度，保证详情区可用。
 */
export function useSplitWidth(options: {
  initial: number
  min: number
  max: number
  /** 右侧内容至少保留的宽度 */
  reserve: number
  containerRef: RefObject<HTMLElement | null>
  onPersist: (width: number) => void
}): { width: number; startResize: (event: ReactPointerEvent<HTMLDivElement>) => void } {
  const { initial, min, max, reserve, containerRef, onPersist } = options
  const [width, setWidth] = useState(initial)
  const [containerWidth, setContainerWidth] = useState(0)
  const detachRef = useRef<(() => void) | null>(null)

  // 拖拽中切页卡 / 关面板时组件会被卸载，window 上的监听必须一并摘掉
  useEffect(
    () => () => {
      detachRef.current?.()
      detachRef.current = null
    },
    []
  )

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    setContainerWidth(el.clientWidth)
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width
      if (next !== undefined) setContainerWidth(next)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [containerRef])

  const maxAllowed =
    containerWidth > 0 ? Math.max(min, Math.min(max, containerWidth - reserve)) : max
  const shown = Math.min(Math.max(width, min), maxAllowed)

  const startResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = shown
    let currentWidth = startWidth

    const onPointerMove = (e: PointerEvent): void => {
      const containerW = containerRef.current?.clientWidth ?? 0
      const limit = containerW > 0 ? Math.max(min, Math.min(max, containerW - reserve)) : max
      const next = Math.round(Math.min(limit, Math.max(min, startWidth + e.clientX - startX)))
      currentWidth = next
      setWidth(next)
    }

    const detach = (): void => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', finishDrag)
      window.removeEventListener('blur', finishDrag)
      document.body.classList.remove('dock-resizing')
      detachRef.current = null
    }

    const finishDrag = (): void => {
      detach()
      onPersist(currentWidth)
    }

    document.body.classList.add('dock-resizing')
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', finishDrag)
    window.addEventListener('blur', finishDrag)
    detachRef.current = detach
  }

  return { width: shown, startResize }
}
