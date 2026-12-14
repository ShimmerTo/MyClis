import { useEffect, useState } from 'react'
import { CONTEXT_WINDOW_MAX, CONTEXT_WINDOW_MIN } from '@shared/types'
import { ModelCombo } from './ModelCombo'

/** 上下文长度常用预设（tokens），下拉展示为 200K / 300K / 400K / 600K / 800K / 1M */
export const CONTEXT_WINDOW_PRESETS = ['200000', '300000', '400000', '600000', '800000', '1000000']

/** 预设候选的展示名；值本身仍是纯数字字符串 */
export const CONTEXT_WINDOW_PRESET_LABELS: Record<string, string> = {
  '200000': '200K',
  '300000': '300K',
  '400000': '400K',
  '600000': '600K',
  '800000': '800K',
  '1000000': '1M'
}

/** 越界提示文案：与主进程配置校验同一区间，避免「界面放行、写盘报错」 */
export const CONTEXT_WINDOW_RANGE_HINT = `需为 ${CONTEXT_WINDOW_MIN}~${CONTEXT_WINDOW_MAX} 之间的整数`

/** 草稿解析结果：留空 = 跟随默认；越界或非整数只给提示，绝不写盘 */
type DraftResult = { ok: true; value: number | undefined } | { ok: false; message: string }

/** 把输入框草稿解析成可落盘的上下文长度；空串代表「留空」。 */
function parseDraft(raw: string): DraftResult {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: undefined }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < CONTEXT_WINDOW_MIN || parsed > CONTEXT_WINDOW_MAX) {
    return { ok: false, message: CONTEXT_WINDOW_RANGE_HINT }
  }
  return { ok: true, value: parsed }
}

/**
 * 上下文长度输入：草稿只留在本地，失焦 / 回车 / 选中预设时才落盘。
 * 逐字提交会把「刚敲的 4」这类中间态写进配置，触发主进程校验失败并回滚，输入会被吞掉。
 */
export function ContextWindowField(props: {
  /** 当前已落盘的值；undefined = 留空 */
  value: number | undefined
  placeholder?: string
  title?: string
  /** 候选面板底部提示 */
  footerHint?: string
  /** 校验通过才回调；越界时只显示行内提示，不回调 */
  onCommit: (value: number | undefined) => void
}): JSX.Element {
  const { value, placeholder, title, footerHint, onCommit } = props
  const [draft, setDraft] = useState(value === undefined ? '' : String(value))
  const [error, setError] = useState('')

  // 外部值变化（例如换 CLI 类型被清空）时把草稿拉回真实值
  useEffect(() => {
    setDraft(value === undefined ? '' : String(value))
    setError('')
  }, [value])

  const commit = (raw: string): void => {
    const result = parseDraft(raw)
    if (!result.ok) {
      setError(result.message)
      return
    }
    setError('')
    if (result.value !== value) onCommit(result.value)
  }

  return (
    <div className={`context-window-field${error ? ' has-error' : ''}`}>
      <ModelCombo
        value={draft}
        options={CONTEXT_WINDOW_PRESETS}
        optionLabels={CONTEXT_WINDOW_PRESET_LABELS}
        placeholder={placeholder}
        title={title}
        footerHint={footerHint}
        listLabel="常用上下文长度"
        emptyHint="无匹配预设，可直接手输数字"
        onChange={(raw) => {
          setDraft(raw)
          if (error) setError('')
        }}
        onSelect={(option) => commit(option)}
        onEnter={() => commit(draft)}
        onBlur={() => commit(draft)}
      />
      {error && <span className="context-window-error" role="alert">{error}</span>}
    </div>
  )
}
