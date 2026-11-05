import { memo, useEffect, useRef } from 'react'
import type { FlowNode, FlowNodeRun, FlowNodeStatus, SessionSummary } from '@shared/types'
import { judgeMaxRuns } from '@shared/flow'
import { PHASE_LABEL, isQuestionTool } from '../../display'
import ToolIcon from '../ToolIcon'
import { KIND_NAMES, STATUS_LABELS, defaultNodeSummary, formatDuration } from './nodeMeta'
import { usePointerDrag } from './usePointerDrag'

/** 任务名前的转圈/蛇形指示器：与工作台页卡同一套样式 */
export function RunningSnake(): JSX.Element {
  return (
    <svg className="wb-tab-snake" viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
      <rect className="wb-tab-snake-base" x="1" y="1" width="12" height="12" rx="2" pathLength={100} />
      <rect className="wb-tab-snake-run" x="1" y="1" width="12" height="12" rx="2" pathLength={100} />
    </svg>
  )
}

interface RunNodeCardProps {
  node: FlowNode
  run?: FlowNodeRun
  step: number
  isCurrent: boolean
  isSelected: boolean
  /** 归档里残留的 running/awaiting_user：保留状态但不播实时动画 */
  stale: boolean
  /** 该节点正在执行的子终端与各自的输出尾部：有几个 CLI 就画几个实时显示器 */
  monitors?: { term: SessionSummary; tail: string }[]
  /** 避让后的实际位置：显示器把卡片撑高时下层节点会下推 */
  x: number
  y: number
  /** 画布缩放：拖动位移要除以 zoom 才跟手 */
  zoom: number
  /** 卡片真实高度回传：fitView / 居中 / 连线都按真实高度计算 */
  onMeasure: (id: string, height: number) => void
  /** 拖动中：传卡片绝对坐标；运行页只调整本地视图，不写回编排配置 */
  onDrag: (id: string, x: number, y: number) => void
  onDragEnd: (id: string, x: number, y: number) => void
  onSelect: (id: string) => void
  /** 点击正在执行的 CLI：选中该节点并打开对应终端的右侧抽屉 */
  onOpenTerminal: (nodeId: string, termId: string) => void
  /** 点击产出文档名：用系统默认程序打开该文件 */
  onOpenDoc: (path: string) => void
  /** 点击「共 N 轮」：选中节点并滚到右栏的产出区 */
  onOpenRounds: (nodeId: string) => void
  /** 开始节点入口正文（用于卡片摘要） */
  entryText?: string
  /** 开始节点的任务名：入口正文缺失时回退 */
  entryTask?: string
}

/** 执行画布上的节点卡片：只读展示状态，点击后在右侧查看详情 */
const RunNodeCard = memo(function RunNodeCard({
  node,
  run,
  step,
  isCurrent,
  isSelected,
  stale,
  monitors,
  x,
  y,
  zoom,
  onMeasure,
  onDrag,
  onDragEnd,
  onSelect,
  onOpenTerminal,
  onOpenDoc,
  onOpenRounds,
  entryText,
  entryTask
}: RunNodeCardProps): JSX.Element {
  const status = run?.status ?? 'idle'
  const live = status === 'running' && !stale
  const body = run?.error ?? run?.message ?? defaultNodeSummary(node, { text: entryText, task: entryTask })
  const resultFiles = run?.resultFiles ?? []
  const duration = formatDuration(run?.startedAt, run?.endedAt)
  const judgeLimit = node.kind === 'judge' ? judgeMaxRuns(node.judge) : 0
  const cardRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef(onMeasure)
  measureRef.current = onMeasure

  // 显示器数量变化会让卡片变高：把真实高度报给画布，别再用固定的 88px 猜
  useEffect(() => {
    const el = cardRef.current
    if (!el) return
    const report = (): void => measureRef.current(node.id, el.offsetHeight)
    report()
    const observer = new ResizeObserver(report)
    observer.observe(el)
    return () => observer.disconnect()
  }, [node.id])

  const drag = usePointerDrag({
    zoom,
    origin: () => ({ x, y }),
    // 卡片内的按钮与两个可滚动区（实时显示器 / 产出文档）保留自己的手势
    canStart: (event) => {
      const target = event.target as HTMLElement
      return !target.closest('button, .flow-run-node-monitors, .flow-run-node-chips')
    },
    onMove: (nextX, nextY) => onDrag(node.id, nextX, nextY),
    onEnd: (nextX, nextY) => onDragEnd(node.id, nextX, nextY)
  })

  return (
    <div
      ref={cardRef}
      className={`flow-run-node is-draggable status-${status} ${isCurrent ? 'is-current' : ''} ${isSelected ? 'is-selected' : ''} ${stale ? 'is-stale' : ''}`}
      style={{ left: x, top: y }}
      title={`${node.title} · ${STATUS_LABELS[status]}`}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
      onClick={(e) => {
        e.stopPropagation()
        if (drag.consumeMovedClick()) return
        onSelect(node.id)
      }}
    >
      <div className="flow-run-node-head">
        <span className={`flow-node-badge kind-${node.kind}`}>{KIND_NAMES[node.kind]}</span>
        <span className="flow-node-title" title={node.title}>
          {node.title}
        </span>
        {step > 0 && <span className="flow-run-node-seq">#{step}</span>}
      </div>

      <div className={`flow-run-node-body ${run?.error ? 'is-error' : ''}`} title={body}>
        {body}
      </div>

      {monitors && monitors.length > 0 && (
        <div
          className="flow-run-node-monitors"
          // 显示器多到超出上限时自己滚动；滚轮是否交给画布由画布容器的原生监听统一判断
        >
          {monitors.map(({ term, tail }) => {
            const hook = term.runtime.hookTool
            const approval = term.runtime.hookApproval
            const tool = approval?.tool ?? hook?.tool
            const detail = approval?.detail ?? hook?.detail
            const state = approval
              ? approval.kind === 'question'
                ? '等待选择'
                : '等待授权'
              : hook?.tool ?? PHASE_LABEL[term.runtime.phase] ?? term.runtime.phase
            return (
              <div
                className="flow-run-monitor is-clickable"
                key={term.id}
                role="button"
                tabIndex={0}
                title={`点击打开「${term.profileLabel ?? term.cli}」的执行终端`}
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenTerminal(node.id, term.id)
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return
                  e.preventDefault()
                  e.stopPropagation()
                  onOpenTerminal(node.id, term.id)
                }}
              >
                <div className="flow-run-monitor-head">
                  {tool ? (
                    <ToolIcon
                      className="flow-run-monitor-icon"
                      spin={!approval}
                      kind={isQuestionTool(tool) ? 'question' : 'tool'}
                      title={`${approval ? '等待处理' : '执行工具'} ${tool}${detail ? ` · ${detail}` : ''}`}
                    />
                  ) : (
                    <span className={`status-dot ${term.runtime.phase}`} />
                  )}
                  <span className="flow-run-monitor-name" title={term.profileLabel ?? term.cli}>
                    {term.profileLabel ?? term.cli}
                  </span>
                  <span className={`flow-run-monitor-state ${approval ? 'is-waiting' : ''}`} title={state}>
                    {state}
                  </span>
                </div>
                <div className="flow-run-monitor-tail">{tail || term.runtime.message || '等待输出…'}</div>
              </div>
            )
          })}
        </div>
      )}

      {monitors && monitors.length > 0 && (
        <div className="flow-run-node-chips">
          {monitors.map(({ term }) => (
            <button
              key={term.id}
              type="button"
              className="flow-run-node-chip is-term"
              title={`打开「${term.profileLabel ?? term.cli}」的执行终端`}
              onClick={(e) => {
                e.stopPropagation()
                onOpenTerminal(node.id, term.id)
              }}
            >
              <span className="flow-run-node-chip-icon" aria-hidden="true">⌨</span>
              <span className="flow-run-node-chip-text">{term.profileLabel ?? term.cli}</span>
            </button>
          ))}
        </div>
      )}

      {(run?.attempts ?? 0) > 1 && (
        <div className="flow-run-node-rounds">
          <button
            type="button"
            className="flow-run-rounds-badge"
            title="查看这个节点每一轮的产出"
            onClick={(e) => {
              e.stopPropagation()
              onOpenRounds(node.id)
            }}
          >
            共 {run?.attempts} 轮
          </button>
        </div>
      )}

      {resultFiles.length > 0 && (
        <div
          className="flow-run-node-chips is-docs"
          // 文档多时自己滚动；滚轮是否交给画布由画布容器的原生监听统一判断
        >
          {resultFiles.map((file) => (
            <button
              key={file}
              type="button"
              className="flow-run-node-chip is-doc"
              title={`打开产出文档：${file}`}
              onClick={(e) => {
                e.stopPropagation()
                onOpenDoc(file)
              }}
            >
              <span className="flow-run-node-chip-icon" aria-hidden="true">📄</span>
              <span className="flow-run-node-chip-text">{file.split(/[\\/]/).pop() || file}</span>
            </button>
          ))}
        </div>
      )}

      <div className="flow-run-node-foot">
        <span className={`flow-runner-node-badge status-${status}`}>{STATUS_LABELS[status]}</span>
        {node.kind === 'judge' && (run?.judgeRuns ?? 0) > 0 && (
          <span
            className={`flow-run-judge-count ${live ? 'is-live' : ''}`}
            title={`当前判断 ${run?.judgeRuns} / ${judgeLimit} 次`}
          >
            判断 {run?.judgeRuns}/{judgeLimit}
          </span>
        )}
        {run?.judgeVerdict && (
          <span className={`flow-run-verdict is-${run.judgeVerdict}`}>
            {run.judgeVerdict === 'pass' ? '通过' : '不通过'}
          </span>
        )}
        {duration && <span className="flow-runner-node-time">{duration}</span>}
        {isCurrent && live && <span className="flow-run-node-live">当前</span>}
        {isCurrent && stale && (
          <span className="flow-run-node-live" title="历史回放：这条编排上次停在这个节点">
            上次停在这里
          </span>
        )}
      </div>
    </div>
  )
})

export default RunNodeCard
