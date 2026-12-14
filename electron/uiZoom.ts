import type { BrowserWindow } from 'electron'
import { loadConfig } from './config/store'
import { normalizeUiZoom } from './config/schema'

/**
 * 记录挂过统一缩放的窗口。
 * 划词浮窗与电脑操控 HUD 用 data: URL，且按固定像素定位，放大后尺寸与坐标会偏，不登记。
 */
const zoomWindows = new Set<BrowserWindow>()

/** 当前缩放倍数：配置里存百分比，100 即原始大小；与配置归一化共用同一套夹取口径 */
function currentZoomFactor(): number {
  return normalizeUiZoom(loadConfig().ui.zoom) / 100
}

/**
 * 给应用自己的 UI 窗口挂上统一缩放（取值来自设置页「界面缩放」）。
 * 缩放按 origin 记录：同源的其它应用窗口会自动继承；导航到应用页面后缩放会按 origin 重新取值，
 * 所以 dom-ready 尽早补上，finish-load 再兜一次，同值不会重排。
 */
export function applyUiZoom(win: BrowserWindow): void {
  zoomWindows.add(win)
  win.on('closed', () => zoomWindows.delete(win))
  const contents = win.webContents
  const zoom = (): void => {
    if (!contents.isDestroyed()) contents.setZoomFactor(currentZoomFactor())
  }
  zoom()
  contents.on('dom-ready', zoom)
  contents.on('did-finish-load', zoom)
}

/** 设置里改了缩放后立即对已挂缩放的窗口生效，不必重开窗口 */
export function refreshUiZoom(): void {
  const factor = currentZoomFactor()
  for (const win of zoomWindows) {
    if (win.isDestroyed()) {
      zoomWindows.delete(win)
      continue
    }
    // 窗口销毁瞬间 webContents 可能先不可用：跳过即可，不能让保存流程因刷新失败报错
    if (!win.webContents.isDestroyed()) win.webContents.setZoomFactor(factor)
  }
}
