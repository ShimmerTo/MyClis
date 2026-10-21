import { execFile, spawn } from 'child_process'
import { existsSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import type { ExternalEditorId, ExternalEditorStatus } from '../shared/types'
import { windowsHide } from './util'

interface EditorSpec {
  id: ExternalEditorId
  label: string
  /** PATH 里的命令名，按优先级排列（JetBrains Toolbox 会生成 .cmd 脚本） */
  commands: string[]
  /** 安装时没勾选写入 PATH 的常见位置；返回真实可执行文件 */
  locate: () => string | null
}

const localAppData = (): string => process.env.LOCALAPPDATA ?? ''
const programRoots = (): string[] =>
  [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432]
    .filter((dir): dir is string => !!dir)

function firstExisting(paths: string[]): string | null {
  for (const path of paths) {
    if (path && existsSync(path)) return path
  }
  return null
}

/** 扫描 `<root>/<匹配目录>/bin/<exe>`，用于 Program Files 下的 JetBrains 产品 */
function scanProductDir(root: string, prefix: string, exeName: string): string | null {
  try {
    for (const name of readdirSync(root)) {
      if (!name.toLowerCase().startsWith(prefix.toLowerCase())) continue
      const exe = join(root, name, 'bin', exeName)
      if (existsSync(exe)) return exe
    }
  } catch {
    // 目录不存在或无权限：继续试下一个位置
  }
  return null
}

/** JetBrains Toolbox：apps/<产品>/<渠道>/<版本>/bin/<exe> */
function scanToolbox(appName: string, exeName: string): string | null {
  const root = join(localAppData(), 'JetBrains', 'Toolbox', 'apps', appName)
  try {
    for (const channel of readdirSync(root)) {
      const channelDir = join(root, channel)
      try {
        if (!statSync(channelDir).isDirectory()) continue
      } catch {
        continue
      }
      for (const build of readdirSync(channelDir)) {
        const exe = join(channelDir, build, 'bin', exeName)
        if (existsSync(exe)) return exe
      }
    }
  } catch {
    // 没装 Toolbox 或还没装这个产品
  }
  return null
}

function jetbrainsLocate(appName: string, exeName: string, scriptName: string): () => string | null {
  return () => {
    for (const root of programRoots()) {
      const found = scanProductDir(join(root, 'JetBrains'), appName, exeName)
      if (found) return found
    }
    const toolbox = scanToolbox(appName, exeName)
    if (toolbox) return toolbox
    return firstExisting([join(localAppData(), 'JetBrains', 'Toolbox', 'scripts', scriptName)])
  }
}

const SPECS: EditorSpec[] = [
  {
    id: 'vscode',
    label: 'VS Code',
    commands: ['code', 'code.cmd'],
    locate: () =>
      firstExisting([
        join(localAppData(), 'Programs', 'Microsoft VS Code', 'Code.exe'),
        ...programRoots().map((root) => join(root, 'Microsoft VS Code', 'Code.exe'))
      ])
  },
  {
    id: 'phpstorm',
    label: 'PhpStorm',
    commands: ['phpstorm', 'phpstorm64.exe'],
    locate: jetbrainsLocate('PhpStorm', 'phpstorm64.exe', 'phpstorm.cmd')
  },
  {
    id: 'goland',
    label: 'GoLand',
    commands: ['goland', 'goland64.exe'],
    locate: jetbrainsLocate('GoLand', 'goland64.exe', 'goland.cmd')
  }
]

/** 用 where.exe 让 Windows 按 PATHEXT 解析命令；非 Windows（开发机）退化成 which */
function where(command: string): Promise<string | null> {
  const finder = process.platform === 'win32' ? 'where.exe' : 'which'
  return new Promise((resolve) => {
    execFile(finder, [command], { timeout: 2500, windowsHide }, (error, stdout) => {
      if (error) {
        resolve(null)
        return
      }
      const hit = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0 && existsSync(line))
      resolve(hit ?? null)
    })
  })
}

async function locateCommand(spec: EditorSpec): Promise<string | null> {
  for (const command of spec.commands) {
    const found = await where(command)
    if (found) return found
  }
  return null
}

/**
 * 逐个 IDE 探测：先看常见安装目录（能直接拿到 .exe，不受 PATH 影响），
 * 再回落到 PATH。每次进「工作目录」页都会调一次，不做进程级缓存 ——
 * 用户很可能刚在 Toolbox 里装完就回来点按钮。
 */
export async function detectEditors(): Promise<ExternalEditorStatus[]> {
  const statuses = await Promise.all(
    SPECS.map(async (spec): Promise<ExternalEditorStatus> => {
      const command = spec.locate() ?? (await locateCommand(spec))
      return {
        id: spec.id,
        label: spec.label,
        installed: !!command,
        command: command ?? undefined
      }
    })
  )
  return statuses
}

/** cmd.exe 只认双引号；Windows 路径不含双引号，剔除后包起来防止 & ^ | < > 被当作命令语法 */
function quoteForCmd(value: string): string {
  return `"${value.replace(/"/g, '')}"`
}

function spawnDetached(command: string, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = /\.(?:cmd|bat)$/i.test(command)
    // .cmd 只能借 cmd.exe 启动；start 会立刻返回，IDE 的启动过程不占住主进程。
    // windowsVerbatimArguments 下 Node 不再自动加引号，这里手工给命令与目录都包上双引号。
    const child = script
      ? spawn('cmd.exe', ['/d', '/s', '/c', `start "" ${quoteForCmd(command)} ${quoteForCmd(dir)}`], {
          cwd: dir,
          detached: true,
          stdio: 'ignore',
          windowsHide,
          windowsVerbatimArguments: true
        })
      : spawn(command, [dir], { cwd: dir, detached: true, stdio: 'ignore', windowsHide })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

/** 用指定 IDE 打开目录；找不到可执行文件或目录不存在时给出可直接展示的原因 */
export async function openInEditor(editor: ExternalEditorId, dir: string): Promise<void> {
  const target = dir.trim()
  if (!target) throw new Error('目录路径为空')
  try {
    if (!statSync(target).isDirectory()) throw new Error('not a directory')
  } catch {
    throw new Error('工作目录不存在或不是文件夹')
  }
  const status = (await detectEditors()).find((item) => item.id === editor)
  if (!status) throw new Error('未知的 IDE')
  if (!status.installed || !status.command) throw new Error(`未检测到 ${status.label}，请先安装并确认它能从命令行启动`)
  await spawnDetached(status.command, target)
}
