import { useSyncExternalStore } from 'react'

/**
 * 屏幕底部审批浮层的共享状态：SSH 与 Database 两个宿主共用一个容器与一份折叠态。
 * 「先放着」= 折叠成底部小横幅（不彻底消失），点横幅再展开；任何页面、任何会话都看得到。
 */
let collapsed = false
const counts = new Map<string, number>()
const listeners = new Set<() => void>()
let container: HTMLElement | null = null

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 浮层容器：懒创建并挂到 body，两个宿主各自把卡片 Portal 进来 */
export function approvalFloatContainer(): HTMLElement {
  if (!container) {
    container = document.createElement('div')
    container.className = 'approval-float'
    document.body.appendChild(container)
  }
  return container
}

/** 两个宿主合计的待审批条数 */
export function approvalFloatPendingTotal(): number {
  let total = 0
  for (const count of counts.values()) total += count
  return total
}

/** 各宿主上报自己的待审批条数；总数从 0 变有值时自动展开，免得新申请被横幅盖住 */
export function setApprovalFloatPending(source: string, count: number): void {
  const before = approvalFloatPendingTotal()
  if (count > 0) counts.set(source, count)
  else counts.delete(source)
  const after = approvalFloatPendingTotal()
  if (before === 0 && after > 0) collapsed = false
  emit()
}

/** 「先放着」：把浮层收成底部小横幅 */
export function collapseApprovalFloat(): void {
  if (collapsed) return
  collapsed = true
  emit()
}

/** 点横幅：重新展开浮层 */
export function expandApprovalFloat(): void {
  if (!collapsed) return
  collapsed = false
  emit()
}

/** 订阅折叠态 */
export function useApprovalFloatCollapsed(): boolean {
  return useSyncExternalStore(subscribe, () => collapsed)
}

/** 订阅合计待审批条数 */
export function useApprovalFloatPendingTotal(): number {
  return useSyncExternalStore(subscribe, approvalFloatPendingTotal)
}
