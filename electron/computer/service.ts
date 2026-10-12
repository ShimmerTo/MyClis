import { screen } from 'electron'
import { loadConfig } from '../config/store'
import { captureScreen } from './screenshot'
import {
  focusWindow,
  listWindows,
  mouseClick,
  mouseDrag,
  mouseMove,
  mouseScroll,
  pressKey,
  typeText
} from './winInput'
import { hideHud, showHudAction } from './hud'
import type {
  ComputerActionParams,
  ComputerActionRequest,
  ComputerActionResult,
  ComputerActionType,
  ComputerScreenshotOptions,
  ComputerScreenshotResult,
  ComputerStatusReport,
  ComputerWindowInfo
} from './types'

/** 自动将原子动作参数格式化为用户可读的执行提示文本 */
function formatActionDescription(
  action: ComputerActionType,
  params: ComputerActionParams = {}
): string {
  switch (action) {
    case 'click':
      return params.x !== undefined && params.y !== undefined
        ? `点击坐标 (${params.x}, ${params.y})`
        : '鼠标点击'
    case 'double_click':
      return params.x !== undefined && params.y !== undefined
        ? `双击坐标 (${params.x}, ${params.y})`
        : '鼠标双击'
    case 'right_click':
      return params.x !== undefined && params.y !== undefined
        ? `右键点击 (${params.x}, ${params.y})`
        : '鼠标右键'
    case 'move':
      return `移动光标至 (${params.x ?? 0}, ${params.y ?? 0})`
    case 'drag':
      return `拖拽至 (${params.x ?? 0}, ${params.y ?? 0})`
    case 'scroll':
      return `滚轮滚动 (${params.scrollDelta ?? 0})`
    case 'type': {
      const preview = params.text ? params.text.slice(0, 16) : ''
      return `输入文本: "${preview}${params.text && params.text.length > 16 ? '...' : ''}"`
    }
    case 'press': {
      const mod = params.modifiers && params.modifiers.length > 0 ? `${params.modifiers.join('+')}+` : ''
      return `快捷键: ${mod}${params.key ?? ''}`
    }
    case 'focus':
      return `激活窗口: ${params.windowTitle ?? ''}`
    default:
      return `执行动作: ${String(action)}`
  }
}

/** 记录当前是否处于急停熔断状态 */
let emergencyTripped = false

/** 延时等待函数 */
function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 检查鼠标角点物理急停条件 */
function checkFailSafeCorner(): boolean {
  try {
    const pt = screen.getCursorScreenPoint()
    // 鼠标位于屏幕极左上角 (0~5, 0~5) 判定为用户物理甩动急停
    if (pt.x <= 5 && pt.y <= 5) {
      emergencyTripped = true
      return true
    }
  } catch {
    // 获取失败时不阻断
  }
  return false
}

/**
 * 执行屏幕截图
 */
export async function takeScreenshot(
  options: ComputerScreenshotOptions = {}
): Promise<ComputerScreenshotResult> {
  const cfg = loadConfig().computer
  if (!cfg.enabled) {
    throw new Error('AI 电脑控制功能未启用，请在主菜单「AI电脑控制」中开启')
  }

  return captureScreen(options)
}

/**
 * 执行电脑操控动作
 */
export async function executeAction(
  request: ComputerActionRequest
): Promise<ComputerActionResult> {
  const cfg = loadConfig().computer
  if (!cfg.enabled) {
    throw new Error('AI 电脑控制功能未启用，请在主菜单「AI电脑控制」中开启')
  }

  // 急停熔断拦截
  if (emergencyTripped) {
    throw new Error('已触发急停保护 (Fail-Safe)，所有操作已被强行中止。如需恢复请在控制面板重置')
  }

  // 鼠标角点物理熔断检测
  if (cfg.failSafeCorner && checkFailSafeCorner()) {
    throw new Error('检测到鼠标甩至屏幕左上角 (0, 0)，已触发 Fail-Safe 紧急熔断，强行终止操作！')
  }

  const { action, params = {} } = request

  // 屏幕中间底部悬浮提示：优先显示 AI 上报的意图描述，否则显示格式化动作
  const desc = request.description?.trim() || formatActionDescription(action, params)
  showHudAction(desc, triggerEmergencyTrip)

  // 窗口自动前台激活
  if (cfg.autoForegroundWindow && params.windowTitle) {
    await focusWindow(params.windowTitle).catch(() => false)
    await sleep(40)
  }

  switch (action) {
    case 'move': {
      if (params.x === undefined || params.y === undefined) {
        throw new Error('move 动作缺少 x 或 y 坐标参数')
      }
      await mouseMove(params.x, params.y)
      break
    }
    case 'click': {
      await mouseClick(params.x, params.y, params.button ?? 'left', false)
      break
    }
    case 'double_click': {
      await mouseClick(params.x, params.y, params.button ?? 'left', true)
      break
    }
    case 'right_click': {
      await mouseClick(params.x, params.y, 'right', false)
      break
    }
    case 'drag': {
      if (
        params.startX === undefined ||
        params.startY === undefined ||
        params.x === undefined ||
        params.y === undefined
      ) {
        throw new Error('drag 拖拽动作需要 startX, startY 以及目标 x, y 参数')
      }
      await mouseDrag(params.startX, params.startY, params.x, params.y)
      break
    }
    case 'scroll': {
      if (params.scrollDelta === undefined) {
        throw new Error('scroll 动作缺少 scrollDelta 滚动幅度参数')
      }
      await mouseScroll(params.scrollDelta)
      break
    }
    case 'type': {
      if (typeof params.text !== 'string') {
        throw new Error('type 动作缺少 text 文本参数')
      }
      await typeText(params.text, cfg.useClipboardForText)
      break
    }
    case 'press': {
      if (!params.key) {
        throw new Error('press 动作缺少 key 按键参数')
      }
      await pressKey(params.key, params.modifiers)
      break
    }
    case 'focus': {
      if (!params.windowTitle) {
        throw new Error('focus 动作缺少 windowTitle 窗口标题或进程名参数')
      }
      const ok = await focusWindow(params.windowTitle)
      if (!ok) {
        return { ok: false, message: `未找到标题或进程匹配「${params.windowTitle}」的可见窗口` }
      }
      break
    }
    default:
      throw new Error(`不支持的动作类型: ${String(action)}`)
  }

  // 动作安全延时（让 Windows 界面留出渲染响应时间）
  if (cfg.actionDelayMs > 0) {
    await sleep(cfg.actionDelayMs)
  }

  return { ok: true, message: `动作 ${action} 执行成功` }
}

/**
 * 枚举桌面可见窗口列表
 */
export async function getWindowsList(): Promise<ComputerWindowInfo[]> {
  const cfg = loadConfig().computer
  if (!cfg.enabled) {
    throw new Error('AI 电脑控制功能未启用，请在主菜单「AI电脑控制」中开启')
  }
  return listWindows()
}

/**
 * 重置急停熔断状态
 */
export function resetEmergencyTrip(): void {
  emergencyTripped = false
}

/**
 * 触发急停熔断（被悬浮条停止按钮或外部调用）
 */
export function triggerEmergencyTrip(): void {
  emergencyTripped = true
}

/**
 * 查询当前是否处于急停状态
 */
export function isEmergencyTripped(): boolean {
  return emergencyTripped
}

/**
 * AI 上报阶段进度或状态意图
 */
export async function reportStatus(report: ComputerStatusReport): Promise<void> {
  const cfg = loadConfig().computer
  if (!cfg.enabled) {
    throw new Error('AI 电脑控制功能未启用，请在主菜单「AI电脑控制」中开启')
  }

  const text = (report.status || '').trim()
  if (!text || text.toLowerCase() === 'done' || text.toLowerCase() === 'idle') {
    hideHud()
    return
  }

  showHudAction(text, triggerEmergencyTrip)
}

