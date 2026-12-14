import { useCallback, useEffect, useRef, useState } from 'react'

/** 自动保存防抖：与主页面知识库的编辑节奏保持一致 */
const SAVE_DEBOUNCE_MS = 700

type SaveState = 'idle' | 'saving' | 'saved' | 'error'

/** 从 IPC 错误里剥掉 Electron 的前缀，只留可读原因 */
function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i,
    ''
  )
}

/**
 * 知识库浮窗：在独立 BrowserWindow 里编辑一份知识文档，输入防抖后自动保存。
 * 与便签窗口同一套机制（同一份 index.html + '#/prompt' hash），窗口由主进程创建。
 */
export default function PromptWindowPage(): JSX.Element {
  const [name, setName] = useState<string | null>(null)
  const [content, setContent] = useState('')
  const [savedContent, setSavedContent] = useState('')
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [message, setMessage] = useState('')
  const [loading, setLoading] = useState(true)

  /** 保存队列：切换文档前要等上一次写入真正完成 */
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  /** 关窗时没有下一次渲染，自动保存读这里的最新值 */
  const latestRef = useRef({ name: '', content: '', saved: '' })
  const timerRef = useRef<number | null>(null)

  latestRef.current = { name: name ?? '', content, saved: savedContent }

  /** 立即保存当前文档；没有改动或没有文档时直接返回队列尾部 */
  const saveNow = useCallback((): Promise<void> => {
    const snapshot = latestRef.current
    if (!snapshot.name || snapshot.content === snapshot.saved) return queueRef.current
    const target = { name: snapshot.name, content: snapshot.content }
    setSaveState('saving')
    setMessage('')
    queueRef.current = queueRef.current
      .catch(() => undefined)
      .then(async () => {
        try {
          await window.clichilds.promptSave(target)
          setSavedContent(target.content)
          setSaveState('saved')
        } catch (error: unknown) {
          setSaveState('error')
          setMessage(errorText(error))
        }
      })
    return queueRef.current
  }, [])

  /** 读取一份文档：失败时只显示原因，不留空正文让用户误以为文件为空 */
  const open = useCallback(async (target: string): Promise<void> => {
    setLoading(true)
    setMessage('')
    try {
      const doc = await window.clichilds.promptRead(target)
      setName(doc.name)
      setContent(doc.content)
      setSavedContent(doc.content)
      setSaveState('idle')
    } catch (error: unknown) {
      setName(target)
      setContent('')
      setSavedContent('')
      setSaveState('error')
      setMessage(`读取失败：${errorText(error)}`)
    } finally {
      setLoading(false)
    }
  }, [])

  /** 切换文档：先把当前未落盘的修改保存完，再加载新文档 */
  const switchTo = useCallback(
    async (target: string): Promise<void> => {
      await saveNow()
      await open(target)
    },
    [open, saveNow]
  )

  useEffect(() => {
    let disposed = false
    const off = window.clichilds.onPromptWindowTarget((target) => {
      void switchTo(target)
    })
    void (async () => {
      try {
        const target = await window.clichilds.takePromptWindowTarget()
        if (disposed) return
        if (target) await open(target)
        else {
          setLoading(false)
          setMessage('没有要打开的文档')
        }
      } catch (error: unknown) {
        if (disposed) return
        setLoading(false)
        setMessage(`读取待打开文档失败：${errorText(error)}`)
      }
    })()
    return () => {
      disposed = true
      off()
    }
  }, [open, switchTo])

  // 主进程关窗前会先请求落盘：写完回执，主进程才真正关窗（它另有 3 秒超时兜底）
  useEffect(() => {
    return window.clichilds.onPromptWindowFlush(() => {
      void saveNow().finally(() => window.clichilds.notifyPromptWindowFlushed())
    })
  }, [saveNow])

  // 输入防抖自动保存：清掉上一次未触发的定时器，避免连打时堆积
  useEffect(() => {
    if (loading || !name || content === savedContent) return
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      void saveNow()
    }, SAVE_DEBOUNCE_MS)
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [content, savedContent, name, loading, saveNow])

  // 关窗时把最后一段改动补写一次；窗口销毁会中断异步，因此保存已在防抖窗口内尽量提前发起
  useEffect(() => {
    return () => {
      if (latestRef.current.name && latestRef.current.content !== latestRef.current.saved) void saveNow()
    }
  }, [saveNow])

  // 窗口失焦（切到主窗口）时立即落盘，避免用户在原防抖窗口内关窗丢掉最后一段输入
  useEffect(() => {
    const flush = (): void => {
      void saveNow()
    }
    window.addEventListener('blur', flush)
    return () => window.removeEventListener('blur', flush)
  }, [saveNow])

  // Ctrl+S / Cmd+S 手动立即保存，拦截浏览器默认行为
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current)
          timerRef.current = null
        }
        // saveNow 内部已按成功/失败分别落 saved / error，这里不能再无条件写 saved，
        // 否则保存失败会被下一微任务覆盖成「已保存」，和错误提示自相矛盾
        void saveNow()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [saveNow])

  const dirty = Boolean(name) && content !== savedContent
  const stateText =
    saveState === 'saving' ? '保存中…' : saveState === 'error' ? '保存失败' : dirty ? '未保存' : saveState === 'saved' ? '已保存' : ''

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        background: 'var(--bg)',
        color: 'var(--text)'
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '14px 18px',
          borderBottom: '1px solid var(--border)'
        }}
      >
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {name || '知识库浮窗'}
          </div>
          <div style={{ marginTop: 2, fontSize: 12, opacity: 0.62 }}>
            同一篇知识不要同时在主页面和浮窗里编辑，以最后保存的为准
          </div>
        </div>
        <span
          style={{
            flex: '0 0 auto',
            fontSize: 12,
            color: saveState === 'error' ? '#dc2626' : 'inherit',
            opacity: saveState === 'error' ? 1 : 0.7
          }}
        >
          {stateText}
        </span>
      </header>
      {message ? (
        <div
          style={{
            padding: '8px 18px',
            fontSize: 12,
            color: saveState === 'error' ? '#dc2626' : 'inherit',
            background: 'var(--panel, transparent)'
          }}
        >
          {message}
        </div>
      ) : null}
      {loading ? (
        <div style={{ padding: 24, fontSize: 13, opacity: 0.7 }}>加载中…</div>
      ) : name ? (
        <textarea
          value={content}
          spellCheck={false}
          onChange={(e) => {
            setContent(e.target.value)
            if (saveState === 'saved' || saveState === 'error') setSaveState('idle')
          }}
          style={{
            flex: '1 1 0',
            minHeight: 0,
            resize: 'none',
            border: 'none',
            outline: 'none',
            padding: '16px 18px',
            background: 'transparent',
            color: 'inherit',
            fontFamily: 'var(--font-mono)',
            fontSize: 13,
            lineHeight: 1.65
          }}
        />
      ) : (
        <div style={{ padding: 24, fontSize: 13, opacity: 0.7 }}>没有要打开的文档</div>
      )}
    </div>
  )
}
