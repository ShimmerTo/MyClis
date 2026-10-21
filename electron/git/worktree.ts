import { existsSync, readFileSync, statSync, writeFileSync } from 'fs'
import { join, relative, resolve } from 'path'

/**
 * 检查路径是否为 Windows 盘符开头的绝对路径（例如 `C:/...` 或 `D:\...`）
 */
function isWindowsAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p.trim())
}

/**
 * 自愈 Git Worktree 中的绝对路径为跨平台通用的相对路径。
 *
 * 背景与根因：
 * Windows 端 Git 创建的 Worktree，其根目录下的 `.git` 文本文件中默认记录 Windows 绝对路径：
 * `gitdir: D:/path/to/main/.git/worktrees/<name>`
 * 该格式在 WSL 原生 Linux git 中无法解析，报错 `fatal: not a git repository`，
 * 进而诱发 AI 降级调用宿主 `git.exe`、跨 DrvFs I/O 阻塞超时并堆积僵尸进程。
 *
 * 处理逻辑：
 * 1. 检查 `<workDir>/.git` 是否为普通文件（若是目录则为普通仓库，直接忽略）；
 * 2. 读取第一行 `gitdir: <path>`，若包含 Windows 盘符绝对路径，计算相对路径并转换为 POSIX 正斜杠；
 * 3. 将相对路径写回 `<workDir>/.git`；
 * 4. 同步检查主仓库对应 worktree 目录下的 `gitdir` 指针文件，若包含绝对路径也自愈为相对路径。
 *
 * 耗时 < 1ms，双端完全兼容，不触碰任何代码文件与 commit 历史。
 *
 * @param workDir 工作目录绝对路径
 * @returns 是否执行了改写自愈
 */
export function repairWorktreeGitDir(workDir: string): boolean {
  try {
    const dotGitPath = join(workDir, '.git')
    if (!existsSync(dotGitPath)) return false
    const stat = statSync(dotGitPath)
    // 普通仓库的 .git 是目录，只有 Worktree 的 .git 才是指针文件
    if (!stat.isFile()) return false

    const content = readFileSync(dotGitPath, 'utf8')
    const match = /^gitdir:\s*(.*)$/im.exec(content)
    if (!match) return false

    const rawTarget = match[1].trim()
    // 已经是相对路径或非 Windows 绝对路径时跳过
    if (!isWindowsAbsolutePath(rawTarget)) return false

    // 目标元数据目录绝对路径
    const targetAbs = resolve(workDir, rawTarget)
    if (!existsSync(targetAbs)) return false

    // 1. 自愈工作树的 .git 文件
    const relFromWorktree = relative(workDir, targetAbs).replace(/\\/g, '/')
    // 跨盘符无法计算相对路径，安全跳过
    if (isWindowsAbsolutePath(relFromWorktree)) return false

    writeFileSync(dotGitPath, `gitdir: ${relFromWorktree}\n`, 'utf8')

    // 2. 自愈主仓库 worktree 元数据目录下的 gitdir 反向指针文件
    const backGitdirFile = join(targetAbs, 'gitdir')
    if (existsSync(backGitdirFile)) {
      try {
        const backContent = readFileSync(backGitdirFile, 'utf8').trim()
        if (isWindowsAbsolutePath(backContent)) {
          const relFromMain = relative(targetAbs, dotGitPath).replace(/\\/g, '/')
          if (!isWindowsAbsolutePath(relFromMain)) {
            writeFileSync(backGitdirFile, `${relFromMain}\n`, 'utf8')
          }
        }
      } catch {
        // 主仓库回写异常不影响当前工作树自愈
      }
    }

    return true
  } catch {
    // 任意文件只读或无权访问均静默跳过，绝不阻断正常业务启动
    return false
  }
}
