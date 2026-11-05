import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, RefObject } from 'react'
import type { BubbleRect } from './bubbleLayout'
import { shouldConsumeWheel, unionBounds, visibleCanvasRect } from './bubbleLayout'

/** 画布坐标下的平移量 */
interface PanPoint {
  x: number
  y: number
}

export interface CanvasViewportOptions {
  /** 有运行态且非加载中：此时才观察容器尺寸 */
  ready: boolean
  /** 图切换标识（flowId）：变化时按当前节点重新取景 */
  frameKey: string
  /** 当前推进的节点：开启跟随时随它移动 */
  currentNodeId?: string
  followCurrent: boolean
  /** 全图包围盒（节点 + 气泡 + 折叠入口）；适应视图用它 */
  getBounds: () => BubbleRect | null
  /** 单个节点的视觉矩形；取景与跟随用它 */
  getNodeRect: (id: string) => BubbleRect | null
  /** 该节点待确认的气泡矩形：取景时一并框进视口 */
  getPendingBubbles: (nodeId: string | null) => BubbleRect[]
  /** 空白处按下画布（用于取消节点选中） */
  onBlankPress?: () => void
}

export interface CanvasViewport {
  containerRef: RefObject<HTMLDivElement>
  pan: PanPoint
  zoom: number
  isPanning: boolean
  /** 当前时刻的真实可视区（画布坐标），用于判断新气泡是否落在屏幕外 */
  visibleRectNow: () => BubbleRect | null
  fitView: () => void
  /** 框住当前节点（或指定节点）与它待确认的气泡 */
  frameNode: (nodeId?: string | null) => void
  focusNode: (id: string) => void
  zoomBy: (delta: number) => void
  resetView: () => void
  panHandlers: {
    onMouseDown: (event: React.MouseEvent) => void
    onMouseMove: (event: React.MouseEvent) => void
    onMouseUp: () => void
    onMouseLeave: () => void
  }
}

/** 画布缩放范围：太小读不清，太大失去全局 */
const MIN_ZOOM = 0.4
const MAX_ZOOM = 2

/** 把包围盒装进画布容器时允许的缩放：保持在 40%–120%，太小/太大都不可读 */
function fitZoomOfBounds(rect: DOMRect, bounds: BubbleRect): number {
  const padding = 60
  const scaleX = (rect.width - padding * 2) / Math.max(bounds.w, 100)
  const scaleY = (rect.height - padding * 2) / Math.max(bounds.h, 100)
  return Math.min(1.2, Math.max(MIN_ZOOM, Number(Math.min(scaleX, scaleY).toFixed(2))))
}

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(value.toFixed(2))))
}

/**
 * 运行画布的视口：平移、缩放、适应视图与跟随取景。
 *
 * 气泡落点只认画布坐标，所以这里不再向布局层暴露「可视区快照」：
 * 一旦用屏幕视口参与气泡打分，平移 / 缩放后同一个气泡就会换锚点。
 * 视口只在两处使用：新到的待确认气泡落屏外时主动取景（见 FlowRunner），
 * 以及滚轮手势是否交给局部滚动区。
 *
 * 滚轮监听必须挂在容器的原生事件上并用 `{ passive: false }` 注册：
 * React 18 在根节点把 wheel 注册成 passive，`onWheel` 里的 `preventDefault()` 是空操作，
 * Ctrl+滚轮会同时触发浏览器缩放。滚动区的判据仍只有 `shouldConsumeWheel` 一份。
 */
export function useCanvasViewport(options: CanvasViewportOptions): CanvasViewport {
  const containerRef = useRef<HTMLDivElement>(null)
  const [pan, setPan] = useState<PanPoint>({ x: 20, y: 20 })
  const [zoom, setZoom] = useState(1)
  const [isPanning, setIsPanning] = useState(false)

  // 手势里要读到最新值，state 更新在下一帧才生效，统一用 ref 镜像
  const panRef = useRef(pan)
  panRef.current = pan
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const panStartRef = useRef<{ startX: number; startY: number; initPanX: number; initPanY: number } | null>(null)

  const currentIdRef = useRef(options.currentNodeId)
  currentIdRef.current = options.currentNodeId
  const getBoundsRef = useRef(options.getBounds)
  getBoundsRef.current = options.getBounds
  const getNodeRectRef = useRef(options.getNodeRect)
  getNodeRectRef.current = options.getNodeRect
  const getPendingBubblesRef = useRef(options.getPendingBubbles)
  getPendingBubblesRef.current = options.getPendingBubbles
  const onBlankPressRef = useRef(options.onBlankPress)
  onBlankPressRef.current = options.onBlankPress

  const fitView = useCallback((): void => {
    const rect = containerRef.current?.getBoundingClientRect()
    const bounds = getBoundsRef.current()
    if (!bounds || !rect || rect.width < 80 || rect.height < 80) return
    const fitZoom = fitZoomOfBounds(rect, bounds)
    const nextPan = {
      x: rect.width / 2 - (bounds.x + bounds.w / 2) * fitZoom,
      y: rect.height / 2 - (bounds.y + bounds.h / 2) * fitZoom
    }
    setZoom(fitZoom)
    setPan(nextPan)
  }, [])

  /**
   * 框住一个节点与它待确认的气泡：
   * confirm 气泡首屏可见，不用先去找「还有待确认」的那条记录。
   */
  const frameNode = useCallback(
    (nodeId?: string | null): void => {
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect || rect.width < 80 || rect.height < 80) return
      const id = nodeId === undefined ? currentIdRef.current : nodeId
      const layout = id ? getNodeRectRef.current(id) : null
      if (!layout) {
        fitView()
        return
      }
      const bounds = unionBounds([layout, ...getPendingBubblesRef.current(id ?? null)]) ?? layout
      const nextZoom = fitZoomOfBounds(rect, bounds)
      const nextPan = {
        x: rect.width / 2 - (bounds.x + bounds.w / 2) * nextZoom,
        y: rect.height / 2 - (bounds.y + bounds.h / 2) * nextZoom
      }
      setZoom(nextZoom)
      setPan(nextPan)
    },
    [fitView]
  )

  // 居中到某个节点：保持当前缩放，只调整平移
  const focusNode = useCallback(
    (id: string): void => {
      const layout = getNodeRectRef.current(id)
      const rect = containerRef.current?.getBoundingClientRect()
      if (!layout || !rect || rect.width < 80 || rect.height < 80) return
      const nextPan = {
        x: rect.width / 2 - (layout.x + layout.w / 2) * zoomRef.current,
        y: rect.height / 2 - (layout.y + layout.h / 2) * zoomRef.current
      }
      setPan(nextPan)
    },
    []
  )

  const zoomBy = useCallback(
    (delta: number): void => {
      const nextZoom = clampZoom(zoomRef.current + delta)
      if (nextZoom === zoomRef.current) return
      zoomRef.current = nextZoom
      setZoom(nextZoom)
    },
    []
  )

  const resetView = useCallback((): void => {
    const nextPan = { x: 20, y: 20 }
    panRef.current = nextPan
    zoomRef.current = 1
    setZoom(1)
    setPan(nextPan)
  }, [])

  const visibleRectNow = useCallback((): BubbleRect | null => {
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect || rect.width < 80 || rect.height < 80) return null
    return visibleCanvasRect(panRef.current, zoomRef.current, rect.width, rect.height)
  }, [])

  // Ctrl/⌘ + 滚轮缩放，普通滚轮平移；滚动区自己还能滚时把手势留给它
  // 画布容器在加载态不渲染，依赖 `ready` 重跑一次，等容器真正挂载后再注册原生监听
  useEffect(() => {
    if (!options.ready) return
    const el = containerRef.current
    if (!el) return
    const onWheel = (event: WheelEvent): void => {
      const target = event.target as HTMLElement | null
      const scrollRegion =
        target?.closest<HTMLElement>('.flow-run-node-monitors, .flow-run-node-chips') ?? null
      // 局部滚动区还能滚：交给浏览器做原生滚动，画布不动
      if (shouldConsumeWheel(event, scrollRegion)) return
      event.preventDefault()

      if (event.ctrlKey || event.metaKey) {
        const rect = containerRef.current?.getBoundingClientRect()
        if (!rect) return
        const nextZoom = clampZoom(zoomRef.current + (event.deltaY < 0 ? 0.1 : -0.1))
        if (nextZoom === zoomRef.current) return
        const mouseX = event.clientX - rect.left
        const mouseY = event.clientY - rect.top
        const ratio = nextZoom / zoomRef.current
        const nextPan = {
          x: mouseX - (mouseX - panRef.current.x) * ratio,
          y: mouseY - (mouseY - panRef.current.y) * ratio
        }
        zoomRef.current = nextZoom
        panRef.current = nextPan
        setZoom(nextZoom)
        setPan(nextPan)
        return
      }

      const nextPan = { x: panRef.current.x - event.deltaX, y: panRef.current.y - event.deltaY }
      panRef.current = nextPan
      setPan(nextPan)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [options.ready])

  // 切入 / 恢复一张新图时：放大到可读尺寸并居中当前节点
  const lastFollowedRef = useRef<string | null>(null)
  const { frameKey } = options
  useEffect(() => {
    if (!frameKey) return
    const raf = requestAnimationFrame(() => {
      frameNode()
      lastFollowedRef.current = currentIdRef.current ?? null
    })
    return () => cancelAnimationFrame(raf)
  }, [frameKey, frameNode])

  // 当前节点切换时自动跟随
  const { currentNodeId, followCurrent } = options
  useEffect(() => {
    if (!currentNodeId || !followCurrent) return
    if (lastFollowedRef.current === currentNodeId) return
    lastFollowedRef.current = currentNodeId
    focusNode(currentNodeId)
  }, [currentNodeId, followCurrent, focusNode])

  // 空白处拖拽平移；卡片、工具条与气泡上按下不接管，否则气泡里拖滚动条会带着画布跑
  const handleMouseDown = useCallback((event: ReactMouseEvent): void => {
    const target = event.target as HTMLElement
    if (
      target.closest('.flow-run-node') ||
      target.closest('.flow-canvas-toolbar') ||
      target.closest('.flow-bubble') ||
      target.closest('.flow-bubble-fold')
    ) {
      return
    }
    onBlankPressRef.current?.()
    setIsPanning(true)
    panStartRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      initPanX: panRef.current.x,
      initPanY: panRef.current.y
    }
  }, [])

  const handleMouseMove = useCallback((event: ReactMouseEvent): void => {
    const start = panStartRef.current
    if (!start) return
    const nextPan = {
      x: start.initPanX + (event.clientX - start.startX),
      y: start.initPanY + (event.clientY - start.startY)
    }
    panRef.current = nextPan
    setPan(nextPan)
  }, [])

  const handleMouseUp = useCallback((): void => {
    if (!panStartRef.current) return
    panStartRef.current = null
    setIsPanning(false)
  }, [])

  const panHandlers = useMemo(
    () => ({
      onMouseDown: handleMouseDown,
      onMouseMove: handleMouseMove,
      onMouseUp: handleMouseUp,
      onMouseLeave: handleMouseUp
    }),
    [handleMouseDown, handleMouseMove, handleMouseUp]
  )

  return {
    containerRef,
    pan,
    zoom,
    isPanning,
    visibleRectNow,
    fitView,
    frameNode,
    focusNode,
    zoomBy,
    resetView,
    panHandlers
  }
}
