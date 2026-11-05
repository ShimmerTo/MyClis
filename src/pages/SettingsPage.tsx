import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  THEMES,
  CHILD_TIMEOUT_MAX_MINUTES,
  CHILD_TIMEOUT_MIN_MINUTES,
  DOCK_EXPAND_MODES,
  PANE_COLUMNS_MIN,
  PANE_COLUMNS_MAX,
  POLL_INTERVAL_MIN_MINUTES,
  POLL_INTERVAL_MAX_MINUTES,
  REVIEWER_HEIGHT_MIN,
  REVIEWER_HEIGHT_MAX,
  REVIEWER_LAYOUTS,
  REVIEWER_WIDTH_MIN,
  REVIEWER_WIDTH_MAX,
  TERMINALS
} from '@shared/types'
import type { AppConfig, BridgeInfo, BuiltinCommandKind, CliConfig, CliId, CliStatus, CommandConfig, InjectionConfig, LaunchConfig, TerminalKind, ThemeKind, WslStatus } from '@shared/types'
import { dialectForShell } from '@shared/types'
import { buildPresentInjection, buildRenameInjection, buildTaskNameInjection, COMMAND_DESCRIPTIONS, DEFAULT_PROMPTS, PLACEHOLDER_HINT } from '@shared/skillPrompts'
import { profileLabels } from '@shared/profile'
import { installedClis, applyTheme, saveConfig, useSettings, waitForConfigSaves } from '../store'
import { CliManagement, WslNodeRow } from '../components/CliManagement'
import { DataDirectorySettings } from '../components/DataDirectorySettings'
import { LoadingOverlay } from '../components/LoadingOverlay'
import { toastFail } from '../components/ToastHost'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { UpdateCard } from '../components/UpdateCard'
import { CliConfigListEditor, CliModelsEditor, Section, WorkDirsEditor } from '../components/SettingsSections'
import { DirChangesPane } from '../components/DirChangesPane'
import { CliTeamPage, FlowPage } from '../components/flow'
import { SelectCombo } from '../components/SelectCombo'

/** 记录上次选中的 CLI 页 tab，跨次进入保持 */
let lastSelectedCliTab: 'cli' | 'flow' | 'team' = 'cli'
import { AppShell, Chips } from '../components/AppShell'
import type { View } from '../components/AppShell'

interface Props {
  view: Extract<View, 'dirs' | 'run' | 'ui' | 'commands'>
  onNav: (v: View) => void
  onOpenTerminal?: (dir: string) => void
}

const COMMAND_LABEL: Record<BuiltinCommandKind, string> = {
  design: '方案设计与校验',
  write: '代码编写',
  review: '代码检查'
}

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

/** 推荐 WSL 的具体原因：默认收起，放在标题旁的问号里，不常驻挤占标题行 */
const WSL_RECOMMEND_REASON =
  'Antigravity CLI（agy）只在 WSL 里把会话与工具调用信息交给本应用，Windows 上拿不到，换到 PowerShell 就看不到任务状态、也没法自动同意。'

/**
 * 标题旁的「?」提示：悬停或点击展开说明，点外部收起。
 * 悬停态与固定态分开记：移开鼠标只收回没被点击固定住的那次。
 */
function HintTip({ text }: { text: string }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const root = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    if (!pinned) return
    const onDown = (event: MouseEvent): void => {
      // 点在按钮自己身上时先关再开就永远关不掉，这里必须排除触发图标
      if (!root.current?.contains(event.target as Node)) {
        setPinned(false)
        setOpen(false)
      }
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [pinned])

  return (
    <span
      className="hint-tip"
      ref={root}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => { if (!pinned) setOpen(false) }}
    >
      <button
        type="button"
        className="hint-tip-btn"
        aria-label="查看推荐用 WSL 的原因"
        aria-expanded={open}
        onClick={() => {
          setPinned(!pinned)
          setOpen(!pinned)
        }}
      >
        ?
      </button>
      {open && <span className="hint-tip-pop" role="tooltip">{text}</span>}
    </span>
  )
}

export default function SettingsPage({ view, onNav, onOpenTerminal }: Props): JSX.Element {
  const { cfg, setCfg, clis, redetect, loadError } = useSettings()
  const [saveError, setSaveError] = useState('')
  const [saveOk, setSaveOk] = useState(false)
  const [cliChecking, setCliChecking] = useState(false)
  /** 目录卡片点 Git 图标进的变更页：非空时「目录」页改铺这个目录的 git 变更 */
  const [changesDir, setChangesDir] = useState<string | null>(null)
  /** 超时输入框的草稿：输入过程中先不动配置，失焦/回车时才夹到合法区间落盘 */
  const [timeoutDraft, setTimeoutDraft] = useState<string | null>(null)
  const [pollDraft, setPollDraft] = useState<string | null>(null)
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

  // 换导航页就收起变更页：它是「目录」页的子页，不该跟着切到别的设置页去
  useEffect(() => {
    setChangesDir(null)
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

  const installed = installedClis(clis)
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

  const dirCount = cfg.workDirs.filter((d) => d.trim()).length
  const enabledCommands = cfg.commands.filter((command) => command.enabled).length
  const customCommands = cfg.commands.filter((command) => !command.builtinKind).length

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

  return (
    <AppShell
      view={view}
      onNav={onNav}
      title={
        view === 'dirs' ? (changesDir ? '目录 · 变更' : '目录')
          : view === 'run' ? 'CLI 编排'
            : view === 'ui' ? '设置' : '命令'
      }
      desc={
        view === 'dirs'
          ? (changesDir ?? '任务执行的目录配置')
          : view === 'run'
            ? (cliTab === 'flow'
                ? '编排多 CLI 协作的自动化流程图；修改立即生效'
                : cliTab === 'team'
                  ? '给主 CLI 配置可自主调度的子 CLI 团队；修改立即生效'
                  : '本机 CLI 检测、终端与 CLI 配置；修改立即生效')
            : view === 'ui'
              ? '子任务 CLI 窗口的展示形式、便签与系统通知；全局数据目录迁移需重启'
              : '管理内置命令、自定义命令及其注入开关'
      }
      chips={
        <Chips
          items={[
            { text: `CLI ${installed.length}/${clis.length}`, ok: installed.length > 0 },
            { text: `目录 ${dirCount}`, ok: dirCount > 0 },
            view === 'commands'
              ? { text: `已启用 ${enabledCommands}/${cfg.commands.length}`, ok: enabledCommands > 0 }
              : { text: `已配置 ${cfg.cliConfigs.length}`, ok: cfg.cliConfigs.length > 0 },
            ...(view === 'commands' ? [{ text: `自定义 ${customCommands}`, ok: customCommands > 0 }] : [])
          ]}
        />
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
      <div style={{ display: view === 'dirs' && !changesDir ? undefined : 'none' }}>
        <WorkDirsEditor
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
          onOpenChanges={setChangesDir}
          onNav={onNav}
          onOpenTerminal={onOpenTerminal}
        />
      </div>
      {view === 'dirs' && changesDir ? (
        <DirChangesPane
          workDir={changesDir}
          dark={cfg.theme === 'dark'}
          split={cfg.ui.diffMode === 'split'}
          onSplitChange={(split) => patchUi({ diffMode: split ? 'split' : 'unified' })}
          onBack={() => setChangesDir(null)}
        />
      ) : null}
      {view === 'commands' ? (
        <>
          <CommandsTab
            commands={cfg.commands}
            onChange={patchCommands}
            injections={cfg.injections}
            onInjectionsChange={(injections) => patch({ injections })}
            terminal={cfg.terminal}
            cliConfigs={cfg.cliConfigs}
            clis={clis}
            launch={cfg.launch}
            onLaunchChange={(launch) => patch({ launch })}
          />
        </>
      ) : view === 'run' ? (
        <div className="flow-tab-wrapper">
          <div className="flow-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={cliTab === 'cli'}
              className={`flow-tab-btn ${cliTab === 'cli' ? 'is-active' : ''}`}
              onClick={() => switchCliTab('cli')}
            >
              CLI 配置
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={cliTab === 'flow'}
              className={`flow-tab-btn ${cliTab === 'flow' ? 'is-active' : ''}`}
              onClick={() => switchCliTab('flow')}
            >
              CLI 编排
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={cliTab === 'team'}
              className={`flow-tab-btn ${cliTab === 'team' ? 'is-active' : ''}`}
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

              <Section
                title="终端"
                hint={<>推荐用 WSL<HintTip text={WSL_RECOMMEND_REASON} /></>}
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
                      label:
                        t.id !== 'wsl'
                          ? t.label
                          : wsl.available
                            ? `${t.label}（推荐）`
                            : wslChecking
                              ? `${t.label}（推荐，检测中…）`
                              : wsl.error
                                ? `${t.label}（推荐，状态未知）`
                                : `${t.label}（推荐，本机不可用）`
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
                    {`WSL 状态检测失败：${wslProbeError}。上面的 CLI 检测可能因此不准，点右上角「重新检测 WSL」重试。`}
                  </p>
                )}
                {wslMissing && (
                  <p className="error" role="alert">
                    WSL 未连接：本机没有检测到可用的 WSL 发行版，上面的 CLI 检测不到就是这个原因。启用 WSL 后点右上角「重新检测 WSL」刷新。
                  </p>
                )}
                {envUnreachable && !wslProbeError && !wslMissing && (
                  <p className="error" role="alert">
                    {`WSL 未连接：进不去 ${unreachableDistro}（可能尚未启动或正在冷启动），上面的 CLI 检测不到就是这个原因。启动 WSL 后点右上角「重新检测 WSL」刷新。`}
                  </p>
                )}
                {cfg.terminal === 'wsl' && wslChecking && (
                  <p className="hint" role="status">正在检测 WSL…</p>
                )}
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
        <>
          {/* 皮肤原先在左侧导轨底部，换到这里：所有页面共用一份配置，改一处即生效 */}
          <Section title="皮肤" hint="立即生效，已打开的终端沿用打开时的配色">
            <div className="row">
              <label className="field" htmlFor="ui-theme">配色</label>
              <SelectCombo
                id="ui-theme"
                value={cfg.theme}
                onChange={(val) => {
                  const theme = val as ThemeKind
                  applyTheme(theme)
                  patch({ theme })
                }}
                options={THEMES.map((t) => ({ value: t.id, label: t.label }))}
              />
            </div>
          </Section>

          <Section title="状态栏">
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

          <Section title="输出栏" hint="CLI 发布产出时底部输出栏的行为">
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

          <Section title="终端侧边栏" hint="展开便签、变更、产出等停靠面板时的展示方式">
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

          <Section title="子任务窗口布局">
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

          <Section title="主 CLI 轮询" hint="等待子 CLI 结果时，无状态变化的查询间隔">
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
              <span className="hint">分钟（默认 1，{POLL_INTERVAL_MIN_MINUTES} – {POLL_INTERVAL_MAX_MINUTES}）</span>
            </div>
          </Section>

          <Section title="子任务超时" hint="子任务多久没写出结果文件就判为失败">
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

          <Section title="系统通知" hint="某个 CLI 停止输出时提醒你回来查看">
            <div className="row">
              <label className="switch-field">
                <input
                  type="checkbox"
                  checked={cfg.notifications.cliIdle}
                  onChange={(e) => patch({ notifications: { ...cfg.notifications, cliIdle: e.target.checked } })}
                />
                {cfg.notifications.cliIdle ? '已开启' : '已关闭'}
              </label>
            </div>
          </Section>
          <Section title="电源" hint="任务跑着的时候不让电脑睡">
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
          <Section title="任务上报" hint="hook 常挂：自动拿到每个会话的任务名与待审批">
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
          <Section title="窗口" hint="点右上角关闭按钮时的行为">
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

          <Section title="便签" hint="浮窗行为与全局文字收集">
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

          <DataDirectorySettings beforeMigrate={flushPendingSaves} />
          <UpdateCard
            config={cfg.update}
            onChange={(next) => patch({ update: { ...cfg.update, ...next } })}
          />
        </>
      ) : null}
    </AppShell>
  )
}

function CommandsTab(props: {
  commands: CommandConfig[]
  onChange: (commands: CommandConfig[], debounceMs?: number) => void
  injections: InjectionConfig[]
  onInjectionsChange: (injections: InjectionConfig[]) => void
  terminal: TerminalKind
  cliConfigs: CliConfig[]
  clis: CliStatus[]
  launch: LaunchConfig
  onLaunchChange: (launch: LaunchConfig) => void
}): JSX.Element {
  const change = (id: string, patch: Partial<CommandConfig>, debounceMs = 0): void =>
    props.onChange(
      props.commands.map((command) => (command.id === id ? { ...command, ...patch } : command)),
      debounceMs
    )

  const [bridge, setBridge] = useState<BridgeInfo | null>(null)
  const [pendingDelete, setPendingDelete] = useState<CommandConfig | null>(null)
  /** 待确认移除的调度 CLI：✕ 一下就把档案从命令里摘掉，误点代价是下次启动少拉起一家 */
  const [pendingChildCli, setPendingChildCli] = useState<{ command: CommandConfig; profileId: string; label: string } | null>(null)
  const [editingCmdIds, setEditingCmdIds] = useState<Set<string>>(new Set())
  const [expandedPromptIds, setExpandedPromptIds] = useState<Set<string>>(new Set())
  const [selectingCliCmdId, setSelectingCliCmdId] = useState<string | null>(null)

  useEffect(() => {
    void window.clichilds.bridgeInfo().then(setBridge).catch((error: unknown) => toastFail(saveErrorMessage(error)))
  }, [])

  // 点击外部关闭添加 CLI 下拉面板
  useEffect(() => {
    if (!selectingCliCmdId) return
    const handleClickOutside = (e: MouseEvent): void => {
      const target = e.target as HTMLElement
      if (!target.closest('.cmd-add-cli-wrapper')) {
        setSelectingCliCmdId(null)
      }
    }
    window.addEventListener('mousedown', handleClickOutside)
    return () => window.removeEventListener('mousedown', handleClickOutside)
  }, [selectingCliCmdId])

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
    if (editing) {
      setExpandedPromptIds((prev) => new Set(prev).add(id))
    }
  }


  const toggleInjection = (id: string, enabled: boolean): void =>
    props.onInjectionsChange(props.injections.map((item) => (item.id === id ? { ...item, enabled } : item)))

  const getChildCliIds = (command: CommandConfig): string[] => {
    if (command.builtinKind === 'design') return props.launch.designCliIds ?? []
    if (command.builtinKind === 'write') return props.launch.codeWriterCliIds ?? []
    if (command.builtinKind === 'review') return props.launch.codeReviewCliIds ?? []
    return command.childCliIds ?? []
  }

  const handleAddChildCli = (command: CommandConfig, profileId: string): void => {
    const curIds = getChildCliIds(command)
    if (curIds.includes(profileId)) return
    const nextIds = [...curIds, profileId]
    if (command.builtinKind === 'design') {
      props.onLaunchChange({ ...props.launch, designCliIds: nextIds })
    } else if (command.builtinKind === 'write') {
      props.onLaunchChange({ ...props.launch, codeWriterCliIds: nextIds })
    } else if (command.builtinKind === 'review') {
      props.onLaunchChange({ ...props.launch, codeReviewCliIds: nextIds })
    } else {
      change(command.id, { childCliIds: nextIds })
    }
    setSelectingCliCmdId(null)
  }

  const handleRemoveChildCli = (command: CommandConfig, profileId: string): void => {
    const curIds = getChildCliIds(command)
    const nextIds = curIds.filter((id) => id !== profileId)
    if (command.builtinKind === 'design') {
      props.onLaunchChange({ ...props.launch, designCliIds: nextIds })
    } else if (command.builtinKind === 'write') {
      props.onLaunchChange({ ...props.launch, codeWriterCliIds: nextIds })
    } else if (command.builtinKind === 'review') {
      props.onLaunchChange({ ...props.launch, codeReviewCliIds: nextIds })
    } else {
      change(command.id, { childCliIds: nextIds })
    }
  }

  const renderCommandCard = (command: CommandConfig): JSX.Element => {
    const kind = command.builtinKind
    const fallback = kind ? DEFAULT_PROMPTS[kind] : ''
    const shown = kind && !command.prompt.trim() ? fallback : command.prompt
    const custom = !kind || (command.prompt.trim() !== '' && command.prompt !== fallback)
    const isEditing = editingCmdIds.has(command.id)
    const description = kind
      ? COMMAND_DESCRIPTIONS[kind]
      : (command.description?.trim() || `自定义命令：用户执行 /${command.name} 时使用。`)
    const supportsChildClis = Boolean(kind) || command.allowChildClis === true
    const childIds = getChildCliIds(command)
    const selectedProfiles = childIds
      .map((id) => props.cliConfigs.find((p) => p.id === id))
      .filter((p): p is CliConfig => Boolean(p))
    const availableProfiles = props.cliConfigs.filter((p) => !childIds.includes(p.id))

    const isExpanded = expandedPromptIds.has(command.id) || isEditing

    return (
      <div className={`cmd-card ${command.enabled ? '' : 'disabled'}`} key={command.id}>
        <div className="cmd-header-row">
          <label className="switch-field">
            <input
              type="checkbox"
              checked={command.enabled}
              onChange={(e) => change(command.id, { enabled: e.target.checked })}
            />
            {command.enabled ? '已启用' : '已关闭'}
          </label>
          <b className="cmd-name-badge">/{command.name}</b>
          <span className={`cmd-type-tag ${kind ? 'is-builtin' : 'is-custom'}`}>
            {kind ? `内置 · ${COMMAND_LABEL[kind]}` : '自定义'}
          </span>
          <span className="hint">
            {custom ? '自定义正文' : '内置默认'} · {shown.length} 字符
          </span>
          <span className="spacer" />
          {!isEditing && (
            <button
              type="button"
              className="secondary"
              onClick={() => toggleExpand(command.id)}
            >
              {isExpanded ? '收起提示词' : '查看提示词'}
            </button>
          )}
          {isEditing ? (
            <button
              type="button"
              className="primary"
              onClick={() => toggleEditing(command.id, false)}
            >
              完成编辑
            </button>
          ) : (
            <button
              type="button"
              className="secondary"
              onClick={() => toggleEditing(command.id, true)}
            >
              编辑正文
            </button>
          )}
          {kind && isEditing && (
            <button type="button" onClick={() => change(command.id, { prompt: '' })}>
              恢复默认
            </button>
          )}
          {!kind && (
            <button
              type="button"
              className="danger"
              onClick={() => setPendingDelete(command)}
            >
              删除
            </button>
          )}
        </div>

        {/* 说明展示：极简纯文本行，彻底告别沉重包裹框 */}
        <div className="cmd-desc-row">
          <span className="cmd-desc-text">{description}</span>
        </div>

        {/* 自定义命令专属配置行 */}
        {!kind && (
          <div className="cmd-custom-fields">
            <div className="row cmd-name-row">
              <label className="field">命令名</label>
              <span className="cmd-name-input">
                <span className="cmd-prefix">/</span>
                <input
                  value={command.name}
                  maxLength={48}
                  onChange={(e) => change(command.id, { name: e.target.value.replace(/^\//, '') })}
                />
              </span>
            </div>
            <div className="row">
              <label className="switch-field">
                <input
                  type="checkbox"
                  checked={command.allowChildClis === true}
                  onChange={(e) => change(command.id, { allowChildClis: e.target.checked })}
                />
                允许自主调用子 CLI
              </label>
            </div>
          </div>
        )}

        {/* 子 CLI 调度行：扁平轻量排布，去除独立灰色大外框 */}
        {supportsChildClis && (
          <div className="cmd-child-clis-row">
            <span className="cmd-child-clis-label">子 CLI：</span>
            <div className="cmd-child-clis-chips">
              {selectedProfiles.map((p) => {
                const labels = profileLabels(p, props.clis)
                return (
                  <span key={p.id} className="cmd-child-cli-chip">
                    <span className="chip-cli">{labels.cliLabel}</span>
                    <span className="chip-name">{labels.label}</span>
                    <button
                      type="button"
                      className="chip-remove"
                      title="从该命令中移除此 CLI"
                      aria-label="移除此 CLI"
                      onClick={() =>
                        setPendingChildCli({
                          command,
                          profileId: p.id,
                          label: `${labels.cliLabel} · ${labels.label}`
                        })
                      }
                    >
                      ✕
                    </button>
                  </span>
                )
              })}
              <div className="cmd-add-cli-wrapper">
                <button
                  type="button"
                  className="cmd-add-cli-btn"
                  onClick={() => setSelectingCliCmdId(selectingCliCmdId === command.id ? null : command.id)}
                  title="为该命令添加调度的子 CLI"
                >
                  + 添加 CLI
                </button>
                {selectingCliCmdId === command.id && (
                  <div className="cmd-cli-dropdown">
                    <div className="cmd-cli-dropdown-head">选择要调度的 CLI 档案</div>
                    {availableProfiles.length === 0 ? (
                      <div className="cmd-cli-dropdown-empty">
                        {props.cliConfigs.length === 0 ? '尚未配置任何 CLI 档案' : '所有已配置的 CLI 均已添加'}
                      </div>
                    ) : (
                      <div className="cmd-cli-dropdown-list">
                        {availableProfiles.map((p) => {
                          const labels = profileLabels(p, props.clis)
                          return (
                            <button
                              key={p.id}
                              type="button"
                              className="cmd-cli-dropdown-item"
                              onClick={() => handleAddChildCli(command, p.id)}
                            >
                              <span className="cli-tag">{labels.cliLabel}</span>
                              <span className="profile-name">{labels.label}</span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* 提示词正文区域：默认折叠隐藏，仅在用户点击「查看提示词」或「编辑正文」时展示 */}
        {isExpanded && (
          isEditing ? (
            <div className="cmd-editor-wrap">
              <textarea
                className="prompt-area"
                spellCheck={false}
                autoFocus
                value={shown}
                placeholder={kind ? DEFAULT_PROMPTS[kind] : '请输入命令提示词，使用 {query} 引用用户参数'}
                onChange={(e) => {
                  const next = e.target.value
                  const isDefault = kind && (next.trim() === '' || next === fallback)
                  change(command.id, { prompt: isDefault ? '' : next }, 400)
                }}
              />
              <div className="cmd-editor-footer">
                <span className="hint">编辑中 · 修改将自动落盘保存</span>
                <button
                  type="button"
                  className="primary"
                  onClick={() => toggleEditing(command.id, false)}
                  style={{ fontSize: 12, padding: '3px 12px' }}
                >
                  完成
                </button>
              </div>
            </div>
          ) : (
            <div
              className="cmd-view-box"
              onClick={() => toggleEditing(command.id, true)}
              title="点击切换到编辑框进行修改"
            >
              <pre className="cmd-view-content">{shown}</pre>
              <div className="cmd-view-overlay">
                <span>点击切换到编辑框</span>
              </div>
            </div>
          )
        )}
      </div>
    )

  }

  const builtinCommands = props.commands.filter((c) => Boolean(c.builtinKind))
  const customCommands = props.commands.filter((c) => !c.builtinKind)

  return (
    <>
      {/* 3c: 将默认命令和自定义命令区分开 */}
      <Section title="内置默认命令" hint="系统内置核心工作流，支持自主调度子 CLI 并行协同">
        <div className="callout">
          内置命令提示词支持 {PLACEHOLDER_HINT}。留空或恢复默认即自动沿用内置推荐逻辑。
        </div>
        {builtinCommands.map(renderCommandCard)}
      </Section>

      <Section
        title="自定义命令"
        hint="用户自建的拓展命令，通过占位符将任务委托给主终端或子 CLI"
        action={
          <button
            className="add"
            onClick={() =>
              props.onChange([
                ...props.commands,
                {
                  id: crypto.randomUUID(),
                  name: `my-command-${props.commands.filter((item) => !item.builtinKind).length + 1}`,
                  enabled: true,
                  allowChildClis: false,
                  childCliIds: [],
                  prompt: '请处理以下需求：\n{query}'
                }
              ])
            }
          >
            + 新增命令
          </button>
        }
      >
        {customCommands.length === 0 ? (
          <div className="empty">暂无自定义命令，点击右上角「+ 新增命令」进行添加</div>
        ) : (
          customCommands.map(renderCommandCard)
        )}
      </Section>

      {/* 3b: 默认注入卡片内优化，杜绝字竖着显示 */}
      <Section title="默认注入" hint="启动主 CLI 时追加到它的系统提示；下次启动会话生效">
        {props.injections.map((item) => {
          const isRename = item.builtinKind === 'rename' || item.builtinKind === 'taskname'
          return (
            <div className={`injection-card ${item.enabled ? '' : 'disabled'}`} key={item.id}>
              <div className="injection-card-head">
                <label className="switch-field">
                  <input
                    type="checkbox"
                    checked={item.enabled}
                    onChange={(e) => toggleInjection(item.id, e.target.checked)}
                  />
                  <span>{item.enabled ? '已启用' : '已关闭'}</span>
                </label>
                <b className="injection-card-title">{item.name}</b>
                <span className="injection-card-badge">系统注入</span>
              </div>

              <div className="injection-card-desc">{item.description}</div>

              {isRename && (
                <div className="injection-clis">
                  <span className="injection-clis-label">生效 CLI：</span>
                  <div className="injection-clis-options">
                    {[
                      { id: 'agy' as CliId, label: 'Antigravity CLI' },
                      { id: 'codex' as CliId, label: 'Codex CLI' },
                      { id: 'qoder' as CliId, label: 'Qoder CLI' },
                      { id: 'codebuddy' as CliId, label: 'CodeBuddy CLI' },
                      { id: 'pi' as CliId, label: 'Pi CLI' }
                    ].map((cli) => {
                      const targetList = item.targetClis ?? ['agy']
                      const checked = targetList.includes(cli.id)
                      return (
                        <label key={cli.id} className={`injection-cli-chip ${item.enabled ? '' : 'disabled'}`}>
                          <input
                            type="checkbox"
                            disabled={!item.enabled}
                            checked={checked}
                            onChange={(e) => {
                              const nextTargets = e.target.checked
                                ? [...new Set([...targetList, cli.id])]
                                : targetList.filter((id) => id !== cli.id)
                              props.onInjectionsChange(
                                props.injections.map((inj) =>
                                  inj.id === item.id ? { ...inj, targetClis: nextTargets } : inj
                                )
                              )
                            }}
                          />
                          <span>{cli.label}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
              )}

              {item.builtinKind === 'present' ? (
                <details className="injection-preview">
                  <summary>查看注入正文（只读）</summary>
                  <pre>
                    {buildPresentInjection(
                      bridge ? `http://127.0.0.1:${bridge.port}` : 'http://127.0.0.1:<bridge 端口>',
                      '<本会话 id>',
                      dialectForShell(props.terminal)
                    )}
                  </pre>
                </details>
              ) : isRename ? (
                <details className="injection-preview">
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
      </Section>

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
    </>
  )
}
