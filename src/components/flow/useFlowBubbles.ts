import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
import type { FlowBubble, FlowRunState } from '@shared/types'

export interface FlowBubblesInput {
  bubbles: FlowBubble[] | undefined
  /** 图里还存在的节点：图外气泡（换了图 / 节点被删）不参与画布布局 */
  nodeIds: Set<string>
  archived: boolean
  /** 应答气泡要用的会话 id（恢复后用运行态里的新 id） */
  controlSessionId: string
  /** 应答成功后的新运行态 */
  applyRunState: (state: FlowRunState) => void
  onError: (message: string) => void
  /** 换图后旧的高度测量值不再适用 */
  resetKey: string
}

export interface FlowBubbles {
  bubblesByNode: Map<string, FlowBubble[]>
  /** 画布上真正有可见气泡的节点 */
  bubbleNodeIds: Set<string>
  hiddenHintIds: Set<string>
  hideStaleHint: (bubbleId: string) => void
  bubbleBusyId: string | null
  answerBubble: (bubble: FlowBubble, action: 'answer' | 'dismiss', optionId?: string) => Promise<void>
  /** 气泡实测高度：避让与堆叠都按它算，量到前先用估算值 */
  bubbleHeights: Record<string, number>
  bubbleHeightsRef: MutableRefObject<Record<string, number>>
  measureBubble: (bubbleId: string, height: number) => void
}

/**
 * 画布上的气泡集合：按节点分组、失效提示的本地收起、应答中的忙碌态与卡片实测高度。
 * 位置计算不在这里，交给 useCanvasDragLayout。
 */
export function useFlowBubbles(input: FlowBubblesInput): FlowBubbles {
  const { bubbles, nodeIds, archived, controlSessionId, applyRunState, onError, resetKey } = input

  // 组内固定按创建时间升序（pending 置顶只留给右栏记录，避免画布槽位跳位）
  const bubblesByNode = useMemo(() => {
    const map = new Map<string, FlowBubble[]>()
    for (const bubble of bubbles ?? []) {
      if (!nodeIds.has(bubble.nodeId)) continue
      const list = map.get(bubble.nodeId)
      if (list) list.push(bubble)
      else map.set(bubble.nodeId, [bubble])
    }
    for (const list of map.values()) list.sort((a, b) => a.createdAt - b.createdAt)
    return map
  }, [bubbles, nodeIds])

  const [hiddenHintIds, setHiddenHintIds] = useState<Set<string>>(new Set())
  const hideStaleHint = useCallback((bubbleId: string): void => {
    setHiddenHintIds((prev) => {
      const next = new Set(prev)
      next.add(bubbleId)
      return next
    })
  }, [])
  // 收起记录只对仍然存在的失效提示有效：气泡被裁剪后同步修剪，避免集合只增不减
  useEffect(() => {
    const alive = new Set(
      (bubbles ?? [])
        .filter((bubble) => bubble.kind === 'hint' && bubble.status === 'stale')
        .map((bubble) => bubble.id)
    )
    setHiddenHintIds((prev) => {
      const next = new Set([...prev].filter((id) => alive.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [bubbles])

  const bubbleNodeIds = useMemo(() => {
    const ids = new Set<string>()
    for (const [nodeId, list] of bubblesByNode) {
      const visible = list.some(
        (bubble) => !(bubble.kind === 'hint' && bubble.status === 'stale' && hiddenHintIds.has(bubble.id))
      )
      if (visible) ids.add(nodeId)
    }
    return ids
  }, [bubblesByNode, hiddenHintIds])

  const [bubbleBusyId, setBubbleBusyId] = useState<string | null>(null)
  const busyRef = useRef<string | null>(null)
  busyRef.current = bubbleBusyId
  const answerBubble = useCallback(
    async (bubble: FlowBubble, action: 'answer' | 'dismiss', optionId?: string): Promise<void> => {
      if (archived || busyRef.current) return
      setBubbleBusyId(bubble.id)
      busyRef.current = bubble.id
      try {
        const next = await window.clichilds.flowAnswerBubble({
          sessionId: controlSessionId,
          bubbleId: bubble.id,
          action,
          optionId
        })
        if (next) applyRunState(next)
      } catch (err) {
        onError(`处理气泡失败：${err instanceof Error ? err.message : String(err)}`)
      } finally {
        busyRef.current = null
        setBubbleBusyId(null)
      }
    },
    [archived, controlSessionId, applyRunState, onError]
  )

  const [bubbleHeights, setBubbleHeights] = useState<Record<string, number>>({})
  const bubbleHeightsRef = useRef(bubbleHeights)
  bubbleHeightsRef.current = bubbleHeights
  const measureBubble = useCallback((bubbleId: string, height: number): void => {
    const rounded = Math.round(height)
    if (!rounded || bubbleHeightsRef.current[bubbleId] === rounded) return
    const next = { ...bubbleHeightsRef.current, [bubbleId]: rounded }
    bubbleHeightsRef.current = next
    setBubbleHeights(next)
  }, [])

  // 换图后旧的高度测量值不再适用；首帧交给卡片的 ResizeObserver 自己报
  const firstResetRef = useRef(true)
  useEffect(() => {
    if (firstResetRef.current) {
      firstResetRef.current = false
      return
    }
    bubbleHeightsRef.current = {}
    setBubbleHeights({})
  }, [resetKey])

  return {
    bubblesByNode,
    bubbleNodeIds,
    hiddenHintIds,
    hideStaleHint,
    bubbleBusyId,
    answerBubble,
    bubbleHeights,
    bubbleHeightsRef,
    measureBubble
  }
}
