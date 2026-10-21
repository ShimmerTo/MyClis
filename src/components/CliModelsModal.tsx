import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CliDetectedModel, CliId } from '@shared/types'
import { toast } from './ToastHost'

interface Props {
  /** CLI 标识 */
  cli: CliId
  /** CLI 展示名称 */
  cliLabel: string
  /** 通过 agy models 检测到的模型列表 */
  models: CliDetectedModel[]
  /** 当前已配置的模型列表（用于标记已存在与计算新增量） */
  currentModels: string[]
  /** 检测错误信息（非空时展示错误面板与重试按钮） */
  error?: string
  /** 关闭弹窗 */
  onClose: () => void
  /** 重新检测 */
  onRetry?: () => void
  /** 导入到当前模型清单（replace: 覆盖替换 | append: 追加合并） */
  onImport: (models: string[], mode: 'replace' | 'append') => void
}

/** 复制图标 */
function IconCopy(): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V3a1.5 1.5 0 0 0-1.5-1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h2.5" />
    </svg>
  )
}

/** 成功勾选图标 */
function IconCheck(): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m3.5 8.5 3 3 6-6" />
    </svg>
  )
}

/**
 * CLI 官方可用模型列表弹窗：
 * 展示通过 agy models 检测出的可用模型，支持单项复制、复制全部，以及直接导入（覆盖或追加）到当前可用模型输入框中。
 */
export function CliModelsModal(props: Props): JSX.Element {
  const { cliLabel, models, currentModels, onClose, onImport } = props
  const [search, setSearch] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [copiedAll, setCopiedAll] = useState(false)

  // 监听 Esc 键关闭弹窗
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const existingSet = useMemo(() => new Set(currentModels.map((m) => m.trim()).filter(Boolean)), [currentModels])

  // 按搜索关键词过滤
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return models
    return models.filter((item) => item.id.toLowerCase().includes(q) || item.label.toLowerCase().includes(q))
  }, [models, search])

  // 复制单项模型 ID
  const handleCopySingle = async (id: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(id)
      setCopiedId(id)
      toast(`已复制模型 ID：${id}`)
      setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1800)
    } catch {
      toast('复制失败，请手动选择复制')
    }
  }

  // 复制全部模型 ID（换行分隔）
  const handleCopyAll = async (): Promise<void> => {
    const ids = models.map((m) => m.id)
    if (ids.length === 0) return
    try {
      await navigator.clipboard.writeText(ids.join('\n'))
      setCopiedAll(true)
      toast(`已复制全部 ${ids.length} 个模型 ID 到剪贴板`)
      setTimeout(() => setCopiedAll(false), 2000)
    } catch {
      toast('复制失败，请手动选择复制')
    }
  }

  // 计算追加模式下可新增的模型数量
  const newCount = useMemo(() => models.filter((m) => !existingSet.has(m.id)).length, [models, existingSet])

  // 触发覆盖导入
  const handleReplace = (): void => {
    const allIds = models.map((m) => m.id)
    onImport(allIds, 'replace')
    toast(`已导入 ${allIds.length} 个模型（覆盖现有配置）`)
    onClose()
  }

  // 触发追加导入
  const handleAppend = (): void => {
    const newIds = models.map((m) => m.id).filter((id) => !existingSet.has(id))
    if (newIds.length === 0) {
      toast('检测到的模型已全部存在于当前配置中，无需追加')
      return
    }
    onImport(newIds, 'append')
    toast(`已追加 ${newIds.length} 个新模型到现有配置末尾`)
    onClose()
  }

  return createPortal(
    <div
      className="confirm-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="cli-models-modal-panel" role="dialog" aria-modal="true" aria-label={`${cliLabel} 可用模型`}>
        {/* 标题栏 */}
        <div className="cli-models-modal-head">
          <div className="cli-models-modal-head-title">
            <b>{cliLabel} 可用模型</b>
            {props.error ? (
              <span className="cli-models-count-tag error">检测失败</span>
            ) : (
              <span className="cli-models-count-tag">{models.length} 条</span>
            )}
          </div>
          <button type="button" className="cli-models-close-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        {props.error ? (
          <>
            <div className="cli-models-error-body">
              <div className="cli-models-error-icon">⚠️</div>
              <div className="cli-models-error-title">获取模型列表失败</div>
              <p className="cli-models-error-desc">{props.error}</p>
              <p className="cli-models-error-hint">
                说明：通过 <code>agy models</code> 命令获取模型列表失败，请确认该环境已安装 Antigravity CLI 并且网络正常。
              </p>
            </div>
            <div className="cli-models-modal-foot">
              <span className="spacer" />
              {props.onRetry && (
                <button
                  type="button"
                  className="cli-models-foot-btn primary"
                  onClick={() => {
                    onClose()
                    props.onRetry?.()
                  }}
                >
                  重新检测
                </button>
              )}
              <button type="button" className="cli-models-foot-btn" onClick={onClose}>
                关闭
              </button>
            </div>
          </>
        ) : (
          <>
            {/* 提示与搜索工具栏 */}
            <div className="cli-models-modal-toolbar">
              <p className="cli-models-modal-desc">
                数据通过 <code>agy models</code> 实时获取，点击单项可复制 ID，或一键导入到可用模型输入框中。
              </p>
              <div className="cli-models-search-row">
                <input
                  type="search"
                  className="cli-models-search-input"
                  placeholder="搜索模型 ID 或展示名称…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  autoFocus
                />
                {search && (
                  <button
                    type="button"
                    className="cli-models-search-clear"
                    onClick={() => setSearch('')}
                    title="清空搜索"
                  >
                    ✕
                  </button>
                )}
              </div>
            </div>

            {/* 模型列表 */}
            <div className="cli-models-list-scroll">
              {filtered.length === 0 ? (
                <div className="cli-models-empty">没有匹配到相关模型</div>
              ) : (
                filtered.map((item) => {
                  const isCopied = copiedId === item.id
                  const isConfigured = existingSet.has(item.id)
                  return (
                    <div
                      key={item.id}
                      className="cli-model-row"
                      onClick={() => void handleCopySingle(item.id)}
                      title="点击复制模型 ID"
                    >
                      <div className="cli-model-info">
                        <div className="cli-model-id-row">
                          <code className="cli-model-id">{item.id}</code>
                          {isConfigured && <span className="cli-model-status-tag">已在配置中</span>}
                        </div>
                        {item.label && item.label !== item.id && (
                          <div className="cli-model-label">{item.label}</div>
                        )}
                      </div>
                      <button
                        type="button"
                        className={`cli-model-copy-btn${isCopied ? ' copied' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleCopySingle(item.id)
                        }}
                        title="复制模型 ID"
                      >
                        {isCopied ? (
                          <>
                            <IconCheck />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <IconCopy />
                            <span>复制</span>
                          </>
                        )}
                      </button>
                    </div>
                  )
                })
              )}
            </div>

            {/* 底部操作条 */}
            <div className="cli-models-modal-foot">
              <button
                type="button"
                className="cli-models-foot-btn"
                onClick={() => void handleCopyAll()}
                title="复制全部模型 ID（每行一个）"
              >
                {copiedAll ? <IconCheck /> : <IconCopy />}
                <span>复制全部 ID</span>
              </button>

              <span className="spacer" />

              {newCount > 0 && (
                <button
                  type="button"
                  className="cli-models-foot-btn"
                  onClick={handleAppend}
                  title={`将 ${newCount} 个未配置的模型追加到当前输入框下方`}
                >
                  追加未配置 ({newCount})
                </button>
              )}

              <button
                type="button"
                className="cli-models-foot-btn primary"
                onClick={handleReplace}
                title="将当前可用模型替换为检测出的全部模型"
              >
                覆盖为检测列表
              </button>

              <button type="button" className="cli-models-foot-btn" onClick={onClose}>
                关闭
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body
  )
}
