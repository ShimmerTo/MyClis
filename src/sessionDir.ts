/**
 * 任务会话目录（绝对路径）：<工作目录>/.clichilds/<会话 id>。
 * 纯终端页卡或未记录 workspaceSessionId 的旧会话没有任务目录，返回 undefined，调用方据此隐藏入口。
 */
export function sessionTaskDir(workDir: string, workspaceSessionId?: string): string | undefined {
  if (!workDir || !workspaceSessionId) return undefined
  // 与 electron/sessions/workspace.ts 的 workspaceRelativePath 同一白名单：不合法就不拼路径，避免打开目录之外的路径
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(workspaceSessionId)) return undefined
  return `${workDir.replace(/[\\/]+$/, '')}/.clichilds/${workspaceSessionId}`
}
