import { useCallback, useEffect, useRef, useState } from 'react'
import type { CliConfig, CliStatus, FlowBranch, FlowConfig, FlowNodeKind } from '@shared/types'
import { AddNodeMenu } from './AddNodeMenu'
import { arrowId, FlowArrowDefs } from './FlowArrowDefs'
import { FlowNodeCard } from './FlowNodeCard'
import { curvePath, edgeGeometry, FLOW_NODE_HEIGHT, FLOW_NODE_WIDTH, outputPortY } from './edgeGeometry'

interface FlowCanvasProps {
  flow: FlowConfig
  selectedNodeId: string | null
  selectedEdgeId: string | null
  errorNodeIds: Set<string>
  cliConfigs: CliConfig[]
  clis: CliStatus[]
  onSelectNode: (id: string | null) => void
  onSelectEdge: (id: string | null) => void
  onMoveNode: (id: string, x: number, y: number) => void
  onMoveEnd: (id: string, x: number, y: number) => void
  onAddEdge: (from: string, to: string, branch?: FlowBranch) => boolean
  onDeleteEdge: (edgeId: string) => void
  onDeleteNode: (nodeId: string) => void
  /** 从节点输出端口添加：插在该节点之后并自动连线；判断节点带上具体分支 */
  onAddNodeAfter: (nodeId: string, kind: FlowNodeKind, branch?: FlowBranch) => void
}

export function FlowCanvas({
  flow,
  selectedNodeId,
  selectedEdgeId,
  errorNodeIds,
  cliConfigs,
  clis,
  onSelectNode,
  onSelectEdge,
  onMoveNode,
  onMoveEnd,
  onAddEdge,
  onDeleteEdge,
  onDeleteNode,
  onAddNodeAfter
}: FlowCanvasProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)

  // 视口平移与缩放
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 20, y: 20 })
  const [zoom, setZoom] = useState<number>(1)
  const [isPanning, setIsPanning] = useState(false)
  const panStartRef = useRef<{ startX: number; startY: number; initPanX: number; initPanY: number } | null>(null)

  // 交互拉线中状态
  const [connecting, setConnecting] = useState<{
    fromNodeId: string
    startX: number
    startY: number
    currentX: number
    currentY: number
    branch?: FlowBranch
  } | null>(null)

  // 输出端口点击后的添加节点菜单：坐标取画布容器内的屏幕坐标，不随缩放变化
  const [addMenu, setAddMenu] = useState<{ nodeId: string; x: number; y: number; branch?: FlowBranch } | null>(
    null
  )

  // 监听键盘 Delete / Backspace 删除选中项
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeTag = document.activeElement?.tagName?.toLowerCase()
      if (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select') return

      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedNodeId) {
          onDeleteNode(selectedNodeId)
        } else if (selectedEdgeId) {
          onDeleteEdge(selectedEdgeId)
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [selectedNodeId, selectedEdgeId, onDeleteNode, onDeleteEdge])

  // Ctrl + 滚轮缩放，普通滚轮平移
  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      e.preventDefault()
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect) return

      if (e.ctrlKey || e.metaKey) {
        // 以鼠标为中心缩放
        const mouseX = e.clientX - rect.left
        const mouseY = e.clientY - rect.top
        const delta = e.deltaY < 0 ? 0.1 : -0.1
        const nextZoom = Math.min(2.0, Math.max(0.4, Number((zoom + delta).toFixed(2))))

        if (nextZoom !== zoom) {
          const ratio = nextZoom / zoom
          const nextPanX = mouseX - (mouseX - pan.x) * ratio
          const nextPanY = mouseY - (mouseY - pan.y) * ratio
          setZoom(nextZoom)
          setPan({ x: nextPanX, y: nextPanY })
        }
      } else {
        // 平移
        setPan((prev) => ({
          x: prev.x - e.deltaX,
          y: prev.y - e.deltaY
        }))
      }
    },
    [zoom, pan]
  )

  // 空白处拖拽平移
  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      // 点画布任意位置先收起添加菜单（菜单自身已 stopPropagation）
      setAddMenu(null)
      // 只有点击画布空白处时生效
      if ((e.target as HTMLElement).closest('.flow-node-card') || (e.target as HTMLElement).closest('.flow-edge-badge')) {
        return
      }
      onSelectNode(null)
      onSelectEdge(null)
      setIsPanning(true)
      panStartRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        initPanX: pan.x,
        initPanY: pan.y
      }
    },
    [pan, onSelectNode, onSelectEdge]
  )

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (isPanning && panStartRef.current) {
        const dx = e.clientX - panStartRef.current.startX
        const dy = e.clientY - panStartRef.current.startY
        setPan({
          x: panStartRef.current.initPanX + dx,
          y: panStartRef.current.initPanY + dy
        })
      }

      if (connecting && containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect()
        const mouseX = (e.clientX - rect.left - pan.x) / zoom
        const mouseY = (e.clientY - rect.top - pan.y) / zoom
        setConnecting((prev) => (prev ? { ...prev, currentX: mouseX, currentY: mouseY } : null))
      }
    },
    [isPanning, connecting, pan, zoom]
  )

  const handleMouseUp = useCallback(() => {
    if (isPanning) {
      setIsPanning(false)
      panStartRef.current = null
    }
    if (connecting) {
      setConnecting(null)
    }
  }, [isPanning, connecting])

  // 节点拖动：每帧最多提交一次坐标，避免高频 pointermove 把整页渲染打满
  const dragFrameRef = useRef(0)
  const pendingDragRef = useRef<{ id: string; x: number; y: number } | null>(null)

  const flushDrag = useCallback(() => {
    dragFrameRef.current = 0
    const pending = pendingDragRef.current
    pendingDragRef.current = null
    if (pending) onMoveNode(pending.id, pending.x, pending.y)
  }, [onMoveNode])

  const handleDragNode = useCallback(
    (id: string, x: number, y: number) => {
      pendingDragRef.current = { id, x, y }
      if (dragFrameRef.current === 0) dragFrameRef.current = requestAnimationFrame(flushDrag)
    },
    [flushDrag]
  )

  const handleDragNodeEnd = useCallback(
    (id: string, x: number, y: number) => {
      if (dragFrameRef.current !== 0) {
        cancelAnimationFrame(dragFrameRef.current)
        dragFrameRef.current = 0
      }
      pendingDragRef.current = null
      onMoveEnd(id, x, y)
    },
    [onMoveEnd]
  )

  useEffect(() => {
    return () => {
      if (dragFrameRef.current !== 0) cancelAnimationFrame(dragFrameRef.current)
    }
  }, [])

  // 开始拖拽建边
  const handleStartConnect = useCallback(
    (fromNodeId: string, portX: number, portY: number, branch?: FlowBranch) => {
      setConnecting({
        fromNodeId,
        startX: portX,
        startY: portY,
        currentX: portX,
        currentY: portY,
        branch
      })
    },
    []
  )

  // 点击输出端口：在端口右侧弹出添加节点菜单，并限制在画布可视范围内
  const handleOpenAddMenu = useCallback(
    (nodeId: string, branch?: FlowBranch) => {
      const node = flow.nodes.find((item) => item.id === nodeId)
      const rect = containerRef.current?.getBoundingClientRect()
      if (!node || !rect) return
      const rawX = pan.x + (node.x + FLOW_NODE_WIDTH) * zoom + 12
      const rawY = pan.y + (node.y + outputPortY(node.kind, branch)) * zoom - 12
      // 菜单约 230×232（新增判断节点后是 4 项），留足余量再夹到画布可视范围内，
      // 否则靠近右下角的节点会把弹窗底部裁掉
      setAddMenu({
        nodeId,
        x: Math.max(8, Math.min(rawX, rect.width - 236)),
        y: Math.max(8, Math.min(rawY, rect.height - 242)),
        ...(branch ? { branch } : {})
      })
    },
    [flow.nodes, pan, zoom]
  )

  const closeAddMenu = useCallback(() => setAddMenu(null), [])

  const handlePickAdd = useCallback(
    (kind: FlowNodeKind) => {
      if (addMenu) onAddNodeAfter(addMenu.nodeId, kind, addMenu.branch)
      setAddMenu(null)
    },
    [addMenu, onAddNodeAfter]
  )

  // 释放到目标节点端口；判断节点会把当前拖拽的分支一起交给上层
  const handleEndConnect = useCallback(
    (targetNodeId: string) => {
      if (connecting) {
        onAddEdge(connecting.fromNodeId, targetNodeId, connecting.branch)
        setConnecting(null)
      }
    },
    [connecting, onAddEdge]
  )

  // 节点列表镜像：fitView 只读取调用时的最新坐标，避免拖动节点时反复触发居中
  const nodesRef = useRef(flow.nodes)
  nodesRef.current = flow.nodes

  // 适应视图（居中所有节点）
  const handleFitView = useCallback(() => {
    const nodes = nodesRef.current
    if (nodes.length === 0 || !containerRef.current) return
    const rect = containerRef.current.getBoundingClientRect()
    if (rect.width < 80 || rect.height < 80) return

    const minX = Math.min(...nodes.map((n) => n.x))
    const maxX = Math.max(...nodes.map((n) => n.x + FLOW_NODE_WIDTH))
    const minY = Math.min(...nodes.map((n) => n.y))
    const maxY = Math.max(...nodes.map((n) => n.y + FLOW_NODE_HEIGHT))

    const width = maxX - minX
    const height = maxY - minY

    const padding = 60
    const scaleX = (rect.width - padding * 2) / Math.max(width, 100)
    const scaleY = (rect.height - padding * 2) / Math.max(height, 100)
    const fitZoom = Math.min(1.2, Math.max(0.5, Number(Math.min(scaleX, scaleY).toFixed(2))))

    const centerX = (minX + maxX) / 2
    const centerY = (minY + maxY) / 2

    const panX = rect.width / 2 - centerX * fitZoom
    const panY = rect.height / 2 - centerY * fitZoom

    setZoom(fitZoom)
    setPan({ x: panX, y: panY })
  }, [])

  // 切到另一份编排（含新建）时聚焦开始节点的下一个节点：
  // 整图适配在加大间距后会缩得太小，先放大到可读尺寸并把它放到视口中心
  const focusStartNeighbor = useCallback(() => {
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect || rect.width < 80 || rect.height < 80) return
    const start = flow.nodes.find((node) => node.kind === 'start')
    const firstEdge = start
      ? [...flow.edges]
          .filter((edge) => edge.from === start.id)
          .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))[0]
      : undefined
    const target = firstEdge ? flow.nodes.find((node) => node.id === firstEdge.to) : undefined
    if (!target) {
      handleFitView()
      return
    }
    const nextZoom = 1.15
    setZoom(nextZoom)
    setPan({
      x: rect.width / 2 - (target.x + FLOW_NODE_WIDTH / 2) * nextZoom,
      y: rect.height / 2 - (target.y + FLOW_NODE_HEIGHT / 2) * nextZoom
    })
  }, [flow.nodes, flow.edges, handleFitView])

  // 切换编排与新增节点必须分开：同一个 effect 里同时做，切到大图时
  // focusStartNeighbor 的放大定位会被随后执行的 handleFitView 覆盖。
  const prevFlowIdRef = useRef<string | null>(null)
  const prevNodeCountRef = useRef(flow.nodes.length)
  useEffect(() => {
    const switched = prevFlowIdRef.current !== flow.id
    prevFlowIdRef.current = flow.id
    if (switched) {
      // 先同步节点数，避免这次提交里再把「切图」误判成「新增节点」
      prevNodeCountRef.current = flow.nodes.length
      focusStartNeighbor()
      return
    }
    if (flow.nodes.length > prevNodeCountRef.current) handleFitView()
    prevNodeCountRef.current = flow.nodes.length
  }, [flow.id, flow.nodes.length, focusStartNeighbor, handleFitView])

  return (
    <div
      ref={containerRef}
      className={`flow-canvas-root ${isPanning ? 'is-panning' : ''}`}
      style={{
        // 点阵跟着画布一起平移 / 缩放，否则拖动时底纹纹丝不动，看着像一张死图
        backgroundSize: `${16 * zoom}px ${16 * zoom}px`,
        backgroundPosition: `${pan.x}px ${pan.y}px`
      }}
      onWheel={handleWheel}
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
    >
      {/* 缩放/居中工具条 */}
      <div className="flow-canvas-toolbar" onMouseDown={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="flow-canvas-tool-btn"
          title="放大"
          onClick={() => setZoom((z) => Math.min(2.0, Number((z + 0.1).toFixed(2))))}
        >
          +
        </button>
        <span className="flow-canvas-zoom-text">{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          className="flow-canvas-tool-btn"
          title="缩小"
          onClick={() => setZoom((z) => Math.max(0.4, Number((z - 0.1).toFixed(2))))}
        >
          -
        </button>
        <button
          type="button"
          className="flow-canvas-tool-btn"
          title="复位 100%"
          onClick={() => {
            setZoom(1)
            setPan({ x: 20, y: 20 })
          }}
        >
          1:1
        </button>
        <button
          type="button"
          className="flow-canvas-tool-btn"
          title="适应视图"
          onClick={handleFitView}
        >
          ⊡
        </button>
      </div>

      {flow.nodes.length === 0 && (
        <div className="flow-canvas-empty">画布上还没有节点，用右上角的添加按钮开始搭建</div>
      )}

      {/* 输出端口弹出的添加节点菜单：渲染在变换层之外，位置不随缩放漂移 */}
      {addMenu && (
        <AddNodeMenu pos={{ x: addMenu.x, y: addMenu.y }} onPick={handlePickAdd} onClose={closeAddMenu} />
      )}

      {/* 画布缩放与平移变换容器 */}
      <div
        className="flow-canvas-stage"
        style={{
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          transformOrigin: '0 0'
        }}
      >
        {/* SVG 连线层 */}
        <svg className="flow-canvas-svg">
          <FlowArrowDefs prefix="flow-edit" />
          {/* 渲染已有连线 */}
          {flow.edges.map((edge) => {
            const fromNode = flow.nodes.find((n) => n.id === edge.from)
            const toNode = flow.nodes.find((n) => n.id === edge.to)
            if (!fromNode || !toNode) return null

            const geometry = edgeGeometry(fromNode, toNode, edge.branch, flow.nodes)
            const isSelected = selectedEdgeId === edge.id
            // 分支边始终用通过/不通过色，选中只加粗，避免线身与箭头一红一蓝
            const tone = edge.branch === 'pass' ? 'ok' : edge.branch === 'fail' ? 'err' : isSelected ? 'accent' : 'default'
            const branchLabel = edge.branch === 'pass' ? '通过' : edge.branch === 'fail' ? '不通过' : null
            const badgeWidth = branchLabel ? 64 : 48

            return (
              <g
                key={edge.id}
                className={`flow-edge-group ${isSelected ? 'is-selected' : ''} ${edge.branch ? `is-branch-${edge.branch}` : ''}`}
                onClick={(e) => {
                  e.stopPropagation()
                  onSelectEdge(edge.id)
                }}
              >
                {/* 粗触控透明线 */}
                <path d={geometry.d} className="flow-edge-hitbox" />
                {/* 可见连线：箭头指向目标节点 */}
                <path d={geometry.d} className="flow-edge-path" markerEnd={`url(#${arrowId('flow-edit', tone)})`} />

                {/* 连线 Rank / 分支徽章与删除按钮 */}
                <foreignObject
                  x={geometry.labelX - badgeWidth / 2}
                  y={geometry.labelY - 14}
                  width={badgeWidth}
                  height={28}
                  className="flow-edge-badge-object"
                >
                  <div
                    className={`flow-edge-badge ${isSelected ? 'is-selected' : ''} ${edge.branch ? `is-branch-${edge.branch}` : ''}`}
                    title={
                      branchLabel
                        ? `判断结果「${branchLabel}」时走这条线（点击选中，可按 Delete 断开）`
                        : `第 ${edge.rank} 顺位执行（点击选中，可按 Delete 断开）`
                    }
                  >
                    <span>{branchLabel ?? `#${edge.rank}`}</span>
                    {isSelected && (
                      <button
                        type="button"
                        className="flow-edge-del-btn"
                        title="删除连线"
                        onClick={(e) => {
                          e.stopPropagation()
                          onDeleteEdge(edge.id)
                        }}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </foreignObject>
              </g>
            )
          })}

          {/* 正在拉线中的临时贝塞尔曲线 */}
          {connecting && (
            <path
              d={curvePath(connecting.startX, connecting.startY, connecting.currentX, connecting.currentY).d}
              className={`flow-edge-connecting ${connecting.branch ? `is-branch-${connecting.branch}` : ''}`}
              markerEnd={`url(#${arrowId('flow-edit', connecting.branch === 'pass' ? 'ok' : connecting.branch === 'fail' ? 'err' : 'accent')})`}
            />
          )}
        </svg>

        {/* 节点层 */}
        <div className="flow-nodes-layer">
          {flow.nodes.map((node) => (
            <FlowNodeCard
              key={node.id}
              node={node}
              isSelected={selectedNodeId === node.id}
              isError={errorNodeIds.has(node.id)}
              zoom={zoom}
              availableProfiles={cliConfigs}
              clis={clis}
              onSelect={onSelectNode}
              onDrag={handleDragNode}
              onDragEnd={handleDragNodeEnd}
              onStartConnect={handleStartConnect}
              onEndConnect={handleEndConnect}
              onOpenAddMenu={handleOpenAddMenu}
            />
          ))}
        </div>
      </div>
    </div>
  )
}
