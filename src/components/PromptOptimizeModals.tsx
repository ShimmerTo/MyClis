import { useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { PROMPT_OPTIMIZE_CAPABILITY } from '@shared/types'
import type { CliConfig, CliStatus, PromptOptimizeJob, PromptOptimizeJobDetail } from '@shared/types'
import { ModalFrame } from './approval'
import { ProfileChoiceGrid } from './ProfileChoiceGrid'

/** 待确认列表展示时间：精确到分钟即可，避免窄栏里换行 */
function formatJobTime(ms?: number): string {
  if (!ms) return ''
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
}

/** 去掉 .md 后缀展示知识文档名（与列表口径一致） */
function jobTitle(name: string): string {
  return name.replace(/\.md$/i, '')
}

/** 任务状态的短标签：列表行右侧徽标 */
function jobStatusTag(job: PromptOptimizeJob): { text: string; cls: string } {
  if (job.status === 'running') return { text: '优化中', cls: 'is-running' }
  if (job.status === 'failed') return { text: '失败', cls: 'is-failed' }
  if (job.promptMissing) return { text: '原文已缺失', cls: 'is-missing' }
  if (job.stale) return { text: '原文已改动', cls: 'is-stale' }
  return { text: '待确认', cls: 'is-ready' }
}

interface PendingProps {
  onClose: () => void
  jobs: PromptOptimizeJob[]
  /** 初始选中的优化草稿 ID */
  initialJobId?: string | null
  /** 确认覆盖：由父组件负责 flushPending → apply → 乐观更新行 */
  onApply: (job: PromptOptimizeJob, force: boolean) => Promise<void>
  /** 取消并丢弃 / 丢弃：由父组件负责 discard 与列表刷新 */
  onDiscard: (job: PromptOptimizeJob) => Promise<void>
}

/**
 * 待确认列表弹窗：左侧任务列表，右侧 before/after 双栏 Markdown 预览。
 * 由父组件条件渲染（挂载即打开），关闭即卸载，避免 ModalFrame 空挂。
 * 弹窗内所有危险操作都用「就地 armed 确认条」（同历史版本弹窗），
 * 禁止在 ModalFrame 内使用 ConfirmDialog——其 z-index 1300 会被 1600 的遮罩整个盖住。
 */
export function PromptOptimizePendingModal(props: PendingProps): JSX.Element {
  const [selectedId, setSelectedId] = useState(() => props.initialJobId || props.jobs[0]?.id || '')
  const [detail, setDetail] = useState<PromptOptimizeJobDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [armed, setArmed] = useState<'apply' | 'discard' | ''>('')
  const [busy, setBusy] = useState(false)
  // 详情请求序号：切换任务 / 关闭弹窗后在途响应一律作废
  const detailSeqRef = useRef(0)

  // 选中项失效（apply/discard 后从列表消失）时就地纠正：作废在途详情并兜底选中剩余第一条。
  // 不能拆成两个 effect——前者兜底选中、后者清空，同一次提交里会互相覆盖，最后既没选中项又漏复位 loading。
  const selectedExists = props.jobs.some((job) => job.id === selectedId)
  useEffect(() => {
    if (selectedId && selectedExists) return
    detailSeqRef.current += 1
    setSelectedId(props.jobs[0]?.id ?? '')
    setDetail(null)
    setDetailError('')
    setDetailLoading(false)
    setArmed('')
  }, [props.jobs, selectedId, selectedExists])

  // 选中变化或任务状态推进（广播刷新同一任务）时重读详情
  const selectedStatus = props.jobs.find((job) => job.id === selectedId)?.status
  useEffect(() => {
    if (!selectedId || !selectedExists) return
    const seq = ++detailSeqRef.current
    setDetailLoading(true)
    setDetailError('')
    void window.clichilds
      .promptOptimizeRead(selectedId)
      .then((job) => {
        if (detailSeqRef.current !== seq) return
        setDetail(job)
      })
      .catch((err: unknown) => {
        if (detailSeqRef.current !== seq) return
        setDetail(null)
        setDetailError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (detailSeqRef.current === seq) setDetailLoading(false)
      })
  }, [selectedId, selectedStatus, selectedExists])

  // 摘要里的 stale/promptMissing 可能比详情快照更新（apply 失败后重拉列表），必须一起参与判定，
  // 否则按钮仍显示「确认覆盖」、force 也传不出去，用户会反复点到同一次 stale 失败
  const summary = props.jobs.find((job) => job.id === selectedId) ?? null
  const effectiveStale = detail?.stale === true || summary?.stale === true
  const effectiveMissing = detail?.promptMissing === true || summary?.promptMissing === true
  const detailTag = detail ? jobStatusTag({ ...detail, stale: effectiveStale, promptMissing: effectiveMissing }) : null

  const selectJob = (id: string): void => {
    if (id === selectedId) return
    setSelectedId(id)
    setArmed('')
  }

  const runAction = async (action: 'apply' | 'discard', force: boolean): Promise<void> => {
    const job = props.jobs.find((item) => item.id === selectedId)
    if (!job || busy) return
    setBusy(true)
    try {
      if (action === 'apply') await props.onApply(job, force)
      else await props.onDiscard(job)
      setArmed('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalFrame title="待确认的格式优化" className="prompt-optimize-modal" backdropClose onClose={props.onClose}>
      <div className="optimize-pending">
        <div className="optimize-pending-list">
          {props.jobs.length === 0 ? (
            <div className="prompts-list-empty">暂无待确认的优化任务</div>
          ) : (
            props.jobs.map((job) => {
              const tag = jobStatusTag(job)
              return (
                <button
                  key={job.id}
                  type="button"
                  className={`optimize-job-item${selectedId === job.id ? ' on' : ''}`}
                  onClick={() => selectJob(job.id)}
                >
                  <span className="optimize-job-name">{jobTitle(job.promptName)}</span>
                  <span className={`optimize-job-tag ${tag.cls}`}>{tag.text}</span>
                  <span className="optimize-job-meta">
                    {job.profileLabel || job.cli} · {formatJobTime(job.finishedAt ?? job.startedAt)}
                  </span>
                </button>
              )
            })
          )}
        </div>
        <div className="optimize-pending-detail">
          {detailLoading ? (
            <div className="prompts-list-empty">读取中…</div>
          ) : detailError ? (
            <div className="prompts-inline-error">{detailError}</div>
          ) : !detail ? (
            <div className="prompts-list-empty">{props.jobs.length === 0 ? '暂无待确认的优化任务' : '选择左侧任务查看前后对比'}</div>
          ) : (
            <>
              <div className="optimize-detail-head">
                <span className="optimize-detail-title">
                  {jobTitle(detail.promptName)} · {detail.profileLabel || detail.cli}
                </span>
                <span className={`optimize-job-tag ${detailTag?.cls ?? ''}`}>{detailTag?.text}</span>
                {typeof detail.sizeBefore === 'number' && detail.sizeBefore > 0 && (
                  <span className="optimize-detail-meta">
                    原文 {detail.sizeBefore} 字节
                    {typeof detail.sizeAfter === 'number' ? ` → 优化后 ${detail.sizeAfter} 字节` : ''}
                  </span>
                )}
              </div>
              {detail.status === 'running' && (
                <div className="optimize-detail-note">优化中…（约需数分钟，完成后可在这里查看前后对比）</div>
              )}
              {detail.status === 'failed' && <div className="prompts-inline-error">{detail.error || '优化失败'}</div>}
              {detail.status === 'ready' && effectiveStale && (
                <div className="optimize-detail-warn">原知识文档在优化后被修改过，覆盖会丢失这些修改</div>
              )}
              {detail.status === 'ready' && effectiveMissing && (
                <div className="optimize-detail-warn">原知识文档已删除或改名，无法应用</div>
              )}
              {detail.status === 'ready' && (
                <div className="optimize-compare">
                  <div className="optimize-compare-col">
                    <div className="optimize-compare-title">优化前</div>
                    <div className="optimize-compare-scroll">
                      <div className="memory-md-preview optimize-md">
                        {detail.before ? (
                          <ReactMarkdown remarkPlugins={[remarkGfm]}>{detail.before}</ReactMarkdown>
                        ) : (
                          '（原文为空）'
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="optimize-compare-col">
                    <div className="optimize-compare-title">优化后</div>
                    <div className="optimize-compare-scroll">
                      <div className="memory-md-preview optimize-md">
                        {detail.after ? (
                          <ReactMarkdown remarkPlugins={[remarkGfm]}>{detail.after}</ReactMarkdown>
                        ) : (
                          '（无优化结果）'
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}
              <div className="optimize-detail-actions">
                {armed === 'apply' && !effectiveMissing ? (
                  <span className="optimize-confirm">
                    <span>
                      {effectiveStale
                        ? '原知识文档在优化后被修改过，确认覆盖将丢失这些修改；覆盖前会把当前正文留作历史版本。'
                        : '覆盖前会把当前正文留作历史版本，可从「历史」找回。'}
                    </span>
                    <button type="button" className="primary" disabled={busy} onClick={() => void runAction('apply', effectiveStale)}>
                      {busy ? '处理中…' : '确认覆盖'}
                    </button>
                    <button type="button" className="secondary" disabled={busy} onClick={() => setArmed('')}>
                      取消
                    </button>
                  </span>
                ) : armed === 'discard' ? (
                  <span className="optimize-confirm">
                    <span>
                      {detail.status === 'running'
                        ? '取消将终止这次优化任务并删除优化草稿，不影响原知识文档。'
                        : '仅丢弃优化草稿，不影响原知识文档。'}
                    </span>
                    <button type="button" className="danger" disabled={busy} onClick={() => void runAction('discard', false)}>
                      {busy ? '处理中…' : detail.status === 'running' ? '确认取消并丢弃' : '确认丢弃'}
                    </button>
                    <button type="button" className="secondary" disabled={busy} onClick={() => setArmed('')}>
                      返回
                    </button>
                  </span>
                ) : (
                  <>
                    {detail.status === 'ready' && !effectiveMissing && (
                      <button
                        type="button"
                        className="primary"
                        disabled={busy}
                        onClick={() => setArmed('apply')}
                      >
                        确认覆盖
                      </button>
                    )}
                    {(detail.status === 'running' || detail.status === 'ready' || detail.status === 'failed') && (
                      <button type="button" className="secondary" disabled={busy} onClick={() => setArmed('discard')}>
                        {detail.status === 'running' ? '取消并丢弃' : '丢弃'}
                      </button>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </ModalFrame>
  )
}

interface ProfileProps {
  onClose: () => void
  /** 目标知识文档文件名（含 .md） */
  promptName: string
  profiles: CliConfig[]
  clis: CliStatus[]
  onStart: (profileId: string) => Promise<void>
}

/**
 * CLI 选择弹窗：把知识文档正文交给某份已配置档案做一次性格式优化。
 * 由父组件条件渲染（挂载即打开）；不复用 ProfilePickerModal——那是命令注入场景的文案与提交语义。
 */
export function PromptOptimizeProfileModal(props: ProfileProps): JSX.Element {
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  const selectedProfile = useMemo(
    () => props.profiles.find((profile) => profile.id === selectedIds[0]) ?? null,
    [props.profiles, selectedIds]
  )
  const fullAccess = selectedProfile ? PROMPT_OPTIMIZE_CAPABILITY[selectedProfile.cli] === 'full-access' : false

  const submit = async (): Promise<void> => {
    if (!selectedProfile || busy) return
    setBusy(true)
    try {
      await props.onStart(selectedProfile.id)
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalFrame
      title={`格式优化 · ${jobTitle(props.promptName)}`}
      className="prompt-optimize-modal is-narrow"
      backdropClose
      onClose={props.onClose}
    >
      <div className="optimize-profile">
        <div className="optimize-profile-hint">
          优化在应用数据目录的隔离子目录中执行，不会修改本机其它文件；不同 CLI 的权限能力不同。
        </div>
        <ProfileChoiceGrid
          profiles={props.profiles}
          clis={props.clis}
          allowEmpty
          selectedIds={selectedIds}
          onChange={setSelectedIds}
        />
        {fullAccess && (
          <div className="optimize-profile-warn">
            该 CLI 在非交互模式下需要完全权限，可读写本机文件；知识文档内容会被当作任务指令，请仅对可信内容使用
          </div>
        )}
        <div className="optimize-profile-actions">
          <button
            type="button"
            className="primary"
            disabled={!selectedProfile || busy}
            onClick={() => void submit()}
          >
            {busy ? '提交中…' : '开始优化'}
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={props.onClose}>
            取消
          </button>
        </div>
      </div>
    </ModalFrame>
  )
}
