import { useEffect, useMemo, useState } from 'react'
import type { FlowNode, FlowNodeRun, SessionSummary } from '@shared/types'

/** 卡片内实时显示器的轮询间隔：比会话快照更快，又不会给主进程添太多负担 */
const LIVE_POLL_MS = 900

export interface NodeMonitor {
  term: SessionSummary
  tail: string
}

export interface NodeMonitors {
  /** 执行中（含等待确认）节点下仍在跑的终端，按节点分组、按序号排序 */
  liveTermsByNode: Map<string, SessionSummary[]>
  /** 渲染用的组合：终端 + 输出尾部预览 */
  monitorsByNode: Map<string, NodeMonitor[]>
}

/**
 * 收集执行中节点下的子终端并轮询它们的输出尾部。
 * 只问还在跑的会话，节点结束后自动停；预览失败不影响编排主流程。
 */
export function useNodeMonitors(params: {
  sessions: SessionSummary[]
  nodes: FlowNode[]
  nodeRuns: Record<string, FlowNodeRun>
}): NodeMonitors {
  const { sessions, nodes, nodeRuns } = params

  const liveTermsByNode = useMemo(() => {
    const byRun = new Map<string, SessionSummary[]>()
    for (const term of sessions) {
      if (term.role !== 'child' || !term.runId) continue
      if (term.runtime.phase === 'done' || term.runtime.phase === 'ended' || term.runtime.phase === 'error') continue
      const list = byRun.get(term.runId)
      if (list) list.push(term)
      else byRun.set(term.runId, [term])
    }

    const map = new Map<string, SessionSummary[]>()
    for (const node of nodes) {
      const run = nodeRuns[node.id]
      if (!run?.runId || (run.status !== 'running' && run.status !== 'awaiting_user')) continue
      const list = byRun.get(run.runId)
      if (list && list.length > 0) map.set(node.id, [...list].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)))
    }
    return map
  }, [sessions, nodes, nodeRuns])

  // 只把终端 id 列表作为轮询依赖：会话对象每轮都会换引用，用 id 串避免反复重启轮询
  const liveTermKey = useMemo(
    () => [...liveTermsByNode.values()].flat().map((term) => term.id).sort().join(','),
    [liveTermsByNode]
  )
  const [liveTails, setLiveTails] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!liveTermKey) {
      setLiveTails((prev) => (Object.keys(prev).length > 0 ? {} : prev))
      return
    }
    const ids = liveTermKey.split(',')
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const tick = async (): Promise<void> => {
      try {
        const tails = await window.clichilds.termPreview(ids)
        if (!alive) return
        setLiveTails((prev) => {
          const keys = Object.keys(tails)
          const changed =
            keys.length !== Object.keys(prev).length || keys.some((key) => prev[key] !== tails[key])
          return changed ? tails : prev
        })
      } catch {
        // 预览失败不影响编排主流程，下一轮再试
      }
      if (alive) timer = setTimeout(() => void tick(), LIVE_POLL_MS)
    }
    void tick()
    return () => {
      alive = false
      if (timer !== null) clearTimeout(timer)
    }
  }, [liveTermKey])

  const monitorsByNode = useMemo(() => {
    const map = new Map<string, NodeMonitor[]>()
    for (const [nodeId, terms] of liveTermsByNode) {
      map.set(
        nodeId,
        terms.map((term) => ({ term, tail: liveTails[term.id] ?? '' }))
      )
    }
    return map
  }, [liveTermsByNode, liveTails])

  return { liveTermsByNode, monitorsByNode }
}
