import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppConfig, CliStatus, FlowBranch, FlowConfig, FlowNodeKind } from '@shared/types'
import { normalizePromptRefList, validateFlow } from '@shared/flow'
import { createDefaultFlow, generateFlowId, useFlowGraph } from './useFlowGraph'
import { AddNodeMenu } from './AddNodeMenu'
import { FlowCanvas } from './FlowCanvas'
import { FlowInspector } from './FlowInspector'
import { ConfirmDialog } from '../ConfirmDialog'
import { toast, toastOk, toastFail } from '../ToastHost'
import { SelectCombo } from '../SelectCombo'

/** 一次待确认的删除：页面内所有删除动作都先挂成这个对象 */
interface PendingDelete {
  title: string
  message: string
  confirmText: string
  run: () => void
}

interface FlowPageProps {
  cfg: AppConfig
  clis: CliStatus[]
  onSave: (flows: FlowConfig[]) => void
}

/** 避开已有编排名：重名时依次追加 -2、-3 … */
function uniqueFlowName(base: string, flows: FlowConfig[]): string {
  const name = base.trim() || '导入的编排'
  if (!flows.some((flow) => flow.name === name)) return name
  for (let n = 2; ; n += 1) {
    const candidate = `${name}-${n}`
    if (!flows.some((flow) => flow.name === candidate)) return candidate
  }
}

/**
 * 把一份编排深拷贝成新的编排：重编节点、执行目标与连线 id，
 * 并同步改写节点间引用。名称由调用方决定，源编排不会被改动。
 */
function cloneFlowAsNew(source: FlowConfig, name: string): FlowConfig {
  const nodeIds = new Map<string, string>()
  for (const node of source.nodes) nodeIds.set(node.id, generateFlowId(node.kind))
  const targetIds = new Map<string, string>()
  for (const node of source.nodes) {
    for (const target of node.cli?.targets ?? []) {
      targetIds.set(`${node.id}:${target.id}`, generateFlowId('tgt'))
    }
  }

  return {
    id: generateFlowId('flow'),
    name,
    nodes: source.nodes.map((node) => ({
      ...node,
      id: nodeIds.get(node.id) ?? generateFlowId(node.kind),
      cli: node.cli
        ? {
            ...node.cli,
            targets: node.cli.targets.map((target) => ({
              ...target,
              id: targetIds.get(`${node.id}:${target.id}`) ?? generateFlowId('tgt')
            })),
            references: node.cli.references?.map((ref) => ({
              nodeId: nodeIds.get(ref.nodeId) ?? ref.nodeId,
              targetId: targetIds.get(`${ref.nodeId}:${ref.targetId}`) ?? ref.targetId
            }))
          }
        : undefined,
      judge: node.judge
        ? {
            ...node.judge,
            references: node.judge.references?.map((ref) => ({
              nodeId: nodeIds.get(ref.nodeId) ?? ref.nodeId,
              targetId: targetIds.get(`${ref.nodeId}:${ref.targetId}`) ?? ref.targetId
            }))
          }
        : undefined,
      confirm: node.confirm ? { ...node.confirm } : undefined,
      summary: node.summary ? { ...node.summary } : undefined
    })),
    edges: source.edges.map((edge) => ({
      ...edge,
      id: generateFlowId('edge'),
      from: nodeIds.get(edge.from) ?? edge.from,
      to: nodeIds.get(edge.to) ?? edge.to
    })),
    updatedAt: Date.now()
  }
}

const FLOW_KINDS = new Set<FlowNodeKind>(['start', 'cli', 'judge', 'confirm', 'summary', 'end'])

/** 把导入的 JSON 归一成编排配置；结构不合法时返回 null，交给调用方提示 */
function parseImportedFlow(raw: unknown): FlowConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (!Array.isArray(record.nodes) || !Array.isArray(record.edges)) return null
  const str = (value: unknown): string => (typeof value === 'string' ? value : '')
  const refsOf = (value: unknown): { nodeId: string; targetId: string }[] | undefined => {
    if (!Array.isArray(value)) return undefined
    return value
      .filter((ref): ref is Record<string, unknown> => !!ref && typeof ref === 'object')
      .map((ref) => ({ nodeId: str(ref.nodeId), targetId: str(ref.targetId) }))
  }
  const promptRefsOf = (value: unknown): string[] | undefined => {
    if (!Array.isArray(value)) return undefined
    const refs = normalizePromptRefList(value)
    return refs.length > 0 ? refs : undefined
  }
  const nodes: FlowConfig['nodes'] = []
  for (const item of record.nodes) {
    if (!item || typeof item !== 'object') return null
    const node = item as Record<string, unknown>
    const id = str(node.id)
    const kind = node.kind as FlowNodeKind
    if (!id || !FLOW_KINDS.has(kind)) return null
    const x = Number(node.x)
    const y = Number(node.y)
    const cli = node.cli && typeof node.cli === 'object' ? (node.cli as Record<string, unknown>) : null
    const targetSeen = new Set<string>()
    const judge = node.judge && typeof node.judge === 'object' ? (node.judge as Record<string, unknown>) : null
    const confirm = node.confirm && typeof node.confirm === 'object' ? (node.confirm as Record<string, unknown>) : null
    const summary = node.summary && typeof node.summary === 'object' ? (node.summary as Record<string, unknown>) : null
    nodes.push({
      id,
      kind,
      title: str(node.title).trim() || id,
      x: Number.isFinite(x) ? x : 64,
      y: Number.isFinite(y) ? y : 64,
      cli: cli
        ? {
            targets: (Array.isArray(cli.targets) ? cli.targets : [])
              .filter((target): target is Record<string, unknown> => !!target && typeof target === 'object')
              .map((target) => {
                let targetId = str(target.id)
                if (!targetId || targetSeen.has(targetId)) targetId = generateFlowId('tgt')
                targetSeen.add(targetId)
                return {
                  id: targetId,
                  profileId: str(target.profileId),
                  prompt: str(target.prompt),
                  promptRefs: promptRefsOf(target.promptRefs),
                  outputFile: str(target.outputFile) || undefined
                }
              }),
            readOnly: cli.readOnly === true,
            references: refsOf(cli.references)
          }
        : undefined,
      judge: judge
        ? {
            profileId: str(judge.profileId),
            prompt: str(judge.prompt),
            promptRefs: promptRefsOf(judge.promptRefs),
            references: refsOf(judge.references),
            maxRuns: Number.isFinite(Number(judge.maxRuns)) ? Number(judge.maxRuns) : undefined
          }
        : undefined,
      confirm: confirm ? { question: str(confirm.question) } : undefined,
      summary: summary ? { prompt: str(summary.prompt) } : undefined
    })
  }
  const ids = new Set(nodes.map((node) => node.id))
  if (ids.size !== nodes.length) return null
  const edges: FlowConfig['edges'] = []
  const seenEdgeIds = new Set<string>()
  for (const item of record.edges) {
    if (!item || typeof item !== 'object') return null
    const edge = item as Record<string, unknown>
    let id = typeof edge.id === 'string' ? edge.id : ''
    const from = typeof edge.from === 'string' ? edge.from : ''
    const to = typeof edge.to === 'string' ? edge.to : ''
    if (!id || !ids.has(from) || !ids.has(to)) return null
    // 重复的连线 id 会让画布 key 冲突：与目标 id 同款兜底重编，保证返回值是合法 FlowConfig
    if (seenEdgeIds.has(id)) id = generateFlowId('edge')
    seenEdgeIds.add(id)
    const rank = Number(edge.rank)
    edges.push({
      id,
      from,
      to,
      rank: Number.isFinite(rank) && rank > 0 ? rank : 1,
      branch: edge.branch === 'pass' || edge.branch === 'fail' ? edge.branch : undefined
    })
  }
  return {
    id: typeof record.id === 'string' ? record.id : generateFlowId('flow'),
    name: typeof record.name === 'string' ? record.name : '导入的编排',
    nodes,
    edges,
    updatedAt: Date.now()
  }
}

/** 导出文件名：去掉 Windows 不允许的字符，空名退回「编排」 */
function flowFileName(name: string): string {
  const safe = name.replace(/[\\/:*?"<>|]/g, '_').trim()
  return `${safe || '编排'}.json`
}

export function FlowPage({ cfg, clis, onSave }: FlowPageProps): JSX.Element {
  const flows = cfg.flows ?? []
  const cliIds = useMemo(() => cfg.cliConfigs.map((c) => c.id), [cfg.cliConfigs])

  /**
   * 正在编辑的草稿是整页唯一的数据源：画布、属性面板、保存都读它。
   * 切换 / 新建编排时整体替换，画布不会像之前那样停在旧图上。
   */
  const [draftFlow, setDraftFlow] = useState<FlowConfig>(() =>
    flows[0] ?? createDefaultFlow('默认编排', cliIds[0] ?? '')
  )

  // 配置里一份编排都没有时，把初始化好的默认编排落盘；只补一次，避免用户删掉后被反复生成
  const bootstrapped = useRef(false)
  useEffect(() => {
    if (bootstrapped.current) return
    bootstrapped.current = true
    if (flows.length > 0) return
    onSave([draftFlow])
  }, [flows.length, onSave, draftFlow])

  // 外部把当前编排删掉时退回第一份
  useEffect(() => {
    if (flows.length === 0) return
    if (!flows.some((f) => f.id === draftFlow.id)) setDraftFlow(flows[0])
  }, [flows, draftFlow.id])

  const setFlow = useCallback((updater: FlowConfig | ((prev: FlowConfig) => FlowConfig)) => {
    setDraftFlow((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater
      // 无实际变化（例如拖动后吸附回原位）不算一次修改，别把编排标脏
      if (next === prev) return prev
      return { ...next, updatedAt: Date.now() }
    })
  }, [])

  const {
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
  } = useFlowGraph({
    flow: draftFlow,
    setFlow,
    availableCliIds: cliIds
  })

  // 选中的节点与边对象
  const selectedNode = useMemo(() => {
    return draftFlow.nodes.find((n) => n.id === selectedNodeId) ?? null
  }, [draftFlow.nodes, selectedNodeId])

  const selectedEdge = useMemo(() => {
    return draftFlow.edges.find((e) => e.id === selectedEdgeId) ?? null
  }, [draftFlow.edges, selectedEdgeId])

  // 有改动还没保存（updatedAt 只有被编辑过的草稿才会变）
  const savedFlow = flows.find((f) => f.id === draftFlow.id)
  const isDirty = !savedFlow || savedFlow.updatedAt !== draftFlow.updatedAt

  // 待确认的删除动作：弹窗开着时忽略新的删除请求，避免连按 Delete 叠加
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null)
  const askDelete = useCallback((request: PendingDelete) => {
    setPendingDelete((prev) => prev ?? request)
  }, [])

  // 工具栏添加节点弹层
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  // 工具栏「更多」菜单：复制/删除/自动布局/导入导出收进来，避免一排按钮挤满顶部
  const [moreOpen, setMoreOpen] = useState(false)
  const moreWrapRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!moreOpen) return
    const onDown = (event: MouseEvent): void => {
      // 触发按钮与菜单本体都要排除：排除按钮否则点一下会先关再开、永远关不掉
      if (moreWrapRef.current?.contains(event.target as Node)) return
      setMoreOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMoreOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [moreOpen])
  /** 导入 JSON 用的隐藏文件选择框 */
  const importInputRef = useRef<HTMLInputElement>(null)

  /** 从节点输出端口添加：插到该节点之后，判断节点会带上拖拽的分支 */
  const handleAddAfter = useCallback(
    (nodeId: string, kind: FlowNodeKind, branch?: FlowBranch) => {
      addNode(kind, { anchorId: nodeId, ...(branch ? { branch } : {}) })
    },
    [addNode]
  )

  /** 删除节点前确认（连线数量一并说明，删除会连带断开） */
  const requestDeleteNode = useCallback(
    (id: string) => {
      const node = draftFlow.nodes.find((n) => n.id === id)
      if (!node) return
      const links = draftFlow.edges.filter((e) => e.from === id || e.to === id).length
      askDelete({
        title: '删除节点',
        message: `将删除「${node.title}」${links > 0 ? `，以及和它相连的 ${links} 条连线` : ''}。删除后不可撤销。`,
        confirmText: '删除节点',
        run: () => deleteNode(id)
      })
    },
    [draftFlow.nodes, draftFlow.edges, deleteNode, askDelete]
  )

  /** 断开连线前确认 */
  const requestDeleteEdge = useCallback(
    (edgeId: string) => {
      const edge = draftFlow.edges.find((e) => e.id === edgeId)
      if (!edge) return
      const from = draftFlow.nodes.find((n) => n.id === edge.from)?.title ?? edge.from
      const to = draftFlow.nodes.find((n) => n.id === edge.to)?.title ?? edge.to
      const branchHint = edge.branch ? `（判断${edge.branch === 'pass' ? '通过' : '不通过'}分支）` : `（第 ${edge.rank} 顺位）`
      askDelete({
        title: '断开连线',
        message: `将断开「${from}」→「${to}」这条连线${branchHint}，执行顺序信息会一起丢失。`,
        confirmText: '断开连线',
        run: () => deleteEdge(edgeId)
      })
    },
    [draftFlow.edges, draftFlow.nodes, deleteEdge, askDelete]
  )

  /** 移除某个 CLI 执行目标前确认；确认后连同其它节点对这份文档的引用一起清掉 */
  const requestRemoveTarget = useCallback(
    (nodeId: string, targetId: string, label: string) => {
      const node = draftFlow.nodes.find((n) => n.id === nodeId)
      if (!node) return
      askDelete({
        title: '移除执行目标',
        message: `将移除「${label}」这个执行目标，该目标里写好的步骤提示词会一起删除；其它节点对这份产出文档的引用也会一并取消。`,
        confirmText: '移除目标',
        run: () =>
          setFlow((prev) => ({
            ...prev,
            nodes: prev.nodes.map((item) => {
              if (item.id === nodeId && item.kind === 'cli' && item.cli) {
                return {
                  ...item,
                  cli: { ...item.cli, targets: item.cli.targets.filter((t) => t.id !== targetId) }
                }
              }
              // 引用可能挂在 CLI 执行节点或判断节点上，两边都要清理
              const refs =
                item.kind === 'cli' ? item.cli?.references : item.kind === 'judge' ? item.judge?.references : undefined
              if (!refs?.some((ref) => ref.nodeId === nodeId && ref.targetId === targetId)) return item
              const nextRefs = refs.filter((ref) => !(ref.nodeId === nodeId && ref.targetId === targetId))
              if (item.kind === 'cli' && item.cli) {
                return { ...item, cli: { ...item.cli, references: nextRefs } }
              }
              if (item.kind === 'judge' && item.judge) {
                return { ...item, judge: { ...item.judge, references: nextRefs } }
              }
              return item
            })
          }))
      })
    },
    [draftFlow.nodes, setFlow, askDelete]
  )

  /** 新建编排：直接带 开始 → CLI 执行 → 结束 的最小链路 */
  const handleCreateFlow = () => {
    const newFlow = createDefaultFlow(`编排-${flows.length + 1}`, cliIds[0] ?? '')
    onSave([...flows, newFlow])
    setDraftFlow(newFlow)
    toastOk(`已新建「${newFlow.name}」`)
  }

  /**
   * 复制当前编排：整份图深拷贝并重编所有 id，节点间引用（references）同步改写。
   * 当前草稿有未保存修改时一并落盘，否则切换后未保存的改动会丢。
   */
  const handleDuplicateFlow = () => {
    if (errors.length > 0) {
      toastFail(`复制失败：请先修复校验错误（${errors[0]}）`)
      return
    }
    const name = uniqueFlowName(`${draftFlow.name}-副本`, flows)
    const copy = cloneFlowAsNew(draftFlow, name)
    const nextFlows = flows.some((f) => f.id === draftFlow.id)
      ? [...flows.map((f) => (f.id === draftFlow.id ? draftFlow : f)), copy]
      : [...flows, draftFlow, copy]
    onSave(nextFlows)
    setDraftFlow(copy)
    toastOk(`已复制为「${name}」`)
  }

  /** 把当前草稿导出成 JSON 文件；草稿没保存也按画布上看到的内容导出 */
  const handleExportFlow = (): void => {
    const json = JSON.stringify(draftFlow, null, 2)
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = flowFileName(draftFlow.name)
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
    toastOk(`已导出「${draftFlow.name}」`)
  }

  /**
   * 导入 JSON：深拷贝成一份新编排（重编所有 id），不改动当前编排。
   * 落盘前跑与保存相同的语义校验，非法编排不写进配置；当前可编辑草稿里的
   * 未保存修改不再静默保存，只有确实有改动时才一并落盘并在提示里说明。
   */
  const handleImportFile = (file: File): void => {
    if (isDirty && errors.length > 0) {
      toastFail(`导入前请先修复当前编排的校验错误（${errors[0]}）`)
      return
    }
    void file
      .text()
      .then((text) => {
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          toastFail('导入失败：文件不是合法的 JSON')
          return
        }
        const source = parseImportedFlow(parsed)
        if (!source) {
          toastFail('导入失败：JSON 不是可识别的编排结构（需要 nodes / edges 数组）')
          return
        }
        const name = uniqueFlowName(source.name || '导入的编排', flows)
        const imported = cloneFlowAsNew(source, name)
        const problems = validateFlow(imported, { cliIds })
        if (problems.length > 0) {
          const summary =
            problems.slice(0, 3).join('；') + (problems.length > 3 ? `；…还有 ${problems.length - 3} 处` : '')
          toastFail(`导入失败：编排校验不通过（${summary}）`)
          return
        }
        const keepsDraft = isDirty
        const draftSaved = keepsDraft
          ? flows.some((flow) => flow.id === draftFlow.id)
            ? flows.map((flow) => (flow.id === draftFlow.id ? draftFlow : flow))
            : [...flows, draftFlow]
          : flows
        onSave([...draftSaved, imported])
        setDraftFlow(imported)
        toastOk(`已导入为新编排「${name}」${keepsDraft ? '，当前编排的未保存修改已一并保存' : ''}`)
      })
      .catch(() => toastFail('导入失败：读取文件出错'))
  }

  /** 切换编排 */
  const handleSelectFlow = (id: string) => {
    const target = flows.find((f) => f.id === id)
    if (target) setDraftFlow(target)
  }

  // 删除当前编排（整份图，先确认）
  const handleDeleteFlow = () => {
    if (flows.length <= 1) {
      toast('至少保留一份编排')
      return
    }
    askDelete({
      title: '删除编排',
      message: `将删除整份编排「${draftFlow.name}」（${draftFlow.nodes.length} 个节点、${draftFlow.edges.length} 条连线）。此操作不可撤销。`,
      confirmText: '删除编排',
      run: () => {
        const nextFlows = flows.filter((f) => f.id !== draftFlow.id)
        onSave(nextFlows)
        setDraftFlow(nextFlows[0])
        toastOk('已删除编排')
      }
    })
  }

  // 保存当前编排到配置
  const handleSave = () => {
    if (errors.length > 0) {
      toastFail(`保存失败：${errors[0]}`)
      return
    }
    const nextFlows = flows.some((f) => f.id === draftFlow.id)
      ? flows.map((f) => (f.id === draftFlow.id ? draftFlow : f))
      : [...flows, draftFlow]
    onSave(nextFlows)
    toastOk('编排已保存')
  }

  // Ctrl+S / Cmd+S 保存：输入框里也生效，快捷键由本页统一接管
  const saveRef = useRef(handleSave)
  useEffect(() => {
    saveRef.current = handleSave
  }, [handleSave])
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 's') return
      e.preventDefault()
      saveRef.current()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  // 错误横幅最多列 3 条，剩下的给个总量
  const errorSummary = errors.slice(0, 3).join('；') + (errors.length > 3 ? `；…还有 ${errors.length - 3} 处` : '')

  return (
    <div className="flow-page">
      {/* 顶部工具栏 */}
      <header className="flow-toolbar">
        <div className="flow-toolbar-left">
          <label className="flow-toolbar-label">当前编排</label>
          <SelectCombo
            className="flow-select flow-select-flow"
            value={draftFlow.id}
            onChange={(val) => handleSelectFlow(val)}
            options={[
              ...flows.map((f) => ({ value: f.id, label: f.name })),
              ...(!flows.some((f) => f.id === draftFlow.id)
                ? [{ value: draftFlow.id, label: draftFlow.name }]
                : [])
            ]}
          />

          <input
            type="text"
            className="flow-input flow-input-name"
            placeholder="编排名称"
            value={draftFlow.name}
            onChange={(e) => {
              const name = e.target.value
              setFlow((prev) => ({ ...prev, name }))
            }}
          />

          {/* 保存状态：错误 > 未保存 > 已保存，三态只占一个徽标位 */}
          {errors.length > 0 ? (
            <span className="flow-status-chip danger" title={errors[0]}>校验错误 {errors.length}</span>
          ) : isDirty ? (
            <span className="flow-status-chip">未保存修改</span>
          ) : (
            <span className="flow-status-chip ok">已保存</span>
          )}
          <input
            ref={importInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) handleImportFile(file)
            }}
          />
        </div>

        <div className="flow-toolbar-right">
          <button type="button" className="oc-btn" onClick={handleCreateFlow}>
            + 新建编排
          </button>
          <div className="flow-more-wrap" ref={moreWrapRef}>
            <button
              type="button"
              className="oc-icon-btn"
              aria-label="更多编排操作"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              title="更多编排操作"
              onClick={() => setMoreOpen((open) => !open)}
            >
              ⋯
            </button>
            {moreOpen && (
              <div className="flow-more-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  disabled={errors.length > 0}
                  title={errors.length > 0 ? `修复校验错误后才能复制：${errors[0]}` : '复制当前编排的全部节点与连线'}
                  onClick={() => {
                    setMoreOpen(false)
                    handleDuplicateFlow()
                  }}
                >
                  复制编排
                </button>
                <button
                  type="button"
                  role="menuitem"
                  title="分层排列节点，不影响执行顺序"
                  onClick={() => {
                    setMoreOpen(false)
                    autoLayout()
                  }}
                >
                  自动布局
                </button>
                <button
                  type="button"
                  role="menuitem"
                  title="把当前编排导出为 JSON 文件"
                  onClick={() => {
                    setMoreOpen(false)
                    handleExportFlow()
                  }}
                >
                  导出 JSON
                </button>
                <button
                  type="button"
                  role="menuitem"
                  title="从 JSON 文件导入一份新编排，不会覆盖现有编排"
                  onClick={() => {
                    setMoreOpen(false)
                    importInputRef.current?.click()
                  }}
                >
                  导入 JSON
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="danger"
                  disabled={flows.length <= 1}
                  onClick={() => {
                    setMoreOpen(false)
                    handleDeleteFlow()
                  }}
                >
                  删除编排
                </button>
              </div>
            )}
          </div>
          <div className="flow-add-wrap">
            <button
              type="button"
              className="oc-icon-btn"
              title="添加节点（接在当前选中节点之后）"
              aria-label="添加节点"
              onClick={() => setAddMenuOpen((open) => !open)}
            >
              ＋
            </button>
            {addMenuOpen && (
              <AddNodeMenu
                ignoreSelector=".flow-add-wrap"
                onPick={(kind) => {
                  setAddMenuOpen(false)
                  addNode(kind)
                }}
                onClose={() => setAddMenuOpen(false)}
              />
            )}
          </div>
          <button
            type="button"
            className="oc-btn-primary"
            disabled={errors.length > 0}
            onClick={handleSave}
            title={errors.length > 0 ? `存在校验错误：${errors[0]}` : '保存当前编排修改（Ctrl+S）'}
          >
            保存编排
          </button>
        </div>
      </header>

      {/* 校验错误横幅 */}
      {errors.length > 0 && (
        <div className="flow-error-banner" role="alert">
          <span className="flow-error-icon">⚠</span>
          <span className="flow-error-text">
            编排存在 {errors.length} 处错误：{errorSummary}
          </span>
          <span className="flow-error-hint">（已拦截保存）</span>
        </div>
      )}

      {/* 画布与属性面板主区域 */}
      <div className="flow-main-area">
        <FlowCanvas
          flow={draftFlow}
          selectedNodeId={selectedNodeId}
          selectedEdgeId={selectedEdgeId}
          errorNodeIds={errorNodeIds}
          cliConfigs={cfg.cliConfigs}
          clis={clis}
          onSelectNode={selectNode}
          onSelectEdge={selectEdge}
          onMoveNode={dragNode}
          onMoveEnd={settleNode}
          onAddEdge={addEdge}
          onDeleteEdge={requestDeleteEdge}
          onDeleteNode={requestDeleteNode}
          onAddNodeAfter={handleAddAfter}
        />

        <FlowInspector
          selectedNode={selectedNode}
          selectedEdge={selectedEdge}
          flow={draftFlow}
          cliConfigs={cfg.cliConfigs}
          clis={clis}
          onUpdateNode={updateNode}
          onDeleteNode={requestDeleteNode}
          onDeleteEdge={requestDeleteEdge}
          onRemoveTarget={requestRemoveTarget}
          onReorderSuccessor={reorderSuccessors}
          onUpdateEdgeBranch={updateEdgeBranch}
        />
      </div>

      {/* 删除二次确认：本页任何删除都先走这里 */}
      {pendingDelete && (
        <ConfirmDialog
          title={pendingDelete.title}
          confirmText={pendingDelete.confirmText}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            const run = pendingDelete.run
            setPendingDelete(null)
            run()
          }}
        >
          <p>{pendingDelete.message}</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
