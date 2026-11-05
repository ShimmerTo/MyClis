import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'

/**
 * 下拉箭头图标（常显小三角，对齐 ModelCombo）
 */
function CaretIcon(): JSX.Element {
  return (
    <svg
      className="model-combo-caret-icon"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  )
}

/**
 * 选中项勾选图标（对齐 ModelCombo）
 */
function CheckIcon(): JSX.Element {
  return (
    <svg
      className="model-combo-check-icon"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5l3 3 6-6" />
    </svg>
  )
}

/**
 * 单个下拉选项定义
 */
export interface SelectComboOption {
  /** 选项值 */
  value: string
  /** 选项展示文本 */
  label: string
  /** 是否禁用 */
  disabled?: boolean
}

/**
 * 自绘下拉选择组件属性
 */
export interface SelectComboProps {
  /** 当前选中的值 */
  value: string
  /** 候选选项列表 */
  options: SelectComboOption[]
  /** 改变选项的回调 */
  onChange: (value: string) => void
  /** 占位符提示文案（当未匹配或空值时展示） */
  placeholder?: string
  /** 悬停提示文字 */
  title?: string
  /** 是否禁用 */
  disabled?: boolean
  /** 额外样式类名 */
  className?: string
  /** 无障碍 aria-label */
  ariaLabel?: string
  /** DOM id（供 label htmlFor 关联） */
  id?: string
  /** 样式变体：default（默认 30px）、compact（紧凑 26px，对齐 flow-select-sm）、bare（便签状态纯净无边框 22px） */
  variant?: 'default' | 'compact' | 'bare'
  /** 行内样式 */
  style?: CSSProperties
  /** 无障碍忙碌状态 */
  ariaBusy?: boolean
  /** 键盘导航 tab 顺序 */
  tabIndex?: number
}

/**
 * 通用自绘下拉选择组件（SelectCombo）：
 * 视觉与交互完全对齐 ModelCombo（Portal 候选面板、常显展开箭头、↑↓/Enter/Esc 导航、空间不足向上翻转、外点安全关闭）；
 * 支持 default / compact / bare 三种变体，无缝替换全站原生下拉选择框。
 */
export function SelectCombo({
  value,
  options,
  onChange,
  placeholder,
  title,
  disabled = false,
  className,
  ariaLabel,
  id,
  variant = 'default',
  style,
  ariaBusy,
  tabIndex
}: SelectComboProps): JSX.Element {
  const [open, setOpen] = useState(false)
  const [activeValue, setActiveValue] = useState<string | null>(null)
  const [panelPos, setPanelPos] = useState<{
    top?: number
    bottom?: number
    left: number
    minWidth: number
  } | null>(null)

  const buttonRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)

  const autoId = useId()
  const listboxId = `select-combo-listbox-${id ?? autoId}`

  /** 当前匹配的选项 */
  const selectedOption = useMemo(() => {
    return options.find((opt) => opt.value === value)
  }, [options, value])

  /** 触发按钮展示的文本 */
  const displayLabel = useMemo(() => {
    if (selectedOption) {
      return selectedOption.label
    }
    if (value !== '') {
      return value
    }
    return placeholder ?? ''
  }, [selectedOption, value, placeholder])

  const isPlaceholder = !selectedOption && (!value || value === '')

  /** 计算悬浮面板在视口中的绝对定位与向上翻转 */
  const updatePosition = useCallback(() => {
    if (!buttonRef.current) return
    const rect = buttonRef.current.getBoundingClientRect()
    const spaceBelow = window.innerHeight - rect.bottom
    const spaceAbove = rect.top
    const estimatedPanelHeight = 240
    const flipUp = spaceBelow < estimatedPanelHeight && spaceAbove > spaceBelow

    const minWidth = Math.max(rect.width, variant === 'bare' ? 110 : 140)
    let left = rect.left
    if (left + minWidth > window.innerWidth - 8) {
      left = Math.max(8, window.innerWidth - 8 - minWidth)
    }

    if (flipUp) {
      setPanelPos({
        bottom: window.innerHeight - rect.top + 4,
        left,
        minWidth
      })
    } else {
      setPanelPos({
        top: rect.bottom + 4,
        left,
        minWidth
      })
    }
  }, [variant])

  /**
   * 打开时更新定位并同步高亮项。
   * 只在开合变化时执行：options / value 多为调用方内联新数组，若列入依赖，
   * 父组件任意重渲染都会把键盘高亮重置回当前值，导致 ↑↓ 选择被不断打断。
   */
  useEffect(() => {
    if (open) {
      updatePosition()
      const currentMatch = options.find((o) => o.value === value && !o.disabled)
      const firstEnabled = options.find((o) => !o.disabled)
      setActiveValue(currentMatch ? currentMatch.value : (firstEnabled?.value ?? null))
    }
  }, [open, updatePosition])

  /** 键盘上下移动高亮项时自动滚动到可视区域 */
  useEffect(() => {
    if (open && activeValue !== null && listRef.current) {
      const activeIdx = options.findIndex((opt) => opt.value === activeValue)
      if (activeIdx >= 0) {
        const itemEl = listRef.current.children[activeIdx] as HTMLElement | undefined
        itemEl?.scrollIntoView({ block: 'nearest' })
      }
    }
  }, [open, activeValue, options])

  /** 外部点击、滚动与视口尺寸变化监听（严格排除触发按钮与候选面板自身） */
  useEffect(() => {
    if (!open) return

    const handleMouseDown = (e: MouseEvent): void => {
      const target = e.target as Node | null
      if (!target) return
      if (buttonRef.current?.contains(target)) return
      if (panelRef.current?.contains(target)) return
      setOpen(false)
    }

    const handleScroll = (e: Event): void => {
      if (panelRef.current?.contains(e.target as Node)) return
      setOpen(false)
    }

    const handleResize = (): void => {
      setOpen(false)
    }

    window.addEventListener('mousedown', handleMouseDown)
    window.addEventListener('scroll', handleScroll, true)
    window.addEventListener('resize', handleResize)

    return () => {
      window.removeEventListener('mousedown', handleMouseDown)
      window.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('resize', handleResize)
    }
  }, [open])

  /** 选取某个选项 */
  const handleSelect = (nextVal: string): void => {
    setOpen(false)
    onChange(nextVal)
    buttonRef.current?.focus()
  }

  /** 点击触发按钮切换展开折叠 */
  const handleToggle = (): void => {
    if (disabled) return
    setOpen((prev) => !prev)
  }

  /** 键盘交互 */
  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return

    if (e.key === 'Escape') {
      if (open) {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
      }
      return
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      const enabledOptions = options.filter((o) => !o.disabled)
      if (enabledOptions.length === 0) return

      const currIdx = enabledOptions.findIndex((o) => o.value === activeValue)
      let nextIdx = 0
      if (e.key === 'ArrowDown') {
        nextIdx = currIdx < enabledOptions.length - 1 ? currIdx + 1 : 0
      } else {
        nextIdx = currIdx > 0 ? currIdx - 1 : enabledOptions.length - 1
      }
      setActiveValue(enabledOptions[nextIdx].value)
      return
    }

    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      if (!open) {
        // 对齐原生 select：空格也能展开，而不是什么都不发生
        setOpen(true)
        return
      }
      e.stopPropagation()
      const targetOption = options.find((o) => o.value === activeValue && !o.disabled)
      if (targetOption) {
        handleSelect(targetOption.value)
      } else {
        setOpen(false)
      }
    }
  }

  const panel =
    open && panelPos
      ? createPortal(
          <div
            ref={panelRef}
            id={listboxId}
            className="model-combo-panel select-combo-panel"
            style={{
              left: panelPos.left,
              top: panelPos.top,
              bottom: panelPos.bottom,
              minWidth: panelPos.minWidth
            }}
            role="listbox"
            aria-label={ariaLabel || placeholder || '选项列表'}
          >
            <ul ref={listRef} className="model-combo-list select-combo-list">
              {options.length > 0 ? (
                options.map((opt) => {
                  const isSelected = opt.value === value
                  const isActive = opt.value === activeValue
                  return (
                    <li
                      key={opt.value}
                      role="option"
                      aria-selected={isSelected}
                      aria-disabled={opt.disabled}
                      className={`model-combo-item ${isActive ? 'is-active' : ''} ${isSelected ? 'is-selected' : ''} ${opt.disabled ? 'is-disabled' : ''}`}
                      style={opt.disabled ? { opacity: 0.5, cursor: 'not-allowed' } : undefined}
                      onClick={(e) => {
                        e.stopPropagation()
                        if (opt.disabled) return
                        handleSelect(opt.value)
                      }}
                      onMouseEnter={() => {
                        if (!opt.disabled) setActiveValue(opt.value)
                      }}
                    >
                      <span className="model-combo-item-text" title={opt.label}>
                        {opt.label}
                      </span>
                      {isSelected && (
                        <span className="model-combo-item-check">
                          <CheckIcon />
                        </span>
                      )}
                    </li>
                  )
                })
              ) : (
                <div className="model-combo-empty">{placeholder || '暂无可用选项'}</div>
              )}
            </ul>
          </div>,
          document.body
        )
      : null

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        id={id}
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        aria-busy={ariaBusy}
        disabled={disabled}
        tabIndex={tabIndex}
        title={title}
        className={`model-combo select-combo select-combo-${variant} ${open ? 'is-open' : ''} ${disabled ? 'is-disabled' : ''} ${className ?? ''}`}
        style={style}
        onClick={handleToggle}
        onKeyDown={handleKeyDown}
      >
        <span className={`select-combo-text ${isPlaceholder ? 'is-placeholder' : ''}`}>
          {displayLabel}
        </span>
        <span className="model-combo-caret select-combo-caret" aria-hidden="true">
          <CaretIcon />
        </span>
      </button>
      {panel}
    </>
  )
}
