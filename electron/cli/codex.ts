import { join } from 'path'
import type { CliDetectedModel } from '../../shared/types'
import { effortOptions, MODEL_TEST_PROMPT } from './types'
import type { CliAdapter, CliTuning, DeliveryProfile } from './types'
import { asRecord, num, stamp, str, toolLine, tryParse } from './transcript'

/** 思考强度与上下文长度都走 codex 的 -c 配置覆盖（0.159.2 实测的配置键） */
function codexTuning(tuning?: CliTuning): string[] {
  const flags: string[] = []
  if (tuning?.reasoningEffort) flags.push('-c', `model_reasoning_effort=${tuning.reasoningEffort}`)
  if (tuning?.contextWindow) flags.push('-c', `model_context_window=${tuning.contextWindow}`)
  return flags
}

/** 权限与模型的全局参数；codex 要求它们出现在 `resume` 子命令之前。 */
function codexFlags(model: string, permissionMode = 'default', tuning?: CliTuning): string[] {
  const flags = [...(model ? ['--model', model] : []), ...codexTuning(tuning)]
  if (permissionMode === 'read-only') return [...flags, '--sandbox', 'read-only', '--ask-for-approval', 'on-request']
  if (permissionMode === 'approval') {
    return [...flags, '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request']
  }
  if (permissionMode === 'auto') return [...flags, '--approve-for-me']
  if (permissionMode === 'workspace-full') {
    return [...flags, '--sandbox', 'workspace-write', '--ask-for-approval', 'never']
  }
  if (permissionMode === 'full') return [...flags, '--dangerously-bypass-approvals-and-sandbox']
  return flags
}

/**
 * codex 没有 --append-system-prompt；`-c` 的值按 TOML 解析，解析失败时原样当字面量用，
 * 因此可承载任意单行文本。必须与其它全局参数一样排在 `resume` 子命令之前。
 */
function codexPrompt(extraPrompt?: string): string[] {
  return extraPrompt ? ['-c', 'developer_instructions=' + extraPrompt] : []
}

/**
 * 实测（0.142.5）：`codex [OPTIONS] [PROMPT]` 的位置参数是「带提示词启动会话」，
 * resume 也支持 `codex resume <id> <prompt>`；@file 会被内联展开进首条用户消息。
 * 旧的 `ask codex to do anything` 锚点在新版已失效（改成轮播 tips），这里先不设锚点，
 * 只保留静默兜底 —— 层1 生效时根本用不到它。
 */
const codexDelivery: DeliveryProfile = {
  initialPromptArgs: ({ file, lead }) => [`${lead} @${file}`],
  promptFileMode: 'inline',
  allowSilentFallback: true,
  // 判据跑在去掉空白的文本上，所以词间一律用 \s*
  foldedEcho: /\[\s*Pasted\s*Content\s*\d+/i
}

/**
 * 解析 `codex debug models` 的 JSON 目录：顶层 { models: [...] }。
 * 只取 visibility === 'list' 的（hide 是官方隐藏项，不该出现在可选清单里），按 priority 升序；
 * id 用 slug（--model 认这个），展示名用 display_name。JSON 坏掉时直接抛错，
 * 由通用层转成「解析输出失败」的中文提示。
 */
function parseCodexModels(stdout: string): CliDetectedModel[] {
  const parsed = JSON.parse(stdout) as { models?: unknown }
  const list = Array.isArray(parsed?.models) ? parsed.models : []
  const picked: { id: string; label: string; priority: number }[] = []
  for (const item of list) {
    const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : undefined
    if (!row || row.visibility !== 'list') continue
    const id = str(row.slug)
    if (!id) continue
    picked.push({
      id,
      label: str(row.display_name) || id,
      priority: typeof row.priority === 'number' ? row.priority : Number.MAX_SAFE_INTEGER
    })
  }
  picked.sort((a, b) => a.priority - b.priority)
  return picked.map(({ id, label }) => ({ id, label }))
}

export const codexAdapter: CliAdapter = {
  id: 'codex',
  label: 'Codex CLI',
  candidates: ['codex'],
  knownExes: (home) => [join(home, '.codex', 'bin', 'codex.cmd')],
  permissionOptions: [
    { id: 'default', label: '默认', description: '继承 Codex 用户配置' },
    { id: 'read-only', label: '只读', description: '只读沙箱，需要时请求批准' },
    { id: 'approval', label: '批准', description: '可写工作区，危险操作按需批准' },
    { id: 'auto', label: '自动审批', description: '由 Codex 自动审查批准请求' },
    { id: 'workspace-full', label: '工作区完全', description: '可写工作区且不询问' },
    { id: 'full', label: '完全权限', description: '绕过批准与沙箱', dangerous: true }
  ],
  // 可用档位来自 `codex debug models` 的 supported_reasoning_levels（按模型不同）
  effortOptions: effortOptions(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
  contextWindow: {
    placeholder: '如 272000',
    hint: '覆盖模型的上下文窗口（tokens），留空 = 模型默认；只挡明显非法的值'
  },
  launchArgs: (bin, model, permissionMode, extraPrompt, tuning) => [
    bin,
    ...codexFlags(model, permissionMode, tuning),
    ...codexPrompt(extraPrompt)
  ],
  // codex 没有预分配 session id 的 flag（--session-id 只存在于 MCP 头里），只能事后观测
  resumeArgs: (bin, model, permissionMode, sessionId, extraPrompt, tuning) => [
    bin,
    ...codexFlags(model, permissionMode, tuning),
    ...codexPrompt(extraPrompt),
    'resume',
    sessionId
  ],
  skillTargets: (home) => [{ kind: 'prompts', dir: join(home, '.codex', 'prompts') }],
  /**
   * codex 的 hooks 不写在 config.toml，而是同目录的 hooks.json（结构与 Claude 系一致），
   * 并且要 `[features] codex_hooks = true` 才生效 —— 两处都得写，缺一个都不触发。
   * 官方说明 Windows 上 hooks 暂时关闭，装了也可能收不到事件，这里只负责写对格式。
   */
  hookConfig: (home) => ({ path: join(home, '.codex', 'hooks.json'), style: 'hooks-json' }),
  hookFeature: (home) => ({ path: join(home, '.codex', 'config.toml'), section: 'features', key: 'codex_hooks' }),
  // codex 没有 permission_prompt / idle_prompt 通知事件，只有 SessionStart/UserPromptSubmit/Stop/Pre/PostToolUse/PermissionRequest
  hookNotification: false,
  // PermissionRequest 钩子支持 allow 自动同意裁决；PreToolUse 保持仅上报不裁决
  hookSupportsDecision: true,
  hookDecisionFormat: 'codex',
  hookEventMap: {
    SessionStart: { cliEvent: 'SessionStart' },
    SessionEnd: { cliEvent: 'SessionEnd' },
    UserPromptSubmit: { cliEvent: 'UserPromptSubmit' },
    Stop: { cliEvent: 'Stop' },
    PostInvocation: { cliEvent: 'PostInvocation' },
    PreToolUse: { cliEvent: 'PreToolUse' },
    PostToolUse: { cliEvent: 'PostToolUse' },
    PermissionRequest: { cliEvent: 'PermissionRequest' }
  },
  // 官方列模型：`codex debug models`（帮助里写的是 Render the raw model catalog as JSON）
  modelCatalog: { args: (bin) => [bin, 'debug', 'models'], parse: parseCodexModels },
  // exec 是非交互入口；工作目录可能在非 git 仓库下（测试跑在临时目录），要跳过仓库检查
  testArgs: (bin, model, tuning) => [
    bin,
    'exec',
    '--skip-git-repo-check',
    ...(model ? ['--model', model] : []),
    ...codexTuning(tuning),
    MODEL_TEST_PROMPT
  ],
  // 一次性格式优化：不依赖 @ 展开，read-only 沙箱允许模型自己用 shell 读任务文件
  oneShotArgs: (bin, model, ref, tuning) => [
    bin,
    'exec',
    '--ephemeral',
    '--sandbox',
    'read-only',
    '--skip-git-repo-check',
    ...(model ? ['--model', model] : []),
    ...codexTuning(tuning),
    `${ref.lead} Use your shell tool to read ${ref.file}.`
  ],
  // 目录信任/继续提示一律回车取默认项；TERM=dumb 的 "Continue anyway? [y/N]" 要先答 y
  startupHandshake: (screen) => {
    if (/continue anyway/i.test(screen)) return 'y\r'
    if (/do you trust the contents of this directory|press enter to continue/i.test(screen)) return '\r'
    return undefined
  },
  delivery: codexDelivery,
  sessionRoot: (home) => join(home, '.codex', 'sessions'),
  // sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl
  sessionScanDepth: 4,
  sessionFileMatch: (id) => new RegExp(`rollout-.*-${id}\\.jsonl$`, 'i'),
  parseTranscript: (line, out) => {
    const payload = asRecord(line.payload)
    if (!payload) return
    const ts = stamp(line.timestamp)
    const kind = str(payload.type)
    // 正文只认 event_msg：response_item 里的 message 与它重复，只从中取工具调用。
    if (line.type === 'event_msg') {
      if (kind === 'user_message') out.push({ kind: 'user', text: str(payload.message), ts })
      else if (kind === 'agent_message') out.push({ kind: 'assistant', text: str(payload.message), ts })
      else if (kind === 'agent_reasoning') {
        out.push({ kind: 'reasoning', text: str(payload.text ?? payload.summary), ts })
      }
      return
    }
    if (line.type === 'response_item' && (kind === 'function_call' || kind === 'custom_tool_call')) {
      // 老式 function_call 带 JSON 的 arguments；新式 custom_tool_call（exec）只有 input 源码串
      out.push({
        kind: 'tool',
        name: str(payload.name),
        text: toolLine(payload.name, payload.arguments ?? payload.input),
        ts
      })
    }
    // function_call_output / session_meta / turn_context / world_state 一律跳过
  },
  parseUsage: (line) => {
    const payload = asRecord(line.payload)
    if (line.type !== 'event_msg' || payload?.type !== 'token_count') return undefined
    const info = asRecord(payload.info)
    const total = asRecord(info?.total_token_usage)
    if (!total) return undefined
    return {
      input: num(total.input_tokens),
      output: num(total.output_tokens),
      cachedInput: num(total.cached_input_tokens),
      reasoning: num(total.reasoning_output_tokens),
      total: num(total.total_tokens),
      exact: true,
      cumulative: true
    }
  },
  readSessionHead: (lines) => {
    for (const raw of lines) {
      const line = tryParse(raw)
      const payload = line && asRecord(line.payload)
      if (line?.type === 'session_meta' && payload) {
        return { cwd: str(payload.cwd) || undefined, startedAt: stamp(payload.timestamp) }
      }
    }
    return {}
  }
}
