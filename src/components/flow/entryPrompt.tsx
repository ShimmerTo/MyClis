import { useCallback, useEffect, useMemo, useState } from 'react'
import { MarkdownView } from '../MarkdownView'

export interface EntryFileState {
  status: 'loading' | 'ok' | 'error'
  text?: string
  truncated?: boolean
  error?: string
}

/** 入口正文按会话目录缓存：同一会话反复选中开始节点不重复读盘（LRU 上限，卸载不清理也不会无限增长） */
const entryCache = new Map<string, EntryFileState>()
const ENTRY_CACHE_MAX = 20

function cacheEntry(key: string, value: EntryFileState): void {
  entryCache.delete(key)
  entryCache.set(key, value)
  while (entryCache.size > ENTRY_CACHE_MAX) {
    const oldest = entryCache.keys().next().value
    if (oldest === undefined) break
    entryCache.delete(oldest)
  }
}

/**
 * 读取开始节点入口正文：编排读 flow/input.md，团队读 entry.md。
 * 只有 markdown 才当正文；读不到时保留错误原因，由调用方决定回退还是报错。
 */
export function useEntryPrompt(
  workDir?: string,
  workspaceSessionId?: string,
  subPath = 'flow/input.md',
  enabled = true
): { state: EntryFileState; reload: () => void } {
  const dir = workDir
  const wsid = workspaceSessionId
  const key = enabled && dir && wsid ? `${dir}|${wsid}|${subPath}` : ''
  const [state, setState] = useState<EntryFileState>(() =>
    key ? entryCache.get(key) ?? { status: 'loading' } : { status: 'error', error: '缺少会话目录信息' }
  )
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    if (!key || !dir || !wsid) {
      setState({ status: 'error', error: '缺少会话目录信息' })
      return
    }
    const cached = entryCache.get(key)
    if (cached && cached.status !== 'loading') {
      setState(cached)
      return
    }
    let alive = true
    const loading: EntryFileState = { status: 'loading' }
    cacheEntry(key, loading)
    setState(loading)
    window.clichilds
      .fsReadFile({ workDir: dir, relativePath: `.clichilds/${wsid}/${subPath}` })
      .then((file) => {
        const next: EntryFileState =
          file.media === 'markdown'
            ? { status: 'ok', text: file.text ?? '', truncated: file.truncated }
            : { status: 'error', error: file.text?.trim() || '入口文件不是可读的 Markdown' }
        cacheEntry(key, next)
        if (alive) setState(next)
      })
      .catch((err: unknown) => {
        const next: EntryFileState = {
          status: 'error',
          error: err instanceof Error ? err.message : String(err)
        }
        cacheEntry(key, next)
        if (alive) setState(next)
      })
    return () => {
      alive = false
    }
  }, [key, dir, wsid, subPath, nonce])

  const reload = useCallback((): void => {
    if (key) entryCache.delete(key)
    setNonce((value) => value + 1)
  }, [key])

  return { state, reload }
}

export interface EntryPromptViewProps {
  state: EntryFileState
  reload: () => void
  title?: string
  /** 文件读不到或为空时的回退正文（团队历史会话的首问摘要） */
  fallbackText?: string
  fallbackNote?: string
  emptyHint?: string
  /** 团队的回退链以「未记录入口提示词」收尾：读取失败时不给红色报错 */
  preferFallbackOnError?: boolean
  /** 正文里相对路径图片的补全基准；绝对路径不需要 */
  workDir?: string
}

/** 入口正文最长只解析这么多字符：历史归档可能接近 2MB，全量解析会卡住渲染线程 */
const ENTRY_RENDER_LIMIT = 50_000

/** 开始节点入口正文：默认限高滚动，按 Markdown 渲染；读不到时如实报错并给重试 */
export function EntryPromptView({
  state,
  reload,
  title,
  fallbackText,
  fallbackNote,
  emptyHint,
  preferFallbackOnError,
  workDir
}: EntryPromptViewProps): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  // 便签内容里的本地图片经主进程读成 dataUrl；入口正文同样保留软换行
  const resolveImage = useMemo(
    () => (src: string) => window.clichilds.notesInlineImage({ src, workDir }).then((result) => result.dataUrl),
    [workDir]
  )
  const fileText = state.status === 'ok' ? (state.text ?? '').trim() : ''
  const fallback = fallbackText?.trim() ?? ''
  const body = fileText || fallback
  const usingFallback = !fileText && fallback.length > 0
  const clipped = body.length > ENTRY_RENDER_LIMIT
  const renderText = clipped ? body.slice(0, ENTRY_RENDER_LIMIT) : body

  if (state.status === 'loading') {
    return (
      <div className="flow-entry-prompt">
        {title && <div className="flow-entry-prompt-title">{title}</div>}
        <div className="flow-inspector-hint">正在读取入口提示词…</div>
      </div>
    )
  }

  if (state.status === 'error' && !body) {
    return (
      <div className="flow-entry-prompt">
        {title && <div className="flow-entry-prompt-title">{title}</div>}
        {preferFallbackOnError ? (
          <div className="flow-inspector-hint">{emptyHint || '未记录入口提示词'}</div>
        ) : (
          <div className="flow-entry-prompt-error">
            <span>入口提示词不可读{state.error ? `：${state.error}` : ''}</span>
          </div>
        )}
        <button type="button" className="flow-btn flow-btn-sm" onClick={reload}>
          重试
        </button>
      </div>
    )
  }

  return (
    <div className="flow-entry-prompt">
      {title && (
        <div className="flow-entry-prompt-title" title={title}>
          {title}
        </div>
      )}
      {state.status === 'ok' && state.truncated && (
        <div className="flow-entry-prompt-note">内容过长，仅显示前 2MB</div>
      )}
      {usingFallback && <div className="flow-entry-prompt-note">{fallbackNote || '历史会话仅保留首问摘要'}</div>}
      {clipped && <div className="flow-entry-prompt-note">内容过长，仅渲染前 5 万字</div>}
      {body ? (
        <>
          <div className={`flow-entry-prompt-body${expanded ? '' : ' is-clamped'}`}>
            <MarkdownView
              text={renderText}
              limit={ENTRY_RENDER_LIMIT}
              softBreaks
              inlineImages
              resolveImage={resolveImage}
              zoomable
            />
          </div>
          <button type="button" className="flow-entry-prompt-toggle" onClick={() => setExpanded((open) => !open)}>
            {expanded ? '收起' : '展开全文'}
          </button>
        </>
      ) : (
        <div className="flow-inspector-hint">{emptyHint || '未记录入口提示词'}</div>
      )}
    </div>
  )
}

/** 入口正文的摘要：取第一段非空内容并去掉 markdown 标题符 */
export function entryFirstLine(text?: string): string {
  if (!text) return ''
  const line = text.split(/\r?\n/).find((item) => item.trim().length > 0)
  if (!line) return ''
  return line.replace(/^#{1,6}\s*/, '').trim()
}
