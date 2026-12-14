import { useEffect, useMemo, useRef, useState } from 'react'
import type { AppConfig, CliId, Note } from '@shared/types'
import { validateFlow } from '@shared/flow'
import { validateTeam } from '@shared/team'
import { profileLabels } from '@shared/profile'
import { adoptConfig, installedClis, saveConfig, useNotes, useSettings } from '../store'
import {
  buildNotesPrompt,
  dirBase,
  dirKey,
  ipcErrorText,
  noteContentForPaths,
  noteTaskName,
  notesForDir,
  notesShowDone,
  sameDir,
  sortWorkDirs
} from '../notes'
import { toast, toastFail, toastOk } from './ToastHost'
import type { LaunchPrefill } from '../launchPrefill'

/** onLaunch 的统一签名：启动页汇总选择后交给 App 拉起会话 */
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
  flowTask?: string,
  /** 勾选的便签里有不属于主项目目录的（便签页跨目录带入）时为 true */
  allowCrossDirNotes?: boolean
) => void

interface Options {
  onLaunch: LaunchHandler
  /** 便签页执行带来的预填：主项目目录、预勾选便签与上次用的 CLI 档案 */
  prefill?: LaunchPrefill | null
  /** 预填读取后通知调用方清空，离开再回来不会重复带入 */
  onPrefillConsumed?: () => void
}

/**
 * 启动表单的唯一状态源：启动首页与高级设置浮层共用。
 * 只管选择与提交，不渲染任何界面。
 */
export function useLaunchForm({ onLaunch, prefill: initialPrefill, onPrefillConsumed }: Options) {
  const { cfg, setCfg, clis, loadError } = useSettings()
  const notes = useNotes()
  /** 预填批次：挂载时与之后从便签页再「执行」时都会写入，用户页内改动由各自的 state 管 */
  const prefill = useRef<LaunchPrefill | null>(initialPrefill ?? null)
  const consumed = useRef(onPrefillConsumed)
  consumed.current = onPrefillConsumed
  useEffect(() => {
    if (prefill.current) consumed.current?.()
  }, [])
  /** 当前表单承载的是不是「便签批次」：批次存在时至少要保留一条可投递内容 */
  const [prefillMode, setPrefillMode] = useState((initialPrefill?.noteIds.length ?? 0) > 0)
  /** 已套用过的预填对象：父级重渲染传同一对象时不重复套用 */
  const appliedPrefill = useRef<LaunchPrefill | null>(initialPrefill ?? null)
  /** 本次选中的项目（按选择顺序）；null = 还没动过，用配置里上次的选择 */
  const [pickDirs, setPickDirs] = useState<string[] | null>(() =>
    prefill.current?.workDir ? [prefill.current.workDir] : null
  )
  const [pickProfileId, setPickProfileId] = useState(initialPrefill?.profileId ?? '')
  // 上次用哪种编排方式就以哪种方式回填；旧配置没有 lastMode 时按 id 推断
  const savedMode = cfg?.launch.lastMode ?? (cfg?.launch.lastFlowId ? 'flow' : cfg?.launch.lastTeamId ? 'team' : 'normal')
  const [pickFlowId, setPickFlowId] = useState<string>(() => (savedMode === 'flow' ? cfg?.launch.lastFlowId ?? '' : ''))
  const [pickTeamId, setPickTeamId] = useState<string>(() => (savedMode === 'team' ? cfg?.launch.lastTeamId ?? '' : ''))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  /** 要注入新会话的便签 id；换工作目录就清空（便签页带入的预填除外，首次不清） */
  const [checkedNoteIds, setCheckedNoteIds] = useState<Set<string>>(
    () => new Set(prefill.current?.noteIds ?? [])
  )
  /**
   * 便签页带入的批次是否仍处于「待确认」状态：
   * 为真时至少保留一条便签才允许执行；用户改目录 / 输入新任务后释放，不再拦普通启动。
   */
  const [prefillActive, setPrefillActive] = useState(prefillMode)
  /** 项目目录按分组切换：默认「全部」，避免一屏铺开所有目录 */
  const [pickGroup, setPickGroup] = useState<'all' | 'ungrouped' | string>('all')
  /** 项目目录「管理」弹窗：清单与增删在弹层里完成，不再跳去 CLI 编排页 */
  const [dirManageOpen, setDirManageOpen] = useState(false)
  const [taskText, setTaskText] = useState('')
  // 改打新任务就不再强制至少一条便签：文本本身就构成可投递内容
  useEffect(() => {
    if (taskText.trim()) setPrefillActive(false)
  }, [taskText])
  /**
   * 本次启动的草稿便签：第一次粘贴/拖入文件时落成，之后连续粘贴的多份文件、
   * 以及输入框里写的文字都归到这一条，不再每粘一次就多出一条便签。
   */
  const [draftNote, setDraftNote] = useState<Note | null>(null)
  /** 草稿便签上的附件路径（输入框底部按附件展示，点击可预览） */
  const [attachments, setAttachments] = useState<string[]>([])
  /** 草稿便签与附件的权威副本：连续粘贴时事件回调读 state 会拿到上一帧的旧值 */
  const draftRef = useRef<Note | null>(null)
  const attachRef = useRef<string[]>([])
  /** 这条草稿便签是否已经在整表推送里出现过：用于区分「刚建好还没推送」和「被别处删了」 */
  const draftSeen = useRef(false)
  /** 写便签的串行队列：连续粘贴 / 粘贴后立刻删除，按顺序落盘，绝不会各建一条便签 */
  const writeChain = useRef<Promise<void>>(Promise.resolve())
  /** 目录代次：切换主项目后，队列里还没跑完的旧目录写入直接作废 */
  const intakeGen = useRef(0)

  /** 丢掉当前草稿便签与附件条（不删已落盘的便签），并作废队列里未跑完的旧写入 */
  const resetDraftIntake = (): void => {
    intakeGen.current += 1
    draftRef.current = null
    attachRef.current = []
    draftSeen.current = false
    setDraftNote(null)
    setAttachments([])
  }

  // 配置里的运行方式可能被其它入口改写，这里跟着外部值同步；本页自己的选择写回时值一致，不会抖动
  const cfgMode = cfg?.launch.lastMode ?? (cfg?.launch.lastFlowId ? 'flow' : cfg?.launch.lastTeamId ? 'team' : 'normal')
  const cfgFlowId = cfgMode === 'flow' ? cfg?.launch.lastFlowId ?? '' : ''
  const cfgTeamId = cfgMode === 'team' ? cfg?.launch.lastTeamId ?? '' : ''
  useEffect(() => {
    setPickFlowId(cfgFlowId)
    setPickTeamId(cfgTeamId)
  }, [cfgMode, cfgFlowId, cfgTeamId])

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
  // 配置里的目录与便签存储的目录可能只在大小写 / 尾分隔符上不同：用 sameDir 归一后再回填配置原值
  const savedDirs = (cfg?.launch.workDirs ?? [])
    .map((dir) => dirs.find((item) => sameDir(item, dir)))
    .filter((dir): dir is string => !!dir)
  // 侧栏「工作目录」的 + 与目录行的 + 都会改写 launch.workDirs（默认选中目标目录）：
  // 外部配置换了选中项，就丢掉本页的临时选择、回到配置值
  const savedDirsSig = (cfg?.launch.workDirs ?? []).join('\u0001')
  const savedDirsSigRef = useRef(savedDirsSig)
  useEffect(() => {
    if (savedDirsSigRef.current === savedDirsSig) return
    savedDirsSigRef.current = savedDirsSig
    setPickDirs(null)
  }, [savedDirsSig])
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

  // 换主项目就清空勾选：上一个目录的便签不该跟着注入到新目录的会话里。
  // 用「上一次的实际主项目」比较，而不是「当前值不等于预填目录就清」：
  // 后者在预填目录为空、或配置异步到达导致 mainDir 从占位值变成真实目录时会误清预勾选；
  // 也天然兼容 StrictMode 的 effect 重放（重放时 mainDir 没变）。
  const mainDir = baseWorkDir
  const prevMainDir = useRef<string | null>(null)
  const checkedIdsRef = useRef(checkedNoteIds)
  checkedIdsRef.current = checkedNoteIds
  useEffect(() => {
    // 配置未就绪时 baseWorkDir 还是占位值，等真实目录到位再开始记基线
    if (!cfg) return
    if (prevMainDir.current === null) {
      prevMainDir.current = mainDir
      return
    }
    if (sameDir(prevMainDir.current, mainDir)) return
    const previous = prevMainDir.current
    prevMainDir.current = mainDir
    // 上一次还没有主项目（首次选目录）不算切换：保留便签页带入的预勾选
    if (!previous) return
    if (checkedIdsRef.current.size > 0) toast('已切换主项目，已取消勾选的便签')
    setCheckedNoteIds(new Set())
    // 草稿便签属于旧目录：换目录后重新开始收附件，队列里没跑完的旧目录写入也一并作废
    resetDraftIntake()
    setPrefillActive(false)
  }, [mainDir, cfg])

  // 启动页常驻（菜单页不再随切换卸载）：从便签页再次「执行」时不会重新挂载，
  // 新的预填批次必须就地套用，否则预勾选与目录都停留在首次挂载时的状态。
  useEffect(() => {
    if (!initialPrefill || initialPrefill === appliedPrefill.current) return
    appliedPrefill.current = initialPrefill
    prefill.current = initialPrefill
    const hasNotes = initialPrefill.noteIds.length > 0
    setPrefillMode(hasNotes)
    setPrefillActive(hasNotes)
    setPickDirs(initialPrefill.workDir ? [initialPrefill.workDir] : null)
    setCheckedNoteIds(new Set(initialPrefill.noteIds))
    // 与首次挂载口径一致：批次没带档案就回落到启动页默认，不沿用上一批
    setPickProfileId(initialPrefill.profileId ?? '')
    setTaskText('')
    // 上一批的草稿便签与附件不属于本批次
    resetDraftIntake()
    // 主项目随批次而变、不是用户手动切的：基线直接记成批次落地目录（workDir 为空则回落到
    // 配置里当前选中，与 setPickDirs(null) 的结果一致）。不能置 null 等下一轮重记——
    // 目录没变化时那条 effect 不会重跑，之后第一次手动切目录就会漏掉「清空勾选」
    prevMainDir.current = initialPrefill.workDir || savedDirs[0] || ''
    consumed.current?.()
  }, [initialPrefill])

  // 便签被其它窗口（独立便签窗口 / 手机端）删除后，勾选集合里的 stale id 不能继续算作可执行。
  // 便签页带入时 useNotes 已持有当时的整表缓存，首次推送为空就是「真的没有便签」，不能提前返回。
  useEffect(() => {
    const alive = new Set(notes.map((note) => note.id))
    // 草稿便签被独立便签窗口 / 手机端删掉后本地还指着它，执行时一定会失败：这里一并清空
    const draft = draftRef.current
    if (draft) {
      if (alive.has(draft.id)) draftSeen.current = true
      else if (draftSeen.current) {
        draftRef.current = null
        attachRef.current = []
        draftSeen.current = false
        setDraftNote(null)
        setAttachments([])
      }
    }
    setCheckedNoteIds((old) => {
      const next = new Set([...old].filter((id) => alive.has(id)))
      return next.size === old.size ? old : next
    })
  }, [notes])

  const installed = installedClis(clis)
  const extraWorkDirs = selectedDirs.slice(1)
  const effectiveWorkDir = baseWorkDir
  // IPC 往返期间用户可能切走目录：回调返回后用最新目录校验，避免旧目录便签被塞进新目录的勾选
  const effectiveWorkDirRef = useRef(effectiveWorkDir)
  effectiveWorkDirRef.current = effectiveWorkDir

  const availableProfiles = (cfg?.cliConfigs ?? []).filter((profile) =>
    installed.some((status) => status.id === profile.cli)
  )
  const savedMainAvailable = availableProfiles.some((profile) => profile.id === cfg?.launch.mainCliId)
  // 预填档案可能已被删除：不可用就回落到配置里的主 CLI / 第一个可用档案
  const pickProfileAvailable = availableProfiles.some((profile) => profile.id === pickProfileId)
  const baseProfileId =
    (pickProfileAvailable ? pickProfileId : '') ||
    (savedMainAvailable ? cfg?.launch.mainCliId ?? '' : '') ||
    availableProfiles[0]?.id ||
    ''
  // 团队模式的主 CLI 由团队配置锁定；普通会话与编排会话都由这里选择
  const effectiveProfileId = isTeamActive && selectedTeam?.mainProfileId ? selectedTeam.mainProfileId : baseProfileId
  const mainProfile = cfg?.cliConfigs.find((profile) => profile.id === effectiveProfileId)
  const mainLabels = mainProfile ? profileLabels(mainProfile, clis) : undefined
  const cliOk = !!mainProfile && availableProfiles.some((profile) => profile.id === mainProfile.id)
  const mainCliStatus = clis.find((cli) => cli.id === mainProfile?.cli)
  const mainPermissionOptions = mainCliStatus?.permissionOptions ?? []
  const currentMainPermission =
    mainPermissionOptions.find((opt) => opt.id === mainProfile?.permissionMode) ?? mainPermissionOptions[0]
  // 注入列表默认过滤已完成，与浮窗/管理页共用同一个「显示已完成」开关；
  // 便签页带入的便签允许跨工作目录，且不受已完成筛选影响（用户已在便签页明确勾过）
  const dirNotes = notesForDir(notes, effectiveWorkDir)
  const prefillNotes = prefillMode
    ? notes.filter((note) => prefill.current!.noteIds.includes(note.id) && note.kind !== 'remark')
    : []
  const dirAvailable = (notesShowDone() ? dirNotes : dirNotes.filter((note) => note.status !== 'done'))
    // 备注是产出的附属说明，不能当任务投递：启动页的便签选择器与便签页执行口径保持一致
    .filter((note) => note.kind !== 'remark')
  const listedIds = new Set(dirAvailable.map((note) => note.id))
  const availableNotes = [...dirAvailable, ...prefillNotes.filter((note) => !listedIds.has(note.id))]

  const savePatch = (p: Partial<AppConfig>): void => {
    if (!cfg) return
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
  const patchLaunch = (p: Partial<AppConfig['launch']>): void => {
    if (!cfg) return
    savePatch({ launch: { ...cfg.launch, ...p } })
  }

  /** 项目卡片点一次选中、再点一次取消；选中的第一个是主项目，后面的是子项目 */
  const toggleDir = (dir: string): void => {
    const next = selectedDirs.includes(dir) ? selectedDirs.filter((d) => d !== dir) : [...selectedDirs, dir]
    setPickDirs(next)
    patchLaunch({ workDirs: next, workDir: next[0] ?? '' })
  }

  const toggleNote = (id: string): void => {
    setCheckedNoteIds((old) => {
      const next = new Set(old)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /** 附件路径去重时忽略分隔符与大小写差异（Windows 盘符路径） */
  const attachKey = (path: string): string => path.replace(/\//g, '\\').toLowerCase()

  /** 附件/草稿便签的串行写入：连续操作排队执行，失败只提示一次 */
  const enqueueWrite = (task: () => Promise<void>): void => {
    writeChain.current = writeChain.current
      .then(task)
      .catch((error: unknown) => toastFail(ipcErrorText(error)))
  }

  /** 一条便签只有附件时用它当标题；多文件用「粘贴的文件 N 个」 */
  const attachTitle = (list: string[]): string => {
    if (list.length > 1) return `粘贴的文件 ${list.length} 个`
    const name = list[0].replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
    return name || '粘贴的文件'
  }

  /**
   * 粘贴 / 拖入文件：全部写进同一条草稿便签。
   *
   * 附件先进 ref + 附件条（立即可见），落盘排在串行队列里：连续粘好几批文件时，
   * 第一条建便签、后面的都只更新同一条，不会出现「粘一次多一条」；输入框里的文字
   * 保持原样，执行时再一起并进去。
   */
  const captureFileNote = async (paths: string[]): Promise<void> => {
    if (!effectiveWorkDir) {
      toastFail('先选择工作目录，再粘贴文件')
      return
    }
    const seen = new Set(attachRef.current.map(attachKey))
    let added = 0
    for (const raw of paths) {
      const path = raw.trim()
      if (!path) continue
      const key = attachKey(path)
      if (seen.has(key)) continue
      seen.add(key)
      attachRef.current = [...attachRef.current, path]
      added += 1
    }
    if (added === 0) {
      toast('这些文件已经在附件里了')
      return
    }
    setAttachments([...attachRef.current])
    const gen = intakeGen.current
    enqueueWrite(async () => {
      if (gen !== intakeGen.current) return
      const list = [...attachRef.current]
      const content = noteContentForPaths(list)
      let note = draftRef.current
      if (note) {
        await window.clichilds.notesUpdate({ id: note.id, content })
        note = { ...note, content }
        draftRef.current = note
        setDraftNote(note)
      } else {
        note = await window.clichilds.notesAdd({
          workDir: effectiveWorkDir,
          kind: 'text',
          content,
          title: attachTitle(list)
        })
        // 落盘期间切了目录：便签已经归属原目录，别再挂到新目录的输入框上
        if (!sameDir(note.workDir, effectiveWorkDirRef.current)) {
          toastOk(`目录已切换，附件已留在 ${dirBase(note.workDir)}`)
          return
        }
        draftRef.current = note
        draftSeen.current = false
        setDraftNote(note)
      }
      setAttachments([...attachRef.current])
      setCheckedNoteIds((old) => new Set(old).add(note!.id))
      toastOk(`已加入附件：${attachRef.current.length} 个`)
    })
  }

  /** 从草稿便签里移除一个附件：输入框底部的附件条与便签正文同步更新 */
  const removeAttachment = (path: string): void => {
    attachRef.current = attachRef.current.filter((item) => item !== path)
    setAttachments([...attachRef.current])
    const note = draftRef.current
    if (!note) return
    const gen = intakeGen.current
    // 附件删光又没写文字：这条便签是本页为附件建的，连便签一起撤掉，不留空条
    if (attachRef.current.length === 0 && !taskText.trim()) {
      draftRef.current = null
      draftSeen.current = false
      setDraftNote(null)
      setCheckedNoteIds((old) => {
        const next = new Set(old)
        next.delete(note.id)
        return next
      })
      enqueueWrite(() => window.clichilds.notesRemove(note.id))
      return
    }
    enqueueWrite(async () => {
      if (gen !== intakeGen.current || draftRef.current?.id !== note.id) return
      const content = noteContentForPaths(attachRef.current)
      await window.clichilds.notesUpdate({ id: note.id, content })
      draftRef.current = { ...note, content }
      setDraftNote(draftRef.current)
    })
  }

  const selectNormalMode = (): void => {
    setPickFlowId('')
    setPickTeamId('')
    patchLaunch({ lastMode: 'normal' })
  }
  const selectFlow = (id: string): void => {
    setPickTeamId('')
    setPickFlowId(id)
    patchLaunch({ lastMode: 'flow', lastFlowId: id })
  }
  const selectTeam = (id: string): void => {
    setPickFlowId('')
    setPickTeamId(id)
    patchLaunch({ lastMode: 'team', lastTeamId: id })
  }

  const launch = async (): Promise<void> => {
    if (!cfg) return
    setErr('')
    setBusy(true)
    try {
      if (!mainProfile) throw new Error('请选择主 CLI')
      // 先把附件的写盘队列跑完：粘贴后立刻回车也不会漏掉刚加进来的文件
      await writeChain.current
      const draftNow = draftRef.current
      const attachNow = attachRef.current
      // 便签页带入的批次已没有可投递内容（便签被删/清空）时不要拉起一个空任务的主会话
      const pickedNow = availableNotes.filter((note) => checkedNoteIds.has(note.id))
      // 草稿便签被取消勾选 = 本轮不投递它，附件也就不算「可执行内容」
      const draftChecked = !draftNow || checkedNoteIds.has(draftNow.id)
      const hasContent = !!taskText.trim() || pickedNow.length > 0 || (attachNow.length > 0 && draftChecked)
      if (prefillMode && !hasContent) throw new Error('所选便签已不存在，请回到便签页重新选择')
      if (isFlowActive && selectedFlow) {
        // 编排模式：记住本次选择的目录与编排；主 CLI 沿用下方选择，不覆盖普通会话的 mainCliId
        await saveConfig({
          ...cfg,
          launch: {
            ...cfg.launch,
            workDir: effectiveWorkDir,
            workDirs: selectedDirs,
            lastMode: 'flow',
            lastFlowId: selectedFlow.id
          }
        })
      } else if (isTeamActive && selectedTeam) {
        // 团队模式：记住本次选择的目录与团队；主 CLI 由团队锁定，不覆盖普通会话的 mainCliId
        await saveConfig({
          ...cfg,
          launch: {
            ...cfg.launch,
            workDir: effectiveWorkDir,
            workDirs: selectedDirs,
            lastMode: 'team',
            lastTeamId: selectedTeam.id
          }
        })
      } else {
        // 普通会话：正常持久化目录与主 CLI，保留上次编排 / 团队的 id 供下次回填
        const launchConfig = {
          ...cfg.launch,
          mainCliId: mainProfile.id,
          workDir: effectiveWorkDir,
          workDirs: selectedDirs,
          lastMode: 'normal' as const
        }
        await saveConfig({ ...cfg, launch: launchConfig })
      }
      // 输入的任务与附件统一落进同一条便签：已有草稿就更新它，没有才新建，
      // 这样「粘贴文件 + 再粘文件 + 输入文字」始终只对应一个便签。
      const typed = taskText.trim()
      let picked: Note[] = availableNotes.filter((note) => checkedNoteIds.has(note.id))
      let execute = prefillMode
      const draftBody = [typed, noteContentForPaths(attachNow)].filter(Boolean).join('\n\n')
      if (draftChecked && draftBody) {
        const firstLine = typed.split('\n').map((line) => line.trim()).find(Boolean) ?? ''
        const title = firstLine ? firstLine.slice(0, 40) : (draftNow?.title || '启动任务')
        let note = draftNow
        if (note) {
          await window.clichilds.notesUpdate({ id: note.id, content: draftBody, title })
          note = { ...note, content: draftBody, title }
        } else {
          note = await window.clichilds.notesAdd({
            workDir: effectiveWorkDir,
            kind: 'text',
            content: draftBody,
            title
          })
        }
        draftRef.current = note
        setDraftNote(note)
        picked = [...picked.filter((item) => item.id !== note!.id), note]
        execute = true
      } else if (typed) {
        // 草稿被取消勾选：输入的文字单独落一条便签，绝不去改写草稿里的附件正文
        const firstLine = typed.split('\n').map((line) => line.trim()).find(Boolean) ?? ''
        const note = await window.clichilds.notesAdd({
          workDir: effectiveWorkDir,
          kind: 'text',
          content: typed,
          title: firstLine.slice(0, 40) || '启动任务'
        })
        picked = [...picked, note]
        execute = true
      }
      const { text, omitted } = buildNotesPrompt(picked, execute)
      if (omitted > 0) toast(`便签内容过长，已省略 ${omitted} 条`)
      const effectivePicked = picked.slice(0, picked.length - omitted)
      const flowTask = isFlowActive && effectivePicked[0] ? noteTaskName(effectivePicked[0]) : undefined
      const allowCrossDirNotes = effectivePicked.some((note) => !sameDir(note.workDir, effectiveWorkDir))
      onLaunch(
        effectiveWorkDir,
        mainProfile.id,
        mainProfile.cli,
        text || undefined,
        effectivePicked.map((note) => note.id),
        extraWorkDirs,
        isFlowActive ? selectedFlow?.id : undefined,
        isTeamActive ? selectedTeam?.id : undefined,
        flowTask,
        allowCrossDirNotes
      )
      // 启动页常驻不卸载：成功进入终端后要自己复位，否则回到本页永远停在「启动中…」，
      // 上一批的任务文本与勾选也会原样留着，容易被误再次投递
      setBusy(false)
      setErr('')
      setPrefillMode(false)
      setPrefillActive(false)
      setCheckedNoteIds(new Set())
      setTaskText('')
      prefill.current = null
      resetDraftIntake()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  return {
    cfg,
    setCfg,
    clis,
    loadError,
    notes,
    pickDirs,
    setPickProfileId,
    pickFlowId,
    pickTeamId,
    busy,
    err,
    checkedNoteIds,
    prefillMode,
    prefillActive,
    pickGroup,
    setPickGroup,
    dirManageOpen,
    setDirManageOpen,
    taskText,
    setTaskText,
    captureFileNote,
    draftNote,
    attachments,
    removeAttachment,
    flows,
    teams,
    flowValidation,
    teamValidation,
    selectedFlow,
    selectedTeam,
    isFlowActive,
    isTeamActive,
    dirs,
    dirGroups,
    activeGroup,
    ungroupedDirs,
    groupMembers,
    visibleDirs,
    selectedDirs,
    baseWorkDir,
    effectiveWorkDir,
    extraWorkDirs,
    availableProfiles,
    effectiveProfileId,
    mainProfile,
    mainLabels,
    cliOk,
    mainPermissionOptions,
    currentMainPermission,
    dirNotes,
    availableNotes,
    savePatch,
    patchLaunch,
    updateProfilePermission,
    toggleDir,
    toggleNote,
    selectNormalMode,
    selectFlow,
    selectTeam,
    launch
  }
}

export type LaunchForm = ReturnType<typeof useLaunchForm>
