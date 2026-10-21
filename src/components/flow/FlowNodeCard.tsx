import { memo, useCallback, useRef } from 'react'
import type { CliConfig, CliStatus, FlowBranch, FlowNode } from '@shared/types'
import { judgeMaxRuns } from '@shared/flow'
import { profileFullLabel } from '@shared/profile'
import { FLOW_NODE_WIDTH, outputPortY } from './edgeGeometry'

interface FlowNodeCardProps {
  node: FlowNode
  isSelected: boolean
  isError: boolean
  zoom: number
  availableProfiles?: CliConfig[]
  clis?: CliStatus[]
  onSelect: (nodeId: string) => void
  /** 拖动中：传绝对坐标（不做吸附），保证指针跟手 */
  onDrag: (nodeId: string, x: number, y: number) => void
  /** 拖动结束：传最终绝对坐标，由上层做网格吸附 */
  onDragEnd: (nodeId: string, x: number, y: number) => void
  onStartConnect: (nodeId: string, portX: number, portY: number, branch?: FlowBranch) => void
  onEndConnect?: (nodeId: string) => void
  /** 点击右侧输出端口：弹出添加节点菜单；判断节点带上具体分支 */
  onOpenAddMenu: (nodeId: string, branch?: FlowBranch) => void
}

const KIND_NAMES: Record<FlowNode['kind'], string> = {
  start: '开始',
  cli: 'CLI 执行',
  judge: '判断',
  confirm: '用户确认',
  summary: '总结',
  end: '结束'
}

export const FlowNodeCard = memo(function FlowNodeCard({
  node,
  isSelected,
  isError,
  zoom,
  availableProfiles,
  clis,
  onSelect,
  onDrag,
  onDragEnd,
  onStartConnect,
  onEndConnect,
  onOpenAddMenu
}: FlowNodeCardProps): JSX.Element {
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    nodeX: number
    nodeY: number
    moved: boolean
  } | null>(null)

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      // 排除在连接桩上的点击
      if ((e.target as HTMLElement).closest('.flow-port')) return
      e.stopPropagation()
      onSelect(node.id)
      // 捕获在卡片自身：节点重渲染不会丢事件，鼠标移出卡片也能继续拖
      e.currentTarget.setPointerCapture(e.pointerId)
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        nodeX: node.x,
        nodeY: node.y,
        moved: false
      }
    },
    [node.id, node.x, node.y, onSelect]
  )

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== e.pointerId) return
      e.stopPropagation()
      drag.moved = true
      onDrag(
        node.id,
        drag.nodeX + (e.clientX - drag.startX) / zoom,
        drag.nodeY + (e.clientY - drag.startY) / zoom
      )
    },
    [node.id, zoom, onDrag]
  )

  const finishDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== e.pointerId) return
      dragRef.current = null
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId)
        }
      } catch {
        // 浏览器已自行释放捕获，忽略
      }
      if (!drag.moved) return
      onDragEnd(
        node.id,
        drag.nodeX + (e.clientX - drag.startX) / zoom,
        drag.nodeY + (e.clientY - drag.startY) / zoom
      )
    },
    [node.id, zoom, onDragEnd]
  )

  /** 手势被系统打断（窗口失焦等）：按最后一次已知坐标落位，避免停在两格之间 */
  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== e.pointerId) return
      dragRef.current = null
      if (drag.moved) onDragEnd(node.id, node.x, node.y)
    },
    [node.id, node.x, node.y, onDragEnd]
  )

  const handlePortDown = useCallback(
    (branch?: FlowBranch) => (e: React.PointerEvent) => {
      e.stopPropagation()
      // 右侧输出端口中心坐标；不 preventDefault，否则部分浏览器会吞掉随后的 click（加号菜单打不开）
      const portX = node.x + FLOW_NODE_WIDTH
      const portY = node.y + outputPortY(node.kind, branch)
      onStartConnect(node.id, portX, portY, branch)
    },
    [node.id, node.kind, node.x, node.y, onStartConnect]
  )

  const handlePortClick = useCallback(
    (branch?: FlowBranch) => (e: React.MouseEvent) => {
      e.stopPropagation()
      onOpenAddMenu(node.id, branch)
    },
    [node.id, onOpenAddMenu]
  )

  const handlePortUp = useCallback(
    (e: React.PointerEvent) => {
      e.stopPropagation()
      onEndConnect?.(node.id)
    },
    [node.id, onEndConnect]
  )

  // 摘要信息文本：第一行放档案名，第二行放执行方式 / 目录说明
  let summaryMain = ''
  let summarySub = ''
  if (node.kind === 'start') {
    summaryMain = '流程入口'
    summarySub = '启动时选择主 CLI'
  } else if (node.kind === 'cli') {
    const targets = node.cli?.targets ?? []
    const mode = node.cli?.readOnly ? '只读检查' : '允许改动'
    const names = targets.map((target) => {
      const profile = availableProfiles?.find((p) => p.id === target.profileId)
      return profile ? profileFullLabel(profile, clis ?? []) : '未指定 CLI'
    })
    summaryMain = names.length > 0 ? names.join('、') : '未选择 CLI'
    const refCount = node.cli?.references?.length ?? 0
    summarySub = mode + (refCount > 0 ? ` · 引用 ${refCount} 个前序产出` : '')
  } else if (node.kind === 'judge') {
    const judge = node.judge
    const profile = availableProfiles?.find((p) => p.id === judge?.profileId)
    summaryMain = profile ? profileFullLabel(profile, clis ?? []) : '未选择判断 CLI'
    const refCount = judge?.references?.length ?? 0
    summarySub = `通过 / 不通过 · 最多 ${judgeMaxRuns(judge)} 次${refCount > 0 ? ` · 引用 ${refCount} 份产出` : ''}`
  } else if (node.kind === 'confirm') {
    summaryMain = node.confirm?.question ? `确认：${node.confirm.question}` : '未设置确认文案'
  } else if (node.kind === 'summary') {
    summaryMain = node.summary?.prompt ? `总结：${node.summary.prompt}` : '未设置总结提示'
  } else if (node.kind === 'end') {
    summaryMain = '流程执行完毕'
  }
  const summaryTitle = summarySub ? `${summaryMain} · ${summarySub}` : summaryMain

  return (
    <div
      className={`flow-node-card kind-${node.kind} ${isSelected ? 'is-selected' : ''} ${isError ? 'is-error' : ''}`}
      style={{ left: node.x, top: node.y }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={handlePointerCancel}
    >
      {/* 输入桩：非 start 节点均有 */}
      {node.kind !== 'start' && (
        <div
          className="flow-port flow-port-in"
          title="连接到此节点"
          onPointerUp={handlePortUp}
        />
      )}

      <div className="flow-node-header">
        <span className={`flow-node-badge kind-${node.kind}`}>{KIND_NAMES[node.kind]}</span>
        <span className="flow-node-title" title={node.title}>{node.title}</span>
      </div>

      <div className="flow-node-body">
        <span className="flow-node-summary" title={summaryTitle}>{summaryTitle}</span>
      </div>

      {/* 输出桩：判断节点有「通过 / 不通过」两个出口，其余节点只有一个。
          悬停变 +，点击弹出添加节点菜单；按住拖动仍可手动连线 */}
      {node.kind === 'judge' ? (
        <>
          <span className="flow-port-tag is-pass" aria-hidden="true">通过</span>
          <span className="flow-port-tag is-fail" aria-hidden="true">不通过</span>
          <div
            className="flow-port flow-port-out is-pass"
            title="通过分支：拖到后继节点，或点击添加节点"
            onPointerDown={handlePortDown('pass')}
            onClick={handlePortClick('pass')}
          />
          <div
            className="flow-port flow-port-out is-fail"
            title="不通过分支：可连回前面的节点形成循环，或点击添加节点"
            onPointerDown={handlePortDown('fail')}
            onClick={handlePortClick('fail')}
          />
        </>
      ) : node.kind !== 'end' ? (
        <div
          className="flow-port flow-port-out"
          title="点击添加节点，或按住拖动连接后继节点"
          onPointerDown={handlePortDown()}
          onClick={handlePortClick()}
        />
      ) : null}
    </div>
  )
})
