import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, KeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'

/**
 * 下拉箭头图标（常显小三角）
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
 * 选中项勾选图标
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
 * CLI 模型下拉组合框属性
 */
export interface ModelComboProps {
  /** 当前选中的或手输的模型名称 */
  value: string
  /** 候选模型列表（来自对应 CLI 的可用模型列表） */
  options: string[]
  /** 占位符提示文案 */
  placeholder?: string
  /** 悬停提示文字 */
  title?: string
  /** 禁用状态 */
  disabled?: boolean
  /** 值改变回调 */
  onChange: (value: string) => void
  /** 候选值到展示名的映射；不传则直接展示候选值本身 */
  optionLabels?: Record<string, string>
  /** 候选面板底部提示文案（默认「留空 = CLI 默认模型」） */
  footerHint?: string
  /** 候选面板无障碍名称（默认「模型候选列表」） */
  listLabel?: string
  /** 无候选或过滤无匹配时的空态文案（默认模型场景文案） */
  emptyHint?: string
  /** 输入框失焦回调；点候选面板与箭头按钮造成的失焦不会触发（那属于「点自己人」） */
  onBlur?: () => void
  /** 回车回调：无论候选面板是否展开都会触发；回车采纳高亮候选时改走 onSelect */
  onEnter?: () => void
  /** 从候选面板选中某项（含回车采纳高亮项）时触发，用于「选中即落盘」的场景 */
  onSelect?: (value: string) => void
}

/**
 * CLI 模型下拉组合框组件：
 * 支持手输任意模型 ID，右侧有常显展开箭头按钮；
 * 候选面板自绘并通过 Portal 贴齐输入框，支持键盘导航、不区分大小写模糊过滤、空间不足时向上翻转。
 */
export function ModelCombo(props: ModelComboProps): JSX.Element {
  const { value, options, placeholder, title, disabled, onChange, optionLabels, footerHint, listLabel, emptyHint, onBlur, onEnter, onSelect } = props

  const [open, setOpen] = useState(false)
  /** 独立的过滤词状态：null 表示全量展示候选，string 表示用户打字过滤 */
  const [query, setQuery] = useState<string | null>(null)
  /** 当前高亮项的值，避免按索引跨数组错位 */
  const [activeValue, setActiveValue] = useState<string | null>(null)
  const [panelPos, setPanelPos] = useState<{
    top?: number
    bottom?: number
    left: number
    minWidth: number
  } | null>(null)

  const comboRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  /** 按下候选面板或箭头按钮时置位：随后的输入框失焦是「点自己人」造成的，不收起面板、不回调 onBlur */
  const pointerInCombo = useRef(false)

  /**
   * 候选列表过滤：
   * query 为 null 时代表全量浏览模式（如点击展开箭头时），展示所有候选；
   * 仅在用户键盘手输时激活过滤，避免受控 value 将候选列表过滤成只剩自身。
   */
  const filteredOptions = useMemo(() => {
    if (query === null) return options
    const trimmed = query.trim().toLowerCase()
    if (!trimmed) return options
    return options.filter((opt) => opt.toLowerCase().includes(trimmed))
  }, [options, query])

  /** 计算悬浮面板在视口中的绝对定位与翻转 */
  const updatePosition = useCallback(() => {
    if (!comboRef.current) return
    const rect = comboRef.current.getBoundingClientRect()
    const spaceBelow = window.innerHeight - rect.bottom
    const spaceAbove = rect.top
    // 面板最大高度约 234px（内边距 8px + 列表 200px + footer 24px + 边框 2px），安全翻转阈值设为 240
    const estimatedPanelHeight = 240
    const flipUp = spaceBelow < estimatedPanelHeight && spaceAbove > spaceBelow

    const minWidth = Math.max(rect.width, 160)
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
  }, [])

  /** 打开时根据当前匹配情况定位高亮项，并在关闭时重置 query */
  useEffect(() => {
    if (open) {
      updatePosition()
      if (query === null) {
        // 全量展开时，若当前值在候选列表中有完全匹配，默认高亮该项
        const exactMatch = options.find(
          (opt) => opt.toLowerCase() === value.trim().toLowerCase()
        )
        setActiveValue(exactMatch ?? null)
      }
    } else {
      // 面板关闭时清除过滤词，下次打开恢复为全量候选
      setQuery(null)
    }
  }, [open, updatePosition, options, value, query])

  /** 键盘上下移动时自动滚动让高亮项可见 */
  useEffect(() => {
    if (open && activeValue && listRef.current) {
      const activeIdx = filteredOptions.indexOf(activeValue)
      if (activeIdx >= 0) {
        const itemEl = listRef.current.children[activeIdx] as HTMLElement | undefined
        itemEl?.scrollIntoView({ block: 'nearest' })
      }
    }
  }, [open, activeValue, filteredOptions])

  /** 外部点击、滚动与视口尺寸变化监听（严格排除触发按钮与面板自身） */
  useEffect(() => {
    if (!open) return

    const handleMouseDown = (e: MouseEvent): void => {
      const target = e.target as Node | null
      if (!target) return
      // 点击在组合框内（输入框或右侧箭头）或候选面板内，不触发关闭，交由自身事件处理
      if (comboRef.current?.contains(target)) return
      if (panelRef.current?.contains(target)) return
      setOpen(false)
    }

    const handleScroll = (e: Event): void => {
      // 排除候选列表自身的垂直滚动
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

  /** 按下期间置位、松开即清：覆盖「在面板里按下、拖到外面松开」这种不会触发 click 的情况 */
  useEffect(() => {
    const clear = (): void => {
      pointerInCombo.current = false
    }
    window.addEventListener('mouseup', clear, true)
    return () => window.removeEventListener('mouseup', clear, true)
  }, [])

  /** 用户键盘按键控制 */
  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Escape') {
      if (open) {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
      }
      return
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!open) {
        setQuery(null)
        setOpen(true)
        return
      }
      if (filteredOptions.length === 0) return
      const currIdx = activeValue ? filteredOptions.indexOf(activeValue) : -1
      const nextIdx = currIdx < filteredOptions.length - 1 ? currIdx + 1 : 0
      setActiveValue(filteredOptions[nextIdx])
      return
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) {
        setQuery(null)
        setOpen(true)
        return
      }
      if (filteredOptions.length === 0) return
      const currIdx = activeValue ? filteredOptions.indexOf(activeValue) : -1
      const nextIdx = currIdx > 0 ? currIdx - 1 : filteredOptions.length - 1
      setActiveValue(filteredOptions[nextIdx])
      return
    }

    if (e.key === 'Enter') {
      if (open) {
        e.preventDefault()
        e.stopPropagation()
        // 仅在当前过滤列表中确实存在选中的高亮项时采纳，否则保留手输值仅关闭面板
        if (activeValue && filteredOptions.includes(activeValue)) {
          onChange(activeValue)
          onSelect?.(activeValue)
          setOpen(false)
        } else {
          setOpen(false)
          onEnter?.()
        }
      } else {
        onEnter?.()
      }
      return
    }
  }

  /** 输入框文字变更时同步更新并打开面板供过滤 */
  const handleInputChange = (e: ChangeEvent<HTMLInputElement>): void => {
    const nextVal = e.target.value
    onChange(nextVal)
    setQuery(nextVal)
    if (!open) {
      setOpen(true)
    }
    const trimmed = nextVal.trim().toLowerCase()
    const exact = options.find((opt) => opt.toLowerCase() === trimmed)
    setActiveValue(exact ?? null)
  }

  /** 点击选取某项模型 */
  const handleSelect = (option: string): void => {
    onChange(option)
    onSelect?.(option)
    setOpen(false)
    inputRef.current?.focus({ preventScroll: true })
  }

  /** 点击常显箭头按钮切换展开与折叠 */
  const handleCaretClick = (e: ReactMouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    setOpen((prev) => {
      const next = !prev
      if (next) {
        setQuery(null)
      }
      return next
    })
    // 收起或展开后焦点均还给输入框，保证键盘 ↑↓/Esc 持续可用
    inputRef.current?.focus({ preventScroll: true })
  }

  const panel =
    open && panelPos
      ? createPortal(
          <div
            ref={panelRef}
            className="model-combo-panel"
            style={{
              left: panelPos.left,
              top: panelPos.top,
              bottom: panelPos.bottom,
              minWidth: panelPos.minWidth
            }}
            role="listbox"
            aria-label={listLabel ?? '模型候选列表'}
            /* 只做标记、不 preventDefault：preventDefault 会连带禁掉面板内滚动条拖拽 */
            onMouseDown={() => {
              pointerInCombo.current = true
            }}
          >
            <ul ref={listRef} className="model-combo-list">
              {filteredOptions.length > 0 ? (
                filteredOptions.map((opt) => {
                  const label = optionLabels?.[opt] ?? opt
                  const isSelected = opt.toLowerCase() === value.trim().toLowerCase()
                  const isActive = opt === activeValue
                  return (
                    <li
                      key={opt}
                      role="option"
                      aria-selected={isSelected}
                      className={`model-combo-item ${isActive ? 'is-active' : ''} ${isSelected ? 'is-selected' : ''}`}
                      onMouseEnter={() => setActiveValue(opt)}
                      onClick={() => handleSelect(opt)}
                    >
                      <span className="model-combo-item-text" title={label}>
                        {label}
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
                <div className="model-combo-empty">
                  {emptyHint ?? (options.length === 0 ? '可用模型为空，可直接手输' : '无匹配模型，可直接手输')}
                </div>
              )}
            </ul>
            <div className="model-combo-footer">{footerHint ?? '留空 = CLI 默认模型'}</div>
          </div>,
          document.body
        )
      : null

  return (
    <div
      ref={comboRef}
      className={`model-combo ${open ? 'is-open' : ''} ${disabled ? 'is-disabled' : ''}`}
    >
      <input
        ref={inputRef}
        type="text"
        className="model-combo-input"
        placeholder={placeholder}
        title={title}
        value={value}
        disabled={disabled}
        onChange={handleInputChange}
        onKeyDown={handleKeyDown}
        onBlur={() => {
          // 点候选面板 / 箭头按钮造成的失焦不算「焦点离开」，不收起面板也不回调父组件
          if (pointerInCombo.current) return
          setOpen(false)
          onBlur?.()
        }}
        aria-expanded={open}
        aria-haspopup="listbox"
      />
      <button
        type="button"
        className="model-combo-caret"
        tabIndex={-1}
        disabled={disabled}
        aria-label={open ? '收起候选模型' : '展开候选模型'}
        title={open ? '收起' : '展开候选列表'}
        /* 同面板：只做标记，展开/收起时焦点仍回到输入框 */
        onMouseDown={() => {
          pointerInCombo.current = true
        }}
        onClick={handleCaretClick}
      >
        <CaretIcon />
      </button>
      {panel}
    </div>
  )
}
