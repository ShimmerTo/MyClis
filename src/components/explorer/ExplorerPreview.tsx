import { useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { ExplorerFileContent } from '@shared/types'
import { toastOk, toastFail } from '../ToastHost'
import { useTextFind } from './useTextFind'

interface Props {
  workDir: string
  filePath: string | null
  content: ExplorerFileContent | null
  isLoading: boolean
  onNavigateFile?: (target: string) => void
}

/** 格式化文件字节大小 */
function formatFileSize(bytes: number): string {
  if (bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

/** 获取文件名纯名称 */
function fileNameOf(p: string): string {
  return p.replace(/\\/g, '/').split('/').pop() || p
}

export function ExplorerPreview({ workDir, filePath, content, isLoading, onNavigateFile }: Props): JSX.Element {
  const [markdownMode, setMarkdownMode] = useState<'preview' | 'source'>('preview')
  const [htmlMode, setHtmlMode] = useState<'preview' | 'source'>('preview')
  const [zoomImage, setZoomImage] = useState<string | null>(null)
  /** 灯箱缩放：scale 为倍数，x/y 是拖动平移量 */
  const [zoom, setZoom] = useState({ scale: 1, x: 0, y: 0 })
  const lightboxRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ x: number; y: number } | null>(null)

  const fileName = filePath ? fileNameOf(filePath) : ''
  /** 当前文件的「预览/源码」视图：markdown 与 html 各记各的选择 */
  const viewMode = content?.media === 'html' ? htmlMode : markdownMode
  const switchViewMode = (mode: 'preview' | 'source'): void => {
    if (content?.media === 'html') setHtmlMode(mode)
    else setMarkdownMode(mode)
  }

  const openLightbox = (url: string): void => {
    setZoom({ scale: 1, x: 0, y: 0 })
    setZoomImage(url)
  }

  // 滚轮缩放必须用原生监听：React 的 wheel 是 passive，preventDefault 不生效会连带滚动外层
  useEffect(() => {
    if (!zoomImage) return
    const el = lightboxRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12
      setZoom((prev) => {
        const next = Math.min(8, Math.max(0.2, prev.scale * factor))
        // 回到 1 倍以内就顺手归位，避免缩小时图片漂出视野
        return next <= 1 ? { scale: next, x: 0, y: 0 } : { ...prev, scale: next }
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomImage])

  // 复制文本内容
  const handleCopyContent = async (): Promise<void> => {
    if (!content?.text) return
    try {
      await navigator.clipboard.writeText(content.text)
      toastOk('已复制文件正文')
    } catch {
      toastFail('复制失败')
    }
  }

  // 复制相对路径
  const handleCopyPath = async (): Promise<void> => {
    if (!filePath) return
    try {
      await navigator.clipboard.writeText(filePath)
      toastOk('已复制文件相对路径')
    } catch {
      toastFail('复制失败')
    }
  }

  // 在系统资源管理器中定位
  const handleReveal = (): void => {
    if (!workDir || !filePath) return
    void window.clichilds.fsReveal({ workDir, relativePath: filePath })
  }

  // 纯文本分行
  const textLines = useMemo(() => {
    if (!content?.text) return []
    return content.text.split('\n')
  }, [content?.text])

  const bodyRef = useRef<HTMLDivElement | null>(null)
  const findable = !!content && (
    content.media === 'markdown' ||
    content.media === 'code' ||
    content.media === 'text' ||
    (content.media === 'html' && htmlMode === 'source')
  )
  // hooks 必须放在 empty / loading 两个提前 return 之前，否则文件切换时查找状态会错位
  const find = useTextFind(bodyRef, {
    enabled: findable && !isLoading,
    filePath,
    content: content?.text,
    mode: viewMode
  })

  if (!filePath) {
    return (
      <div className="explorer-empty-preview">
        <div className="explorer-empty-icon">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="16" y1="13" x2="8" y2="13" />
            <line x1="16" y1="17" x2="8" y2="17" />
            <polyline points="10 9 9 9 8 9" />
          </svg>
        </div>
        <p className="explorer-empty-text">在左侧目录树中选择文件查看预览</p>
      </div>
    )
  }

  if (isLoading) {
    return (
      <div className="explorer-loading-preview">
        <span className="explorer-spinner" />
        <span>正在读取文件…</span>
      </div>
    )
  }

  return (
    <div className="explorer-preview-container">
      {/* 头部信息与操作栏 */}
      <div className="explorer-preview-header">
        <div className="explorer-file-meta">
          <span className="explorer-file-name" title={filePath}>{fileName}</span>
          {content ? <span className="explorer-file-size">({formatFileSize(content.size)})</span> : null}
          {content?.truncated ? <span className="explorer-file-truncated" title="文件超过 2MB，仅展示前面部分内容">已截断</span> : null}
        </div>
        <div className="explorer-preview-actions">
          {(content?.media === 'markdown' || content?.media === 'html') && (
            <div className="explorer-mode-switch">
              <button
                type="button"
                className={`explorer-pill-btn${viewMode === 'preview' ? ' is-active' : ''}`}
                onClick={() => switchViewMode('preview')}
                title={content.media === 'html' ? '在页面中渲染 HTML 效果' : '富文本渲染视图'}
              >
                预览
              </button>
              <button
                type="button"
                className={`explorer-pill-btn${viewMode === 'source' ? ' is-active' : ''}`}
                onClick={() => switchViewMode('source')}
                title={content.media === 'html' ? 'HTML 源码' : '原始 Markdown 源码'}
              >
                源码
              </button>
            </div>
          )}
          {content?.text ? (
            <button
              type="button"
              className="explorer-action-btn"
              title="复制正文"
              onClick={() => void handleCopyContent()}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            </button>
          ) : null}
          <button
            type="button"
            className="explorer-action-btn"
            title="复制相对路径"
            onClick={() => void handleCopyPath()}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
              <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
            </svg>
          </button>
          <button
            type="button"
            className="explorer-action-btn"
            title="在系统文件管理器中定位"
            onClick={handleReveal}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
            </svg>
          </button>
        </div>
      </div>

      {/* 查找栏：文本类内容常显，输入即匹配 */}
      {findable && (
        <div className="explorer-findbar">
          <div className="explorer-find-input-wrap">
            <svg className="explorer-find-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              type="text"
              className="explorer-find-input"
              placeholder="在文件中查找…"
              value={find.query}
              onChange={(e) => find.setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  // 先清空查找并阻止冒泡，避免连抽屉一起收起
                  e.stopPropagation()
                  find.clear()
                  return
                }
                if (e.key === 'Enter') {
                  e.preventDefault()
                  if (e.shiftKey) find.prev()
                  else find.next()
                }
              }}
            />
            {find.query ? (
              <button type="button" className="explorer-find-clear" title="清空查找" onClick={find.clear}>
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            ) : null}
          </div>
          <span className="explorer-find-count">
            {find.query ? (find.total ? `${find.activeIndex + 1}/${find.total}${find.overflow ? '+' : ''}` : '0/0') : ''}
          </span>
          <button
            type="button"
            className="explorer-find-btn"
            title="上一个匹配 (Shift+Enter)"
            onClick={find.prev}
            disabled={!find.total}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="18 15 12 9 6 15" />
            </svg>
          </button>
          <button
            type="button"
            className="explorer-find-btn"
            title="下一个匹配 (Enter)"
            onClick={find.next}
            disabled={!find.total}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
          {content?.media === 'markdown' && markdownMode === 'preview' && (
            <span className="explorer-find-hint" title="预览模式只匹配渲染后的文字，源码符号需要切到「源码」再搜">
              预览模式仅搜索渲染后文本
            </span>
          )}
        </div>
      )}

      {/* 主体内容预览区 */}
      <div className="explorer-preview-body" ref={bodyRef}>
        {/* 1. Markdown 富文本渲染 */}
        {content?.media === 'markdown' && markdownMode === 'preview' && (
          <div className="explorer-markdown-view markdown-body">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                a: ({ href, children }) => (
                  <a
                    href={href}
                    onClick={(e) => {
                      e.preventDefault()
                      if (!href) return
                      if (/^https?:\/\//i.test(href)) {
                        void window.clichilds.externalOpen(href)
                      } else if (onNavigateFile) {
                        onNavigateFile(href)
                      }
                    }}
                  >
                    {children}
                  </a>
                )
              }}
            >
              {content.text || ''}
            </ReactMarkdown>
          </div>
        )}

        {/* 2. HTML 页面渲染：sandbox 内跑脚本，同目录 css/图片经预览协议加载 */}
        {content?.media === 'html' && htmlMode === 'preview' && content.url && (
          <div className="explorer-html-view">
            <iframe
              src={content.url}
              title={fileName}
              className="explorer-html-frame"
              sandbox="allow-scripts"
            />
          </div>
        )}

        {/* 3. 代码 / Markdown 源码 / HTML 源码 / 文本 (带行号显示) */}
        {((content?.media === 'markdown' && markdownMode === 'source') ||
          (content?.media === 'html' && htmlMode === 'source') ||
          content?.media === 'code' ||
          content?.media === 'text') && (
          <div className="explorer-code-view">
            <div className="explorer-code-lines">
              {textLines.map((line, idx) => (
                <div key={idx} className="explorer-code-row">
                  <span className="explorer-line-num">{idx + 1}</span>
                  <span className="explorer-line-text">{line || ' '}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 3. 图片展示 */}
        {content?.media === 'image' && content.dataUrl && (
          <div className="explorer-image-view">
            <img
              src={content.dataUrl}
              alt={fileName}
              className="explorer-preview-img"
              title="点击查看高清大图"
              onClick={() => content.dataUrl && openLightbox(content.dataUrl)}
            />
          </div>
        )}

        {/* 4. 视频播放器 */}
        {content?.media === 'video' && content.url && (
          <div className="explorer-video-view">
            <video src={content.url} controls preload="metadata" className="explorer-preview-video" />
          </div>
        )}

        {/* 5. 不支持的文件类型 */}
        {content?.media === 'unsupported' && (
          <div className="explorer-unsupported-view">
            <div className="explorer-empty-icon">
              <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            </div>
            <p className="explorer-unsupported-text">{content.text || '当前文件格式不支持直接预览'}</p>
            <button type="button" className="explorer-primary-btn" onClick={handleReveal}>
              在系统文件管理器中打开
            </button>
          </div>
        )}
      </div>

      {/* 图片放大遮罩层 (Lightbox)：滚轮缩放、拖动平移、双击复位 */}
      {zoomImage && (
        <div className="explorer-lightbox-backdrop" ref={lightboxRef} onClick={() => setZoomImage(null)}>
          <div
            className="explorer-lightbox-content"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => {
              if (e.button !== 0 || zoom.scale <= 1) return
              e.currentTarget.setPointerCapture(e.pointerId)
              dragRef.current = { x: e.clientX, y: e.clientY }
            }}
            onPointerMove={(e) => {
              const start = dragRef.current
              if (!start) return
              const dx = e.clientX - start.x
              const dy = e.clientY - start.y
              dragRef.current = { x: e.clientX, y: e.clientY }
              setZoom((prev) => ({ ...prev, x: prev.x + dx, y: prev.y + dy }))
            }}
            onPointerUp={() => { dragRef.current = null }}
            onPointerCancel={() => { dragRef.current = null }}
            onDoubleClick={() => setZoom({ scale: 1, x: 0, y: 0 })}
          >
            <img
              src={zoomImage}
              alt="高清放大视图"
              className="explorer-lightbox-img"
              style={{
                transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`,
                cursor: zoom.scale > 1 ? 'grab' : 'zoom-out'
              }}
              draggable={false}
            />
            <div className="explorer-lightbox-hint">
              {Math.round(zoom.scale * 100)}% · 滚轮缩放 · 拖动平移 · 双击复位
            </div>
            <button
              type="button"
              className="explorer-lightbox-close"
              title="关闭预览 (Esc)"
              onClick={() => setZoomImage(null)}
            >
              ✕
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
