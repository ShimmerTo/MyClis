import type { NotifyConnState, NotifyRobotKind } from './types'

/** 机器人渠道清单：主进程派发与通知页展示共用，新增渠道只改这里 */
export const NOTIFY_KINDS: readonly NotifyRobotKind[] = ['dingtalk', 'feishu']

/** 渠道展示名：通知正文、错误提示与通知页标题共用 */
export const ROBOT_LABEL: Record<NotifyRobotKind, string> = {
  dingtalk: '钉钉',
  feishu: '飞书'
}

/** 长连接状态文案：主进程错误提示与通知页状态标签共用，避免前后端各写一份 */
export function notifyStateText(state: NotifyConnState): string {
  switch (state) {
    case 'connected':
      return '已连接'
    case 'connecting':
      return '连接中'
    case 'reconnecting':
      return '重连中'
    case 'failed':
      return '连接失败'
    case 'unconfigured':
      return '未配置'
    default:
      return '未启用'
  }
}
