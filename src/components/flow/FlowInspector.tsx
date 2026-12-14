import { useEffect, useMemo, useState } from 'react'
import type { CliConfig, CliStatus, FlowBranch, FlowConfig, FlowDocRef, FlowEdge, FlowNode, PromptInfo } from '@shared/types'
import {
  DEFAULT_JUDGE_MAX_RUNS,
  defaultOutputFile,
  docLabelOfTarget,
  hasFixedOutput,
  JUDGE_FAIL_LINE,
  JUDGE_PASS_LINE,
  judgeMaxRuns,
  referencesOf,
  upstreamIds
} from '@shared/flow'
import { profileFullLabel } from '@shared/profile'
import { ipcErrorText } from '../../notes'
import { generateFlowId } from './useFlowGraph'
import { SelectCombo } from '../SelectCombo'
import { ContextWindowField } from '../ContextWindowField'

interface FlowInspectorProps {
  selectedNode: FlowNode | null
  selectedEdge: FlowEdge | null
  flow: FlowConfig
  cliConfigs: CliConfig[]
  clis: CliStatus[]
  onUpdateNode: (nodeId: string, patch: Partial<FlowNode>) => void
  onDeleteNode: (nodeId: string) => void
  onDeleteEdge: (edgeId: string) => void
  /** 移除某个执行目标；由外层统一做二次确认 */
  onRemoveTarget: (nodeId: string, targetId: string, label: string) => void
  onReorderSuccessor: (fromNodeId: string, edgeId: string, dir: 'up' | 'down') => void
  /** 切换判断节点出边的 pass / fail 分支 */
  onUpdateEdgeBranch: (edgeId: string, branch: FlowBranch) => void
}

/**
 * 执行次数上限输入：允许暂时清空再重填。
 * 受控 number 输入在清空时会被父组件立刻写回旧值，必须用本地文本态过渡，
 * 失焦或非法输入时再夹回 1–50。
 */
function MaxRunsInput({ value, onChange }: { value: number; onChange: (value: number) => void }): JSX.Element {
  const [text, setText] = useState(String(value))
  useEffect(() => {
    setText(String(value))
  }, [value])

  const clamp = (raw: string): number => {
    const parsed = Number.parseInt(raw, 10)
    return Number.isFinite(parsed) ? Math.min(50, judgeMaxRuns({ maxRuns: parsed })) : DEFAULT_JUDGE_MAX_RUNS
  }

  return (
    <input
      type="number"
      className="flow-input"
      min={1}
      max={50}
      value={text}
      onChange={(e) => {
        const raw = e.target.value
        setText(raw)
        // 清空时保留本地空串，等用户继续输入；有值且确实变了才同步给上层
        if (raw.trim() === '') return
        const next = clamp(raw)
        if (next !== value) onChange(next)
      }}
      onBlur={() => {
        const next = clamp(text)
        setText(String(next))
        if (next !== value) onChange(next)
      }}
    />
  )
}

export function FlowInspector({
  selectedNode,
  selectedEdge,
  flow,
  cliConfigs,
  clis,
  onUpdateNode,
  onDeleteNode,
  onDeleteEdge,
  onRemoveTarget,
  onReorderSuccessor,
  onUpdateEdgeBranch
}: FlowInspectorProps): JSX.Element {
  // 知识库里的文件列表：属性面板只负责选名字，正文由主进程在执行时读取
  const [prompts, setPrompts] = useState<PromptInfo[]>([])
  const [promptsLoaded, setPromptsLoaded] = useState(false)
  const [promptError, setPromptError] = useState('')

  useEffect(() => {
    let alive = true
    void window.clichilds
      .promptList()
      .then((list) => {
        if (alive) {
          setPrompts(list)
          setPromptsLoaded(true)
        }
      })
      .catch((err: unknown) => {
        if (alive) {
          setPromptError(ipcErrorText(err))
          setPromptsLoaded(false)
        }
      })
    return () => {
      alive = false
    }
  }, [])

  // 当前节点的所有出边（按 rank 排序）
  const successors = useMemo(() => {
    if (!selectedNode) return []
    return flow.edges
      .filter((e) => e.from === selectedNode.id)
      .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))
  }, [selectedNode, flow.edges])

  // 可引用的前序 CLI 节点：只有排在自己前面的节点才有产出可读；
  // 已失效的引用也要列出来（否则断开连线后引用看不见也取消不掉，保存会被永久拦住）
  const upstreamCliNodes = useMemo(() => {
    if (!selectedNode || (selectedNode.kind !== 'cli' && selectedNode.kind !== 'judge')) return []
    const upstream = upstreamIds(flow, selectedNode.id)
    const referenced = new Set(referencesOf(selectedNode).map((ref) => ref.nodeId))
    return flow.nodes.filter(
      (item) =>
        item.kind === 'cli' &&
        item.id !== selectedNode.id &&
        (upstream.has(item.id) || referenced.has(item.id))
    )
  }, [flow, selectedNode])

  // 判断节点的档案权限：引擎不会强制只读，选中危险权限时要如实提示
  const judgeRisk = useMemo(() => {
    if (!selectedNode || selectedNode.kind !== 'judge') return undefined
    const profile = cliConfigs.find((c) => c.id === selectedNode.judge?.profileId)
    if (!profile) return undefined
    const option = clis
      .find((status) => status.id === profile.cli)
      ?.permissionOptions.find((item) => item.id === profile.permissionMode)
    return { profile, option }
  }, [selectedNode, cliConfigs, clis])

  if (!selectedNode && !selectedEdge) {
    return (
      <aside className="flow-inspector flow-inspector-empty">
        <div className="flow-inspector-head">
          <h3>属性配置</h3>
        </div>
        <p className="flow-inspector-hint">点击画布中的节点或连线查看与编辑属性。</p>
      </aside>
    )
  }

  if (selectedEdge) {
    const fromNode = flow.nodes.find((n) => n.id === selectedEdge.from)
    const toNode = flow.nodes.find((n) => n.id === selectedEdge.to)
    return (
      <aside className="flow-inspector">
        <div className="flow-inspector-head">
          <h3>连线属性</h3>
        </div>
        <div className="flow-field-group">
          <label className="flow-field-label">起点节点</label>
          <div className="flow-field-static">{fromNode?.title || selectedEdge.from}</div>
        </div>
        <div className="flow-field-group">
          <label className="flow-field-label">终点节点</label>
          <div className="flow-field-static">{toNode?.title || selectedEdge.to}</div>
        </div>
        {fromNode?.kind === 'judge' ? (
          <div className="flow-field-group">
            <label className="flow-field-label">判断分支</label>
            <div className="flow-radio-group">
              {(['pass', 'fail'] as FlowBranch[]).map((branch) => (
                <label key={branch} className="flow-radio-label">
                  <input
                    type="radio"
                    name="flow-edge-branch"
                    checked={selectedEdge.branch === branch}
                    onChange={() => onUpdateEdgeBranch(selectedEdge.id, branch)}
                  />
                  <span>{branch === 'pass' ? '通过' : '不通过'}</span>
                </label>
              ))}
            </div>
            <p className="flow-field-hint">
              另一条出边会自动互换分支，保证「通过 / 不通过」各一条；改完请确认两条线的目标节点符合预期。
            </p>
          </div>
        ) : selectedEdge.branch ? (
          <div className="flow-field-group">
            <label className="flow-field-label">判断分支</label>
            <div className="flow-field-static">
              {fromNode?.title || selectedEdge.from} 判定「{selectedEdge.branch === 'pass' ? '通过' : '不通过'}」时走这条线
            </div>
          </div>
        ) : (
          <div className="flow-field-group">
            <label className="flow-field-label">后继顺序（Rank）</label>
            <div className="flow-field-static">第 {selectedEdge.rank} 顺位</div>
          </div>
        )}
        <div className="flow-danger-zone">
          <button
            type="button"
            className="flow-btn-danger"
            onClick={() => onDeleteEdge(selectedEdge.id)}
          >
            断开此连线
          </button>
        </div>
      </aside>
    )
  }

  const node = selectedNode!
  const isStartOrEnd = node.kind === 'start' || node.kind === 'end'
  // 所有 CLI 字段改动都经由这里合并：漏掉 references / outputFile 会让用户刚配好的引用被覆盖
  const updateCli = (patch: Partial<NonNullable<FlowNode['cli']>>): void => {
    onUpdateNode(node.id, {
      cli: { targets: [], readOnly: false, ...node.cli, ...patch }
    })
  }
  const updateJudge = (patch: Partial<NonNullable<FlowNode['judge']>>): void => {
    onUpdateNode(node.id, {
      judge: { profileId: '', prompt: '', ...node.judge, ...patch }
    })
  }

  // CLI 执行节点与判断节点共用同一套前序产出引用选择器
  const renderReferencePicker = (
    references: FlowDocRef[],
    onChange: (next: FlowDocRef[]) => void
  ): JSX.Element | null => {
    if (upstreamCliNodes.length === 0) return null
    return (
      <div className="flow-field-group">
        <label className="flow-field-label">引用前序产出（{references.length}）</label>
        <div className="flow-ref-list">
          {upstreamCliNodes.map((refNode) => {
            const targets = refNode.cli?.targets ?? []
            // 只把填了产出文档名的目标列为可引用项；未填写的仅在已被引用时保留，
            // 否则用户把文档名清空后引用会变成看不见也取消不了的死结
            const visibleTargets = targets.filter(
              (target) =>
                hasFixedOutput(target) ||
                references.some((ref) => ref.nodeId === refNode.id && ref.targetId === target.id)
            )
            const hiddenCount = targets.length - visibleTargets.length
            return (
              <div key={refNode.id} className="flow-ref-group">
                <div className="flow-ref-node-title">{refNode.title}</div>
                {targets.length === 0 ? (
                  <div className="flow-ref-empty">该节点还没有执行目标，暂无可引用文档</div>
                ) : visibleTargets.length === 0 ? (
                  <div className="flow-ref-empty">该节点的执行目标都没填产出文档名，暂无可引用文档</div>
                ) : (
                  <>
                    {visibleTargets.map((target) => {
                      const checked = references.some(
                        (ref) => ref.nodeId === refNode.id && ref.targetId === target.id
                      )
                      const profile = cliConfigs.find((c) => c.id === target.profileId)
                      const referable = hasFixedOutput(target)
                      return (
                        <label key={target.id} className={`flow-ref-item ${checked ? 'on' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              onChange(
                                checked
                                  ? references.filter(
                                      (ref) => !(ref.nodeId === refNode.id && ref.targetId === target.id)
                                    )
                                  : [...references, { nodeId: refNode.id, targetId: target.id }]
                              )
                            }}
                          />
                          <span
                            className={`flow-ref-doc ${referable ? '' : 'is-invalid'}`}
                            title={docLabelOfTarget(target)}
                          >
                            {docLabelOfTarget(target)}
                          </span>
                          <span className="flow-ref-cli">
                            {profile ? profileFullLabel(profile, clis) : '未指定 CLI'}
                          </span>
                        </label>
                      )
                    })}
                    {hiddenCount > 0 && (
                      <div className="flow-ref-empty">
                        另有 {hiddenCount} 个执行目标未填写产出文档名，不能引用
                      </div>
                    )}
                  </>
                )}
              </div>
            )
          })}
        </div>
        <p className="flow-field-hint">
          只有填写了产出文档名的执行目标才能被引用；勾选哪几份就引用哪几份，它们会随本节点的任务一起下发。
        </p>
      </div>
    )
  }

  // CLI 目标与判断节点共用的知识引用选择器：只保存文件名，执行时由主进程内联正文
  const renderPromptRefPicker = (
    refs: string[],
    onChange: (next: string[]) => void
  ): JSX.Element => {
    const lowerRefs = new Set(refs.map((ref) => ref.toLowerCase()))
    const available = prompts.filter((prompt) => !lowerRefs.has(prompt.name.toLowerCase()))
    // 列表未加载完成或读取失败时不做缺失判定，避免把全部引用误标成「已不存在」
    const canCheckMissing = promptsLoaded && !promptError
    const missing = canCheckMissing
      ? refs.filter((ref) => !prompts.some((prompt) => prompt.name.toLowerCase() === ref.toLowerCase()))
      : []
    return (
      <div className="flow-prompt-refs">
        <div className="flow-prompt-refs-head">
          <span>引用知识（{refs.length}）</span>
          <span className="flow-prompt-refs-hint">可只引用、正文留空；执行时自动内联全文，AI 无需再读文件</span>
        </div>
        {refs.length > 0 && (
          <div className="flow-prompt-ref-chips">
            {refs.map((ref) => {
              const stale = missing.includes(ref)
              return (
                <span
                  key={ref}
                  className={`flow-prompt-ref-chip${stale ? ' is-missing' : ''}`}
                  title={stale ? '知识文件不存在，执行会失败；请移除或到「知识库」重新创建' : ref}
                >
                  <span className="flow-prompt-ref-name">{ref.replace(/\.md$/i, '')}</span>
                  <button
                    type="button"
                    className="flow-prompt-ref-remove"
                    title="移除这条知识引用"
                    onClick={() => onChange(refs.filter((item) => item !== ref))}
                  >
                    ✕
                  </button>
                </span>
              )
            })}
          </div>
        )}
        <SelectCombo
          className="flow-select flow-select-sm"
          variant="compact"
          value=""
          disabled={prompts.length === 0}
          title={prompts.length === 0 ? '还没有知识，可到「知识库」新建' : '选择要引用的知识'}
          placeholder={
            promptError
              ? '读取知识列表失败'
              : prompts.length === 0
                ? '暂无知识，可到「知识库」新建'
                : '添加引用知识…'
          }
          onChange={(name) => {
            if (name) onChange([...refs, name])
          }}
          options={[
            {
              value: '',
              label: promptError
                ? '读取知识列表失败'
                : prompts.length === 0
                  ? '暂无知识，可到「知识库」新建'
                  : '添加引用知识…'
            },
            ...available.map((prompt) => ({
              value: prompt.name,
              label:
                prompt.tags.length > 0
                  ? `${prompt.name}（${prompt.tags.map((tag) => tag.name).join('、')}）`
                  : prompt.name
            }))
          ]}
        />
        {missing.length > 0 && (
          <p className="flow-prompt-refs-missing">
            有 {missing.length} 份知识已不存在，节点执行时会因此失败；请移除引用或重新创建同名文件。
          </p>
        )}
        {promptError && <p className="flow-prompt-refs-missing">读取知识列表失败：{promptError}</p>}
      </div>
    )
  }

  return (
    <aside className="flow-inspector">
      <div className="flow-inspector-head">
        <h3>{node.title}</h3>
        <span className={`flow-node-badge kind-${node.kind}`}>{node.kind.toUpperCase()}</span>
      </div>

      <div className="flow-field-group">
        <label className="flow-field-label">节点名称</label>
        <input
          type="text"
          className="flow-input"
          value={node.title}
          disabled={isStartOrEnd}
          onChange={(e) => onUpdateNode(node.id, { title: e.target.value })}
        />
      </div>

      {node.kind === 'start' && (
        <p className="flow-field-hint">
          开始节点只是流程入口：主 CLI 在启动编排时选择，执行从它的后继节点开始。
        </p>
      )}

      {node.kind === 'cli' && (
        <>
          <div className="flow-field-group">
            <label className="flow-field-label">执行方式</label>
            <div className="flow-radio-group">
              <label className="flow-radio-label">
                <input
                  type="radio"
                  name="cli-readonly"
                  checked={!node.cli?.readOnly}
                  onChange={() => updateCli({ readOnly: false })}
                />
                <span>允许改动代码（write）</span>
              </label>
              <label className="flow-radio-label">
                <input
                  type="radio"
                  name="cli-readonly"
                  checked={!!node.cli?.readOnly}
                  onChange={() => updateCli({ readOnly: true })}
                />
                <span>只读检查（review）</span>
              </label>
            </div>
            <p className="flow-field-hint">
              {node.cli?.readOnly
                ? '只读模式：子 CLI 只做审查不改动代码，生成检查报告。'
                : '写代码模式：允许子 CLI 修改范围内代码并带越界禁令。'}
            </p>
          </div>

          <div className="flow-field-group">
            <div className="flow-field-header">
              <label className="flow-field-label">
                执行 CLI 目标 ({node.cli?.targets?.length ?? 0}) · 下拉可切换 CLI 类型
              </label>
              <button
                type="button"
                className="flow-btn-sm"
                disabled={(node.cli?.targets?.length ?? 0) >= cliConfigs.length}
                onClick={() => {
                  const existingIds = new Set((node.cli?.targets ?? []).map((t) => t.profileId))
                  const unused = cliConfigs.find((c) => !existingIds.has(c.id))
                  const targetId = generateFlowId('tgt')
                  const newTarget = {
                    id: targetId,
                    profileId: unused?.id ?? '',
                    prompt: '请完成此步骤的检查或实现。',
                    outputFile: defaultOutputFile(node.title, targetId)
                  }
                  updateCli({ targets: [...(node.cli?.targets ?? []), newTarget] })
                }}
              >
                + 添加目标
              </button>
            </div>

            <div className="flow-target-list">
              {(node.cli?.targets ?? []).map((target, idx) => {
                const otherSelectedIds = new Set(
                  (node.cli?.targets ?? []).filter((_, i) => i !== idx).map((t) => t.profileId)
                )
                return (
                  <div key={target.id} className="flow-target-card">
                    <div className="flow-target-head">
                      <SelectCombo
                        className="flow-select flow-select-sm"
                        variant="compact"
                        value={target.profileId}
                        placeholder="选择 CLI 档案…"
                        onChange={(profileId) => {
                          const nextTargets = (node.cli?.targets ?? []).map((t, i) =>
                            i === idx ? { ...t, profileId } : t
                          )
                          updateCli({ targets: nextTargets })
                        }}
                        options={[
                          { value: '', label: '选择 CLI 档案…' },
                          ...cliConfigs.map((c) => ({
                            value: c.id,
                            label: `${profileFullLabel(c, clis)}${otherSelectedIds.has(c.id) ? ' (已选)' : ''}`,
                            disabled: otherSelectedIds.has(c.id)
                          }))
                        ]}
                      />
                      <button
                        type="button"
                        className="flow-btn-icon-del"
                        title="移除此目标"
                        onClick={() => {
                          const profile = cliConfigs.find((c) => c.id === target.profileId)
                          const label = profile ? profileFullLabel(profile, clis) : target.profileId || '未指定 CLI'
                          onRemoveTarget(node.id, target.id, label)
                        }}
                      >
                        ✕
                      </button>
                    </div>
                    <textarea
                      className="flow-textarea flow-textarea-sm"
                      placeholder="步骤提示词…（可留空，只引用下方提示词，执行时自动内联）"
                      rows={3}
                      value={target.prompt}
                      onChange={(e) => {
                        const nextTargets = (node.cli?.targets ?? []).map((t, i) =>
                          i === idx ? { ...t, prompt: e.target.value } : t
                        )
                        updateCli({ targets: nextTargets })
                      }}
                    />
                    {renderPromptRefPicker(target.promptRefs ?? [], (refs) => {
                      const nextTargets = (node.cli?.targets ?? []).map((t, i) =>
                        i === idx ? { ...t, promptRefs: refs.length > 0 ? refs : undefined } : t
                      )
                      updateCli({ targets: nextTargets })
                    })}
                    <input
                      type="text"
                      className="flow-input flow-input-sm"
                      placeholder="固定产出文档（默认自动命名，可改）"
                      title="只填文件名即可，执行时统一保存到本次任务目录"
                      value={target.outputFile ?? ''}
                      onChange={(e) => {
                        const nextTargets = (node.cli?.targets ?? []).map((t, i) =>
                          i === idx ? { ...t, outputFile: e.target.value } : t
                        )
                        updateCli({ targets: nextTargets })
                      }}
                    />
                    {(() => {
                      const profile = cliConfigs.find((c) => c.id === target.profileId)
                      const status = profile ? clis.find((c) => c.id === profile.cli) : undefined
                      const contextSpec = status?.contextWindow
                      if (!contextSpec) return null
                      return (
                        <div className="flow-tuning-field">
                          <span className="flow-tuning-label">上下文长度</span>
                          <ContextWindowField
                            value={target.contextWindow}
                            placeholder={
                              profile?.contextWindow
                                ? `跟随档案 ${profile.contextWindow}`
                                : contextSpec.placeholder
                            }
                            title={`${contextSpec.hint}；留空 = 跟随档案设置；右侧箭头可选常用值`}
                            footerHint="留空 = 跟随档案设置"
                            onCommit={(nextContextWindow) => {
                              const nextTargets = (node.cli?.targets ?? []).map((t, i) =>
                                i === idx ? { ...t, contextWindow: nextContextWindow } : t
                              )
                              updateCli({ targets: nextTargets })
                            }}
                          />
                          <span className="flow-tuning-unit">tokens</span>
                        </div>
                      )
                    })()}
                  </div>
                )
              })}
            </div>
            <p className="flow-field-hint">
              每个目标的下拉选的是执行该步骤的 CLI 类型与权限档案（Qoder / Codex / CodeBuddy / Pi 等），
              同一节点内不能重复选择同一档案；「执行方式」只决定任务按写代码还是只读检查下发，不会锁死 CLI 类型。
              产出文档默认自动命名并保存到本次任务目录（.clichilds/&lt;会话&gt;/flow）；留空则只保留自动时间戳结果，不能作为后续节点的引用文档。
            </p>
          </div>

          {renderReferencePicker(node.cli?.references ?? [], (references) => updateCli({ references }))}
        </>
      )}

      {node.kind === 'judge' && (
        <>
          <div className="flow-field-group">
            <label className="flow-field-label">判断 CLI</label>
            <SelectCombo
              className="flow-select"
              value={node.judge?.profileId ?? ''}
              placeholder="选择 CLI 档案…"
              onChange={(profileId) => updateJudge({ profileId })}
              options={[
                { value: '', label: '选择 CLI 档案…' },
                ...(node.judge?.profileId && !cliConfigs.some((c) => c.id === node.judge?.profileId)
                  ? [{ value: node.judge.profileId, label: `档案已失效：${node.judge.profileId}` }]
                  : []),
                ...cliConfigs.map((c) => ({
                  value: c.id,
                  label: profileFullLabel(c, clis)
                }))
              ]}
            />
            <p className="flow-field-hint">
              判断节点只拉起一个 CLI 按提示词给出结论；MyClis 不会强制只读，建议选择仅审查权限的档案。
              它必须在结果文件的最后一行输出 {JUDGE_PASS_LINE} 或 {JUDGE_FAIL_LINE}。
            </p>
            {judgeRisk?.option?.dangerous && (
              <p className="flow-field-warning">
                当前档案使用「{judgeRisk.option.label}」权限：判断过程中可能改动代码，而改动会被下一轮回环当成判定前提。建议换成只读档案。
              </p>
            )}
          </div>

          <div className="flow-field-group">
            <label className="flow-field-label">判断提示词</label>
            <textarea
              className="flow-textarea"
              rows={5}
              placeholder="例如：检查测试是否全部通过、缺陷是否已修复；满足则通过，否则不通过…（可留空，只引用下方提示词）"
              value={node.judge?.prompt ?? ''}
              onChange={(e) => updateJudge({ prompt: e.target.value })}
            />
            <p className="flow-field-hint">
              提示词会连同引用文档一起下发给判断 CLI；正文与引用至少填一项，也可只引用提示词、正文留空，执行时自动内联全文。
              结论驱动「通过 / 不通过」两条出边。
            </p>
            {renderPromptRefPicker(node.judge?.promptRefs ?? [], (refs) =>
              updateJudge({ promptRefs: refs.length > 0 ? refs : undefined })
            )}
          </div>

          <div className="flow-field-group">
            <label className="flow-field-label">执行次数上限</label>
            <MaxRunsInput
              value={judgeMaxRuns(node.judge)}
              onChange={(maxRuns) => updateJudge({ maxRuns })}
            />
            <p className="flow-field-hint">
              默认 {DEFAULT_JUDGE_MAX_RUNS} 次，范围 1–50。「不通过」出口能回到本判断节点时按回环处理，重跑保留计数；
              达到上限后流程停在失败态，可点「重试」重新计数继续循环，或点「跳过」按通过继续。
              不构成回环时，「不通过」按普通分支继续，不受上限限制。
            </p>
          </div>

          {renderReferencePicker(node.judge?.references ?? [], (references) => updateJudge({ references }))}
        </>
      )}

      {node.kind === 'confirm' && (
        <div className="flow-field-group">
          <label className="flow-field-label">确认文案</label>
          <textarea
            className="flow-textarea"
            rows={4}
            placeholder="提示用户确认的说明文案…"
            value={node.confirm?.question ?? ''}
            onChange={(e) =>
              onUpdateNode(node.id, {
                confirm: { question: e.target.value }
              })
            }
          />
          <p className="flow-field-hint">执行推进到此步时会停下，等待用户点击「继续」或「跳过」。</p>
        </div>
      )}

      {node.kind === 'summary' && (
        <div className="flow-field-group">
          <label className="flow-field-label">总结提示词</label>
          <textarea
            className="flow-textarea"
            rows={5}
            placeholder="下发给主 CLI 的总结与归档指令…"
            value={node.summary?.prompt ?? ''}
            onChange={(e) =>
              onUpdateNode(node.id, {
                summary: { prompt: e.target.value }
              })
            }
          />
          <p className="flow-field-hint">引擎会将指令与截至目前的所有结果文件路径一起下发给主终端，主 CLI 归档后上报。</p>
        </div>
      )}

      {/* 后继分支与先后顺序调整 */}
      {successors.length > 0 && (
        <div className="flow-field-group">
          <label className="flow-field-label">
            {node.kind === 'judge' ? '通过 / 不通过出口' : '后继分支顺序（Rank 决定先后）'}
          </label>
          <div className="flow-successor-list">
            {successors.map((edge, idx) => {
              const toNode = flow.nodes.find((n) => n.id === edge.to)
              const branchLabel = edge.branch === 'pass' ? '通过' : edge.branch === 'fail' ? '不通过' : null
              return (
                <div key={edge.id} className="flow-successor-item">
                  <span
                    className={`flow-successor-rank ${edge.branch ? `is-branch-${edge.branch}` : ''}`}
                    title={branchLabel ? `判断结果为「${branchLabel}」时执行` : `第 ${edge.rank} 顺位`}
                  >
                    {branchLabel ?? `#${edge.rank}`}
                  </span>
                  <span className="flow-successor-title" title={toNode?.title}>
                    {toNode?.title || edge.to}
                  </span>
                  <div className="flow-successor-actions">
                    {node.kind !== 'judge' && (
                      <>
                        <button
                          type="button"
                          className="flow-btn-icon"
                          disabled={idx === 0}
                          title="上移（优先执行）"
                          onClick={() => onReorderSuccessor(node.id, edge.id, 'up')}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="flow-btn-icon"
                          disabled={idx === successors.length - 1}
                          title="下移（靠后执行）"
                          onClick={() => onReorderSuccessor(node.id, edge.id, 'down')}
                        >
                          ↓
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="flow-btn-icon"
                      title="断开连线"
                      onClick={() => onDeleteEdge(edge.id)}
                    >
                      ✕
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      <div className="flow-danger-zone">
        <button
          type="button"
          className="flow-btn-danger"
          disabled={isStartOrEnd}
          title={isStartOrEnd ? '开始与结束节点不可删除' : '删除当前节点'}
          onClick={() => onDeleteNode(node.id)}
        >
          {isStartOrEnd ? '该节点不可删除' : '删除此节点'}
        </button>
      </div>
    </aside>
  )
}
