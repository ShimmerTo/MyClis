/** 电脑操控动作类型 */
export type ComputerActionType =
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'move'
  | 'drag'
  | 'type'
  | 'press'
  | 'scroll'
  | 'focus'

/** 鼠标动作参数 */
export interface ComputerActionParams {
  /** 目标横坐标（像素） */
  x?: number
  /** 目标纵坐标（像素） */
  y?: number
  /** 拖拽起始点横坐标 */
  startX?: number
  /** 拖拽起始点纵坐标 */
  startY?: number
  /** 鼠标按键：left, right, middle */
  button?: 'left' | 'right' | 'middle'
  /** 滚轮滚动量（正数向上，负数向下） */
  scrollDelta?: number
  /** 要输入的文本内容（长文本或中文走剪贴板注入） */
  text?: string
  /** 按键名称（如 Enter, Escape, Tab, Backspace 等） */
  key?: string
  /** 组合键修饰符（如 Control, Shift, Alt, Meta） */
  modifiers?: ('Control' | 'Shift' | 'Alt' | 'Meta' | 'Win')[]
  /** 目标窗口标题关键字或进程名（用于窗口置顶） */
  windowTitle?: string
}

/** 动作执行请求 */
export interface ComputerActionRequest {
  /** 动作类型 */
  action: ComputerActionType
  /** AI 自主上报的动作意图或描述（展示在屏幕底部悬浮条） */
  description?: string
  /** 动作参数 */
  params?: ComputerActionParams
}

/** AI 状态进度上报请求 */
export interface ComputerStatusReport {
  /** 状态描述或阶段内容（如 "正在分析界面" 或 "done"） */
  status: string
  /** 任务会话 ID（可选） */
  sessionId?: string
  /** 补充详情（可选） */
  detail?: string
}

/** 动作执行结果 */
export interface ComputerActionResult {
  /** 是否成功 */
  ok: boolean
  /** 动作描述信息 */
  message: string
  /** 附带数据 */
  details?: Record<string, unknown>
}

/** 截屏请求参数 */
export interface ComputerScreenshotOptions {
  /** 指定显示器 ID（可选） */
  displayId?: string
  /** 当前任务会话 ID（用于保存至会话 results 目录） */
  sessionId?: string
  /** 当前工作目录绝对路径 */
  workDir?: string
}

/** 截屏结果 */
export interface ComputerScreenshotResult {
  /** 是否成功 */
  ok: boolean
  /** 图片落盘绝对路径 */
  path: string
  /** 图片相对路径（相对于工作目录） */
  relativePath?: string
  /** 图像宽度（像素） */
  width: number
  /** 图像高度（像素） */
  height: number
  /** 显示器逻辑尺寸与 DPI 缩放比 */
  scaleFactor: number
  /** 逻辑宽度 */
  logicalWidth: number
  /** 逻辑高度 */
  logicalHeight: number
}

/** 窗口基础信息 */
export interface ComputerWindowInfo {
  /** 窗口句柄字符串 */
  handle: string
  /** 窗口标题 */
  title: string
  /** 所属进程 ID */
  processId: number
  /** 进程名 */
  processName: string
}
