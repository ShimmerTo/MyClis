import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExplorerFileContent } from '@shared/types'
import { MarkdownView } from '../MarkdownView'
import { requestExplorerOpen } from '../explorer'

/**
 * 任务正文里的「传入文档」：MyClis 派发任务时把交付文档写成 @路径，
 * 直接当纯文本展示时既看不到正文、点了也没反应。
 * 这里把这类引用拆成可点击入口：点一下在面板内展开全文，点「定位」交给资源管理器。
 * 其余文字与换行原样保留。
 */
export interface TaskDocTextProps {
  text: string
  /** 解析相对路径与读取正文都基于它；缺省时只展示文本 */
  workDir?: string
  className?: string
}

/**
 * 正文里的文档引用：@ 前缀、盘符路径、WSL /mnt 路径与绝对路径，统一以文档后缀收尾。
 * 以空白或中文标点开头的位置才算，避免把网址里的斜杠误判成本地文件。
 */
const DOC_REF_IN_TEXT =
  /(?<![:/\w])@?(?:[A-Za-z]:[\\/](?![\\/])|\/mnt\/[A-Za-z]\/|\.{1,2}[\\/]|\.[\w-]+[\\/]|\/)[\w\u4e00-\u9fa5\-./\\]*?\.(?:md|markdown|txt|json|jsonc|ya?ml|log)/gi

interface Part {
  doc: boolean
  value: string
}

/** 按文档引用切分正文：命中的片段可点击，其余原样保留（含换行） */
function splitTaskText(text: string): Part[] {
  const parts: Part[] = []
  let last = 0
  DOC_REF_IN_TEXT.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = DOC_REF_IN_TEXT.exec(text)) !== null) {
    // 网址里的 //host/path.md 不是本地文件
    if (text.slice(0, match.index).endsWith('://')) continue
    if (match.index > last) parts.push({ doc: false, value: text.slice(last, match.index) })
    parts.push({ doc: true, value: match[0] })
    last = match.index + match[0].length
  }
  if (last < text.length) parts.push({ doc: false, value: text.slice(last) })
  return parts.length > 0 ? parts : [{ doc: false, value: text }]
}

function fileNameOf(token: string): string {
  return token.replace(/^@+/, '').split(/[\\/]/).pop() || token
}

/**
 * 文档引用换算成工作目录内的相对路径：盘符路径与 WSL /mnt 路径先归一，
 * 落在工作目录外返回 null（主进程只允许读工作目录内的文件）。
 */
function toWorkDirRelative(workDir: string, token: string): string | null {
  let path = token.replace(/^@+/, '').replace(/\\/g, '/')
  const dir = workDir.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!path || !dir) return null
  if (/^\/mnt\/[A-Za-z]\//.test(path)) {
    path = path.replace(/^\/mnt\/([A-Za-z])\//, function (_all, drive: string) {
      return drive.toUpperCase() + ':/'
    })
  }
  if (/^[A-Za-z]:\//.test(path)) {
    const lowerPath = path.toLowerCase()
    const lowerDir = dir.toLowerCase()
    if (!lowerPath.startsWith(lowerDir + '/')) return null
    return path.slice(dir.length + 1)
  }
  return path.replace(/^\.\//, '')
}

/** 读取失败时的可读提示（IPC 异常带一段远程方法前缀，这里剥掉） */
function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i,
    ''
  )
}

export function TaskDocText({ text, workDir, className }: TaskDocTextProps): JSX.Element {
  const parts = useMemo(() => splitTaskText(text), [text])
  const [openToken, setOpenToken] = useState<string | null>(null)
  /** 当前展开的文档令牌：连点两份文档时，先发出的请求回来得晚也不能覆盖后点的那份 */
  const openTokenRef = useRef<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [content, setContent] = useState<ExplorerFileContent | null>(null)

  const resolveImage = useMemo(
    () => (src: string) => window.clichilds.notesInlineImage({ src, workDir }).then((result) => result.dataUrl),
    [workDir]
  )

  // 换节点/换会话后旧的展开状态必须失效，否则会继续显示上一份文档
  useEffect(() => {
    openTokenRef.current = null
    setOpenToken(null)
    setContent(null)
    setError('')
  }, [text, workDir])

  const openDoc = useCallback(
    async (token: string): Promise<void> => {
      if (openToken === token) {
        openTokenRef.current = null
        setOpenToken(null)
        return
      }
      openTokenRef.current = token
      setOpenToken(token)
      setContent(null)
      setError('')
      if (!workDir) {
        setError('缺少工作目录信息，无法读取该文档')
        return
      }
      const relativePath = toWorkDirRelative(workDir, token)
      if (!relativePath) {
        setError('该文档不在当前工作目录下，无法预览')
        return
      }
      setLoading(true)
      try {
        const result = await window.clichilds.fsReadFile({ workDir, relativePath })
        if (openTokenRef.current !== token) return
        // 读取接口用 media 表达结果：非文本类只接提示语，不把占位文本当正文渲染
        if (result.media === 'markdown' || result.media === 'text') setContent(result)
        else setError(result.text || '这类文件不支持在面板内预览')
      } catch (err) {
        if (openTokenRef.current === token) setError(errorText(err))
      } finally {
        if (openTokenRef.current === token) setLoading(false)
      }
    },
    [openToken, workDir]
  )

  const locate = useCallback((): void => {
    if (!openToken || !workDir) return
    const relativePath = toWorkDirRelative(workDir, openToken)
    if (!relativePath) return
    requestExplorerOpen(workDir, relativePath)
  }, [openToken, workDir])

  return (
    <div className={'task-doc-text' + (className ? ' ' + className : '')}>
      {parts.map((part, index) =>
        part.doc ? (
          <button
            key={'doc-' + index}
            type="button"
            className={'task-doc-link' + (openToken === part.value ? ' is-open' : '')}
            title={'点击在面板内查看该文档：' + part.value.replace(/^@+/, '')}
            onClick={(event) => {
              event.stopPropagation()
              void openDoc(part.value)
            }}
          >
            {part.value}
          </button>
        ) : (
          <span key={'text-' + index}>{part.value}</span>
        )
      )}

      {openToken && (
        <div className="task-doc-panel">
          <div className="task-doc-panel-head">
            <span className="task-doc-panel-name" title={openToken.replace(/^@+/, '')}>
              📄 {fileNameOf(openToken)}
            </span>
            <span className="spacer" />
            <button type="button" className="task-doc-panel-act" onClick={locate} title="在资源管理器中定位该文档">
              定位
            </button>
            <button
              type="button"
              className="task-doc-panel-act"
              onClick={() => setOpenToken(null)}
              title="收起文档正文"
            >
              收起
            </button>
          </div>
          {loading ? (
            <div className="flow-inspector-hint">读取中…</div>
          ) : error ? (
            <div className="flow-inspector-hint">{error}</div>
          ) : content?.media === 'markdown' ? (
            <div className="task-doc-panel-body">
              <MarkdownView
                text={content.text ?? ''}
                softBreaks
                inlineImages
                resolveImage={resolveImage}
                zoomable
              />
            </div>
          ) : content ? (
            <pre className="task-doc-panel-pre">{content.text ?? ''}</pre>
          ) : null}
        </div>
      )}
    </div>
  )
}
