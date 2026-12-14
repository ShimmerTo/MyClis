import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExplorerFileContent, ExplorerItem } from '@shared/types'
import type { ExplorerOpenEvent, TreeNodeData } from './types'
import { toastFail } from '../ToastHost'

/** 检查路径是否具有文件名扩展名 */
function hasFileExtension(p: string): boolean {
  const lastDot = p.lastIndexOf('.')
  const lastSlash = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return lastDot > lastSlash && lastDot !== -1
}

type ExplorerListener = (event: ExplorerOpenEvent) => void
const listeners = new Set<ExplorerListener>()

/**
 * 订阅资源管理器打开定位请求
 */
export function onExplorerOpen(fn: ExplorerListener): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

/**
 * 全局发起打开资源管理器并定位文件的请求。
 * alternates 是同一处文案被终端折行后可能拼成的其它写法：定位时按顺序试，谁命中用谁。
 */
export function requestExplorerOpen(workDir: string, target?: string, alternates?: string[]): void {
  for (const fn of listeners) {
    try {
      fn({ workDir, target, alternates })
    } catch {
      // 容错
    }
  }
}

/**
 * 将平铺的子条目列表转换为树节点
 */
function itemsToNodes(items: ExplorerItem[], depth: number): TreeNodeData[] {
  return items.map((item) => ({
    item,
    depth,
    isLoaded: !item.isDirectory,
    isLoading: false,
    children: item.isDirectory ? [] : undefined
  }))
}

/**
 * 递归在树中查找并更新指定路径的目录子节点
 */
function updateTreeNodeChildren(
  nodes: TreeNodeData[],
  targetPath: string,
  newChildren: TreeNodeData[]
): TreeNodeData[] {
  return nodes.map((node) => {
    if (node.item.path === targetPath && node.item.isDirectory) {
      return {
        ...node,
        isLoaded: true,
        isLoading: false,
        children: newChildren
      }
    }
    if (node.children && node.children.length > 0) {
      return {
        ...node,
        children: updateTreeNodeChildren(node.children, targetPath, newChildren)
      }
    }
    return node
  })
}

/**
 * 递归设置指定目录节点的加载状态
 */
function setTreeNodeLoading(nodes: TreeNodeData[], targetPath: string, loading: boolean): TreeNodeData[] {
  return nodes.map((node) => {
    if (node.item.path === targetPath && node.item.isDirectory) {
      return { ...node, isLoading: loading }
    }
    if (node.children && node.children.length > 0) {
      return { ...node, children: setTreeNodeLoading(node.children, targetPath, loading) }
    }
    return node
  })
}

/** initialMaximized：应用级全局默认，无记录的新浮窗按上次是否最大化开局（资源管理器无按目录 Map） */
export function useExplorer(workDir: string, initialMaximized = false) {
  const [open, setOpen] = useState(false)
  const [maximized, setMaximizedState] = useState(initialMaximized)
  /** 只接受布尔：整屏开关会被工作台再包一层写回全局记忆，函数式更新没有用武之地 */
  const setMaximized = useCallback((value: boolean): void => setMaximizedState(value), [])
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [content, setContent] = useState<ExplorerFileContent | null>(null)
  const [isLoadingContent, setIsLoadingContent] = useState(false)
  const [treeData, setTreeData] = useState<TreeNodeData[]>([])
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set())
  const [filterKeyword, setFilterKeyword] = useState('')
  const [drawerWidth, setDrawerWidth] = useState(860)
  const [treeWidth, setTreeWidth] = useState(280)
  /** 定位令牌：seq 每次定位递增，树行据此判断是定位居中还是手动点击 */
  const [reveal, setReveal] = useState<{ path: string; seq: number }>({ path: '', seq: 0 })

  /**
   * 抽屉当前展示的根目录。默认跟工作台的主工作目录，
   * 点到别的终端（如编排/团队子终端）里的路径时会跟到那个终端自己的目录，
   * 否则树是 A 目录、文件却在 B 目录，选中项与树永远对不上。
   */
  const [rootDir, setRootDir] = useState(workDir)
  const rootDirRef = useRef(workDir)
  rootDirRef.current = rootDir

  const treeDataRef = useRef<TreeNodeData[]>([])
  treeDataRef.current = treeData

  // 1. 初始化或切项目时加载根目录
  const loadRoot = useCallback(async (dir: string) => {
    if (!dir) {
      setTreeData([])
      return
    }
    try {
      const items = await window.clichilds.fsListDir({ workDir: dir })
      setTreeData(itemsToNodes(items, 0))
    } catch {
      setTreeData([])
    }
  }, [])

  useEffect(() => {
    setRootDir(workDir)
    if (workDir) {
      void loadRoot(workDir)
      setSelectedPath(null)
      setContent(null)
      setExpandedDirs(new Set())
      // 换项目后旧的定位令牌必须失效，否则新树里同名相对路径会被误居中
      setReveal((prev) => ({ path: '', seq: prev.seq }))
    }
  }, [workDir, loadRoot])

  // 2. 加载选中的文件内容（dirOverride 用于定位别的终端目录下的文件）
  const selectFile = useCallback(async (relPath: string, dirOverride?: string) => {
    const currentDir = dirOverride || rootDirRef.current
    if (!currentDir || !relPath) return
    setSelectedPath(relPath)
    setIsLoadingContent(true)
    try {
      const result = await window.clichilds.fsReadFile({ workDir: currentDir, relativePath: relPath })
      setContent(result)
    } catch {
      setContent({ media: 'unsupported', size: 0, text: '读取文件内容失败。' })
    } finally {
      setIsLoadingContent(false)
    }
  }, [])

  // 3. 展开/折叠目录节点
  const toggleExpand = useCallback(async (dirRelPath: string, forceExpand?: boolean) => {
    const currentDir = rootDirRef.current
    if (!currentDir) return

    setExpandedDirs((prev) => {
      const next = new Set(prev)
      const isCurrentlyExpanded = next.has(dirRelPath)
      const shouldExpand = forceExpand !== undefined ? forceExpand : !isCurrentlyExpanded

      if (shouldExpand) {
        next.add(dirRelPath)
      } else {
        next.delete(dirRelPath)
      }
      return next
    })

    const findNode = (nodes: TreeNodeData[]): TreeNodeData | null => {
      for (const n of nodes) {
        if (n.item.path === dirRelPath) return n
        if (n.children && n.children.length > 0) {
          const hit = findNode(n.children)
          if (hit) return hit
        }
      }
      return null
    }

    const currentTree = treeDataRef.current
    const targetNode = findNode(currentTree)
    if (targetNode && !targetNode.isLoaded && !targetNode.isLoading) {
      setTreeData((cur) => setTreeNodeLoading(cur, dirRelPath, true))
      try {
        const subItems = await window.clichilds.fsListDir({ workDir: currentDir, dirPath: dirRelPath })
        const subNodes = itemsToNodes(subItems, targetNode.depth + 1)
        setTreeData((cur) => updateTreeNodeChildren(cur, dirRelPath, subNodes))
      } catch {
        setTreeData((cur) => updateTreeNodeChildren(cur, dirRelPath, []))
      }
    }
  }, [])

  // 4. 智能定位文件并在树中自动展开各级父目录
  const locateAndSelect = useCallback(
    async (target: string, dirOverride?: string, alternates?: string[]): Promise<void> => {
      const dir = (dirOverride || rootDirRef.current || '').trim()
      const cleanTarget = target.trim().replace(/^@+/, '')
      if (!cleanTarget) return
      // 抽屉已打开却什么都不发生最难排查：缺工作目录时明确告诉用户，不再静默返回
      if (!dir) {
        toastFail(`缺少工作目录，无法定位文件: ${cleanTarget}`)
        return
      }

      // 终端硬折行会把路径切两截：调用方给的 alternates 是拼回去的写法，按顺序验证；
      // 优先尝试带文件名扩展名或更长、更完整的拼接候选，再尝试被截断的半截片段
      const allCandidates = [cleanTarget, ...(alternates ?? []).map((t) => t.trim().replace(/^@+/, ''))]
        .filter((t) => Boolean(t))
        .filter((t, i, arr) => arr.indexOf(t) === i)

      const tries = allCandidates
        .sort((a, b) => {
          const aExt = hasFileExtension(a)
          const bExt = hasFileExtension(b)
          if (aExt && !bExt) return -1
          if (!aExt && bExt) return 1
          return b.length - a.length
        })
        .slice(0, 6)

      // 优先激活打开资源管理器抽屉
      setOpen(true)

      // 点的是别的终端目录下的文件：整棵树跟过去，否则树与选中项永远对不上
      let tree = treeDataRef.current
      if (dir !== rootDirRef.current) {
        setRootDir(dir)
        setExpandedDirs(new Set())
        setReveal((prev) => ({ path: '', seq: prev.seq }))
        // 新根目录的树由下面的展开流程一次性建好，不再单独 loadRoot：
        // 两个异步写同一份 treeData 会互相覆盖，展开状态可能被冲掉
        tree = []
      }

      let relPath = ''
      let ambiguous: string[] = []
      for (const candidate of tries) {
        try {
          const result = await window.clichilds.fsLocateFile({ workDir: dir, target: candidate })
          if (result.found && result.relativePath) {
            relPath = result.relativePath
            break
          }
          if (result.candidates && result.candidates.length > ambiguous.length) {
            ambiguous = result.candidates
          }
        } catch {
          // 单个候选失败不能判整体失败：折行拼法本来就是逐个试出来的
        }
      }

      if (!relPath) {
        if (ambiguous.length > 0) {
          const shown = ambiguous.slice(0, 3).join('、')
          const more = ambiguous.length > 3 ? ` 等 ${ambiguous.length} 个` : ''
          toastFail(`有多个同名文件，无法确定打开哪一个：${shown}${more}`)
        } else {
          toastFail(`在当前项目中未找到匹配的文件: ${cleanTarget}`)
        }
        return
      }

      try {
        // 解析各级祖先目录路径
        const parts = relPath.split('/')
        const ancestors: string[] = []
        let acc = ''
        for (let i = 0; i < parts.length - 1; i++) {
          acc = acc ? `${acc}/${parts[i]}` : parts[i]
          ancestors.push(acc)
        }

        // 确保从根到末级祖先目录在树中逐层加载
        if (tree.length === 0) {
          try {
            const rootItems = await window.clichilds.fsListDir({ workDir: dir })
            tree = itemsToNodes(rootItems, 0)
          } catch {
            tree = []
          }
        }

        const findNodeInTree = (nodes: TreeNodeData[], path: string): TreeNodeData | null => {
          for (const n of nodes) {
            if (n.item.path === path) return n
            if (n.children && n.children.length > 0) {
              const hit = findNodeInTree(n.children, path)
              if (hit) return hit
            }
          }
          return null
        }

        for (let i = 0; i < ancestors.length; i++) {
          const anc = ancestors[i]
          const isLeafAncestor = i === ancestors.length - 1
          let node = findNodeInTree(tree, anc)

          // 若已有树中找不到该祖先节点（说明其父目录快照过旧，未包含新生成的会话或子目录），
          // 则强制重载上一层目录（i === 0 时为根目录，否则为 ancestors[i-1]）
          if (!node) {
            const parentPath = i === 0 ? '' : ancestors[i - 1]
            try {
              const parentItems = await window.clichilds.fsListDir({
                workDir: dir,
                dirPath: parentPath || undefined
              })
              if (i === 0) {
                tree = itemsToNodes(parentItems, 0)
              } else {
                const parentNode = findNodeInTree(tree, parentPath)
                if (parentNode) {
                  const subNodes = itemsToNodes(parentItems, parentNode.depth + 1)
                  tree = updateTreeNodeChildren(tree, parentPath, subNodes)
                }
              }
              node = findNodeInTree(tree, anc)
            } catch {
              // 容错降级
            }
          }

          // 祖先目录尚未加载子项，或是直接父级目录（确保最新生成的文件在子项中）：拉取子项并挂载
          if (node && node.item.isDirectory && (!node.isLoaded || isLeafAncestor)) {
            try {
              const subItems = await window.clichilds.fsListDir({ workDir: dir, dirPath: anc })
              const subNodes = itemsToNodes(subItems, node.depth + 1)
              tree = updateTreeNodeChildren(tree, anc, subNodes)
            } catch {
              // 容错降级
            }
          }
        }

        // 清空树过滤关键字，确保定位到的节点可见
        setFilterKeyword('')
        setTreeData(tree)
        setExpandedDirs((prev) => {
          const next = new Set(prev)
          for (const anc of ancestors) {
            next.add(anc)
          }
          return next
        })

        // 选中目标文件并加载内容；令牌与选中同批提交，树行渲染后执行居中
        setSelectedPath(relPath)
        setReveal((prev) => ({ path: relPath, seq: prev.seq + 1 }))
        void selectFile(relPath, dir)
      } catch {
        toastFail(`定位文件失败: ${cleanTarget}`)
      }
    },
    [selectFile]
  )

  // 5. 监听来自终端点击等外部触发的定位请求
  useEffect(() => {
    const off = onExplorerOpen((event) => {
      setOpen(true)
      if (event.target) {
        void locateAndSelect(event.target, event.workDir, event.alternates)
      }
    })
    return off
  }, [locateAndSelect])

  return {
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
    refreshTree: () => loadRoot(rootDirRef.current)
  }
}
