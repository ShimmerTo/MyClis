import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_NOTES_DIR } from '@shared/types'
import type { Note } from '@shared/types'
import { validateFlow } from '@shared/flow'
import { validateTeam } from '@shared/team'
import { applyTheme, useSettings } from '../store'
import { toast, toastOk, toastFail } from '../components/ToastHost'
import { ProfileChoiceGrid } from '../components/ProfileChoiceGrid'
import { IconCopyPath } from '../components/NoteItem'
import { MarkdownView } from '../components/MarkdownView'
import { SelectCombo } from '../components/SelectCombo'
import { buildNotesPrompt, markdownImagePath, noteTaskName, sameDir, sortWorkDirs } from '../notes'

/** 便签窗口里的草稿：noteId 为空 = 还没落盘，Ctrl+S 时新建 */
interface Draft {
  title: string
  content: string
  workDir: string
  noteId: string | null
  /** 落盘后的便签：发送到 CLI 时要带 id 与归属 */
  saved: Note | null
}

const TITLE_MAX = 30

const DIR_KEY = 'myclis.note-window-dir'

/** 上次选的「工作目录」：便签窗口每次都是新建的，靠它把选择带回下一次 */
function readNoteDir(): string {
  try {
    return window.localStorage.getItem(DIR_KEY) || DEFAULT_NOTES_DIR
  } catch {
    return DEFAULT_NOTES_DIR
  }
}

function writeNoteDir(dir: string): void {
  try {
    window.localStorage.setItem(DIR_KEY, dir)
  } catch {
    // 存不下就只在本次窗口里记住，不影响使用
  }
}

/** 标题默认取正文首个非空行，超出截断（存盘上限另由主进程兜） */
function titleOf(text: string): string {
  const line = text.split(/\r?\n/).find((item) => item.trim()) ?? ''
  return line.trim().slice(0, TITLE_MAX)
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i,
    ''
  )
}

/**
 * 「发送到 CLI 执行」的选参弹窗：在哪个工作目录、用哪个主 CLI 跑这条便签。
 * 只有一条便签，不做勾选区——选中即发送当前这条。
 */
function SendPanel(props: { note: Note; dirs: string[]; onClose: () => void }): JSX.Element {
  const { cfg, clis } = useSettings()
  const workDirs = sortWorkDirs(props.dirs.filter((dir) => dir.trim() && !sameDir(dir, DEFAULT_NOTES_DIR)))
  const [workDir, setWorkDir] = useState(() =>
    workDirs.find((dir) => sameDir(dir, props.note.workDir)) ?? workDirs[0] ?? '')
  const [profileId, setProfileId] = useState('')
  const [pickFlowId, setPickFlowId] = useState('')
  const [pickTeamId, setPickTeamId] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const flows = useMemo(() => cfg?.flows ?? [], [cfg])
  const teams = useMemo(() => cfg?.teams ?? [], [cfg])
  const flowValidation = useMemo(() => {
    const cliIds = cfg?.cliConfigs.map((item) => item.id) ?? []
    return new Map(flows.map((flow) => [flow.id, validateFlow(flow, { cliIds })]))
  }, [flows, cfg?.cliConfigs])
  const teamValidation = useMemo(() => {
    const profileIds = cfg?.cliConfigs.map((item) => item.id) ?? []
    return new Map(teams.map((team) => [team.id, validateTeam(team, { profileIds })]))
  }, [teams, cfg?.cliConfigs])
  const selectedFlow = flows.find((flow) => flow.id === pickFlowId)
  const selectedFlowErrors = selectedFlow ? flowValidation.get(selectedFlow.id) ?? [] : []
  const isFlowActive = Boolean(selectedFlow && selectedFlowErrors.length === 0)
  const selectedTeam = teams.find((team) => team.id === pickTeamId)
  const selectedTeamErrors = selectedTeam ? teamValidation.get(selectedTeam.id) ?? [] : []
  const isTeamActive = Boolean(selectedTeam && selectedTeamErrors.length === 0)
  // 团队模式锁定主 CLI；普通会话与编排会话都用这里选中的档案
  const effectiveProfileId =
    isTeamActive && selectedTeam?.mainProfileId ? selectedTeam.mainProfileId : profileId

  // 配置与检测结果都是异步来的：两边都到齐（或确实没有）才定默认档案
  useEffect(() => {
    if (!cfg || profileId) return
    const available = cfg.cliConfigs.filter((profile) => clis.some((cli) => cli.id === profile.cli && cli.installed))
    setProfileId(available.find((profile) => profile.id === cfg.launch.mainCliId)?.id ?? available[0]?.id ?? '')
  }, [cfg, clis, profileId])

  const profile = cfg?.cliConfigs.find((item) => item.id === effectiveProfileId)
  const installed = !!profile && !!clis.find((cli) => cli.id === profile.cli)?.installed
  const ready = !!workDir.trim() && !!profile && installed && !busy

  const start = async (): Promise<void> => {
    if (!ready || !profile) {
      setErr(!workDir.trim() ? '请选择工作目录' : '请选择已安装的主 CLI')
      return
    }
    setBusy(true)
    setErr('')
    try {
      const { text } = buildNotesPrompt([props.note], true)
      // 便签归属不在执行目录下时不能带 noteIds：主进程按归属校验，跨目录只放行主窗口发起的请求
      const noteIds = sameDir(props.note.workDir, workDir) ? [props.note.id] : undefined
      await window.clichilds.sessionStart({
        workDir,
        profileId: profile.id,
        initialPrompt: text,
        flowTask: isFlowActive ? noteTaskName(props.note) : undefined,
        noteIds,
        flowId: isFlowActive ? selectedFlow?.id : undefined,
        teamId: isTeamActive ? selectedTeam?.id : undefined
      })
      toastOk('已发送到 CLI，请到主窗口查看终端')
      props.onClose()
    } catch (error) {
      setErr(errorText(error))
      setBusy(false)
    }
  }

  return <div className="picker-overlay" onMouseDown={(event) => {
    if (event.target === event.currentTarget && !busy) props.onClose()
  }}>
    <div className="picker-panel" role="dialog" aria-modal="true" aria-label="发送到 CLI 执行">
      <div className="picker-head">
        <h2>发送到 CLI 执行</h2>
        <span className="hint">这条便签会作为第一条任务发给新会话</span>
      </div>
      <div className="picker-body">
        <section className="section">
          <div className="section-head">
            <h2>编排方式</h2>
            <span className="hint">
              {isTeamActive
                ? `已启用 CLI 团队「${selectedTeam!.name}」`
                : isFlowActive
                  ? `已启用「${selectedFlow!.name}」，主 CLI 在下方选择`
                  : '默认普通会话；也可直接按已保存的编排或 CLI 团队执行'}
            </span>
          </div>
          <div className="launch-switch-group">
            <button
              type="button"
              className={`launch-switch-pill ${!isFlowActive && !isTeamActive ? 'on' : ''}`}
              disabled={busy}
              onClick={() => {
                setPickFlowId('')
                setPickTeamId('')
              }}
            >
              <b>普通会话</b>
              <small>自由对话与分发</small>
            </button>
            {flows.map((flow) => {
              const errors = flowValidation.get(flow.id) ?? []
              const hasErr = errors.length > 0
              return (
                <button
                  key={flow.id}
                  type="button"
                  className={`launch-switch-pill ${pickFlowId === flow.id && !hasErr ? 'on' : ''} ${hasErr ? 'missing' : ''}`}
                  disabled={busy || hasErr}
                  title={hasErr ? `不可用：${errors[0]}` : `启用编排「${flow.name}」`}
                  onClick={() => {
                    setPickTeamId('')
                    setPickFlowId(flow.id)
                  }}
                >
                  <b>{flow.name}</b>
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
                  disabled={busy || hasErr}
                  title={hasErr ? `不可用：${errors[0]}` : `启用 CLI 团队「${team.name}」`}
                  onClick={() => {
                    setPickFlowId('')
                    setPickTeamId(team.id)
                  }}
                >
                  <b>{team.name}</b>
                  <small>{hasErr ? '校验未通过' : 'CLI 团队'}</small>
                </button>
              )
            })}
          </div>
        </section>
        <section className="section">
          <div className="section-head">
            <h2>工作目录</h2>
            <span className="hint">主终端在该目录运行</span>
          </div>
          {workDirs.length === 0 ? (
            <div className="empty">还没有工作目录 —— 到主窗口的「目录」页添加至少 1 个。</div>
          ) : (
            <SelectCombo
              value={workDir}
              disabled={busy}
              onChange={(val) => setWorkDir(val)}
              options={workDirs.map((dir) => ({ value: dir, label: dir }))}
            />
          )}
        </section>
        <section className="section">
          <div className="section-head">
            <h2>主 CLI</h2>
            <span className="hint">
              {isTeamActive ? '已按团队锁定' : isFlowActive ? '编排会话的主 CLI 由这里选择（负责总结与归档）' : '只选一个'}
            </span>
          </div>
          {cfg ? <ProfileChoiceGrid profiles={cfg.cliConfigs} clis={clis}
            selectedIds={effectiveProfileId ? [effectiveProfileId] : []}
            onChange={(ids) => {
              if (isTeamActive) return
              setProfileId(ids[0] ?? '')
            }} /> :
            <div className="empty">正在读取 CLI 配置…</div>}
        </section>
        {props.note.workDir && !sameDir(props.note.workDir, workDir) && workDir &&
          <p className="hint">这条便签存于「{props.note.workDir === DEFAULT_NOTES_DIR ? '默认便签' : props.note.workDir}」，不在执行目录下，执行后不会回写便签状态。</p>}
      </div>
      <div className="picker-foot">
        {err ? <span className="error">{err}</span> : <span className="hint">启动后主窗口会打开这个终端</span>}
        <span className="spacer" />
        <button type="button" disabled={busy} onClick={props.onClose}>取消</button>
        <button type="button" className="primary" disabled={!ready} onClick={() => void start()}>
          {busy ? '启动中…' : '启动'}
        </button>
      </div>
    </div>
  </div>
}

/**
 * 便签窗口的整页内容（独立 BrowserWindow，hash 为 #/note 时进这里）。
 * 只有窗口自带的 ✕ 能关掉它，关掉即丢弃没保存的改动；
 * Ctrl+S 保存但不关窗口，之后还能接着改、接着保存同一条。
 */
export default function NoteEditorPage(): JSX.Element {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [dirs, setDirs] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [send, setSend] = useState<Note | null>(null)
  /** 编辑框按 Markdown 处理：编辑与预览二选一，预览里图片直接显示 */
  const [view, setView] = useState<'edit' | 'preview'>('edit')
  const latest = useRef<Draft | null>(null)
  latest.current = draft
  const body = useRef<HTMLTextAreaElement>(null)
  const resolveImage = useMemo(
    () => (src: string) =>
      window.clichilds.notesInlineImage({ src, workDir: draft?.workDir }).then((result) => result.dataUrl),
    [draft?.workDir]
  )

  useEffect(() => {
    void window.clichilds.configGet()
      .then((cfg) => {
        applyTheme(cfg.theme, cfg.palette)
        setPinned(cfg.notes.windowPinned === true)
        const list = sortWorkDirs(cfg.workDirs.filter((dir) => dir.trim()))
        setDirs(list)
        // 上次选的目录可能已经被删掉了：不在清单里就回到默认便签，不然下拉会选到空值
        const saved = readNoteDir()
        if (saved !== DEFAULT_NOTES_DIR && !list.includes(saved)) {
          writeNoteDir(DEFAULT_NOTES_DIR)
          setDraft((current) => current ? { ...current, workDir: DEFAULT_NOTES_DIR, noteId: null, saved: null } : current)
        }
      })
      .catch(() => undefined)
    // 主进程在页面就绪前攒着的正文：这里取走，取不到就是手动开的空窗口
    void window.clichilds.takeNoteDraft()
      .then(async (payload) => {
        if (!payload || (!payload.text && !payload.workDir && !payload.noteId && !payload.title)) return
        const targetDir = payload.workDir || readNoteDir()
        let savedNote: Note | null = null
        if (payload.noteId) {
          try {
            const list = await window.clichilds.notesList()
            savedNote = list.find((n) => n.id === payload.noteId) ?? null
          } catch {
            savedNote = null
          }
        }
        setDraft({
          title: payload.title ?? (savedNote ? savedNote.title : titleOf(payload.text || '')),
          content: payload.text ?? (savedNote ? savedNote.content : ''),
          workDir: savedNote ? savedNote.workDir : targetDir,
          noteId: payload.noteId ?? null,
          saved: savedNote
        })
      })
      .catch(() => undefined)
    // 窗口已经开着时又推过来新的草稿或打开新的便签
    const off = window.clichilds.onNoteWindowDraft(async (payload) => {
      if (payload.noteId) {
        let savedNote: Note | null = null
        try {
          const list = await window.clichilds.notesList()
          savedNote = list.find((n) => n.id === payload.noteId) ?? null
        } catch {
          savedNote = null
        }
        setDraft({
          title: payload.title ?? (savedNote ? savedNote.title : titleOf(payload.text || '')),
          content: payload.text ?? (savedNote ? savedNote.content : ''),
          workDir: savedNote ? savedNote.workDir : (payload.workDir || readNoteDir()),
          noteId: payload.noteId,
          saved: savedNote
        })
        return
      }
      setDraft((current) => {
        if (!current) {
          return {
            title: payload.title ?? titleOf(payload.text || ''),
            content: payload.text || '',
            workDir: payload.workDir || readNoteDir(),
            noteId: null,
            saved: null
          }
        }
        const nextContent = payload.text ? (current.content ? `${current.content}\n${payload.text}` : payload.text) : current.content
        const nextDir = !current.noteId && payload.workDir ? payload.workDir : current.workDir
        return { ...current, content: nextContent, workDir: nextDir }
      })
    })
    // 打开窗口就落在正文上：多数时候是直接往里贴内容或接着上一条写
    body.current?.focus()
    return off
  }, [])

  /** 保存（Ctrl+S 或点保存）：已落盘就更新，没落盘就新建；返回落盘后的便签，失败返回 null */
  const save = useCallback(async (): Promise<Note | null> => {
    const current = latest.current
    if (!current || saving) return null
    if (!current.title.trim() && !current.content.trim()) {
      toast('标题和正文都空着，没什么可保存')
      return null
    }
    setSaving(true)
    try {
      if (current.noteId) {
        await window.clichilds.notesUpdate({ id: current.noteId, title: current.title, content: current.content })
        const saved: Note = current.saved
          ? { ...current.saved, title: current.title, content: current.content, updatedAt: Date.now() }
          : {
              id: current.noteId,
              title: current.title,
              content: current.content,
              workDir: current.workDir,
              kind: 'text',
              status: 'todo',
              createdAt: Date.now(),
              updatedAt: Date.now()
            }
        setDraft({ ...current, saved })
        toastOk('已更新便签')
        return saved
      }
      const note = await window.clichilds.notesAdd({
        workDir: current.workDir,
        kind: 'text',
        content: current.content,
        title: current.title
      })
      setDraft({ ...current, noteId: note.id, saved: note })
      toastOk(`已保存到便签：${note.title}`)
      return note
    } catch (error) {
      toastFail(errorText(error))
      return null
    } finally {
      setSaving(false)
    }
  }, [saving])

  /** 发送到 CLI：先落盘（没 id 就带不进会话的便签关联），再挑目录与 CLI */
  const sendToCli = useCallback(async (): Promise<void> => {
    const current = latest.current
    if (!current || saving) return
    if (!current.title.trim() && !current.content.trim()) {
      toast('标题和正文都空着，没什么可发送')
      return
    }
    const note = await save()
    if (note) setSend(note)
  }, [save, saving])

  /** 复制文件地址：将便签导出临时 Markdown 文件并复制其绝对路径 */
  const copyFilePath = useCallback(async (): Promise<void> => {
    const current = latest.current
    if (!current?.content?.trim() && !current?.title?.trim()) {
      toastFail('标题和正文都空着，无法复制文件地址')
      return
    }
    try {
      const { path } = await window.clichilds.notesExportTempFile({
        title: current.title,
        content: current.content
      })
      await navigator.clipboard.writeText(path)
      toastOk('已复制文件地址')
    } catch {
      toastFail('复制文件地址失败')
    }
  }, [])

  /** 固定在前台：开关状态由主进程记住，窗口关了再开还在 */
  const togglePin = (next: boolean): void => {
    setPinned(next)
    void window.clichilds.noteWindowPin({ pinned: next })
      .then(setPinned)
      .catch(() => {
        setPinned(!next)
        toastFail('设置「固定在前台」失败')
      })
  }

  /** 插入或追加图片路径到正文，前后以空格分隔 */
  const insertImagePath = useCallback((imagePath: string) => {
    const el = body.current
    if (el && document.activeElement === el) {
      const start = el.selectionStart ?? el.value.length
      const end = el.selectionEnd ?? el.value.length
      const val = el.value
      const before = val.slice(0, start)
      const after = val.slice(end)
      const leadSpace = before.length > 0 && !/[\s\n]$/.test(before) ? ' ' : ''
      const trailSpace = after.length > 0 && !/^[\s\n]/.test(after) ? ' ' : ''
      const insert = `${leadSpace}${markdownImagePath(imagePath)}${trailSpace}`
      const nextContent = `${before}${insert}${after}`
      setDraft((cur) => {
        const base = cur ?? { title: '', content: '', workDir: readNoteDir(), noteId: null, saved: null }
        const nextTitle = base.title.trim() ? base.title : '截图'
        return { ...base, title: nextTitle, content: nextContent }
      })
      const newPos = start + insert.length
      requestAnimationFrame(() => {
        el.focus()
        el.setSelectionRange(newPos, newPos)
      })
    } else {
      setDraft((cur) => {
        const base = cur ?? { title: '', content: '', workDir: readNoteDir(), noteId: null, saved: null }
        const prev = base.content.trim()
        const nextContent = prev
          ? `${prev}\n${markdownImagePath(imagePath)}`
          : markdownImagePath(imagePath)
        const nextTitle = base.title.trim() ? base.title : '截图'
        return { ...base, title: nextTitle, content: nextContent }
      })
      requestAnimationFrame(() => {
        body.current?.focus()
      })
    }
    toastOk('已保存截图并粘贴路径')
  }, [])

  /** 监听粘贴事件：若剪贴板内有图片，优先自动存盘并把绝对路径填入正文框 */
  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      void window.clichilds.notesSaveImage().then((imagePath) => {
        if (!imagePath) return
        event.preventDefault()
        event.stopPropagation()
        insertImagePath(imagePath)
      }).catch(() => undefined)
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [insertImagePath])

  // Ctrl+S 保存但不关窗口：整页监听，焦点在标题或正文里都认
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 's' || !(event.ctrlKey || event.metaKey)) return
      event.preventDefault()
      void save()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [save])

  const start = (): Draft => draft ?? { title: '', content: '', workDir: readNoteDir(), noteId: null, saved: null }
  const patch = (next: Partial<Draft>): void => setDraft({ ...start(), ...next })
  const current = start()

  return (
    <div className="note-window">
      {/* 自绘标题栏：设计稿 05 的 winbar 形态。窗口本体仍由 Electron 管理，这里只画外观 */}
      <div className="note-winbar">
        <span className="note-winbar-icon" aria-hidden="true">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 3h9l5 5v13H6z" /><path d="M15 3v5h5" /><path d="M9 12h8M9 16h5" />
          </svg>
        </span>
        <span className="note-winbar-name">便签 · {current.title || '未命名便签'}</span>
        <span className="note-winbar-chip">{current.noteId ? '已保存' : '草稿'}</span>
        <span className="spacer" />
        <label className="note-winbar-pin" title="打开后便签窗口会一直浮在其他窗口前面">
          <input type="checkbox" checked={pinned} onChange={(event) => togglePin(event.target.checked)} />
          <span className="note-win-switch" aria-hidden="true" />
          窗口置顶
        </label>
      </div>

      {/* 工具条：工作目录、正文模式分段、复制文件地址（全部是既有功能，只换排布） */}
      <div className="note-wintoolbar">
        <label className="field" htmlFor="note-window-dir">工作目录</label>
        <SelectCombo
          id="note-window-dir"
          value={current.workDir}
          // 换目录后那条已经存过也搬不过去（notesUpdate 不改归属），下次 Ctrl+S 在新目录另存一条
          onChange={(dir) => {
            writeNoteDir(dir)
            patch({ workDir: dir, noteId: null, saved: null })
          }}
          options={[
            { value: DEFAULT_NOTES_DIR, label: '默认便签' },
            ...dirs.map((dir) => ({ value: dir, label: dir }))
          ]}
        />
        <span className="note-wintoolbar-vdiv" />
        <div className="note-window-view" role="tablist" aria-label="正文模式">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'edit'}
            className={view === 'edit' ? 'on' : ''}
            onClick={() => setView('edit')}
          >
            编辑
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'preview'}
            className={view === 'preview' ? 'on' : ''}
            onClick={() => setView('preview')}
          >
            预览
          </button>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="note-act-btn"
          disabled={saving}
          onClick={() => void copyFilePath()}
          title="复制文件地址"
          aria-label="复制文件地址"
        >
          <IconCopyPath />
        </button>
      </div>

      <div className="note-win-title-row">
        <input
          id="note-window-title"
          className="note-win-title"
          value={current.title}
          placeholder="给这张便签起个标题"
          onChange={(event) => patch({ title: event.target.value })}
        />
      </div>

      {view === 'preview' ? (
        <div className="note-window-preview oc-bubble">
          {current.content.trim() ? (
            <MarkdownView text={current.content} softBreaks inlineImages resolveImage={resolveImage} zoomable />
          ) : (
            <span className="hint">正文为空，切回编辑写点内容</span>
          )}
        </div>
      ) : (
        <textarea
          ref={body}
          className="prompt-area note-window-body"
          spellCheck={false}
          value={current.content}
          onChange={(event) => patch({ content: event.target.value })}
        />
      )}
      <div className="note-window-foot">
        <span className="hint">Ctrl+S 保存（不关窗口） · 关掉窗口丢弃没保存的改动</span>
        <span className="spacer" />
        <span className="note-win-saved">{current.noteId ? '已保存' : '未保存'}</span>
        <button type="button" disabled={saving} aria-busy={saving} onClick={() => void save()}>
          {saving ? '保存中…' : '保存'}
        </button>
        <button type="button" className="primary" disabled={saving} onClick={() => void sendToCli()}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4" /></svg>
          发送到 CLI 执行
        </button>
      </div>
      {send && <SendPanel note={send} dirs={dirs} onClose={() => setSend(null)} />}
    </div>
  )
}
