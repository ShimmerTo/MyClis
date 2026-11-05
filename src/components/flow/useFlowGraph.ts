import { useCallback, useMemo, useRef, useState } from 'react'
import type { FlowBranch, FlowConfig, FlowEdge, FlowNode, FlowNodeKind } from '@shared/types'
import {
  branchEdgeCounts,
  DEFAULT_JUDGE_MAX_RUNS,
  defaultOutputFile,
  hasFixedOutput,
  nextsMap,
  predsMap,
  upstreamIds,
  validateFlow
} from '@shared/flow'

/** 生成画布内唯一的随机短 ID */
export function generateFlowId(prefix = 'node'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

/** 创建一份合法的最小初始编排：开始 -> CLI -> 结束 */
export function createDefaultFlow(name = '新编排', cliProfileId = ''): FlowConfig {
  const startId = generateFlowId('start')
  const cliId = generateFlowId('cli')
  const endId = generateFlowId('end')
  const targetId = generateFlowId('tgt')
  const cliTitle = 'CLI 执行'

  const nodes: FlowNode[] = [
    {
      id: startId,
      kind: 'start',
      title: '开始',
      x: 64,
      y: 120
    },
    {
      id: cliId,
      kind: 'cli',
      title: cliTitle,
      x: 384,
      y: 120,
      cli: {
        targets: [
          {
            id: targetId,
            profileId: cliProfileId,
            prompt: '请根据任务要求完成代码检查或开发。',
            outputFile: defaultOutputFile(cliTitle, targetId)
          }
        ],
        readOnly: false
      }
    },
    {
      id: endId,
      kind: 'end',
      title: '结束',
      x: 704,
      y: 120
    }
  ]

  const edges: FlowEdge[] = [
    {
      id: generateFlowId('edge'),
      from: startId,
      to: cliId,
      rank: 1
    },
    {
      id: generateFlowId('edge'),
      from: cliId,
      to: endId,
      rank: 1
    }
  ]

  return {
    id: generateFlowId('flow'),
    name,
    nodes,
    edges,
    updatedAt: Date.now()
  }
}

/** 节点卡片的高度量级，用于判断两张卡片是否压在同一行 */
const NODE_ROW_HEIGHT = 112
/** 横向并排时两节点之间的间距：留出判断回边的绕行空隙，避免线从卡片底下穿过 */
const NODE_GAP_X = 320

interface UseFlowGraphOptions {
  /** 当前正在编辑的编排（受控：唯一数据源在 FlowPage 的草稿态里） */
  flow: FlowConfig
  /** 修改编排；受控方负责补 updatedAt */
  setFlow: (updater: FlowConfig | ((prev: FlowConfig) => FlowConfig)) => void
  availableCliIds?: string[]
}

/**
 * 编排画布的状态与操作集合。
 * 图的正文由调用方持有（受控），这里只负责选中态与结构操作，
 * 这样切换 / 新建编排时画布不会停留在旧图上。
 */
export function useFlowGraph({ flow, setFlow, availableCliIds }: UseFlowGraphOptions) {
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null)
  /** 同步读取最新图的引用：addEdge 的去重检查必须对着最后一次提交的数据 */
  const flowRef = useRef(flow)
  flowRef.current = flow

  // 校验当前图
  const errors = useMemo(() => {
    return validateFlow(flow, { cliIds: availableCliIds })
  }, [flow, availableCliIds])

  // 出错节点的高亮标记
  const errorNodeIds = useMemo(() => {
    const set = new Set<string>()
    const preds = predsMap(flow.nodes, flow.edges)
    const nexts = nextsMap(flow.nodes, flow.edges)

    for (const node of flow.nodes) {
      if (node.kind === 'cli') {
        const targets = node.cli?.targets ?? []
        if (targets.length === 0) set.add(node.id)
        const seen = new Set<string>()
        for (const t of targets) {
          // 正文与引用至少一项，与 validateFlow 保持一致；允许正文留空、只引用提示词
          if (!t.profileId?.trim() || (!t.prompt?.trim() && !t.promptRefs?.length) || seen.has(t.profileId)) {
            set.add(node.id)
          }
          seen.add(t.profileId)
          if (availableCliIds && t.profileId && !availableCliIds.includes(t.profileId)) set.add(node.id)
        }
        const upstream = upstreamIds(flow, node.id)
        for (const ref of node.cli?.references ?? []) {
          const refNode = flow.nodes.find((n) => n.id === ref.nodeId)
          const refTarget = (refNode?.cli?.targets ?? []).find((t) => t.id === ref.targetId)
          if (
            !refNode ||
            refNode.kind !== 'cli' ||
            !upstream.has(ref.nodeId) ||
            !refTarget ||
            !hasFixedOutput(refTarget)
          ) {
            set.add(node.id)
          }
        }
      } else if (node.kind === 'judge') {
        const judge = node.judge
        // 与 validateFlow 的判断节点判据一致：正文与引用至少一项
        if (!judge?.profileId?.trim() || (!judge.prompt?.trim() && !judge.promptRefs?.length)) set.add(node.id)
        if (availableCliIds && judge?.profileId && !availableCliIds.includes(judge.profileId)) set.add(node.id)
        const counts = branchEdgeCounts(flow.edges, node.id)
        if (counts.pass !== 1 || counts.fail !== 1 || counts.untagged > 0) set.add(node.id)
        const upstream = upstreamIds(flow, node.id)
        for (const ref of judge?.references ?? []) {
          const refNode = flow.nodes.find((n) => n.id === ref.nodeId)
          const refTarget = (refNode?.cli?.targets ?? []).find((t) => t.id === ref.targetId)
          if (
            !refNode ||
            refNode.kind !== 'cli' ||
            !upstream.has(ref.nodeId) ||
            !refTarget ||
            !hasFixedOutput(refTarget)
          ) {
            set.add(node.id)
          }
        }
      } else if (node.kind === 'confirm') {
        if (!node.confirm?.question?.trim()) set.add(node.id)
      } else if (node.kind === 'summary') {
        if (!node.summary?.prompt?.trim()) set.add(node.id)
      }

      // 入边出边检查
      if (node.kind !== 'start' && (preds.get(node.id) ?? []).length === 0) set.add(node.id)
      if (node.kind !== 'end' && (nexts.get(node.id) ?? []).length === 0) set.add(node.id)
    }

    return set
  }, [flow, availableCliIds])

  const selectNode = useCallback((id: string | null) => {
    setSelectedNodeId(id)
    if (id !== null) setSelectedEdgeId(null)
  }, [])

  const selectEdge = useCallback((id: string | null) => {
    setSelectedEdgeId(id)
    if (id !== null) setSelectedNodeId(null)
  }, [])

  /** 更新节点属性 */
  const updateNode = useCallback(
    (id: string, patch: Partial<FlowNode>) => {
      setFlow((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n))
      }))
    },
    [setFlow]
  )

  /** 拖动中的节点坐标：不做网格吸附，保证指针跟手 */
  const dragNode = useCallback(
    (id: string, x: number, y: number) => {
      setFlow((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === id ? { ...n, x, y } : n))
      }))
    },
    [setFlow]
  )

  /** 拖动结束：吸附到 16px 网格，并保住左上边界 */
  const settleNode = useCallback(
    (id: string, rawX: number, rawY: number) => {
      const x = Math.max(16, Math.round(rawX / 16) * 16)
      const y = Math.max(16, Math.round(rawY / 16) * 16)
      setFlow((prev) => {
        const node = prev.nodes.find((n) => n.id === id)
        // 拖动后仍落回原格：不生成新对象，避免白白把编排标脏
        if (node && node.x === x && node.y === y) return prev
        return { ...prev, nodes: prev.nodes.map((n) => (n.id === id ? { ...n, x, y } : n)) }
      })
    },
    [setFlow]
  )

  /**
   * 添加节点：插入到「当前选中节点」之后（没选中就插在结束节点之前），
   * 锚点原来的出边改挂到新节点上，新节点一出现就落在链路里，
   * 不会再立刻触发「没有前驱 / 没有后继」的校验错误。
   * 插入位置右侧的卡片同时右移一格，避免两张卡片叠在一起。
   * 从某个节点的输出端口添加时用 anchorId 指定锚点；锚点也是 CLI 节点时自动引用它已命名产出文档的目标。
   */
  const addNode = useCallback(
    (kind: FlowNodeKind, opts?: { pos?: { x: number; y: number }; anchorId?: string; branch?: FlowBranch }) => {
      if (kind === 'start' || kind === 'end') return null

      const id = generateFlowId(kind)
      const title =
        kind === 'cli' ? 'CLI 执行' : kind === 'judge' ? '判断' : kind === 'confirm' ? '用户确认' : '总结'
      const targetId = generateFlowId('tgt')
      const anchor = pickInsertAnchor(flow, selectedNodeId, opts?.anchorId)
      const pos = opts?.pos

      let x = 320
      let y = 160
      if (pos) {
        x = pos.x
        y = pos.y
      } else if (anchor) {
        x = anchor.x + NODE_GAP_X
        y = anchor.y
      } else {
        const xs = flow.nodes.filter((n) => n.kind !== 'end').map((n) => n.x)
        x = (xs.length > 0 ? Math.max(...xs) : 240) + NODE_GAP_X
        y = 160
      }

      // 紧跟在 CLI 节点后面新增时默认引用它填了产出文档名的目标；
      // 判断节点也要读前序产出，因此同样自动带上
      const autoRefs =
        (kind === 'cli' || kind === 'judge') && anchor?.kind === 'cli'
          ? (anchor.cli?.targets ?? [])
              .filter(hasFixedOutput)
              .map((target) => ({ nodeId: anchor.id, targetId: target.id }))
          : []

      const newNode: FlowNode = {
        id,
        kind,
        title,
        x: Math.max(16, Math.round(x / 16) * 16),
        y: Math.max(16, Math.round(y / 16) * 16),
        cli:
          kind === 'cli'
            ? {
                targets: [
                  {
                    id: targetId,
                    profileId: availableCliIds?.[0] || '',
                    prompt: '请完成代码检查。',
                    outputFile: defaultOutputFile(title, targetId)
                  }
                ],
                readOnly: false,
                ...(autoRefs.length > 0 ? { references: autoRefs } : {})
              }
            : undefined,
        judge:
          kind === 'judge'
            ? {
                profileId: availableCliIds?.[0] || '',
                prompt: '请检查前序产出是否满足任务要求，并给出通过或不通过结论。',
                maxRuns: DEFAULT_JUDGE_MAX_RUNS,
                ...(autoRefs.length > 0 ? { references: autoRefs } : {})
              }
            : undefined,
        confirm: kind === 'confirm' ? { question: '请检查当前步骤产出，确认是否继续。' } : undefined,
        summary: kind === 'summary' ? { prompt: '请总结前期子任务产出并归档防错规则。' } : undefined
      }

      setFlow((prev) => {
        const liveAnchor = anchor ? prev.nodes.find((n) => n.id === anchor.id) : undefined
        const endId = prev.nodes.find((n) => n.kind === 'end')?.id
        // 给新节点腾位置：与它同一行、且在它右侧的卡片整体右移一个卡位
        const placedNodes = prev.nodes.map((n) =>
          n.x >= newNode.x && Math.abs(n.y - newNode.y) < NODE_ROW_HEIGHT ? { ...n, x: n.x + NODE_GAP_X } : n
        )
        if (!liveAnchor) return { ...prev, nodes: [...placedNodes, newNode] }

        const outEdges = prev.edges
          .filter((e) => e.from === liveAnchor.id)
          .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))

        if (liveAnchor.kind === 'judge') {
          // 从判断节点的某个分支插入：只接管该分支原有的下游，另一条分支保持原样。
          // 没显式给分支时固定走「通过」，不再根据已有出口数量静默抢 fail 分支。
          const branch = opts?.branch ?? 'pass'
          const adopted = outEdges.filter((e) => e.branch === branch)
          const adoptedIds = new Set(adopted.map((e) => e.id))
          const restEdges = prev.edges.filter((e) => !adoptedIds.has(e.id))
          const headEdge: FlowEdge = {
            id: generateFlowId('edge'),
            from: liveAnchor.id,
            to: id,
            rank: branch === 'pass' ? 1 : 2,
            branch
          }
          // 新节点是判断时，接管的出边沿用同一分支；普通节点则不带分支标记
          const tailEdges: FlowEdge[] = adopted.map((e) => ({
            id: e.id,
            from: id,
            to: e.to,
            rank: 1,
            ...(kind === 'judge' ? { branch } : {})
          }))
          const extraEdges: FlowEdge[] = []
          if (kind === 'judge') {
            const opposite: FlowBranch = branch === 'pass' ? 'fail' : 'pass'
            const tailTargets = new Set(tailEdges.map((e) => e.to))
            // 另一条分支优先沿用原判断节点的对应出口，保证新判断立刻就有两条合法出边；
            // 该出口不存在时退到结束节点，再不行让 fail 指回锚点形成回环
            let extraTarget = outEdges.find((e) => e.branch === opposite)?.to
            if (!extraTarget || tailTargets.has(extraTarget)) {
              if (endId && !tailTargets.has(endId)) extraTarget = endId
              else if (opposite === 'fail') extraTarget = liveAnchor.id
              else extraTarget = undefined
            }
            if (extraTarget && extraTarget !== id && !tailTargets.has(extraTarget)) {
              extraEdges.push({
                id: generateFlowId('edge'),
                from: id,
                to: extraTarget,
                rank: opposite === 'fail' ? 2 : 1,
                branch: opposite
              })
            }
            // 拖出的这一支原本没有下游：给它补一条出口（结束节点 / 回退锚点），别留半成品判断
            if (adopted.length === 0) {
              const usedTargets = new Set(extraEdges.map((e) => e.to))
              const branchTarget =
                endId && !usedTargets.has(endId) ? endId : branch === 'fail' ? liveAnchor.id : undefined
              if (branchTarget && branchTarget !== id && !usedTargets.has(branchTarget)) {
                tailEdges.push({
                  id: generateFlowId('edge'),
                  from: id,
                  to: branchTarget,
                  rank: branch === 'pass' ? 1 : 2,
                  branch
                })
              }
            }
          }
          return {
            ...prev,
            nodes: [...placedNodes, newNode],
            edges: [...restEdges, headEdge, ...tailEdges, ...extraEdges]
          }
        }

        if (kind === 'judge') {
          // 普通节点后插入判断：接管 rank 最靠前的出边作为「通过」分支，其余分支留在原节点；
          // 「不通过」默认去结束节点（或回退到锚点形成测试-修复回环），避免插入后立刻缺一条出口
          const adopted = outEdges[0]
          const restEdges = prev.edges.filter((e) => e.id !== adopted?.id)
          const headEdge: FlowEdge = {
            id: generateFlowId('edge'),
            from: liveAnchor.id,
            to: id,
            rank: adopted?.rank ?? 1
          }
          const edges: FlowEdge[] = [...restEdges, headEdge]
          const passTarget = adopted?.to ?? endId
          if (passTarget && passTarget !== id && passTarget !== liveAnchor.id) {
            edges.push({ id: generateFlowId('edge'), from: id, to: passTarget, rank: 1, branch: 'pass' })
          }
          const failTarget =
            passTarget && passTarget !== endId
              ? endId
              : liveAnchor.kind !== 'start'
                ? liveAnchor.id
                : undefined
          if (failTarget && failTarget !== id && failTarget !== passTarget) {
            edges.push({ id: generateFlowId('edge'), from: id, to: failTarget, rank: 2, branch: 'fail' })
          }
          return { ...prev, nodes: [...placedNodes, newNode], edges }
        }

        const restEdges = prev.edges.filter((e) => e.from !== liveAnchor.id)
        const headEdge: FlowEdge = { id: generateFlowId('edge'), from: liveAnchor.id, to: id, rank: 1 }
        // 原有下游平移到新节点之后，rank 原样保留（同一出发节点内仍然唯一）
        const tailEdges: FlowEdge[] = outEdges.map((e) => ({ ...e, from: id }))

        return { ...prev, nodes: [...placedNodes, newNode], edges: [...restEdges, headEdge, ...tailEdges] }
      })
      setSelectedNodeId(id)
      setSelectedEdgeId(null)
      return id
    },
    [flow, selectedNodeId, availableCliIds, setFlow]
  )

  /** 删除节点（start / end 不可删） */
  const deleteNode = useCallback(
    (id: string) => {
      const target = flow.nodes.find((n) => n.id === id)
      if (!target || target.kind === 'start' || target.kind === 'end') return

      setFlow((prev) => {
        const nextNodes = prev.nodes
          .filter((n) => n.id !== id)
          // 被删节点的引用一并清掉，否则整张图会因悬空引用无法保存
          .map((n) => {
            if (n.kind === 'cli' && n.cli && (n.cli.references ?? []).some((ref) => ref.nodeId === id)) {
              return { ...n, cli: { ...n.cli, references: (n.cli.references ?? []).filter((ref) => ref.nodeId !== id) } }
            }
            if (n.kind === 'judge' && n.judge && (n.judge.references ?? []).some((ref) => ref.nodeId === id)) {
              return { ...n, judge: { ...n.judge, references: (n.judge.references ?? []).filter((ref) => ref.nodeId !== id) } }
            }
            return n
          })
        // 过滤相关出入边
        const remainingEdges = prev.edges.filter((e) => e.from !== id && e.to !== id)
        // 重排受影响 from 节点的 rank：判断节点固定 pass=1 / fail=2
        const edgesByFrom = new Map<string, FlowEdge[]>()
        for (const e of remainingEdges) {
          const list = edgesByFrom.get(e.from) ?? []
          list.push(e)
          edgesByFrom.set(e.from, list)
        }
        const normalizedEdges: FlowEdge[] = []
        for (const [fromId, edgeList] of edgesByFrom.entries()) {
          const sorted = [...edgeList].sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))
          if (nextNodes.find((n) => n.id === fromId)?.kind === 'judge') {
            sorted.forEach((e) => normalizedEdges.push({ ...e, rank: e.branch === 'fail' ? 2 : 1 }))
          } else {
            sorted.forEach((e, idx) => normalizedEdges.push({ ...e, rank: idx + 1 }))
          }
        }
        return {
          ...prev,
          nodes: nextNodes,
          edges: normalizedEdges
        }
      })

      if (selectedNodeId === id) setSelectedNodeId(null)
    },
    [flow.nodes, selectedNodeId, setFlow]
  )

  /** 添加边；判断节点必须指定 pass / fail，且每个分支只允许一条 */
  const addEdge = useCallback(
    (from: string, to: string, branch?: FlowBranch) => {
      if (from === to) return false
      const live = flowRef.current
      const fromNode = live.nodes.find((n) => n.id === from)
      const toNode = live.nodes.find((n) => n.id === to)
      if (!fromNode || !toNode) return false
      if (fromNode.kind === 'end' || toNode.kind === 'start') return false

      // 同一 (from, to) 只允许一条边
      if (live.edges.some((e) => e.from === from && e.to === to)) return false

      let edgeBranch: FlowBranch | undefined
      if (fromNode.kind === 'judge') {
        const counts = branchEdgeCounts(live.edges, from)
        edgeBranch = branch ?? (counts.pass === 0 ? 'pass' : counts.fail === 0 ? 'fail' : undefined)
        if (!edgeBranch) return false
        if (live.edges.some((e) => e.from === from && e.branch === edgeBranch)) return false
      }

      const newEdge: FlowEdge = {
        id: generateFlowId('edge'),
        from,
        to,
        rank: 1,
        ...(edgeBranch ? { branch: edgeBranch } : {})
      }
      setFlow((prev) => {
        // 去重与分支唯一性必须在最新数据上再判一次：同一帧连续调用时闭包里的图可能已过期
        const prevFrom = prev.nodes.find((n) => n.id === from)
        if (!prevFrom || prevFrom.kind === 'end' || !prev.nodes.some((n) => n.id === to)) return prev
        if (prev.edges.some((e) => e.from === from && e.to === to)) return prev
        if (edgeBranch && prev.edges.some((e) => e.from === from && e.branch === edgeBranch)) return prev
        const fromEdges = prev.edges.filter((e) => e.from === from)
        const rank =
          prevFrom.kind === 'judge' ? (edgeBranch === 'fail' ? 2 : 1) : Math.max(0, ...fromEdges.map((e) => e.rank)) + 1
        return {
          ...prev,
          edges: [...prev.edges, { ...newEdge, rank }]
        }
      })
      return true
    },
    [setFlow]
  )

  /** 切换一条判断出边的分支：另一条同名分支自动互换，保证 pass / fail 各一条 */
  const updateEdgeBranch = useCallback(
    (edgeId: string, branch: FlowBranch) => {
      setFlow((prev) => {
        const edge = prev.edges.find((e) => e.id === edgeId)
        if (!edge) return prev
        if (prev.nodes.find((n) => n.id === edge.from)?.kind !== 'judge') return prev
        const occupied = prev.edges.find((e) => e.from === edge.from && e.id !== edgeId && e.branch === branch)
        return {
          ...prev,
          edges: prev.edges.map((e) => {
            if (e.id === edgeId) return { ...e, branch, rank: branch === 'pass' ? 1 : 2 }
            if (occupied && e.id === occupied.id) {
              return { ...e, branch: branch === 'pass' ? 'fail' : 'pass', rank: branch === 'pass' ? 2 : 1 }
            }
            if (e.from === edge.from) return { ...e, rank: e.branch === 'fail' ? 2 : 1 }
            return e
          })
        }
      })
    },
    [setFlow]
  )

  /** 删除边 */
  const deleteEdge = useCallback(
    (edgeId: string) => {
      const edge = flow.edges.find((e) => e.id === edgeId)
      if (!edge) return

      setFlow((prev) => {
        const remainingEdges = prev.edges.filter((e) => e.id !== edgeId)
        const judgeSource = prev.nodes.find((n) => n.id === edge.from)?.kind === 'judge'
        // 对该 from 节点剩余出边的 rank 归一：判断分支固定 pass=1 / fail=2
        const normalized = remainingEdges.map((e) => {
          if (e.from !== edge.from) return e
          if (judgeSource) return { ...e, rank: e.branch === 'fail' ? 2 : 1 }
          const fromEdges = remainingEdges
            .filter((item) => item.from === edge.from)
            .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))
          const idx = fromEdges.findIndex((item) => item.id === e.id)
          return { ...e, rank: idx + 1 }
        })
        return {
          ...prev,
          edges: normalized
        }
      })

      if (selectedEdgeId === edgeId) setSelectedEdgeId(null)
    },
    [flow.edges, selectedEdgeId, setFlow]
  )

  /** 调整同一出发节点下的后继先后顺序（改写 rank） */
  const reorderSuccessors = useCallback(
    (fromNodeId: string, edgeId: string, direction: 'up' | 'down') => {
      setFlow((prev) => {
        // 判断节点的两条出口由裁决决定，没有「先后顺序」可调
        if (prev.nodes.find((n) => n.id === fromNodeId)?.kind === 'judge') return prev
        const fromEdges = prev.edges
          .filter((e) => e.from === fromNodeId)
          .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))
        const idx = fromEdges.findIndex((e) => e.id === edgeId)
        if (idx < 0) return prev

        const targetIdx = direction === 'up' ? idx - 1 : idx + 1
        if (targetIdx < 0 || targetIdx >= fromEdges.length) return prev

        const currEdge = fromEdges[idx]
        const swapEdge = fromEdges[targetIdx]
        const updatedEdges = prev.edges.map((e) => {
          if (e.id === currEdge.id) return { ...e, rank: swapEdge.rank }
          if (e.id === swapEdge.id) return { ...e, rank: currEdge.rank }
          return e
        })

        return { ...prev, edges: updatedEdges }
      })
    },
    [setFlow]
  )

  /** 简易分层自动布局（不改变任何边、rank 与执行顺序语义） */
  const autoLayout = useCallback(() => {
    setFlow((prev) => {
      const nodes = prev.nodes
      const edges = prev.edges
      const start = nodes.find((n) => n.kind === 'start')
      if (!start) return prev

      // 只排除「会闭合成环」的 fail 回边；前向 fail 分支照常参与分层。
      // 逐条接受并即时检查，避免多条回边组合出布局环后把层深推成无限大。
      const layoutEdges = edges.filter((edge) => edge.branch !== 'fail')
      for (const edge of edges) {
        if (edge.branch !== 'fail') continue
        const accepted = nextsMap(nodes, layoutEdges)
        const reachable = new Set<string>()
        const stack = [edge.to]
        while (stack.length > 0) {
          const id = stack.pop() as string
          if (reachable.has(id)) continue
          reachable.add(id)
          for (const next of accepted.get(id) ?? []) stack.push(next)
        }
        if (reachable.has(edge.from)) continue
        layoutEdges.push(edge)
      }
      const nexts = nextsMap(nodes, layoutEdges)

      // 计算每个节点的最大深度（层级）；松弛次数设上限，编辑中即使存在非法环也不会卡死
      const depths = new Map<string, number>()
      depths.set(start.id, 0)

      const queue = [start.id]
      const relaxLimit = nodes.length * (layoutEdges.length + 1) + nodes.length
      let relaxations = 0
      while (queue.length > 0 && relaxations < relaxLimit) {
        relaxations += 1
        const curr = queue.shift()!
        const currDepth = depths.get(curr) ?? 0
        for (const succ of nexts.get(curr) ?? []) {
          const prevDepth = depths.get(succ) ?? 0
          if (currDepth + 1 > prevDepth) {
            depths.set(succ, currDepth + 1)
            queue.push(succ)
          }
        }
      }

      // 按层组织节点
      const layers = new Map<number, FlowNode[]>()
      for (const node of nodes) {
        const d = depths.get(node.id) ?? 0
        const list = layers.get(d) ?? []
        list.push(node)
        layers.set(d, list)
      }

      // 重新计算每个节点的 x, y
      const updatedNodes = nodes.map((node) => {
        const layerIdx = depths.get(node.id) ?? 0
        const layerNodes = layers.get(layerIdx) ?? [node]
        // 层内按当前 y 排序
        const sorted = [...layerNodes].sort((a, b) => a.y - b.y || a.title.localeCompare(b.title))
        const rowIdx = sorted.findIndex((n) => n.id === node.id)

        const x = 48 + layerIdx * 360
        const y = 80 + rowIdx * 200
        return {
          ...node,
          x,
          y
        }
      })

      return {
        ...prev,
        nodes: updatedNodes
      }
    })
  }, [setFlow])

  return {
    selectedNodeId,
    selectedEdgeId,
    selectNode,
    selectEdge,
    errors,
    errorNodeIds,
    updateNode,
    dragNode,
    settleNode,
    addNode,
    deleteNode,
    addEdge,
    updateEdgeBranch,
    deleteEdge,
    reorderSuccessors,
    autoLayout
  }
}

/**
 * 新增节点的插入锚点：显式指定（从输出端口添加）优先；
 * 否则接在当前选中节点之后；没选中就接在结束节点的最后一个前驱之后（即「插到链路尾巴」）；再不行退回开始节点。
 */
function pickInsertAnchor(flow: FlowConfig, selectedNodeId: string | null, anchorId?: string): FlowNode | null {
  const explicit = anchorId ? flow.nodes.find((n) => n.id === anchorId) : undefined
  if (explicit && explicit.kind !== 'end') return explicit

  const selected = selectedNodeId ? flow.nodes.find((n) => n.id === selectedNodeId) : undefined
  if (selected && selected.kind !== 'end') return selected

  const end = flow.nodes.find((n) => n.kind === 'end')
  if (end) {
    const incoming = flow.edges
      .filter((e) => e.to === end.id)
      .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))
    const tail = incoming[incoming.length - 1]
    const pred = tail ? flow.nodes.find((n) => n.id === tail.from) : undefined
    if (pred) return pred
  }

  return flow.nodes.find((n) => n.kind === 'start') ?? null
}
