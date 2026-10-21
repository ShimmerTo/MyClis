import type { CliTeam } from './types'

/** CLI 团队规模与文本长度上限：设置页输入与保存校验共用 */
export const MAX_TEAM_MEMBERS = 12
export const MAX_TEAM_NAME = 40
export const MAX_TEAM_PROMPT = 4000
export const MAX_TEAM_SPECIALTIES = 200

export interface TeamValidationOptions {
  /** 当前配置里全部 CLI 档案 id */
  profileIds: string[]
}

/**
 * 团队结构校验：只查「能不能启动/保存」，不依赖 CLI 安装状态。
 * 未安装的 CLI 在启动面板会单独提示，这里不把它判成配置错误。
 */
export function validateTeam(team: CliTeam, opts: TeamValidationOptions): string[] {
  const errors: string[] = []
  const profileIds = new Set(opts.profileIds)
  const name = team.name?.trim() ?? ''
  if (!name) errors.push('团队名称不能为空')
  else if (name.length > MAX_TEAM_NAME) errors.push(`团队名称不能超过 ${MAX_TEAM_NAME} 字`)

  const mainProfileId = team.mainProfileId?.trim() ?? ''
  if (!mainProfileId) errors.push('请选择主 CLI')
  else if (!profileIds.has(mainProfileId)) errors.push('主 CLI 引用了不存在的 CLI 设置，请重新选择')

  // 团队提示词选填：留空时由注入端省略，纯空白按空处理
  const prompt = team.prompt?.trim() ?? ''
  if (prompt.length > MAX_TEAM_PROMPT) {
    errors.push(`主 CLI 提示词不能超过 ${MAX_TEAM_PROMPT} 字`)
  }

  const members = team.members ?? []
  if (members.length === 0) errors.push('至少添加一个子 CLI')
  if (members.length > MAX_TEAM_MEMBERS) errors.push(`子 CLI 最多 ${MAX_TEAM_MEMBERS} 个`)
  const seen = new Set<string>()
  for (const [index, member] of members.entries()) {
    const profileId = member.profileId?.trim() ?? ''
    if (!profileId) {
      errors.push(`第 ${index + 1} 个子 CLI 尚未选择`)
      continue
    }
    if (!profileIds.has(profileId)) errors.push(`第 ${index + 1} 个子 CLI 引用了不存在的 CLI 设置`)
    // 允许子 CLI 与主 CLI 使用同一份设置（会另起子终端）；但成员之间仍不能重复占同一份设置
    if (seen.has(profileId)) errors.push('同一个 CLI 设置不能重复加入团队')
    seen.add(profileId)
    if ((member.specialties ?? '').length > MAX_TEAM_SPECIALTIES) {
      errors.push(`第 ${index + 1} 个子 CLI 的擅长任务说明不能超过 ${MAX_TEAM_SPECIALTIES} 字`)
    }
  }
  return errors
}
