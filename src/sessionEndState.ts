import { useEffect, useState } from 'react'
import type { SessionSummary } from '@shared/types'

/** 记录每个会话用户已点击消除的 sessionEndedAt 时间戳 */
const dismissedEndMap = new Map<string, number>()
const subs = new Set<() => void>()

function notify(): void {
  for (const fn of subs) fn()
}

/**
 * 判断某个会话当前是否需要显示 SessionEnd 红点：
 * 只要收到了 SessionEnd（runtime.sessionEndedAt 存在）且用户未在此次结束后点击消除过，即为 true
 */
export function isSessionEndDot(s?: SessionSummary | null): boolean {
  if (!s?.runtime.sessionEndedAt) return false
  const dismissed = dismissedEndMap.get(s.id)
  return dismissed !== s.runtime.sessionEndedAt
}

/**
 * 用户点击会话时消除该会话的 SessionEnd 红点：
 * 记录当前的 sessionEndedAt，后续收到新事件被置空再重新收到新的 SessionEnd 时会再次点亮
 */
export function dismissSessionEnd(id: string, endedAt?: number): void {
  if (!id) return
  const current = endedAt ?? Date.now()
  if (dismissedEndMap.get(id) === current) return
  dismissedEndMap.set(id, current)
  notify()
}

/**
 * 会话关闭或移除时清理记录
 */
export function clearDismissedSessionEnd(id: string): void {
  if (dismissedEndMap.delete(id)) {
    notify()
  }
}

/**
 * 订阅消除变化，用于触发组件重新渲染
 */
export function useSessionEndTick(): number {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const update = (): void => setTick((v) => v + 1)
    subs.add(update)
    return () => {
      subs.delete(update)
    }
  }, [])
  return tick
}
