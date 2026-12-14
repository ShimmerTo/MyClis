import { useEffect, useMemo, useRef, useState } from 'react'
import type { ComponentPropsWithoutRef } from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Components } from 'react-markdown'
import { promoteImagePaths } from '../notes'

/** 本地图片地址：默认 URL 白名单会把盘符路径误判成未知协议，这里原样放行 */
const LOCAL_IMAGE_URL = /^(?:[A-Za-z]:[\\/]|\\\\|\/mnt\/|file:\/\/)/i

export interface MarkdownViewProps {
  text: string
  /** 附加容器类名（知识库预览、气泡属性栏各自控制盒子） */
  className?: string
  /** 超过该码点数只渲染前 N 个，并给出提示 */
  limit?: number
  /**
   * 保留正文里的软换行：便签是纯文本，单换行就是用户的换行意图，
   * 不能按 Markdown 规范折叠成空格。
   */
  softBreaks?: boolean
  /** 把独占一行的本地图片路径补成 Markdown 图片（历史便签粘贴的是裸路径） */
  inlineImages?: boolean
  /** 图片地址 -> dataUrl；未提供时保持文字占位，绝不把本地路径塞进 src */
  resolveImage?: (src: string) => Promise<string | undefined>
  /**
   * 图片可点击放大：点击图片弹层看大图，而不是把点击冒泡给外层（便签正文点击会进编辑态）。
   * 只在便签这类「点正文即编辑」的容器里打开，其他只读预览保持原样。
   */
  zoomable?: boolean
}

/** 放大预览的图片：同一地址来自已解析好的 dataUrl，不再走 IPC */
interface ZoomTarget {
  src: string
  alt: string
}

/** 图片解析结果按地址缓存：同一张图在列表/属性栏反复出现时不重复走 IPC */
const imageCache = new Map<string, string | undefined>()
const IMAGE_CACHE_MAX = 80

function cacheImage(key: string, value: string | undefined): void {
  imageCache.delete(key)
  imageCache.set(key, value)
  while (imageCache.size > IMAGE_CACHE_MAX) {
    const oldest = imageCache.keys().next().value
    if (oldest === undefined) break
    imageCache.delete(oldest)
  }
}

interface MarkdownImageProps {
  src?: string
  alt?: string
  resolve?: (src: string) => Promise<string | undefined>
  /** 有值时图片可点击放大；点击要先截断冒泡，避免外层把这次点击当成「点正文进编辑」 */
  onZoom?: (src: string, alt: string) => void
}

function MarkdownImage({ src, alt, resolve, onZoom }: MarkdownImageProps): JSX.Element {
  const key = src ? String(src) : ''
  const [url, setUrl] = useState<string | undefined>(() => (key ? imageCache.get(key) : undefined))
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!key || !resolve) return
    if (imageCache.has(key)) {
      setUrl(imageCache.get(key))
      return
    }
    let alive = true
    resolve(key)
      .then((value) => {
        cacheImage(key, value)
        if (alive) setUrl(value)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [key, resolve])

  if (url) {
    return (
      <img
        className={'md-preview-image' + (onZoom ? ' is-zoomable' : '')}
        src={url}
        alt={alt ?? ''}
        title={onZoom ? '点击放大查看' : key}
        loading="lazy"
        onClick={
          onZoom
            ? (event) => {
                // 便签正文整块就是「点击编辑」热区，图片点击必须先截断，否则直接进编辑模式
                event.stopPropagation()
                onZoom(url, alt ?? '')
              }
            : undefined
        }
      />
    )
  }
  return (
    <span className="md-preview-img" title={key || undefined}>
      [图片：{alt || '未命名'}
      {failed ? ' · 无法读取' : ''}
      {key ? ` · ${key}` : ''}]
    </span>
  )
}

interface MarkdownPreProps extends ComponentPropsWithoutRef<'pre'> {
  node?: unknown
}

function MarkdownPre({ children, className, node: _node, ...rest }: MarkdownPreProps): JSX.Element {
  const preRef = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  const handleCopy = (event: React.MouseEvent): void => {
    // 拦截冒泡，避免外层（如便签正文点击进编辑、图片点击等）响应
    event.stopPropagation()
    const text = preRef.current?.querySelector('code')?.innerText ?? preRef.current?.innerText ?? ''
    if (!text || !navigator.clipboard?.writeText) return
    navigator.clipboard
      .writeText(text)
      .then(() => {
        if (!mountedRef.current) return
        setCopied(true)
        if (timerRef.current !== null) window.clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setCopied(false)
        }, 2000)
      })
      .catch(() => {
        // 剪贴板异常时不抛出未捕获错误
      })
  }

  return (
    <div className="md-code-wrap">
      <button
        type="button"
        className={`md-code-copy-btn ${copied ? 'is-copied' : ''}`}
        onClick={handleCopy}
        onKeyDown={(event) => {
          // 拦截键盘冒泡，防触发父级 role="button" 的回车/空格
          event.stopPropagation()
        }}
        title={copied ? '已复制到剪贴板' : '复制代码'}
        aria-label={copied ? '已复制' : '复制代码'}
      >
        {copied ? (
          <>
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="20 6 9 17 4 12" />
            </svg>
            <span className="md-code-copy-text">已复制</span>
          </>
        ) : (
          <>
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
            <span className="md-code-copy-text">复制</span>
          </>
        )}
      </button>
      <pre ref={preRef} className={className} {...rest}>
        {children}
      </pre>
    </div>
  )
}

/** 正文属于用户或 CLI 内容：只放行 http(s) 外链，其余链接点击无效 */
function buildComponents(
  resolveImage?: (src: string) => Promise<string | undefined>,
  onZoom?: (src: string, alt: string) => void
): Components {
  return {
    a: ({ href, children, title }) => (
      <a
        href={href}
        onClick={(event) => {
          event.preventDefault()
          if (href && /^https?:\/\//i.test(href)) void window.clichilds.externalOpen(href)
        }}
        title={title ?? (href && /^https?:\/\//i.test(href) ? `在浏览器打开：${href}` : href)}
      >
        {children}
      </a>
    ),
    // 本地图片只能经主进程读成 dataUrl；没有解析能力时保留占位
    img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} resolve={resolveImage} onZoom={onZoom} />,
    // 代码块：右上角浮动紧凑复制按钮，支持悬停显示与一键复制。
    // 直接传组件引用而不是内联箭头函数：components 重建时不会产生新的组件类型，
    // 避免每个代码块被整体重挂载（复制态被重置、effect 重复执行）。
    pre: MarkdownPre
  }
}

/** 统一的 Markdown 只读渲染：默认最多解析 10 万个码点，避免历史大文件卡住渲染线程 */
export function MarkdownView({
  text,
  className,
  limit = 100_000,
  softBreaks,
  inlineImages,
  resolveImage,
  zoomable
}: MarkdownViewProps): JSX.Element {
  /** 放大的图片：非空时盖一层遮罩，点遮罩或按 Esc 关闭 */
  const [zoom, setZoom] = useState<ZoomTarget | null>(null)

  useEffect(() => {
    if (!zoom) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setZoom(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoom])

  const onZoom = useMemo(
    () => (zoomable ? (src: string, alt: string) => setZoom({ src, alt }) : undefined),
    [zoomable]
  )

  const clipped = text.length > limit
  const renderText = useMemo(
    () => (text.length > limit ? [...text].slice(0, limit).join('') : text),
    [text, limit]
  )
  const body = useMemo(
    () => (inlineImages ? promoteImagePaths(renderText) : renderText),
    [inlineImages, renderText]
  )
  const components = useMemo(() => buildComponents(resolveImage, onZoom), [resolveImage, onZoom])
  const box = `md-preview${softBreaks ? ' md-preview-soft' : ''}${className ? ' ' + className : ''}`
  return (
    <div className={box}>
      {clipped && <p className="md-preview-note">内容过长，仅渲染前 {limit} 字</p>}
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={components}
        urlTransform={(url) => (LOCAL_IMAGE_URL.test(url) ? url : defaultUrlTransform(url))}
      >
        {body}
      </ReactMarkdown>
      {zoom && (
        <div
          className="md-image-zoom"
          title="点击任意处关闭"
          onClick={(event) => {
            // 阻止冒泡避免触发父级便签正文点击进入编辑态
            event.stopPropagation()
            setZoom(null)
          }}
        >
          <img
            src={zoom.src}
            alt={zoom.alt}
            onClick={(event) => {
              // 点图片本身不该关闭，关的是外层遮罩
              event.stopPropagation()
            }}
          />
        </div>
      )}
    </div>
  )
}
