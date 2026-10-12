import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { TERMINALS } from '@shared/types'
import type { AppConfig, CliConfig, CliId, CliStatus, TerminalKind, WslStatus } from '@shared/types'
import { profileLabels } from '@shared/profile'
import { adoptConfig, installedClis, refreshCliStatuses, saveConfig, useNotes, useSettings } from '../store'
import {
  buildNotesPrompt,
  noteKindLabel,
  noteStamp,
  noteTitle,
  notesForDir,
  notesShowDone,
  sameDir
} from '../notes'
import type { View } from './AppShell'
import { LoadingOverlay } from './LoadingOverlay'
import { ProfileChoiceGrid } from './ProfileChoiceGrid'
import { ProfilePickerModal } from './ProfilePickerModal'
import { toast } from './ToastHost'

const TERMINAL_LABEL: Record<AppConfig['terminal'], string> = {
  powershell: 'PowerShell',
  wsl: 'WSL'
}

/** onLaunch 的统一签名：启动页与启动弹窗共用同一个面板，也共用这一个回调形状 */
export type LaunchHandler = (
  workDir: string,
  profileId: string,
  cli: CliId,
  initialPrompt?: string,
  noteIds?: string[],
  /** 子项目目录：不在其中执行，只把绝对路径写进提示词，并在任务栏并列展示 */
  extraWorkDirs?: string[]
) => void

interface PanelProps {
  onNav: (v: View) => void
  onLaunch: LaunchHandler
  /** 初始选中的项目（目录行的 + 传来的目录）；不传则用配置里上次的选择 */
  defaultDirs?: string[]
}

/**
 * 启动面板：启动页与目录行「+」弹窗共用同一份内容
 * （选项目、主 CLI、终端、各任务的子 CLI、注入便签，点「启动」进终端）。
 */
export function LaunchPanel({ onNav, onLaunch, defaultDirs }: PanelProps): JSX.Element {
  const { cfg, setCfg, clis, loadError } = useSettings()
  /** 本次选中的项目（按选择顺序）；null = 还没动过，用配置里上次的选择 */
  const [pickDirs, setPickDirs] = useState<string[] | null>(() => {
    if (!defaultDirs) return null
    // 目录行给的目录可能已从配置里删掉：不在选择列表里的不预选，回落到上次的选择
    const kept = defaultDirs.filter((d) => cfg?.workDirs.some((w) => sameDir(w, d)))
    return kept.length > 0 ? kept : null
  })
  const [pickProfileId, setPickProfileId] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  /** 要注入新会话的便签 id；换工作目录就清空 */
  const [checkedNoteIds, setCheckedNoteIds] = useState<Set<string>>(new Set())
  const notes = useNotes()
  const [wsl, setWsl] = useState<WslStatus>({ available: false, distros: [] })
  const [wslChecking, setWslChecking] = useState(false)
  const wslSeq = useRef(0)

  // 换主项目就清空勾选：上一个目录的便签不该跟着注入到新目录的会话里
  const mainDir = pickDirs === null ? (cfg?.launch.workDir ?? '') : (pickDirs[0] ?? '')
  useEffect(() => setCheckedNoteIds(new Set()), [mainDir])

  /**
   * 探测 WSL。force=true 会同步跑一次 wsl.exe（冷启动要几秒，期间整段界面无响应），
   * 所以只在用户明确动作后才用：切到 WSL、点启动；面板进来看缓存就够了。
   * 进程里从没探过时即使 force=false 也会自然完成首次探测。
   */
  const probeWsl = (force: boolean): Promise<WslStatus> => {
    const seq = ++wslSeq.current
    setWslChecking(true)
    return window.clichilds
      .wslStatus(force)
      .then((status) => {
        if (seq === wslSeq.current) setWsl(status)
        if (force && cfg?.terminal === 'wsl' && status.available) {
          void refreshCliStatuses({ terminal: 'wsl', wslDistro: cfg.wslDistro, force: true }).catch(() => undefined)
        }
        return status
      })
      .catch((): WslStatus => ({ available: false, distros: [] }))
      .finally(() => {
        if (seq === wslSeq.current) setWslChecking(false)
      })
  }

  // 进来时先看一眼缓存：重探留给上面的下拉选择 / 点启动 / 设置页刷新按钮
  useEffect(() => {
    void probeWsl(false)
  }, [cfg?.terminal])

  if (loadError) return <div className="empty">加载失败：{loadError}</div>
  if (!cfg) return <LoadingOverlay text="正在加载配置…" sub="读完配置就能选择项目与 CLI" full />

  const chooseTerminal = (terminal: TerminalKind): void => {
    savePatch({ terminal })
    // 切到 WSL 一定要重探：这时才知道机器上现在有没有发行版
    if (terminal === 'wsl') void probeWsl(true)
  }

  const installed = installedClis(clis)
  const dirs = cfg.workDirs.filter((d) => d.trim())
  // 上次选中的项目可能已经在设置页被删掉：不在列表里的直接丢掉
  const savedDirs = cfg.launch.workDirs.filter((d) => dirs.includes(d))
  const selectedDirs = pickDirs ?? savedDirs
  // 主项目 = 第一个选中的，主终端在它里面跑；后面选的都是子项目
  const workDir = selectedDirs[0] ?? ''
  const extraWorkDirs = selectedDirs.slice(1)
  const availableProfiles = cfg.cliConfigs.filter((profile) =>
    installed.some((status) => status.id === profile.cli)
  )
  const savedMainAvailable = availableProfiles.some((profile) => profile.id === cfg.launch.mainCliId)
  const profileId =
    pickProfileId || (savedMainAvailable ? cfg.launch.mainCliId : '') || availableProfiles[0]?.id || ''
  const mainProfile = cfg.cliConfigs.find((profile) => profile.id === profileId)
  const mainLabels = mainProfile ? profileLabels(mainProfile, clis) : undefined
  const cliOk = !!mainProfile && availableProfiles.some((profile) => profile.id === mainProfile.id)
  // 注入列表默认过滤已完成，与浮窗/管理页共用同一个「显示已完成」开关
  const dirNotes = notesForDir(notes, workDir)
  const availableNotes = notesShowDone() ? dirNotes : dirNotes.filter((note) => note.status !== 'done')

  const savePatch = (p: Partial<AppConfig>): void => {
    const next = { ...cfg, ...p }
    setCfg(next)
    setErr('')
    void saveConfig(next)
      // 写盘成功后广播：历史会话栏的目录 / CLI 筛选跟着这里的选择走
      .then(() => adoptConfig(next))
      .catch((e: unknown) => {
        setErr(`保存失败：${e instanceof Error ? e.message : String(e)}`)
      })
  }
  const patchLaunch = (p: Partial<AppConfig['launch']>): void =>
    savePatch({ launch: { ...cfg.launch, ...p } })

  /** 项目卡片点一次选中、再点一次取消；选中的第一个是主项目，后面的是子项目 */
  const toggleDir = (dir: string): void => {
    const next = selectedDirs.includes(dir)
      ? selectedDirs.filter((d) => d !== dir)
      : [...selectedDirs, dir]
    setPickDirs(next)
    patchLaunch({ workDirs: next, workDir: next[0] ?? '' })
  }

  const launch = async (): Promise<void> => {
    setErr('')
    setBusy(true)
    try {
      if (!mainProfile) throw new Error('请选择主 CLI')
      // 选了 WSL 就先真探一次：WSL 可能刚被拉起，别拿启动时的旧结论把启动直接否掉
      if (cfg.terminal === 'wsl') {
        const status = await probeWsl(true)
        if (!status.available) throw new Error('本机还没有可用的 WSL 发行版：先启动 WSL，再点「重新检测」或直接重试')
      }
      // 项目与主 CLI 一起记住，下次进来直接是这次的组合
      const launchConfig = { ...cfg.launch, mainCliId: mainProfile.id, workDir, workDirs: selectedDirs }
      await saveConfig({ ...cfg, launch: launchConfig })
      // 勾选的便签随首条消息投递；不勾就按原来的空启动
      const picked = availableNotes.filter((note) => checkedNoteIds.has(note.id))
      const { text, omitted } = buildNotesPrompt(picked)
      if (omitted > 0) toast(`便签内容过长，已省略 ${omitted} 条`)
      onLaunch(
        workDir,
        mainProfile.id,
        mainProfile.cli,
        text || undefined,
        picked.slice(0, picked.length - omitted).map((note) => note.id),
        extraWorkDirs
      )
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  return (
    <>
      {/* CLI 检测没回来之前主 CLI 一项都没有，给个蒙层说明在等什么 */}
      {clis.length === 0 && (
        <LoadingOverlay text="正在检测本机 CLI…" sub="检测完才能挑主 CLI 与子任务 CLI" />
      )}
      <section className="section">
        <div className="section-head">
          <h2>项目目录</h2>
          <span className="hint">可多选：第一个是主项目（主终端在它里面跑），其余是子项目；再点一次取消选择</span>
          <span className="spacer" />
          <button onClick={() => onNav('run')}>管理</button>
        </div>
        {dirs.length === 0 && <div className="empty">还没有工作目录 —— 到左侧「目录」页添加至少 1 个。</div>}
        <div className="pick-grid">
          {dirs.map((d) => {
            const index = selectedDirs.indexOf(d)
            const on = index >= 0
            return (
              <button
                key={d}
                className={`pick-card ${on ? 'on' : ''}`}
                onClick={() => toggleDir(d)}
                title={d}
              >
                <span className="pick-title">{d}</span>
                <span className="pick-sub">
                  {on
                    ? (index === 0 ? '主项目 · 点击取消' : `子项目 ${index} · 点击取消`)
                    : '点击选择'}
                </span>
              </button>
            )
          })}
        </div>
        {extraWorkDirs.length > 0 && (
          <p className="hint">
            子项目只把绝对路径写进主 CLI 的提示词（{extraWorkDirs.join('、')}），
            不会在它们里面另起终端；任务栏里主项目与子项目下都会列出同一个会话。
          </p>
        )}
      </section>

      <section className="section">
        <div className="section-head">
          <h2>主 CLI</h2>
          <span className="hint">从设置页配置的 CLI 中选择一个</span>
          <span className="spacer" />
          <button onClick={() => onNav('run')}>编辑配置</button>
        </div>
        <ProfileChoiceGrid
          profiles={cfg.cliConfigs}
          clis={clis}
          selectedIds={profileId ? [profileId] : []}
          onChange={(ids) => {
            const id = ids[0] ?? ''
            setPickProfileId(id)
            patchLaunch({ mainCliId: id })
          }}
        />
      </section>

      <section className="section">
        <div className="section-head">
          <h2>终端</h2>
          <span className="hint">主终端与子任务跑在哪个 Shell 里</span>
          <span className="spacer" />
          <button disabled={wslChecking} onClick={() => void probeWsl(true)} title="重新跑一次 wsl.exe，WSL 刚启动时用这个刷新发行版列表">
            {wslChecking ? '检测中…' : '重新检测'}
          </button>
        </div>
        <div className="row">
          <div className="seg">
            {TERMINALS.map((t) => (
              <button
                key={t.id}
                className={cfg.terminal === t.id ? 'on' : ''}
                onClick={() => chooseTerminal(t.id)}
              >
                {t.id === 'wsl' && !wsl.available ? `${t.label}（未检测到）` : t.label}
              </button>
            ))}
          </div>
          {cfg.terminal === 'wsl' && (
            <>
              <label className="field">发行版</label>
              <select
                value={cfg.wslDistro}
                onChange={(e) => savePatch({ wslDistro: e.target.value })}
                title="留空 = 系统默认发行版"
              >
                <option value="">系统默认</option>
                {wsl.distros.map((distro) => (
                  <option key={distro} value={distro}>{distro}</option>
                ))}
              </select>
            </>
          )}
        </div>
        {cfg.terminal === 'wsl' && !wsl.available && (
          <p className="hint">
            还没检测到可用的 WSL 发行版。WSL 已经起来的话点「重新检测」刷新列表；
            也可以直接点「启动」，应用会再探一次（探不到才报错）。
          </p>
        )}
      </section>

      <TaskSelectionSection
        title="方案校验"
        command="myclis-design"
        hint="可多选"
        profiles={cfg.cliConfigs}
        clis={clis}
        selectedIds={cfg.launch.designCliIds}
        multiple
        onChange={(designCliIds) => patchLaunch({ designCliIds })}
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
      />

      {cfg.commands.filter((command) => command.enabled && !command.builtinKind).map((command) => (
        <TaskSelectionSection
          key={command.id}
          title={command.name}
          command={command.name}
          hint={command.allowChildClis === true
            ? '可多选；已允许自主调用子 CLI，选择在下次主会话生效'
            : '可先多选 CLI；未开启「允许自主调用子 CLI」时不会调度，开启后下次主会话生效'}
          profiles={cfg.cliConfigs}
          clis={clis}
          selectedIds={command.childCliIds ?? []}
          multiple
          onChange={(childCliIds) => savePatch({
            commands: cfg.commands.map((item) => item.id === command.id ? { ...item, childCliIds } : item)
          })}
        />
      ))}

      <section className="section">
        <div className="section-head">
          <h2>注入便签</h2>
          <span className="hint">勾选的便签会在会话就绪后作为第一条消息发出</span>
          <span className="spacer" />
          <button onClick={() => onNav('notes')}>管理</button>
        </div>
        {availableNotes.length === 0 ? (
          <div className="empty">
            {dirNotes.length > 0
              ? '该工作目录的便签都已完成了 —— 到「便签」页把状态改回未处理即可再注入。'
              : '该工作目录还没有便签 —— 到左侧「便签」页查看，或在终端里右键加入。'}
          </div>
        ) : (
          <div className="notes-pick">
            {availableNotes.map((note) => {
              const on = checkedNoteIds.has(note.id)
              return (
                <label key={note.id} className={`notes-pick-row ${on ? 'on' : ''}`} title={note.content}>
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={() =>
                      setCheckedNoteIds((old) => {
                        const next = new Set(old)
                        if (next.has(note.id)) next.delete(note.id)
                        else next.add(note.id)
                        return next
                      })
                    }
                  />
                  <span className="notes-pick-title">{noteTitle(note)}</span>
                  <span className={`note-kind ${note.kind}`}>{noteKindLabel(note.kind)}</span>
                  <span className="notes-pick-time">{noteStamp(note.createdAt)}</span>
                </label>
              )
            })}
          </div>
        )}
      </section>

      <div className="launch-actions">
        <div className="launch-sum">
          {workDir && cliOk ? (
            <>
              <b>{mainLabels?.label ?? ''}</b>
              <span className="dim"> · {workDir}</span>
              {extraWorkDirs.length > 0 && (
                <span className="dim"> · 子项目 {extraWorkDirs.length} 个</span>
              )}
              <span className="dim">
                {' · '}
                {mainProfile?.model || 'CLI 默认模型'} · {mainLabels?.permissionLabel ?? ''} ·{' '}
                {TERMINAL_LABEL[cfg.terminal]}
              </span>
            </>
          ) : (
            <span className="hint">请选择至少一个项目与可用的 CLI</span>
          )}
          {err && <span className="error">　{err}</span>}
        </div>
        <button
          className="primary lg"
          disabled={!workDir || !cliOk || busy}
          onClick={() => void launch()}
        >
          {busy ? '启动中…' : '启动 →'}
        </button>
      </div>
    </>
  )
}

interface ModalProps {
  /** 从哪个目录行的 + 打开：默认选中它作为主项目 */
  defaultDir: string
  onNav: (v: View) => void
  onLaunch: LaunchHandler
  onClose: () => void
}

/** 目录行「+」弹的启动弹窗：内容就是启动页主体，默认选中发起的那个目录 */
export function LaunchModal(props: ModalProps): JSX.Element {
  const onClose = props.onClose
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return createPortal(
    <div
      className="picker-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="picker-panel launch-modal-panel" role="dialog" aria-modal="true" aria-label="启动工作台">
        <div className="picker-head">
          <h2>启动工作台</h2>
          <span className="hint">选择项目目录（可多选，第一个为主项目）与主 CLI，点「启动」进入嵌入式终端</span>
          <span className="spacer" />
          <button type="button" onClick={onClose} aria-label="关闭启动弹窗">✕</button>
        </div>
        <div className="picker-body">
          <LaunchPanel
            onNav={props.onNav}
            onLaunch={props.onLaunch}
            defaultDirs={[props.defaultDir]}
          />
        </div>
      </div>
    </div>,
    document.body
  )
}

function TaskSelectionSection(props: {
  title: string
  command: string
  hint: string
  profiles: CliConfig[]
  clis: CliStatus[]
  selectedIds: string[]
  multiple?: boolean
  onChange: (ids: string[]) => void
}): JSX.Element {
  const [picking, setPicking] = useState(false)
  const remove = (id: string): void => props.onChange(props.selectedIds.filter((x) => x !== id))
  return (
    <section className="section">
      <div className="section-head">
        <h2>{props.title}</h2>
        <span className="hint">{props.multiple ? `${props.hint}；取消勾选即移除` : props.hint}</span>
        <span className="spacer" />
        <button className="add" onClick={() => setPicking(true)}>
          + 添加 CLI
        </button>
      </div>
      {props.selectedIds.length === 0 ? (
        <div className="hint">点「+ 添加 CLI」添加</div>
      ) : (
        <div className="selected-list">
          {props.selectedIds.map((id, i) => {
            const profile = props.profiles.find((item) => item.id === id)
            if (!profile) return null
            const { permissionLabel, label } = profileLabels(profile, props.clis)
            // 没装上的留着可取消，但要让人看出来它这会儿跑不了
            const missing = !props.clis.find((item) => item.id === profile.cli)?.installed
            return (
              <div key={id} className={`selected-row${missing ? ' missing' : ''}`}>
                {/* 只按勾选注入：取消勾选就等于从这里移除，不用再点删除 */}
                <input
                  type="checkbox"
                  checked
                  title="取消勾选即从本命令移除"
                  aria-label={`取消勾选 ${label}`}
                  onChange={() => remove(id)}
                />
                <span className="seq">{i + 1}</span>
                <b>{label}</b>
                <small>
                  {profile.model || '默认模型'} · {permissionLabel}
                  {missing ? ' · 未检测到' : ''}
                </small>
              </div>
            )
          })}
        </div>
      )}
      {picking && (
        <ProfilePickerModal
          title={props.title}
          command={props.command}
          profiles={props.profiles}
          clis={props.clis}
          selectedIds={props.selectedIds}
          multiple={!!props.multiple}
          onCommit={(ids) => {
            props.onChange(ids)
            setPicking(false)
          }}
          onClose={() => setPicking(false)}
        />
      )}
    </section>
  )
}
