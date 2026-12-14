import { dialog, ipcMain } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { getDataDirectory } from './config/dataDirectory'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createSshService } from '../packages/ssh/src'
import type { SshConfigUpdate, SshControlApi } from '../shared/ssh'
import { CH } from '../shared/types'

const ERROR_MESSAGES: Record<string, string> = {
  INVALID_PARAMS: 'SSH 参数不合法，请检查填写内容',
  UNAUTHORIZED: 'SSH 会话身份已失效',
  FORBIDDEN: '没有此 SSH 操作的访问权限',
  CONFLICT: '配置或请求已变化，请刷新后重试',
  REVISION_CONFLICT: 'SSH 配置已被更新，请刷新后重试',
  SKILL_DISABLED: 'SSH Skill 已关闭',
  AUTH_REQUIRED: '请在 SSH 待处理事项中完成认证',
  HOST_KEY_REQUIRED: '请在 SSH 待处理事项中核对主机指纹',
  HOST_KEY_CHANGED: '主机指纹已变化，请核对服务器身份',
  POLICY_CHANGED: '授权或连接身份已变化，原申请已失效',
  APPROVAL_EXPIRED: '执行申请已过期，请重新明确申请',
  RESULT_EXPIRED: '执行详情已过期，不代表命令未执行',
  NOT_FOUND: 'SSH 连接或请求已不存在',
  BUSY: 'SSH 操作已达到并发上限，请稍后重试',
  UNSUPPORTED: '当前服务器或认证方式不支持此操作',
  CONNECTING: 'SSH 正在连接，请稍后查看状态',
  CONNECTION_FAILED: 'SSH 连接失败，请检查目标和认证方式',
  INVALID_DECISION: '该确认已失效、已使用或与原申请不一致',
  TIMED_OUT: '操作超时，远端结果可能未知，请先核实',
  AUDIT_FAILED: 'SSH 审计保存失败，请检查用户数据目录',
  SAVE_FAILED: 'SSH 设置未保存；本次收紧仍生效，重启可能恢复旧设置，请重试',
  CONFIG_CORRUPT: 'SSH 配置损坏，已禁用 SSH，请检查用户数据目录',
  SKILL_SYNC_FAILED: 'SSH 开关已保存，但 Skill 文件同步失败，请检查命令重名或目录权限',
  SSH_OPERATION_FAILED: 'SSH 操作失败，请检查连接、授权和当前状态'
}

function operationError(error: unknown): Error {
  const candidate = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  const code = typeof candidate === 'string' && Object.hasOwn(ERROR_MESSAGES, candidate)
    ? candidate
    : 'SSH_OPERATION_FAILED'
  console.error('SSH 操作失败', code)
  return new Error(`[${code}] ${ERROR_MESSAGES[code]}`)
}

/** AI 会话令牌有效期：授权后 7 天内重启应用、重开会话都能直接使用同一凭据 */
const AI_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000

interface PersistedToken {
  scopeId: string
  scopeLabel: string
  label: string
  token: string
  expiresAt: number
}

function tokenFilePath(): string {
  return join(getDataDirectory(), 'ssh-tokens.json')
}

function isPersistedToken(value: unknown): value is PersistedToken {
  if (!value || typeof value !== 'object') return false
  const t = value as Record<string, unknown>
  return typeof t.scopeId === 'string' && typeof t.scopeLabel === 'string' && typeof t.label === 'string'
    && typeof t.token === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(t.token)
    && typeof t.expiresAt === 'number' && Number.isFinite(t.expiresAt)
}

/** 读有效令牌；文件损坏或条目过期都直接丢弃，令牌问题不能挡住会话启动 */
function readPersistedTokens(now = Date.now()): PersistedToken[] {
  try {
    const data = JSON.parse(readFileSync(tokenFilePath(), 'utf8')) as { tokens?: unknown }
    if (!data || !Array.isArray(data.tokens)) return []
    return data.tokens.filter((t): t is PersistedToken => isPersistedToken(t) && t.expiresAt > now)
  } catch {
    return []
  }
}

/** 进程内已发放的令牌：写盘失败时同目录后续会话仍复用同一个，不会把在用的令牌换掉 */
const liveTokens = new Map<string, string>()

/** 同目录临时文件 + rename 原子替换，避免写一半留下坏文件 */
function writePersistedTokens(tokens: PersistedToken[]): void {
  const file = tokenFilePath()
  const temp = file + '.' + process.pid + '.tmp'
  writeFileSync(temp, JSON.stringify({ version: 1, tokens }, null, 2), { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, file)
}

/** 按工作目录复用令牌：满 7 天才换新；写盘失败仍复用内存令牌，不阻断启动 */
function scopeToken(scope: { scopeId: string; label: string }, label: string): string {
  const cached = liveTokens.get(scope.scopeId)
  if (cached) return cached
  const now = Date.now()
  const tokens = readPersistedTokens(now)
  const hit = tokens.find((t) => t.scopeId === scope.scopeId)
  if (hit) {
    liveTokens.set(scope.scopeId, hit.token)
    return hit.token
  }
  const token = randomBytes(32).toString('base64url')
  liveTokens.set(scope.scopeId, token)
  try {
    writePersistedTokens([...tokens, { scopeId: scope.scopeId, scopeLabel: scope.label, label, token, expiresAt: now + AI_TOKEN_TTL_MS }])
  } catch (error) {
    console.error('SSH 令牌写入失败：' + String(error))
  }
  return token
}

function dropPersistedToken(scopeId: string): void {
  liveTokens.delete(scopeId)
  try {
    writePersistedTokens(readPersistedTokens().filter((t) => t.scopeId !== scopeId))
  } catch (error) {
    console.error('SSH 令牌清理失败：' + String(error))
  }
}

export function resolveSshScope(workDir: string): { scopeId: string; label: string } {
  if (typeof workDir !== 'string' || workDir.length > 32768 || !isAbsolute(workDir)) {
    throw new Error('请选择有效的绝对工作目录')
  }
  let label: string
  try {
    label = realpathSync.native(workDir)
    if (!statSync(label).isDirectory()) throw new Error('not-directory')
  } catch {
    throw new Error('工作目录不存在或不可访问')
  }
  const identity = label.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return { scopeId: createHash('sha256').update(identity).digest('hex'), label }
}

export function registerSsh(getWin: () => BrowserWindow | null) {
  const service = createSshService({ dataDir: getDataDirectory() })
  const channels: string[] = []
  const resolvedScopes = new Map<string, string>()
  let disposed = false

  const trustedUrl = (url: string): boolean => {
    const devUrl = process.env.ELECTRON_RENDERER_URL
    if (devUrl) {
      try {
        return new URL(url).origin === new URL(devUrl).origin
      } catch {
        return false
      }
    }
    return url.split(/[?#]/)[0] === pathToFileURL(join(__dirname, '../renderer/index.html')).href
  }
  const trusted = (event: IpcMainInvokeEvent): boolean => {
    const win = getWin()
    return !!win && !win.isDestroyed() && event.sender === win.webContents
      && event.senderFrame === win.webContents.mainFrame && trustedUrl(event.senderFrame.url)
  }

  const handle = <T, R>(channel: string, action: (payload: T) => R | Promise<R>): void => {
    channels.push(channel)
    ipcMain.handle(channel, async (event, payload: T) => {
      if (disposed || !trusted(event)) throw new Error('不允许从此窗口调用 SSH 操作')
      try {
        return await action(payload)
      } catch (error) {
        throw operationError(error)
      }
    })
  }

  const send = (channel: string, payload: unknown): void => {
    const win = getWin()
    if (!disposed && win && !win.isDestroyed() && trustedUrl(win.webContents.mainFrame.url)) {
      win.webContents.send(channel, payload)
    }
  }
  const off = [
    service.onChanged((snapshot) => send(CH.sshChanged, snapshot)),
    service.onTerminalData((event) => send(CH.sshTerminalData, event)),
    service.onTerminalExit((event) => send(CH.sshTerminalExit, event))
  ]

  handle(CH.sshGetSnapshot, () => service.getSnapshot())
  handle(CH.sshUpdateConfig, async (update: SshConfigUpdate) => {
    if (update?.action?.type === 'setAccess') {
      const action = update.action
      const label = resolvedScopes.get(action.scopeId)
        ?? (await service.getSnapshot()).config.scopes.find((s) => s.scopeId === action.scopeId)?.label
      if (!label) throw Object.assign(new Error(), { code: 'INVALID_PARAMS' })
      update = { ...update, action: { ...action, scopeLabel: label } }
    }
    return await service.updateConfig(update)
  })
  handle(CH.sshConnect, (request: Parameters<SshControlApi['connect']>[0]) => service.connect(request))
  handle(CH.sshDisconnect, (id: string) => service.disconnect(id))
  handle(CH.sshAuthRespond, (input: Parameters<SshControlApi['authRespond']>[0]) => service.authRespond(input))
  handle(CH.sshTrustHostKey, (input: Parameters<SshControlApi['trustHostKey']>[0]) => service.trustHostKey(input))
  handle(CH.sshTerminalOpen, (id: string) => service.terminalOpen(id))
  handle(CH.sshTerminalClose, (id: string) => service.terminalClose(id))
  handle(CH.sshTerminalWrite, (input: Parameters<SshControlApi['terminalWrite']>[0]) => service.terminalWrite(input))
  handle(CH.sshTerminalResize, (input: Parameters<SshControlApi['terminalResize']>[0]) => service.terminalResize(input))
  handle(CH.sshTerminalAttach, (id: string) => service.terminalAttach(id))
  handle(CH.sshTerminalDetach, (id: string) => service.terminalDetach(id))
  handle(CH.sshRequestInspect, (input: Parameters<SshControlApi['requestInspect']>[0]) => service.requestInspect(input))
  handle(CH.sshRequestDecide, (input: Parameters<SshControlApi['requestDecide']>[0]) => service.requestDecide(input))
  handle(CH.sshRequestCancel, (input: Parameters<SshControlApi['requestCancel']>[0]) => service.requestCancel(input))
  handle(CH.sshResolveScope, (workDir: string) => {
    const scope = resolveSshScope(workDir)
    resolvedScopes.set(scope.scopeId, scope.label)
    return scope
  })
  handle(CH.sshPickIdentity, async () => {
    const win = getWin()
    if (!win) return null
    const result = await dialog.showOpenDialog(win, {
      title: '选择 SSH 私钥文件',
      properties: ['openFile']
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })

  return {
    service,
    createMainEnv(sessionId: string, workDir: string, label: string, bridgeUrl: string) {
      const scope = resolveSshScope(workDir)
      resolvedScopes.set(scope.scopeId, scope.label)
      const token = scopeToken(scope, label)
      // 令牌按工作目录持久：同目录多个会话共用一个身份，重启应用/会话后仍然有效
      service.registerToken({ sessionId: 'scope:' + scope.scopeId, scopeId: scope.scopeId, scopeLabel: scope.label, label }, token)
      return { MYCLIS_SSH_TOKEN: token, MYCLIS_SSH_SESSION: sessionId, MYCLIS_BRIDGE_URL: bridgeUrl }
    },
    revokeMain(_sessionId: string): void {
      // AI 令牌按工作目录持久 7 天：主会话退出不撤销，否则重开会话又拿不到可用凭据
    },
    async revokeRemovedProjects(previous: string[], next: string[]): Promise<void> {
      const pathKey = (path: string): string => {
        let canonical = path
        try { canonical = realpathSync.native(path) } catch { /* 已删除目录仍按原绝对路径撤销。 */ }
        return canonical.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      }
      const kept = new Set(next.map(pathKey))
      const removed = new Set(previous.map(pathKey).filter(path => !kept.has(path)))
      if (!removed.size) return
      const scopeIds = new Set([...removed].map(path => createHash('sha256').update(path).digest('hex')))
      for (const scopeId of scopeIds) {
        service.revokeSession('scope:' + scopeId)
        dropPersistedToken(scopeId)
      }
      const snapshot = await service.getSnapshot()
      let failure: unknown
      for (const scope of snapshot.config.scopes.filter(scope => scopeIds.has(scope.scopeId))) {
        for (const connectionId of scope.connectionIds) {
          try {
            const current = await service.getSnapshot()
            await service.updateConfig({ expectedRevision: current.config.revision, action: {
              type: 'setAccess', scopeId: scope.scopeId, scopeLabel: scope.label,
              connectionId, enabled: false
            } })
          } catch (error) { failure ??= error }
        }
      }
      if (failure) throw operationError(failure)
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      off.forEach((unsubscribe) => unsubscribe())
      service.dispose()
      channels.forEach((channel) => ipcMain.removeHandler(channel))
      resolvedScopes.clear()
    }
  }
}
