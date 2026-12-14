import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ApprovalContent, type ApprovalViewModel } from './ApprovalContent'
import { ApprovalDialog, ModalFrame } from './ApprovalDialog'
import { approvalFloatContainer, collapseApprovalFloat, setApprovalFloatPending, useApprovalFloatCollapsed } from './float'

/**
 * 单队列、单操作面宿主：屏幕底部浮层卡片与详情弹窗互斥，业务决定仍由调用方校验。
 * 浮层覆盖所有页面与所有会话；「先放着」只折叠成底部横幅，不彻底丢弃这条申请。
 */
export function ApprovalHost({ source, views, detailId, onOpenDetail, onDecision, busyIds, errors, renderOutcome, disabled = false }: {
  /** 上报待审批条数的来源标识（SSH / Database 各一个），用于底部横幅的合计数 */
  source: string
  views: ApprovalViewModel[]
  detailId?: string
  onOpenDetail: (id?: string) => void
  onDecision: (id: string, decision: 'approve' | 'reject') => Promise<boolean>
  busyIds: ReadonlySet<string>
  errors: ReadonlyMap<string, string>
  renderOutcome?: (id: string) => ReactNode
  disabled?: boolean
}): JSX.Element {
  const currentDetailId = useRef(detailId)
  currentDetailId.current = detailId
  /**
   * 已决定但快照还没刷新的申请：立刻从浮层与详情里藏起来，避免刷新窗口里被再点一次。
   * 快照把它移出待审批后即从集合里剔除，同 key 的新申请不会被永久隐藏。
   */
  const [decided, setDecided] = useState<Set<string>>(new Set())
  const collapsed = useApprovalFloatCollapsed()

  useEffect(() => {
    setDecided((previous) => {
      if (!previous.size) return previous
      const next = new Set([...previous].filter((id) => views.find((view) => view.id === id)?.pending))
      return next.size === previous.size ? previous : next
    })
  }, [views])

  const pending = views.filter((view) => view.pending && !decided.has(view.id))
  const detail = views.find((view) => view.id === detailId)
  const floated = pending[0]

  // 上报与卸载清零拆成两个 effect：合并写会让每次条数变化都先清零再写入，把「总数 0→有值」的自动展开条件反复触发
  useEffect(() => {
    setApprovalFloatPending(source, pending.length)
  }, [source, pending.length])
  useEffect(() => () => setApprovalFloatPending(source, 0), [source])

  async function decide(id: string, decision: 'approve' | 'reject'): Promise<void> {
    if (!(await onDecision(id, decision))) return
    setDecided((previous) => new Set(previous).add(id))
    if (id === currentDetailId.current) onOpenDetail(undefined)
  }

  function content(view: ApprovalViewModel, expanded: boolean) {
    return {
      view,
      busy: disabled || busyIds.has(view.id),
      error: errors.get(view.id),
      onDecision: decide,
      onDefer: () => {
        collapseApprovalFloat()
        if (view.id === currentDetailId.current) onOpenDetail(undefined)
      },
      onExpand: expanded ? undefined : onOpenDetail,
      outcome: !view.pending ? renderOutcome?.(view.id) : undefined
    }
  }

  return <>
    {!collapsed && !detailId && floated && createPortal(
      <div className="approval-inline" key={floated.id}>
        <div className="approval-queue-caption">等你批准 {pending.length} 条</div>
        <ApprovalContent key={floated.id} {...content(floated, false)} />
      </div>, approvalFloatContainer()
    )}
    {detail && <ApprovalDialog key={detail.id} {...content(detail, true)} onClose={() => onOpenDetail(undefined)} />}
    {detailId && !detail && <ModalFrame title="这条申请已经不在了" onClose={() => onOpenDetail(undefined)}><p>它不在待处理列表里了，没法批准。请回到原来那个会话看看现在什么情况；系统不会自动重新提一次。</p></ModalFrame>}
  </>
}
