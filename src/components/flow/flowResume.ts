/**
 * 运行页跨组件、跨挂载期的会话级状态：
 * - 画布上的选中态与右侧终端抽屉，切走再回来要保持；
 * - 历史详情里点「恢复会话并继续 / 重试」后要等实时画布挂载再消费一次。
 * 都属于「一次会话一份」的模块级缓存，不属于任何单个组件的生命周期。
 */

/** 历史回放里可执行的恢复动作：继续推进当前节点，或重试失败节点 */
export type ArchivedResumeAction = 'resume' | 'retry'

/** 运行页上一个会话的选中态：选中的节点 + 右栏打开的气泡 + 右侧终端抽屉里打开的终端 */
export interface RunnerSelection {
  nodeId: string | null
  /** 选中的气泡：右栏优先展示气泡属性栏；气泡被裁剪后自动回退到节点详情 */
  bubbleId?: string | null
  termId: string | null
}

/**
 * 选中态按会话存到模块里，不跟着组件卸载一起丢：
 * 切到别的任务、关掉终端抽屉再回来，仍然停在同一个节点上，不用重新点一次。
 */
const selectionBySession = new Map<string, RunnerSelection>()

export function readSelection(sessionId: string): RunnerSelection {
  return selectionBySession.get(sessionId) ?? { nodeId: null, termId: null }
}

export function writeSelection(sessionId: string, patch: Partial<RunnerSelection>): void {
  selectionBySession.set(sessionId, { ...readSelection(sessionId), ...patch })
}

/**
 * 历史详情里点「恢复会话并继续 / 重试」：会话恢复是跨页面的事，先把要做的动作按 workspaceSessionId 记下来，
 * 等实时运行画布挂载后消费一次。运行态按 workspaceSessionId 落盘，resume 换了 pty id 也能对上。
 * nodeId 只用于核对恢复后的当前节点，避免动作落到别的节点上。
 */
export interface PendingResumeAction {
  action: ArchivedResumeAction
  nodeId: string | null
  at: number
}

const pendingResumeBySession = new Map<string, PendingResumeAction>()
const PENDING_RESUME_TTL_MS = 3 * 60 * 1000

export function markFlowResumeAction(
  workspaceSessionId: string,
  action: ArchivedResumeAction,
  nodeId?: string | null
): void {
  if (!workspaceSessionId) return
  pendingResumeBySession.set(workspaceSessionId, { action, nodeId: nodeId || null, at: Date.now() })
}

export function takeFlowResumeAction(workspaceSessionId: string): PendingResumeAction | null {
  const hit = pendingResumeBySession.get(workspaceSessionId)
  if (!hit) return null
  pendingResumeBySession.delete(workspaceSessionId)
  return Date.now() - hit.at > PENDING_RESUME_TTL_MS ? null : hit
}
