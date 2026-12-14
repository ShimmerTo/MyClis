import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

export const FIND_HIGHLIGHT = 'explorer-find'
export const FIND_ACTIVE_HIGHLIGHT = 'explorer-find-active'

/** 单文件匹配上限：2MB 文本里高频词可能命中几十万次，超过后停止收集避免卡死主线程 */
const MAX_MATCHES = 2000

const clearHighlights = (): void => {
  if (!('highlights' in CSS)) return
  CSS.highlights.delete(FIND_HIGHLIGHT)
  CSS.highlights.delete(FIND_ACTIVE_HIGHLIGHT)
}

const applyHighlights = (ranges: Range[], activeIndex: number): void => {
  if (!('highlights' in CSS)) return
  if (ranges.length === 0) {
    clearHighlights()
    return
  }
  CSS.highlights.set(FIND_HIGHLIGHT, new Highlight(...ranges))
  const current = ranges[activeIndex]
  if (current) CSS.highlights.set(FIND_ACTIVE_HIGHLIGHT, new Highlight(current))
}

const scrollRangeIntoView = (container: HTMLElement, range: Range): void => {
  const rect = range.getBoundingClientRect()
  const box = container.getBoundingClientRect()
  const top = container.scrollTop + (rect.top - box.top) - container.clientHeight / 2 + rect.height / 2
  container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
}

interface Options {
  /** 当前内容是否可查找（文本类且已加载） */
  enabled: boolean
  /** 当前文件：同名内容的两个文件也要重算，旧 Range 已指向被卸载的 DOM */
  filePath?: string | null
  /** 内容正文：文件或视图模式变化时重新收集 */
  content?: string
  /** Markdown 预览 / 源码模式：两种 DOM 不同，必须重算 */
  mode: string
}

/**
 * 预览区文本查找：用 CSS Custom Highlight API 高亮，不修改 React 管理的 DOM。
 * 只做同文本节点内匹配：Markdown 富文本里被行内元素拆开的短语可能漏匹配，这是可接受限制。
 */
export function useTextFind(
  containerRef: RefObject<HTMLElement | null>,
  { enabled, filePath, content, mode }: Options
) {
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [total, setTotal] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const [overflow, setOverflow] = useState(false)
  const rangesRef = useRef<Range[]>([])

  // 大文件高频输入时逐键全量 walk 会卡主线程；清空即时生效，其余延迟 120ms
  useEffect(() => {
    if (!query) {
      setDebouncedQuery('')
      return
    }
    const timer = window.setTimeout(() => setDebouncedQuery(query), 120)
    return () => window.clearTimeout(timer)
  }, [query])

  useEffect(() => {
    const container = containerRef.current
    rangesRef.current = []
    setTotal(0)
    setActiveIndex(0)
    setOverflow(false)
    clearHighlights()
    if (!container || !enabled || !debouncedQuery.trim()) return

    // 查询串按字面匹配：显式转义正则元字符，用户输入 .* 或 ( 都能安全搜索
    const pattern = debouncedQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(pattern, 'gi')
    const ranges: Range[] = []
    let overflowed = false
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        // 行号与代码块复制按钮不参与匹配，避免误算命中数或跳到不可见按钮
        const parent = node.parentElement
        return parent && !parent.closest('.explorer-line-num') && !parent.closest('.md-code-copy-btn')
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT
      }
    })

    let node = walker.nextNode()
    while (node) {
      const text = node.nodeValue ?? ''
      re.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = re.exec(text))) {
        if (ranges.length >= MAX_MATCHES) {
          overflowed = true
          break
        }
        const range = document.createRange()
        range.setStart(node, match.index)
        range.setEnd(node, match.index + match[0].length)
        ranges.push(range)
        if (match[0].length === 0) re.lastIndex++
      }
      if (overflowed) break
      node = walker.nextNode()
    }

    rangesRef.current = ranges
    setTotal(ranges.length)
    setOverflow(overflowed)
    applyHighlights(ranges, 0)
    if (ranges[0]) scrollRangeIntoView(container, ranges[0])

    return clearHighlights
  }, [containerRef, enabled, debouncedQuery, filePath, content, mode])

  useEffect(() => {
    if (rangesRef.current.length === 0) return
    applyHighlights(rangesRef.current, activeIndex)
    const container = containerRef.current
    const range = rangesRef.current[activeIndex]
    if (container && range) scrollRangeIntoView(container, range)
  }, [activeIndex, containerRef])

  const step = useCallback((delta: number) => {
    const count = rangesRef.current.length
    if (count === 0) return
    setActiveIndex((prev) => (prev + delta + count) % count)
  }, [])

  return {
    query,
    setQuery,
    total,
    activeIndex,
    overflow,
    next: useCallback(() => step(1), [step]),
    prev: useCallback(() => step(-1), [step]),
    clear: useCallback(() => setQuery(''), [])
  }
}
