/**
 * 长期记忆页上次选中的工作目录：只记在前端 localStorage，不进配置 ——
 * 它是「上次看哪个项目」的临时记忆，不是产品设置。
 * 存用户选中的配置原文，比较时统一用 notes.ts 的 sameDir，避免大小写/分隔符差异造成下拉框选不中。
 */
const KEY = 'myclis.memory.selectedWorkDir'

export function rememberMemoryWorkDir(dir?: string | null): void {
  const value = dir?.trim()
  if (!value) return
  try {
    localStorage.setItem(KEY, value)
  } catch {
    // 隐私模式或配额异常时不影响会话切换
  }
}

export function getMemoryWorkDir(): string {
  try {
    return localStorage.getItem(KEY)?.trim() ?? ''
  } catch {
    return ''
  }
}
