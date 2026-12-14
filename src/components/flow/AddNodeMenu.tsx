import { useEffect, useRef } from 'react'
import type { FlowNodeKind } from '@shared/types'

const OPTIONS: { kind: FlowNodeKind; label: string; hint: string }[] = [
  { kind: 'cli', label: 'CLI 执行', hint: '拉起一个或多个子 CLI 执行步骤' },
  { kind: 'judge', label: '判断', hint: '按提示词判定产物，通过 / 不通过两个出口' },
  { kind: 'confirm', label: '用户确认', hint: '暂停流程，等待你确认或跳过' },
  { kind: 'summary', label: '总结', hint: '让主 CLI 汇总产出并归档' }
]

interface AddNodeMenuProps {
  /** 画布内的绝对定位坐标；不传则由外层容器（工具栏按钮）用 CSS 定位 */
  pos?: { x: number; y: number }
  /** 触发按钮的选择器：点它不算「菜单外」，否则 mousedown 先关、click 再开，按钮永远关不掉 */
  ignoreSelector?: string
  onPick: (kind: FlowNodeKind) => void
  onClose: () => void
}

/** 添加节点类型弹层：工具栏加号与节点输出端口共用同一份选项 */
export function AddNodeMenu({ pos, ignoreSelector, onPick, onClose }: AddNodeMenuProps): JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Element | null
      if (menuRef.current?.contains(target as Node)) return
      if (ignoreSelector && target?.closest?.(ignoreSelector)) return
      onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return (
    <div
      ref={menuRef}
      className="flow-add-menu"
      style={pos ? { left: pos.x, top: pos.y } : undefined}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="flow-add-menu-head">添加节点</div>
      {OPTIONS.map((option) => (
        <button
          key={option.kind}
          type="button"
          className="flow-add-menu-item"
          onClick={() => onPick(option.kind)}
        >
          <span className="flow-add-menu-label">{option.label}</span>
          <span className="flow-add-menu-hint">{option.hint}</span>
        </button>
      ))}
    </div>
  )
}
