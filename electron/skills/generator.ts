import type { AppConfig, SkillDialect } from '../../shared/types'
import { permissionLabelOf, profileLabel } from '../../shared/profile'
import { getAdapter } from '../cli/registry'
import type { SkillAssignment, SkillCtx, SkillFile } from './templates'
import { buildSkillFiles } from './templates'
import { SSH_SKILL } from './sshSkill'
import { DATABASE_SKILL } from './databaseSkill'
import { DESKTOP_SKILL } from './desktopSkill'
import { MEMORY_SKILL } from './memorySkill'

/**
 * 由当前配置渲染全部 skills 文件。
 * 新增一个触发命令：在 templates 里加一项并注册到 buildSkillFiles。
 */
export function generateSkillFiles(
  cfg: AppConfig,
  bridgeUrl: string,
  dialect: SkillDialect
): SkillFile[] {
  // 清单由实时配置解析，主 CLI 照着它填 targets；写进正文会被用户改旧。
  const assigned = (ids: string[]): SkillAssignment[] =>
    ids.flatMap((id) => {
      const profile = cfg.cliConfigs.find((item) => item.id === id)
      const adapter = profile ? getAdapter(profile.cli) : undefined
      if (!profile || !adapter) return []
      return [
        {
          id: profile.id,
          label: profileLabel(
            profile,
            adapter.label,
            permissionLabelOf(adapter.permissionOptions, profile.permissionMode)
          )
        }
      ]
    })
  const ctx: SkillCtx = {
    bridgeUrl,
    commands: cfg.commands,
    assignments: {
      design: assigned(cfg.launch.designCliIds),
      write: assigned(cfg.launch.codeWriterCliIds),
      review: assigned(cfg.launch.codeReviewCliIds),
      // 知识库命令只读写本机知识文档，不调度子 CLI
      knowledge: []
    },
    customAssignments: Object.fromEntries(cfg.commands
      .filter((command) => command.enabled && !command.builtinKind && command.allowChildClis === true)
      .map((command) => [command.id, assigned(command.childCliIds ?? [])])),
    dialect
  }
  // SSH / Database 的说明始终注入：这两个能力没有开关，主 CLI 一律可用
  const files = buildSkillFiles(ctx)
  files.push(SSH_SKILL, DATABASE_SKILL, DESKTOP_SKILL)
  if (cfg.memory?.enabled) {
    files.push(MEMORY_SKILL)
  }
  const names = new Set<string>()
  for (const file of files) {
    const name = file.name.toLowerCase()
    if (names.has(name)) throw new Error(`命令名称重复：${file.name}`)
    names.add(name)
  }
  return files
}

export type { SkillFile, SkillCtx } from './templates'
export { DEFAULT_PROMPTS, PLACEHOLDER_HINT } from '../../shared/skillPrompts'
