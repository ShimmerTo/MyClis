import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'fs'
import { join } from 'path'
import type { CliDetectedModel } from '../../shared/types'
import { effortOptions, MODEL_TEST_PROMPT } from './types'
import type { CliAdapter, CliTuning, DeliveryProfile, SessionHead } from './types'
import { num, stamp, str, tryParse } from './transcript'

/** agy 的家：CUI 自己的数据目录（会话正文、标题、索引都在这下面） */
const homeRoot = (home: string): string => join(home, '.gemini', 'antigravity-cli')
/** 全局 customization root：实测只有这里放的 hooks.json 与 skills 会被加载 */
const configRoot = (home: string): string => join(home, '.gemini', 'config')

function agyPermissionFlags(permissionMode?: string): string[] {
  if (permissionMode === 'sandbox') return ['--sandbox']
  if (permissionMode === 'plan') return ['--mode', 'plan']
  if (permissionMode === 'acceptEdits') return ['--mode', 'accept-edits']
  if (permissionMode === 'skipPermissions') return ['--dangerously-skip-permissions']
  return []
}

function agyFlags(model: string, permissionMode?: string, tuning?: CliTuning): string[] {
  return [...agyModelArgs(model, tuning?.reasoningEffort), ...agyPermissionFlags(permissionMode)]
}

/** 模型 id 末尾的强度后缀：agy 既接受带后缀的模型名，也接受 --effort 单独指定 */
const AGY_EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/i

/**
 * 思考强度：官方 1.5.10 起支持 `--effort low|medium|high|xhigh|max`，
 * 效果是把模型解析成带后缀的 id（实测 base + `--effort high` 会话里就是 `-high`）。
 * 模型本身已带后缀时必须先剥离，否则会报 `--model ... conflicts with --effort`。
 */
function agyModelArgs(model: string, effort?: string): string[] {
  if (!effort) return model ? ['--model', model] : []
  const base = model.replace(AGY_EFFORT_SUFFIX, '')
  return [...(base ? ['--model', base] : []), '--effort', effort]
}


/**
 * 实测（1.3.0）：`-i` 是「带初始提示进交互会话」，提示必须紧跟参数之后，所以别的 flags 一律排在它前面；
 * `@文件` 不会内联，模型拿到的是路径再自己读（理由同 codebuddy），且投递的文件在工作目录内，不会触发越界审批。
 */
const agyDelivery: DeliveryProfile = {
  initialPromptArgs: ({ file, lead }) => ['-i', `${lead} @${file}`],
  promptFileMode: 'tool-read',
  ready: /\?\s*for\s*shortcuts/i,
  allowSilentFallback: true
}

/** 用户消息被这几个标签包着，展示要的是中间那段 */
function userRequestText(content: unknown): string {
  const text = str(content)
  const hit = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text)
  return (hit ? hit[1] : text).trim()
}

/** 工具名与入参压成一行；agy 的 args 是已经解析好的对象 */
function toolCallText(call: Record<string, unknown>): string {
  const args = call.args
  const pick =
    args && typeof args === 'object'
      ? str((args as Record<string, unknown>).AbsolutePath) ||
        str((args as Record<string, unknown>).CommandLine) ||
        str((args as Record<string, unknown>).TargetFile)
      : ''
  return `${str(call.name)} · ${pick.slice(0, 120)}`.trim()
}

/** `file:///C:/work/self/my-clis` -> `C:\work\self\my-clis`；发行版里是 `file:///home/…`，原样返回 */
function workspacePath(raw: string): string | undefined {
  try {
    const list = JSON.parse(raw) as unknown
    const first = Array.isArray(list) ? list.find((item): item is string => typeof item === 'string') : undefined
    if (!first) return undefined
    const path = decodeURIComponent(first).replace(/^file:\/\//i, '')
    // file:///C:/… 解码后多出来那个前导斜杠要去掉，否则会被当成根目录下的盘符目录
    const posix = /^\/[A-Za-z]:/.test(path) ? path.slice(1) : path
    return /^[A-Za-z]:[\\/]/.test(posix) ? posix.replace(/\//g, '\\') : posix
  } catch {
    return undefined
  }
}

/**
 * cwd 与标题不在 transcript 里：标题在 `annotations/<id>.pbtxt`，cwd 只在 `conversation_summaries.db`
 * （WAL 模式的 sqlite）。这里只读不清空、不动用户的数据；索引读不出来就返回空表，
 * 绝不拿文件改动时间之类的旁证去猜 —— 猜错会让历史会话挂到别的目录上。
 */
let cachedIndex: { home: string; at: number; data: Map<string, SessionHead> } | null = null

/** `\\wsl.localhost\Ubuntu\home\x` -> `file://wsl.localhost/Ubuntu/home/x?immutable=1`；本地盘补一个 / */
function immutableUri(file: string): string {
  const posix = file.replace(/\\/g, '/')
  return `file:${posix.startsWith('//') ? posix : `/${posix}`}?immutable=1`
}

/**
 * 打开 agy 的会话索引库。
 *
 * 必须显式指定 timeout: 0。better-sqlite3 默认 timeout 为 5000ms（5秒），
 * 当 agy 启动并发初始化/写库时，Node.js 主线程会被 SQLite busy 等待同步硬等整整 5 秒，
 * 导致整个 Electron 主进程全部卡住！
 * 设为 0 时一旦遇到锁冲突立即抛错（0ms），绝不挂起主线程。
 *
 * 第二档是给 WSL 用的：发行版里的库经 9P/UNC 打开，SQLite 拿不到 WAL 需要的共享锁，
 * 实测直接报 `database is locked`。`immutable=1` 让 SQLite 认定文件不会被改动，只读、不建锁、不碰 -wal/-shm。
 */
function openIndex(
  Database: typeof import('better-sqlite3'),
  file: string
): import('better-sqlite3').Database | undefined {
  try {
    return new Database(file, { readonly: true, fileMustExist: true, timeout: 0 })
  } catch {
    // 第一档遇到锁冲突或报错时，立即尝试 immutable；两档都失败由调用方静默降级
  }
  try {
    return new Database(immutableUri(file), { readonly: true, fileMustExist: true, timeout: 0 })
  } catch {
    return undefined
  }
}

function readSessionIndex(home: string): Map<string, SessionHead> {
  const now = Date.now()
  if (cachedIndex && cachedIndex.home === home && now - cachedIndex.at < 15_000) {
    return cachedIndex.data
  }
  const root = homeRoot(home)
  const out = new Map<string, SessionHead>()
  const put = (id: string, value: SessionHead): void => {
    out.set(id, { ...out.get(id), ...value })
  }
  const idOf = (name: string): string | undefined => /^([0-9a-f-]{36})\.pbtxt$/i.exec(name)?.[1]

  // 1. 优先读取 history.jsonl：新会话在有输入后会立即追加在文件末尾。
  // 只读取尾部最多 512KB（约 500~1000 条最新记录），避免在主线程做 10,000 次密集 JSON.parse 阻塞事件循环
  try {
    const histFile = join(root, 'history.jsonl')
    if (existsSync(histFile)) {
      const st = statSync(histFile)
      let text = ''
      const readSize = Math.min(st.size, 512 * 1024)
      if (readSize > 0) {
        if (st.size <= readSize) {
          text = readFileSync(histFile, 'utf-8')
        } else {
          const buf = Buffer.alloc(readSize)
          const fd = openSync(histFile, 'r')
          try {
            const bytesRead = readSync(fd, buf, 0, buf.length, st.size - readSize)
            text = buf.subarray(0, bytesRead).toString('utf-8')
          } finally {
            closeSync(fd)
          }
        }
      }
      const lines = text.split(/\r?\n/).slice(-1000)
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const obj = JSON.parse(line) as Record<string, unknown>
          const id = typeof obj.conversationId === 'string' ? obj.conversationId.trim() : undefined
          const ws = typeof obj.workspace === 'string' ? obj.workspace.trim() : undefined
          const display = typeof obj.display === 'string' ? obj.display.trim() : undefined
          if (id) {
            if (ws) put(id, { cwd: ws })
            if (display && !display.endsWith('...')) put(id, { title: display })
          }
        } catch {
          // 忽略单行坏行
        }
      }
    }
  } catch {
    // history.jsonl 读取失败不阻塞后续链路
  }

  // 2. 读取 cache 目录（projects.json / last_conversations.json / conversation_metadata.json）
  try {
    const cacheDir = join(root, 'cache')
    const projectsFile = join(cacheDir, 'projects.json')
    const lastConvFile = join(cacheDir, 'last_conversations.json')
    const metaFile = join(cacheDir, 'conversation_metadata.json')
    const projectPaths = new Map<string, string>()

    if (existsSync(projectsFile)) {
      try {
        const projectsData = JSON.parse(readFileSync(projectsFile, 'utf-8')) as Record<string, unknown>
        for (const [key, val] of Object.entries(projectsData)) {
          if (typeof val === 'string') {
            if (/^(?:[\/\\]|[A-Za-z]:[\/\\])/.test(key)) {
              projectPaths.set(val, key)
            } else if (/^(?:[\/\\]|[A-Za-z]:[\/\\])/.test(val)) {
              projectPaths.set(key, val)
            }
          }
        }
      } catch {}
    }

    if (existsSync(lastConvFile)) {
      try {
        const lastData = JSON.parse(readFileSync(lastConvFile, 'utf-8')) as Record<string, unknown>
        for (const [pathKey, idVal] of Object.entries(lastData)) {
          if (typeof idVal === 'string' && /^(?:[\/\\]|[A-Za-z]:[\/\\])/.test(pathKey)) {
            put(idVal, { cwd: pathKey })
          }
        }
      } catch {}
    }

    if (existsSync(metaFile)) {
      try {
        const metaData = JSON.parse(readFileSync(metaFile, 'utf-8')) as Record<string, unknown>
        const conversations =
          metaData.conversations && typeof metaData.conversations === 'object'
            ? (metaData.conversations as Record<string, unknown>)
            : {}
        for (const [id, val] of Object.entries(conversations)) {
          const summary = val && typeof val === 'object' ? (val as Record<string, unknown>).summary : undefined
          const projectId = summary && typeof summary === 'object' ? (summary as Record<string, unknown>).ProjectID : undefined
          if (typeof projectId === 'string') {
            const p = projectPaths.get(projectId)
            if (p) put(id, { cwd: p })
          }
        }
      } catch {}
    }
  } catch {
    // cache 目录读取失败不阻塞
  }

  // 3. 读取 conversation_summaries.db 索引库（作为补充；在新会话未写入或锁定时静默降级）
  try {
    const file = join(root, 'conversation_summaries.db')
    if (existsSync(file)) {
      const Database = require('better-sqlite3') as typeof import('better-sqlite3')
      const db = openIndex(Database, file)
      if (db) {
        try {
          const rows = db
            .prepare('select conversation_id, workspace_uris, title from conversation_summaries')
            .all() as { conversation_id: string; workspace_uris: string; title: string }[]
          for (const row of rows) {
            const cwd = workspacePath(row.workspace_uris)
            const title = typeof row.title === 'string' ? row.title.trim() : ''
            if (!row.conversation_id) continue
            if (cwd) put(row.conversation_id, { cwd })
            if (title) put(row.conversation_id, { title })
          }
        } catch {
          // 查询过程若被独占锁打断也安全跳过，绝不抛出异常
        } finally {
          db.close()
        }
      }
    }
  } catch {
    // 静默降级：新会话或无 summaries 库时不刷屏报错
  }

  // 4. 读取 annotations 目录（标题覆盖补充；只补缺标题的条目并限制规模，避免全量同步读文件拖垮主线程）
  try {
    const annDir = join(root, 'annotations')
    if (existsSync(annDir)) {
      const names = readdirSync(annDir)
      // 最多检查最近 50 个文件，绝不无节制全量同步 readFileSync
      const picked = names.length > 50 ? names.slice(-50) : names
      for (const name of picked) {
        const id = idOf(name)
        if (!id) continue
        if (out.get(id)?.title) continue
        try {
          const text = readFileSync(join(annDir, name), 'utf-8')
          const title = /^\s*title\s*:\s*"([^"]+)"/m.exec(text)?.[1]?.trim()
          if (title) put(id, { title })
        } catch {}
      }
    }
  } catch {
    // annotations 缺失属正常情况
  }

  cachedIndex = { home, at: now, data: out }
  return out
}

/**
 * 解析 `agy models` 的输出：每行是「<id>\t<展示名>」，旧版本用两列空格对齐；
 * 首行 `Fetching available models...` 是进度提示，跳过。认不出就返回空数组。
 */
function parseAgyModels(stdout: string): CliDetectedModel[] {
  const models: CliDetectedModel[] = []
  for (const raw of stdout.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (/Fetching available models/i.test(trimmed)) continue

    let id = trimmed
    let label = trimmed
    const tabIdx = trimmed.indexOf('\t')
    if (tabIdx > 0) {
      id = trimmed.slice(0, tabIdx).trim()
      label = trimmed.slice(tabIdx + 1).trim() || id
    } else {
      const match = /^(\S+)\s{2,}(.+)$/.exec(trimmed)
      if (match) {
        id = match[1].trim()
        label = match[2].trim()
      } else {
        const spaceMatch = /^(\S+)\s+(.+)$/.exec(trimmed)
        if (spaceMatch) {
          id = spaceMatch[1].trim()
          label = spaceMatch[2].trim()
        }
      }
    }

    if (id) models.push({ id, label })
  }
  return models
}

export const agyAdapter: CliAdapter = {
  id: 'agy',
  label: 'Antigravity CLI',
  // 官方安装脚本（不是 npm 包）落到 AppData\Local\agy\bin，PATH 通常已经带上；这里兜底一条绝对路径
  candidates: ['agy'],
  knownExes: (home) => [join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe')],
  permissionOptions: [
    { id: 'default', label: '默认', description: '继承 Antigravity 用户配置里的工具权限' },
    { id: 'sandbox', label: '沙箱', description: '限制终端命令的执行范围（--sandbox）' },
    { id: 'plan', label: '仅规划', description: '只做方案规划，不改文件（--mode plan）' },
    { id: 'acceptEdits', label: '批准编辑', description: '自动批准文件编辑（--mode accept-edits）' },
    { id: 'skipPermissions', label: '完全权限', description: '跳过一切权限询问', dangerous: true }
  ],
  // 取值来自 agy --help 的 --effort
  effortOptions: effortOptions(['low', 'medium', 'high', 'xhigh', 'max']),
  // agy 没有追加系统提示的参数：启动注入由 rulesFile（~/.gemini/GEMINI.md）承载，命令行不掺东西
  launchArgs: (bin, model, permissionMode, _extraPrompt, tuning) => [
    bin,
    ...agyFlags(model, permissionMode, tuning)
  ],
  // 恢复会话用的是 --conversation；历史会话内部已持久化原模型与思考强度，不覆盖 --model/--effort，
  // 避免启动初期模型解析未就绪导致 plan model 错误，也避免与已保存的强度后缀冲突
  resumeArgs: (bin, _model, permissionMode, sessionId) => [
    bin,
    '--conversation',
    sessionId,
    ...agyPermissionFlags(permissionMode)
  ],
  skillTargets: (home) => [{ kind: 'skills', dir: join(configRoot(home), 'skills') }],
  /**
   * 托管 hooks：WSL 侧与 Windows 侧均启用。
   * Windows 侧 agy 写入 stdin 时保持管道打开不发 EOF，由专用的 agy-hook-post.cjs
   * 进行流式 JSON 括号平衡匹配后上报，避免 curl --data-binary @- 挂起。
   */
  hookConfig: (home) => ({
    path: join(configRoot(home), 'hooks.json'),
    style: 'named-hooks-json',
    environments: ['windows', 'wsl']
  }),
  hookName: 'clichilds',
  hookEventMap: {
    UserPromptSubmit: { cliEvent: 'PreInvocation', flat: true },
    Stop: { cliEvent: 'Stop', flat: true },
    PostInvocation: { cliEvent: 'PostInvocation', flat: true },
    PreToolUse: { cliEvent: 'PreToolUse', matcher: '*' },
    PostToolUse: { cliEvent: 'PostToolUse', matcher: '*' }
  },
  hookSupportsDecision: true,
  hookDecisionFormat: 'plain',
  hookQuestionTools: ['ask_question'],
  rulesFile: (home) => join(home, '.gemini', 'GEMINI.md'),
  nativeUpdate: { args: ['update'], probe: /^\s+update\s+\S/m },
  // 官方列模型子命令就是 `agy models`（实测会先打一行 Fetching available models...）
  modelCatalog: { args: (bin) => [bin, 'models'], parse: parseAgyModels },
  /**
   * -p 是非交互入口，跑完就退，不留会话。
   * 必须带 --dangerously-skip-permissions：实测（1.3.1 / WSL）headless 下 jetski 要调工具
   * （多为 command，偶发 read_file）时没有交互确认通道、用户 settings.json 里也没有
   * permissions.allow，请求被自动拒绝后一句输出都没有（`jetski: no output produced`）。
   * --sandbox / --mode plan 同样被拒，--mode accept-edits 时通时不通，只有这个档位实测稳定；
   * 测试只跑在系统临时目录、只要求模型回一句话，风险可控。Windows 侧加不加都能过。
   */
  testArgs: (bin, model, tuning) => [
    bin,
    ...agyModelArgs(model, tuning?.reasoningEffort),
    '--dangerously-skip-permissions',
    '-p',
    MODEL_TEST_PROMPT
  ],
  // 一次性格式优化：headless 下 jetski 必须全权限才能读工具与命令，与能力表的 full-access 一致
  oneShotArgs: (bin, model, ref, tuning) => [
    bin,
    ...agyModelArgs(model, tuning?.reasoningEffort),
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '-p',
    `${ref.lead} @${ref.file}`
  ],
  // 直接以 brain 为根目录，配合 shouldDescendDirectory 深度剪枝
  sessionRoot: (home) => join(homeRoot(home), 'brain'),
  sessionScanDepth: 3,
  // 关键剪枝：depth 0 进入 <id>；depth 1 仅进 .system_generated；depth 2 仅进 logs
  shouldDescendDirectory: (name: string, depth: number): boolean => {
    if (depth === 0) return true
    if (depth === 1) return name === '.system_generated'
    return depth === 2 && name === 'logs'
  },
  // 兼容完整版 transcript_full.jsonl 与紧凑版/初期 transcript.jsonl
  sessionFileMatch: () => /^transcript(?:_full)?\.jsonl$/i,
  parseTranscript: (line, out) => {
    const ts = stamp(line.created_at)
    const type = str(line.type)
    if (type === 'USER_INPUT') {
      const text = userRequestText(line.content)
      if (text) out.push({ kind: 'user', text, ts })
      return
    }
    if (type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(line.tool_calls) ? line.tool_calls : []
      for (const item of calls) {
        const call = item && typeof item === 'object' ? (item as Record<string, unknown>) : undefined
        if (!call) continue
        out.push({ kind: 'tool', name: str(call.name), text: toolCallText(call), ts })
      }
      const text = str(line.content).trim()
      if (text) out.push({ kind: 'assistant', text, ts })
      return
    }
    // GENERIC 是工具结果的落地记录，正文就是被读出来的文件内容，展示价值不大且体量惊人，跳过
  },
  parseUsage: (line) => {
    if (str(line.type) !== 'PLANNER_RESPONSE') return undefined
    const input = num(line.input_tokens)
    const output = num(line.output_tokens)
    const cachedInput = num(line.cache_read_tokens)
    if (!input && !output) return undefined
    return {
      // 同一秒内可能有多步，key 必须带上步号，否则后面那条的用量会被去重掉
      key: `${str(line.created_at)}#${num(line.step_index)}`,
      input,
      output,
      cachedInput,
      total: input + output,
      exact: true
    }
  },
  readSessionHead: (lines) => {
    // 开始时间在正文首行；cwd 与标题照样没有，由 readSessionIndex 补
    for (const raw of lines) {
      const startedAt = stamp(tryParse(raw)?.created_at)
      if (startedAt !== undefined) return { startedAt }
    }
    return {}
  },
  readSessionIndex,
  // 未信任过的目录会先问一次「Do you trust the contents of this project」，回车取默认项（Yes, I trust this folder）
  startupHandshake: (screen) => (/Do you trust the contents of this project/i.test(screen) ? '\r' : undefined),
  delivery: agyDelivery
}
