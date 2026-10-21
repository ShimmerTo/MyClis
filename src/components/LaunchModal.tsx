import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { TERMINALS } from '@shared/types'
import type { AppConfig, CliConfig, CliId, CliStatus, FlowConfig, TerminalKind, WslStatus } from '@shared/types'
import { validateFlow } from '@shared/flow'
import { validateTeam } from '@shared/team'
import { profileLabels } from '@shared/profile'
import { adoptConfig, installedClis, refreshCliStatuses, saveConfig, useNotes, useSettings } from '../store'
import {
  buildNotesPrompt,
  dirKey,
  noteKindLabel,
  noteStamp,
  noteTaskName,
  noteTitle,
  notesForDir,
  notesShowDone,
  sameDir,
  sortWorkDirs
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
  extraWorkDirs?: string[],
  /** 编排流程 id（省略 = 普通会话） */
  flowId?: string,
  /** CLI 团队 id（省略 = 普通会话） */
  teamId?: string,
  /** 编排任务名：由勾选便签结构化计算，避免投递文案首行的通用表头变成历史名称 */
  flowTask?: string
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
  const [pickFlowId, setPickFlowId] = useState<string>(() => cfg?.launch.lastFlowId ?? '')
  const [pickTeamId, setPickTeamId] = useState<string>(() => cfg?.launch.lastTeamId ?? '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  /** 要注入新会话的便签 id；换工作目录就清空 */
  const [checkedNoteIds, setCheckedNoteIds] = useState<Set<string>>(new Set())
  /** 项目目录按分组切换：默认「全部」，避免一屏铺开所有目录 */
  const [pickGroup, setPickGroup] = useState<'all' | 'ungrouped' | string>('all')
  const notes = useNotes()
  const [wsl, setWsl] = useState<WslStatus>({ available: false, distros: [] })
  const [wslChecking, setWslChecking] = useState(false)
  const wslSeq = useRef(0)

  const flows = cfg?.flows ?? []
  const flowValidation = useMemo(() => {
    if (!cfg) return new Map<string, string[]>()
    const cliIds = cfg.cliConfigs.map((p) => p.id)
    const map = new Map<string, string[]>()
    for (const f of cfg.flows ?? []) {
      map.set(f.id, validateFlow(f, { cliIds }))
    }
    return map
  }, [cfg])

  const teams = cfg?.teams ?? []
  const teamValidation = useMemo(() => {
    if (!cfg) return new Map<string, string[]>()
    const profileIds = cfg.cliConfigs.map((p) => p.id)
    return new Map((cfg.teams ?? []).map((team) => [team.id, validateTeam(team, { profileIds })]))
  }, [cfg])

  const selectedFlow = flows.find((f) => f.id === pickFlowId)
  const selectedFlowErrors = selectedFlow ? (flowValidation.get(selectedFlow.id) ?? []) : []
  const isFlowActive = Boolean(selectedFlow && selectedFlowErrors.length === 0)
  const selectedTeam = teams.find((t) => t.id === pickTeamId)
  const selectedTeamErrors = selectedTeam ? (teamValidation.get(selectedTeam.id) ?? []) : []
  const isTeamActive = Boolean(selectedTeam && selectedTeamErrors.length === 0)

  // 上次选中的项目可能已经在设置页被删掉：不在列表里的直接丢掉
  const dirs = sortWorkDirs((cfg?.workDirs ?? []).filter((d) => d.trim()))
  const savedDirs = (cfg?.launch.workDirs ?? []).filter((d) => dirs.includes(d))
  const selectedDirs = pickDirs ?? savedDirs
  // 主项目 = 第一个选中的；编排模式同样以这里的选择为执行目录
  const baseWorkDir = selectedDirs[0] ?? ''

  // 目录分组的顶部切换：全部 / 各分组 / 未分组；分组被删后自动回到「全部」
  const dirGroups = cfg?.workDirGroups ?? []
  const groupIdOf = new Map<string, string>()
  for (const group of dirGroups) {
    // 分组、目录列表与设置页必须共用 notes.dirKey：只去尾分隔符不转正斜杠会让同一目录出现两次
    for (const dir of group.dirs) groupIdOf.set(dirKey(dir), group.id)
  }
  const activeGroup =
    pickGroup === 'all' || pickGroup === 'ungrouped' || dirGroups.some((group) => group.id === pickGroup)
      ? pickGroup
      : 'all'
  const groupMembers = (groupId: string): string[] => {
    const group = dirGroups.find((item) => item.id === groupId)
    if (!group) return []
    return dirs.filter((dir) => group.dirs.some((member) => sameDir(member, dir)))
  }
  const ungroupedDirs = dirs.filter((dir) => !groupIdOf.has(dirKey(dir)))
  const visibleDirs =
    activeGroup === 'all'
      ? dirs
      : activeGroup === 'ungrouped'
        ? ungroupedDirs
        : groupMembers(activeGroup)

  // 换主项目就清空勾选：上一个目录的便签不该跟着注入到新目录的会话里
  const mainDir = baseWorkDir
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
  const extraWorkDirs = selectedDirs.slice(1)
  const effectiveWorkDir = baseWorkDir
  const effectiveSelectedDirs = selectedDirs

  const availableProfiles = cfg.cliConfigs.filter((profile) =>
    installed.some((status) => status.id === profile.cli)
  )
  const savedMainAvailable = availableProfiles.some((profile) => profile.id === cfg.launch.mainCliId)
  const baseProfileId =
    pickProfileId || (savedMainAvailable ? cfg.launch.mainCliId : '') || availableProfiles[0]?.id || ''
  // 团队模式的主 CLI 由团队配置锁定；普通会话与编排会话都由这里选择
  const effectiveProfileId = isTeamActive && selectedTeam?.mainProfileId
    ? selectedTeam.mainProfileId
    : baseProfileId
  const mainProfile = cfg.cliConfigs.find((profile) => profile.id === effectiveProfileId)
  const mainLabels = mainProfile ? profileLabels(mainProfile, clis) : undefined
  const cliOk = !!mainProfile && availableProfiles.some((profile) => profile.id === mainProfile.id)
  const mainCliStatus = clis.find((cli) => cli.id === mainProfile?.cli)
  const mainPermissionOptions = mainCliStatus?.permissionOptions ?? []
  const currentMainPermission =
    mainPermissionOptions.find((opt) => opt.id === mainProfile?.permissionMode) ?? mainPermissionOptions[0]
  // 注入列表默认过滤已完成，与浮窗/管理页共用同一个「显示已完成」开关
  const dirNotes = notesForDir(notes, effectiveWorkDir)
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

  /** 统一就地修改某个 CLI 档案的运行权限并写盘持久化 */
  const updateProfilePermission = (targetId: string, permissionMode: string): void => {
    if (!cfg) return
    const nextProfiles = cfg.cliConfigs.map((item) =>
      item.id === targetId ? { ...item, permissionMode } : item
    )
    savePatch({ cliConfigs: nextProfiles })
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
      if (isFlowActive && selectedFlow) {
        // 编排模式：记住本次选择的目录与编排；主 CLI 沿用下方选择，不覆盖普通会话的 mainCliId
        await saveConfig({
          ...cfg,
          launch: {
            ...cfg.launch,
            workDir: effectiveWorkDir,
            workDirs: effectiveSelectedDirs,
            lastFlowId: selectedFlow.id,
            lastTeamId: undefined
          }
        })
      } else if (isTeamActive && selectedTeam) {
        // 团队模式：记住本次选择的目录与团队；主 CLI 由团队锁定，不覆盖普通会话的 mainCliId
        await saveConfig({
          ...cfg,
          launch: {
            ...cfg.launch,
            workDir: effectiveWorkDir,
            workDirs: effectiveSelectedDirs,
            lastTeamId: selectedTeam.id,
            lastFlowId: undefined
          }
        })
      } else {
        // 普通会话：正常持久化目录与主 CLI，并清空 lastFlowId / lastTeamId
        const launchConfig = {
          ...cfg.launch,
          mainCliId: mainProfile.id,
          workDir: effectiveWorkDir,
          workDirs: effectiveSelectedDirs,
          lastFlowId: undefined,
          lastTeamId: undefined
        }
        await saveConfig({ ...cfg, launch: launchConfig })
      }
      // 勾选的便签随首条消息投递；不勾就按原来的空启动
      const picked = availableNotes.filter((note) => checkedNoteIds.has(note.id))
      const { text, omitted } = buildNotesPrompt(picked)
      if (omitted > 0) toast(`便签内容过长，已省略 ${omitted} 条`)
      const effectivePicked = picked.slice(0, picked.length - omitted)
      const flowTask = isFlowActive && effectivePicked[0] ? noteTaskName(effectivePicked[0]) : undefined
      onLaunch(
        effectiveWorkDir,
        mainProfile.id,
        mainProfile.cli,
        text || undefined,
        effectivePicked.map((note) => note.id),
        extraWorkDirs,
        isFlowActive ? selectedFlow?.id : undefined,
        isTeamActive ? selectedTeam?.id : undefined,
        flowTask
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
          <h2>编排方式</h2>
          <span className="hint">
            {isTeamActive
              ? `已启用 CLI 团队「${selectedTeam!.name}」，主 CLI 按成员擅长自主调度子 CLI`
              : isFlowActive
                ? `已启用「${selectedFlow!.name}」，主 CLI 与工作目录在下方选择`
                : '默认普通会话；选择已通过校验的编排或 CLI 团队可自动化串联多个 CLI'}
          </span>
          <span className="spacer" />
          <button type="button" onClick={() => onNav('run')}>编排/团队管理</button>
        </div>
        <div className="launch-switch-group">
          <button
            type="button"
            className={`launch-switch-pill ${!isFlowActive && !isTeamActive ? 'on' : ''}`}
            onClick={() => {
              setPickFlowId('')
              setPickTeamId('')
            }}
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
                onClick={() => {
                  setPickTeamId('')
                  setPickFlowId(f.id)
                }}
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
          <h2>项目目录</h2>
          <span className="hint">
            {isFlowActive || isTeamActive
              ? '编排/团队在选中的主项目中执行；可多选，第一个是主项目'
              : '可多选：第一个是主项目（主终端在它里面跑），其余是子项目；再点一次取消选择'}
          </span>
          <span className="spacer" />
          <button onClick={() => onNav('run')}>管理</button>
        </div>
        {dirs.length === 0 && <div className="empty">还没有工作目录 —— 到左侧「目录」页添加至少 1 个。</div>}
        {dirGroups.length > 0 && (
          <div className="pick-group-tabs" role="tablist" aria-label="按分组筛选项目目录">
            <button
              type="button"
              role="tab"
              aria-selected={activeGroup === 'all'}
              className={`pick-group-tab ${activeGroup === 'all' ? 'on' : ''}`}
              onClick={() => setPickGroup('all')}
            >
              全部
              <span className="pick-group-count">{dirs.length}</span>
            </button>
            {dirGroups.map((group) => {
              const count = groupMembers(group.id).length
              return (
                <button
                  key={group.id}
                  type="button"
                  role="tab"
                  aria-selected={activeGroup === group.id}
                  className={`pick-group-tab ${activeGroup === group.id ? 'on' : ''}`}
                  onClick={() => setPickGroup(group.id)}
                  title={group.name}
                >
                  {group.name}
                  <span className="pick-group-count">{count}</span>
                </button>
              )
            })}
            {ungroupedDirs.length > 0 && (
              <button
                type="button"
                role="tab"
                aria-selected={activeGroup === 'ungrouped'}
                className={`pick-group-tab ${activeGroup === 'ungrouped' ? 'on' : ''}`}
                onClick={() => setPickGroup('ungrouped')}
              >
                未分组
                <span className="pick-group-count">{ungroupedDirs.length}</span>
              </button>
            )}
          </div>
        )}
        {dirs.length > 0 && visibleDirs.length === 0 && (
          <div className="empty">这个分组还没有目录 —— 到设置页「目录」把项目移进来。</div>
        )}
        <div className="pick-grid">
          {visibleDirs.map((d) => {
            const index = effectiveSelectedDirs.indexOf(d)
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
          <span className="hint">
            {isTeamActive
              ? `已按团队「${selectedTeam!.name}」锁定主 CLI`
              : isFlowActive
                ? '编排会话的主 CLI 由这里选择（负责总结与归档）'
                : '从设置页配置的 CLI 中选择一个'}
          </span>
          <span className="spacer" />
          <button onClick={() => onNav('run')}>编辑配置</button>
        </div>
        <ProfileChoiceGrid
          profiles={cfg.cliConfigs}
          clis={clis}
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
            <select
              className={`main-permission-select ${currentMainPermission?.dangerous ? 'danger-select' : ''}`}
              value={mainProfile.permissionMode}
              title={currentMainPermission?.description}
              onChange={(e) => updateProfilePermission(mainProfile.id, e.target.value)}
            >
              {mainPermissionOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}{opt.dangerous ? '（高危）' : ''}
                </option>
              ))}
            </select>
            {currentMainPermission?.description && (
              <span className="perm-desc">{currentMainPermission.description}</span>
            )}
          </div>
        )}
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

      {/* 命令块只服务普通会话的自由对话；编排与团队模式下子任务由主 CLI 自主安排，不再展示 */}
      {!isFlowActive && !isTeamActive && (
        <div className="launch-tasks-grid">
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
                commands: cfg.commands.map((item) => item.id === command.id ? { ...item, childCliIds } : item)
              })}
              onPermissionChange={updateProfilePermission}
            />
          ))}
        </div>
      )}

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
          {effectiveWorkDir && cliOk ? (
            <>
              <b>{mainLabels?.label ?? ''}</b>
              <span className="dim"> · {effectiveWorkDir}</span>
              {extraWorkDirs.length > 0 && (
                <span className="dim"> · 子项目 {extraWorkDirs.length} 个</span>
              )}
              {isTeamActive && selectedTeam && (
                <span className="dim"> · 团队 {selectedTeam.members.length} 人</span>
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
          disabled={!effectiveWorkDir || !cliOk || busy}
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
  onPermissionChange?: (profileId: string, permissionMode: string) => void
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
          {props.selectedIds.map((id) => {
            const profile = props.profiles.find((item) => item.id === id)
            if (!profile) return null
            const { label } = profileLabels(profile, props.clis)
            // 没装上的留着可取消，但要让人看出来它这会儿跑不了
            const missing = !props.clis.find((item) => item.id === profile.cli)?.installed
            const status = props.clis.find((item) => item.id === profile.cli)
            const permissionOptions = status?.permissionOptions ?? []
            const currentPermission =
              permissionOptions.find((opt) => opt.id === profile.permissionMode) ?? permissionOptions[0]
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
                <span className="selected-row-info">
                  <b>{label}</b>
                  <small>
                    {profile.model || '默认模型'}
                    {missing ? ' · 未检测到' : ''}
                  </small>
                </span>
                {permissionOptions.length > 0 && props.onPermissionChange && (
                  <div className="row-permission-cell">
                    <select
                      className={`row-permission-select ${currentPermission?.dangerous ? 'danger-select' : ''}`}
                      value={profile.permissionMode}
                      title={
                        currentPermission?.description
                          ? `运行权限：${currentPermission.label} · ${currentPermission.description}`
                          : `运行权限：${currentPermission?.label ?? profile.permissionMode}`
                      }
                      onChange={(e) => props.onPermissionChange?.(profile.id, e.target.value)}
                    >
                      {permissionOptions.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}{opt.dangerous ? '（高危）' : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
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
