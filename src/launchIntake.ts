import { useCallback, useRef, useState } from 'react'
import type { ClipboardEvent as ReactClipboardEvent, DragEvent as ReactDragEvent } from 'react'
import { toast, toastFail } from './components/ToastHost'

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i,
    ''
  )
}

export interface LaunchFileIntake {
  dragging: boolean
  onPaste: (event: ReactClipboardEvent<HTMLElement>) => void
  onDragOver: (event: ReactDragEvent<HTMLElement>) => void
  onDragLeave: (event: ReactDragEvent<HTMLElement>) => void
  onDrop: (event: ReactDragEvent<HTMLElement>) => void
}

/**
 * 启动输入框的文件入口：粘贴或拖入的图片/文件交给调用方处理
 * （启动页会把它们连当前文字一起存成一条文本便签）。
 *
 * 纯文本一律放回浏览器原生粘贴（保留撤销栈与输入法行为）；图片与资源管理器复制的
 * 文件走主进程读剪贴板 —— CF_HDROP 在渲染层拿不到，和便签的粘贴口径保持一致。
 */
export function useLaunchFileIntake(
  addPaths: (paths: string[]) => void,
  onText?: (text: string) => void
): LaunchFileIntake {
  const [dragging, setDragging] = useState(false)
  const addRef = useRef(addPaths)
  addRef.current = addPaths
  const textRef = useRef(onText)
  textRef.current = onText

  const pullClipboard = useCallback((): void => {
    void window.clichilds
      .notesPaste()
      .then((payload) => {
        if (payload.kind === 'files') addRef.current(payload.paths)
        else if (payload.kind === 'image') addRef.current([payload.path])
        else if (payload.kind === 'text' && textRef.current) {
          if (!document.execCommand('insertText', false, payload.text)) textRef.current(payload.text)
        } else if (payload.kind === 'empty') toast('剪贴板里没有可加入的图片或文件')
      })
      .catch((error: unknown) => toastFail(errorText(error)))
  }, [])

  const onPaste = useCallback(
    (event: ReactClipboardEvent<HTMLElement>) => {
      const data = event.clipboardData
      const items = data ? Array.from(data.items) : []
      const types = data ? Array.from(data.types) : []
      // 文件表示优先：资源管理器复制的文件常同时带文本表示，先按文件路径处理才不会退化成粘贴文件名
      const hasFile = types.includes('Files') || items.some((item) => item.kind === 'file')
      if (!hasFile) {
        // 纯文本交给浏览器原生粘贴，保留撤销栈与输入法行为；其它自定义格式也不接管
        if (data?.getData('text/plain').trim()) return
        if (items.length > 0) return
      }
      const paths: string[] = []
      for (const file of Array.from(data?.files ?? [])) {
        const path = window.clichilds.getPathForFile(file)
        if (path) paths.push(path)
      }
      if (paths.length > 0) {
        event.preventDefault()
        addRef.current(paths)
        return
      }
      // 有文件表示但拿不到本地路径（网页图片），或 DOM 里什么都没有（CF_HDROP）：问主进程
      event.preventDefault()
      pullClipboard()
    },
    [pullClipboard]
  )

  const onDragOver = useCallback((event: ReactDragEvent<HTMLElement>) => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    setDragging(true)
  }, [])

  const onDragLeave = useCallback((event: ReactDragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragging(false)
  }, [])

  const onDrop = useCallback((event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault()
    setDragging(false)
    const paths: string[] = []
    let foreign = 0
    for (const file of Array.from(event.dataTransfer?.files ?? [])) {
      const path = window.clichilds.getPathForFile(file)
      if (path) paths.push(path)
      else foreign += 1
    }
    if (foreign > 0) toast(`${foreign} 个不是本地文件，已跳过`)
    if (paths.length > 0) addRef.current(paths)
  }, [])

  return { dragging, onPaste, onDragOver, onDragLeave, onDrop }
}
