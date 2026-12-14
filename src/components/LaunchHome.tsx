import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useSettings } from '../store'
import { dirBase, ipcErrorText, isImagePath, noteStamp, noteTitle, sameDir } from '../notes'
import { toastFail } from './ToastHost'
import { AttachmentPreviewModal, NotePreviewModal } from './NotePreviewModal'
import { LoadingOverlay } from './LoadingOverlay'
import { ProfileChoiceGrid } from './ProfileChoiceGrid'
import { WorkDirManageModal } from './WorkDirManageModal'
import { SelectCombo } from './SelectCombo'
import { TaskSelectionSection } from './TaskSelectionSection'
import { useLaunchForm } from './useLaunchForm'
import { useLaunchFileIntake } from '../launchIntake'
import type { LaunchHandler } from './useLaunchForm'
import type { View } from './AppShell'
import type { Note } from '@shared/types'
import type { LaunchPrefill } from '../launchPrefill'

const brandIcon = new URL('../../build/icon.png', import.meta.url).href

type PanelKind = 'dirs' | 'cli' | 'notes' | 'mode' | 'advanced'

/** 首页浮层：从工具条上沿向上展开；外点关闭排除触发按钮（点另一个 chip 交给它自己切换），Esc 只关当前浮层 */
function Popover(props: { title: string; onClose: () => void; children: ReactNode }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  // 关闭函数每次父渲染都是新闭包：放 ref 里，监听只订阅一次
  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose
  // 向上弹出后顶边可能超出 .launch-home 的滚动区：按可用空间夹住高度，内容在浮层内滚动。
  // 内容增长、窗口缩放、页面滚动都会改变可用空间，三种来源统一重算；resize 先清空内联值让空间变大时能回弹
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const boundary = el.closest('.launch-home')
    const measure = (reset: boolean): void => {
      if (reset) el.style.maxHeight = ''
      if (!boundary) return
      const limitTop = boundary.getBoundingClientRect().top + 12
      const rect = el.getBoundingClientRect()
      // 已经夹到位就别再动：避免「清空 → 变高 → 再夹」在 ResizeObserver 里来回抖动
      if (rect.top >= limitTop) return
      // 入场动画带 translateY + 轻微缩放，测量值会比落位偏下十来像素，多留余量免得夹完还露头
      const overflow = limitTop - rect.top + 12
      el.style.maxHeight = `${Math.max(200, Math.round(el.offsetHeight - overflow))}px`
    }
    let raf = 0
    let wantReset = false
    const schedule = (reset: boolean): void => {
      wantReset = wantReset || reset
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        const doReset = wantReset
        wantReset = false
        measure(doReset)
      })
    }
    measure(true)
    const observer = new ResizeObserver(() => schedule(false))
    observer.observe(el)
    const onScroll = (): void => schedule(false)
    boundary?.addEventListener('scroll', onScroll, { passive: true })
    const onResize = (): void => schedule(true)
    window.addEventListener('resize', onResize)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      observer.disconnect()
      boundary?.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onResize)
    }
  }, [])
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const target = e.target as HTMLElement | null
      if (!target) return
      if (target.closest('[data-launch-popover-trigger]')) return
      // 权限下拉、+ 添加 CLI 的弹窗都 portal 在 body 上：点它们不能把主浮层一起关掉
      if (target.closest('.model-combo-panel, .picker-overlay, .confirm-overlay')) return
      if (ref.current && !ref.current.contains(target)) onCloseRef.current()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      // 权限下拉、目录管理弹窗等二级浮层开着时，Esc 先归它们；避免一次按键关两层
      if (document.querySelector('.picker-overlay, .model-combo-panel')) return
      onCloseRef.current()
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  return (
    <div className="launch-popover" ref={ref} role="dialog" aria-label={props.title}>
      {props.children}
    </div>
  )
}

interface Props {
  onNav: (v: View) => void
  onLaunch: LaunchHandler
  prefill?: LaunchPrefill | null
  onPrefillConsumed?: () => void
}

/**
 * 启动首页：品牌标题 + 大输入框 + 工具条（项目 / CLI / 便签 / 运行方式 / 高级）+ 执行按钮。
 * 选择与提交逻辑来自 useLaunchForm；目录行「+」也直接进这页并把该目录设为默认选中。
 */
export function LaunchHome({ onNav, onLaunch, prefill, onPrefillConsumed }: Props): JSX.Element {
  const form = useLaunchForm({ onLaunch, prefill, onPrefillConsumed })
  const {
    cfg,
    clis,
    loadError,
    pickFlowId,
    pickTeamId,
    busy,
    err,
    checkedNoteIds,
    prefillMode,
    prefillActive,
    taskText,
    setTaskText,
    captureFileNote,
    flows,
    teams,
    flowValidation,
    teamValidation,
    selectedFlow,
    selectedTeam,
    isFlowActive,
    isTeamActive,
    visibleDirs,
    dirs,
    selectedDirs,
    effectiveWorkDir,
    extraWorkDirs,
    effectiveProfileId,
    mainProfile,
    mainLabels,
    cliOk,
    mainPermissionOptions,
    currentMainPermission,
    dirNotes,
    availableNotes,
    draftNote,
    attachments,
    removeAttachment,
    patchLaunch,
    savePatch,
    updateProfilePermission,
    toggleDir,
    toggleNote,
    setPickProfileId,
    setPickGroup,
    pickGroup,
    dirGroups,
    ungroupedDirs,
    groupMembers,
    dirManageOpen,
    setDirManageOpen,
    selectNormalMode,
    selectFlow,
    selectTeam,
    launch
  } = form
  const [panel, setPanel] = useState<PanelKind | null>(null)
  /** 悬停/点击附件与便签时的预览弹窗：file 是附件路径，note 是完整便签 */
  const [attachPreview, setAttachPreview] = useState<string | null>(null)
  const [notePreview, setNotePreview] = useState<Note | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const intake = useLaunchFileIntake(captureFileNote, (text) => setTaskText((old) => old + text))
  const { redetect } = useSettings()

  // 输入框随内容增高，超过 260px 内部滚动
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 96), 260)}px`
  }, [taskText])

  if (loadError) {
    return (
      <div className="launch-home">
        <p className="error">加载失败：{loadError}</p>
      </div>
    )
  }
  if (!cfg) return <LoadingOverlay text="正在加载配置…" sub="读完配置就能选择项目与 CLI" full />

  // 便签页带入的批次始终需要可投递内容：可投递便签（实时列表里仍存在）或一段任务文本；
  // prefillActive 只用于提示文案（用户切目录/输入任务后已不是「待确认便签」）
  // 与 useLaunchForm 的 hasContent 同一口径：草稿便签被取消勾选时附件不算可执行内容
  const hasLaunchContent = taskText.trim() !== '' ||
    availableNotes.some((note) => checkedNoteIds.has(note.id)) ||
    (attachments.length > 0 && (!draftNote || checkedNoteIds.has(draftNote.id)))
  const canLaunch = !!effectiveWorkDir && cliOk && !busy && (!prefillMode || hasLaunchContent)
  const togglePanel = (kind: PanelKind): void => setPanel((cur) => (cur === kind ? null : kind))
  const modeLabel = isTeamActive ? selectedTeam?.name ?? '团队' : isFlowActive ? selectedFlow?.name ?? '编排' : '普通会话'
  const openDirManage = (): void => {
    setPanel(null)
    setDirManageOpen(true)
  }

  const submit = (): void => {
    if (!canLaunch) return
    void launch()
  }

  return (
    <div className="launch-home">
      <div className="launch-home-inner">
        <div className="launch-home-brand">
          <img className="launch-home-logo" src={brandIcon} alt="" aria-hidden="true" />
          <h1 className="launch-home-title">
            {effectiveWorkDir ? (
              <>
                在 <b>{dirBase(effectiveWorkDir)}</b> 用 <b>{mainLabels?.label ?? 'CLI'}</b> 创造点东西
              </>
            ) : (
              <>
                选择一个项目，用 <b>{mainLabels?.label ?? 'CLI'}</b> 开始
              </>
            )}
          </h1>
          <p className="launch-home-sub">
            {isTeamActive && selectedTeam
              ? `团队「${selectedTeam.name}」会按成员擅长自主调度子 CLI`
              : isFlowActive && selectedFlow
                ? `编排「${selectedFlow.name}」会按流程串联多个 CLI`
                : '选择便签或直接描述任务，执行后进入嵌入式终端'}
          </p>
        </div>

        <div
          className={`launch-home-input-card ${intake.dragging ? 'dragging' : ''}`}
          onDragOver={intake.onDragOver}
          onDragLeave={intake.onDragLeave}
          onDrop={intake.onDrop}
          onPaste={intake.onPaste}
        >
          <textarea
            ref={textareaRef}
            className="launch-home-textarea"
            value={taskText}
            autoFocus
            spellCheck={false}
            rows={3}
            placeholder="描述要让 CLI 做的事；Enter 执行，Shift+Enter 换行。粘贴或拖入文件会作为附件挂到同一条便签"
            onChange={(e) => setTaskText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey) return
              // 输入法选词回车不提交
              if (e.nativeEvent.isComposing || (e.nativeEvent as KeyboardEvent).keyCode === 229) return
              e.preventDefault()
              submit()
            }}
          />

          {/* 附件条：粘贴/拖入的文件都挂在这条便签上，点击看预览，✕ 从便签里移除 */}
          {attachments.length > 0 && (
            <div className="launch-attach-strip" role="list" aria-label="本次任务的附件">
              {attachments.map((path) => {
                const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path
                return (
                  <span key={path} className="launch-attach" role="listitem">
                    <button
                      type="button"
                      className="launch-attach-main"
                      title={`点击预览：${path}`}
                      onClick={() => setAttachPreview(path)}
                    >
                      <span className="launch-attach-icon" aria-hidden="true">
                        {isImagePath(path) ? (
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2">
                            <rect x="2" y="3" width="12" height="10" rx="1.5" />
                            <circle cx="6" cy="6.5" r="1.1" />
                            <path d="m3 11 3.2-3 2.4 2.2L11 7.5l2 2.3" strokeLinejoin="round" />
                          </svg>
                        ) : (
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2">
                            <path d="M4 1.8h5.2L13 5.6v8.6H4z" strokeLinejoin="round" />
                            <path d="M9 1.8v4h4" strokeLinejoin="round" />
                          </svg>
                        )}
                      </span>
                      <span className="launch-attach-name" title={path}>{name}</span>
                    </button>
                    <button
                      type="button"
                      className="launch-attach-remove"
                      title="从这条便签里移除附件"
                      aria-label={`移除附件 ${name}`}
                      onClick={() => removeAttachment(path)}
                    >
                      ✕
                    </button>
                  </span>
                )
              })}
            </div>
          )}

          <div className="launch-home-toolbar">
            <div className="launch-home-tools">
              <button
                type="button"
                className={`launch-chip ${panel === 'dirs' ? 'on' : ''}`}
                data-launch-popover-trigger
                onClick={() => togglePanel('dirs')}
                title={effectiveWorkDir || '选择工作目录'}
              >
                <span className="launch-chip-icon" aria-hidden="true">▣</span>
                <span className="launch-chip-text">
                  {effectiveWorkDir ? dirBase(effectiveWorkDir) : '选择项目'}
                  {extraWorkDirs.length > 0 ? ` +${extraWorkDirs.length}` : ''}
                </span>
              </button>

              <button
                type="button"
                className={`launch-chip ${panel === 'cli' ? 'on' : ''}`}
                data-launch-popover-trigger
                onClick={() => togglePanel('cli')}
                title={mainProfile ? '主 CLI 与运行权限' : '选择主 CLI'}
              >
                <span className="launch-chip-icon" aria-hidden="true">▤</span>
                <span className="launch-chip-text">{mainLabels?.label ?? '选择 CLI'}</span>
              </button>

              <button
                type="button"
                className={`launch-chip ${panel === 'notes' ? 'on' : ''}`}
                data-launch-popover-trigger
                onClick={() => togglePanel('notes')}
                title="选择要随本次会话投递的便签"
              >
                <span className="launch-chip-icon" aria-hidden="true">▦</span>
                <span className="launch-chip-text">
                  {checkedNoteIds.size > 0 ? `便签 ${checkedNoteIds.size}` : '便签'}
                </span>
              </button>

              <button
                type="button"
                className={`launch-chip ${panel === 'mode' ? 'on' : ''}`}
                data-launch-popover-trigger
                onClick={() => togglePanel('mode')}
                title="切换普通会话 / 团队 / 编排"
              >
                <span className="launch-chip-icon" aria-hidden="true">◈</span>
                <span className="launch-chip-text">{modeLabel}</span>
              </button>

              <button
                type="button"
                className={`launch-chip launch-chip-ghost ${panel === 'advanced' ? 'on' : ''}`}
                data-launch-popover-trigger
                onClick={() => togglePanel('advanced')}
                title="方案校验 / 代码编写 / 代码检查等子 CLI 任务"
              >
                高级
              </button>
            </div>

            <button
              type="button"
              className="launch-send"
              disabled={!canLaunch}
              onClick={submit}
              title={canLaunch
                ? '启动并进入终端'
                : prefillMode && !hasLaunchContent
                  ? (prefillActive ? '至少保留一条便签，或回到便签页重新选择' : '至少保留一条便签或写一条任务再执行')
                  : '先选择项目与可用 CLI'}
            >
              {busy ? '启动中…' : '执行'}
              <span aria-hidden="true">→</span>
            </button>

            {panel === 'dirs' && (
              <Popover title="项目目录" onClose={() => setPanel(null)}>
                <div className="launch-popover-head">
                  <b>项目目录</b>
                  <span className="hint">可多选，第一个是主项目</span>
                  <span className="spacer" />
                  <button type="button" className="oc-btn" onClick={openDirManage}>管理</button>
                </div>
                {dirGroups.length > 0 && (
                  <div className="dir-group-tabs oc-pills launch-popover-tabs" role="tablist" aria-label="按分组筛选项目目录">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={pickGroup === 'all'}
                      className={`dir-group-tab ${pickGroup === 'all' ? 'on' : ''}`}
                      onClick={() => setPickGroup('all')}
                    >
                      全部<span className="dir-group-count">{dirs.length}</span>
                    </button>
                    {dirGroups.map((group) => (
                      <button
                        key={group.id}
                        type="button"
                        role="tab"
                        aria-selected={pickGroup === group.id}
                        className={`dir-group-tab ${pickGroup === group.id ? 'on' : ''}`}
                        onClick={() => setPickGroup(group.id)}
                        title={group.name}
                      >
                        {group.name}
                        <span className="dir-group-count">{groupMembers(group.id).length}</span>
                      </button>
                    ))}
                    {ungroupedDirs.length > 0 && (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={pickGroup === 'ungrouped'}
                        className={`dir-group-tab ${pickGroup === 'ungrouped' ? 'on' : ''}`}
                        onClick={() => setPickGroup('ungrouped')}
                      >
                        未分组<span className="dir-group-count">{ungroupedDirs.length}</span>
                      </button>
                    )}
                  </div>
                )}
                {visibleDirs.length === 0 ? (
                  <div className="empty">还没有工作目录，点右上角「管理」添加。</div>
                ) : (
                  <div className="pick-grid launch-popover-dirs">
                    {visibleDirs.map((d) => {
                      const index = selectedDirs.indexOf(d)
                      const on = index >= 0
                      return (
                        <button
                          key={d}
                          type="button"
                          className={`pick-card ${on ? 'on' : ''}`}
                          onClick={() => toggleDir(d)}
                          title={d}
                        >
                          <span className="pick-title">{dirBase(d)}</span>
                          <span className="pick-sub">
                            {on ? (index === 0 ? '主项目 · 点击取消' : `子项目 ${index} · 点击取消`) : '点击选择'}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </Popover>
            )}

            {panel === 'cli' && (
              <Popover title="主 CLI" onClose={() => setPanel(null)}>
                <div className="launch-popover-head">
                  <b>主 CLI</b>
                  <span className="hint">
                    {isTeamActive ? `已按团队「${selectedTeam?.name ?? ''}」锁定` : '选择本次会话的主 CLI'}
                  </span>
                  <span className="spacer" />
                  <button type="button" className="oc-btn" onClick={() => void redetect({ force: true })}>
                    重新检测
                  </button>
                  <button type="button" className="oc-btn" onClick={() => { setPanel(null); onNav('run') }}>
                    编辑配置
                  </button>
                </div>
                <ProfileChoiceGrid
                  profiles={cfg.cliConfigs}
                  clis={clis}
                  layout="list"
                  disabled={isTeamActive}
                  selectedIds={effectiveProfileId ? [effectiveProfileId] : []}
                  onChange={(ids) => {
                    if (isTeamActive) return
                    const id = ids[0] ?? ''
                    setPickProfileId(id)
                    patchLaunch({ mainCliId: id })
                  }}
                />
                {mainProfile && mainPermissionOptions.length > 0 && (
                  <div className="main-cli-permission-bar">
                    <span className="perm-label">运行权限</span>
                    <SelectCombo
                      className={`main-permission-select ${currentMainPermission?.dangerous ? 'danger-select' : ''}`}
                      value={mainProfile.permissionMode}
                      title={currentMainPermission?.description}
                      onChange={(val) => updateProfilePermission(mainProfile.id, val)}
                      options={mainPermissionOptions.map((opt) => ({
                        value: opt.id,
                        label: `${opt.label}${opt.dangerous ? '（高危）' : ''}`
                      }))}
                    />
                    {currentMainPermission?.description && (
                      <span className={`perm-desc ${currentMainPermission.dangerous ? 'danger' : ''}`}>
                        {currentMainPermission.description}
                      </span>
                    )}
                  </div>
                )}
              </Popover>
            )}

            {panel === 'notes' && (
              <Popover title="便签" onClose={() => setPanel(null)}>
                <div className="launch-popover-head">
                  <b>便签</b>
                  <span className="hint">
                    {effectiveWorkDir
                      ? `${prefillMode && checkedNoteIds.size > 0 ? '已从便签页带入 · ' : '随本次会话投递 · '}可用 ${availableNotes.length} 条`
                      : '先选择工作目录'}
                  </span>
                  <span className="spacer" />
                  <button type="button" className="oc-btn" onClick={() => { setPanel(null); onNav('notes') }}>
                    管理便签
                  </button>
                </div>
                {availableNotes.length === 0 ? (
                  <div className="empty">
                    {prefillMode && checkedNoteIds.size === 0
                      ? '从便签页带入的便签已不存在，请回到便签页重新选择。'
                      : dirNotes.some((note) => note.kind !== 'remark')
                        ? '该工作目录的便签都已完成了 —— 到「便签」页把状态改回未处理即可再注入。'
                        : dirNotes.length > 0
                          ? '该目录只有备注便签；备注用于说明产出，不能直接当任务执行。'
                          : '该工作目录还没有便签 —— 到「便签」页新建，或直接在输入框里写任务。'}
                  </div>
                ) : (
                  <div className="notes-pick">
                    {availableNotes.map((note) => {
                      const on = checkedNoteIds.has(note.id)
                      const foreign = effectiveWorkDir ? !sameDir(note.workDir, effectiveWorkDir) : false
                      return (
                        <div key={note.id} className={`notes-pick-row ${on ? 'on' : ''}`}>
                          <input
                            type="checkbox"
                            checked={on}
                            aria-label={`选择便签 ${noteTitle(note)}`}
                            onChange={() => toggleNote(note.id)}
                          />
                          <button
                            type="button"
                            className="notes-pick-title"
                            title="点击预览这条便签"
                            onClick={() => setNotePreview(note)}
                          >
                            {noteTitle(note)}
                          </button>
                          {foreign && <span className="hint">原归属：{dirBase(note.workDir)}</span>}
                          <span className="notes-pick-time">{noteStamp(note.createdAt)}</span>
                          <button
                            type="button"
                            className="notes-pick-edit"
                            title="编辑这条便签"
                            aria-label={`编辑便签 ${noteTitle(note)}`}
                            onClick={() => {
                              void window.clichilds.openNoteWindow({
                                noteId: note.id,
                                title: note.title,
                                text: note.content,
                                workDir: note.workDir
                              }).catch((error: unknown) => toastFail(ipcErrorText(error)))
                            }}
                          >
                            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
                              <path d="M11.3 2.7 13.3 4.7 5.9 12.1 3.2 12.8 3.9 10.1z" strokeLinejoin="round" />
                              <path d="M9.9 4.1 11.9 6.1" />
                            </svg>
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )}
              </Popover>
            )}

            {panel === 'mode' && (
              <Popover title="运行方式" onClose={() => setPanel(null)}>
                <div className="launch-popover-head">
                  <b>运行方式</b>
                  <span className="hint">运行方式对本次启动与下次回填生效</span>
                </div>
                <div className="launch-switch-group">
                  <button
                    type="button"
                    className={`launch-switch-pill ${!isFlowActive && !isTeamActive ? 'on' : ''}`}
                    onClick={() => { selectNormalMode(); setPanel(null) }}
                  >
                    <b>普通会话</b>
                    <small>自由对话与分发</small>
                  </button>
                  {flows.map((f) => {
                    const errors = flowValidation.get(f.id) ?? []
                    const hasErr = errors.length > 0
                    return (
                      <button
                        key={f.id}
                        type="button"
                        className={`launch-switch-pill ${pickFlowId === f.id && !hasErr ? 'on' : ''} ${hasErr ? 'missing' : ''}`}
                        disabled={hasErr}
                        title={hasErr ? `不可用：${errors[0]}` : `启用编排「${f.name}」`}
                        onClick={() => { selectFlow(f.id); setPanel(null) }}
                      >
                        <b>{f.name}</b>
                        <small>{hasErr ? '校验未通过' : '自动编排'}</small>
                      </button>
                    )
                  })}
                  {teams.map((team) => {
                    const errors = teamValidation.get(team.id) ?? []
                    const hasErr = errors.length > 0
                    return (
                      <button
                        key={team.id}
                        type="button"
                        className={`launch-switch-pill ${pickTeamId === team.id && !hasErr ? 'on' : ''} ${hasErr ? 'missing' : ''}`}
                        disabled={hasErr}
                        title={hasErr ? `不可用：${errors[0]}` : `启用 CLI 团队「${team.name}」`}
                        onClick={() => { selectTeam(team.id); setPanel(null) }}
                      >
                        <b>{team.name}</b>
                        <small>{hasErr ? '校验未通过' : 'CLI 团队'}</small>
                      </button>
                    )
                  })}
                </div>
              </Popover>
            )}

            {panel === 'advanced' && (
              <Popover title="高级设置" onClose={() => setPanel(null)}>
                <div className="launch-popover-head">
                  <b>子 CLI 任务</b>
                  <span className="hint">
                    {isFlowActive || isTeamActive ? '编排/团队模式下子任务由主 CLI 自主安排' : '普通会话时可预先指定各环节使用的 CLI'}
                  </span>
                </div>
                {!isFlowActive && !isTeamActive ? (
                  <div className="launch-tasks-grid launch-popover-advanced">
                    <TaskSelectionSection
                      title="方案校验"
                      command="myclis-design"
                      hint="可多选"
                      profiles={cfg.cliConfigs}
                      clis={clis}
                      selectedIds={cfg.launch.designCliIds}
                      multiple
                      onChange={(designCliIds) => patchLaunch({ designCliIds })}
                      onPermissionChange={updateProfilePermission}
                    />
                    <TaskSelectionSection
                      title="代码编写"
                      command="myclis-code"
                      hint="可多选；按模块拆分，一个 CLI 一份开发文档"
                      profiles={cfg.cliConfigs}
                      clis={clis}
                      selectedIds={cfg.launch.codeWriterCliIds}
                      multiple
                      onChange={(codeWriterCliIds) => patchLaunch({ codeWriterCliIds })}
                      onPermissionChange={updateProfilePermission}
                    />
                    <TaskSelectionSection
                      title="代码检查"
                      command="myclis-review"
                      hint="可多选"
                      profiles={cfg.cliConfigs}
                      clis={clis}
                      selectedIds={cfg.launch.codeReviewCliIds}
                      multiple
                      onChange={(codeReviewCliIds) => patchLaunch({ codeReviewCliIds })}
                      onPermissionChange={updateProfilePermission}
                    />
                    {cfg.commands.filter((command) => command.enabled && !command.builtinKind).map((command) => (
                      <TaskSelectionSection
                        key={command.id}
                        title={command.name}
                        command={command.name}
                        hint={command.allowChildClis === true
                          ? '可多选；已允许自主调用子 CLI，选择在下次主会话生效'
                          : '可先多选 CLI'}
                        profiles={cfg.cliConfigs}
                        clis={clis}
                        selectedIds={command.childCliIds ?? []}
                        multiple
                        onChange={(childCliIds) => savePatch({
                          commands: cfg.commands.map((item) =>
                            item.id === command.id ? { ...item, childCliIds } : item
                          )
                        })}
                        onPermissionChange={updateProfilePermission}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="empty">当前运行方式不需要手动指定子 CLI。</div>
                )}
              </Popover>
            )}
          </div>
        </div>

        <div className="launch-home-foot">
          {err ? (
            <span className="error">{err}</span>
          ) : (
            <span className="hint">
              {effectiveWorkDir
                ? `${mainProfile?.model || 'CLI 默认模型'} · ${mainLabels?.permissionLabel ?? ''}${
                    currentMainPermission?.description ? ` · ${currentMainPermission.description}` : ''
                  }${extraWorkDirs.length > 0 ? ` · 子项目 ${extraWorkDirs.length} 个` : ''}`
                : '先选择一个工作目录，再开始'}
            </span>
          )}
        </div>
      </div>

      {clis.length === 0 && (
        <LoadingOverlay text="正在检测本机 CLI…" sub="检测完才能挑主 CLI 与子任务 CLI" />
      )}

      {dirManageOpen && (
        <WorkDirManageModal
          cfg={cfg}
          onClose={() => setDirManageOpen(false)}
          onOpenSettings={() => {
            setDirManageOpen(false)
            onNav('dirs')
          }}
        />
      )}

      {attachPreview && (
        <AttachmentPreviewModal
          path={attachPreview}
          workDir={effectiveWorkDir}
          onClose={() => setAttachPreview(null)}
        />
      )}

      {notePreview && (
        <NotePreviewModal
          note={notePreview}
          onClose={() => setNotePreview(null)}
          onEdit={() => {
            void window.clichilds.openNoteWindow({
              noteId: notePreview.id,
              title: notePreview.title,
              text: notePreview.content,
              workDir: notePreview.workDir
            }).catch((error: unknown) => toastFail(ipcErrorText(error)))
            setNotePreview(null)
          }}
        />
      )}
    </div>
  )
}
