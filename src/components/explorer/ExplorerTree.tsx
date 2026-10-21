import { useEffect, useMemo, useRef } from 'react'
import type { TreeNodeData } from './types'

interface Props {
  treeData: TreeNodeData[]
  expandedDirs: Set<string>
  selectedPath: string | null
  /** 定位请求的目标路径与递增序号：只对本令牌生效时居中，手动点击保持 nearest */
  revealPath?: string
  revealSeq?: number
  filterKeyword: string
  onFilterChange: (kw: string) => void
  onToggleExpand: (path: string) => void
  onSelectFile: (path: string) => void
  onRefresh: () => void
}

/** 文件夹图标 */
function FolderIcon({ expanded }: { expanded: boolean }): JSX.Element {
  return (
    <svg className="explorer-item-icon folder" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      {expanded ? (
        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
      ) : (
        <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2z" />
      )}
    </svg>
  )
}

/** 文件类型图标 */
function FileIcon({ ext }: { ext?: string }): JSX.Element {
  const e = (ext || '').toLowerCase()

  // Markdown
  if (e === '.md' || e === '.markdown') {
    return (
      <svg className="explorer-item-icon md" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#3b82f6" strokeWidth="1.8">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="9" y1="13" x2="15" y2="13" />
        <line x1="9" y1="17" x2="13" y2="17" />
      </svg>
    )
  }

  // 图片
  if (['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp'].includes(e)) {
    return (
      <svg className="explorer-item-icon img" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#10b981" strokeWidth="1.8">
        <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
        <circle cx="8.5" cy="8.5" r="1.5" />
        <polyline points="21 15 16 10 5 21" />
      </svg>
    )
  }

  // 视频
  if (['.mp4', '.webm', '.mkv', '.mov'].includes(e)) {
    return (
      <svg className="explorer-item-icon video" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#8b5cf6" strokeWidth="1.8">
        <polygon points="23 7 16 12 23 17 23 7" />
        <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
      </svg>
    )
  }

  // 代码或通用文本
  return (
    <svg className="explorer-item-icon code" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
      <polyline points="13 2 13 9 20 9" />
    </svg>
  )
}

/** 单个树节点行组件 */
function TreeNodeRow({
  node,
  expanded,
  selected,
  revealPath,
  revealSeq,
  onToggle,
  onSelect
}: {
  node: TreeNodeData
  expanded: boolean
  selected: boolean
  revealPath?: string
  revealSeq?: number
  onToggle: (path: string) => void
  onSelect: (path: string) => void
}): JSX.Element {
  const rowRef = useRef<HTMLDivElement | null>(null)
  /** 已经消费过的定位序号：定位居中只做一次，之后手动点击同一行不再强制居中 */
  const consumedSeqRef = useRef(0)

  useEffect(() => {
    if (!selected || !rowRef.current) return
    const isReveal = revealPath === node.item.path && (revealSeq ?? 0) > consumedSeqRef.current
    rowRef.current.scrollIntoView({ block: isReveal ? 'center' : 'nearest', behavior: 'smooth' })
    if (isReveal) consumedSeqRef.current = revealSeq ?? 0
  }, [selected, revealPath, revealSeq, node.item.path])

  const handleClick = (e: React.MouseEvent): void => {
    e.stopPropagation()
    if (node.item.isDirectory) {
      onToggle(node.item.path)
    } else {
      onSelect(node.item.path)
    }
  }

  return (
    <div
      ref={rowRef}
      className={`explorer-tree-row${selected ? ' is-selected' : ''}`}
      style={{ paddingLeft: `${10 + node.depth * 14}px` }}
      onClick={handleClick}
      title={node.item.path}
    >
      {node.item.isDirectory ? (
        <span
          className={`explorer-tree-arrow${expanded ? ' is-expanded' : ''}`}
          onClick={(e) => {
            e.stopPropagation()
            onToggle(node.item.path)
          }}
        >
          {node.isLoading ? (
            <span className="explorer-mini-spinner" />
          ) : (
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <path d="M9 18l6-6-6-6" />
            </svg>
          )}
        </span>
      ) : (
        <span className="explorer-tree-arrow-spacer" />
      )}

      {node.item.isDirectory ? (
        <FolderIcon expanded={expanded} />
      ) : (
        <FileIcon ext={node.item.extension} />
      )}

      <span className="explorer-tree-label">{node.item.name}</span>
    </div>
  )
}

export function ExplorerTree({
  treeData,
  expandedDirs,
  selectedPath,
  revealPath,
  revealSeq,
  filterKeyword,
  onFilterChange,
  onToggleExpand,
  onSelectFile,
  onRefresh
}: Props): JSX.Element {
  // 展平成渲染列表（仅包含已展开祖先的节点，或者在搜索模式下过滤）
  const flattenedNodes = useMemo(() => {
    const list: TreeNodeData[] = []
    const kw = filterKeyword.trim().toLowerCase()

    const traverse = (nodes: TreeNodeData[]): void => {
      for (const node of nodes) {
        if (kw) {
          // 搜索模式：只要名称匹配就展示
          if (node.item.name.toLowerCase().includes(kw)) {
            list.push(node)
          }
          if (node.children && node.children.length > 0) {
            traverse(node.children)
          }
        } else {
          // 常规树结构：仅展开被展开的目录下的子节点
          list.push(node)
          if (node.item.isDirectory && expandedDirs.has(node.item.path) && node.children) {
            traverse(node.children)
          }
        }
      }
    }

    traverse(treeData)
    return list
  }, [treeData, expandedDirs, filterKeyword])

  return (
    <div className="explorer-tree-container">
      {/* 搜索与工具栏 */}
      <div className="explorer-tree-toolbar">
        <div className="explorer-search-box">
          <svg className="explorer-search-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            type="text"
            className="explorer-search-input"
            placeholder="搜索文件…"
            value={filterKeyword}
            onChange={(e) => onFilterChange(e.target.value)}
          />
          {filterKeyword ? (
            <button
              type="button"
              className="explorer-search-clear"
              title="清空搜索"
              onClick={() => onFilterChange('')}
            >
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          ) : null}
        </div>
        <button
          type="button"
          className="explorer-refresh-btn"
          title="刷新目录树"
          onClick={onRefresh}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 2v6h-6" />
            <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
            <path d="M3 22v-6h6" />
            <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
          </svg>
        </button>
      </div>

      {/* 树列表主体 */}
      <div className="explorer-tree-scroll">
        {flattenedNodes.length === 0 ? (
          <div className="explorer-tree-empty">
            {filterKeyword ? '未搜索到匹配项' : '当前目录无文件'}
          </div>
        ) : (
          flattenedNodes.map((node) => (
            <TreeNodeRow
              key={node.item.path}
              node={node}
              expanded={expandedDirs.has(node.item.path)}
              selected={selectedPath === node.item.path}
              revealPath={revealPath}
              revealSeq={revealSeq}
              onToggle={onToggleExpand}
              onSelect={onSelectFile}
            />
          ))
        )}
      </div>
    </div>
  )
}
