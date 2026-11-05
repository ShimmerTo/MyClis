import { useEffect, useRef } from 'react'
import type { FlowBubble } from '@shared/types'
import { usePointerDrag } from './usePointerDrag'
import {
  BUBBLE_KIND_LABELS,
  BUBBLE_STALE_REASONS,
  bubbleStatusLabel,
  plainBubbleSummary
} from './bubbleMeta'

export interface BubbleCardProps {
  bubble: FlowBubble
  archived: boolean
  /** 该节点的超时计时正被气泡顺延 */
  holdActive: boolean
  busy: boolean
  /** 是否属于本轮 / 最后一轮：最早的那批气泡才淡出 */
  latestRound?: boolean
  /** 画布上当前选中的气泡 */
  selected?: boolean
  /** 侧栏记录里的紧凑样式 */
  compact?: boolean
  /** 画布上的气泡可拖动（侧栏的紧凑记录不拖） */
  draggable?: boolean
  /** 画布缩放：指针位移要除以 zoom 才跟手 */
  zoom?: number
  /** 当前画布绝对坐标：按下时作为拖动起点，拖动不受组内自动避让变化影响 */
  position?: { x: number; y: number }
  onDrag?: (x: number, y: number) => void
  onDragEnd?: (x: number, y: number) => void
  /** 卡片真实高度回传：气泡避让节点要按实测高度摆位 */
  onMeasure?: (bubbleId: string, height: number) => void
  onAnswer: (bubble: FlowBubble, action: 'answer' | 'dismiss', optionId?: string) => void
  onSelect: (nodeId: string) => void
  /** 点击气泡本体：右栏打开气泡属性栏（与选中节点同时发生） */
  onSelectBubble?: (bubbleId: string) => void
  /** stale 提示气泡可本地收起 */
  onHide?: (bubbleId: string) => void
}

/** 一个编排气泡：待确认可选项/驳回，提示可「知道了」；失效后置灰并说明原因 */
export function BubbleCard({
  bubble,
  archived,
  holdActive,
  busy,
  latestRound,
  selected,
  compact,
  draggable,
  zoom = 1,
  position,
  onDrag,
  onDragEnd,
  onMeasure,
  onAnswer,
  onSelect,
  onSelectBubble,
  onHide
}: BubbleCardProps): JSX.Element {
  const pending = bubble.status === 'pending'
  const canAct = pending && !archived
  const stale = bubble.status === 'stale'
  /** 徽标：待应答显示类型，已处理显示状态；hint 只表达「提示/已知悉」 */
  const badge = pending ? BUBBLE_KIND_LABELS[bubble.kind] : bubbleStatusLabel(bubble)
  const summary = plainBubbleSummary(bubble.text)

  const cardRef = useRef<HTMLDivElement>(null)

  /** 选中气泡：卡片任意非按钮区域都能点；只有选区落在本卡片内才认为用户在做文本选择 */
  const selectBubble = (): void => {
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed && cardRef.current?.contains(selection.anchorNode)) return
    onSelect(bubble.nodeId)
    onSelectBubble?.(bubble.id)
  }

  const measureRef = useRef(onMeasure)
  measureRef.current = onMeasure

  // 卡片高度随正文与按钮行变化：把实测高度报给画布，避让与连线才准
  useEffect(() => {
    const el = cardRef.current
    if (!el || !measureRef.current) return
    const report = (): void => measureRef.current?.(bubble.id, el.offsetHeight)
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [bubble.id])

  const drag = usePointerDrag({
    enabled: Boolean(draggable),
    zoom,
    origin: () => position ?? { x: 0, y: 0 },
    canStart: (event) => {
      const target = event.target as HTMLElement
      if (target.closest('button, input, textarea, select, a')) return false
      // 摘要区不可选，整张卡片都是拖动抓手；复制全文统一在右栏属性栏里做
      return true
    },
    onMove: (x, y) => onDrag?.(x, y),
    onEnd: (x, y) => onDragEnd?.(x, y)
  })

  /**
   * 气泡正文的滚轮由画布容器的原生监听统一判断（见 useCanvasViewport）：
   * 三层滚动区（正文 / 显示器 / 产出文档）共用同一份 shouldConsumeWheel 判据，
   * 这里不再各自 stopPropagation，避免出现第二套判据。
   */
  return (
    <div
      ref={cardRef}
      className={`flow-bubble is-${bubble.kind} is-${bubble.status}${latestRound ? ' is-latest-round' : ''}${selected ? ' is-selected' : ''}${compact ? ' is-compact' : ''}${draggable ? ' is-draggable' : ''}`}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
      onClickCapture={(e) => {
        if (!drag.consumeMovedClick()) return
        e.stopPropagation()
        e.preventDefault()
      }}
      onClick={(e) => {
        // 卡片本体也是选中入口：按钮、链接与文本选区不触发，避免点选项时顺带切右栏
        e.stopPropagation()
        if ((e.target as HTMLElement).closest('button, input, textarea, select, a')) return
        selectBubble()
      }}
    >
      <div className="flow-bubble-head">
        {draggable && (
          <span className="flow-bubble-grip" aria-hidden="true" title="按住气泡拖动">
            ⠿
          </span>
        )}
        <span className={`flow-bubble-kind is-${bubble.kind} is-${bubble.status}`}>{badge}</span>
        <span
          className="flow-bubble-profile"
          title={`发起 CLI：${bubble.profileLabel}${bubble.origin === 'main' ? '（主终端）' : '（节点子终端）'}`}
        >
          {bubble.profileLabel}
        </span>
        {bubble.attempt ? <span className="flow-bubble-round">第 {bubble.attempt} 轮</span> : null}
        {stale && bubble.kind === 'hint' && onHide && (
          <button
            type="button"
            className="flow-bubble-close"
            title="收起这条提示"
            onClick={() => onHide(bubble.id)}
          >
            ×
          </button>
        )}
      </div>

      <div
        className="flow-bubble-summary"
        role="button"
        tabIndex={0}
        title="点击查看详情"
        onKeyDown={(e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return
          e.preventDefault()
          selectBubble()
        }}
      >
        {summary || '点击查看详情'}
      </div>

      {bubble.kind === 'confirm' && pending && (
        <div className="flow-bubble-options">
          {(bubble.options ?? []).map((option) => (
            <button
              key={option.id}
              type="button"
              className="flow-bubble-option"
              disabled={!canAct || busy}
              title={canAct ? `选择「${option.label}」` : '历史记录只读，不能应答'}
              onClick={() => onAnswer(bubble, 'answer', option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}

      {bubble.kind === 'confirm' && pending && (
        <div className="flow-bubble-actions">
          <span className="flow-bubble-wait">
            {archived
              ? '历史记录只读'
              : holdActive
                ? '等待确认 · 该节点超时计时已暂停（最长 30 分钟）'
                : '等待确认 · 顺延额度已用尽，超时计时继续'}
          </span>
          {canAct && (
            <button
              type="button"
              className="flow-bubble-dismiss"
              disabled={busy}
              onClick={() => onAnswer(bubble, 'dismiss')}
            >
              驳回
            </button>
          )}
        </div>
      )}

      {bubble.kind === 'hint' && pending && canAct && (
        <div className="flow-bubble-actions">
          <button type="button" className="flow-bubble-dismiss" disabled={busy} onClick={() => onAnswer(bubble, 'dismiss')}>
            知道了
          </button>
        </div>
      )}

      {bubble.status === 'answered' && (
        <div className="flow-bubble-result">
          {bubble.kind === 'hint'
            ? '已知悉'
            : `已选择：${bubble.answerLabel ?? bubble.answerOptionId ?? '—'}${bubble.notifiedAt ? ' · 已回灌给 CLI' : ''}`}
        </div>
      )}
      {bubble.status === 'dismissed' && (
        <div className="flow-bubble-result">{bubble.kind === 'hint' ? '已知悉' : '已驳回'}</div>
      )}
      {/* hint 只是输出结果告知：失效后靠淡色背景表达即可，不再叠「已失效」文案 */}
      {stale && bubble.kind !== 'hint' && (
        <div className="flow-bubble-stale">
          已失效：{BUBBLE_STALE_REASONS[bubble.staleReason ?? 'unknown'] ?? bubble.staleReason ?? '原因不明'}
        </div>
      )}
    </div>
  )
}
