import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { CliAdapter } from '../cli/types'
import type { SkillFile } from './generator'

/**
 * clichilds 写到过或内置的全部 skill 名。
 * 1. 用于清理已废弃或更名后的同名残留；
 * 2. 在 .myclis-managed.json 丢失时，避免将系统内置技能误判为用户自有技能而阻断启动。
 */
const KNOWN_MANAGED = new Set([
  'myclis-design',
  'myclis-code',
  'myclis-review',
  'myclis-ssh',
  'myclis-db',
  'myclis-desktop',
  'myclis-memory',
  'myclis-commit-push',
  // 历史更名前的旧命令名，保留以清理残留
  'myclis-rename',
  'myclis-check-design',
  'childsdesign',
  'childscode',
  'childsreview'
])

const MANIFEST = '.myclis-managed.json'

function readManaged(dir: string): Set<string> {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf-8')) as { names?: unknown }
    return new Set(Array.isArray(parsed.names) ? parsed.names.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function writeManaged(dir: string, names: Set<string>): void {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, MANIFEST)
  const content = JSON.stringify({ version: 1, names: [...names].sort() }, null, 2)
  const tmp = `${path}.tmp`
  try {
    writeFileSync(tmp, content, 'utf-8')
    renameSync(tmp, path)
  } catch {
    // 跨 UNC/网络驱动器重命名失败时，兜底直接写入
    try {
      writeFileSync(path, content, 'utf-8')
    } catch {}
  } finally {
    try {
      if (existsSync(tmp)) rmSync(tmp, { force: true })
    } catch {}
  }
}

/**
 * 校验目标技能是否属于 MyClis 托管文件：
 * 1. 在历史清单 previous 或已知内置 KNOWN_MANAGED 名单中；
 * 2. 或文件内容包含 MyClis 专属特征标记（如「clichilds 固定执行流程」），安全接管打破死锁。
 */
function isSystemManaged(
  targetKind: 'skills' | 'prompts',
  targetPath: string,
  name: string,
  previous: Set<string>
): boolean {
  if (previous.has(name) || KNOWN_MANAGED.has(name)) {
    return true
  }
  try {
    const fileToCheck = targetKind === 'skills' ? join(targetPath, 'SKILL.md') : targetPath
    if (existsSync(fileToCheck)) {
      const text = readFileSync(fileToCheck, 'utf-8')
      if (
        text.includes('clichilds 固定执行流程') ||
        text.includes('MyClis') ||
        text.includes('clichilds')
      ) {
        return true
      }
    }
  } catch {}
  return false
}

/** SKILL.md front-matter（skills 目录形式，qoder / codebuddy / pi 通用） */
function skillMd(f: SkillFile): string {
  return `---\nname: ${f.name}\ndescription: ${f.description.replace(/\n/g, ' ')}\n---\n\n${f.body}\n`
}

/**
 * 按适配器声明的注入目标写入 skills / 自定义命令，并清掉已废弃的同名残留。
 * skills  -> <dir>/<name>/SKILL.md
 * prompts -> <dir>/<name>.md（codex 自定义命令，自动获得 /<name> 调用）
 *
 * files 传空数组 = 撤掉本应用在这个 CLI 上写过的一切（换主 CLI、删档案时用）。
 * 目录本身都不存在时直接跳过：那说明这个 CLI 从没被注入过，不该为了撤而先建一个目录。
 */
export function injectSkills(adapter: CliAdapter, files: SkillFile[], home: string): string[] {
  const written: string[] = []
  const keep = new Set(files.map((f) => f.name))
  for (const target of adapter.skillTargets(home)) {
    const previous = readManaged(target.dir)
    if (files.length === 0 && previous.size === 0 && !existsSync(target.dir)) continue
    for (const f of files) {
      if (target.kind === 'skills') {
        const dir = join(target.dir, f.name)
        const owned = isSystemManaged('skills', dir, f.name, previous)
        if (existsSync(dir) && !owned) {
          throw new Error(`命令 /${f.name} 与 ${adapter.label} 中的用户自有 skill 冲突，未覆盖：${dir}`)
        }
        mkdirSync(dir, { recursive: true })
        const p = join(dir, 'SKILL.md')
        writeFileSync(p, skillMd(f), 'utf-8')
        written.push(p)
      } else {
        mkdirSync(target.dir, { recursive: true })
        const p = join(target.dir, `${f.name}.md`)
        const owned = isSystemManaged('prompts', p, f.name, previous)
        if (existsSync(p) && !owned) {
          throw new Error(`命令 /${f.name} 与 ${adapter.label} 中的用户自有 prompt 冲突，未覆盖：${p}`)
        }
        writeFileSync(p, f.body, 'utf-8')
        written.push(p)
      }
    }
    for (const stale of new Set([...previous, ...KNOWN_MANAGED])) {
      if (keep.has(stale)) continue
      const p = target.kind === 'skills' ? join(target.dir, stale) : join(target.dir, `${stale}.md`)
      rmSync(p, { recursive: true, force: true })
    }
    writeManaged(target.dir, keep)
  }
  return written
}
