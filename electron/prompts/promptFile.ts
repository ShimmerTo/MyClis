import { randomUUID } from 'crypto'
import { basename, join, resolve } from 'path'
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { workspaceRelativePath } from '../sessions/workspace'

/** 超过这个时长的临时文件视为上次崩溃留下的残骸，写新文件时顺手清掉 */
const STALE_MS = 24 * 60 * 60 * 1000

/**
 * 层1 投递用的临时文件：把任务正文写在工作目录内，命令行只带路径。
 * 必须落在工作目录内 —— 实测 qodercli 会拒绝读取工作区之外的文件。
 * 路径一律用正斜杠的相对路径，避开 PowerShell 与 WSL 里的 POSIX shell 对反斜杠的不同处理。
 */
export interface PromptFile {
  /** 相对工作目录的路径，进命令行 */
  rel: string
  /** 绝对路径，用于清理 */
  abs: string
}

/** 命令行里的单行引导语：短、无引号、无 shell 特殊字符 */
export const PROMPT_LEAD = '请先按下面引用的任务文件执行'

export function writePromptFile(workDir: string, text: string, workspaceSessionId: string): PromptFile {
  const subdir = `${workspaceRelativePath(workspaceSessionId)}/prompts`
  const dir = join(resolve(workDir), subdir)
  mkdirSync(dir, { recursive: true })
  sweepStale(dir)
  const abs = join(dir, `${randomUUID()}.md`)
  writeFileSync(abs, text, 'utf-8')
  return { rel: `${subdir}/${basename(abs)}`, abs }
}

/**
 * 清掉同会话目录里过期的投递正文。终端退出已不再删除文件（历史正文与结果文档里的
 * 路径仍会被点击），只能靠每次写新文件时按时间兜一次底。注意该兜底只在同一会话
 * 目录再次投递时触发，长期不派发的会话会一直保留旧文件。
 */
function sweepStale(dir: string): void {
  const now = Date.now()
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.md')) continue
      const file = join(dir, name)
      const age = now - statSync(file).mtimeMs
      if (age > STALE_MS) rmSync(file, { force: true })
    }
  } catch (error) {
    console.error('清理投递临时文件失败', error)
  }
}

/** 删除临时文件。只在终端创建失败（没起来）时调用；正常退出与投递确认后都不删 */
export function removePromptFile(file?: string): void {
  if (!file) return
  try {
    rmSync(file, { force: true })
  } catch (error) {
    console.error('删除投递临时文件失败', error)
  }
}
