import { useEffect, useState } from 'react'
import type { NotificationConfig, NotifyChannelStatus, NotifyConnState, NotifyRobotConfig, NotifyRobotKind, NotifyStatus } from '@shared/types'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { toastFail, toastOk } from '../components/ToastHost'
import { ipcErrorText } from '../notes'
import { saveConfig, useSettings } from '../store'
import { ROBOT_LABEL, notifyStateText } from '@shared/notify'

type NotifyIconName = 'bell' | 'send' | 'robot' | 'chat'

/** 页内小图标：与其它 Octop 页一致，1.8 描边、跟随 currentColor */
function NotifyIcon({ name }: { name: NotifyIconName }): JSX.Element {
  const paths: Record<NotifyIconName, JSX.Element> = {
    bell: (
      <>
        <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
        <path d="M13.7 21a2 2 0 0 1-3.4 0" />
      </>
    ),
    send: (
      <>
        <path d="m22 2-7 20-4-9-9-4 20-7z" />
        <path d="M22 2 11 13" />
      </>
    ),
    robot: (
      <>
        <rect x="4" y="7" width="16" height="12" rx="2.5" />
        <path d="M12 3v4" />
        <circle cx="9" cy="13" r="1" fill="currentColor" />
        <circle cx="15" cy="13" r="1" fill="currentColor" />
        <path d="M9 16.5h6" />
      </>
    ),
    chat: (
      <>
        <path d="M21 12a8 8 0 0 1-8 8H5l-2 2V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z" />
        <path d="M8.5 11h.01M12 11h.01M15.5 11h.01" />
      </>
    )
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  )
}

/** 开关：真实 checkbox 藏在视觉轨道下，保留键盘聚焦与空格切换（与手机端页同款） */
function NotifySwitch(props: { checked: boolean; title: string; onChange: (checked: boolean) => void }): JSX.Element {
  return (
    <label className={`oc-mobile-switch${props.checked ? ' on' : ''}`} title={props.title}>
      <input
        type="checkbox"
        checked={props.checked}
        aria-label={props.title}
        onChange={(e) => props.onChange(e.target.checked)}
      />
      <span className="oc-mobile-switch-track" aria-hidden="true" />
    </label>
  )
}

interface RobotDraft {
  appId: string
  appSecret: string
  target: string
  targetType: 'group' | 'user'
}

/** 状态标签配色：页面只负责映射样式，文案统一从 shared 取 */
function stateTag(state: NotifyConnState): string {
  if (state === 'connected') return 'ok'
  if (state === 'failed') return 'err'
  if (state === 'connecting' || state === 'reconnecting') return 'info'
  return 'off'
}

const draftOf = (robot: NotifyRobotConfig): RobotDraft => ({
  appId: robot.appId,
  appSecret: robot.appSecret,
  target: robot.target,
  targetType: robot.targetType
})

/**
 * 「更多 · 通知」设置页：系统通知开关、任务开始/结束推送，以及钉钉 / 飞书机器人长连接。
 * 推送范围只覆盖主 CLI 每一轮；通知正文里的手机链接仅在穿透运行时附带。
 */
export default function NotificationPage({ onNav }: { onNav: (v: View) => void }): JSX.Element {
  const { cfg } = useSettings()
  const [status, setStatus] = useState<NotifyStatus | null>(null)
  const [ding, setDing] = useState<RobotDraft>({ appId: '', appSecret: '', target: '', targetType: 'group' })
  const [feishu, setFeishu] = useState<RobotDraft>({ appId: '', appSecret: '', target: '', targetType: 'group' })
  const [testing, setTesting] = useState<NotifyRobotKind | null>(null)

  useEffect(() => {
    void window.clichilds.notifyStatus().then(setStatus).catch(() => undefined)
    return window.clichilds.onNotifyStatusChanged(setStatus)
  }, [])

  // 两个渠道各自回填：保存一家时不能把另一家未保存的草稿冲掉
  const dingRobot = cfg?.notifications.dingtalk
  const feishuRobot = cfg?.notifications.feishu
  useEffect(() => {
    if (!dingRobot) return
    setDing(draftOf(dingRobot))
  }, [dingRobot?.appId, dingRobot?.appSecret, dingRobot?.target, dingRobot?.targetType])
  useEffect(() => {
    if (!feishuRobot) return
    setFeishu(draftOf(feishuRobot))
  }, [feishuRobot?.appId, feishuRobot?.appSecret, feishuRobot?.target, feishuRobot?.targetType])

  const patchNotifications = async (patch: Partial<NotificationConfig>): Promise<void> => {
    if (!cfg) return
    try {
      await saveConfig({ ...cfg, notifications: { ...cfg.notifications, ...patch } })
    } catch (error: unknown) {
      toastFail(ipcErrorText(error))
    }
  }

  const saveRobot = async (kind: NotifyRobotKind, draft: RobotDraft, enabled?: boolean): Promise<void> => {
    if (!cfg) return
    const robot: NotifyRobotConfig = {
      ...draft,
      enabled: enabled ?? cfg.notifications[kind].enabled
    }
    await saveConfig({ ...cfg, notifications: { ...cfg.notifications, [kind]: robot } })
  }

  /** 等长连接从 connecting 走到 connected：保存后立刻测试常常还没连上，最多等 10 秒 */
  const waitConnected = async (kind: NotifyRobotKind): Promise<NotifyChannelStatus | null> => {
    const deadline = Date.now() + 10_000
    let current: NotifyChannelStatus | null = null
    while (Date.now() < deadline) {
      try {
        const snapshot = await window.clichilds.notifyStatus()
        setStatus(snapshot)
        current = snapshot[kind]
      } catch {
        return null
      }
      // 未启用 / 未配置不会自己变成已连接，立刻把状态交给调用方提示，不要空等 10 秒
      if (
        current.state === 'connected' ||
        current.state === 'failed' ||
        current.state === 'unconfigured' ||
        current.state === 'disabled'
      ) {
        return current
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    return current
  }

  const testSend = async (kind: NotifyRobotKind, draft: RobotDraft): Promise<void> => {
    setTesting(kind)
    try {
      await saveRobot(kind, draft)
      const connected = await waitConnected(kind)
      if (!connected || connected.state !== 'connected') {
        toastFail(`${ROBOT_LABEL[kind]}连接未就绪：${connected ? notifyStateText(connected.state) : '状态读取失败'}`)
        return
      }
      const result = await window.clichilds.notifyTest(kind)
      if (result.ok) toastOk(`测试消息已发送到${ROBOT_LABEL[kind]}`)
      else toastFail(result.errors.join('；') || '发送失败')
    } catch (error: unknown) {
      toastFail(ipcErrorText(error))
    } finally {
      setTesting(null)
    }
  }

  const robotCard = (kind: NotifyRobotKind, draft: RobotDraft, update: (patch: Partial<RobotDraft>) => void): JSX.Element => {
    const robot = cfg?.notifications[kind]
    const ch = status?.[kind]
    // 运行时建议优先；没有时回退到配置里持久化的最近会话（重启后仍能显示）
    const suggestion = ch?.suggestedTarget ??
      (robot?.lastTarget
        ? { id: robot.lastTarget.id, type: robot.lastTarget.type, title: robot.lastTarget.title }
        : undefined)
    const idLabel = kind === 'dingtalk' ? (draft.targetType === 'group' ? 'openConversationId' : 'userId') : 'chat_id'
    return (
      <section className="oc-mobile-card">
        <div className="oc-mobile-card-head">
          <span className="oc-icon-box"><NotifyIcon name={kind === 'dingtalk' ? 'robot' : 'chat'} /></span>
          <div className="oc-card-head-main">
            <h3>{ROBOT_LABEL[kind]}机器人</h3>
            <div className="sub">{kind === 'dingtalk' ? '企业内部应用 + Stream 模式长连接' : '企业自建应用 + 长连接事件订阅'}</div>
          </div>
          <span className={`oc-tag ${stateTag(ch?.state ?? 'disabled')}`} title={ch?.error || undefined}>
            <i className={`oc-dot ${stateTag(ch?.state ?? 'disabled')}`} aria-hidden="true" />
            {notifyStateText(ch?.state ?? 'disabled')}
          </span>
        </div>
        <div className="oc-mobile-card-body">
          <div className="oc-mobile-switch-row">
            <div className="k">
              启用机器人
              <small>开启后会建立长连接；连上后才能推送任务通知</small>
            </div>
            <NotifySwitch
              checked={robot?.enabled === true}
              title={`启用${ROBOT_LABEL[kind]}机器人`}
              onChange={(checked) => {
                void saveRobot(kind, draft, checked).catch((error: unknown) => toastFail(ipcErrorText(error)))
              }}
            />
          </div>
          <label className="oc-mobile-field">
            <span>{kind === 'dingtalk' ? 'ClientID' : 'AppID'}</span>
            <input
              className="oc-mobile-input"
              value={draft.appId}
              spellCheck={false}
              onChange={(e) => update({ appId: e.target.value })}
              placeholder={kind === 'dingtalk' ? '钉钉开放平台的应用 ClientID' : '飞书开放平台的应用 AppID'}
            />
          </label>
          <label className="oc-mobile-field">
            <span>{kind === 'dingtalk' ? 'ClientSecret' : 'AppSecret'}</span>
            <input
              className="oc-mobile-input"
              type="password"
              value={draft.appSecret}
              spellCheck={false}
              onChange={(e) => update({ appSecret: e.target.value })}
              placeholder="应用凭证，仅保存在本机配置里"
            />
          </label>
          {kind === 'dingtalk' ? (
            <label className="oc-mobile-field">
              <span>接收方式</span>
              <select
                className="oc-mobile-input"
                value={draft.targetType}
                onChange={(e) => update({ targetType: e.target.value === 'user' ? 'user' : 'group' })}
              >
                <option value="group">群聊（openConversationId）</option>
                <option value="user">单聊（userId）</option>
              </select>
            </label>
          ) : null}
          <label className="oc-mobile-field">
            <span>{idLabel}</span>
            <input
              className="oc-mobile-input"
              value={draft.target}
              spellCheck={false}
              onChange={(e) => update({ target: e.target.value })}
              placeholder={kind === 'dingtalk' ? '填 openConversationId，或在群里 @机器人 后点下方「填入」' : '填 chat_id，或在群里 @机器人 后点下方「填入」'}
            />
          </label>
          <p className="oc-mobile-hint">
            {kind === 'dingtalk'
              ? '单聊可不填 userId，机器人收到过消息后会自动使用最近一次的会话。'
              : '可不填 chat_id，机器人收到过消息后会自动使用最近一次的会话。'}
          </p>
          {suggestion ? (
            <div className="oc-notify-suggest">
              <span>最近收到的会话：</span>
              <code title={suggestion.id}>{suggestion.id}</code>
              {suggestion.title ? <span className="oc-notify-suggest-title">{suggestion.title}</span> : null}
              <button
                type="button"
                className="oc-btn-soft"
                onClick={() => {
                  update({ target: suggestion.id, ...(kind === 'dingtalk' ? { targetType: suggestion.type } : {}) })
                  toastOk(`${ROBOT_LABEL[kind]}接收目标已填入，记得点保存`)
                }}
              >
                填入
              </button>
            </div>
          ) : null}
          <div className="oc-mobile-actions">
            <button
              type="button"
              className="oc-btn-primary"
              disabled={!cfg || testing === kind}
              onClick={() => {
                void saveRobot(kind, draft)
                  .then(() => toastOk(`${ROBOT_LABEL[kind]}配置已保存，正在建立长连接`))
                  .catch((error: unknown) => toastFail(ipcErrorText(error)))
              }}
            >
              保存
            </button>
            <button
              type="button"
              className="oc-btn"
              disabled={!cfg || testing === kind}
              onClick={() => void testSend(kind, draft)}
            >
              {testing === kind ? '发送中…' : '测试发送'}
            </button>
          </div>
          {ch?.lastError ? <p className="oc-mobile-hint">最近一次发送失败：{ch.lastError}</p> : null}
          <details className="oc-notify-help">
            <summary>如何获取{ROBOT_LABEL[kind]}凭证与接收目标</summary>
            {kind === 'dingtalk' ? (
              <p className="oc-mobile-hint">
                1. 在钉钉开放平台创建「企业内部应用」，添加「机器人」能力并发布上线；
                2. 在「凭证与基础信息」复制 ClientID / ClientSecret 填到上面；
                3. 打开机器人消息接收方式为「Stream 模式」，无需配置公网地址；
                4. 把机器人拉进群并 @它 发一条消息，本页会出现「最近收到的会话」，点「填入」即可。
              </p>
            ) : (
              <p className="oc-mobile-hint">
                1. 在飞书开放平台创建「企业自建应用」，开启「机器人」能力；
                2. 事件订阅选择「使用长连接接收事件」，订阅「接收消息 im.message.receive_v1」；
                3. 申请并开通「im:message:send_as_bot」权限后发布应用；
                4. 把机器人拉进群并 @它 发一条消息，本页会出现「最近收到的会话」，点「填入」即可。
              </p>
            )}
          </details>
        </div>
      </section>
    )
  }

  return (
    <AppShell
      view="notify"
      onNav={onNav}
      title="通知"
      desc="主 CLI 任务开始与结束时推送到钉钉 / 飞书机器人；开启内网穿透时附带手机查看链接"
    >
      <div className="oc-mobile-page">
        <div className="oc-mobile-grid">
          <div className="oc-mobile-col">
            <section className="oc-mobile-card">
              <div className="oc-mobile-card-head">
                <span className="oc-icon-box"><NotifyIcon name="bell" /></span>
                <div className="oc-card-head-main">
                  <h3>系统通知</h3>
                  <div className="sub">Windows 桌面提醒，不依赖机器人</div>
                </div>
              </div>
              <div className="oc-mobile-card-body">
                <div className="oc-mobile-switch-row">
                  <div className="k">
                    CLI 停止输出提醒
                    <small>某个 CLI 静默超过 30 秒时弹系统通知，点击回到对应会话</small>
                  </div>
                  <NotifySwitch
                    checked={cfg?.notifications.cliIdle !== false}
                    title="CLI 停止输出提醒"
                    onChange={(checked) => void patchNotifications({ cliIdle: checked })}
                  />
                </div>
              </div>
            </section>

            <section className="oc-mobile-card">
              <div className="oc-mobile-card-head">
                <span className="oc-icon-box"><NotifyIcon name="send" /></span>
                <div className="oc-card-head-main">
                  <h3>任务推送</h3>
                  <div className="sub">只推主 CLI 会话，每一轮各发一条</div>
                </div>
              </div>
              <div className="oc-mobile-card-body">
                <div className="oc-mobile-switch-row">
                  <div className="k">
                    任务开始
                    <small>收到你的提问、CLI 开始干活时推送</small>
                  </div>
                  <NotifySwitch
                    checked={cfg?.notifications.taskStart !== false}
                    title="任务开始推送"
                    onChange={(checked) => void patchNotifications({ taskStart: checked })}
                  />
                </div>
                <div className="oc-mobile-switch-row">
                  <div className="k">
                    任务结束
                    <small>CLI 回复完成时推送，附带本轮耗时</small>
                  </div>
                  <NotifySwitch
                    checked={cfg?.notifications.taskEnd !== false}
                    title="任务结束推送"
                    onChange={(checked) => void patchNotifications({ taskEnd: checked })}
                  />
                </div>
                <p className="oc-mobile-hint">
                  推送需要 CLI 支持任务上报（UserPromptSubmit / Stop 两个 hook），应用已为内置 CLI 托管好。
                  手机链接只在「手机端 · 内网穿透」运行中附带公网地址，未开启时不推送地址。
                </p>
              </div>
            </section>

            {robotCard('dingtalk', ding, (patch) => setDing((old) => ({ ...old, ...patch })))}
          </div>

          <div className="oc-mobile-col">
            {robotCard('feishu', feishu, (patch) => setFeishu((old) => ({ ...old, ...patch })))}
            <section className="oc-mobile-card">
              <div className="oc-mobile-card-head">
                <span className="oc-icon-box"><NotifyIcon name="robot" /></span>
                <div className="oc-card-head-main">
                  <h3>推送内容</h3>
                  <div className="sub">开始 / 结束各一条，格式固定</div>
                </div>
              </div>
              <div className="oc-mobile-card-body">
                <pre className="oc-notify-sample">{`【MyClis】任务开始 · 会话标题
CLI：档案名（模型）
目录：项目目录名
时间：14:23:08
耗时：3 分 20 秒（仅结束）
手机查看：https://xxx.trycloudflare.com/?token=…`}</pre>
                <p className="oc-mobile-hint">
                  两家都没有配置时不会发送；长连接断开或凭证错误会显示在对应卡片的状态标签上。
                </p>
              </div>
            </section>
          </div>
        </div>
      </div>
    </AppShell>
  )
}
