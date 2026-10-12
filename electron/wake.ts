import { powerSaveBlocker } from 'electron'

/**
 * 有 CLI 会话在跑时不让系统睡：一轮任务动辄几十分钟，中途睡眠会把 pty 和 CLI 一起挂起，
 * 回来时会话已经废了。只阻止系统睡眠，不强制亮屏——无人值守时没必要一直点着显示器。
 */
let blocker: number | undefined

export function setAwake(awake: boolean): void {
  if (awake) {
    if (blocker === undefined || !powerSaveBlocker.isStarted(blocker)) {
      blocker = powerSaveBlocker.start('prevent-app-suspension')
    }
    return
  }
  releaseWake()
}

/** 退出应用必须走一次：blocker 不释放，系统会一直不睡 */
export function releaseWake(): void {
  if (blocker === undefined) return
  if (powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker)
  blocker = undefined
}
