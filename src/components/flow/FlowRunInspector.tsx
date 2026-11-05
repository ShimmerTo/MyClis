import { useEffect, useRef } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type {
  CliConfig,
  CliStatus,
  FlowBubble,
  FlowControlAction,
  FlowNode,
  FlowNodeRun,
  FlowNodeStatus,
  FlowRound,
  FlowRunState,
  SessionSummary
} from '@shared/types'
import { judgeMaxRuns, referencesOf } from '@shared/flow'
import { profileFullLabel } from '@shared/profile'
import { PHASE_LABEL } from '../../display'
import { BubbleCard } from './BubbleCard'
import { FlowBubbleInspector } from './FlowBubbleInspector'
import { isLatestRoundBubble } from './bubbleMeta'
import { EntryPromptView } from './entryPrompt'
import type { EntryFileState } from './entryPrompt'
import { TaskDocText } from './TaskDocText'
import { KIND_NAMES, STATUS_LABELS, defaultNodeSummary, formatDuration, formatRoundTime } from './nodeMeta'
import type { ArchivedResumeAction } from './flowResume'
import { SelectCombo } from '../SelectCombo'

/** 引用前序产出在运行态里的真实文件：按 nodeId + targetId 取最近一轮的产出路径 */
function referenceDocs(runState: FlowRunState, node: FlowNode): Array<{ key: string; path: string }> {
  return referencesOf(node)
    .map((ref) => ({
      key: ref.nodeId + ':' + ref.targetId,
      path: runState.nodes?.[ref.nodeId]?.resultFilesByTarget?.[ref.targetId] ?? ''
    }))
    .filter((item) => Boolean(item.path))
}

/** 运行态与整体控制：整条编排层面的事实，和选中哪个节点无关 */
export interface FlowRunInspectorRun {
  runState: FlowRunState
  archived: boolean
  archivedIncomplete: boolean
  archivedAction: ArchivedResumeAction | null
  resumeUnavailable: string
  currentNode?: FlowNode
  currentNodeRun?: FlowNodeRun
  totalNodes: number
  finishedNodes: number
  canInterrupt: boolean
  canResume: boolean
  canRetry: boolean
  canSkip: boolean
  entry: { state: EntryFileState; reload: () => void; workDir?: string }
  entryText?: string
  flowTask: string
}

/** 当前选中节点的展示数据 */
export interface FlowRunInspectorSelection {
  selectedNode: FlowNode | null
  selectedRun?: FlowNodeRun
  selectedStatus: FlowNodeStatus
  selectedRounds: FlowRound[]
  selectedAttempts: number
  nodeBubbles: FlowBubble[]
  bubbleLogOpen: boolean
  /** 正在应答的气泡：按钮置灰 */
  bubbleBusyId: string | null
  /** 选中的气泡：有值时右栏优先展示气泡属性栏 */
  selectedBubble: FlowBubble | null
  /** 选中气泡所属节点的超时顺延状态 */
  selectedBubbleHoldActive: boolean
  /** 选中气泡的发起终端是否还活着 */
  selectedBubbleTermAlive: boolean
  nodeTerminals: SessionSummary[]
  drawerTermId: string | null
  /** 轮次徽章点击序号：每次自增都把产出区滚进视野 */
  roundsFocus: number
}

/** 运行详情里能触发的动作 */
export interface FlowRunInspectorActions {
  onResumeSession?: () => void
  resumeFromArchive: (action: ArchivedResumeAction, nodeId?: string | null) => void
  handleControl: (action: FlowControlAction) => void
  changeTargetProfile: (index: number, profileId: string) => void
  openResultFile: (path: string) => void
  setBubbleLogOpen: Dispatch<SetStateAction<boolean>>
  answerBubble: (bubble: FlowBubble, action: 'answer' | 'dismiss', optionId?: string) => void
  setSelectedNodeId: (id: string | null) => void
  /** 打开气泡属性栏（同时选中所属节点） */
  selectBubble: (bubbleId: string) => void
  /** 从气泡属性栏回到节点详情 */
  clearBubble: () => void
  hideStaleHint: (bubbleId: string) => void
  setDrawerTermId: (id: string | null) => void
}

export interface FlowRunInspectorProps {
  run: FlowRunInspectorRun
  selection: FlowRunInspectorSelection
  actions: FlowRunInspectorActions
  profiles: CliConfig[]
  clis: CliStatus[]
  selectedJudgeProfile?: CliConfig
  configLocked: boolean
}

/** 右侧运行详情：状态、产出、节点配置与运行控制；画布只负责选中，详情面板独立维护 */
export function FlowRunInspector({
  run: {
    runState,
    archived,
    archivedIncomplete,
    archivedAction,
    resumeUnavailable,
    currentNode,
    currentNodeRun,
    totalNodes,
    finishedNodes,
    canInterrupt,
    canResume,
    canRetry,
    canSkip,
    entry,
    entryText,
    flowTask
  },
  selection: {
    selectedNode,
    selectedRun,
    selectedStatus,
    selectedRounds,
    selectedAttempts,
    nodeBubbles,
    bubbleLogOpen,
    bubbleBusyId,
    selectedBubble,
    selectedBubbleHoldActive,
    selectedBubbleTermAlive,
    nodeTerminals,
    drawerTermId,
    roundsFocus
  },
  actions: {
    onResumeSession,
    resumeFromArchive,
    handleControl,
    changeTargetProfile,
    openResultFile,
    setBubbleLogOpen,
    answerBubble,
    setSelectedNodeId,
    selectBubble,
    clearBubble,
    hideStaleHint,
    setDrawerTermId
  },
  profiles,
  clis,
  selectedJudgeProfile,
  configLocked
}: FlowRunInspectorProps): JSX.Element {
  // 轮次徽章在画布上，产出区在本面板里：面板自己滚，不把 DOM ref 当 prop 穿过边界
  const roundsRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!roundsFocus) return
    const raf = requestAnimationFrame(() =>
      roundsRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    )
    return () => cancelAnimationFrame(raf)
  }, [roundsFocus])

  // 引用了哪些前序产出 → 运行态里的真实文件；点开就能在面板里看全文
  const referencedDocs = selectedNode ? referenceDocs(runState, selectedNode) : []

  // 选中气泡时整栏切成气泡属性栏：气泡的全部信息与选项都在这里，返回按钮回到节点详情
  if (selectedBubble) {
    return (
      <FlowBubbleInspector
        bubble={selectedBubble}
        nodeTitle={selectedNode?.title ?? selectedBubble.nodeId}
        nodeRun={selectedRun}
        archived={archived}
        holdActive={selectedBubbleHoldActive}
        busy={bubbleBusyId === selectedBubble.id}
        termAlive={selectedBubbleTermAlive}
        onAnswer={answerBubble}
        onBackToNode={clearBubble}
        onOpenTerminal={setDrawerTermId}
        onHide={hideStaleHint}
      />
    )
  }

  return (
        <aside className="flow-inspector flow-runner-inspector">
          {!selectedNode ? (
            <>
              <div className="flow-inspector-head">
                <h3>运行详情</h3>
              </div>
              <p className="flow-inspector-hint">点击画布中的节点，查看它的运行状态、执行终端、节点配置与可执行操作。</p>
              <div className="flow-field-group">
                <label className="flow-field-label">本次进度</label>
                <div className="flow-run-stats">
                  <div className="flow-run-stat">
                    <span className="flow-run-stat-value">{finishedNodes}</span>
                    <span className="flow-run-stat-label">已完成节点</span>
                  </div>
                  <div className="flow-run-stat">
                    <span className="flow-run-stat-value">{Math.max(0, totalNodes - finishedNodes)}</span>
                    <span className="flow-run-stat-label">待推进</span>
                  </div>
                  <div className="flow-run-stat">
                    <span className="flow-run-stat-value">{totalNodes}</span>
                    <span className="flow-run-stat-label">总节点</span>
                  </div>
                </div>
              </div>
              {currentNode && (
                <div className="flow-field-group">
                  <label className="flow-field-label">当前节点</label>
                  <div className="flow-field-static">{currentNode.title}</div>
                </div>
              )}
              {/* 历史回放里编排还没走完：不选中节点也能直接恢复会话接着跑 */}
              {archivedIncomplete && (
                <div className="flow-field-group flow-runner-controls">
                  <label className="flow-field-label">运行控制</label>
                  <div className="flow-runner-node-actions">
                    <button
                      type="button"
                      className="flow-btn flow-btn-sm"
                      disabled={!onResumeSession}
                      onClick={() => resumeFromArchive('resume', runState.currentNodeId ?? null)}
                      title={
                        onResumeSession
                          ? '恢复这条编排会话，并从上次停下的节点继续'
                          : resumeUnavailable
                      }
                    >
                      恢复会话并继续
                    </button>
                  </div>
                  <div className="flow-inspector-hint">
                    {onResumeSession
                      ? `本次编排上次没有正常结束${currentNode ? `，停在「${currentNode.title}」` : ''}；恢复会话后会沿用原对话接着推进。`
                      : `本次编排上次没有正常结束；${resumeUnavailable}，现在只能查看运行记录。`}
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="flow-inspector-head">
                <h3>{selectedNode.title}</h3>
                <span className={`flow-node-badge kind-${selectedNode.kind}`}>{KIND_NAMES[selectedNode.kind]}</span>
              </div>

              <div className="flow-field-group">
                <label className="flow-field-label">运行状态</label>
                <div className="flow-run-status-row">
                  <span className={`flow-runner-node-badge status-${selectedStatus}`}>
                    {STATUS_LABELS[selectedStatus]}
                  </span>
                  {selectedRun?.startedAt && (
                    <span className="flow-runner-node-time">
                      {formatDuration(selectedRun.startedAt, selectedRun.endedAt)}
                    </span>
                  )}
                </div>
                {(runState.bubbles ?? []).some(
                  (bubble) => bubble.nodeId === selectedNode.id && bubble.kind === 'confirm' && bubble.status === 'pending'
                ) && (
                  <div className="flow-inspector-hint">
                    {runState.bubbleHoldActive?.includes(selectedNode.id)
                      ? '超时计时暂停中：有确认气泡在等待应答'
                      : '顺延额度已用尽，超时计时继续'}
                  </div>
                )}
              </div>

              {selectedRun?.message && (
                <div className="flow-field-group">
                  <label className="flow-field-label">进展</label>
                  <div className="flow-runner-node-msg">{selectedRun.message}</div>
                </div>
              )}

              {selectedRun?.error && (
                <div className="flow-runner-node-err">
                  <span className="flow-runner-node-err-title">错误：</span>
                  {selectedRun.error}
                </div>
              )}

              {!selectedRun?.message && !selectedRun?.error && (
                <div className="flow-field-group">
                  <label className="flow-field-label">说明</label>
                  <div className="flow-runner-node-msg">
                    {defaultNodeSummary(selectedNode, { text: entryText, task: flowTask })}
                  </div>
                </div>
              )}

              {/* 运行控制紧跟状态与错误：失败节点不用翻到面板底部才能找到重试；
                  实时运行态给完整入口，已结束但没走完的会话给「恢复会话并继续/重试」，不让节点成为死路 */}
              {!archived ? (
                <div className="flow-field-group flow-runner-controls">
                  <label className="flow-field-label">运行控制</label>
                  <div className="flow-runner-node-actions">
                    <button
                      type="button"
                      className="flow-btn flow-btn-sm"
                      disabled={!canInterrupt}
                      onClick={() => handleControl('interrupt')}
                      title="中断编排推进；已拉起的子终端保留"
                    >
                      中断
                    </button>
                    <button
                      type="button"
                      className="flow-btn flow-btn-sm"
                      disabled={!canResume}
                      onClick={() => handleControl('resume')}
                      title="继续执行编排 / 确认当前等待节点"
                    >
                      继续
                    </button>
                    <button
                      type="button"
                      className="flow-btn flow-btn-sm"
                      disabled={!canRetry}
                      onClick={() => handleControl('retry')}
                      title="重试当前失败的节点"
                    >
                      重试
                    </button>
                    <button
                      type="button"
                      className="flow-btn flow-btn-sm"
                      disabled={!canSkip}
                      onClick={() => handleControl('skip')}
                      title="跳过当前节点，进入下一个节点"
                    >
                      跳过
                    </button>
                  </div>
                  <div className="flow-runner-progress">
                    进度：{finishedNodes} / {totalNodes}
                    {currentNodeRun?.status === 'awaiting_user' ? ' · 等待确认' : ''}
                  </div>
                </div>
              ) : archivedIncomplete ? (
                <div className="flow-field-group flow-runner-controls">
                  <label className="flow-field-label">运行控制</label>
                  {archivedAction ? (
                    onResumeSession ? (
                      <div className="flow-runner-node-actions">
                        <button
                          type="button"
                          className="flow-btn flow-btn-sm"
                          onClick={() => resumeFromArchive(archivedAction, selectedNode?.id)}
                          title={
                            archivedAction === 'retry'
                              ? '恢复这条编排会话，并在实时画布里重试这个失败节点'
                              : selectedStatus === 'awaiting_user'
                                ? '恢复这条编排会话，确认当前等待节点并继续'
                                : '恢复这条编排会话，接着完成这个未收尾的节点'
                          }
                        >
                          {archivedAction === 'retry' ? '恢复会话并重试' : '恢复会话并继续'}
                        </button>
                      </div>
                    ) : (
                      <div className="flow-inspector-hint">
                        会话已结束，执行引擎已卸载；{resumeUnavailable}。
                        这个节点的历史轮次与错误仍可在这里查看。
                      </div>
                    )
                  ) : (
                    <>
                      <div className="flow-runner-node-actions">
                        <button
                          type="button"
                          className="flow-btn flow-btn-sm"
                          disabled={!onResumeSession}
                          onClick={() => resumeFromArchive('resume', runState.currentNodeId ?? null)}
                          title={
                            onResumeSession
                              ? '恢复这条编排会话，并从当前进度继续推进'
                              : resumeUnavailable
                          }
                        >
                          恢复会话并继续
                        </button>
                      </div>
                      <div className="flow-inspector-hint">
                        {selectedStatus === 'failed' ||
                        selectedStatus === 'running' ||
                        selectedStatus === 'awaiting_user' ? (
                          <>
                            该节点不是本次编排待推进的节点
                            {currentNode ? `（当前停在「${currentNode.title}」）` : ''}；恢复会话后会从当前进度继续，
                            本节点的历史轮次与错误仍可在这里查看。
                          </>
                        ) : selectedStatus === 'done' || selectedStatus === 'skipped' ? (
                          '该节点已经完成；本次编排还有节点没走完，恢复会话后会从当前进度继续。'
                        ) : (
                          <>
                            该节点尚未执行；恢复会话后会从
                            {currentNode ? `「${currentNode.title}」` : '当前进度'}继续，推进到这里时自动执行。
                          </>
                        )}
                      </div>
                    </>
                  )}
                  <div className="flow-runner-progress">
                    进度：{finishedNodes} / {totalNodes}
                    {archivedAction
                      ? ` · 恢复后自动${archivedAction === 'retry' ? '重试' : '继续'}这个节点`
                      : ''}
                  </div>
                </div>
              ) : null}

              {selectedNode && (selectedNode.kind === 'cli' || selectedNode.kind === 'judge' || selectedNode.kind === 'summary') && (
                <div className="flow-field-group flow-rounds" ref={roundsRef}>
                  <label className="flow-field-label">
                    产出与轮次{selectedAttempts > 0 ? `（共 ${selectedAttempts} 轮）` : ''}
                  </label>
                  {selectedRounds.length > 0 ? (
                    <>
                      {[...selectedRounds].reverse().map((round) => (
                        <div className="flow-round" key={round.attempt}>
                          <div className="flow-round-head">
                            <span className="flow-round-title">第 {round.attempt} 轮</span>
                            <span className="flow-round-time">{formatRoundTime(round.at)}</span>
                            {round.verdict && (
                              <span className={`flow-run-verdict is-${round.verdict}`}>
                                {round.verdict === 'pass' ? '通过' : '不通过'}
                              </span>
                            )}
                            {round.error && (
                              <span className="flow-round-failed" title={round.error}>
                                失败
                              </span>
                            )}
                          </div>
                          {round.error && <div className="flow-round-error">{round.error}</div>}
                          {round.files.length + round.autoFiles.length > 0 ? (
                            <div className="flow-runner-results-list">
                              {round.files.map((file) => {
                                const name = file.split(/[\\/]/).pop() || file
                                return (
                                  <button
                                    key={file}
                                    type="button"
                                    className="flow-runner-result-tag"
                                    onClick={() => openResultFile(file)}
                                    title={`点击打开产出文档：${file}`}
                                  >
                                    📄 {name}
                                  </button>
                                )
                              })}
                              {round.autoFiles.map((file) => {
                                const name = file.split(/[\\/]/).pop() || file
                                return (
                                  <button
                                    key={file}
                                    type="button"
                                    className="flow-runner-result-tag is-auto"
                                    onClick={() => openResultFile(file)}
                                    title={`该目标未设置输出文档，这是自动命名的运行结果：${file}`}
                                  >
                                    📄 {name}
                                  </button>
                                )
                              })}
                            </div>
                          ) : (
                            <div className="flow-inspector-hint">
                              {round.error ? '该轮没有产出' : '该轮没有产出文件'}
                            </div>
                          )}
                        </div>
                      ))}
                      {selectedRounds.some((round) => round.autoFiles.length > 0) && (
                        <p className="flow-inspector-hint">
                          未设置固定产出的目标按运行自动命名结果文件，只能查看、不能被后续节点引用。
                        </p>
                      )}
                    </>
                  ) : selectedRun?.resultFiles?.length || selectedRun?.autoResultFiles?.length ? (
                    <>
                      {!!selectedRun?.resultFiles?.length && (
                        <>
                          <div className="flow-runner-results-list">
                            {selectedRun.resultFiles.map((file) => {
                              const name = file.split(/[\\/]/).pop() || file
                              return (
                                <button
                                  key={file}
                                  type="button"
                                  className="flow-runner-result-tag"
                                  onClick={() => openResultFile(file)}
                                  title={`点击打开产出文档：${file}`}
                                >
                                  📄 {name}
                                </button>
                              )
                            })}
                          </div>
                        </>
                      )}
                      {!!selectedRun?.autoResultFiles?.length && (
                        <>
                          <label className="flow-field-label">
                            运行结果（{selectedRun.autoResultFiles.length}）
                          </label>
                          <div className="flow-runner-results-list">
                            {selectedRun.autoResultFiles.map((file) => {
                              const name = file.split(/[\\/]/).pop() || file
                              return (
                                <button
                                  key={file}
                                  type="button"
                                  className="flow-runner-result-tag is-auto"
                                  onClick={() => openResultFile(file)}
                                  title={`该目标未设置输出文档，这是自动命名的运行结果：${file}`}
                                >
                                  📄 {name}
                                </button>
                              )
                            })}
                          </div>
                          <p className="flow-inspector-hint">
                            这些目标没有设置固定产出文档，结果文件按运行自动命名，不能被后续节点引用。
                          </p>
                        </>
                      )}
                    </>
                  ) : (
                    <div className="flow-inspector-hint">本节点尚未产生固定产出</div>
                  )}
                </div>
              )}

              {/* 气泡记录：展示该节点的全部气泡（引擎总量上限 50），点击任意一条打开气泡属性栏 */}
              {selectedNode && nodeBubbles.length > 0 && (
                <div className="flow-field-group">
                  <button
                    type="button"
                    className={`flow-bubble-log-toggle${bubbleLogOpen ? ' is-open' : ''}`}
                    onClick={() => setBubbleLogOpen((open) => !open)}
                  >
                    <span>气泡记录（{nodeBubbles.length}）</span>
                    <span className="flow-bubble-log-caret">{bubbleLogOpen ? '收起' : '展开'}</span>
                  </button>
                  {bubbleLogOpen && (
                    <div className="flow-bubble-log">
                      {nodeBubbles.map((bubble) => (
                        <BubbleCard
                          key={bubble.id}
                          bubble={bubble}
                          archived={archived}
                          holdActive={bubble.kind === 'confirm' && Boolean(runState.bubbleHoldActive?.includes(bubble.nodeId))}
                          busy={bubbleBusyId === bubble.id}
                          latestRound={isLatestRoundBubble(bubble, selectedRun)}
                          compact
                          onAnswer={answerBubble}
                          onSelect={setSelectedNodeId}
                          onSelectBubble={selectBubble}
                          onHide={hideStaleHint}
                        />
                      ))}
                    </div>
                  )}
                  <p className="flow-inspector-hint">
                    气泡由运行中的 CLI 通过协议上报：确认气泡需要你拍板，提示气泡只告知关键结论。
                  </p>
                </div>
              )}

              {/* 开始节点的入口提示词单独成组，放在节点配置之前 */}
              {selectedNode.kind === 'start' && (
                <div className="flow-field-group">
                  <label className="flow-field-label">入口提示词</label>
                  <EntryPromptView
                    state={entry.state}
                    reload={entry.reload}
                    title={flowTask || '入口提示词'}
                    emptyHint="未记录入口提示词"
                    // 没有入口正文不是错误：与团队一致显示缺省态，不弹红色错误
                    preferFallbackOnError
                    workDir={entry.workDir ?? runState.workDir}
                  />
                </div>
              )}

              {/* 节点配置：CLI 执行节点可运行期更换档案，目标数量固定不可删除 */}
              <div className="flow-field-group">
                <label className="flow-field-label">节点配置</label>
                {selectedNode.kind === 'cli' ? (
                  <>
                    <div className="flow-field-static">
                      {selectedNode.cli?.readOnly ? '只读检查，不改业务代码' : '允许改动代码'} ·{' '}
                      {selectedNode.cli?.targets.length ?? 0} 个执行目标
                    </div>
                    {(selectedNode.cli?.targets ?? []).map((target, index) => {
                      const usedByOthers = new Set(
                        (selectedNode.cli?.targets ?? [])
                          .filter((_, i) => i !== index)
                          .map((item) => item.profileId)
                      )
                      const missing = !profiles.some((profile) => profile.id === target.profileId)
                      return (
                        <div className="flow-runner-target" key={target.id}>
                          <div className="flow-runner-target-head">
                            <span className="flow-runner-target-seq">#{index + 1}</span>
                            <SelectCombo
                              className="flow-runner-target-select"
                              variant="compact"
                              value={target.profileId}
                              disabled={configLocked}
                              title={
                                configLocked
                                  ? archived
                                    ? '历史记录只读，不能更换执行 CLI'
                                    : '节点正在执行，请先中断后再修改'
                                  : '更换该目标使用的 CLI 类型与权限档案'
                              }
                              onChange={(val) => changeTargetProfile(index, val)}
                              options={[
                                ...(missing
                                  ? [{ value: target.profileId, label: `档案已失效：${target.profileId}` }]
                                  : []),
                                ...profiles.map((profile) => ({
                                  value: profile.id,
                                  label: `${profileFullLabel(profile, clis)}${clis.some((status) => status.id === profile.cli && status.installed) ? '' : '（未安装）'}`,
                                  disabled: usedByOthers.has(profile.id)
                                }))
                              ]}
                            />
                          </div>
                          <div className="flow-runner-target-prompt">{target.prompt}</div>
                          {!!target.promptRefs?.length && (
                            <div className="flow-runner-target-output">
                              引用知识：{target.promptRefs.join('、')}（执行时自动内联全文）
                            </div>
                          )}
                          {target.outputFile && (
                            <div className="flow-runner-target-output">固定产出：{target.outputFile}</div>
                          )}
                        </div>
                      )
                    })}
                    <p className="flow-inspector-hint">
                      下拉里选的是执行该目标的 CLI 类型与权限档案，可直接换成其它 CLI；
                      只能更换档案，不能增加或删除执行目标
                      {configLocked
                        ? archived
                          ? '；历史记录只读，不能更换。'
                          : '；节点执行中不可修改，请先中断。'
                        : '。'}
                    </p>
                    {referencesOf(selectedNode).length > 0 && (
                      <div className="flow-runner-target-output">
                        引用前序产出 {referencesOf(selectedNode).length} 份，随任务一并交给子 CLI 阅读：
                        {referencedDocs.length > 0 ? (
                          <div className="flow-runner-ref-docs">
                            {referencedDocs.map((doc) => (
                              <TaskDocText
                                key={doc.key}
                                text={doc.path}
                                workDir={runState.workDir}
                                className="flow-runner-ref-doc"
                              />
                            ))}
                          </div>
                        ) : (
                          '前序节点还没产出文档，执行到这里时再读取。'
                        )}
                      </div>
                    )}
                  </>
                ) : selectedNode.kind === 'judge' ? (
                  <>
                    <div className="flow-field-static">
                      按提示词判定 · 最多 {judgeMaxRuns(selectedNode.judge)} 次
                      {selectedRun?.judgeRuns !== undefined
                        ? ` · 当前判断 ${selectedRun.judgeRuns} / ${judgeMaxRuns(selectedNode.judge)} 次`
                        : ''}
                    </div>
                    <div className="flow-runner-target">
                      <div className="flow-runner-target-head">
                        <span className="flow-runner-target-seq">CLI</span>
                        <span className="flow-runner-target-select is-static">
                          {selectedJudgeProfile
                            ? profileFullLabel(selectedJudgeProfile, clis)
                            : selectedNode.judge?.profileId || '未指定判断 CLI'}
                        </span>
                      </div>
                      <div className="flow-runner-target-prompt">
                        {selectedNode.judge?.prompt || '未填写判断提示词'}
                      </div>
                      {!!selectedNode.judge?.promptRefs?.length && (
                        <div className="flow-runner-target-output">
                          引用知识：{selectedNode.judge.promptRefs.join('、')}（执行时自动内联全文）
                        </div>
                      )}
                      <div className="flow-runner-target-output">
                        引用前序产出 {referencesOf(selectedNode).length} 份 · 通过 / 不通过两个出口
                        {referencedDocs.length > 0 && (
                          <div className="flow-runner-ref-docs">
                            {referencedDocs.map((doc) => (
                              <TaskDocText
                                key={doc.key}
                                text={doc.path}
                                workDir={runState.workDir}
                                className="flow-runner-ref-doc"
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                    {selectedRun?.judgeVerdict && (
                      <div className="flow-runner-target-output">
                        最近结论：{selectedRun.judgeVerdict === 'pass' ? '通过' : '不通过'}
                      </div>
                    )}
                  </>
                ) : selectedNode.kind === 'confirm' ? (
                  <div className="flow-runner-node-msg">{selectedNode.confirm?.question || '未填写确认文案'}</div>
                ) : selectedNode.kind === 'summary' ? (
                  <div className="flow-runner-node-msg">{selectedNode.summary?.prompt || '未填写总结提示词'}</div>
                ) : selectedNode.kind === 'start' ? (
                  <div className="flow-field-static">流程入口节点，没有执行配置；入口提示词见上方「入口提示词」。</div>
                ) : (
                  <div className="flow-field-static">流程出口节点，没有执行配置</div>
                )}
              </div>

            </>
          )}

          {/* 该节点拉起的执行终端固定在右侧栏底部：点击后在上方抽屉里直接操作 */}
          {!archived && selectedNode && (
            <div className="flow-field-group flow-runner-terminals">
              <label className="flow-field-label">执行终端（{nodeTerminals.length}）</label>
              {selectedRun?.runId ? (
                nodeTerminals.length > 0 ? (
                  <div className="flow-runner-terminal-list">
                    {nodeTerminals.map((term) => (
                      <button
                        key={term.id}
                        type="button"
                        className={`flow-runner-terminal ${term.id === drawerTermId ? 'on' : ''}`}
                        onClick={() => setDrawerTermId(term.id)}
                        title={`打开 ${term.profileLabel ?? term.cli} 的终端`}
                      >
                        <span className={`status-dot ${term.runtime.phase}`} />
                        <span className="flow-runner-terminal-name">
                          {term.profileLabel ?? term.cli}
                        </span>
                        <span className="flow-runner-terminal-meta">
                          {PHASE_LABEL[term.runtime.phase] ?? term.runtime.phase}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="flow-inspector-hint">该节点的执行终端已结束，可在「查看终端」里找到历史记录。</div>
                )
              ) : (
                <div className="flow-inspector-hint">节点拉起子任务后，这里会列出它的执行终端。</div>
              )}
              <p className="flow-inspector-hint">
                主终端只负责编排调度与总结，不执行节点任务；节点里每个执行目标都会拉起一个子终端，
                所以「主终端 + 子终端」会同时存在。
              </p>
            </div>
          )}
        </aside>
  )
}
