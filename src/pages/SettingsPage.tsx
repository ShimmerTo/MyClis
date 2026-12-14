import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  THEMES,
  CHILD_TIMEOUT_MAX_MINUTES,
  CHILD_TIMEOUT_MIN_MINUTES,
  DOCK_EXPAND_MODES,
  PANE_COLUMNS_MIN,
  PANE_COLUMNS_MAX,
  DEFAULT_POLL_INTERVAL_MINUTES,
  POLL_INTERVAL_MIN_MINUTES,
  POLL_INTERVAL_MAX_MINUTES,
  REVIEWER_HEIGHT_MIN,
  REVIEWER_HEIGHT_MAX,
  REVIEWER_LAYOUTS,
  REVIEWER_WIDTH_MIN,
  REVIEWER_WIDTH_MAX,
  TERMINALS,
  UI_ZOOM_MIN,
  UI_ZOOM_MAX,
  UI_ZOOM_DEFAULT
} from '@shared/types'
import type { AppConfig, CommandConfig, GitTab, TerminalKind, ThemeKind, WslStatus } from '@shared/types'
import { applyTheme, saveConfig, useSettings, waitForConfigSaves } from '../store'
import { CliManagement, WslNodeRow } from '../components/CliManagement'
import { DataDirectorySettings } from '../components/DataDirectorySettings'
import { LoadingOverlay } from '../components/LoadingOverlay'
import { toastFail } from '../components/ToastHost'
import { UpdateCard } from '../components/UpdateCard'
import { CliConfigListEditor, CliModelsEditor, PalettePicker, Section, WorkDirsEditor } from '../components/SettingsSections'
import type { WorkDirsEditorHandle } from '../components/SettingsSections'
import { CommandsPanel } from '../components/CommandsPanel'
import { DirChangesPane } from '../components/DirChangesPane'
import { CliTeamPage, FlowPage } from '../components/flow'
import { SelectCombo } from '../components/SelectCombo'

/** 记录上次选中的 CLI 页 tab，跨次进入保持 */
let lastSelectedCliTab: 'cli' | 'flow' | 'team' = 'cli'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'

interface Props {
  view: Extract<View, 'dirs' | 'run' | 'ui' | 'commands'>
  onNav: (v: View) => void
  onOpenTerminal?: (dir: string) => void
}

/** 界面设置左分区导航：id 与右栏分区锚点一一对应，只做定位，不参与任何配置读写 */
const UI_SECTIONS: { id: string; label: string }[] = [
  { id: 'ui-theme', label: '皮肤' },
  { id: 'ui-zoom', label: '界面缩放' },
  { id: 'ui-palette', label: '主题色' },
  { id: 'ui-statusbar', label: '状态栏' },
  { id: 'ui-output', label: '输出栏' },
  { id: 'ui-terminal', label: '终端' },
  { id: 'ui-dock', label: '终端侧边栏' },
  { id: 'ui-reviewer', label: '子任务窗口布局' },
  { id: 'ui-poll', label: '主 CLI 轮询' },
  { id: 'ui-timeout', label: '子任务超时' },
  { id: 'ui-power', label: '电源' },
  { id: 'ui-hooks', label: '任务上报' },
  { id: 'ui-window', label: '窗口' },
  { id: 'ui-notes', label: '便签' },
  { id: 'ui-datadir', label: '数据目录' },
  { id: 'ui-update', label: '版本更新' }
]

/** 尺寸输入框：边打边夹到合法区间，中间态（空、超范围）不会触发保存失败 */
function clampNum(value: string, fallback: number, min: number, max: number): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.round(Math.min(max, Math.max(min, parsed)))
}

function saveErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
}

export default function SettingsPage({ view, onNav, onOpenTerminal }: Props): JSX.Element {
  const { cfg, setCfg, clis, redetect, loadError } = useSettings()
  const [saveError, setSaveError] = useState('')
  const [saveOk, setSaveOk] = useState(false)
  const [cliChecking, setCliChecking] = useState(false)
  /** 目录卡片点 Git 图标进的变更页：非空时「目录」页改铺这个目录的 git 变更；tab 为入口直达页卡 */
  const [changesTarget, setChangesTarget] = useState<{ dir: string; tab?: GitTab } | null>(null)
  const changesDir = changesTarget?.dir ?? null
  /** 超时输入框的草稿：输入过程中先不动配置，失焦/回车时才夹到合法区间落盘 */
  const [timeoutDraft, setTimeoutDraft] = useState<string | null>(null)
  const [pollDraft, setPollDraft] = useState<string | null>(null)
  /** 缩放输入框草稿：逐字提交会在输入中间态（例如刚敲「1」）把整窗缩放瞬间改成 50%，失焦/回车才落盘 */
  const [zoomDraft, setZoomDraft] = useState<string | null>(null)
  const [wsl, setWsl] = useState<WslStatus>({ available: false, distros: [] })
  /** 初值就是「检测中」：挂载后必然查一次，不能在此之前把默认的 available:false 当成结论渲染 */
  const [wslChecking, setWslChecking] = useState(true)
  const saveRevision = useRef(0)
  const okTimer = useRef<number | undefined>(undefined)
  const pendingSave = useRef<number | undefined>(undefined)
  const latestCfg = useRef<AppConfig | null>(null)

  /**
   * WSL 状态：只在 SettingsPage 挂载时查缓存，不主动跑 wsl.exe。
   * 主进程里 `wsl.exe --status` / `--list` 是同步执行的，每次进页都强探会把整段界面按住几秒；
   * 进程里从没探过时会自然落到首次探测（见 pty/shells 的缓存判断），此后只有点「刷新」才重跑。
   */
  useEffect(() => {
    let alive = true
    setWslChecking(true)
    window.clichilds.wslStatus(false)
      .then((status) => { if (alive) setWsl(status) })
      .catch((error: unknown) => {
        // 查询失败也要落「未知」态：静默吞掉会停在初值上，被误读成「本机没有发行版」
        if (!alive) return
        setWsl({ available: false, distros: [], error: saveErrorMessage(error) })
      })
      .finally(() => { if (alive) setWslChecking(false) })
    return () => { alive = false }
  }, [])

  /** 界面设置分区导航当前项：只记高亮，不参与配置；滚动时由被动监听同步 */
  const [uiSection, setUiSection] = useState(UI_SECTIONS[0].id)
  useEffect(() => {
    if (view !== 'ui') return
    const pane = document.querySelector<HTMLElement>('.shell-pane')
    if (!pane) return
    const onScroll = (): void => {
      const line = pane.getBoundingClientRect().top + 24
      let current = UI_SECTIONS[0].id
      for (const item of UI_SECTIONS) {
        const el = document.getElementById(item.id)
        if (el && el.getBoundingClientRect().top <= line) current = item.id
      }
      setUiSection(current)
    }
    pane.addEventListener('scroll', onScroll, { passive: true })
    return () => pane.removeEventListener('scroll', onScroll)
  }, [view])

  // 换导航页就收起变更页：它是「目录」页的子页，不该跟着切到别的设置页去
  useEffect(() => {
    setChangesTarget(null)
  }, [view])

  // 离开设置页时把还在 debounce 里的最后一次输入立刻落盘，不能丢
  useEffect(() => () => {
    if (pendingSave.current === undefined) return
    window.clearTimeout(pendingSave.current)
    pendingSave.current = undefined
    if (latestCfg.current) void saveConfig(latestCfg.current).catch(() => undefined)
  }, [])

  if (loadError) return <div className="shell"><p className="error">加载失败：{loadError}</p></div>
  if (!cfg) return <div className="shell"><p className="hint">加载中…</p></div>

  /**
   * 换 Shell / 发行版时立刻按「未保存的新选择」探一次：CLI 面板说的是这个环境里装了什么，
   * 等保存再检会让用户对着上一个环境的结果挑发行版。探测失败也不回退成 Windows 结果。
   */
  const detectNow = async (terminal: TerminalKind, wslDistro: string, force = true): Promise<void> => {
    setCliChecking(true)
    try {
      // 必须先刷 WSL 再探 CLI：CLI 探测在主进程里也读同一份 WSL 缓存，并发跑会拿到旧结论
      setWsl(await window.clichilds.wslStatus(true))
      await redetect({ terminal, wslDistro, force })
    } catch (error: unknown) {
      toastFail(saveErrorMessage(error))
    } finally {
      setCliChecking(false)
    }
  }
  /** 刷新 WSL：WSL 刚启动、发行版下拉还是空的时候点这个；若当前选的是 WSL 则自动联动重新检测 CLI */
  const refreshWsl = (): void => {
    setWslChecking(true)
    window.clichilds.wslStatus(true)
      .then((status) => {
        setWsl(status)
        if (cfg.terminal === 'wsl' && status.available) {
          void redetect({ terminal: 'wsl', wslDistro: cfg.wslDistro, force: true })
            .catch((error: unknown) => toastFail(saveErrorMessage(error)))
        }
      })
      .catch((error: unknown) => {
        const message = saveErrorMessage(error)
        setWsl({ available: false, distros: [], error: message })
        toastFail(message)
      })
      .finally(() => setWslChecking(false))
  }
  /** 首次进 CLI 页时 clis 还没回来（空列表 = 检测没跑完），这时也要给蒙层 */
  const cliLoading = cliChecking || clis.length === 0
  const envLabel = clis.find((item) => item.envLabel)?.envLabel
    ?? (cfg.terminal === 'wsl' ? `WSL · ${cfg.wslDistro || '未确定发行版'}` : 'Windows')
  /**
   * 终端选了 WSL 却用不了 CLI，现实分三种，文案不能混：
   * 1. 探测本身失败（超时 / wsl.exe 异常）：只能说「状态未知」，查不到 ≠ 没有；
   * 2. 探测成功但没有发行版：确定结论；
   * 3. 发行版列出来了却进不去（未启动或冷启动）：CLI 探测整批返回 envUnavailable。
   * 检测进行中一律不亮红字：wsl 初值就是「不可用」，不能把「还没查」说成「连不上」。
   */
  const wslFailedItem = clis.find((item) => item.envUnavailable)
  const wslProbeError = cfg.terminal === 'wsl' && !wslChecking ? wsl.error : undefined
  const wslMissing = cfg.terminal === 'wsl' && !wslChecking && !wsl.error && !wsl.available
  const envUnreachable = cfg.terminal === 'wsl' && !wslChecking && clis.length > 0 && Boolean(wslFailedItem)
  /** 红字点名的发行版：探测已知道真实名字时优先用它，别把原因安到用户刚选中的另一个发行版上 */
  const failedEnvDistro = wslFailedItem?.envLabel?.replace(/^WSL · /, '')
  const unreachableDistro =
    (failedEnvDistro && failedEnvDistro !== '未确定发行版' ? failedEnvDistro : '')
    || cfg.wslDistro
    || '系统默认发行版'

  /** debounceMs>0 时只推迟写盘：UI 立即反映输入，避免连打触发整轮注入 */
  const patch = (p: Partial<AppConfig>, debounceMs = 0): void => {
    const next = { ...cfg, ...p }
    latestCfg.current = next
    const revision = ++saveRevision.current
    setCfg(next)
    setSaveError('')
    window.clearTimeout(pendingSave.current)
    const commit = (): void => {
      pendingSave.current = undefined
      void saveConfig(next)
        .then(() => {
          if (revision !== saveRevision.current) return
          setSaveError('')
          setSaveOk(true)
          window.clearTimeout(okTimer.current)
          okTimer.current = window.setTimeout(() => setSaveOk(false), 2000)
        })
        .catch((e) => {
          if (revision !== saveRevision.current) return
          window.clearTimeout(okTimer.current)
          setSaveOk(false)
          setSaveError(saveErrorMessage(e))
          // 回滚到磁盘上最后一次成功保存的配置：本地闭包可能已落后于用户输入
          void window.clichilds.configGet().then((disk) => {
            latestCfg.current = disk
            setCfg(disk)
          }).catch(() => undefined)
        })
    }
    if (debounceMs > 0) pendingSave.current = window.setTimeout(commit, debounceMs)
    else commit()
  }
  const patchUi = (p: Partial<AppConfig['ui']>): void => patch({ ui: { ...cfg.ui, ...p } })
  const patchCommands = (commands: CommandConfig[], debounceMs = 0): void => patch({ commands }, debounceMs)

  /** 左分区导航：滚到对应分区；滚动容器是 .shell-pane，scrollIntoView 只动它，不影响窗口 */
  const gotoUiSection = (id: string): void => {
    setUiSection(id)
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  /** 数据目录迁移会重启应用：先冲刷还在 debounce 里的输入，不能让最后一轮输入丢掉 */
  const flushPendingSaves = async (): Promise<void> => {
    if (pendingSave.current !== undefined) {
      window.clearTimeout(pendingSave.current)
      pendingSave.current = undefined
      if (latestCfg.current) await saveConfig(latestCfg.current)
    }
    await waitForConfigSaves()
  }

  const [cliTab, setCliTabState] = useState<'cli' | 'flow' | 'team'>(lastSelectedCliTab)
  const switchCliTab = (nextTab: 'cli' | 'flow' | 'team') => {
    lastSelectedCliTab = nextTab
    setCliTabState(nextTab)
    setSaveOk(false)
    window.clearTimeout(okTimer.current)
  }

  // 目录页页头按钮（刷新 / 新建分组 / 添加目录）调用内容组件暴露的命令；
  // 刷新运行态由内容组件镜像上来，用来禁用按钮并切换「刷新中…」文案。
  const dirsEditorRef = useRef<WorkDirsEditorHandle>(null)
  const [dirInitRunning, setDirInitRunning] = useState(false)
  const dirsEmpty = cfg.workDirs.every((dir) => !dir.trim())

  /** 命令页页头入口：命名沿用自增规则，正文给一份可直接改的起手模板 */
  const addCustomCommand = (): void => {
    const used = new Set(cfg.commands.map((command) => command.name))
    let nextIndex = cfg.commands.filter((item) => !item.builtinKind).length + 1
    while (used.has(`my-command-${nextIndex}`)) nextIndex += 1
    patch({
      commands: [
        ...cfg.commands,
        {
          id: crypto.randomUUID(),
          name: `my-command-${nextIndex}`,
          enabled: true,
          allowChildClis: false,
          childCliIds: [],
          prompt: '请处理以下需求：\n{query}'
        }
      ]
    })
  }

  return (
    <AppShell
      view={view}
      onNav={onNav}
      title={
        view === 'dirs' ? (changesDir ? '目录 · 变更' : '工作目录')
          : view === 'run' ? 'CLI 编排'
            : view === 'ui' ? '设置' : '命令管理'
      }
      desc={
        view === 'dirs'
          ? (changesDir ?? '任务执行的目录配置')
          : view === 'run'
            ? (cliTab === 'flow'
                ? '编排多 CLI 协作的自动化流程图；修改立即生效'
                : cliTab === 'team'
                  ? '给主 CLI 配置可自主调度的子 CLI 团队；修改立即生效'
                  : '本机 CLI 检测、可用模型与 CLI 配置；修改立即生效')
            : view === 'ui'
              ? '终端 Shell、子任务 CLI 窗口、状态栏与系统行为；全局数据目录迁移需重启'
              : '内置默认命令、自定义命令与启动主 CLI 时的默认注入'
      }
      actions={
        view === 'commands' ? (
          <button type="button" className="primary" onClick={addCustomCommand}>
            + 新建自定义命令
          </button>
        ) : view === 'dirs' && !changesDir ? (
          <>
            <button
              type="button"
              onClick={() => dirsEditorRef.current?.refresh()}
              disabled={dirInitRunning || dirsEmpty}
              title={dirInitRunning ? '正在刷新目录状态…' : '重新读取各目录的 Git 分支与未提交改动数'}
            >
              {dirInitRunning ? '刷新中…' : '↻ 刷新状态'}
            </button>
            <button type="button" className="add" onClick={() => dirsEditorRef.current?.addGroup()} title="新建一个目录分组">
              + 分组
            </button>
            <button type="button" className="primary" onClick={() => dirsEditorRef.current?.addDir()}>
              + 添加目录
            </button>
          </>
        ) : undefined
      }
    >
      {saveOk && !(view === 'run' && cliTab === 'team') &&
        createPortal(
          <div className="app-toast app-toast--ok settings-toast" role="status">
            <span className="app-toast-icon" aria-hidden="true" />
            <span className="app-toast-text">已保存</span>
          </div>,
          document.body
        )}
      {saveError &&
        createPortal(
          <div className="app-toast app-toast--fail settings-toast" role="alert">
            <span className="app-toast-icon" aria-hidden="true" />
            <span className="app-toast-text">即时保存失败：{saveError}</span>
            <button type="button" className="app-toast-close" onClick={() => setSaveError('')} aria-label="关闭提示">
              ✕
            </button>
          </div>,
          document.body
        )}
      {/* 目录页常驻：切到其它设置页时只隐藏不卸载，路径草稿、分组折叠、滚动与已取到的 Git 数据都保留 */}
      <div className="dirs-view" style={{ display: view === 'dirs' && !changesDir ? undefined : 'none' }}>
        <WorkDirsEditor
          ref={dirsEditorRef}
          onInitRunningChange={setDirInitRunning}
          dirs={cfg.workDirs}
          groups={cfg.workDirGroups}
          onChange={(dirs, groups) => {
            // 删掉的目录要从启动页已选项目里摘掉，否则保存时校验不过（已选项目必须是工作目录之一）
            const kept = cfg.launch.workDirs.filter((d) => dirs.includes(d))
            patch({
              workDirs: dirs,
              workDirGroups: groups,
              launch: { ...cfg.launch, workDirs: kept, workDir: kept[0] ?? '' }
            })
          }}
          onOpenChanges={(dir, tab) => setChangesTarget({ dir, tab })}
          onNav={onNav}
          onOpenTerminal={onOpenTerminal}
        />
      </div>
      {view === 'dirs' && changesTarget ? (
        <DirChangesPane
          workDir={changesTarget.dir}
          dark={cfg.theme === 'dark'}
          split={cfg.ui.diffMode === 'split'}
          initialTab={changesTarget.tab}
          onSplitChange={(split) => patchUi({ diffMode: split ? 'split' : 'unified' })}
          onBack={() => {
            setChangesTarget(null)
            // 冲突可能刚被解决：回到清单时重刷一次，卡片上的冲突/改动数不留在旧值
            dirsEditorRef.current?.refresh()
          }}
        />
      ) : null}
      {view === 'commands' ? (
        <CommandsPanel
          commands={cfg.commands}
          onChange={patchCommands}
          injections={cfg.injections}
          onInjectionsChange={(injections) => patch({ injections })}
          terminal={cfg.terminal}
          cliConfigs={cfg.cliConfigs}
          clis={clis}
          launch={cfg.launch}
          onLaunchChange={(launch) => patch({ launch })}
          onCreate={addCustomCommand}
        />
      ) : view === 'run' ? (
        <div className="flow-tab-wrapper">
          <div className="flow-tabs dir-group-tabs oc-pills" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={cliTab === 'cli'}
              className={`dir-group-tab ${cliTab === 'cli' ? 'on' : ''}`}
              onClick={() => switchCliTab('cli')}
            >
              CLI 配置
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={cliTab === 'flow'}
              className={`dir-group-tab ${cliTab === 'flow' ? 'on' : ''}`}
              onClick={() => switchCliTab('flow')}
            >
              CLI 编排
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={cliTab === 'team'}
              className={`dir-group-tab ${cliTab === 'team' ? 'on' : ''}`}
              onClick={() => switchCliTab('team')}
            >
              CLI 团队
            </button>
          </div>

          {cliTab === 'team' ? (
            <CliTeamPage cfg={cfg} clis={clis} onSave={(teams) => patch({ teams })} />
          ) : cliTab === 'flow' ? (
            <FlowPage cfg={cfg} clis={clis} onSave={(flows) => patch({ flows })} />
          ) : (
            <>
              {cliLoading && (
                <LoadingOverlay
                  text={cliChecking ? '正在重新检测本机 CLI…' : '正在检测本机 CLI…'}
                  sub={cliChecking ? 'CLI 检测要逐个拉起 CLI 读版本，可能几秒' : undefined}
                />
              )}
              <Section title="本机 CLI 检测" hint={`检测环境：${envLabel}`}
                action={<button type="button" className="link cli-action" disabled={cliChecking} aria-busy={cliChecking}
                  aria-label={cliChecking ? '正在重新检测' : '重新检测'} onClick={() => {
                    setCliChecking(true)
                    void redetect({ force: true })
                      // 主进程 force 已重刷 WSL 缓存，这里读新结论：否则 WSL 恢复后红字仍挂在屏幕上，与卡片互相矛盾
                      .then(() => window.clichilds.wslStatus(false))
                      .then((status) => setWsl(status))
                      .catch((error: unknown) => toastFail(saveErrorMessage(error)))
                      .finally(() => setCliChecking(false))
                  }}>
                  {cliChecking ? <span className="cli-action-spinner" aria-hidden="true" /> : '重新检测'}
                </button>}
              >
                <WslNodeRow clis={clis} />
                <div className="cli-grid">
                  {clis.map((c) => (
                    <div key={c.id} className={`cli-card ${c.envUnavailable ? 'env-unavailable' : c.installed ? 'ok' : 'missing'}`}>
                      <div className="cli-top">
                        <span className="dot" />
                        <span className="cli-name">{c.label}</span>
                        {c.installed && <span className="cli-ver">{c.version}</span>}
                      </div>
                      <CliManagement status={c} />
                    </div>
                  ))}
                </div>
              </Section>

              <CliModelsEditor clis={clis} models={cfg.cliModels} onChange={(cliModels) => patch({ cliModels })} />

              <CliConfigListEditor
                items={cfg.cliConfigs}
                clis={clis}
                cliModels={cfg.cliModels}
                onChange={(items) => {
                  const ids = new Set(items.map((item) => item.id))
                  patch({
                    cliConfigs: items,
                    launch: {
                      mainCliId: ids.has(cfg.launch.mainCliId)
                        ? cfg.launch.mainCliId
                        : (items[0]?.id ?? ''),
                      workDirs: cfg.launch.workDirs,
                      workDir: cfg.launch.workDir,
                      designCliIds: cfg.launch.designCliIds.filter((id) => ids.has(id)),
                      codeWriterCliIds: cfg.launch.codeWriterCliIds.filter((id) => ids.has(id)),
                      codeReviewCliIds: cfg.launch.codeReviewCliIds.filter((id) => ids.has(id))
                    },
                    commands: cfg.commands.map((command) => command.builtinKind ? command : {
                      ...command,
                      childCliIds: (command.childCliIds ?? []).filter((id) => ids.has(id))
                    })
                  })
                }}
              />
            </>
          )}
        </div>
      ) : view === 'ui' ? (
        <div className="settings-layout">
          <nav className="settings-nav" aria-label="界面设置分区">
            {UI_SECTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={uiSection === item.id ? 'on' : ''}
                onClick={() => gotoUiSection(item.id)}
              >
                {item.label}
              </button>
            ))}
          </nav>
          <div className="settings-main">
          {/* 皮肤原先在左侧导轨底部，换到这里：所有页面共用一份配置，改一处即生效 */}
          <Section id="ui-theme" title="皮肤" hint="立即生效，已打开的终端沿用打开时的配色">
            <div className="row">
              <label className="field" htmlFor="ui-theme">配色</label>
              <SelectCombo
                id="ui-theme"
                value={cfg.theme}
                onChange={(val) => {
                  const theme = val as ThemeKind
                  applyTheme(theme, cfg.palette)
                  patch({ theme })
                }}
                options={THEMES.map((t) => ({ value: t.id, label: t.label }))}
              />
            </div>
          </Section>

          <Section id="ui-zoom" title="界面缩放" hint="主窗口、便签与知识库浮窗的字号和间距整体等比缩放，保存后立即生效">
            <div className="row">
              <label className="field" htmlFor="ui-zoom">缩放比例</label>
              <input
                id="ui-zoom"
                className="num"
                type="number"
                min={UI_ZOOM_MIN}
                max={UI_ZOOM_MAX}
                step={5}
                value={zoomDraft ?? String(cfg.ui.zoom)}
                onChange={(e) => setZoomDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur()
                }}
                onBlur={() => {
                  const draft = zoomDraft
                  setZoomDraft(null)
                  if (draft === null || !draft.trim()) return
                  const parsed = Number(draft)
                  if (!Number.isFinite(parsed)) return
                  const zoom = clampNum(draft, cfg.ui.zoom, UI_ZOOM_MIN, UI_ZOOM_MAX)
                  if (zoom !== cfg.ui.zoom) patchUi({ zoom })
                }}
              />
              <span className="hint">%（默认 {UI_ZOOM_DEFAULT}，{UI_ZOOM_MIN} – {UI_ZOOM_MAX}）</span>
            </div>
          </Section>

          <Section id="ui-palette" className="settings-span-all" title="主题色" hint="切换后按钮、侧栏选中态与 hover 底色一起换色">
            <PalettePicker
              value={cfg.palette}
              onChange={(palette) => {
                applyTheme(cfg.theme, palette)
                patch({ palette })
              }}
            />
          </Section>

          <Section id="ui-statusbar" title="状态栏">
            <div className="row">
              <label className="field">显示方案</label>
              <SelectCombo
                value={cfg.ui.statusBarMode}
                onChange={(val) => patchUi({ statusBarMode: val as AppConfig['ui']['statusBarMode'] })}
                options={[
                  { value: 'hidden', label: '不显示' },
                  { value: 'always', label: '常驻显示（默认）' },
                  { value: 'hover', label: '鼠标移上时浮窗显示，移除隐藏' }
                ]}
              />
            </div>
          </Section>

          <Section id="ui-output" title="输出栏" hint="CLI 发布产出时底部输出栏的行为">
            <div className="row">
              <label className="switch-field">
                <input
                  type="checkbox"
                  checked={cfg.ui.autoOpenOutput !== false}
                  onChange={(e) => patchUi({ autoOpenOutput: e.target.checked })}
                />
                {cfg.ui.autoOpenOutput !== false ? '已开启' : '已关闭'}
              </label>
              <span className="hint">产出文档、图片或视频时自动展开输出栏并定位到它</span>
            </div>
          </Section>

          <Section id="ui-terminal" title="终端" hint="主终端与子任务终端使用的 Shell；修改后立即生效"
            action={
              <button type="button" className="link cli-action" disabled={wslChecking} aria-busy={wslChecking}
                onClick={refreshWsl} title="重新跑一次 wsl.exe，WSL 刚启动时用它刷新发行版列表">
                {wslChecking ? <span className="cli-action-spinner" aria-hidden="true" /> : '重新检测 WSL'}
              </button>
            }
          >
            <div className="row">
              <label className="field">Shell</label>
              <SelectCombo
                value={cfg.terminal}
                onChange={(val) => {
                  const terminal = val as AppConfig['terminal']
                  patch({ terminal })
                  void detectNow(terminal, cfg.wslDistro)
                }}
                options={TERMINALS.map((t) => ({
                  value: t.id,
                  label: t.id === 'powershell' ? `${t.label}（推荐）` : t.label
                }))}
              />
            </div>
            {cfg.terminal === 'wsl' && (
              <div className="row">
                <label className="field">WSL 发行版</label>
                <SelectCombo
                  value={cfg.wslDistro}
                  placeholder="系统默认"
                  onChange={(val) => {
                    const wslDistro = val
                    patch({ wslDistro })
                    void detectNow('wsl', wslDistro)
                  }}
                  options={[
                    { value: '', label: '系统默认' },
                    ...wsl.distros.map((distro) => ({ value: distro, label: distro }))
                  ]}
                />
              </div>
            )}
            {wslProbeError && (
              <p className="error" role="alert">
                {`WSL 状态检测失败：${wslProbeError}。CLI 配置页的检测可能因此不准，点右上角「重新检测 WSL」重试。`}
              </p>
            )}
            {wslMissing && (
              <p className="error" role="alert">
                WSL 未连接：本机没有检测到可用的 WSL 发行版，CLI 配置页的检测不到就是这个原因。启用 WSL 后点右上角「重新检测 WSL」刷新。
              </p>
            )}
            {envUnreachable && !wslProbeError && !wslMissing && (
              <p className="error" role="alert">
                {`WSL 未连接：进不去 ${unreachableDistro}（可能尚未启动或正在冷启动），CLI 配置页的检测不到就是这个原因。启动 WSL 后点右上角「重新检测 WSL」刷新。`}
              </p>
            )}
            {cfg.terminal === 'wsl' && wslChecking && (
              <p className="hint" role="status">正在检测 WSL…</p>
            )}
          </Section>

          <Section id="ui-dock" className="settings-span-all" title="终端侧边栏" hint="展开便签、变更、产出等停靠面板时的展示方式">
            <div className="row">
              <label className="field">展开方式</label>
              <div className="seg">
                {DOCK_EXPAND_MODES.map((item) => (
                  <button
                    key={item.id}
                    className={(cfg.ui.dockExpandMode ?? 'inline') === item.id ? 'on' : ''}
                    onClick={() => patchUi({ dockExpandMode: item.id })}
                    title={item.hint}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <span className="hint">
                {(cfg.ui.dockExpandMode ?? 'inline') === 'drawer'
                  ? '抽屉浮窗：展开时悬浮覆盖在右侧，不改变左侧主终端尺寸'
                  : '内嵌入页面：展开时挤压左侧终端与工作区'}
              </span>
            </div>
          </Section>

          <Section id="ui-reviewer" className="settings-span-all" title="子任务窗口布局">
            <div className="row">
              <label className="field">展示形式</label>
              <div className="seg">
                {REVIEWER_LAYOUTS.map((item) => (
                  <button
                    key={item.id}
                    className={cfg.ui.reviewerLayout === item.id ? 'on' : ''}
                    onClick={() => patchUi({ reviewerLayout: item.id })}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="row">
              <label className="field">纵向 · 高度</label>
              <div className="seg">
                <button
                  className={cfg.ui.verticalHeightMode === 'equal' ? 'on' : ''}
                  onClick={() => patchUi({ verticalHeightMode: 'equal' })}
                >
                  均分
                </button>
                <button
                  className={cfg.ui.verticalHeightMode === 'fixed' ? 'on' : ''}
                  onClick={() => patchUi({ verticalHeightMode: 'fixed' })}
                >
                  固定
                </button>
              </div>
              {cfg.ui.verticalHeightMode === 'fixed' && (
                <input
                  className="num"
                  type="number"
                  min={REVIEWER_HEIGHT_MIN}
                  max={REVIEWER_HEIGHT_MAX}
                  step={20}
                  value={cfg.ui.verticalHeight}
                  onChange={(e) => patchUi({ verticalHeight: clampNum(e.target.value, cfg.ui.verticalHeight, REVIEWER_HEIGHT_MIN, REVIEWER_HEIGHT_MAX) })}
                />
              )}
              {cfg.ui.verticalHeightMode === 'fixed' && (
                <span className="hint">px（{REVIEWER_HEIGHT_MIN} – {REVIEWER_HEIGHT_MAX}）</span>
              )}
            </div>
            <div className="row">
              <label className="field">横向 · 宽度</label>
              <div className="seg">
                <button
                  className={cfg.ui.horizontalWidthMode === 'equal' ? 'on' : ''}
                  onClick={() => patchUi({ horizontalWidthMode: 'equal' })}
                >
                  均分
                </button>
                <button
                  className={cfg.ui.horizontalWidthMode === 'fixed' ? 'on' : ''}
                  onClick={() => patchUi({ horizontalWidthMode: 'fixed' })}
                >
                  固定
                </button>
              </div>
              {cfg.ui.horizontalWidthMode === 'fixed' && (
                <input
                  className="num"
                  type="number"
                  min={REVIEWER_WIDTH_MIN}
                  max={REVIEWER_WIDTH_MAX}
                  step={20}
                  value={cfg.ui.horizontalWidth}
                  onChange={(e) => patchUi({ horizontalWidth: clampNum(e.target.value, cfg.ui.horizontalWidth, REVIEWER_WIDTH_MIN, REVIEWER_WIDTH_MAX) })}
                />
              )}
              {cfg.ui.horizontalWidthMode === 'fixed' && (
                <span className="hint">px（{REVIEWER_WIDTH_MIN} – {REVIEWER_WIDTH_MAX}）</span>
              )}
            </div>
            <div className="row">
              <label className="field">窗格 · 列数</label>
              <input
                className="num"
                type="number"
                min={PANE_COLUMNS_MIN}
                max={PANE_COLUMNS_MAX}
                step={1}
                value={cfg.ui.paneColumns}
                onChange={(e) => patchUi({ paneColumns: clampNum(e.target.value, cfg.ui.paneColumns, PANE_COLUMNS_MIN, PANE_COLUMNS_MAX) })}
              />
              <span className="hint">列（{PANE_COLUMNS_MIN} – {PANE_COLUMNS_MAX}）</span>
            </div>
          </Section>

          <Section id="ui-poll" title="主 CLI 轮询" hint="等待子 CLI 结果时，无状态变化的查询间隔">
            <div className="row">
              <label className="field" htmlFor="poll-interval">等待间隔</label>
              <input id="poll-interval" className="num" type="number" min={POLL_INTERVAL_MIN_MINUTES}
                max={POLL_INTERVAL_MAX_MINUTES} step={1}
                value={pollDraft ?? String(cfg.review.pollIntervalMinutes)}
                onChange={(event) => setPollDraft(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }}
                onBlur={() => {
                  const draft = pollDraft
                  setPollDraft(null)
                  if (draft === null || !draft.trim()) return
                  const parsed = Number(draft)
                  if (!Number.isFinite(parsed)) return
                  const minutes = Math.round(Math.min(POLL_INTERVAL_MAX_MINUTES, Math.max(POLL_INTERVAL_MIN_MINUTES, parsed)))
                  if (minutes !== cfg.review.pollIntervalMinutes) patch({ review: { ...cfg.review, pollIntervalMinutes: minutes } })
                }} />
              <span className="hint">分钟（默认 {DEFAULT_POLL_INTERVAL_MINUTES}，{POLL_INTERVAL_MIN_MINUTES} – {POLL_INTERVAL_MAX_MINUTES}）</span>
            </div>
          </Section>

          <Section id="ui-timeout" title="子任务超时" hint="子任务多久没写出结果文件就判为失败">
            <div className="row">
              <label className="field">结果超时</label>
              <input
                className="num"
                type="number"
                min={CHILD_TIMEOUT_MIN_MINUTES}
                max={CHILD_TIMEOUT_MAX_MINUTES}
                step={5}
                value={timeoutDraft ?? String(cfg.review.childTimeoutMinutes)}
                onChange={(e) => setTimeoutDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur()
                }}
                onBlur={() => {
                  const draft = timeoutDraft
                  setTimeoutDraft(null)
                  if (draft === null || !draft.trim()) return
                  const parsed = Number(draft)
                  if (!Number.isFinite(parsed)) return
                  const minutes = Math.round(
                    Math.min(CHILD_TIMEOUT_MAX_MINUTES, Math.max(CHILD_TIMEOUT_MIN_MINUTES, parsed))
                  )
                  if (minutes !== cfg.review.childTimeoutMinutes) {
                    patch({ review: { ...cfg.review, childTimeoutMinutes: minutes } })
                  }
                }}
              />
              <span className="hint">分钟（{CHILD_TIMEOUT_MIN_MINUTES} – {CHILD_TIMEOUT_MAX_MINUTES}）</span>
            </div>
          </Section>

          <Section id="ui-power" title="电源" hint="任务跑着的时候不让电脑睡">
            <div className="row">
              <label className="switch-field">
                <input
                  type="checkbox"
                  checked={cfg.preventSleep}
                  onChange={(e) => patch({ preventSleep: e.target.checked })}
                />
                {cfg.preventSleep ? '已开启' : '已关闭'}
              </label>
            </div>
          </Section>
          <Section id="ui-hooks" className="settings-span-all" title="任务上报" hint="hook 常挂：自动拿到每个会话的任务名与待审批">
            {clis.length === 0 ? (
              <p className="hint">正在检测本机 CLI…</p>
            ) : (
              <>
                {clis.map((c) => {
                  const usable = c.installed && c.hookDecision === true && c.hookEnvAvailable === true
                  const reason = !c.installed
                    ? '未安装'
                    : c.hookEnvAvailable === false
                      ? '该 CLI 在当前环境收不到 hook 上报'
                      : c.hookDecision === false
                        ? '该 CLI 不支持自动同意'
                        : ''
                  const on = usable && cfg.agentHooks.autoApprove[c.id] !== false
                  return (
                    <div className="row" key={c.id}>
                      <label className="field">{c.label}</label>
                      <label className="switch-field">
                        <input
                          type="checkbox"
                          disabled={!usable}
                          checked={on}
                          onChange={(e) =>
                            patch({
                              agentHooks: {
                                ...cfg.agentHooks,
                                autoApprove: { ...cfg.agentHooks.autoApprove, [c.id]: e.target.checked }
                              }
                            })
                          }
                        />
                        {on ? '自动同意' : '不干预'}
                      </label>
                      {reason && <span className="row-note">{reason}</span>}
                    </div>
                  )
                })}
                <p className="hint">自动同意会放行该 CLI 每一次工具调用前的审批，只在可控的任务上开。</p>
              </>
            )}
          </Section>
          <Section id="ui-window" title="窗口" hint="点右上角关闭按钮时的行为">
            <div className="row">
              <label className="field">关闭窗口时</label>
              <div className="seg">
                <button className={cfg.closeToTray ? 'on' : ''} onClick={() => patch({ closeToTray: true })}>
                  最小化到托盘
                </button>
                <button className={cfg.closeToTray ? '' : 'on'} onClick={() => patch({ closeToTray: false })}>
                  直接关闭
                </button>
              </div>
            </div>
            {cfg.closeToTray === false && (
              <div className="callout">直接关闭会结束所有终端会话。</div>
            )}
          </Section>

          <Section id="ui-notes" title="便签" hint="浮窗行为与全局文字收集">
            <div className="row">
              <label className="field">浮窗行为</label>
              <div className="seg">
                <button
                  className={cfg.notes.panelMode === 'pinned' ? 'on' : ''}
                  onClick={() => patch({ notes: { ...cfg.notes, panelMode: 'pinned' } })}
                >
                  展开后常驻
                </button>
                <button
                  className={cfg.notes.panelMode === 'blur' ? 'on' : ''}
                  onClick={() => patch({ notes: { ...cfg.notes, panelMode: 'blur' } })}
                >
                  失去焦点后隐藏
                </button>
              </div>
            </div>
          </Section>

          <div id="ui-datadir" className="settings-span-all">
            <DataDirectorySettings beforeMigrate={flushPendingSaves} />
          </div>
          <div id="ui-update" className="settings-span-all">
            <UpdateCard
              config={cfg.update}
              onChange={(next) => patch({ update: { ...cfg.update, ...next } })}
            />
          </div>
          </div>
        </div>
      ) : null}
    </AppShell>
  )
}

