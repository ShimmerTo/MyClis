import { useCallback, useEffect, useRef, useState } from 'react'
import { DEFAULT_NOTES_DIR } from '@shared/types'
import type { Note } from '@shared/types'
import { applyTheme, useSettings } from '../store'
import { toast } from '../components/ToastHost'
import { ProfileChoiceGrid } from '../components/ProfileChoiceGrid'
import { buildNotesPrompt, sameDir } from '../notes'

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
  const workDirs = props.dirs.filter((dir) => dir.trim() && !sameDir(dir, DEFAULT_NOTES_DIR))
  const [workDir, setWorkDir] = useState(() =>
    workDirs.find((dir) => sameDir(dir, props.note.workDir)) ?? workDirs[0] ?? '')
  const [profileId, setProfileId] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  // 配置与检测结果都是异步来的：两边都到齐（或确实没有）才定默认档案
  useEffect(() => {
    if (!cfg || profileId) return
    const available = cfg.cliConfigs.filter((profile) => clis.some((cli) => cli.id === profile.cli && cli.installed))
    setProfileId(available.find((profile) => profile.id === cfg.launch.mainCliId)?.id ?? available[0]?.id ?? '')
  }, [cfg, clis, profileId])

  const profile = cfg?.cliConfigs.find((item) => item.id === profileId)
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
      await window.clichilds.sessionStart({ workDir, profileId: profile.id, initialPrompt: text, noteIds })
      toast('已发送到 CLI，请到主窗口查看终端')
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
            <h2>工作目录</h2>
            <span className="hint">主终端在该目录运行</span>
          </div>
          {workDirs.length === 0 ? (
            <div className="empty">还没有工作目录 —— 到主窗口的「目录」页添加至少 1 个。</div>
          ) : (
            <select value={workDir} disabled={busy} onChange={(event) => setWorkDir(event.target.value)}>
              {workDirs.map((dir) => <option key={dir} value={dir}>{dir}</option>)}
            </select>
          )}
        </section>
        <section className="section">
          <div className="section-head">
            <h2>主 CLI</h2>
            <span className="hint">只选一个</span>
          </div>
          {cfg ? <ProfileChoiceGrid profiles={cfg.cliConfigs} clis={clis}
            selectedIds={profileId ? [profileId] : []} onChange={(ids) => setProfileId(ids[0] ?? '')} /> :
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
  const latest = useRef<Draft | null>(null)
  latest.current = draft
  const body = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    void window.clichilds.configGet()
      .then((cfg) => {
        applyTheme(cfg.theme)
        const list = cfg.workDirs.filter((dir) => dir.trim())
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
      .then(({ text }) => {
        if (!text) return
        setDraft({ title: titleOf(text), content: text, workDir: readNoteDir(), noteId: null, saved: null })
      })
      .catch(() => undefined)
    // 窗口已经开着时又收集到新的正文：接到现有草稿末尾，标题不动
    const off = window.clichilds.onNoteWindowDraft(({ text }) => {
      setDraft((current) => current
        ? { ...current, content: current.content ? `${current.content}\n${text}` : text }
        : { title: titleOf(text), content: text, workDir: readNoteDir(), noteId: null, saved: null })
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
      if (current.noteId && current.saved) {
        await window.clichilds.notesUpdate({ id: current.noteId, title: current.title, content: current.content })
        const saved = { ...current.saved, title: current.title, content: current.content }
        setDraft({ ...current, saved })
        toast('已更新便签')
        return saved
      }
      const note = await window.clichilds.notesAdd({
        workDir: current.workDir,
        kind: 'text',
        content: current.content,
        title: current.title
      })
      setDraft({ ...current, noteId: note.id, saved: note })
      toast(`已保存到便签：${note.title}`)
      return note
    } catch (error) {
      toast(errorText(error))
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

  /** 固定在前台：开关状态由主进程记住，窗口关了再开还在 */
  const togglePin = (next: boolean): void => {
    setPinned(next)
    void window.clichilds.noteWindowPin({ pinned: next })
      .then(setPinned)
      .catch(() => {
        setPinned(!next)
        toast('设置「固定在前台」失败')
      })
  }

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
      <div className="row">
        <label className="field" htmlFor="note-window-dir">工作目录</label>
        <select
          id="note-window-dir"
          value={current.workDir}
          // 换目录后那条已经存过也搬不过去（notesUpdate 不改归属），下次 Ctrl+S 在新目录另存一条
          onChange={(event) => {
            const dir = event.target.value
            writeNoteDir(dir)
            patch({ workDir: dir, noteId: null, saved: null })
          }}
        >
          <option value={DEFAULT_NOTES_DIR}>默认便签</option>
          {dirs.map((dir) => <option key={dir} value={dir}>{dir}</option>)}
        </select>
        <span className="spacer" />
        <label className="note-window-pin" title="打开后便签窗口会一直浮在其他窗口前面">
          <input type="checkbox" checked={pinned} onChange={(event) => togglePin(event.target.checked)} />固定在前台
        </label>
      </div>
      <div className="row">
        <label className="field" htmlFor="note-window-title">标题</label>
        <input
          id="note-window-title"
          value={current.title}
          onChange={(event) => patch({ title: event.target.value })}
        />
      </div>
      <textarea
        ref={body}
        className="prompt-area note-window-body"
        spellCheck={false}
        value={current.content}
        onChange={(event) => patch({ content: event.target.value })}
      />
      <div className="note-window-foot">
        <span className="hint">Ctrl+S 保存（不关窗口） · 关掉窗口丢弃没保存的改动</span>
        <span className="spacer" />
        <button type="button" disabled={saving} aria-busy={saving} onClick={() => void save()}>
          {saving ? '保存中…' : '保存'}
        </button>
        <button type="button" className="primary" disabled={saving} onClick={() => void sendToCli()}>
          发送到 CLI 执行
        </button>
      </div>
      {send && <SendPanel note={send} dirs={dirs} onClose={() => setSend(null)} />}
    </div>
  )
}
