import { useEffect, useMemo, useState } from 'react'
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
    img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} resolve={resolveImage} onZoom={onZoom} />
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
