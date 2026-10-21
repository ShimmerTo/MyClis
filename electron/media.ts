import { readFileSync } from 'fs'
import { extname } from 'path'

/**
 * 图片相关的公共判定：输出面板（产物预览）与变更面板（改动预览）都要用同一套，
 * 否则同一个 .gif 在一个面板里能看、另一个面板里说「不支持」。
 */
export const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

/** 图片预览上限：超过就只给路径与大小，不把整份 base64 塞进 IPC */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/**
 * 输出区能内联播放的视频容器：只列 Chromium 自带解码器能解的那些。
 * 别把 .avi / .rmvb / .flv 之类的列进来 —— 它们会被当成可播放却放不出画面。
 */
export const VIDEOS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.ogv', '.mkv'])

export function isImagePath(file: string): boolean {
  return IMAGES.has(extname(file).toLowerCase())
}

/** 视频的 Content-Type：容器决定，编码不对由播放器自己报错 */
export function videoMime(file: string): string {
  const ext = extname(file).toLowerCase()
  if (ext === '.webm') return 'video/webm'
  if (ext === '.ogv') return 'video/ogg'
  if (ext === '.mkv') return 'video/x-matroska'
  if (ext === '.mov') return 'video/quicktime'
  return 'video/mp4'
}

/** 图片的 Content-Type：资源管理器异步读图，与下面的 data URL 共用同一套判定 */
export function imageMime(file: string): string {
  const ext = extname(file).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.gif') return 'image/gif'
  return 'image/jpeg'
}

/** 读成 data URL：渲染层不碰 file://，图片一律由主进程给字节 */
export function toDataUrl(file: string): string {
  return `data:${imageMime(file)};base64,${readFileSync(file).toString('base64')}`
}
