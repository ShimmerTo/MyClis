import type { FlowBubble, FlowNodeRun } from '@shared/types'
import { MarkdownView } from '../MarkdownView'
import {
  BUBBLE_KIND_LABELS,
  BUBBLE_STALE_REASONS,
  bubbleStatusLabel,
  formatBubbleTime,
  isLatestRoundBubble
} from './bubbleMeta'

export interface FlowBubbleInspectorProps {
  bubble: FlowBubble
  nodeTitle: string
  nodeRun?: FlowNodeRun
  archived: boolean
  /** 该节点的超时计时正被这条待确认气泡顺延 */
  holdActive: boolean
  busy: boolean
  /** 发起终端是否还活着：已结束的只能看记录 */
  termAlive: boolean
  onAnswer: (bubble: FlowBubble, action: 'answer' | 'dismiss', optionId?: string) => void
  /** 返回所属节点的运行详情 */
  onBackToNode: () => void
  onOpenTerminal?: (termId: string) => void
  /** stale 提示气泡的本地收起 */
  onHide?: (bubbleId: string) => void
}

/**
 * 气泡属性栏：把一条气泡的全部信息摊平展示，待确认的选项可以直接在右栏点。
 * 与画布共用同一套应答动作（flowBubbles.answerBubble），只读/忙碌的禁用规则也与画布一致。
 */
export function FlowBubbleInspector({
  bubble,
  nodeTitle,
  nodeRun,
  archived,
  holdActive,
  busy,
  termAlive,
  onAnswer,
  onBackToNode,
  onOpenTerminal,
  onHide
}: FlowBubbleInspectorProps): JSX.Element {
  const pending = bubble.status === 'pending'
  const canAct = pending && !archived
  const latest = Boolean(nodeRun) && isLatestRoundBubble(bubble, nodeRun)
  const termId = bubble.termId
  const staleReason = bubble.staleReason
    ? BUBBLE_STALE_REASONS[bubble.staleReason] ?? bubble.staleReason
    : '原因不明'

  return (
    <aside className="flow-inspector flow-runner-inspector">
      <div className="flow-inspector-head">
        <h3>气泡详情</h3>
        <span className={`flow-bubble-detail-status is-${bubble.status}`}>
          {bubbleStatusLabel(bubble)}
        </span>
      </div>

      <div className="flow-field-group">
        <label className="flow-field-label">类型</label>
        <div className="flow-bubble-detail-row">
          <span className={`flow-bubble-kind is-${bubble.kind} is-${bubble.status}`}>
            {BUBBLE_KIND_LABELS[bubble.kind]}
          </span>
          {latest && <span className="flow-bubble-detail-tag">{nodeRun?.status === 'running' ? '本轮' : '最后一轮'}</span>}
        </div>
      </div>

      <div className="flow-field-group">
        <label className="flow-field-label">所属节点</label>
        <button
          type="button"
          className="flow-bubble-detail-link"
          title="返回该节点的运行详情"
          onClick={onBackToNode}
        >
          ← {nodeTitle || bubble.nodeId}
        </button>
      </div>

      <div className="flow-field-group">
        <label className="flow-field-label">发起 CLI</label>
        <div className="flow-field-static">
          {bubble.profileLabel} · {bubble.origin === 'main' ? '主终端' : '节点子终端'}
        </div>
        {termId && onOpenTerminal && (
          <button
            type="button"
            className="flow-btn flow-btn-sm"
            disabled={!termAlive}
            title={termAlive ? '在右侧抽屉里打开发起气泡的终端' : '发起终端已结束，只能查看记录'}
            onClick={() => onOpenTerminal(termId)}
          >
            {termAlive ? '打开终端' : '终端已结束'}
          </button>
        )}
      </div>

      <div className="flow-field-group">
        <label className="flow-field-label">元信息</label>
        <div className="flow-bubble-detail-meta">
          <span>轮次：{bubble.attempt ? `第 ${bubble.attempt} 轮` : '—'}</span>
          <span>创建：{formatBubbleTime(bubble.createdAt)}</span>
          <span>应答：{formatBubbleTime(bubble.answeredAt)}</span>
          {bubble.kind === 'confirm' && (
            <span>
              回灌：
              {bubble.notifiedAt ? '已回灌给 CLI' : bubble.answeredAt ? '尚未回灌' : '—'}
            </span>
          )}
          {/* hint 是单向告知，失效原因对它没有意义：只保留淡色状态，不再解释「节点已结束」 */}
          {bubble.status === 'stale' && bubble.kind !== 'hint' && <span>失效原因：{staleReason}</span>}
        </div>
      </div>

      <div className="flow-field-group">
        <label className="flow-field-label">正文</label>
        <MarkdownView text={bubble.text} className="flow-bubble-detail-text" />
      </div>

      {bubble.kind === 'confirm' && (
        <div className="flow-field-group">
          <label className="flow-field-label">选项</label>
          <div className="flow-bubble-detail-options">
            {(bubble.options ?? []).map((option) => {
              const chosen = bubble.answerOptionId === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  className={`flow-bubble-detail-option${chosen ? ' is-chosen' : ''}`}
                  disabled={!canAct || busy}
                  title={
                    canAct
                      ? `选择「${option.label}」`
                      : bubble.status === 'pending'
                        ? '历史记录只读，不能应答'
                        : chosen
                          ? '你当时选择了这一项'
                          : '这条气泡已经处理过了'
                  }
                  onClick={() => onAnswer(bubble, 'answer', option.id)}
                >
                  {option.label}
                  {chosen ? ' · 已选' : ''}
                </button>
              )
            })}
          </div>
          {pending && (
            <div className="flow-inspector-hint">
              {archived
                ? '历史记录只读'
                : holdActive
                  ? '等待确认 · 该节点超时计时已暂停（最长 30 分钟）'
                  : '等待确认 · 顺延额度已用尽，超时计时继续'}
            </div>
          )}
          {canAct && (
            <button
              type="button"
              className="flow-btn flow-btn-sm"
              disabled={busy}
              title="驳回这条确认气泡"
              onClick={() => onAnswer(bubble, 'dismiss')}
            >
              驳回
            </button>
          )}
        </div>
      )}

      {bubble.kind === 'hint' && (
        <div className="flow-field-group">
          <label className="flow-field-label">操作</label>
          {canAct && (
            <button
              type="button"
              className="flow-btn flow-btn-sm"
              disabled={busy}
              title="确认已知悉这条提示"
              onClick={() => onAnswer(bubble, 'dismiss')}
            >
              知道了
            </button>
          )}
          {bubble.status === 'stale' && onHide && (
            <button
              type="button"
              className="flow-btn flow-btn-sm"
              title="从画布上收起这条提示"
              onClick={() => onHide(bubble.id)}
            >
              收起提示
            </button>
          )}
          {!canAct && bubble.status !== 'stale' && <div className="flow-inspector-hint">这条提示已经处理过了</div>}
        </div>
      )}

      {bubble.status === 'answered' && (
        <div className="flow-bubble-result">
          {bubble.kind === 'hint'
            ? '已知悉'
            : `已选择：${bubble.answerLabel ?? bubble.answerOptionId ?? '—'}${bubble.notifiedAt ? ' · 已回灌给 CLI' : ''}`}
        </div>
      )}
      {bubble.status === 'dismissed' && (
        <div className="flow-bubble-result">{bubble.kind === 'hint' ? '已知悉' : '已驳回'}</div>
      )}
    </aside>
  )
}
