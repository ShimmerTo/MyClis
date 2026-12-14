/** 日志页三栏宽度（px）：分支栏与提交列表各存一份，松手才写 localStorage */
export const GIT_LOG_BRANCH_WIDTH_MIN = 150
export const GIT_LOG_BRANCH_WIDTH_MAX = 420
export const GIT_LOG_BRANCH_WIDTH_DEFAULT = 200
export const GIT_LOG_COMMITS_WIDTH_MIN = 220
export const GIT_LOG_COMMITS_WIDTH_MAX = 560
export const GIT_LOG_COMMITS_WIDTH_DEFAULT = 330

export const GIT_LOG_BRANCH_WIDTH_KEY = 'clichilds.gitLogBranchWidth'
export const GIT_LOG_COMMITS_WIDTH_KEY = 'clichilds.gitLogCommitsWidth'

/** 读取已保存的栏宽；缺失或损坏时回退默认值，并按区间钳制 */
export function loadStoredWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    const value = Number(raw)
    if (!Number.isFinite(value)) return fallback
    return Math.round(Math.max(min, Math.min(max, value)))
  } catch {
    return fallback
  }
}

/** 拖动结束（pointerup）时落盘；私密模式或存储限额报错直接忽略 */
export function saveStoredWidth(key: string, width: number): void {
  try {
    localStorage.setItem(key, String(Math.round(width)))
  } catch {
    // 忽略存储不可用
  }
}
