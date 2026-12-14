/**
 * 「用某个模型实跑一次」的测试：靠 CLI 自己的非交互命令，命令形态由各适配器的 testArgs 决定。
 * 模型候选不由这里提供——可用模型清单是设置页手工维护的配置（AppConfig.cliModels）。
 */
import { tmpdir } from 'os'
import type { CliDetectedModel, CliDetectModelsResult, CliId, CliTestResult } from '../../shared/types'
import { getCliBin } from './detect'
import { envLabelOf, execInEnv, pickFailureLine } from './env'
import type { CliEnv } from './env'
import { runOneShot, stripAnsi } from './oneshot'
import { getAdapter } from './registry'

const TEST_MAX_BUFFER = 8 * 1024 * 1024
/** 真实调用模型：慢的 provider 可能一两分钟 */
const TEST_TIMEOUT_MS = 180_000
/** 回显与错误摘要的展示上限 */
const TEXT_LIMIT = 200
/**
 * 有的 CLI 失败时退出码仍是 0，错误正文混在正常输出里（实测 codebuddy 对不存在的模型
 * 回的是 `400 model [x] service info not found`）。回显以 HTTP 状态码开头的一律当失败：
 * 宁可把「通过」判成「失败」，也不能把不可用的模型报成可用。
 */
const ERROR_REPLY = /^[45]\d\d\b/

function clip(text: string, limit = TEXT_LIMIT): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

/** 取最后一行非空输出：各 CLI 的收尾提示（token 统计、hook 日志）都在答案之前 */
function tailLine(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return lines.length > 0 ? lines[lines.length - 1] : ''
}

/**
 * 用指定模型跑一次非交互最小测试。跑在系统临时目录里、只判断「这个模型能不能正常回一句话」，
 * 不碰用户的工作目录；权限参数由适配器自己决定（agy 在 headless 下必须带，见 agy.ts 的注释）。
 *
 * 目标环境决定命令怎么落地：WSL 里 bin 是发行版内的 POSIX 路径，必须整个进 bash；
 * 超时优先交给发行版内的 `timeout`（外层 killProcessTree 只能收掉 wsl.exe，VM 里的 CLI 会残留），
 * 发行版没有 timeout 时才退回外层强杀。
 *
 * 发行版里那段必须和探测用同一份环境引导（`wrapForWsl`）：这里的 `bash -lc` 同样读不到
 * `~/.bashrc` 里的 nvm 加载段，PATH 里没有 node，而 npm 装的 CLI 就是 `#!/usr/bin/env node`
 * 的垫片 —— 实测点测试直接回 `env: 'node': No such file or directory`，看起来像 CLI 坏了，
 * 其实是探测找到的那个 node 没进 PATH。
 */
export async function testCliModel(
  req: { cli: CliId; model: string; reasoningEffort?: string; contextWindow?: number },
  env: CliEnv
): Promise<CliTestResult> {
  const adapter = getAdapter(req.cli)
  if (!adapter) return { ok: false, elapsedMs: 0, error: `未知 CLI：${req.cli}` }
  if (!adapter.testArgs) return { ok: false, elapsedMs: 0, error: `${adapter.label} 不支持非交互测试` }
  if (env.runtime === 'wsl' && !env.home) {
    return { ok: false, elapsedMs: 0, error: `无法进入 ${envLabelOf(env)}：${env.resolveError ?? '家目录未解析'}` }
  }
  const bin = await getCliBin(req.cli, env)
  if (!bin) return { ok: false, elapsedMs: 0, error: `未检测到 ${envLabelOf(env)} 内的 ${adapter.label}` }

  const model = req.model.trim()
  const tuning = { reasoningEffort: req.reasoningEffort, contextWindow: req.contextWindow }
  const started = Date.now()
  const res = await runOneShot({
    env,
    args: adapter.testArgs(bin, model, tuning),
    cwd: tmpdir(),
    timeoutMs: TEST_TIMEOUT_MS,
    maxOutputBytes: TEST_MAX_BUFFER
  })
  const elapsedMs = Date.now() - started

  if (res.timedOut) {
    return { ok: false, elapsedMs, error: `超过 ${Math.round(TEST_TIMEOUT_MS / 1000)} 秒没有返回` }
  }
  if (!res.ok) {
    // 走 pickFailureLine 而不是直接取首行：wsl.exe 每次都会往 stderr 塞自己的挂载告警
    // （`wsl: Failed to mount …`），照首行取会把失败原因报成一句与 CLI 无关的噪音
    const reason = pickFailureLine(res.stderr, res.stdout) || '命令退出码非 0'
    return { ok: false, elapsedMs, error: clip(reason) }
  }
  const reply = tailLine(stripAnsi(res.stdout))
  if (!reply) {
    // 失败原因可能在 stderr（实测 codebuddy 对不存在的模型：退出码 0 + stderr 里一句 400）
    const reason = pickFailureLine(res.stderr)
    return { ok: false, elapsedMs, error: clip(reason || '命令成功但没有输出，模型可能没有生效') }
  }
  if (ERROR_REPLY.test(reply)) return { ok: false, elapsedMs, error: clip(reply) }
  return { ok: true, elapsedMs, reply: clip(reply) }
}

/** 列模型超时时间（ms）：一般 5 秒内返回，给予 15 秒宽限 */
const DETECT_MODELS_TIMEOUT_MS = 15_000

/**
 * 通过 CLI 官方命令探测当前环境下的可用模型列表。
 *
 * 命令与解析全部由适配器的 modelCatalog 声明（agy 逐行、qoder 纯文本、pi 空格表格、
 * codex JSON 目录、codebuddy 帮助文本里的括号列表），这里只做与 CLI 无关的四件事：
 * 解析二进制、按当前环境拼命令行、管超时/退出码、把输出交给适配器并统一去重报错。
 *
 * 不抛异常：未安装、超时、退出码非 0、解析失败、空结果都返回可读中文 error。
 *
 * @param cli CLI 唯一标识
 * @param env 当前 Shell/WSL 探测环境
 * @returns 探测结果与模型列表
 */
export async function detectCliModels(cli: CliId, env: CliEnv): Promise<CliDetectModelsResult> {
  const adapter = getAdapter(cli)
  if (!adapter) return { ok: false, error: `未知 CLI：${cli}` }
  const catalog = adapter.modelCatalog
  if (!catalog) {
    return { ok: false, error: `${adapter.label} 没有提供官方模型列表命令，请手工维护模型清单` }
  }
  if (env.runtime === 'wsl' && !env.home) {
    return { ok: false, error: `无法进入 ${envLabelOf(env)}：${env.resolveError ?? '家目录未解析'}` }
  }
  const bin = await getCliBin(cli, env)
  if (!bin) {
    return { ok: false, error: `未检测到 ${envLabelOf(env)} 内的 ${adapter.label}` }
  }

  const argv = catalog.args(bin)
  // 报错文案里要带上真正执行的命令；路径截断交给 clip，避免弹窗被超长绝对路径撑开
  const shownCmd = argv.join(' ')
  // 命令行：WSL 里单引号包裹防转义，Windows 用双引号；execInEnv 内部会自动注入 wrapForWsl 引导环境
  const cmdLine = argv.map((item) => quoteArg(item, env.runtime)).join(' ')

  const started = Date.now()
  const res = await execInEnv(env, cmdLine, DETECT_MODELS_TIMEOUT_MS)
  const elapsed = Date.now() - started
  console.log('[detectCliModels] 命令执行完成:', {
    cli,
    elapsedMs: elapsed,
    code: res.code,
    timedOut: res.timedOut,
    stdoutLen: res.stdout.length,
    stderrLen: res.stderr.length
  })

  if (res.timedOut) {
    return {
      ok: false,
      error: `获取 ${adapter.label} 的可用模型列表超时（${Math.round(DETECT_MODELS_TIMEOUT_MS / 1000)} 秒内没有响应）`
    }
  }
  if (res.code !== 0 && !res.stdout.trim()) {
    const reason = pickFailureLine(res.stderr, res.stdout) || `执行 ${shownCmd} 退出码 ${res.code}`
    return { ok: false, error: clip(reason) }
  }

  const cleanOut = stripAnsi(res.stdout)
  let parsed: CliDetectedModel[] = []
  try {
    parsed = catalog.parse(cleanOut)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { ok: false, error: clip(`解析 ${shownCmd} 的输出失败：${reason}`) }
  }

  // 去重属于通用职责：适配器只负责如实解析，别让每家各写一套
  const models: CliDetectedModel[] = []
  const seen = new Set<string>()
  for (const item of parsed) {
    const id = typeof item?.id === 'string' ? item.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id
    models.push({ id, label })
  }

  console.log('[detectCliModels] 成功提取到模型数量:', models.length)
  if (models.length === 0) {
    const sample = clip(cleanOut || stripAnsi(res.stderr), 120)
    return { ok: false, error: `未能从 ${shownCmd} 提取到模型数据（输出：${sample || '空'}）` }
  }

  return { ok: true, models }
}

/** 按环境给一个 argv 元素加引号：bash 用单引号，cmd.exe 用双引号 */
function quoteArg(arg: string, runtime: CliEnv['runtime']): string {
  if (runtime === 'wsl') return `'${arg.replace(/'/g, `'\\''`)}'`
  return `"${arg.replace(/"/g, '""')}"`
}
