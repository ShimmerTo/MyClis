import { basename } from 'node:path'
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'
import * as Lark from '@larksuiteoapi/node-sdk'
import type {
  AppConfig,
  NotifyChannelStatus,
  NotifyConnState,
  NotifyLastTarget,
  NotifyRobotConfig,
  NotifyRobotKind,
  NotifySendResult,
  NotifyStatus,
  NotifyTargetSuggestion
} from '../../shared/types'
import { ROBOT_LABEL, notifyStateText } from '../../shared/notify'
import { loadConfig, saveConfig } from '../config/store'
import { tunnelState } from '../bridge/tunnel'

/**
 * 钉钉 / 飞书机器人通知：两家都用「长连接」接收消息（拿到群/会话 id 作接收目标建议），
 * 推送本身走各自 HTTP 接口；发送前要求长连接处于已连接状态，避免凭证填错还在推。
 * 只在应用进程内保活，配置变化即重连；退出时必须 dispose，避免 ws 残留连接。
 */

/** 任务通知需要的上下文，由 ipc 侧按会话历史补全 */
export interface TaskNotifyInfo {
  /** 会话标题：手动名 / 自动标题 / 首条提问，调用方已兜好 */
  title: string
  /** 主 CLI 展示名（含模型） */
  cliLabel: string
  /** 工作目录绝对路径 */
  workDir: string
  /** 手机端直达详情的会话标识（workspaceSessionId 优先） */
  sessionId?: string
}

type TaskPhase = 'start' | 'end'

interface ChannelRuntime {
  kind: NotifyRobotKind
  target: string
  targetType: 'group' | 'user'
  /** 连接身份指纹：enabled/appId/appSecret 任一变化都要重建长连接 */
  connKey: string
  state: NotifyConnState
  /** 进入 connecting 的时刻：钉钉 SDK 吞掉首次连接错误，只能用超时兜住「一直连不上」 */
  connectingSince?: number
  /** 进入 reconnecting 的时刻：SDK 恢复注册前会一直保持重连中，同样需要超时兜底 */
  reconnectingSince?: number
  error?: string
  suggestedTarget?: NotifyTargetSuggestion
  /** 最近一次收到的会话：用户没填 target 时作为发送回退，来源是配置里持久化的 lastTarget */
  replyTarget?: NotifyLastTarget
  lastSentAt?: number
  lastError?: string
  ding?: DWClient
  feishuWs?: Lark.WSClient
  feishuClient?: Lark.Client
}

const channels: Record<NotifyRobotKind, ChannelRuntime> = {
  dingtalk: { kind: 'dingtalk', target: '', targetType: 'group', connKey: '', state: 'disabled' },
  feishu: { kind: 'feishu', target: '', targetType: 'group', connKey: '', state: 'disabled' }
}

let listener: ((status: NotifyStatus) => void) | null = null
let lastEmitted = ''
let pollTimer: ReturnType<typeof setInterval> | null = null

/** 状态监听由 ipc 注册，连接/发送状态变化时推送渲染层 */
export function setNotifyListener(cb: (status: NotifyStatus) => void): void {
  listener = cb
}

export function notifyStatus(): NotifyStatus {
  return {
    dingtalk: snapshot(channels.dingtalk),
    feishu: snapshot(channels.feishu)
  }
}

function snapshot(ch: ChannelRuntime): NotifyChannelStatus {
  return {
    kind: ch.kind,
    state: ch.state,
    error: ch.error,
    target: ch.target || undefined,
    targetType: ch.targetType,
    suggestedTarget: ch.suggestedTarget,
    lastSentAt: ch.lastSentAt,
    lastError: ch.lastError
  }
}

function emit(force = false): void {
  const status = notifyStatus()
  const sig = JSON.stringify(status)
  if (!force && sig === lastEmitted) return
  lastEmitted = sig
  listener?.(status)
}

/**
 * 配置落地后调用：只重建凭证/开关变化的连接，目标字段变化不打断长连接。
 * force=true（用户点了保存）时，处于 failed 的连接即使凭证没变也重试一次，
 * 否则用户在开放平台改完配置再点保存会一直停在失败状态。
 */
export function configureNotify(cfg: AppConfig, force = false): void {
  apply(channels.dingtalk, cfg.notifications.dingtalk, force)
  apply(channels.feishu, cfg.notifications.feishu, force)
  ensurePolling()
  emit(true)
}

function apply(ch: ChannelRuntime, robot: NotifyRobotConfig, force: boolean): void {
  const nextTarget = robot.target.trim()
  // 配置是 lastTarget 的唯一持久来源：无论长连接是否重建，都以配置里的值为准
  ch.replyTarget = robot.lastTarget ? { ...robot.lastTarget } : undefined
  if (nextTarget !== ch.target) {
    ch.target = nextTarget
    if (ch.suggestedTarget?.id === nextTarget) ch.suggestedTarget = undefined
  }
  ch.targetType = robot.targetType
  const connKey = (robot.enabled ? '1' : '0') + '|' + robot.appId + '|' + robot.appSecret
  if (connKey === ch.connKey) {
    if (!force || ch.state !== 'failed' || !robot.enabled || !robot.appId || !robot.appSecret) return
    dropConnection(ch)
    ch.error = undefined
    ch.state = 'connecting'
    ch.connectingSince = Date.now()
    if (ch.kind === 'dingtalk') startDingtalk(ch, robot)
    else startFeishu(ch, robot)
    return
  }
  dropConnection(ch)
  ch.connKey = connKey
  ch.error = undefined
  if (!robot.enabled) {
    ch.state = 'disabled'
    return
  }
  if (!robot.appId || !robot.appSecret) {
    ch.state = 'unconfigured'
    return
  }
  ch.state = 'connecting'
  ch.connectingSince = Date.now()
  if (ch.kind === 'dingtalk') startDingtalk(ch, robot)
  else startFeishu(ch, robot)
}

function dropConnection(ch: ChannelRuntime): void {
  if (ch.ding) {
    const client = ch.ding
    ch.ding = undefined
    // SDK 的 disconnect 不会取消已排队的重连，_connect 还会把 userDisconnect 重置：
    // 这里把 connect 打成空操作，只能拦住之后才触发的连接；close 事件里已用 .bind 固化的
    // 那次重连（1 秒后执行）仍会跑完原始 connect，属已知的极端时序缺口，不在此处扩大改动
    client.connect = async () => {}
    try {
      client.disconnect()
    } catch {
      // 已断开
    }
  }
  if (ch.feishuWs) {
    try {
      ch.feishuWs.close({ force: true })
    } catch {
      // 已断开
    }
    ch.feishuWs = undefined
  }
  ch.feishuClient = undefined
}

function startDingtalk(ch: ChannelRuntime, robot: NotifyRobotConfig): void {
  let client: DWClient
  try {
    // 不能用 SDK 自带心跳（keepAlive）：dingtalk-stream 2.1.5 的 close 事件不清心跳定时器，
    // 重连期间 socket 处于 CONNECTING，定时器仍调 socket.ping()，抛 "WebSocket is not open:
    // readyState 0 (CONNECTING)" 变成主进程未捕获异常（弹窗崩溃）；随后 isAlive=false 还会
    // terminate 刚连上的新 socket。保持官方默认 false，断线由 close 事件驱动自动重连。
    client = new DWClient({ clientId: robot.appId, clientSecret: robot.appSecret, keepAlive: false })
  } catch (e) {
    fail(ch, errorText(e))
    return
  }
  client.registerCallbackListener(TOPIC_ROBOT, (msg) => {
    // 服务端 60 秒收不到应答会重发同一条消息：先应答，再做身份与内容判断
    try {
      client.socketCallBackResponse(msg.headers.messageId, {})
    } catch {
      // 连接已关闭，无需应答
    }
    if (ch.ding !== client) return
    try {
      const body = JSON.parse(msg.data) as {
        conversationId?: string
        conversationType?: string
        senderStaffId?: string
        senderNick?: string
      }
      if (!body.conversationId) return
      // 钉钉机器人消息 conversationType：1 单聊、2 群聊
      const isGroup = String(body.conversationType) === '2'
      // 单聊的 conversationId 不是 userId；发送接口要 staffId，取不到就不给错误建议
      const id = isGroup ? body.conversationId : body.senderStaffId
      if (!id) return
      // 同一份身份既作页面建议，也作发送回退并写盘持久化（重启后仍可用）
      const target: NotifyLastTarget = {
        id,
        type: isGroup ? 'group' : 'user',
        title: body.senderNick || undefined,
        at: Date.now()
      }
      ch.suggestedTarget = { id, type: target.type, title: target.title }
      ch.replyTarget = target
      persistLastTarget(ch.kind, target)
      emit()
    } catch {
      // 非文本/非预期消息体：只做建议，不因解析失败影响连接
    }
  })
  ch.ding = client
  // SDK 的 connect() 吞掉首次失败并只做后台重试，这里先用同一套凭证验一次 token，
  // ClientID/Secret 填错能立刻显示「连接失败」，而不是永远停在连接中
  void dingToken(robot.appId, robot.appSecret)
    .then(() => {
      if (ch.ding !== client) return
      // connect 失败时 SDK 内部进入自动重连，不会 reject
      return client.connect()
    })
    .catch((e: unknown) => {
      if (ch.ding === client) fail(ch, '钉钉凭证校验失败：' + errorText(e))
    })
}

function startFeishu(ch: ChannelRuntime, robot: NotifyRobotConfig): void {
  // SDK 对 AppID 格式不匹配只打日志就直接返回，不抛错也不重连：先本地拦下，给出可读原因
  if (!/^cli_[0-9a-fA-F]{16}$/.test(robot.appId)) {
    fail(ch, '飞书 AppID 格式不正确：应以 cli_ 开头，共 20 位')
    return
  }
  // 用 holder 而不是直接闭包 ws：onError 若在构造期同步触发，闭包里引用尚未赋值的 const 会报错
  const holder = {} as { ws: Lark.WSClient }
  let client: Lark.Client
  try {
    client = new Lark.Client({ appId: robot.appId, appSecret: robot.appSecret, loggerLevel: Lark.LoggerLevel.warn })
    holder.ws = new Lark.WSClient({
      appId: robot.appId,
      appSecret: robot.appSecret,
      autoReconnect: true,
      loggerLevel: Lark.LoggerLevel.warn,
      onError: (e) => {
        if (ch.feishuWs === holder.ws) fail(ch, e.message || '长连接失败')
      }
    })
  } catch (e) {
    fail(ch, errorText(e))
    return
  }
  const ws = holder.ws
  ch.feishuClient = client
  ch.feishuWs = ws
  const dispatcher = new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.warn })
  dispatcher.register({
    'im.message.receive_v1': (data: {
      message?: { chat_id?: string; chat_type?: string }
    }) => {
      const chatId = data?.message?.chat_id
      if (!chatId) return
      // 单聊拿不到群名，open_id 也不是人名，标题留空交给用户确认
      const target: NotifyLastTarget = {
        id: chatId,
        type: data.message?.chat_type === 'p2p' ? 'user' : 'group',
        at: Date.now()
      }
      ch.suggestedTarget = { id: target.id, type: target.type }
      ch.replyTarget = target
      persistLastTarget(ch.kind, target)
      emit()
    }
  })
  ws.start({ eventDispatcher: dispatcher }).catch((e: unknown) => {
    if (ch.feishuWs === ws) fail(ch, errorText(e))
  })
}

function fail(ch: ChannelRuntime, message: string): void {
  // 判失败就真正断开：否则 SDK 还在后台重试，界面永远停在失败、轮询又已停，状态与资源不一致
  dropConnection(ch)
  ch.state = 'failed'
  ch.error = message
  emit()
}

/** 连接中的最长容忍时间：超过还没连上就如实报失败，让用户去查开放平台配置 */
const CONNECT_TIMEOUT_MS = 30_000

/** 重连同样要有上限：SDK 在重新 REGISTERED 之前一直停在重连中，凭证吊销时会永远等不到 */
const RECONNECT_TIMEOUT_MS = 5 * 60_000

/** 只有连接中/已连接/重连中才需要轮询状态：全都未启用或未配置时必须能停表 */
function needsPolling(ch: ChannelRuntime): boolean {
  return ch.state === 'connecting' || ch.state === 'connected' || ch.state === 'reconnecting'
}

/** 两家 SDK 都不会主动通知「首次连接已完成」，统一 2 秒轮询状态，变化才推送 */
function ensurePolling(): void {
  const anyStarted = needsPolling(channels.dingtalk) || needsPolling(channels.feishu)
  if (!anyStarted) {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    return
  }
  if (pollTimer) return
  pollTimer = setInterval(pollStates, 2000)
}

function pollStates(): void {
  const ding = channels.dingtalk
  if (ding.connKey && ding.state !== 'failed' && ding.state !== 'disabled' && ding.state !== 'unconfigured') {
    const client = ding.ding
    let next: NotifyConnState = 'connecting'
    if (client) {
      // 钉钉网关只推业务帧，不再下发 REGISTERED，SDK 的 registered 会一直为 false：
      // 用 registered 当就绪判据会让连接永远停在「连接中」，30 秒后被误判失败
      if (client.connected) next = 'connected'
      else if (client.reconnecting) next = 'reconnecting'
    }
    // 记录进入重连的时刻：SDK 只在重新注册成功后才会复位 reconnecting
    if (next === 'reconnecting') {
      if (!ding.reconnectingSince) ding.reconnectingSince = Date.now()
    } else {
      ding.reconnectingSince = undefined
    }
    const reconnectTimedOut =
      next === 'reconnecting' &&
      ding.reconnectingSince !== undefined &&
      Date.now() - ding.reconnectingSince > RECONNECT_TIMEOUT_MS
    if (next === 'connecting' && ding.connectingSince && Date.now() - ding.connectingSince > CONNECT_TIMEOUT_MS) {
      fail(ding, '钉钉长连接超时：请确认应用已开启机器人能力，并允许 Stream 模式订阅')
    } else if (reconnectTimedOut) {
      fail(ding, '钉钉长连接持续重连失败：请检查网络与凭证后点「保存」重试')
    } else if (next !== ding.state) {
      ding.state = next
      if (next === 'connected') {
        ding.error = undefined
        ding.connectingSince = undefined
        ding.reconnectingSince = undefined
      }
    }
  }
  const fs = channels.feishu
  if (fs.connKey && fs.state !== 'failed' && fs.state !== 'disabled' && fs.state !== 'unconfigured') {
    const st = fs.feishuWs?.getConnectionStatus().state
    const next: NotifyConnState =
      st === 'connected' ? 'connected' : st === 'reconnecting' ? 'reconnecting' : st === 'failed' ? 'failed' : 'connecting'
    if (next === 'connecting' && fs.connectingSince && Date.now() - fs.connectingSince > CONNECT_TIMEOUT_MS) {
      fail(fs, '飞书长连接超时：请确认已开启机器人能力与长连接事件订阅')
    } else if (next !== fs.state) {
      fs.state = next
      if (next === 'connected') {
        fs.error = undefined
        fs.connectingSince = undefined
      }
    }
  }
  emit()
  // 连接都落到 failed/disabled/unconfigured 后停表；configure 或重试会重新拉起
  ensurePolling()
}

export function notifyTask(
  kind: NotifyRobotKind,
  phase: TaskPhase,
  info: TaskNotifyInfo,
  durationMs?: number
): Promise<void> {
  const cfg = loadConfig()
  if (phase === 'start' && !cfg.notifications.taskStart) return Promise.resolve()
  if (phase === 'end' && !cfg.notifications.taskEnd) return Promise.resolve()
  const ch = channels[kind]
  if (ch.state !== 'connected') return Promise.resolve()
  // 手填目标为空时回退到最近收到的会话；两者都没有就不发
  if (!effectiveTarget(ch)) return Promise.resolve()
  const text = buildText(cfg, phase, info, durationMs)
  return sendText(kind, text).then((result) => {
    if (result.ok) {
      ch.lastSentAt = Date.now()
      ch.lastError = undefined
    } else {
      ch.lastError = result.errors.join('；')
    }
    emit()
  })
}

/** 测试发送：要求对应渠道已启用并连上，返回可读错误给界面 */
export async function testNotify(kind: NotifyRobotKind): Promise<NotifySendResult> {
  const ch = channels[kind]
  const label = ROBOT_LABEL[kind]
  if (ch.state === 'disabled') return { ok: false, errors: [`${label}机器人未启用`] }
  if (ch.state === 'unconfigured') return { ok: false, errors: [`${label}凭证未填写完整`] }
  if (ch.state !== 'connected') return { ok: false, errors: [`${label}长连接尚未就绪（当前：${notifyStateText(ch.state)}）`] }
  // 手填目标优先，留空时用最近收到的会话；两者都没有才判未填写
  if (!effectiveTarget(ch)) {
    return { ok: false, errors: ['未填写接收目标（openConversationId / userId），且还没有收到过该机器人的消息'] }
  }
  const text = buildTestText(loadConfig())
  const result = await sendText(kind, text)
  if (result.ok) {
    ch.lastSentAt = Date.now()
    ch.lastError = undefined
  } else {
    ch.lastError = result.errors.join('；')
  }
  emit()
  return result
}

/** 手机链接：只有内网穿透处于 running 且拿到公网地址时才带；否则整行不出现 */
function mobileLink(cfg: AppConfig): string {
  const t = tunnelState(cfg)
  return t.phase === 'running' && t.publicUrl ? t.publicUrl : ''
}

function buildText(cfg: AppConfig, phase: TaskPhase, info: TaskNotifyInfo, durationMs?: number): string {
  const lines: string[] = []
  const title = clip(info.title || basename(info.workDir) || '未命名会话', 60)
  lines.push(`【MyClis】${phase === 'start' ? '任务开始' : '任务结束'} · ${title}`)
  if (info.cliLabel) lines.push(`CLI：${clip(info.cliLabel, 60)}`)
  if (info.workDir) lines.push(`目录：${clip(basename(info.workDir) || info.workDir, 60)}`)
  lines.push(`时间：${new Date().toTimeString().slice(0, 8)}`)
  if (phase === 'end' && typeof durationMs === 'number' && durationMs > 0) {
    lines.push(`耗时：${durationText(durationMs)}`)
  }
  const link = mobileLink(cfg)
  if (link) {
    // 带上会话标识，手机打开直接落在该任务详情，不用再在列表里翻
    const session = info.sessionId ? '&session=' + encodeURIComponent(info.sessionId) : ''
    lines.push(`手机查看：${link}${session}`)
  }
  return clip(lines.join('\n'), 3500)
}

function buildTestText(cfg: AppConfig): string {
  const lines = ['【MyClis】通知测试', '这是一条测试消息，收到即表示机器人与 MyClis 连接正常。']
  const link = mobileLink(cfg)
  if (link) lines.push(`手机查看：${link}`)
  return lines.join('\n')
}

function durationText(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text
}

/**
 * 把最近收到的会话写进配置持久化：同一会话重复来消息时直接跳过，避免每条消息都写盘。
 * 写盘失败只记日志（不含凭证），不得影响长连接回调。
 */
function persistLastTarget(kind: NotifyRobotKind, target: NotifyLastTarget): void {
  try {
    const cfg = loadConfig()
    const current = cfg.notifications[kind].lastTarget
    if (current && current.id === target.id && current.type === target.type) return
    saveConfig({
      ...cfg,
      notifications: {
        ...cfg.notifications,
        [kind]: {
          ...cfg.notifications[kind],
          lastTarget: { ...target, at: Date.now() }
        }
      }
    })
  } catch (e) {
    console.error('保存最近收到的会话失败：' + errorText(e))
  }
}

/** 发送时实际使用的目标：手填 target 优先，留空则回退到最近收到的会话 */
function effectiveTarget(ch: ChannelRuntime): { id: string; type: 'group' | 'user' } | null {
  if (ch.target) return { id: ch.target, type: ch.targetType }
  if (ch.replyTarget) return { id: ch.replyTarget.id, type: ch.replyTarget.type }
  return null
}

async function sendText(kind: NotifyRobotKind, text: string): Promise<NotifySendResult> {
  const ch = channels[kind]
  const target = effectiveTarget(ch)
  if (!target) {
    return { ok: false, errors: [`未填写接收目标（${kind === 'dingtalk' ? 'openConversationId / userId' : 'chat_id'}）`] }
  }
  const cfg = loadConfig()
  const robot = cfg.notifications[kind]
  try {
    if (kind === 'dingtalk') await sendDingtalk(robot, target.id, target.type, text)
    else await sendFeishu(ch, robot, target.id, text)
    return { ok: true, errors: [] }
  } catch (e) {
    return { ok: false, errors: [errorText(e)] }
  }
}

async function sendDingtalk(
  robot: NotifyRobotConfig,
  target: string,
  targetType: 'group' | 'user',
  text: string
): Promise<void> {
  const token = await dingToken(robot.appId, robot.appSecret)
  const msgParam = JSON.stringify({ content: text })
  const common = { robotCode: robot.appId, msgKey: 'sampleText', msgParam }
  if (targetType === 'group') {
    await postJson(
      'https://api.dingtalk.com/v1.0/robot/groupMessages/send',
      { ...common, openConversationId: target },
      token
    )
  } else {
    await postJson('https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend', { ...common, userIds: [target] }, token)
  }
}

async function sendFeishu(ch: ChannelRuntime, robot: NotifyRobotConfig, chatId: string, text: string): Promise<void> {
  const client =
    ch.feishuClient ?? new Lark.Client({ appId: robot.appId, appSecret: robot.appSecret, loggerLevel: Lark.LoggerLevel.warn })
  // 飞书只有 chat_id 一种接收目标，统一按会话发送
  const res = await client.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) }
  })
  if (typeof res?.code === 'number' && res.code !== 0) {
    throw new Error(`飞书返回错误 ${res.code}：${res.msg || '未知原因'}`)
  }
}

async function dingToken(appId: string, appSecret: string): Promise<string> {
  const body = await postJson('https://api.dingtalk.com/v1.0/oauth2/accessToken', { appKey: appId, appSecret })
  const token = typeof body.accessToken === 'string' ? body.accessToken : ''
  if (!token) throw new Error('钉钉未返回 accessToken，请检查 ClientID / ClientSecret')
  return token
}

async function postJson(url: string, payload: unknown, token?: string): Promise<Record<string, unknown>> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers['x-acs-dingtalk-access-token'] = token
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    })
    const text = await res.text()
    let data: Record<string, unknown> = {}
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {}
    } catch {
      data = {}
    }
    if (!res.ok) {
      const code = data.code ?? res.status
      const message = data.message ?? (text || `HTTP ${res.status}`)
      throw new Error(`${url.includes('oauth2') ? '钉钉鉴权' : '钉钉发送'}失败（${String(code)}）：${String(message)}`)
    }
    return data
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw new Error('请求钉钉超时（10 秒）')
    throw e
  } finally {
    clearTimeout(timer)
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message || '未知错误' : String(e)
}

/** 应用退出：断开两条长连接并停掉轮询；之后 configure 会重新拉起 */
export function disposeNotify(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  dropConnection(channels.dingtalk)
  dropConnection(channels.feishu)
  channels.dingtalk.connKey = ''
  channels.feishu.connKey = ''
  channels.dingtalk.state = 'disabled'
  channels.feishu.state = 'disabled'
  lastEmitted = ''
}
