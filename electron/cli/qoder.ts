import { readFileSync } from 'fs'
import { join } from 'path'
import type { CliDetectedModel } from '../../shared/types'
import { cachedFsHomes } from './env'
import { MODEL_TEST_PROMPT } from './types'
import type { CliAdapter, DeliveryProfile } from './types'
import { asRecord, contentText, num, scanHead, stamp, str, toolLine } from './transcript'

let modelNames: Map<string, string> | null = null
let modelNamesAt = 0

/**
 * transcript 里的模型是内部 id（dfmodel、qfmodel…），Qoder 自己的文案表里就有展示名。
 * 读不到就退回原始 id —— 宁可显示得丑，也不能拿配置里的旧模型名冒充当前模型。
 * 文案表在哪个家目录就读哪个：Windows 与已解析出的 WSL 发行版都翻一遍。
 */
function modelLabel(id: string): string {
  const now = Date.now()
  if (!modelNames || now - modelNamesAt > 10 * 60_000) {
    modelNamesAt = now
    modelNames = new Map()
    for (const home of cachedFsHomes()) {
      try {
        const raw = readFileSync(join(home, '.qoder', '.auth', 'dynamic-texts.json'), 'utf-8')
        for (const match of raw.matchAll(/"modelSelector\.item\.([a-z0-9_-]+)":\s*"([^"]*)"/gi)) {
          if (!modelNames.has(match[1])) modelNames.set(match[1], match[2])
        }
      } catch {
        // 这个家目录没有文案表，接着试下一个
      }
    }
  }
  return modelNames.get(id) ?? id
}

function qoderFlags(model: string, permissionMode?: string): string[] {
  const flags = model ? ['--model', model] : []
  const allowed = new Set(['accept_edits', 'auto', 'dont_ask', 'bypass_permissions'])
  const mode = str(permissionMode)
  return allowed.has(mode) ? [...flags, '--permission-mode', mode] : flags
}

/** 启动注入走 qodercli 自己的追加系统提示参数 */
function qoderPrompt(extraPrompt?: string): string[] {
  return extraPrompt ? ['--append-system-prompt', extraPrompt] : []
}

/**
 * 实测（1.1.56）：`-i` 是「执行提示词后继续交互」；隐藏的 `--prompt` 不带 `-p` 会被判成非交互，不能用。
 * qoder 不内联 @file，由模型自己 Read，且实测拒绝读取工作区之外的文件 —— 临时文件必须落在工作目录内。
 * 输入框锚点沿用 `type your message`；1.1.5x 起 TUI 把词间空格渲染成 ESC[1C（光标右移），
 * stripAnsi 后词会粘连成 "Typeyourmessage…"，所以词间只允许空白而不强制存在 —— 两种渲染都能命中。
 */
const qoderDelivery: DeliveryProfile = {
  initialPromptArgs: ({ file, lead }) => ['-i', `${lead} @${file}`],
  promptFileMode: 'tool-read',
  ready: /type\s*your\s*message/i,
  allowSilentFallback: true,
  // 判据跑在去掉空白的文本上，所以词间一律用 \s*
  foldedEcho: /\[\s*Pasted\s*text\s*#\d+/i
}

/**
 * 解析 `qodercli --list-models` 的纯文本输出：一行一个模型。
 * 首行 `MODEL` 是表头、空行跳过；若某行做了两列对齐（id + 说明），第二列当展示名，否则展示名同 id。
 */
function parseQoderModels(stdout: string): CliDetectedModel[] {
  const models: CliDetectedModel[] = []
  for (const raw of stdout.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (/^MODEL\b/i.test(trimmed)) continue
    const match = /^(\S+)(?:\s{2,}(.+))?$/.exec(trimmed)
    if (!match) continue
    const id = match[1]
    models.push({ id, label: (match[2] ?? '').trim() || id })
  }
  return models
}

export const qoderAdapter: CliAdapter = {
  id: 'qoder',
  label: 'Qoder CLI',
  // PATH 上的 `qoder` 是 IDE 启动器，真正的 agent CLI 是 qodercli
  candidates: ['qodercli'],
  knownExes: (home) => [
    join(home, '.qoder', 'bin', 'qodercli', 'qodercli.exe'),
    join(home, '.qoder', 'entry', 'qoder.cmd')
  ],
  permissionOptions: [
    { id: 'default', label: '默认', description: '使用 Qoder 默认批准策略' },
    { id: 'accept_edits', label: '批准编辑', description: '自动批准文件编辑' },
    { id: 'auto', label: '自动', description: '由 Qoder 自动判断权限' },
    { id: 'dont_ask', label: '不询问', description: '不弹出权限询问' },
    { id: 'bypass_permissions', label: '完全权限', description: '绕过权限检查', dangerous: true }
  ],
  launchArgs: (bin, model, permissionMode, extraPrompt) => [
    bin,
    ...qoderFlags(model, permissionMode),
    ...qoderPrompt(extraPrompt)
  ],
  sessionIdArgs: (sessionId) => ['--session-id', sessionId],
  resumeArgs: (bin, model, permissionMode, sessionId, extraPrompt) => [
    bin,
    '--resume',
    sessionId,
    ...qoderFlags(model, permissionMode),
    ...qoderPrompt(extraPrompt)
  ],
  skillTargets: (home) => [{ kind: 'skills', dir: join(home, '.qoder', 'skills') }],
  // 与 codebuddy 同构的 hook 事件（二进制里可见 PreToolUse / UserPromptSubmit / Stop 等）
  hookConfig: (home) => ({ path: join(home, '.qoder', 'settings.json'), style: 'settings' }),
  /*
   * 两套裁决事件都得挂：PreToolUse 放行直接的工具调用，PermissionRequest 回答权限询问。
   * 1.1.81 的权限询问走 consultPermissionRequestHook，只挂 PreToolUse 时，
   * 未命中 allow 规则（或命中 ask 规则）的命令仍会弹「Permission Required」。
   */
  hookSupportsDecision: true,
  hookDecisionFormat: 'codebuddy',
  hookEventMap: {
    SessionStart: { cliEvent: 'SessionStart' },
    SessionEnd: { cliEvent: 'SessionEnd' },
    UserPromptSubmit: { cliEvent: 'UserPromptSubmit' },
    Stop: { cliEvent: 'Stop' },
    PostInvocation: { cliEvent: 'PostInvocation' },
    PreToolUse: { cliEvent: 'PreToolUse' },
    PostToolUse: { cliEvent: 'PostToolUse' },
    Notification: { cliEvent: 'Notification', matcher: 'permission_prompt' },
    PermissionRequest: { cliEvent: 'PermissionRequest' }
  },
  // 与 codebuddy 同构的提问工具
  hookQuestionTools: ['AskUserQuestion'],
  // 本机 Qoder 1.1.60 的 --help 在 Commands 区列出 update；探测式每次升级前仍对着实际二进制核一遍
  nativeUpdate: { args: ['update'], probe: /^\s+update(?:\s+\[options\])?\s+Update to the latest version\s*$/mi },
  testArgs: (bin, model) => [bin, '-p', ...(model ? ['--model', model] : []), MODEL_TEST_PROMPT],
  // 官方列模型子命令（实测 1.1.x）：纯文本逐行，首行 MODEL 是表头
  modelCatalog: { args: (bin) => [bin, '--list-models'], parse: parseQoderModels },
  // 一次性格式优化：只读任务文件、跑完不落会话；dont_ask 让 headless 不因确认框卡住
  oneShotArgs: (bin, model, ref) => [
    bin,
    '-p',
    '--no-session-persistence',
    ...(model ? ['--model', model] : []),
    '--permission-mode',
    'dont_ask',
    `${ref.lead} @${ref.file}`
  ],
  // 启动期只有 <id>/subagents 等旁支，主 transcript 就是 <id>.jsonl，深度 2 足够
  sessionScanDepth: 2,
  sessionRoot: (home) => join(home, '.qoder', 'projects'),
  sessionFileMatch: (id) => new RegExp(`^${id}\\.jsonl$`, 'i'),
  // 记录形态与 Claude 系一致：type=user|assistant|system，正文在 message.content 的块数组里
  parseTranscript: (line, out) => {
    const message = asRecord(line.message)
    const ts = stamp(line.timestamp)
    if (line.type === 'user') {
      const text = contentText(message?.content)
      if (text) out.push({ kind: 'user', text, ts })
      return
    }
    if (line.type === 'assistant') {
      const blocks = Array.isArray(message?.content) ? (message!.content as unknown[]) : []
      for (const item of blocks) {
        const block = asRecord(item)
        if (!block) continue
        if (block.type === 'tool_use') {
          out.push({ kind: 'tool', name: str(block.name), text: toolLine(block.name, block.input), ts })
        } else if (block.type === 'thinking') {
          const thinking = str(block.thinking)
          if (thinking) out.push({ kind: 'reasoning', text: thinking, ts })
        }
      }
      const text = contentText(blocks)
      if (text) out.push({ kind: 'assistant', text, ts })
      return
    }
    if (line.type === 'system' && line.subtype !== 'compact_boundary' && typeof line.content === 'string') {
      out.push({ kind: 'system', text: line.content, ts })
    }
    // workspace-directories / runtime-config / attachment / *-title / file-history-snapshot 一律跳过
  },
  parseUsage: (line) => {
    if (line.type !== 'assistant') return undefined
    const message = asRecord(line.message)
    const usage = asRecord(message?.usage)
    if (!usage) return undefined
    const input = num(usage.input_tokens)
    const output = num(usage.output_tokens)
    const cachedInput = num(usage.cache_read_input_tokens)
    const rawModel = str(message?.model)
    return {
      key: str(usage.request_id) || str(message?.id) || str(line.uuid),
      model: rawModel ? modelLabel(rawModel) : undefined,
      input,
      output,
      cachedInput,
      total: input + output,
      credit: num(usage.credits) || undefined,
      exact: input > 0 || output > 0
    }
  },
  readSessionHead: scanHead,
  // 启动期只有按回车继续的提示
  startupHandshake: (screen) => (/press enter to continue/i.test(screen) ? '\r' : undefined),
  delivery: qoderDelivery
}
