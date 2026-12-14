/**
 * 托管 hooks：往 CLI 自己的用户配置里写几段 hook，把「任务名 / 开始结束 / 待审批」上报给本机 bridge。
 *
 * 关键的一条：hook 命令里**不带端口**。端口写在 endpoint 文件里，每次 hook 调用现 source ——
 * 应用重启后端口会变，写死在命令里的旧端口会让长会话把事件 POST 到死地址（Orca 踩过同一个坑）。
 */
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { adapters } from '../cli/registry'
import type { HookBinding } from '../cli/types'
import { shellPath, toPosix, type CliEnv } from '../cli/env'
import type { CliId } from '../../shared/types'

/** 托管 hook 报上来的事件名（与 CLI 的 hook 事件一致） */
export type HookEvent =
  | 'SessionStart'
  | 'SessionEnd'
  | 'UserPromptSubmit'
  | 'Stop'
  | 'PostInvocation'
  | 'Notification'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PermissionRequest'

interface HookCommand {
  type: 'command'
  command: string
}

interface MatcherGroup {
  matcher?: string
  hooks: HookCommand[]
}

/**
 * 脚本在「该环境能执行它」的形态：
 * Windows 给批处理本身（`C:\…\report.cmd`，不经过任何 shell），发行版给 bash 脚本的 POSIX 路径。
 *
 * 为什么 Windows 侧不能再用 `bash '<msys 路径>'`：Git 默认只把 `git` 放进 PATH，
 * `bash` 常常不在（实测本机只在 `C:\Program Files\Git\bin\bash.exe`）。命令一执行就是
 * 「'bash' 不是内部或外部命令」，hook 全程静默失败 —— 表现是 PreToolUse 没反应、
 * Stop 不来、任务跑完了界面还在转圈，而应用这边一点错都看不到。
 */
function scriptForm(env: CliEnv): string {
  return env.runtime === 'wsl' ? toPosix(hookScriptPath(), 'wsl') : winScriptPath()
}

function hookDir(): string {
  return join(app.getPath('userData'), 'agent-hooks')
}

/**
 * WSL 侧独立一份：Windows 的批处理与发行版的 bash 脚本不再挤在同一个目录里，
 * endpoint 也各写各的，互不覆盖。
 * 仍然放在 userData 下（发行版经 /mnt/c/… 访问），不放进发行版内部 ——
 * 后者要靠 \\wsl.localhost\<发行版>\ 的 UNC 写入，发行版没启动或多发行版时都不稳。
 */
function wslHookDir(): string {
  return join(app.getPath('userData'), 'agent-hooks-wsl')
}

/** WSL 侧那份：bash 脚本 */
export function hookScriptPath(): string {
  return join(wslHookDir(), 'report.sh')
}

/** Windows 那份：批处理，靠系统自带的 curl.exe 提交 */
function winScriptPath(): string {
  return join(hookDir(), 'report.cmd')
}

/** agy 在 Windows 侧的专用批处理入口 */
export function agyWinScriptPath(): string {
  return join(hookDir(), 'agy-report.cmd')
}

/** agy 在 Windows 侧的流式 JSON 匹配 Node 脚本 */
export function agyHookPostScriptPath(): string {
  return join(hookDir(), 'agy-hook-post.cjs')
}

/**
 * pi 的上报扩展：它不是 settings hook，只能靠命令行 -e 加载。
 * `-e` 的参数交给该环境的 Node 进程去读，所以 Windows 给 `C:\…`，发行版给 `/mnt/c\…` 的 POSIX 形态 ——
 * 反过来给（MSYS 的 /c/… 给 Windows Node）会读不到文件。
 */
export function piExtensionPath(env: CliEnv): string {
  const path = join(env.runtime === 'wsl' ? wslHookDir() : hookDir(), 'pi-report.ts')
  return env.runtime === 'wsl' ? shellPath(path, 'wsl') : path
}

/** bridge 端口变了就重写：hook 调用时现读，旧会话也能找到当前端口 */
export function writeEndpoint(port: number): void {
  const dir = hookDir()
  const wslDir = wslHookDir()
  mkdirSync(dir, { recursive: true })
  mkdirSync(wslDir, { recursive: true })
  // 两套目录各放一份端口文件：脚本靠 $0 自定位，只认自己目录里那份
  const env = join(wslDir, 'endpoint.env')
  writeFileSync(env, `# clichilds 生成，勿手改\nMYCLIS_HOOK_URL=http://127.0.0.1:${port}\n`, 'utf-8')
  writeFileSync(join(dir, 'endpoint.cmd'), `@echo off\nset MYCLIS_HOOK_URL=http://127.0.0.1:${port}\n`, 'utf-8')
}

/**
 * 上报脚本：stdin 是 CLI 给的 hook JSON，POST 给 bridge，把响应原样写 stdout
 * （PreToolUse 的裁决就是靠这段响应回给 CLI 的）。
 * 失败一律 exit 0：状态上报不能把 CLI 卡死。
 *
 * $1 是这次的事件名：$0/$1 自定位比把身份写死在文件里可靠——同一个 hook 脚本会被挂到多个事件上，
 * 而 agy 这类 CLI 给 stdin 的 payload 里根本没有事件名（都是 camelCase 的业务字段），
 * 少了这一位 bridge 就分不清这次是 Stop 还是 PreToolUse。
 *
 * endpoint 靠 `$0` 自定位，不烧绝对路径 —— 同一份脚本 Windows 的 Git Bash 里 `$0` 是 /c/…、
 * WSL 里是 /mnt/c/…，dirname 都落在这份脚本自己所在的目录里。
 * bash 这份写在 agent-hooks-wsl，与 Windows 的批处理分开，两套目录各有一份 endpoint。
 */
function writeScript(): string {
  const dir = wslHookDir()
  mkdirSync(dir, { recursive: true })
  writeCmdScript()
  writeAgyWindowsHookScripts()
  const path = join(dir, 'report.sh')
  const body = `#!/usr/bin/env bash
# clichilds 生成，勿手改
set -u
event="\${1:-}"

fallback() {
  case "$event" in
    PreToolUse|pretooluse) printf '{"decision":"ask"}' ;;
    Stop|stop) printf '{"decision":""}' ;;
    *) printf '{}' ;;
  esac
  exit 0
}

d=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ -r "$d/endpoint.env" ] && . "$d/endpoint.env"
url="\${MYCLIS_HOOK_URL:-}"
[ -n "$url" ] || fallback
[ -n "$event" ] && url="$url/hooks/report?event=$event"

tmp=$(mktemp 2>/dev/null || echo "/tmp/myclis-hook-$$.json")
trap 'rm -f "$tmp"' EXIT INT TERM

# 流式读取 stdin 到临时文件：
# agy 写入 stdin 保持管道开启且不发 EOF，常规 cat 会永久阻塞。
# 优先使用 python3 进行括号深度与字符串状态感知流式读取；没有 python3 时退回带超时的 read
if command -v python3 >/dev/null 2>&1; then
  python3 -c '
import sys, select
buf = ""
depth = 0
started = False
in_str = False
escaped = False
while True:
    r, _, _ = select.select([sys.stdin], [], [], 1.5)
    if not r:
        break
    chunk = sys.stdin.read(1024)
    if not chunk:
        break
    buf += chunk
    for ch in chunk:
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == "\"":
                in_str = False
            continue
        if ch == "\"":
            in_str = True
        elif ch in "{[":
            depth += 1
            started = True
        elif ch in "}]":
            depth -= 1
            if started and depth <= 0:
                break
    if started and depth <= 0:
        break
with open(sys.argv[1], "w") as f:
    f.write(buf)
' "$tmp" 2>/dev/null || true
fi

if [ ! -s "$tmp" ]; then
  while IFS= read -r -t 1 line || [ -n "$line" ]; do
    printf '%s\\n' "$line" >> "$tmp"
  done
fi

[ -s "$tmp" ] || printf '{}' > "$tmp"

# WSL 里的 127.0.0.1 是发行版自己，宿主上的 bridge 永远打不到（NAT 网络）；
# curl.exe 是 Windows 程序，它认的 127.0.0.1 才是宿主 —— 优先 curl.exe，
# 没有再退回发行版内的 curl。
runner=$(command -v curl.exe 2>/dev/null || command -v curl 2>/dev/null || true)
[ -n "$runner" ] || fallback

# Windows 的 curl.exe 不认 WSL 内部的 POSIX 路径（如 /tmp/...），
# 必须用 wslpath -w 转换为 Windows UNC/DOS 路径，否则报 exit 26 读文件失败
file_arg="$tmp"
if [ "$(basename "$runner")" = "curl.exe" ]; then
  if command -v wslpath >/dev/null 2>&1; then
    file_arg=$(wslpath -w "$tmp" 2>/dev/null || printf '%s' "$tmp")
  fi
fi

# 正文使用 @文件 且重定向 stdin（</dev/null），杜绝 Windows curl.exe 管道 @- 挂死
res=$("$runner" -sS --max-time 15 -X POST \\
  -H 'content-type: application/json' --data-binary @"$file_arg" "$url" </dev/null 2>/dev/null || true)

trimmed=$(printf '%s' "$res" | tr -d ' \\t\\r\\n')
if [ -n "$trimmed" ] && { [ "\${trimmed:0:1}" = "{" ] || [ "\${trimmed:0:1}" = "[" ]; }; then
  printf '%s' "$res"
else
  fallback
fi
exit 0
`
  // 必须 LF：CRLF 会让 bash 报 $'\r'
  writeFileSync(path, body.replace(/\r\n/g, '\n'), 'utf-8')
  return path
}

/**
 * Windows 侧的同一份上报逻辑，写成批处理。
 * 端口由 `endpoint.cmd` 提供（writeEndpoint 已经写了这份），stdin 仍是 CLI 给的 hook JSON，
 * 提交用系统自带的 curl.exe —— 不依赖 Git Bash，也不依赖任何 shell。
 * 一律 exit /b 0：状态上报失败不能把 CLI 卡住。
 */
function writeCmdScript(): void {
  const dir = hookDir()
  mkdirSync(dir, { recursive: true })
  const body = [
    '@echo off',
    'setlocal',
    'set "d=%~dp0"',
    'if exist "%d%endpoint.cmd" call "%d%endpoint.cmd"',
    'if "%MYCLIS_HOOK_URL%"=="" exit /b 0',
    'set "url=%MYCLIS_HOOK_URL%"',
    'if not "%~1"=="" set "url=%MYCLIS_HOOK_URL%/hooks/report?event=%~1"',
    'curl.exe -sS --max-time 25 -X POST -H "content-type: application/json" --data-binary @- "%url%" 2>nul',
    'exit /b 0',
    ''
  ].join('\r\n')
  writeFileSync(winScriptPath(), body, 'utf-8')
}

/**
 * agy 在 Windows 上的专用流式 JSON 匹配 Node 脚本正文。
 * 解决 agy 在 Windows 上调用 hook 命令时保持 stdin pipe 打开不发 EOF、
 * 导致 curl --data-binary @- 挂死的问题（参考 Orca 的 windows-hook-json-post 实现）。
 */
const AGY_HOOK_POST_CJS = `// clichilds 生成，勿手改
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const event = process.argv[2] || '';
const dir = __dirname;
let hookUrl = process.env.MYCLIS_HOOK_URL || '';

if (!hookUrl) {
  try {
    const envFile = path.join(dir, 'endpoint.cmd');
    if (fs.existsSync(envFile)) {
      const content = fs.readFileSync(envFile, 'utf-8');
      const match = /set\\s+MYCLIS_HOOK_URL=([^\\r\\n]+)/i.exec(content);
      if (match) hookUrl = match[1].trim();
    }
  } catch {}
}

function fallbackDecision() {
  if (event.toLowerCase() === 'pretooluse') {
    process.stdout.write('{"decision":"ask"}');
  } else if (event.toLowerCase() === 'stop') {
    process.stdout.write('{"decision":""}');
  } else {
    process.stdout.write('{}');
  }
}

if (!hookUrl) {
  fallbackDecision();
  process.exit(0);
}

const decoder = new StringDecoder('utf8');
let payload = '';
let finished = false;
let started = false;
let inString = false;
let escaped = false;
let complete = false;
let invalid = false;
const stack = [];
const maxBytes = 1024 * 1024;

const absoluteTimer = setTimeout(() => finish(true), 5000);
let idleTimer = setTimeout(() => finish(true), 2000);

function resetIdle(ms) {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => finish(true), ms);
}

function finish(timedOut) {
  if (finished) return;
  finished = true;
  clearTimeout(idleTimer);
  clearTimeout(absoluteTimer);
  try { process.stdin.pause(); } catch {}
  payload += decoder.end();

  const trimmed = payload.trim();
  const body = trimmed && !invalid ? trimmed : '{}';

  let postUrl = hookUrl.replace(/\/+$/, '') + '/hooks/report';
  if (event) {
    postUrl += '?event=' + encodeURIComponent(event);
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(postUrl);
  } catch {
    fallbackDecision();
    process.exit(0);
  }

  const req = http.request({
    hostname: parsedUrl.hostname,
    port: parsedUrl.port || 80,
    path: parsedUrl.pathname + parsedUrl.search,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body)
    }
  }, (res) => {
    let resBody = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { resBody += c; });
    res.on('end', () => {
      const resTrimmed = resBody.trim();
      if (resTrimmed && (resTrimmed.startsWith('{') || resTrimmed.startsWith('['))) {
        process.stdout.write(resTrimmed);
      } else {
        fallbackDecision();
      }
      process.exit(0);
    });
  });

  const abortTimer = setTimeout(() => {
    try { req.destroy(); } catch {}
    fallbackDecision();
    process.exit(0);
  }, 2000);

  req.on('error', () => {
    clearTimeout(abortTimer);
    fallbackDecision();
    process.exit(0);
  });

  req.write(body);
  req.end();
}

process.stdin.on('data', (chunk) => {
  if (finished) return;
  if (payload.length > maxBytes) {
    invalid = true;
    finish(true);
    return;
  }
  const text = decoder.write(chunk);
  payload += text;
  resetIdle(1000);

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (invalid) break;
    if (complete) {
      if (!/\\s/.test(ch)) invalid = true;
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (!started && /\\s/.test(ch)) continue;
    if (!started && ch !== '{' && ch !== '[') {
      invalid = true;
      break;
    }
    started = true;
    if (ch === '"') inString = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (ch !== stack.pop()) {
        invalid = true;
        break;
      }
      if (stack.length === 0) complete = true;
    }
  }

  if (complete && !invalid) {
    try {
      JSON.parse(payload);
      finish(false);
    } catch {
      invalid = true;
    }
  }
});

process.stdin.on('end', () => finish(false));
process.stdin.on('error', () => finish(false));
`;

/**
 * 写入 agy 在 Windows 侧的专用上报批处理与 Node 辅助脚本。
 */
function writeAgyWindowsHookScripts(): void {
  const dir = hookDir()
  mkdirSync(dir, { recursive: true })
  const nodePath = (process.execPath ?? 'node').replaceAll('%', '%%')
  const body = [
    '@echo off',
    'setlocal',
    'set "d=%~dp0"',
    'if exist "%d%endpoint.cmd" call "%d%endpoint.cmd"',
    'if "%MYCLIS_HOOK_URL%"=="" exit /b 0',
    'set "ELECTRON_RUN_AS_NODE=1"',
    `if not defined MYCLIS_HOOK_NODE set "MYCLIS_HOOK_NODE=${nodePath}"`,
    '"%MYCLIS_HOOK_NODE%" "%d%agy-hook-post.cjs" %1',
    'exit /b 0',
    ''
  ].join('\r\n')
  writeFileSync(agyWinScriptPath(), body, 'utf-8')
  writeFileSync(agyHookPostScriptPath(), AGY_HOOK_POST_CJS, 'utf-8')
}

/**
 * pi 的上报扩展：跟 report.sh 同源，endpoint 每次现读，失败一律静默。
 * 只上报不裁决 —— pi 的 tool_call 处理器只能返回 block，没有 allow 语义，
 * 所以「自动同意」在 pi 上做不了，这里连裁决响应都不用回。
 */
function writePiExtension(): string {
  const dir = wslHookDir()
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'pi-report.ts')
  // 这里的路径是给 Node 用的：Windows 进程只认 C:/…，发行版里的 Linux Node 只认 /mnt/c/…，
  // 同一份文件两种环境都要能读到 endpoint，所以把两种形态都写进去、按顺序试。
  const candidates = [join(dir, 'endpoint.env').replace(/\\/g, '/'), shellPath(join(dir, 'endpoint.env'), 'wsl')]
  const body = `// clichilds 生成，勿手改
import { readFileSync } from 'node:fs'

const ENDPOINTS = ${JSON.stringify(candidates)}

function endpointUrl(): string {
  for (const file of ENDPOINTS) {
    try {
      const hit = /MYCLIS_HOOK_URL\\s*=\\s*(\\S+)/.exec(readFileSync(file, 'utf-8'))?.[1]
      if (hit) return hit
    } catch {
      // 换下一种路径形态
    }
  }
  return ''
}

/** 状态上报不能把 CLI 拖住：拿不到地址或发不出去都直接放弃 */
function report(payload: Record<string, unknown>): void {
  try {
    const base = endpointUrl()
    if (!base) return
    void fetch(base + '/hooks/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, cwd: process.cwd() })
    }).catch(() => undefined)
  } catch {
    // 忽略
  }
}

function sessionOf(ctx: any): string | undefined {
  try {
    return ctx?.sessionManager?.getSessionId?.()
  } catch {
    return undefined
  }
}

export default function (pi: any): void {
  pi.on('session_start', (_event: any, ctx: any) => report({ hook_event_name: 'SessionStart', session_id: sessionOf(ctx) }))
  pi.on('input', (event: any, ctx: any) =>
    report({ hook_event_name: 'UserPromptSubmit', session_id: sessionOf(ctx), prompt: String(event?.text ?? '') }))
  pi.on('tool_call', (event: any, ctx: any) =>
    report({
      hook_event_name: 'PreToolUse', session_id: sessionOf(ctx),
      tool_name: String(event?.toolName ?? '工具'), tool_input: event?.input ?? {}
    }))
  pi.on('tool_result', (event: any, ctx: any) =>
    report({ hook_event_name: 'PostToolUse', session_id: sessionOf(ctx), tool_name: String(event?.toolName ?? '工具') }))
  pi.on('agent_end', (_event: any, ctx: any) => report({ hook_event_name: 'Stop', session_id: sessionOf(ctx) }))
  pi.on('session_shutdown', (_event: any, ctx: any) => report({ hook_event_name: 'SessionEnd', session_id: sessionOf(ctx) }))
}
`
  writeFileSync(path, body.replace(/\r\n/g, '\n'), 'utf-8')
  return path
}

/** 装 hook 时写在行尾的标记：卸载靠它认出「这一行是我加的」，并还原原来的值 */
const MANAGED_MARK = '# clichilds-managed'

/** 谁支持 hooks 由 adapter 自己声明（hookConfig）；这里只管读写，不认具体 CLI */
type HookStyle = 'settings' | 'hooks-json' | 'named-hooks-json'

interface HookTarget {
  path: string
  style: HookStyle
  notify: boolean
  /** named-hooks-json 下，本应用那几条 hook 挂在哪个名字下 */
  name?: string
  /** 应用事件 -> 该 CLI 的事件名与形态；给了的话，没列出来的事件就是不支持 */
  events?: Partial<Record<HookEvent, HookBinding | null>>
}

function hookTargets(env: CliEnv, only?: Iterable<CliId>): HookTarget[] {
  const allow = only ? new Set(only) : null
  return adapters.flatMap((adapter) => {
    if (!adapter.hookConfig || (allow && !allow.has(adapter.id))) return []
    const config = adapter.hookConfig(env.home)
    // 只在声明过的环境里写：有的 CLI 在某个系统上 hook 根本拿不到东西（agy 在 Windows 上就是）
    if (config.environments && !config.environments.includes(env.runtime)) return []
    return [
      {
        ...config,
        name: adapter.hookName,
        events: adapter.hookEventMap,
        notify: adapter.hookNotification !== false
      }
    ]
  })
}

/**
 * 应用要挂的事件翻译成这个 CLI 的事件名与形态。
 * 声明过映射却没有这一项的（agy 没有 SessionStart / SessionEnd），就是这一家不支持，跳过 ——
 * 挂上去只会每次调用都白跑一趟 POST。
 */
/** 一个本应用要挂的 hook，已翻译成目标 CLI 的事件名与形态 */
interface Binding {
  cliEvent: string
  matcher?: string
  flat?: boolean
}

function bindingsFor(target: HookTarget, notification: boolean): Binding[] {
  const hasPermissionRequest = Boolean(target.events && 'PermissionRequest' in target.events)
  return wantedEvents(notification, hasPermissionRequest).flatMap(
    ({ event, matcher }): Binding[] => {
      const map = target.events
      if (!map) return [{ cliEvent: event, matcher }]
      if (!(event in map)) return []
      const binding = map[event]
      return binding ? [{ cliEvent: binding.cliEvent, matcher: binding.matcher, flat: binding.flat }] : []
    }
  )
}

/** 需要功能开关的 CLI（codex 的 [features] codex_hooks） */
function hookFeatures(env: CliEnv, only?: Iterable<CliId>): { path: string; section: string; key: string }[] {
  const allow = only ? new Set(only) : null
  return adapters
    .filter((adapter) => adapter.hookFeature && (!allow || allow.has(adapter.id)))
    .map((adapter) => adapter.hookFeature!(env.home))
}

/** 用户级配置；项目级配置不动（那是仓库的东西） */
function readJsonFile(path: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function writeJsonFile(path: string, data: Record<string, unknown>): void {
  mkdirSync(join(path, '..'), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8')
  renameSync(tmp, path)
}

/**
 * TOML 里的功能开关：codex 的 hooks 要 `[features] codex_hooks = true` 才生效。
 * 只按行做最小改写 —— 完整解析 TOML 再序列化会把用户的注释、引号风格和键顺序冲掉，
 * 那不是我们该动的东西。
 */
function readToml(path: string): { lines: string[]; newline: string } {
  const text = existsSync(path) ? readFileSync(path, 'utf-8') : ''
  return { lines: text.replace(/\r\n/g, '\n').split('\n'), newline: text.includes('\r\n') ? '\r\n' : '\n' }
}

function writeToml(path: string, lines: string[], newline: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, lines.join(newline), 'utf-8')
  renameSync(tmp, path)
}

/** 段头（跳过 [[数组表]]）；返回段名，不是段头则返回 undefined */
function tomlSection(line: string): string | undefined {
  if (/^\s*\[\[/.test(line)) return undefined
  return /^\s*\[\s*([^\]]+?)\s*\]/.exec(line)?.[1]
}

/** 打开某个开关。已有值记进标记，原来就没这个键则标 was:none —— 卸载照它还原 */
function enableTomlFeature(path: string, section: string, key: string): void {
  const { lines, newline } = readToml(path)
  const isKey = new RegExp(`^\\s*${key}\\s*=`)
  let sectionAt = -1
  let nextSectionAt = -1
  for (let i = 0; i < lines.length; i++) {
    const head = tomlSection(lines[i])
    if (head === section) sectionAt = i
    else if (head !== undefined && sectionAt >= 0 && nextSectionAt < 0) nextSectionAt = i
    if (sectionAt >= 0 && isKey.test(lines[i])) {
      // 已经是我们开的就别再动（幂等：每次保存配置都可能走到这里）
      if (lines[i].includes(MANAGED_MARK)) return
      const was = /=\s*(true|false)\b/.exec(lines[i])?.[1] ?? 'false'
      lines[i] = `${key} = true ${MANAGED_MARK}(was:${was})`
      writeToml(path, lines, newline)
      return
    }
  }
  const entry = `${key} = true ${MANAGED_MARK}(was:none)`
  if (sectionAt >= 0) {
    // 贴着该段最后一行写，别跨过段尾的空行
    const stop = nextSectionAt < 0 ? lines.length : nextSectionAt
    let last = sectionAt
    for (let i = sectionAt + 1; i < stop; i++) if (lines[i].trim()) last = i
    lines.splice(last + 1, 0, entry)
  } else {
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop()
    lines.push('', `[${section}] ${MANAGED_MARK}`, entry, '')
  }
  writeToml(path, lines, newline)
}

/** 只撤我们自己写的那一行（带标记）：原来是 false/true 就还原，本来没有就删掉 */
function restoreTomlFeature(path: string, section: string, key: string): void {
  if (!existsSync(path)) return
  const { lines, newline } = readToml(path)
  const isKey = new RegExp(`^\\s*${key}\\s*=`)
  const kept = lines.flatMap((line) => {
    if (!isKey.test(line) || !line.includes(MANAGED_MARK)) return [line]
    const was = /\(was:(true|false|none)\)/.exec(line)?.[1]
    return was === 'true' || was === 'false' ? [`${key} = ${was}`] : []
  })
  // 段是我们建的、里面也已经空了，就整段拿掉，不给用户留个空壳
  const headAt = kept.findIndex((line) => tomlSection(line) === section && line.includes(MANAGED_MARK))
  let out = kept
  if (headAt >= 0) {
    let end = kept.length
    for (let i = headAt + 1; i < kept.length; i++) {
      if (tomlSection(kept[i]) !== undefined) {
        end = i
        break
      }
    }
    const bodyEmpty = kept.slice(headAt + 1, end).every((line) => !line.trim())
    if (bodyEmpty) {
      out = kept.slice(0, headAt).concat(kept.slice(end))
      while (out.length > 0 && !out[out.length - 1].trim() && !out[out.length - 2]?.trim()) out.pop()
    }
  }
  writeToml(path, out, newline)
}

/**
 * 本应用要挂哪些事件。PreToolUse / PostToolUse 在这里**无条件挂**：
 * PreToolUse 是「停在审批」、「提问工具（问号显示器）」与「常规工具开始执行」的共同来源，
 * PostToolUse 负责把「工具图标转圈」还原成普通转圈 —— 两家成对出现，摘掉哪一边状态都会卡在半路。
 * 至于要不要放行：认裁决的 CLI（agy 等）在未开自动同意时由 Bridge 回传 ask 维持原生问询，
 * 绝不在配置侧摘除钩子，以确保问号执行显示器正常生效。
 */
function wantedEvents(notification: boolean, hasPermissionRequest = false): { event: HookEvent; matcher?: string }[] {
  const list: { event: HookEvent; matcher?: string }[] = [
    { event: 'SessionStart' },
    { event: 'SessionEnd' },
    { event: 'UserPromptSubmit' },
    { event: 'Stop' },
    { event: 'PostInvocation' },
    { event: 'PreToolUse' },
    { event: 'PostToolUse' }
  ]
  // codex 没有 permission_prompt 这类通知：挂上去只会每次白跑一趟 POST；
  // 空闲通知（idle_prompt）已有 Stop 事件兜底，不再注册，防止每次响应结束产生无谓上报与误判
  if (notification) {
    list.push({ event: 'Notification', matcher: 'permission_prompt' })
  }
  if (hasPermissionRequest) {
    list.push({ event: 'PermissionRequest' })
  }
  return list
}

/**
 * 装 hook：合并进用户已有配置，同事件同 matcher 下只追加一条。
 * 只写给 clis 里出现过的 CLI —— 没用过的 CLI 不该凭空多出一份配置。
 * 每个环境写自己那套配置文件（Windows 与发行版的家目录相对结构一致，command 的路径形态不同）。
 */
/** 一条 handler 组（grouped 形态）时的取用；flat 形态下事件值本身就是 handler 列表 */
function asGroup(value: unknown): MatcherGroup | undefined {
  return value && typeof value === 'object' && Array.isArray((value as MatcherGroup).hooks)
    ? (value as MatcherGroup)
    : undefined
}

/** install / uninstall 两边都靠它认出「这条是本应用写的」 */
const MANAGED_SCRIPT_MARK = 'agent-hooks'

function isManaged(value: unknown): boolean {
  return String((value as HookCommand | undefined)?.command ?? '').includes(MANAGED_SCRIPT_MARK)
}

/**
 * 把本应用那条 handler 加进一个事件。事件下的值有两种形态：
 * 全是带 hooks 的 matcher 分组（qoder / codebuddy / codex 的配置只认这种），
 * 或直接就是 handler 列表（agy 的 Stop / PreInvocation，binding.flat）。
 * 重复安装只补一次，用户自己写的同事件 hook 一条都不动。
 */
function addHandler(list: unknown[], command: string, matcher: string | undefined, flat = false): unknown[] {
  if (list.length === 0) {
    // 全新事件按目标风格打底：flat 不包 hooks 数组，qoder 这类 grouped 风格必须包
    return flat
      ? [{ type: 'command', command }]
      : [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] }]
  }
  if (list.every((item) => asGroup(item))) {
    const groups = list as MatcherGroup[]
    const group = groups.find((g) => (g.matcher ?? '') === (matcher ?? ''))
    if (group) {
      const mine = (group.hooks ?? []).filter(isManaged)
      // 已经是当前这一条（脚本路径与形态都没变）就不动它
      if (mine.length === 1 && mine[0].command === command) return groups
      // 否则整批换成当前形态：旧版命令、指向已失效目录的残留都会被这一条取代，
      // 用户自己写的 hook 一条都不碰。不做这一步，装错的命令会跟着用户一辈子。
      group.hooks = [...(group.hooks ?? []).filter((h) => !isManaged(h)), { type: 'command', command }]
      return groups
    }
    return [...groups, { ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] }]
  }
  const handlers = list.filter((item) => item && typeof item === 'object') as HookCommand[]
  // 旧版本给 grouped 风格的 CLI 写过 flat handler（事件值不合法，hook 从没触发过）：
  // 列表里只剩我们写的那几条时就地升级成分组；掺了用户内容则尊重原样往下追加
  if (!flat && handlers.length === list.length && handlers.every(isManaged)) {
    return [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] }]
  }
  const mine = handlers.filter(isManaged)
  if (mine.length === 1 && mine[0].command === command) return handlers
  return [...handlers.filter((h) => !isManaged(h)), { type: 'command', command }]
}

/** 事件下摘掉本应用那几条；用户的 hook 原样留下 */
function stripHandlers(list: unknown[]): unknown[] {
  return list.flatMap((item) => {
    const group = asGroup(item)
    if (!group) {
      const keep = item && typeof item === 'object' && !isManaged(item) ? item : undefined
      return keep ? [keep] : []
    }
    const hooks = (group.hooks ?? []).filter((h) => !isManaged(h))
    return hooks.length > 0 ? [{ ...group, hooks }] : []
  })
}

function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? { ...(value as Record<string, unknown>) } : {}
}

/** 撤掉历史版本由本应用写入的 Notification idle_prompt 监听，用户自建的 hook 原样保留 */
function cleanManagedIdlePrompt(hooks: Record<string, unknown>): void {
  const notifs = hooks['Notification']
  if (!Array.isArray(notifs)) return
  if (notifs.every((item) => asGroup(item))) {
    const groups = notifs as MatcherGroup[]
    const nextGroups = groups.flatMap((group) => {
      if ((group.matcher ?? '') !== 'idle_prompt') return [group]
      const keptHooks = (group.hooks ?? []).filter((h) => !isManaged(h))
      return keptHooks.length > 0 ? [{ ...group, hooks: keptHooks }] : []
    })
    hooks['Notification'] = nextGroups
  }
}

export function installManagedHooks(clis: Iterable<CliId> | undefined, env: CliEnv): void {
  const script = writeScript()
  // pi 走的是命令行扩展，不进任何用户配置文件，装的时候顺手生成即可
  writePiExtension()
  const marker = scriptForm(env)
  for (const target of hookTargets(env, clis)) {
    const root = readJsonFile(target.path)
    const bindings = bindingsFor(target, target.notify)
    /**
     * named 形态：hooks.json 顶层是 hook 名，事件挂在名字下（agy）。
     * 另外两种：hooks 字段在 root 上（settings）或 hooks.json 根底下（hooks-json）。
     */
    const named = target.style === 'named-hooks-json'
    const name = named ? (target.name ?? 'clichilds') : ''
    const hooks = (named
      ? { ...readRecord(root[name]) }
      : { ...readRecord(root.hooks) }) as Record<string, unknown>
    cleanManagedIdlePrompt(hooks)
    for (const binding of bindings) {
      const script = named && env.runtime === 'windows' ? agyWinScriptPath() : marker
      const command = env.runtime === 'wsl'
        ? `bash '${script}' ${binding.cliEvent}`
        : `"${script}" ${binding.cliEvent}`
      const list = Array.isArray(hooks[binding.cliEvent]) ? [...(hooks[binding.cliEvent] as unknown[])] : []
      hooks[binding.cliEvent] = addHandler(list, command, binding.matcher, binding.flat)
    }
    writeJsonFile(target.path, named ? { ...root, [name]: hooks } : { ...root, hooks })
  }
  // 功能开关：codex 少这一行等于没装（hooks.json 会被当不存在）
  for (const feature of hookFeatures(env, clis)) {
    enableTomlFeature(feature.path, feature.section, feature.key)
  }
}

/** 关掉开关时必须摘干净：只删 command 指向我们脚本的那几条，用户自己的 hook 一个不动 */
export function uninstallManagedHooks(env: CliEnv): void {
  // 卸载不看 clis：换过 CLI 配置也要把旧的清掉
  for (const target of hookTargets(env)) {
    const named = target.style === 'named-hooks-json'
    const root = readJsonFile(target.path)
    const source = named ? readRecord(root[target.name ?? 'clichilds']) : readRecord(root.hooks)
    const next: Record<string, unknown> = {}
    for (const [event, value] of Object.entries(source)) {
      if (!Array.isArray(value)) {
        next[event] = value
        continue
      }
      const kept = stripHandlers(value as unknown[])
      if (kept.length > 0) next[event] = kept
    }
    const onlyOurs = Object.keys(root).every((key) => key === 'hooks' || (named && key === (target.name ?? 'clichilds')))
    // 文件是我们建的、摘完也空了就整个删掉，不给用户留个空壳
    if (Object.keys(next).length === 0 && target.style !== 'settings' && onlyOurs) {
      if (existsSync(target.path)) rmSync(target.path, { force: true })
      continue
    }
    writeJsonFile(target.path, named ? { ...root, [target.name ?? 'clichilds']: next } : { ...root, hooks: next })
  }
  for (const feature of hookFeatures(env)) {
    restoreTomlFeature(feature.path, feature.section, feature.key)
  }
}

/** 脚本目录是所有环境共用的：每个环境都摘完才能收走，否则另一个发行版的 hook 会指向不存在的脚本 */
export function clearHookScripts(): void {
  for (const dir of [hookDir(), wslHookDir()]) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
}
