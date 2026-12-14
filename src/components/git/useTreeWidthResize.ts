import { useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import {
  GIT_TREE_WIDTH_MAX,
  GIT_TREE_WIDTH_MIN,
  persistGitTreeWidth,
  setGitTreeWidth,
  useGitTreeWidth
} from '../../gitTreeState'

/**
 * 左树栏宽度：拖动只改内存，pointerup 才落盘；按容器实际宽度钳制，保证右侧编辑区最小可用宽度。
 * 与变更面板同一份宽度记忆，冲突页与提交页之间切换时手感一致。
 */
export function useTreeWidthResize(): {
  containerRef: React.MutableRefObject<HTMLDivElement | null>
  width: number
  startResize: (event: ReactPointerEvent<HTMLDivElement>) => void
} {
  const treeWidth = useGitTreeWidth()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const detachRef = useRef<(() => void) | null>(null)
  const [actualWidth, setActualWidth] = useState(treeWidth)
  const [containerWidth, setContainerWidth] = useState(0)

  // 拖拽中切页卡 / 关面板时组件会被卸载，window 上的拖拽监听必须一并摘掉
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
  }, [])

  const clampedWidth = useMemo(() => {
    if (containerWidth <= 0) return treeWidth
    const maxAllowed = Math.max(GIT_TREE_WIDTH_MIN, containerWidth - 160)
    return Math.min(treeWidth, maxAllowed)
  }, [treeWidth, containerWidth])

  useEffect(() => {
    setActualWidth(clampedWidth)
  }, [clampedWidth])

  const startResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = actualWidth
    let currentWidth = startWidth

    const onPointerMove = (e: PointerEvent): void => {
      const delta = e.clientX - startX
      const containerW = containerRef.current?.clientWidth ?? 1000
      const maxAllowed = Math.max(GIT_TREE_WIDTH_MIN, Math.min(GIT_TREE_WIDTH_MAX, containerW - 160))
      const next = Math.round(Math.min(maxAllowed, Math.max(GIT_TREE_WIDTH_MIN, startWidth + delta)))
      currentWidth = next
      setActualWidth(next)
      setGitTreeWidth(next)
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
      persistGitTreeWidth(currentWidth)
    }

    document.body.classList.add('dock-resizing')
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', finishDrag)
    window.addEventListener('blur', finishDrag)
    detachRef.current = detach
  }

  return { containerRef, width: actualWidth, startResize }
}