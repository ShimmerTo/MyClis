import type { ChangeKind, GitConflictKind } from '@shared/types'
import { CONFLICT_LABEL } from '@shared/git'
import { errorText } from '../ChangesDrawer'

export { errorText }

/** 提交详情里文件状态的徽标字母；复制沿用重命名的颜色 */
export const STATUS_BADGE: Record<ChangeKind | 'copied', string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  untracked: 'U',
  conflicted: 'C',
  bothDeleted: 'D',
  typechange: 'T',
  copied: 'C'
}

/** 提交详情里文件状态的中文说明 */
export const STATUS_TITLE: Record<ChangeKind | 'copied', string> = {
  modified: '已修改',
  added: '新增',
  deleted: '已删除',
  renamed: '重命名',
  untracked: '未跟踪',
  conflicted: '冲突',
  bothDeleted: '双方均已删除',
  typechange: '类型变化',
  copied: '复制'
}

/** 冲突类型的中文短标签 */
export function conflictLabel(kind: GitConflictKind): string {
  return CONFLICT_LABEL[kind]
}

/** 冲突文件行徽标：删除类给 D，其余给 C */
export function conflictBadge(kind: GitConflictKind): string {
  return kind === 'both-deleted' || kind === 'deleted-by-us' || kind === 'deleted-by-them' ? 'D' : 'C'
}

/** 本地时间：YYYY-MM-DD HH:mm */
export function formatLogDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

/** 相对时间：一周内给「x 分钟前」，更早给本地日期 */
export function relativeTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const diff = Date.now() - date.getTime()
  if (diff < 0) return formatLogDate(iso)
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return formatLogDate(iso)
}

/** 日志提交行上的分支/标签：去掉 HEAD 指针前缀，最多显示两个 */
export function refsLabel(refs: string[]): string {
  return refs
    .map((ref) => ref.replace(/^HEAD -> /, '').trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' · ')
}