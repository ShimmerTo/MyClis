import { Fragment, useEffect, useState } from 'react'
import type {
  BridgeInfo,
  BuiltinCommandKind,
  CliConfig,
  CliId,
  CliStatus,
  CommandConfig,
  InjectionConfig,
  LaunchConfig,
  TerminalKind
} from '@shared/types'
import { dialectForShell } from '@shared/types'
import {
  buildPresentInjection,
  buildRenameInjection,
  COMMAND_DESCRIPTIONS,
  DEFAULT_PROMPTS,
  PLACEHOLDER_HINT
} from '@shared/skillPrompts'
import { profileLabels } from '@shared/profile'
import { ConfirmDialog } from './ConfirmDialog'
import { toastFail } from './ToastHost'
import { ipcErrorText } from '../notes'

interface Props {
  commands: CommandConfig[]
  onChange: (commands: CommandConfig[], debounceMs?: number) => void
  injections: InjectionConfig[]
  onInjectionsChange: (injections: InjectionConfig[]) => void
  terminal: TerminalKind
  cliConfigs: CliConfig[]
  clis: CliStatus[]
  launch: LaunchConfig
  onLaunchChange: (launch: LaunchConfig) => void
  /** 页头「新建自定义命令」与空态共用同一个入口 */
  onCreate: () => void
}

type IconName = 'bolt' | 'list' | 'sparkles' | 'code' | 'edit' | 'trash' | 'info'

/** 内置命令 → LaunchConfig 字段：读写共用一张表，新增内置类型只改这里 */
const BUILTIN_CLI_FIELD: Partial<
  Record<BuiltinCommandKind, 'designCliIds' | 'codeWriterCliIds' | 'codeReviewCliIds'>
> = {
  design: 'designCliIds',
  write: 'codeWriterCliIds',
  review: 'codeReviewCliIds'
}

/** 左分区导航锚点：与右侧三张卡片的 id 一一对应，只做定位 */
const CMD_SECTIONS: { id: string; label: string; icon: IconName }[] = [
  { id: 'cmd-builtin', label: '内置默认命令', icon: 'bolt' },
  { id: 'cmd-custom', label: '自定义命令', icon: 'list' },
  { id: 'cmd-inject', label: '默认注入', icon: 'sparkles' }
]

/** 命令页内联小图标：统一 16 栅格线性图标，颜色跟随 currentColor */
function CmdIcon({ name, size = 15 }: { name: IconName; size?: number }): JSX.Element {
  const base = {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true
  } as const
  switch (name) {
    case 'bolt':
      return (
        <svg {...base}>
          <path d="M9.2 1.8 3.6 9.1h3.1L6.8 14.2l5.6-7.3H9.3l-.1-5.1Z" />
        </svg>
      )
    case 'list':
      return (
        <svg {...base}>
          <path d="M6 4.5h7M6 8h7M6 11.5h7M3 4.5h.01M3 8h.01M3 11.5h.01" />
        </svg>
      )
    case 'sparkles':
      return (
        <svg {...base}>
          <path d="M8 1.8l1.2 3.3 3.3 1.2-3.3 1.2L8 10.8 6.8 7.5 3.5 6.3l3.3-1.2L8 1.8Z" />
          <path d="M12.6 10.2l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6.6-1.6Z" />
        </svg>
      )
    case 'code':
      return (
        <svg {...base}>
          <path d="m6 4.5-3.5 3.5L6 11.5M10 4.5l3.5 3.5L10 11.5" />
        </svg>
      )
    case 'edit':
      return (
        <svg {...base}>
          <path d="M11.3 2.4a1.4 1.4 0 0 1 2 2L5 12.7 2.5 13.5l.8-2.5 8-8.6Z" />
        </svg>
      )
    case 'trash':
      return (
        <svg {...base}>
          <path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M4.8 4.5l.5 8h5.4l.5-8" />
        </svg>
      )
    case 'info':
      return (
        <svg {...base}>
          <path d="M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z" />
          <path d="M8 7.4v3.4M8 5.2h.01" />
        </svg>
      )
  }
}

/** Octop 开关：真实 checkbox 藏在视觉轨道下面，保留键盘聚焦与空格切换 */
function CmdSwitch(props: {
  checked: boolean
  title: string
  onChange: (checked: boolean) => void
}): JSX.Element {
  return (
    <label
      className={`oc-cmd-switch${props.checked ? ' on' : ''}`}
      title={props.title}
    >
      <input
        type="checkbox"
        checked={props.checked}
        aria-label={props.title}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      <span className="oc-cmd-switch-track" aria-hidden="true" />
    </label>
  )
}

/**
 * 命令管理页：按 Octop 设计稿重排为「左侧分区导航 + 内置命令表格 + 自定义命令列表 + 默认注入卡片」。
 * 现有能力全部保留：启停、正文查看/编辑、恢复默认、子 CLI 增删、注入目标 CLI、删除二次确认。
 */
export function CommandsPanel(props: Props): JSX.Element {
  const change = (id: string, patch: Partial<CommandConfig>, debounceMs = 0): void =>
    props.onChange(
      props.commands.map((command) => (command.id === id ? { ...command, ...patch } : command)),
      debounceMs
    )

  const [bridge, setBridge] = useState<BridgeInfo | null>(null)
  const [pendingDelete, setPendingDelete] = useState<CommandConfig | null>(null)
  /** 待确认移除的调度 CLI：误点代价是下次启动少拉起一家，必须二次确认 */
  const [pendingChildCli, setPendingChildCli] = useState<{ command: CommandConfig; profileId: string; label: string } | null>(null)
  const [editingCmdIds, setEditingCmdIds] = useState<Set<string>>(new Set())
  const [expandedPromptIds, setExpandedPromptIds] = useState<Set<string>>(new Set())
  const [selectingCliCmdId, setSelectingCliCmdId] = useState<string | null>(null)
  const [activeSection, setActiveSection] = useState(CMD_SECTIONS[0].id)

  useEffect(() => {
    void window.clichilds
      .bridgeInfo()
      .then(setBridge)
      .catch((error: unknown) => toastFail(ipcErrorText(error)))
  }, [])

  // 点击外部关闭添加 CLI 下拉面板
  useEffect(() => {
    if (!selectingCliCmdId) return
    const handleClickOutside = (event: MouseEvent): void => {
      const target = event.target as HTMLElement
      if (!target.closest('.oc-cmd-add-wrap')) setSelectingCliCmdId(null)
    }
    window.addEventListener('mousedown', handleClickOutside)
    return () => window.removeEventListener('mousedown', handleClickOutside)
  }, [selectingCliCmdId])

  // 滚动容器是 .shell-pane：手动滚动时让左分区导航跟随当前卡片，避免高亮与实际分区脱节
  useEffect(() => {
    const pane = document.querySelector('.shell-pane')
    if (!pane) return
    let frame = 0
    const syncActive = (): void => {
      frame = 0
      const threshold = pane.getBoundingClientRect().top + 80
      let current = CMD_SECTIONS[0].id
      for (const section of CMD_SECTIONS) {
        const el = document.getElementById(section.id)
        if (el && el.getBoundingClientRect().top <= threshold) current = section.id
      }
      setActiveSection((prev) => (prev === current ? prev : current))
    }
    const onScroll = (): void => {
      if (!frame) frame = window.requestAnimationFrame(syncActive)
    }
    pane.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      pane.removeEventListener('scroll', onScroll)
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [])

  const gotoSection = (id: string): void => {
    setActiveSection(id)
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const toggleExpand = (id: string): void => {
    setExpandedPromptIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleEditing = (id: string, editing: boolean): void => {
    setEditingCmdIds((prev) => {
      const next = new Set(prev)
      if (editing) next.add(id)
      else next.delete(id)
      return next
    })
    if (editing) setExpandedPromptIds((prev) => new Set(prev).add(id))
  }

  /** 收起整行：正文预览与编辑态一起关掉，避免二次展开仍是编辑框 */
  const closeRow = (id: string): void => {
    setEditingCmdIds((prev) => {
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    setExpandedPromptIds((prev) => {
      const next = new Set(prev)
      next.delete(id)
      return next
    })
  }

  const toggleInjection = (id: string, enabled: boolean): void =>
    props.onInjectionsChange(props.injections.map((item) => (item.id === id ? { ...item, enabled } : item)))

  const getChildCliIds = (command: CommandConfig): string[] => {
    const field = command.builtinKind ? BUILTIN_CLI_FIELD[command.builtinKind] : undefined
    return field ? props.launch[field] ?? [] : command.childCliIds ?? []
  }

  /** 内置命令的调度列表落在 launch 上，自定义命令落在自身 childCliIds 上 */
  const setChildCliIds = (command: CommandConfig, nextIds: string[]): void => {
    const field = command.builtinKind ? BUILTIN_CLI_FIELD[command.builtinKind] : undefined
    if (field) props.onLaunchChange({ ...props.launch, [field]: nextIds })
    else change(command.id, { childCliIds: nextIds })
  }

  const handleAddChildCli = (command: CommandConfig, profileId: string): void => {
    const curIds = getChildCliIds(command)
    if (curIds.includes(profileId)) return
    setChildCliIds(command, [...curIds, profileId])
    setSelectingCliCmdId(null)
  }

  const handleRemoveChildCli = (command: CommandConfig, profileId: string): void => {
    setChildCliIds(
      command,
      getChildCliIds(command).filter((id) => id !== profileId)
    )
  }

  /** 调度的子 CLI：彩色档案标签 + 行内添加下拉；移除走二次确认 */
  const renderChildClis = (command: CommandConfig): JSX.Element => {
    // 知识库命令只读写本机知识文档，不调度子 CLI，也不给添加入口
    if (command.builtinKind === 'knowledge') {
      return <span className="oc-cmd-tag-empty">—</span>
    }
    const childIds = getChildCliIds(command)
    const selectedProfiles = childIds
      .map((id) => props.cliConfigs.find((profile) => profile.id === id))
      .filter((profile): profile is CliConfig => Boolean(profile))
    const availableProfiles = props.cliConfigs.filter((profile) => !childIds.includes(profile.id))

    return (
      <div className="oc-cmd-tags">
        {selectedProfiles.length === 0 && <span className="oc-cmd-tag-empty">—</span>}
        {selectedProfiles.map((profile) => {
          const labels = profileLabels(profile, props.clis)
          return (
            <span key={profile.id} className="oc-cmd-tag" title={`${labels.cliLabel} · ${labels.label}`}>
              <span>{labels.label}</span>
              <button
                type="button"
                className="oc-cmd-tag-remove"
                title="从该命令中移除此 CLI"
                aria-label={`从该命令中移除 ${labels.label}`}
                onClick={() =>
                  setPendingChildCli({
                    command,
                    profileId: profile.id,
                    label: `${labels.cliLabel} · ${labels.label}`
                  })
                }
              >
                ✕
              </button>
            </span>
          )
        })}
        <div className="oc-cmd-add-wrap">
          <button
            type="button"
            className="oc-cmd-add-btn"
            title="为该命令添加调度的子 CLI"
            aria-expanded={selectingCliCmdId === command.id}
            onClick={() => setSelectingCliCmdId(selectingCliCmdId === command.id ? null : command.id)}
          >
            + 添加
          </button>
          {selectingCliCmdId === command.id && (
            <div className="oc-cmd-dropdown" role="menu" aria-label="选择要调度的 CLI 档案">
              <div className="oc-cmd-dropdown-head">选择要调度的 CLI 档案</div>
              {availableProfiles.length === 0 ? (
                <div className="oc-cmd-dropdown-empty">
                  {props.cliConfigs.length === 0 ? '尚未配置任何 CLI 档案' : '所有已配置的 CLI 均已添加'}
                </div>
              ) : (
                <div className="oc-cmd-dropdown-list">
                  {availableProfiles.map((profile) => {
                    const labels = profileLabels(profile, props.clis)
                    return (
                      <button
                        key={profile.id}
                        type="button"
                        role="menuitem"
                        className="oc-cmd-dropdown-item"
                        onClick={() => handleAddChildCli(command, profile.id)}
                      >
                        <span className="oc-cmd-tag brand">{labels.cliLabel}</span>
                        <span className="oc-cmd-profile">{labels.label}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    )
  }

  /** 正文区：只读预览点击即编辑；内置命令在编辑态额外提供「恢复默认」 */
  const renderPrompt = (command: CommandConfig, kind?: BuiltinCommandKind): JSX.Element => {
    const fallback = kind ? DEFAULT_PROMPTS[kind] : ''
    const shown = kind && !command.prompt.trim() ? fallback : command.prompt
    const isEditing = editingCmdIds.has(command.id)
    const isCustomPrompt = !kind || (command.prompt.trim() !== '' && command.prompt !== fallback)

    return (
      <>
        <div className="oc-cmd-detail-head">
          <span className="oc-cmd-detail-title">提示词正文</span>
          <span className="oc-cmd-detail-meta">
            {isCustomPrompt ? '自定义正文' : '内置默认'} · {shown.length} 字符
          </span>
          <span className="spacer" />
          {isEditing ? (
            <>
              {kind && (
                <button type="button" className="oc-cmd-text-btn" onClick={() => change(command.id, { prompt: '' })}>
                  恢复默认
                </button>
              )}
              <button type="button" className="oc-cmd-text-btn is-primary" onClick={() => toggleEditing(command.id, false)}>
                完成编辑
              </button>
            </>
          ) : (
            <button type="button" className="oc-cmd-text-btn" onClick={() => toggleEditing(command.id, true)}>
              编辑正文
            </button>
          )}
          <button type="button" className="oc-cmd-text-btn" onClick={() => closeRow(command.id)}>
            收起
          </button>
        </div>
        {isEditing ? (
          <div className="oc-cmd-editor">
            <textarea
              className="oc-cmd-textarea"
              spellCheck={false}
              autoFocus
              value={shown}
              placeholder={kind ? fallback : '请输入命令提示词，使用 {query} 引用用户参数'}
              onChange={(event) => {
                const next = event.target.value
                const isDefault = kind && (next.trim() === '' || next === fallback)
                change(command.id, { prompt: isDefault ? '' : next }, 400)
              }}
            />
            <div className={`oc-cmd-editor-foot${!kind && !shown.trim() ? ' is-warn' : ''}`}>
              {!kind && !shown.trim() ? '正文不能为空，否则该命令无法保存' : '编辑中 · 修改将自动落盘保存'}
            </div>
          </div>
        ) : (
          <div
            className="oc-cmd-view"
            role="button"
            tabIndex={0}
            title="点击编辑正文"
            onClick={() => toggleEditing(command.id, true)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              toggleEditing(command.id, true)
            }}
          >
            <pre className="oc-cmd-view-content">{shown}</pre>
            <span className="oc-cmd-view-hint">点击编辑正文</span>
          </div>
        )}
      </>
    )
  }

  /** 自定义命令的行内配置：命令名、是否允许自主调用子 CLI、子 CLI 列表 */
  const renderCustomConfig = (command: CommandConfig): JSX.Element => (
    <>
      <div className="oc-cmd-field">
        <span className="oc-cmd-field-label">命令名</span>
        <span className="oc-cmd-name-input">
          <span>/</span>
          <input
            value={command.name}
            maxLength={48}
            spellCheck={false}
            onChange={(event) => change(command.id, { name: event.target.value.replace(/^\//, '') })}
          />
        </span>
        <label className="oc-cmd-checkline">
          <input
            type="checkbox"
            checked={command.allowChildClis === true}
            onChange={(event) => change(command.id, { allowChildClis: event.target.checked })}
          />
          允许自主调用子 CLI
        </label>
      </div>
      {command.allowChildClis === true && (
        <div className="oc-cmd-field">
          <span className="oc-cmd-field-label">子 CLI</span>
          {renderChildClis(command)}
        </div>
      )}
    </>
  )

  const builtinCommands = props.commands.filter((command) => Boolean(command.builtinKind))
  const customCommands = props.commands.filter((command) => !command.builtinKind)
  const builtinEnabled = builtinCommands.filter((command) => command.enabled).length
  const injectionEnabled = props.injections.filter((item) => item.enabled).length

  return (
    <div className="oc-cmd-page">
      <div className="oc-cmd-layout">
        <nav className="settings-nav oc-cmd-nav" aria-label="命令管理分区">
          {CMD_SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={activeSection === item.id ? 'on' : ''}
              onClick={() => gotoSection(item.id)}
            >
              <CmdIcon name={item.icon} />
              {item.label}
            </button>
          ))}
        </nav>

        <div className="oc-cmd-main">
          <section id="cmd-builtin" className="oc-cmd-card">
            <header className="oc-cmd-card-head">
              <span className="oc-cmd-icon">
                <CmdIcon name="bolt" size={16} />
              </span>
              <div className="oc-cmd-card-main">
                <h3>内置默认命令</h3>
                <p className="oc-cmd-card-sub">系统内置核心工作流，支持自主调度子 CLI 并行协同</p>
              </div>
              <span className={`oc-cmd-chip${builtinEnabled > 0 ? ' ok' : ''}`}>
                {builtinEnabled}/{builtinCommands.length} 个已启用
              </span>
            </header>
            <div className="oc-cmd-hint">
              <CmdIcon name="info" size={14} />
              <span>内置命令提示词支持 {PLACEHOLDER_HINT}。留空或恢复默认即自动沿用内置推荐逻辑。</span>
            </div>
            <div className="oc-cmd-table-wrap">
              <table className="oc-cmd-tbl">
                <thead>
                  <tr>
                    <th className="col-name">命令名</th>
                    <th>用途</th>
                    <th className="col-cli">调度的子 CLI</th>
                    <th className="col-on">启用</th>
                    <th className="col-act">正文</th>
                  </tr>
                </thead>
                <tbody>
                  {builtinCommands.map((command) => {
                    const kind = command.builtinKind as BuiltinCommandKind
                    const isExpanded = expandedPromptIds.has(command.id) || editingCmdIds.has(command.id)
                    return (
                      <Fragment key={command.id}>
                        <tr className={`oc-cmd-row${command.enabled ? '' : ' is-off'}`}>
                          <td>
                            <span className="oc-cmd-name">/{command.name}</span>
                          </td>
                          <td>
                            <span className="oc-cmd-purpose" title={COMMAND_DESCRIPTIONS[kind]}>
                              {COMMAND_DESCRIPTIONS[kind]}
                            </span>
                          </td>
                          <td>{renderChildClis(command)}</td>
                          <td>
                            <CmdSwitch
                              checked={command.enabled}
                              title={command.enabled ? '点击关闭该命令' : '点击启用该命令'}
                              onChange={(enabled) => change(command.id, { enabled })}
                            />
                          </td>
                          <td className="oc-cmd-act">
                            <button
                              type="button"
                              className={`oc-cmd-text-btn${isExpanded ? ' is-on' : ''}`}
                              aria-expanded={isExpanded}
                              onClick={() => (isExpanded ? closeRow(command.id) : toggleExpand(command.id))}
                            >
                              {isExpanded ? '收起' : '正文'}
                            </button>
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr className="oc-cmd-detail-row">
                            <td colSpan={5}>
                              <div className="oc-cmd-detail">{renderPrompt(command, kind)}</div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section id="cmd-custom" className="oc-cmd-card">
            <header className="oc-cmd-card-head">
              <span className="oc-cmd-icon">
                <CmdIcon name="list" size={16} />
              </span>
              <div className="oc-cmd-card-main">
                <h3>自定义命令</h3>
                <p className="oc-cmd-card-sub">自定义工作流，与内置命令一样从命令入口调用</p>
              </div>
              <span className="oc-cmd-chip">{customCommands.length} 个自定义</span>
            </header>
            {customCommands.length === 0 ? (
              <div className="oc-cmd-empty">
                还没有自定义命令，点右上角「新建自定义命令」添加
                <div style={{ marginTop: 10 }}>
                  <button type="button" className="oc-cmd-text-btn is-primary" onClick={props.onCreate}>
                    + 新建自定义命令
                  </button>
                </div>
              </div>
            ) : (
              <div className="oc-cmd-list">
                {customCommands.map((command) => {
                  const isExpanded = expandedPromptIds.has(command.id) || editingCmdIds.has(command.id)
                  const description = command.description?.trim() || `自定义命令：用户执行 /${command.name} 时使用。`
                  return (
                    <div className={`oc-cmd-item-wrap${isExpanded ? ' is-open' : ''}`} key={command.id}>
                      <div className="oc-cmd-item">
                        <span className="oc-cmd-icon neutral">
                          <CmdIcon name="code" size={16} />
                        </span>
                        <div className="oc-cmd-item-main">
                          <div className="oc-cmd-item-name">/{command.name}</div>
                          <div className="oc-cmd-item-sub" title={description}>
                            {description}
                          </div>
                        </div>
                        <span className="oc-cmd-tag brand">自定义</span>
                        <CmdSwitch
                          checked={command.enabled}
                          title={command.enabled ? '点击关闭该命令' : '点击启用该命令'}
                          onChange={(enabled) => change(command.id, { enabled })}
                        />
                        <button
                          type="button"
                          className="oc-cmd-icon-btn"
                          title={isExpanded ? '收起命令配置' : '编辑命令'}
                          aria-label={isExpanded ? '收起命令配置' : `编辑命令 /${command.name}`}
                          onClick={() => (isExpanded ? closeRow(command.id) : toggleEditing(command.id, true))}
                        >
                          <CmdIcon name="edit" size={13} />
                        </button>
                        <button
                          type="button"
                          className="oc-cmd-icon-btn is-danger"
                          title="删除命令"
                          aria-label={`删除命令 /${command.name}`}
                          onClick={() => setPendingDelete(command)}
                        >
                          <CmdIcon name="trash" size={13} />
                        </button>
                      </div>
                      {isExpanded && (
                        <div className="oc-cmd-item-detail">
                          {renderCustomConfig(command)}
                          {renderPrompt(command)}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </section>

          <section id="cmd-inject" className="oc-cmd-card">
            <header className="oc-cmd-card-head">
              <span className="oc-cmd-icon">
                <CmdIcon name="sparkles" size={16} />
              </span>
              <div className="oc-cmd-card-main">
                <h3>默认注入</h3>
                <p className="oc-cmd-card-sub">启动主 CLI 时追加到它的系统提示；下次启动会话生效</p>
              </div>
              <span className={`oc-cmd-chip${injectionEnabled > 0 ? ' ok' : ''}`}>
                {injectionEnabled}/{props.injections.length} 已启用
              </span>
            </header>
            <div className="oc-cmd-inj-list">
              {props.injections.map((item) => {
                const isTarget = item.builtinKind === 'rename' || item.builtinKind === 'taskname'
                return (
                  <div className={`oc-cmd-inj${item.enabled ? '' : ' is-off'}`} key={item.id}>
                    <div className="oc-cmd-inj-head">
                      <CmdSwitch
                        checked={item.enabled}
                        title={item.enabled ? '点击关闭该注入' : '点击启用该注入'}
                        onChange={(enabled) => toggleInjection(item.id, enabled)}
                      />
                      <div className="oc-cmd-inj-main">
                        <div className="oc-cmd-inj-title">
                          {item.name}
                          <span className="oc-cmd-tag">系统注入</span>
                        </div>
                        <div className="oc-cmd-inj-desc">{item.description}</div>
                      </div>
                      <span className="oc-cmd-inj-state">{item.enabled ? '已启用' : '已关闭'}</span>
                    </div>

                    {isTarget && (
                      <div className="oc-cmd-targets">
                        <span className="oc-cmd-field-label">生效 CLI：</span>
                        {[
                          { id: 'agy' as CliId, label: 'Antigravity CLI' },
                          { id: 'codex' as CliId, label: 'Codex CLI' },
                          { id: 'qoder' as CliId, label: 'Qoder CLI' },
                          { id: 'qodercn' as CliId, label: 'Qoder CLI CN' },
                          { id: 'codebuddy' as CliId, label: 'CodeBuddy CLI' },
                          { id: 'pi' as CliId, label: 'Pi CLI' }
                        ].map((cli) => {
                          const targetList = item.targetClis ?? ['agy']
                          const checked = targetList.includes(cli.id)
                          return (
                            <label key={cli.id} className={`oc-cmd-target${item.enabled ? '' : ' is-disabled'}`}>
                              <input
                                type="checkbox"
                                disabled={!item.enabled}
                                checked={checked}
                                onChange={(event) => {
                                  const nextTargets = event.target.checked
                                    ? [...new Set([...targetList, cli.id])]
                                    : targetList.filter((id) => id !== cli.id)
                                  props.onInjectionsChange(
                                    props.injections.map((injection) =>
                                      injection.id === item.id ? { ...injection, targetClis: nextTargets } : injection
                                    )
                                  )
                                }}
                              />
                              <span>{cli.label}</span>
                            </label>
                          )
                        })}
                        {(item.targetClis ?? ['agy']).length === 0 && (
                          <span className="oc-cmd-target-warn">未勾选任何 CLI 时，实际对所有 CLI 生效</span>
                        )}
                      </div>
                    )}

                    {item.builtinKind === 'present' ? (
                      <details className="oc-cmd-inj-preview">
                        <summary>查看注入正文（只读）</summary>
                        <pre>
                          {buildPresentInjection(
                            bridge ? `http://127.0.0.1:${bridge.port}` : 'http://127.0.0.1:<bridge 端口>',
                            '<本会话 id>',
                            dialectForShell(props.terminal)
                          )}
                        </pre>
                      </details>
                    ) : item.builtinKind === 'rename' ? (
                      <details className="oc-cmd-inj-preview">
                        <summary>查看注入正文（只读）</summary>
                        <pre>
                          {buildRenameInjection(
                            bridge ? `http://127.0.0.1:${bridge.port}` : 'http://127.0.0.1:<bridge 端口>',
                            '<本会话 id>',
                            dialectForShell(props.terminal)
                          )}
                        </pre>
                      </details>
                    ) : null}
                  </div>
                )
              })}
            </div>
            <div className="oc-cmd-callout">
              <CmdIcon name="info" size={15} />
              <div>这段内容会在下次新建会话时追加给主 CLI；系统自带的说明不会被覆盖，你自己添加的命令也不会被清理。</div>
            </div>
          </section>
        </div>
      </div>

      {pendingDelete ? (
        <ConfirmDialog
          title="删除自定义命令"
          confirmText="删除"
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            props.onChange(props.commands.filter((item) => item.id !== pendingDelete.id))
            setPendingDelete(null)
          }}
        >
          确定删除自定义命令 <b>/{pendingDelete.name}</b> 吗？删除后其正文一并移除，且无法恢复。
        </ConfirmDialog>
      ) : null}

      {pendingChildCli ? (
        <ConfirmDialog
          title="移除调度的 CLI"
          confirmText="移除"
          onCancel={() => setPendingChildCli(null)}
          onConfirm={() => {
            handleRemoveChildCli(pendingChildCli.command, pendingChildCli.profileId)
            setPendingChildCli(null)
          }}
        >
          将把 <b>{pendingChildCli.label}</b> 从 <b>/{pendingChildCli.command.name}</b> 的调度列表里移除，
          之后这个命令不会再拉起它（命令正文不受影响，随时可以重新加回来）。
        </ConfirmDialog>
      ) : null}
    </div>
  )
}
