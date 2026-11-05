import { useCallback, useEffect, useRef } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'

/**
 * 画布上的指针拖动：节点卡片与气泡共用同一套状态机。
 * 坐标一律是画布坐标（已按 zoom 换算），父级只负责把手势落到自己的状态里。
 */
interface PointerDragSession {
  pointerId: number
  startX: number
  startY: number
  originX: number
  originY: number
  x: number
  y: number
  moved: boolean
}

export interface PointerDragOptions {
  /** 是否允许拖动；紧凑记录等只读卡片传 false */
  enabled?: boolean
  /** 画布缩放：指针位移要除以 zoom 才跟手 */
  zoom?: number
  /** 按下时的画布坐标；拿不到时退回 0,0 */
  origin: () => { x: number; y: number } | null
  /** 按下时是否接管手势：按钮、可滚动区、滚动条保留自己的手势 */
  canStart?: (event: ReactPointerEvent<HTMLElement>) => boolean
  /** 越过 3px 阈值后每次移动都回调 */
  onMove: (x: number, y: number) => void
  /** 松手、手势被打断、卡片在拖动中被卸载时按最终坐标回调 */
  onEnd: (x: number, y: number) => void
}

export interface PointerDragHandlers {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void
  /** 拖动结束后紧跟的 click 是否应被吞掉（只吞一次） */
  consumeMovedClick: () => boolean
}

/** 拖动开始前允许的抖动，超过才算拖动而不是点击 */
const DRAG_THRESHOLD = 3

export function usePointerDrag(options: PointerDragOptions): PointerDragHandlers {
  const dragRef = useRef<PointerDragSession | null>(null)
  /** 拖动结束后紧跟的 click 不再当作「选中」 */
  const movedRef = useRef(false)
  // 选项放进 ref：handlers 保持稳定，卡片 memo 不会因父级每次渲染就换一套回调
  const enabledRef = useRef(options.enabled !== false)
  enabledRef.current = options.enabled !== false
  const zoomRef = useRef(options.zoom ?? 1)
  zoomRef.current = options.zoom ?? 1
  const originRef = useRef(options.origin)
  originRef.current = options.origin
  const canStartRef = useRef(options.canStart)
  canStartRef.current = options.canStart
  const onMoveRef = useRef(options.onMove)
  onMoveRef.current = options.onMove
  const onEndRef = useRef(options.onEnd)
  onEndRef.current = options.onEnd

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    // 每次按下都清掉上次的抑制标记，按钮点击不能被过期标记吞掉
    movedRef.current = false
    if (!enabledRef.current || event.button !== 0) return
    if (canStartRef.current && !canStartRef.current(event)) return
    event.stopPropagation()
    // 这里不能 preventDefault：气泡正文要保留原生文本选择与光标定位。
    // 真正开始拖动（越过阈值）时再阻止默认行为并清掉已经产生的选区。
    event.currentTarget.setPointerCapture(event.pointerId)
    const start = originRef.current() ?? { x: 0, y: 0 }
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: start.x,
      originY: start.y,
      x: start.x,
      y: start.y,
      moved: false
    }
  }, [])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return
    if (!drag.moved) event.preventDefault()
    drag.moved = true
    movedRef.current = true
    // 拖动期间持续清选区：否则从正文按下再拖会顺手选中一大段文字
    const selection = window.getSelection()
    if (selection && selection.rangeCount > 0) selection.removeAllRanges()
    const scale = zoomRef.current || 1
    drag.x = drag.originX + dx / scale
    drag.y = drag.originY + dy / scale
    event.stopPropagation()
    onMoveRef.current(drag.x, drag.y)
  }, [])

  const onPointerUp = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // 浏览器已自行释放捕获，忽略
    }
    if (!drag.moved) return
    const scale = zoomRef.current || 1
    onEndRef.current(
      drag.originX + (event.clientX - drag.startX) / scale,
      drag.originY + (event.clientY - drag.startY) / scale
    )
  }, [])

  /** 手势被系统打断（窗口失焦等）：按最后已知坐标落位，父级据此结束拖动状态 */
  const onPointerCancel = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    if (drag.moved) onEndRef.current(drag.x, drag.y)
    movedRef.current = false
  }, [])

  // 卡片在拖动中被卸载（切图 / 节点被删 / 气泡被折叠）时 pointerup 不会送达：
  // 按最后坐标落位并让父级结束拖动态，避免拖动状态永久残留。
  useEffect(() => {
    return () => {
      const drag = dragRef.current
      if (!drag) return
      dragRef.current = null
      if (drag.moved) onEndRef.current(drag.x, drag.y)
    }
  }, [])

  const consumeMovedClick = useCallback((): boolean => {
    if (!movedRef.current) return false
    movedRef.current = false
    return true
  }, [])

  return { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, consumeMovedClick }
}
