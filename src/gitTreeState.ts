import { useEffect, useState } from 'react'

/** Git 变更树栏宽度取值范围与默认值（px） */
export const GIT_TREE_WIDTH_MIN = 160
export const GIT_TREE_WIDTH_MAX = 600
export const GIT_TREE_WIDTH_DEFAULT = 268

/** 本地持久化键名：遵循项目点分隔小驼峰命名规范 */
export const GIT_TREE_WIDTH_STORAGE_KEY = 'clichilds.gitTreeWidth'

/** 模块级内存缓存：多组件实例共享同一份宽度，避免重复读盘 */
let cachedTreeWidth: number = (() => {
  try {
    const raw = localStorage.getItem(GIT_TREE_WIDTH_STORAGE_KEY)
    if (!raw) return GIT_TREE_WIDTH_DEFAULT
    const val = Number(raw)
    if (!Number.isFinite(val)) return GIT_TREE_WIDTH_DEFAULT
    return Math.round(Math.max(GIT_TREE_WIDTH_MIN, Math.min(GIT_TREE_WIDTH_MAX, val)))
  } catch {
    return GIT_TREE_WIDTH_DEFAULT
  }
})()

const listeners = new Set<(width: number) => void>()

/**
 * 订阅 Git 变更左侧树栏宽度
 */
export function useGitTreeWidth(): number {
  const [width, setWidth] = useState(cachedTreeWidth)

  useEffect(() => {
    listeners.add(setWidth)
    return () => {
      listeners.delete(setWidth)
    }
  }, [])

  return width
}

/**
 * 拖动调整宽度：仅更新内存与通知监听器，高帧率平滑缩放，不在此处写 localStorage
 */
export function setGitTreeWidth(width: number): void {
  const clamped = Math.round(Math.max(GIT_TREE_WIDTH_MIN, Math.min(GIT_TREE_WIDTH_MAX, width)))
  if (clamped === cachedTreeWidth) return
  cachedTreeWidth = clamped
  for (const listener of listeners) {
    listener(clamped)
  }
}

/**
 * 拖动结束（pointerup）：持久化落盘至 localStorage
 */
export function persistGitTreeWidth(width?: number): void {
  const target = width !== undefined ? width : cachedTreeWidth
  const clamped = Math.round(Math.max(GIT_TREE_WIDTH_MIN, Math.min(GIT_TREE_WIDTH_MAX, target)))
  cachedTreeWidth = clamped
  try {
    localStorage.setItem(GIT_TREE_WIDTH_STORAGE_KEY, String(clamped))
  } catch {
    // 忽略私密模式或存储限额报错
  }
  for (const listener of listeners) {
    listener(clamped)
  }
}
