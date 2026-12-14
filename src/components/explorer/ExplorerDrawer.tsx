import { useEffect, useRef } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { ExplorerTree } from './ExplorerTree'
import { ExplorerPreview } from './ExplorerPreview'
import { useExplorer } from './useExplorer'

interface Props {
  workDir: string
  session: ReturnType<typeof useExplorer>
}

/** 获取工作目录根名称 */
function dirBaseName(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p
}

export function ExplorerDrawer({ workDir, session }: Props): JSX.Element | null {
  const {
    open,
    setOpen,
    maximized,
    setMaximized,
    selectedPath,
    content,
    isLoadingContent,
    treeData,
    expandedDirs,
    filterKeyword,
    setFilterKeyword,
    drawerWidth,
    setDrawerWidth,
    treeWidth,
    setTreeWidth,
    reveal,
    rootDir,
    selectFile,
    toggleExpand,
    locateAndSelect,
    refreshTree
  } = session

  const drawerRef = useRef<HTMLDivElement | null>(null)

  // Esc 键关闭抽屉
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        // 如果有图片全屏遮罩，优先给预览区处理，不收起整个抽屉
        if (document.querySelector('.explorer-lightbox-backdrop')) return
        setOpen(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, setOpen])

  // 点击抽屉外的空白区域自动收起；触发按钮自己负责开合，不能被这里先关掉
  useEffect(() => {
    if (!open) return
    const handlePointerDown = (e: PointerEvent): void => {
      const target = e.target as HTMLElement | null
      if (!target) return
      if (drawerRef.current?.contains(target)) return
      if (target.closest('.explorer-trigger, .explorer-lightbox-backdrop')) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
  }, [open, setOpen])

  // 1. 拖动抽屉左边缘调整抽屉宽度
  const startDrawerResize = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = drawerWidth
    const onMove = (ev: PointerEvent): void => {
      // 鼠标向左拖 = 抽屉变宽
      const next = Math.max(500, Math.min(window.innerWidth - 80, startWidth + (startX - ev.clientX)))
      setDrawerWidth(next)
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  // 2. 拖动目录树与预览区分界线调整比例
  const startSplitResize = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = treeWidth
    const onMove = (ev: PointerEvent): void => {
      const next = Math.max(180, Math.min(500, startWidth + (ev.clientX - startX)))
      setTreeWidth(next)
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  if (!open) return null

  // 抽屉根目录以会话状态为准：点到别的终端目录下的路径时它会跟过去
  const activeRoot = rootDir || workDir
  const rootName = dirBaseName(activeRoot)

  return (
    <div
      ref={drawerRef}
      className={`explorer-drawer${maximized ? ' is-maximized' : ''}`}
      style={maximized ? undefined : { width: `${drawerWidth}px` }}
    >
      {/* 拖动左边框调总宽 */}
      {!maximized && (
        <div
          className="explorer-drawer-resizer"
          onPointerDown={startDrawerResize}
          title="拖动调整浮窗宽度"
        />
      )}

      {/* 抽屉顶部标题栏 */}
      <div className="explorer-drawer-header">
        <div className="explorer-header-left">
          <svg className="explorer-title-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <span className="explorer-drawer-title">项目资源管理器</span>
          <span className="explorer-header-sep">/</span>
          <span className="explorer-header-project" title={activeRoot}>{rootName}</span>
          {selectedPath ? (
            <>
              <span className="explorer-header-sep">/</span>
              <span className="explorer-header-selected" title={selectedPath}>{selectedPath}</span>
            </>
          ) : null}
        </div>

        <div className="explorer-header-right">
          <button
            type="button"
            className="explorer-header-btn"
            title={maximized ? '还原浮窗宽度' : '最大化铺满'}
            onClick={(e) => {
              e.stopPropagation()
              setMaximized(!maximized)
            }}
          >
            {maximized ? (
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="4 14 10 14 10 20" />
                <polyline points="20 10 14 10 14 4" />
                <line x1="14" y1="10" x2="21" y2="3" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            ) : (
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="15 3 21 3 21 9" />
                <polyline points="9 21 3 21 3 15" />
                <line x1="21" y1="3" x2="14" y2="10" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className="explorer-header-btn close"
            title="关闭浮窗 (Esc)"
            onClick={(e) => {
              e.stopPropagation()
              setOpen(false)
            }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>

      {/* 左右分栏主体 */}
      <div className="explorer-drawer-body">
        {/* 左侧目录树 */}
        <div className="explorer-left-tree" style={{ width: `${treeWidth}px` }}>
          <ExplorerTree
            treeData={treeData}
            expandedDirs={expandedDirs}
            selectedPath={selectedPath}
            revealPath={reveal.path}
            revealSeq={reveal.seq}
            filterKeyword={filterKeyword}
            onFilterChange={setFilterKeyword}
            onToggleExpand={toggleExpand}
            onSelectFile={selectFile}
            onRefresh={refreshTree}
          />
        </div>

        {/* 树与预览区的分界拖拽条 */}
        <div
          className="explorer-split-resizer"
          onPointerDown={startSplitResize}
          title="拖动调整树与预览宽度"
        />

        {/* 右侧内容预览 */}
        <div className="explorer-right-preview">
          <ExplorerPreview
            workDir={activeRoot}
            filePath={selectedPath}
            content={content}
            isLoading={isLoadingContent}
            onNavigateFile={(target) => void locateAndSelect(target)}
          />
        </div>
      </div>
    </div>
  )
}

/** 目录树 + 分隔条 + 预览：停靠态与整屏态共用同一套内部布局 */
function ExplorerMain({ workDir, session }: Props): JSX.Element {
  const {
    selectedPath,
    content,
    isLoadingContent,
    treeData,
    expandedDirs,
    filterKeyword,
    setFilterKeyword,
    treeWidth,
    setTreeWidth,
    reveal,
    rootDir,
    selectFile,
    toggleExpand,
    locateAndSelect,
    refreshTree
  } = session
  const activeRoot = rootDir || workDir

  const startSplitResize = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = treeWidth
    const onMove = (ev: PointerEvent): void => {
      const next = Math.max(160, Math.min(500, startWidth + (ev.clientX - startX)))
      setTreeWidth(next)
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  return (
    <div className="explorer-dock-body">
      <div className="explorer-left-tree" style={{ width: `${treeWidth}px` }}>
        <ExplorerTree
          treeData={treeData}
          expandedDirs={expandedDirs}
          selectedPath={selectedPath}
          revealPath={reveal.path}
          revealSeq={reveal.seq}
          filterKeyword={filterKeyword}
          onFilterChange={setFilterKeyword}
          onToggleExpand={toggleExpand}
          onSelectFile={selectFile}
          onRefresh={refreshTree}
        />
      </div>
      <div
        className="explorer-split-resizer"
        onPointerDown={startSplitResize}
        title="拖动调整树与预览宽度"
      />
      <div className="explorer-right-preview">
        <ExplorerPreview
          workDir={activeRoot}
          filePath={selectedPath}
          content={content}
          isLoading={isLoadingContent}
          onNavigateFile={(target) => void locateAndSelect(target)}
        />
      </div>
    </div>
  )
}

/**
 * 资源管理器右侧停靠面板内容组件：
 * 文件树与预览嵌入右侧面板，整屏查看由工作台层级的 ExplorerMaxDrawer 负责。
 */
export function ExplorerDockContent({
  workDir,
  session,
  onClose
}: {
  workDir: string
  session: ReturnType<typeof useExplorer>
  onClose: () => void
}): JSX.Element {
  const { setMaximized, selectedPath, rootDir } = session

  const activeRoot = rootDir || workDir
  const rootName = dirBaseName(activeRoot)

  return (
    <div className="dock-content explorer-dock">
      <header className="dock-head explorer-dock-head">
        <div className="dock-head-title explorer-dock-title">
          <svg className="explorer-title-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <b>资源管理器</b>
          <span className="hint" title={activeRoot}>
            / {rootName}{selectedPath ? ` / ${selectedPath}` : ''}
          </span>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="dock-tool-btn"
          title="整屏查看"
          onClick={() => setMaximized(true)}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <polyline points="15 3 21 3 21 9" />
            <polyline points="9 21 3 21 3 15" />
            <line x1="21" y1="3" x2="14" y2="10" />
            <line x1="3" y1="21" x2="10" y2="14" />
          </svg>
        </button>
        <button
          type="button"
          className="dock-tool-btn close"
          title="收起资源管理器"
          onClick={onClose}
        >
          ✕
        </button>
      </header>
      <ExplorerMain workDir={workDir} session={session} />
    </div>
  )
}

/**
 * 资源管理器整屏面板：渲染在工作台层级（与输出/变更整屏同一口径），
 * 由 .workbench 这个定位祖先天生让开左侧主菜单。
 */
export function ExplorerMaxDrawer({
  workDir,
  session,
  onClose
}: {
  workDir: string
  session: ReturnType<typeof useExplorer>
  /** 整体关闭：清掉整屏态与打开态，停靠面板一并收起 */
  onClose: () => void
}): JSX.Element | null {
  const { open, maximized, setMaximized, selectedPath, rootDir } = session
  if (!open || !maximized) return null

  const activeRoot = rootDir || workDir
  const rootName = dirBaseName(activeRoot)

  return (
    <section className="explorer-max">
      <header className="dock-head explorer-max-head">
        <div className="dock-head-title explorer-dock-title">
          <svg className="explorer-title-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <b>资源管理器</b>
          <span className="hint" title={activeRoot}>
            / {rootName}{selectedPath ? ` / ${selectedPath}` : ''}
          </span>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="dock-tool-btn"
          title="还原到右侧面板"
          onClick={() => setMaximized(false)}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <polyline points="4 14 10 14 10 20" />
            <polyline points="20 10 14 10 14 4" />
            <line x1="14" y1="10" x2="21" y2="3" />
            <line x1="3" y1="21" x2="10" y2="14" />
          </svg>
        </button>
        <button
          type="button"
          className="dock-tool-btn close"
          title="关闭资源管理器"
          onClick={onClose}
        >
          ✕
        </button>
      </header>
      <ExplorerMain workDir={workDir} session={session} />
    </section>
  )
}
