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
 * 写入脚本化启动引导，避开 Shell 单行输入缓冲区截断与巨长命令刷屏：
 * WSL 写 boot.sh 返回 `bash ./.clichilds/<id>/boot.sh`（原有方式，保持不动）；
 * PowerShell 写 boot.ps1 返回读回执行的短命令（见下方注释）。
 * 成功写入后返回短命令，失败或其它终端则原样返回原命令。
 */
export function writeBootScript(
  workDir: string,
  workspaceSessionId: string,
  command: string,
  shell: string,
  suffix = ''
): string {
  if (shell === 'powershell') {
    try {
      const rel = workspaceRelativePath(workspaceSessionId)
      const scriptName = suffix ? `boot-${suffix}.ps1` : 'boot.ps1'
      const scriptPath = join(workDir, rel, scriptName)
      mkdirSync(join(workDir, rel), { recursive: true })
      writeFileSync(scriptPath, command, 'utf-8')
      const posixPath = `${rel.replace(/\\/g, '/')}/${scriptName}`
      // PowerShell 默认执行策略会拦下 `& ./boot.ps1`；改成读出脚本文本再执行，不经过「运行脚本文件」。
      // -Encoding UTF8 保证无 BOM 的中文正文不被当 GBK 读；整行是短命令，避开终端键盘输入缓冲区长度限制；
      // 内部由 toShellLine 将 .cmd 脚本解包为 Win32 原生 node 进程执行，彻底规避 cmd.exe 8191 字符上限与 ExecutionPolicy。
      return `Invoke-Expression (Get-Content -Raw -Encoding UTF8 -LiteralPath './${posixPath}')`
    } catch (err) {
      console.error('写入 PowerShell 启动引导脚本失败，回退直接命令行', err)
      return command
    }
  }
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
