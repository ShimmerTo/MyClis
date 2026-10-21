import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'

/** 稳定会话目录相对路径；拒绝缺参，避免误写到名为 undefined 的公共目录。 */
export function workspaceRelativePath(id: string): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw new Error('无效的会话目录标识')
  return `.clichilds/${id}`
}

/** 预建主 CLI 与子 CLI 共用的会话工作目录。 */
export function ensureSessionWorkspace(workDir: string, id: string): string {
  const root = join(workDir, workspaceRelativePath(id))
  for (const name of ['requests', 'results', 'prompts']) mkdirSync(join(root, name), { recursive: true })
  return root
}

/**
 * 为 WSL 等终端写入脚本化启动引导，避开 Shell 单行输入缓冲区截断与巨长命令刷屏。
 * 成功写入后返回简短的 `bash ./.clichilds/<id>/boot.sh`，失败或非 WSL 则原样返回原命令。
 */
export function writeBootScript(
  workDir: string,
  workspaceSessionId: string,
  command: string,
  shell: string,
  suffix = ''
): string {
  if (shell !== 'wsl') return command
  try {
    const rel = workspaceRelativePath(workspaceSessionId)
    const scriptName = suffix ? `boot-${suffix}.sh` : 'boot.sh'
    const scriptPath = join(workDir, rel, scriptName)
    mkdirSync(join(workDir, rel), { recursive: true })
    writeFileSync(scriptPath, `#!/usr/bin/env bash\nexec ${command}\n`, 'utf-8')
    const posixPath = `${rel.replace(/\\/g, '/')}/${scriptName}`
    return `bash ./${posixPath}`
  } catch (err) {
    console.error('写入启动引导脚本失败，回退直接命令行', err)
    return command
  }
}
