import { createPortal } from 'react-dom'
import { approvalFloatContainer, expandApprovalFloat, useApprovalFloatCollapsed, useApprovalFloatPendingTotal } from './float'
import './approval.css'

/** 浮层折叠后的底部小横幅：提示还有几条待审批，点一下重新展开；App 根部挂一份即可 */
export function ApprovalFloatBanner(): JSX.Element | null {
  const collapsed = useApprovalFloatCollapsed()
  const total = useApprovalFloatPendingTotal()
  if (!collapsed || total <= 0) return null
  return createPortal(
    <button type="button" className="approval-float-banner" onClick={expandApprovalFloat}>
      还有 {total} 条待审批，点此展开
    </button>,
    approvalFloatContainer()
  )
}
