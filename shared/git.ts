import type { GitConflictKind } from './types'

/**
 * 由 git status porcelain 的 XY 两列判定未合并条目类型。
 * 主进程冲突服务与渲染层冲突页共用这一份判断，避免两边各写一套组合。
 */
export function conflictKindOf(x: string, y: string): GitConflictKind | null {
  switch (x + y) {
    case 'UU':
      return 'both-modified'
    case 'AA':
      return 'both-added'
    case 'AU':
      return 'added-by-us'
    case 'UA':
      return 'added-by-them'
    case 'DU':
      return 'deleted-by-us'
    case 'UD':
      return 'deleted-by-them'
    case 'DD':
      return 'both-deleted'
    default:
      return null
  }
}

/** 该条目是否属于冲突页范围（普通修改/新增/删除不算） */
export function isConflictPair(x: string, y: string): boolean {
  return conflictKindOf(x, y) !== null
}

/**
 * 提交前是否需要把工作区内容补进 index。
 * 只看 Y 列（工作区相对 index）：`MM` 这类「已暂存一版、工作区又改了」的文件必须再 add，
 * 否则勾选后提交的是旧快照；未跟踪 `??` 的 Y 是 `?`，同样需要 add。
 */
export function needsStage(file: { x: string; y: string }): boolean {
  if (isConflictPair(file.x, file.y)) return false
  return file.y !== ' '
}

/** 冲突类型对应的中文短标签，用于文件行徽标与提示 */
export const CONFLICT_LABEL: Record<GitConflictKind, string> = {
  'both-modified': '冲突',
  'both-added': '双方新增',
  'added-by-us': '我们新增',
  'added-by-them': '他们新增',
  'deleted-by-us': '我们删除',
  'deleted-by-them': '他们删除',
  'both-deleted': '双方已删除'
}