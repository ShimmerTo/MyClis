import { execFile } from 'child_process'
import { existsSync } from 'fs'
import { dirname, join } from 'path'
import { windowsHide } from '../util'
import type { CliStatus } from '../../shared/types'
import { adapters } from './registry'
import type { CliAdapter } from './types'
import { canManageCli, installHintOf, versionNumber } from './management'
import { decodeWslText } from '../pty/shells'
import { envKey, envLabelOf, wrapForWsl } from './env'
import type { CliEnv } from './env'

/** 缓存：`<环境>|<id>` -> 解析出的可执行路径（detectAll 后填充；launch 前确保已 detect） */
const resolved = new Map<string, string | null>()

function cacheKey(env: Pick<CliEnv, 'runtime' | 'distro' | 'resolvedDistro'>, id: string): string {
  return `${envKey(env)}|${id}`
}

function extRank(p: string): number {
  const e = p.toLowerCase()
  if (e.endsWith('.exe')) return 0
  if (e.endsWith('.cmd') || e.endsWith('.bat')) return 1
  return 2 // 无扩展名的 bash shim：powershell/cmd 下不可执行
}

function probe(cmd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('where.exe', [cmd], { windowsHide }, (err, stdout) => {
      if (err) return resolve(null)
      const hits = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && existsSync(s))
      if (hits.length === 0) return resolve(null)
      hits.sort((a, b) => extRank(a) - extRank(b))
      resolve(hits[0])
    })
  })
}

function version(bin: string): Promise<{ version?: string; error?: string }> {
  return new Promise((resolve) => {
    const quoted = /\s/.test(bin) ? `"${bin}"` : bin
    execFile(
      'cmd.exe',
      ['/d', '/s', '/c', `${quoted} --version`],
      { windowsHide, timeout: 15000 },
      (err, stdout, stderr) => {
        if (err) {
          const missingCodex = /Missing optional dependency (@openai\/codex-win32-(?:x64|arm64))\b/.exec(`${stdout}\n${stderr}`)
          console.error('CLI 版本检测失败', { bin, code: err.code, killed: err.killed, missingDependency: missingCodex?.[1] })
          let error = '--version 执行失败，请在系统终端运行该命令检查安装及启动环境'
          if (missingCodex) error = `Codex 的 Windows 运行文件缺失（${missingCodex[1]}），请重新安装 Codex 后再检测`
          else if (err.killed) error = '--version 执行超时，请检查 CLI 能否正常启动后重新检测'
          resolve({ error })
          return
        }
        const line = `${stdout}\n${stderr}`
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find((s) => s)
        resolve({ version: line || undefined })
      }
    )
  })
}

/** 解析适配器对应二进制：PATH 候选 -> 已知绝对路径 */
async function resolveBin(a: CliAdapter, env: CliEnv): Promise<string | null> {
  for (const c of a.candidates) {
    const hit = await probe(c)
    if (hit) return hit
  }
  for (const p of a.knownExes(env.home)) {
    if (existsSync(p)) return p
  }
  return null
}

async function detectWindows(env: CliEnv): Promise<CliStatus[]> {
  const envLabel = envLabelOf(env)
  return await Promise.all(
    adapters.map(async (a): Promise<CliStatus> => {
      const bin = await resolveBin(a, env)
      resolved.set(cacheKey(env, a.id), bin)
      // 能力只看适配器声明：装没装都要如实告诉渲染层，未安装时按钮另有禁用逻辑
      const capabilities = { canTestModel: Boolean(a.testArgs), canManage: canManageCli(a.id) }
      if (!bin) {
        return { id: a.id, label: a.label, envLabel, installed: false, permissionOptions: a.permissionOptions, ...capabilities }
      }
      const probeResult = await version(bin)
      const ver = probeResult.version
      const knownVersion = versionNumber(ver)
      const diagnostics: string[] = []
      if (probeResult.error) diagnostics.push(probeResult.error)
      else if (!ver) diagnostics.push('--version 未返回任何版本信息，请检查 CLI 安装后重新检测')
      else if (!knownVersion) diagnostics.push('--version 已返回，但版本号无法识别；请核查 CLI 安装及 PATH')
      if (a.id === 'codebuddy') {
        const adjacentNode = join(dirname(bin), 'node.exe')
        const packageRoot = join(dirname(bin), 'node_modules', '@tencent-ai', 'codebuddy-code')
        const entrypoint = join(packageRoot, 'bin', 'codebuddy')
        const pathNode = await probe('node')
        // 只留真正会被执行的两条：包入口 + 跑它的 node。脚本与包目录已在卡片上方显示为 path
        const node = existsSync(adjacentNode) ? adjacentNode : (pathNode ?? '未找到')
        diagnostics.push(`CodeBuddy 入口：${existsSync(entrypoint) ? entrypoint : '未找到'} · Node：${node}`)
      }
      return {
        id: a.id,
        label: a.label,
        envLabel,
        installed: true,
        path: bin,
        version: ver,
        permissionOptions: a.permissionOptions,
        health: probeResult.error ? 'broken' : knownVersion ? 'ok' : 'warning',
        diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
        ...capabilities
      }
    })
  )
}

/** 发行版内一条候选命令的探测结果 */
export interface WslProbeRow {
  /** found = 原生可用；shim = 命中 Windows 侧安装的垫片；absent = 没装 */
  state: 'found' | 'shim' | 'absent'
  path: string
  version: string
}

/**
 * 一次 bash 进程探完所有候选：WSL 冷启动一趟就要几秒，逐个 CLI 探会把面板拖死。
 *
 * `/mnt/` 下命中的是 Windows 侧 npm 垫片（`#!/bin/sh` + `exec node`，在发行版里报
 * `exec: node: not found`）。这类一律判为未安装 —— 拿它冒充「已安装」，后面启动、
 * 注入、hooks 每一步都会假成功，排查成本远高于现在老实说没装。
 * 版本行用 tr 压成一行，记录按换行、字段按制表符分隔；候选名走位置参数，不拼进脚本体。
 * `--version` 一律 2>&1：pi 0.73.1 把版本号写在 stderr，只收 stdout 会拿到空版本，
 * 面板就变成「当前版本未知」。Windows 侧 version() 本来就是两股流合并取行，两边保持一致。
 */
const PROBE_SCRIPT = `for c in "$@"; do
  p=$(command -v "$c" 2>/dev/null)
  case "$p" in
    "") printf '%s\\tabsent\\t\\t\\n' "$c" ;;
    /mnt/*) printf '%s\\tshim\\t%s\\t\\n' "$c" "$p" ;;
    *) if command -v timeout >/dev/null 2>&1; then
         v=$(timeout 15 "$p" --version 2>&1 | tr '\\r\\n' '  ')
       else
         v=$("$p" --version 2>&1 | tr '\\r\\n' '  ')
       fi
       printf '%s\\tfound\\t%s\\t%s\\n' "$c" "$p" "$(printf '%s' "$v" | sed -e 's/^ *//' -e 's/ *$//' | cut -c1-300)" ;;
  esac
done`

/** 探测输出 -> 候选名对应结果；只认三态，脏行直接丢 */
export function parseProbeTsv(text: string): Map<string, WslProbeRow> {
  const rows = new Map<string, WslProbeRow>()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [cand, state, path = '', version = ''] = line.split('\t')
    if (!cand) continue
    if (state !== 'found' && state !== 'shim' && state !== 'absent') continue
    rows.set(cand.trim(), { state, path: path.trim(), version: version.trim() })
  }
  return rows
}

function wslProbeRun(env: CliEnv, candidates: string[]): Promise<Map<string, WslProbeRow>> {
  return new Promise((resolvePromise, reject) => {
    const args = [...(env.distro ? ['-d', env.distro] : []), '-e', 'bash', '-lc', wrapForWsl(PROBE_SCRIPT), 'bash', ...candidates]
    // 冷启动 + 每条 --version 最多 15s，给足；超时按「进不去发行版」报，不报成未安装
    execFile('wsl.exe', args, { windowsHide, timeout: 60000, encoding: 'buffer', maxBuffer: 1 << 20 }, (err, stdout) => {
      const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''))
      const text = decodeWslText(buf)
      if (text.includes('\t')) return resolvePromise(parseProbeTsv(text))
      const message = err ? (err.killed ? '执行超时（WSL 可能正在冷启动）' : err.message || String(err)) : '没有拿到任何探测结果'
      reject(new Error(message))
    })
  })
}

/** 同一环境同一批候选的并发探测合并成一次（面板刷新与启动前确保检测会撞在一起） */
let pendingProbe: { key: string; promise: Promise<Map<string, WslProbeRow>> } | undefined

function probeWsl(env: CliEnv, candidates: string[]): Promise<Map<string, WslProbeRow>> {
  const key = `${envKey(env)}|${candidates.join(',')}`
  if (pendingProbe?.key === key) return pendingProbe.promise
  const promise = wslProbeRun(env, candidates).finally(() => {
    if (pendingProbe?.promise === promise) pendingProbe = undefined
  })
  pendingProbe = { key, promise }
  return promise
}

function nodeHint(row: WslProbeRow | undefined): string {
  if (!row || row.state === 'absent') return '发行版内没有 Linux 版 node'
  if (row.state === 'shim') return `${row.path}（Windows 版，发行版内跑不起来）`
  return row.path
}

/** 发行版内 Node 工具链的状态：渲染层靠它决定「安装」按钮要不要先带出装 Node.js 这一步 */
function nodeStateOf(row: WslProbeRow | undefined): 'ok' | 'missing' | 'shim' {
  if (!row || row.state === 'absent') return 'missing'
  return row.state === 'shim' ? 'shim' : 'ok'
}

async function detectWsl(env: CliEnv): Promise<CliStatus[]> {
  const envLabel = envLabelOf(env)
  const distroName = env.resolvedDistro || env.distro || '该发行版'
  const base = (a: CliAdapter) => ({
    id: a.id,
    label: a.label,
    envLabel,
    permissionOptions: a.permissionOptions,
    canTestModel: Boolean(a.testArgs),
    canManage: canManageCli(a.id)
  })
  if (!env.home) {
    const note = env.resolveError ?? '未解析出发行版家目录'
    return adapters.map((a) => ({
      ...base(a),
      installed: false,
      envUnavailable: true,
      nodeState: 'unknown' as const,
      diagnostics: [`无法进入 ${envLabel} 做检测：${note}`]
    }))
  }
  const candidates = adapters.flatMap((a) => a.candidates)
  if (!candidates.includes('node')) candidates.push('node')
  let rows: Map<string, WslProbeRow>
  try {
    rows = await probeWsl(env, candidates)
  } catch (error: unknown) {
    const note = error instanceof Error ? error.message : String(error)
    console.error('WSL 内 CLI 检测失败', { distro: distroName, error: note })
    return adapters.map((a) => ({
      ...base(a),
      installed: false,
      envUnavailable: true,
      nodeState: 'unknown' as const,
      diagnostics: [`无法在 ${envLabel} 内执行检测：${note}`]
    }))
  }
  const nodeRow = rows.get('node')
  const nodeState = nodeStateOf(nodeRow)
  const nodeMissing = nodeState !== 'ok'
  return adapters.map((a): CliStatus => {
    const hit = a.candidates.map((c) => rows.get(c)).find((r) => r?.state === 'found')
    const shim = a.candidates.map((c) => rows.get(c)).find((r) => r?.state === 'shim')
    resolved.set(cacheKey(env, a.id), hit?.path ?? null)
    const install = installHintOf(a.id, distroName, nodeMissing)
    if (!hit) {
      const windowsHit = resolved.get(cacheKey({ runtime: 'windows' }, a.id))
      const diagnostics = shim
        ? [`命中的是 Windows 侧安装（${shim.path}），非原生 Linux 版，视为未安装`, windowsHit ? `Windows 侧已装于 ${windowsHit}；要在本发行版内用请${install}` : install]
        : [`未在 ${envLabel} 内检测到 ${a.label}`, install]
      return { ...base(a), installed: false, nodeState, diagnostics }
    }
    const ver = hit.version || undefined
    const knownVersion = versionNumber(ver)
    const diagnostics: string[] = []
    if (!ver) diagnostics.push('发行版内已安装，但 --version 没有输出，请检查 CLI 能否在发行版内启动')
    else if (!knownVersion) diagnostics.push('--version 已返回，但版本号无法识别；请核查发行版内安装')
    // codebuddy 靠包目录边的 node 起，node 是不是原生版直接决定它跑不跑得起来
    if (a.id === 'codebuddy') diagnostics.push(`CodeBuddy 入口：${hit.path} · Node：${nodeHint(nodeRow)}`)
    return {
      id: a.id,
      label: a.label,
      envLabel,
      installed: true,
      path: hit.path,
      version: ver,
      permissionOptions: a.permissionOptions,
      health: knownVersion ? 'ok' : 'warning',
      diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
      nodeState,
      canTestModel: Boolean(a.testArgs),
      canManage: canManageCli(a.id)
    }
  })
}

/**
 * 同一环境的并发探测合并成一次（`Promise` 复用，与 probeWsl 同一套写法）。
 * 启动时至少有三处同时在问「这些 CLI 装没装」：托管 hooks 同步、面板首屏、以及另一个环境的批量刷新；
 * 各跑一趟等于把同一批 where.exe / --version 子进程起三遍，杀软还要逐个首扫。
 */
const pendingDetect = new Map<string, Promise<CliStatus[]>>()

/**
 * 按目标环境检测全部 CLI：Windows 走 where.exe + cmd，WSL 走发行版内原生安装探测。
 *
 * 只回答「装没装 + 当前版本号」，远端有没有新版本由 management 那一趟异步补 ——
 * npm 元数据查询在官方源不可达时要走满两级超时（8s×2），把它排进首屏只会让启动页干等。
 *
 * force = 绕过并发合并：安装 / 升级的验收必须看现场，不能复用安装开始之前那一趟的结论。
 */
export function detectAll(env: CliEnv, force = false): Promise<CliStatus[]> {
  const key = envKey(env)
  if (force) {
    pendingDetect.delete(key)
    for (const a of adapters) resolved.delete(cacheKey(env, a.id))
  }
  const running = pendingDetect.get(key)
  if (running && !force) return running
  const promise = (env.runtime === 'wsl' ? detectWsl(env) : detectWindows(env))
    .finally(() => {
      if (pendingDetect.get(key) === promise) pendingDetect.delete(key)
    })
  pendingDetect.set(key, promise)
  return promise
}

/** 主动清空 CLI 二进制解析路径缓存 */
export function invalidateCliResolved(env?: Pick<CliEnv, 'runtime' | 'distro' | 'resolvedDistro'>): void {
  if (env) {
    for (const a of adapters) resolved.delete(cacheKey(env, a.id))
  } else {
    resolved.clear()
  }
}

/** 取该环境下已解析的二进制路径；若未检测过则现场解析 */
export async function getCliBin(id: string, env: CliEnv): Promise<string | null> {
  const key = cacheKey(env, id)
  if (resolved.has(key)) return resolved.get(key) ?? null
  const a = adapters.find((x) => x.id === id)
  if (!a) return null
  let bin: string | null = null
  // 探测本身失败时不要把 null 写进缓存：那是「这次没问出来」，不是「没安装」，
  // 否则 WSL 恢复后重试仍会拿到空结果，直到重新检测或重启应用。
  let cacheable = true
  if (env.runtime === 'wsl') {
    try {
      const rows = await probeWsl(env, a.candidates)
      bin = a.candidates.map((c) => rows.get(c)).find((r) => r?.state === 'found')?.path ?? null
    } catch (error: unknown) {
      cacheable = false
      console.error('启动前解析 WSL 内 CLI 失败', { cli: id, error: error instanceof Error ? error.message : String(error) })
      bin = null
    }
  } else {
    bin = await resolveBin(a, env)
  }
  if (cacheable) resolved.set(key, bin)
  return bin
}
