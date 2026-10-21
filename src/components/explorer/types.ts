import type { ExplorerFileContent, ExplorerItem } from '@shared/types'

/** 树节点数据结构（带子节点状态） */
export interface TreeNodeData {
  item: ExplorerItem
  depth: number
  isLoaded: boolean
  isLoading: boolean
  children?: TreeNodeData[]
}

/** 资源管理器事件定义 */
export interface ExplorerOpenEvent {
  workDir: string
  target?: string
}

/** 资源管理器视图状态 */
export interface ExplorerState {
  open: boolean
  maximized: boolean
  workDir: string
  selectedPath: string | null
  content: ExplorerFileContent | null
  isLoadingContent: boolean
  treeData: TreeNodeData[]
  expandedDirs: Set<string>
  filterKeyword: string
}
