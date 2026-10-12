import { desktopCapturer, screen } from 'electron'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { ComputerScreenshotOptions, ComputerScreenshotResult } from './types'

/**
 * 获取屏幕截图并落盘为 PNG 图像文件
 * 优先落盘至当前会话目录下的 results 文件夹中，供大模型直接读取或展示
 */
export async function captureScreen(
  options: ComputerScreenshotOptions = {}
): Promise<ComputerScreenshotResult> {
  const displays = screen.getAllDisplays()
  const primaryDisplay = screen.getPrimaryDisplay()

  // 匹配目标显示器或默认主显示器
  const targetDisplay = (options.displayId
    ? displays.find((d) => String(d.id) === options.displayId)
    : undefined) ?? primaryDisplay

  const scaleFactor = targetDisplay.scaleFactor || 1
  const logicalWidth = targetDisplay.bounds.width
  const logicalHeight = targetDisplay.bounds.height
  const physicalWidth = Math.round(logicalWidth * scaleFactor)
  const physicalHeight = Math.round(logicalHeight * scaleFactor)

  // 通过 Electron desktopCapturer 截取高清屏幕
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: {
      width: physicalWidth,
      height: physicalHeight
    }
  })

  if (!sources || sources.length === 0) {
    throw new Error('未能捕获到系统显示器画面')
  }

  // 找到对应的屏幕源，如未明确指定则默认取主屏幕（通常 index 为 0）
  const source = sources[0]
  const imageBuffer = source.thumbnail.toPNG()

  // 确定保存目录
  let saveDir = ''
  if (options.workDir && options.sessionId) {
    saveDir = join(options.workDir, '.clichilds', options.sessionId, 'results')
  } else if (options.workDir) {
    saveDir = join(options.workDir, '.clichilds', 'results')
  } else {
    saveDir = join(tmpdir(), 'myclis-screenshots')
  }

  mkdirSync(saveDir, { recursive: true })

  const filename = `screen_${Date.now()}.png`
  const filePath = join(saveDir, filename)

  writeFileSync(filePath, imageBuffer)

  // 计算相对于工作目录的友好路径
  let relativePath: string | undefined
  if (options.workDir && filePath.startsWith(options.workDir)) {
    relativePath = filePath.slice(options.workDir.length).replace(/^[/\\]+/, '')
  }

  return {
    ok: true,
    path: filePath,
    relativePath,
    width: physicalWidth,
    height: physicalHeight,
    scaleFactor,
    logicalWidth,
    logicalHeight
  }
}
