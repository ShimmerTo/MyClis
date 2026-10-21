import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExplorerFileContent, ExplorerItem } from '@shared/types'
import type { ExplorerOpenEvent, TreeNodeData } from './types'
import { toast } from '../ToastHost'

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
 * 全局发起打开资源管理器并定位文件的请求
 */
export function requestExplorerOpen(workDir: string, target?: string): void {
  for (const fn of listeners) {
    try {
      fn({ workDir, target })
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

export function useExplorer(workDir: string) {
  const [open, setOpen] = useState(false)
  const [maximized, setMaximized] = useState(false)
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

  const activeWorkDirRef = useRef(workDir)
  activeWorkDirRef.current = workDir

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
    if (workDir) {
      void loadRoot(workDir)
      setSelectedPath(null)
      setContent(null)
      setExpandedDirs(new Set())
      // 换项目后旧的定位令牌必须失效，否则新树里同名相对路径会被误居中
      setReveal((prev) => ({ path: '', seq: prev.seq }))
    }
  }, [workDir, loadRoot])

  // 2. 加载选中的文件内容
  const selectFile = useCallback(async (relPath: string) => {
    const currentDir = activeWorkDirRef.current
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
    const currentDir = activeWorkDirRef.current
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
  const locateAndSelect = useCallback(async (target: string) => {
    const currentDir = activeWorkDirRef.current
    if (!currentDir || !target) return

    const cleanTarget = target.trim().replace(/^@+/, '')
    // 优先激活打开资源管理器抽屉
    setOpen(true)

    try {
      const locateResult = await window.clichilds.fsLocateFile({ workDir: currentDir, target: cleanTarget })
      if (!locateResult.found || !locateResult.relativePath) {
        toast(`在当前项目中未找到匹配的文件: ${cleanTarget}`)
        return
      }

      const relPath = locateResult.relativePath

      // 解析各级祖先目录路径
      const parts = relPath.split('/')
      const ancestors: string[] = []
      let acc = ''
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i]
        ancestors.push(acc)
      }

      // 确保从根到末级祖先目录在树中逐层加载
      let tree = treeDataRef.current
      if (tree.length === 0) {
        try {
          const rootItems = await window.clichilds.fsListDir({ workDir: currentDir })
          tree = itemsToNodes(rootItems, 0)
        } catch {
          tree = []
        }
      }

      for (let i = 0; i < ancestors.length; i++) {
        const anc = ancestors[i]
        const findNode = (nodes: TreeNodeData[]): TreeNodeData | null => {
          for (const n of nodes) {
            if (n.item.path === anc) return n
            if (n.children && n.children.length > 0) {
              const hit = findNode(n.children)
              if (hit) return hit
            }
          }
          return null
        }
        const node = findNode(tree)
        if (node && node.item.isDirectory && !node.isLoaded) {
          try {
            const subItems = await window.clichilds.fsListDir({ workDir: currentDir, dirPath: anc })
            const subNodes = itemsToNodes(subItems, node.depth + 1)
            tree = updateTreeNodeChildren(tree, anc, subNodes)
          } catch {
            // 容错降级
          }
        }
      }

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
      void selectFile(relPath)
    } catch {
      toast(`定位文件失败: ${cleanTarget}`)
    }
  }, [selectFile])

  // 5. 监听来自终端点击等外部触发的定位请求
  useEffect(() => {
    const off = onExplorerOpen((event) => {
      setOpen(true)
      if (event.target) {
        void locateAndSelect(event.target)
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
    selectFile,
    toggleExpand,
    locateAndSelect,
    refreshTree: () => loadRoot(workDir)
  }
}
