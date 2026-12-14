import { join } from 'path'
import type { CliDetectedModel } from '../../shared/types'
import { reserveFreePort } from './portpool'
import { effortOptions, MODEL_TEST_PROMPT } from './types'
import type { CliAdapter, CliTuning, DeliveryProfile } from './types'
import { asRecord, contentText, num, scanHead, stamp, str, toolLine } from './transcript'

const REASONING_KINDS = new Set(['reasoning_text'])

/** codebuddy 的思考强度是 --effort；上下文窗口没有启动参数，不声明该项 */
function codebuddyTuning(tuning?: CliTuning): string[] {
  return tuning?.reasoningEffort ? ['--effort', tuning.reasoningEffort] : []
}

function codebuddyFlags(model: string, permissionMode?: string, tuning?: CliTuning): string[] {
  const flags = [...(model ? ['--model', model] : []), ...codebuddyTuning(tuning)]
  const allowed = new Set(['plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'])
  const mode = str(permissionMode)
  return allowed.has(mode) ? [...flags, '--permission-mode', mode] : flags
}

/** 启动注入走 codebuddy 自己的追加系统提示参数 */
function codebuddyPrompt(extraPrompt?: string): string[] {
  return extraPrompt ? ['--append-system-prompt', extraPrompt] : []
}

/**
 * 实测（v2.154.0）：位置参数是「进 REPL 并带上初始提示」，进程跑完不退出。
 * 粘贴折叠阈值是「>800 字符 或 >2 行」，所以长任务一律走临时文件，不走粘贴。
 * 输入框没有常驻 placeholder，可用的锚点是底部常驻的 `? for shortcuts`。
 */
const codebuddyDelivery: DeliveryProfile = {
  initialPromptArgs: ({ file, lead }) => [`${lead} @${file}`],
  promptFileMode: 'tool-read',
  ready: /\?\s*for\s*shortcuts/i,
  allowSilentFallback: true,
  // 判据跑在去掉空白的文本上，所以词间一律用 \s*
  foldedEcho: /\[\s*Pasted\s*text\s*#\d+/i
}

/**
 * 解析 `codebuddy --help` 里 `--model` 选项的说明：
 * `Currently supported: (hy4-preview, hy3, ...)`，括号内逗号分隔、去空白即为可用模型 id。
 * help 按终端宽度可能折行，所以先压平空白再抓括号；找不到就返回空数组。
 */
function parseCodebuddyModels(stdout: string): CliDetectedModel[] {
  const flat = stdout.replace(/\s+/g, ' ')
  const hit = /Currently supported:\s*\(([^)]*)\)/i.exec(flat)
  if (!hit) return []
  const models: CliDetectedModel[] = []
  for (const item of hit[1].split(',')) {
    const id = item.trim()
    if (id) models.push({ id, label: id })
  }
  return models
}

export const codebuddyAdapter: CliAdapter = {
  id: 'codebuddy',
  label: 'CodeBuddy CLI',
  candidates: ['codebuddy'],
  knownExes: () => [],
  permissionOptions: [
    { id: 'default', label: '默认', description: '使用 CodeBuddy 默认批准策略' },
    { id: 'plan', label: '仅规划', description: '只规划，不直接修改代码' },
    { id: 'acceptEdits', label: '批准编辑', description: '自动批准文件编辑' },
    { id: 'auto', label: '自动', description: '由 CodeBuddy 自动判断权限' },
    { id: 'dontAsk', label: '不询问', description: '不弹出权限询问' },
    { id: 'bypassPermissions', label: '完全权限', description: '绕过权限检查', dangerous: true }
  ],
  // 取值来自 codebuddy --help 的 --effort 说明
  effortOptions: effortOptions(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
  launchArgs: (bin, model, permissionMode, extraPrompt, tuning) => [
    bin,
    ...codebuddyFlags(model, permissionMode, tuning),
    ...codebuddyPrompt(extraPrompt)
  ],
  sessionIdArgs: (sessionId) => ['--session-id', sessionId],
  resumeArgs: (bin, model, permissionMode, sessionId, extraPrompt, tuning) => [
    bin,
    '--resume',
    sessionId,
    ...codebuddyFlags(model, permissionMode, tuning),
    ...codebuddyPrompt(extraPrompt)
  ],
  skillTargets: (home) => [{ kind: 'skills', dir: join(home, '.codebuddy', 'skills') }],
  // 支持 hooks（SessionStart/UserPromptSubmit/PreToolUse/Stop/Notification），托管脚本写这里
  hookConfig: (home) => ({ path: join(home, '.codebuddy', 'settings.json'), style: 'settings' }),
  /*
   * 两套裁决事件都得挂：PreToolUse 放行直接的工具调用，
   * PermissionRequest 放行「工具里再调工具」的内层审批（REPL 调 Bash 时走的就是它）。
   * 只挂 PreToolUse 的话，自动同意对 rm -rf 这类高危命令不起作用 ——
   * REPL 内层用的是 checkPermission，不读 PreToolUse 的 allow，只认 PermissionRequest 的 decision.behavior。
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
  // 弹选项让你挑、不弹权限框：停在它上面时任务栏该显示「待选择」
  hookQuestionTools: ['AskUserQuestion'],
  /*
   * codebuddy 没有独立的列模型子命令，但 --help 的 --model 说明里写着
   * 「Currently supported: (...)」，那就是官方给出的可用清单。
   */
  modelCatalog: { args: (bin) => [bin, '--help'], parse: parseCodebuddyModels },
  testArgs: (bin, model, tuning) => [
    bin,
    '-p',
    ...(model ? ['--model', model] : []),
    ...codebuddyTuning(tuning),
    MODEL_TEST_PROMPT
  ],
  // 一次性格式优化：headless 下工具调用必须预授权（-y），否则任务文件读不到任何内容
  oneShotArgs: (bin, model, ref, tuning) => [
    bin,
    '-p',
    '--no-session-persistence',
    ...(model ? ['--model', model] : []),
    ...codebuddyTuning(tuning),
    '-y',
    `${ref.lead} @${ref.file}`
  ],
  // 每个实例都要独占一个 web-ui 端口，撞了就静默挂死；设了 SERVER__PORT 它就不读自己的池文件
  launchEnv: async () => ({ SERVER__PORT: String(await reserveFreePort()) }),
  // <id>/subagents/agent-x.jsonl 是子代理的分叉，不属于本页要展示的主会话
  sessionScanDepth: 2,
  sessionRoot: (home) => join(home, '.codebuddy', 'projects'),
  sessionFileMatch: (id) => new RegExp(`^${id}\\.jsonl$`, 'i'),
  // 记录比 qoder 平一层：type 直接是 message|reasoning|function_call，role/content 在同一级
  parseTranscript: (line, out) => {
    const ts = stamp(line.timestamp)
    if (line.type === 'message') {
      const role = str(line.role)
      const text = contentText(line.content)
      if (!text) return
      if (role === 'user') out.push({ kind: 'user', text, ts })
      else if (role === 'assistant') out.push({ kind: 'assistant', text, ts })
      return
    }
    if (line.type === 'reasoning') {
      const text = contentText(line.rawContent, REASONING_KINDS)
      if (text) out.push({ kind: 'reasoning', text, ts })
      return
    }
    if (line.type === 'function_call') {
      const display = asRecord(line.providerData)?.argumentsDisplayText
      out.push({
        kind: 'tool',
        name: str(line.name),
        text: toolLine(line.name, str(display) || line.arguments),
        ts
      })
    }
    // function_call_result / file-history-snapshot / ai-title / summary / turn-metrics 一律跳过
  },
  parseUsage: (line) => {
    const provider = asRecord(line.providerData)
    const raw = asRecord(provider?.rawUsage)
    const message = asRecord(line.message)
    const usage = raw ?? asRecord(message?.usage)
    if (!usage) return undefined
    const input = num(usage.prompt_tokens ?? usage.input_tokens)
    const output = num(usage.completion_tokens ?? usage.output_tokens)
    const cachedInput = num(usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens)
    const reasoning = num(asRecord(usage.completion_tokens_details)?.reasoning_tokens ?? usage.completion_thinking_tokens)
    return {
      key: str(provider?.request_id) || str(provider?.messageId) || str(provider?.conversationRequestId),
      model: str(provider?.model) || str(provider?.requestModelName) || undefined,
      input,
      output,
      cachedInput,
      reasoning,
      total: num(usage.total_tokens) || input + output,
      credit: num(usage.credit) || undefined,
      exact: input > 0 || output > 0
    }
  },
  readSessionHead: scanHead,
  /**
   * codebuddy 不内联 @file 内容，只把 @path 交给模型、由模型自己 Read，
   * 所以确认时只能认「首条用户消息出现了这个文件引用」，不能比对正文指纹。
   */
  delivery: codebuddyDelivery
}
