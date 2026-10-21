// 会话原始载荷脱水与清洗器 (Sanitizer)
import { execSync } from 'child_process'
import type { ChatEntry } from '../../shared/types'

/** 脱水清洗后的精简载荷 */
export interface CleanPayload {
  /** 纯净对话流（已剔除思考过程与大段代码块） */
  dialogueLog: string
  /** 执行失败的工具报错遥测摘要 */
  failedOps: string[]
}

/**
 * 将原始会话的 ChatEntry 流脱水清洗为高信噪比文本
 * @param entries 会话原始消息流
 */
export function sanitizeTranscript(entries: ChatEntry[]): CleanPayload {
  const dialogue: string[] = []
  const failedOps: string[] = []

  for (const entry of entries) {
    // 1) 彻底丢弃思考过程
    if (entry.kind === 'reasoning') continue

    // 2) 拦截工具调用：提取错误与异常遥测
    if (entry.kind === 'tool') {
      const text = entry.text || ''
      if (/error:|failed|exception|exit code [1-9]|command not found|traceback/i.test(text)) {
        const snippet = text.slice(-250).replace(/\s+/g, ' ')
        failedOps.push(`[工具异常: ${entry.name || 'cmd'}] ${snippet}`)
      }
      continue
    }

    // 3) 保留用户与助手的对话核心，剥离冗长代码块（交由真实 Git Diff 体现）
    if (entry.kind === 'user' || entry.kind === 'assistant') {
      const rawText = entry.text || ''
      if (!rawText.trim()) continue
      const cleanText = rawText
        .replace(/```[\s\S]*?```/g, '[代码块已省略]')
        .slice(0, 1200)
      const roleLabel = entry.kind === 'user' ? '用户' : 'AI助手'
      dialogue.push(`[${roleLabel}]: ${cleanText}`)
    }
  }

  return {
    dialogueLog: dialogue.join('\n\n'),
    failedOps: failedOps.slice(0, 15) // 最多保留15条关键报错，避免过长
  }
}

/**
 * 提取工作目录下基于 baseCommit 的真实代码变更 Unified Diff
 * 自动排除 lock 文件、dist、node_modules 等构建残留
 * @param baseCommit 起始 commit 哈希
 * @param cwd 仓库工作目录
 */
export function captureGitDiff(baseCommit: string, cwd: string): string {
  try {
    const cmd = `git diff ${baseCommit} -- . ":(exclude)*lock*" ":(exclude)dist/*" ":(exclude)node_modules/*" ":(exclude).clichilds/*"`
    const rawDiff = execSync(cmd, { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 })
    if (rawDiff.length > 8000) {
      return rawDiff.slice(0, 8000) + '\n...[代码变更过长已截断]...'
    }
    return rawDiff
  } catch {
    return '无可用 Git 代码变更'
  }
}
