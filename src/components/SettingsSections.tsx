import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ReactNode } from 'react'
import type {
  CliConfig,
  CliDetectedModel,
  CliId,
  CliModelLists,
  CliStatus,
  ExternalEditorId,
  ExternalEditorStatus,
  GitTab,
  ThemePalette,
  WorkDirGroup,
  WorkDirInitEntry,
  WorkDirInitSnapshot
} from '@shared/types'
import { PALETTES } from '@shared/types'
import { autoAlias, permissionLabelOf } from '@shared/profile'
import { ConfirmDialog } from './ConfirmDialog'
import { CliModelsModal } from './CliModelsModal'
import { ContextWindowField } from './ContextWindowField'
import { ModelCombo } from './ModelCombo'
import { SelectCombo } from './SelectCombo'
import { IconChanges } from './ChangesDrawer'
import { toastFail } from './ToastHost'
import { DirSshModal, DirDbModal } from './DirAccessModal'
import { compareWorkDirNames, dirKey, sameDir } from '../notes'
import { updateRailOpenDirs } from '../railState'
import { useSshScope, useSshStore } from '../ssh/store'
import { useDatabase } from '../database/store'
import type { View } from './AppShell'

export function Section(props: {
  /** 分区锚点 id：设置页左侧分区导航靠它定位，不传时行为与原来完全一致 */
  id?: string
  title: string
  hint?: ReactNode
  action?: ReactNode
  /** 追加到 section 上的作用域类名（页头截断等样式只对特定区块生效） */
  className?: string
  children: ReactNode
}): JSX.Element {
  return (
    <section id={props.id} className={props.className ? `section ${props.className}` : 'section'}>
      <div className="section-head">
        <h2>{props.title}</h2>
        {props.hint && <span className="hint" title={typeof props.hint === 'string' ? props.hint : undefined}>{props.hint}</span>}
        <span className="spacer" />
        {props.action}
      </div>
      {props.children}
    </section>
  )
}

/**
 * 主题色选择器：8 套调色板色卡 + 中文名 + 选中态。
 * 纯展示组件，选中回调由调用方接 applyTheme 与配置写盘；compact 用于引导页第三步的紧凑形态。
 */
export function PalettePicker(props: {
  value: ThemePalette
  onChange: (palette: ThemePalette) => void
  compact?: boolean
}): JSX.Element {
  return (
    <div className={props.compact ? 'palette-picker compact' : 'palette-picker'} role="group" aria-label="主题色">
      {PALETTES.map((p) => (
        <button
          type="button"
          key={p.id}
          className={`palette-card${props.value === p.id ? ' on' : ''}`}
          aria-pressed={props.value === p.id}
          title={p.label}
          onClick={() => props.onChange(p.id)}
        >
          <span className="palette-dot" style={{ background: p.dot }} />
          <span className="palette-name">{p.label}</span>
        </button>
      ))}
    </div>
  )
}

let seq = 0
let groupSeq = 0
function newId(): string {
  seq += 1
  return `cli-${Date.now().toString(36)}-${seq}`
}

/** 单行模型测试的状态；undefined = 还没测过 */
interface TestState {
  running: boolean
  ok?: boolean
}

/** 右上角测试结论提示，5 秒后自动消失 */
interface TestToast {
  ok: boolean
  text: string
}

const TEST_ICON = { idle: '▶', ok: '✓' } as const
const TEST_TOAST_MS = 5000

/** 模型清单的文本草稿 -> 清单：去空、去重，顺序保持用户输入的先后 */
function parseModels(text: string): string[] {
  return [...new Set(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))]
}

/** 统一 CLI 档案编辑器：每项 = CLI + 模型 + CLI 专属运行权限。 */
export function CliConfigListEditor(props: {
  items: CliConfig[]
  clis: CliStatus[]
  /** 各 CLI 类型的可用模型清单（「可用模型」卡片维护），只作为模型输入的下拉候选 */
  cliModels: CliModelLists
  onChange: (items: CliConfig[]) => void
}): JSX.Element {
  const { items, clis, cliModels } = props
  const installed = clis.filter((cli) => cli.installed)
  const firstCli = installed[0]
  const [tests, setTests] = useState<Record<string, TestState>>({})
  const [toast, setToast] = useState<TestToast | null>(null)
  /** 待确认删除的档案：档案被主 CLI / 各命令引用着，删了会影响下次启动 */
  const [pendingRemove, setPendingRemove] = useState<CliConfig | null>(null)
  const toastTimer = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(toastTimer.current), [])

  /** 模型换了或 CLI 换了，上一次的测试结论就不作数了 */
  const clearTest = (rowId: string): void =>
    setTests((current) => (current[rowId] ? { ...current, [rowId]: { running: false } } : current))

  /** 结论只弹右上角，5 秒后自动收起 */
  const showToast = (next: TestToast): void => {
    setToast(next)
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), TEST_TOAST_MS)
  }

  const runTest = async (item: CliConfig): Promise<void> => {
    setTests((current) => ({ ...current, [item.id]: { running: true } }))
    const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`
    const label = clis.find((cli) => cli.id === item.cli)?.label ?? item.cli
    const finish = (ok: boolean): void =>
      setTests((current) => ({ ...current, [item.id]: ok ? { running: false, ok: true } : { running: false } }))
    try {
      const res = await window.clichilds.cliModelTest({
        cli: item.cli,
        model: item.model ?? '',
        reasoningEffort: item.reasoningEffort,
        contextWindow: item.contextWindow
      })
      finish(res.ok)
      showToast(
        res.ok
          ? {
              ok: true,
              text: `${label} 测试通过 · 耗时 ${seconds(res.elapsedMs)}${res.reply ? ` · 模型回显：${res.reply}` : ''}`
            }
          : { ok: false, text: `${label} 测试失败：${res.error ?? '未知原因'}` }
      )
    } catch (e) {
      finish(false)
      showToast({
        ok: false,
        text: `${label} 测试失败：${e instanceof Error ? e.message : String(e)}`
      })
    }
  }

  const pendingLabel = pendingRemove
    ? `${pendingRemove.alias?.trim() || clis.find((cli) => cli.id === pendingRemove.cli)?.label || pendingRemove.cli}${pendingRemove.model ? ` · ${pendingRemove.model}` : ''}`
    : ''

  return (
    <Section
      title="CLI 设置"
      hint="别名留空 = CLI名-模型名-权限名；▶ = 用该行的模型实跑一次测试；不支持调优的 CLI 列以横杠占位对齐"
      action={
        <button
          type="button"
          className="oc-btn oc-btn-primary"
          disabled={!firstCli}
          title={firstCli ? undefined : '未检测到已安装的 CLI'}
          onClick={() =>
            firstCli &&
            props.onChange([
              ...items,
              { id: newId(), cli: firstCli.id, alias: '', model: '', permissionMode: 'default' }
            ])
          }
        >
          + 添加 CLI
        </button>
      }
    >
      {toast &&
        createPortal(
          <div className={`app-toast app-toast--${toast.ok ? 'ok' : 'fail'} settings-toast cli-test-toast`} role="status">
            <span className="app-toast-icon" aria-hidden="true" />
            <span className="app-toast-text">{toast.text}</span>
            <button type="button" className="app-toast-close" onClick={() => setToast(null)} aria-label="关闭提示">
              ✕
            </button>
          </div>,
          document.body
        )}
      {items.length === 0 && (
        <div className="empty">
          {firstCli
            ? '尚未配置 CLI。添加后可在启动页分配主 CLI 和三类子任务。'
            : '未检测到已安装的 CLI，先安装并重新检测后再添加。'}
        </div>
      )}
      {items.length > 0 && (
        <div className="cli-config-table-wrap">
          <div className="cli-config-header">
            <span className="idx">#</span>
            <span className="col-alias">档案别名</span>
            <span className="col-cli">CLI 类型</span>
            <span className="col-model">模型</span>
            <span className="col-perm">权限模式</span>
            <span className="col-effort">思考强度</span>
            <span className="col-context">上下文长度</span>
            <span className="col-actions">操作</span>
          </div>
          {items.map((item, i) => {
            const status = clis.find((cli) => cli.id === item.cli)
            // 下拉只列已检测到的 CLI；已保存档案若其 CLI 当前未检测到，保留自身一项以便改选
            const cliOptions = status && !status.installed ? [...installed, status] : installed
            const permissionOptions = status?.permissionOptions ?? []
            const permission =
              permissionOptions.find((option) => option.id === item.permissionMode) ?? permissionOptions[0]
            const auto = autoAlias(
              status?.label ?? item.cli,
              item.model ?? '',
              permissionLabelOf(permissionOptions, item.permissionMode)
            )
            const update = (patch: Partial<CliConfig>): void => {
              const next = [...items]
              next[i] = { ...item, ...patch }
              props.onChange(next)
            }
            const candidates = cliModels[item.cli] ?? []
            const modelTitle = candidates.length > 0
              ? `${candidates.length} 条候选来自「可用模型」卡片；也可直接手输；留空 = CLI 默认模型`
              : '「可用模型」卡片里还没有这个 CLI 的候选，直接手输；留空 = CLI 默认模型'
            const test = tests[item.id]
            const efforts = status?.effortOptions ?? []
            const contextSpec = status?.contextWindow
            const testDisabled = !status?.installed || !status?.canTestModel || Boolean(test?.running)
            const testTitle = !status?.installed
              ? '未检测到该 CLI'
              : !status?.canTestModel
                ? `${status?.label ?? item.cli} 不支持非交互测试`
                : `用${item.model ? `模型 ${item.model}` : ' CLI 默认模型'}实跑一次最小测试（真实调用模型，可能耗时较久）`
            return (
              <div className="cli-config-row" key={item.id}>
                <span className="idx">{i + 1}</span>
                <input
                  className="alias"
                  placeholder={auto}
                  maxLength={40}
                  title={`档案显示名；留空 = ${auto}`}
                  value={item.alias ?? ''}
                  onChange={(e) => update({ alias: e.target.value })}
                />
                <div className="cli-cell-type">
                  <SelectCombo
                    value={item.cli}
                    onChange={(val) => {
                      clearTest(item.id)
                      // 换 CLI 类型后旧档位/窗口可能不被新 CLI 接受：清掉，由新 CLI 自己决定默认
                      update({ cli: val as CliId, permissionMode: 'default', reasoningEffort: undefined, contextWindow: undefined })
                    }}
                    options={cliOptions.map((cli) => ({
                      value: cli.id,
                      label: `${cli.label}${cli.installed ? '' : '（未检测到）'}`
                    }))}
                  />
                </div>
                <div className="cli-cell-model">
                  <ModelCombo
                    placeholder="模型（留空 = 默认）"
                    title={modelTitle}
                    value={item.model ?? ''}
                    options={candidates}
                    onChange={(model) => {
                      clearTest(item.id)
                      update({ model })
                    }}
                  />
                </div>
                <div className="cli-cell-perm">
                  <SelectCombo
                    className={permission?.dangerous ? 'danger-select' : ''}
                    value={permission?.id ?? 'default'}
                    title={permission?.description}
                    onChange={(val) => update({ permissionMode: val })}
                    options={permissionOptions.map((option) => ({
                      value: option.id,
                      label: option.label
                    }))}
                  />
                </div>
                <div className="cli-cell-effort">
                  {efforts.length > 0 ? (
                    <SelectCombo
                      variant="compact"
                      className="cli-tuning-select"
                      value={item.reasoningEffort ?? ''}
                      options={[
                        { value: '', label: 'CLI 默认' },
                        ...efforts.map((option) => ({ value: option.id, label: option.label }))
                      ]}
                      title="传给该 CLI 的思考强度；留空 = 跟随 CLI 默认"
                      onChange={(val) => update({ reasoningEffort: val || undefined })}
                    />
                  ) : (
                    <div className="cli-cell-disabled" title="当前 CLI 不支持调节思考强度">
                      <span>—</span>
                    </div>
                  )}
                </div>
                <div className="cli-cell-context">
                  {contextSpec ? (
                    <div className="cli-context-combo">
                      <ContextWindowField
                        value={item.contextWindow}
                        placeholder={contextSpec.placeholder}
                        title={`${contextSpec.hint}；留空 = 跟随 CLI 默认；右侧箭头可选常用值`}
                        footerHint="留空 = 跟随 CLI 默认"
                        onCommit={(next) => update({ contextWindow: next })}
                      />
                      <span className="cli-tuning-unit">tokens</span>
                    </div>
                  ) : (
                    <div className="cli-cell-disabled" title="当前 CLI 不支持自定义上下文长度">
                      <span>—</span>
                    </div>
                  )}
                </div>
                <span className="cli-row-actions">
                  <button
                    type="button"
                    className={`cli-test ${test?.running ? 'running' : test?.ok ? 'ok' : ''}`}
                    disabled={testDisabled}
                    title={testTitle}
                    aria-label="测试该模型"
                    onClick={() => void runTest(item)}
                  >
                    {test?.running ? <span className="cli-test-spin" /> : test?.ok ? TEST_ICON.ok : TEST_ICON.idle}
                  </button>
                  <button
                    type="button"
                    className="danger"
                    onClick={() => setPendingRemove(item)}
                    title="删除这个 CLI 档案"
                    aria-label="删除这个 CLI 档案"
                  >
                    ✕
                  </button>
                </span>
              </div>
            )
          })}
        </div>
      )}
      {pendingRemove ? (
        <ConfirmDialog
          title="删除 CLI 档案"
          confirmText="删除"
          onCancel={() => setPendingRemove(null)}
          onConfirm={() => {
            props.onChange(items.filter((entry) => entry.id !== pendingRemove.id))
            setPendingRemove(null)
          }}
        >
          将删除档案 <b>{pendingLabel}</b>。启动页与命令里用到它的地方会回落到其它档案；已产生的历史会话不受影响。
        </ConfirmDialog>
      ) : null}
    </Section>
  )
}

/** 检测/扫描模型图标 */
function IconModelsDetect(): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h2.5" />
      <circle cx="11" cy="10.5" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  )
}

/**
 * 可用模型清单编辑器：每个 CLI 类型一张卡片，一行一个模型。
 * 这是模型候选的唯一来源（不再去问 CLI 自己）；CLI 档案里的模型输入仍可直接手输。
 */
export function CliModelsEditor(props: {
  clis: CliStatus[]
  models: CliModelLists
  onChange: (models: CliModelLists) => void
}): JSX.Element {
  const { clis, models } = props
  /** 文本草稿：空行、敲到一半的模型名都留在草稿里，提交给配置的永远是去空后的清单 */
  const [drafts, setDrafts] = useState<Partial<Record<CliId, string>>>({})
  /** 各 CLI 官方模型检测命令的执行中状态 */
  const [detectingMap, setDetectingMap] = useState<Partial<Record<CliId, boolean>>>({})
  /** 弹窗数据：非空时展开可用模型弹窗 */
  const [modalData, setModalData] = useState<{
    cli: CliId
    cliLabel: string
    models: CliDetectedModel[]
    error?: string
  } | null>(null)

  // 配置被外部改写（保存失败回滚、重新加载）时丢掉草稿，别让界面停在旧文本上
  useEffect(() => {
    setDrafts((current) => {
      const next = { ...current }
      let dropped = false
      for (const [cli, draft] of Object.entries(current) as [CliId, string][]) {
        if (parseModels(draft).join('\n') === (models[cli] ?? []).join('\n')) continue
        delete next[cli]
        dropped = true
      }
      return dropped ? next : current
    })
  }, [models])

  /** 触发指定 CLI 官方可用模型列表检测 */
  const handleDetectModels = async (cliId: CliId, cliLabel: string): Promise<void> => {
    if (detectingMap[cliId]) return
    setDetectingMap((prev) => ({ ...prev, [cliId]: true }))
    try {
      console.log(`[CliModelsEditor] 触发检测 ${cliLabel} models...`)
      const res = await window.clichilds.cliDetectModels(cliId)
      console.log(`[CliModelsEditor] 收到检测结果:`, res)
      if (!res.ok) {
        const errText = res.error || `获取 ${cliLabel} 可用模型列表失败`
        toastFail(errText)
        setModalData({
          cli: cliId,
          cliLabel,
          models: [],
          error: errText
        })
        return
      }
      if (!res.models || res.models.length === 0) {
        const emptyText = '命令执行成功，但未能提取到任何有效模型数据'
        toastFail(emptyText)
        setModalData({
          cli: cliId,
          cliLabel,
          models: [],
          error: emptyText
        })
        return
      }
      setModalData({
        cli: cliId,
        cliLabel,
        models: res.models
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[CliModelsEditor] 检测调用异常:`, err)
      toastFail(msg)
      setModalData({
        cli: cliId,
        cliLabel,
        models: [],
        error: `调用异常：${msg}`
      })
    } finally {
      setDetectingMap((prev) => ({ ...prev, [cliId]: false }))
    }
  }

  /** 将弹窗中选取的模型导入到对应 CLI 的文本框与配置中 */
  const handleImportModels = (targetCli: CliId, incomingModels: string[], mode: 'replace' | 'append'): void => {
    const current = models[targetCli] ?? []
    let next: string[] = []
    if (mode === 'replace') {
      next = incomingModels
    } else {
      const existingSet = new Set(current)
      next = [...current]
      for (const m of incomingModels) {
        if (!existingSet.has(m)) {
          existingSet.add(m)
          next.push(m)
        }
      }
    }
    setDrafts((curr) => ({ ...curr, [targetCli]: next.join('\n') }))
    props.onChange({ ...models, [targetCli]: next })
  }

  return (
    <Section
      title="可用模型"
      hint="每行一个，CLI 设置里的模型输入用它做候选；某类清空后会回到内置默认清单"
    >
      <div className="cli-grid">
        {clis.map((cli) => {
          const isDetecting = Boolean(detectingMap[cli.id])
          return (
            <div className={`cli-card model-card ${cli.installed ? 'ok' : ''}`} key={cli.id}>
              <div className="cli-top">
                <span className="dot" />
                <span className="cli-name">{cli.label}</span>
                <span className="cli-ver">{cli.installed ? `${(models[cli.id] ?? []).length} 条` : '未检测到'}</span>
                <button
                  type="button"
                  className="cli-model-detect-btn"
                  disabled={!cli.installed || isDetecting}
                  title={
                    !cli.installed
                      ? `未检测到 ${cli.label}`
                      : isDetecting
                        ? `正在检测 ${cli.label} 可用模型…`
                        : `获取 ${cli.label} 官方模型列表`
                  }
                  aria-label={`获取 ${cli.label} 官方模型列表`}
                  onClick={() => void handleDetectModels(cli.id, cli.label)}
                >
                  {isDetecting ? (
                    <span className="cli-action-spinner" aria-hidden="true" />
                  ) : (
                    <IconModelsDetect />
                  )}
                </button>
              </div>
              <textarea
                className="model-area"
                spellCheck={false}
                placeholder={'每行一个模型名，如\nclaude-sonnet-4\n留空 = 该 CLI 只用手输模型'}
                value={drafts[cli.id] ?? (models[cli.id] ?? []).join('\n')}
                onChange={(e) => {
                  const text = e.target.value
                  setDrafts((current) => ({ ...current, [cli.id]: text }))
                  props.onChange({ ...models, [cli.id]: parseModels(text) })
                }}
              />
            </div>
          )
        })}
      </div>

      {modalData && (
        <CliModelsModal
          cli={modalData.cli}
          cliLabel={modalData.cliLabel}
          models={modalData.models}
          currentModels={models[modalData.cli] ?? []}
          error={modalData.error}
          onClose={() => setModalData(null)}
          onRetry={() => void handleDetectModels(modalData.cli, modalData.cliLabel)}
          onImport={(incoming, mode) => handleImportModels(modalData.cli, incoming, mode)}
        />
      )}
    </Section>
  )
}

/** 分组归属的匹配口径：与 notes 的目录判重一致（斜杠、大小写、尾斜杠都归一到同一 key） */
function groupKey(dir: string): string {
  return dirKey(dir.trim())
}

/** 卡片标题只显示最后一段，完整路径放在副标题里 */
function dirName(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
}

/**
 * 工作目录列表统一按目录名升序；空路径是刚点「添加」还没选目录的行，固定排在最后。
 * numeric 让 project-2 排在 project-10 前面，sensitivity: base 让大小写差异不参与比较。
 */
function sortDirEntries<T extends { d: string }>(entries: T[]): T[] {
  return [...entries].sort((a, b) => {
    const aEmpty = !a.d.trim()
    const bEmpty = !b.d.trim()
    if (aEmpty !== bEmpty) return aEmpty ? 1 : -1
    return compareWorkDirNames(a.d, b.d)
  })
}

/**
 * 工作目录卡片的 Git / IDE 数据缓存：设置页切到别的页面时整个组件会卸载，
 * 重新进来先用缓存立即画出上次结果，再按主进程快照增量覆盖，避免每次都闪一轮「重新加载」。
 */
const workDirCache = {
  counts: {} as Record<string, number>,
  conflicts: {} as Record<string, number>,
  branches: {} as Record<string, string | null>,
  branchFrom: {} as Record<string, string | null>,
  initStatus: {} as Record<string, WorkDirInitEntry['status']>,
  initErrors: {} as Record<string, string>,
  editors: [] as ExternalEditorStatus[]
}

function IconFolderOpen(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.5 13.5h13a1 1 0 0 0 1-1V5.5a1 1 0 0 0-1-1h-6.2l-1.6-1.6A1 1 0 0 0 6 2.5H2.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1Z" />
    </svg>
  )
}

function IconTerminal(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
      <path d="m4.5 6 2.5 2-2.5 2M9 10h3" />
    </svg>
  )
}

function IconSshMini(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="1.5" y="2.8" width="13" height="4.5" rx="1.2" />
      <rect x="1.5" y="9.5" width="13" height="4.5" rx="1.2" />
      <path d="M4.3 5h.01M4.3 11.7h.01" />
    </svg>
  )
}

function IconDbMini(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <ellipse cx="8" cy="3.5" rx="5.5" ry="2" />
      <path d="M2.5 3.5v9a5.5 2 0 0 0 11 0v-9" />
      <path d="M2.5 8a5.5 2 0 0 0 11 0" />
    </svg>
  )
}

function IconGitBranch(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <circle cx="4.5" cy="3" r="1.7" />
      <circle cx="4.5" cy="13" r="1.7" />
      <circle cx="11.5" cy="5.5" r="1.7" />
      <path d="M4.5 4.7v6.6M6.2 5.5h3.6c1 0 1.7.8 1.7 1.7v.6" />
    </svg>
  )
}

/** VS Code 官方标志（simple-icons 路径），品牌蓝 */
function IconVscode(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path
        fill="#0098ff"
        d="M23.15 2.587 18.21.21a1.494 1.494 0 0 0-1.705.29l-9.46 8.63-4.12-3.128a.999.999 0 0 0-1.276.057L.327 7.261A1 1 0 0 0 .326 8.74L3.899 12 .326 15.26a1 1 0 0 0 .001 1.479L1.65 17.94a.999.999 0 0 0 1.276.057l4.12-3.128 9.46 8.63a1.492 1.492 0 0 0 1.704.29l4.942-2.377A1.5 1.5 0 0 0 24 20.06V3.939a1.5 1.5 0 0 0-.85-1.352zm-5.146 14.861L10.826 12l7.178-5.448v10.896z"
      />
    </svg>
  )
}

/** JetBrains 产品图标：深色圆角方块 + 品牌色缩写 */
function IconJetBrainsTile(props: { mark: string; color: string }): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <rect x="1.5" y="1.5" width="21" height="21" rx="4.5" fill="#17181c" />
      <text
        x="12"
        y="16.2"
        textAnchor="middle"
        fontFamily="system-ui, 'Segoe UI', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif"
        fontSize="8.5"
        fontWeight="700"
        letterSpacing="-0.2"
        fill={props.color}
      >
        {props.mark}
      </text>
    </svg>
  )
}

function editorIcon(id: ExternalEditorId): JSX.Element {
  if (id === 'vscode') return <IconVscode />
  if (id === 'phpstorm') return <IconJetBrainsTile mark="PS" color="#d26bff" />
  return <IconJetBrainsTile mark="GO" color="#2ec5ff" />
}

function ipcMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
}

function WorkDirCard(props: {
  dir: string
  count: number
  /** 未解决冲突文件数（含双方均已删除）；0 或快照未就绪时不显示提示 */
  conflictCount?: number
  /** 当前 Git 分支；非 Git 仓库或还没有提交时为 null */
  branch?: string | null
  /** 当前分支的创建来源；null = 没有可用的创建记录 */
  branchFrom?: string | null
  /** 本机探测到的 IDE；空数组 = 还没探测完 */
  editors: ExternalEditorStatus[]
  /** 现有分组；为空时不显示分组选择器 */
  groups: WorkDirGroup[]
  /** 当前所属分组 id；空 = 未分组 */
  group?: string
  /** 启动初始化的读取状态：pending 显示读取中，error 显示失败原因 */
  initStatus?: WorkDirInitEntry['status']
  initError?: string
  /** 点「编辑」打开编辑弹窗：同时设置目录路径与所属分组 */
  onEdit: () => void
  onRemove: () => void
  /** tab 给定时直达该页卡（冲突提示进冲突页），不传时沿用目录上次页卡 */
  onOpenChanges?: (dir: string, tab?: GitTab) => void
  onOpenDir: (dir: string) => void
  onOpenTerminal?: (dir: string) => void
  onOpenEditor: (editor: ExternalEditorId, dir: string) => void
  onOpenSsh: (dir: string) => void
  onOpenDb: (dir: string) => void
}): JSX.Element {
  const { scope: sshScope } = useSshScope(props.dir.trim())
  const sshStore = useSshStore()
  const sshAccess = sshStore.snapshot?.config.scopes.find((item) => item.scopeId === sshScope?.scopeId)
  const sshCount = sshAccess?.connectionIds.length ?? 0

  const dbStore = useDatabase()
  const [dbScope, setDbScope] = useState<{ scopeId: string; label: string } | null>(null)
  useEffect(() => {
    let alive = true
    if (!props.dir.trim()) {
      setDbScope(null)
      return
    }
    void window.clichilds
      .databaseResolveScope(props.dir.trim())
      .then((res) => {
        if (alive) setDbScope(res)
      })
      .catch(() => {
        if (alive) setDbScope(null)
      })
    return () => {
      alive = false
    }
  }, [props.dir])
  const dbAccess = dbStore.snapshot?.config.scopes.find((item) => item.scopeId === dbScope?.scopeId)
  const dbCount = dbAccess?.connectionIds.length ?? 0

  /** 分离 HEAD 的卡片文案与正常分支不同，来源只对真实分支有意义 */
  const detached = props.branch === 'HEAD' || Boolean(props.branch?.startsWith('HEAD@'))
  const branchLabel =
    props.branch === 'HEAD'
      ? '分离 HEAD'
      : props.branch?.startsWith('HEAD@')
        ? `分离 HEAD @${props.branch.slice(5)}`
        : props.branch
  /** 卡片头右上角的分组名按真实分组 id 查；这里只展示，改分组仍走下方下拉 */
  const groupLabel = props.groups.find((item) => item.id === props.group)?.name ?? ''
  /** 分支标签的完整提示：分离 HEAD 与「基于 X 创建」两种都要给到原文 */
  const branchTitle = detached
    ? `分离 HEAD，不在任何分支上（${(props.branch ?? '').replace(/^HEAD@?/, '').replace(/^$/, 'HEAD')}）`
    : props.branchFrom
      ? `基于 ${props.branchFrom} 创建 · 当前分支：${props.branch}`
      : `当前 Git 分支：${props.branch}`
  /** 有创建来源时显示「来源 → 当前」，两段各自省略、箭头始终可见 */
  const branchContent = props.branchFrom && !detached ? (
    <>
      <span className="oc-wd-branch-from">{props.branchFrom}</span>
      <span className="oc-wd-branch-arrow" aria-hidden="true">→</span>
      <span className="oc-wd-branch-current">{branchLabel}</span>
    </>
  ) : (
    <span className="oc-wd-branch-current">{branchLabel}</span>
  )
  /** 只有主进程快照跑完（done）且确实是 Git 仓库（branch 非空）才敢下「改动数」结论；
      非 Git 目录、还没进快照、初始化失败一律不渲染，避免把数据缺失当成「干净」。 */
  const hasGitSnapshot = props.initStatus === 'done' && props.branch != null && !props.initError
  /** 冲突提示：红色标签点击直达该目录的冲突页，批量与单个解决都在那里 */
  const conflictTag =
    hasGitSnapshot && (props.conflictCount ?? 0) > 0 ? (
      <button
        type="button"
        className="oc-wd-tag danger oc-wd-tag-btn"
        title={`${props.conflictCount} 个冲突文件待解决，点击打开冲突页`}
        aria-label={`${props.conflictCount} 个冲突文件待解决，打开冲突页`}
        onClick={() => props.onOpenChanges?.(props.dir.trim(), 'conflict')}
      >
        {props.conflictCount} 个冲突
      </button>
    ) : null
  /** 有改动时做成按钮：点数字直接打开 Git 变更浮窗，与底部 Git 图标同一入口 */
  const changeTag = !hasGitSnapshot
    ? null
    : props.count > 0
      ? (
        <button
          type="button"
          className="oc-wd-tag warn oc-wd-tag-btn"
          title={`${props.count} 个文件有改动，点击查看变更内容`}
          aria-label={`${props.count} 个文件有改动，查看变更`}
          onClick={() => props.onOpenChanges?.(props.dir.trim())}
        >
          {props.count} 个文件有改动
        </button>
      )
      : <span className="oc-wd-tag ok">当前暂无未提交改动</span>
  /** 就绪态严格来自快照：失败与读取中照旧提示；成功不占位（卡片头已有分组名，无需「已就绪」） */
  const stateTag = props.initError || props.initStatus === 'error' ? (
    <span className="oc-wd-tag danger" title={props.initError ? `初始化失败：${props.initError}` : '初始化失败'}>初始化失败</span>
  ) : props.initStatus === 'pending' || props.initStatus == null ? (
    <span className="oc-wd-tag warn">读取中…</span>
  ) : null

  return (
    <div className="oc-wd-card">
      {/* 头：文件夹图标 + 名称 + 真实路径 + 右上角真实分组名 */}
      <div className="oc-wd-head">
        <span className="oc-wd-icon" aria-hidden="true"><IconFolderOpen /></span>
        <div className="oc-wd-head-main">
          <div className="oc-wd-name" title={props.dir}>{dirName(props.dir) || '未命名目录'}</div>
          <div className="oc-wd-path" title={props.dir}>{props.dir || '未设置目录路径'}</div>
        </div>
        <span className={`oc-wd-group-tag${groupLabel ? '' : ' is-muted'}`} title={groupLabel || '未分组'}>
          {groupLabel || '未分组'}
        </span>
      </div>

      {/* 体：真实状态标签行（分组改到「编辑」弹窗里设置，这里不再放下拉） */}
      <div className="oc-wd-body">
        <div className="oc-wd-status">
          {props.branch ? (
            <span className="oc-wd-tag info" title={branchTitle}>
              <IconGitBranch />
              <span className="oc-wd-branch">{branchContent}</span>
            </span>
          ) : null}
          {conflictTag}
          {changeTag}
          {stateTag}
        </div>
      </div>

      {/* 尾：IDE 组与工具入口各自成组，窄卡片折行时整组折行 */}
      <div className="oc-wd-foot">
        {props.editors.length > 0 ? (
          <div className="oc-wd-ide-wrap">
            <span className="oc-wd-foot-label">用 IDE 打开</span>
            <div className="oc-wd-ide" role="group" aria-label="用 IDE 打开">
              {props.editors.map((editor) => {
                const disabled = !editor.installed || !props.dir.trim()
                return (
                  <button
                    key={editor.id}
                    type="button"
                    className={`oc-wd-tool oc-wd-ide-btn ${editor.id}`}
                    disabled={disabled}
                    title={disabled ? `未检测到 ${editor.label}` : `用 ${editor.label} 打开该目录`}
                    aria-label={disabled ? `未检测到 ${editor.label}` : `用 ${editor.label} 打开该目录`}
                    onClick={() => props.onOpenEditor(editor.id, props.dir.trim())}
                  >
                    {editorIcon(editor.id)}
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}
        <div className="oc-wd-foot-actions">
          {/* Git 变更入口：状态行只展示，点击入口仍在这里 */}
          <button
            type="button"
            className={`oc-wd-tool oc-wd-git-btn${props.count > 0 ? ' has-changes' : ''}`}
            title={
              props.initError
                ? `Git 状态读取失败：${props.initError}`
                : props.count > 0
                  ? `${props.count} 个文件有改动，点击查看变更内容`
                  : '当前暂无未提交改动，点击打开变更面板'
            }
            aria-label={props.count > 0 ? `${props.count} 个文件有改动，查看变更` : '查看变更面板'}
            onClick={() => props.onOpenChanges?.(props.dir.trim())}
          >
            <IconChanges />
            {props.count > 0 && <span className="oc-wd-git-count">{props.count}</span>}
          </button>
          <button
            type="button"
            className="oc-wd-tool"
            title="在系统资源管理器中打开该目录"
            aria-label="在系统资源管理器中打开该目录"
            onClick={() => props.onOpenDir(props.dir.trim())}
          >
            <IconFolderOpen />
          </button>
          <button
            type="button"
            className="oc-wd-tool"
            title="在此目录下打开 PowerShell 终端"
            aria-label="在此目录下打开 PowerShell 终端"
            onClick={() => props.onOpenTerminal?.(props.dir.trim())}
          >
            <IconTerminal />
          </button>
          <button
            type="button"
            className={`oc-wd-tool oc-wd-link-btn${sshCount > 0 ? ' is-linked' : ''}`}
            title={`关联 SSH 服务器（已关联 ${sshCount} 台，点击选择）`}
            aria-label="关联 SSH 服务器"
            onClick={() => props.onOpenSsh(props.dir.trim())}
          >
            <IconSshMini />
            <span>SSH{sshCount > 0 ? ` · ${sshCount}` : ''}</span>
          </button>
          <button
            type="button"
            className={`oc-wd-tool oc-wd-link-btn${dbCount > 0 ? ' is-linked' : ''}`}
            title={`关联 Database 数据库（已关联 ${dbCount} 个，点击选择）`}
            aria-label="关联 Database 数据库"
            onClick={() => props.onOpenDb(props.dir.trim())}
          >
            <IconDbMini />
            <span>DB{dbCount > 0 ? ` · ${dbCount}` : ''}</span>
          </button>
          <button
            type="button"
            className="oc-wd-tool oc-wd-edit-btn"
            title="编辑目录路径与所属分组"
            onClick={props.onEdit}
          >
            编辑
          </button>
          <button
            type="button"
            className="oc-wd-tool oc-wd-remove-btn danger"
            title="从清单里移除这个目录"
            onClick={props.onRemove}
          >
            ✕
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 工作目录页上次选中的分组。
 * 它只是「这次看哪个分组」的视图状态，不是产品设置，跟便签页一样记在 localStorage；
 * 切到别的菜单再回来时组件会重新挂载，靠它把选择带回来。
 */
const DIR_GROUP_ACTIVE_KEY = 'clichilds.dirGroupActive'

function readDirGroupActive(): string {
  try {
    const raw = localStorage.getItem(DIR_GROUP_ACTIVE_KEY)
    return raw && raw.trim() ? raw : 'all'
  } catch {
    return 'all'
  }
}

function rememberDirGroupActive(value: string): void {
  try {
    localStorage.setItem(DIR_GROUP_ACTIVE_KEY, value)
  } catch {
    // 存不下不影响功能
  }
}

/** 页头操作按钮暴露给设置页的命令式句柄：刷新 / 新建分组 / 添加目录的逻辑仍留在本组件内 */
export interface WorkDirsEditorHandle {
  /** 重新读取各目录的 Git 分支与未提交改动数 */
  refresh: () => void
  /** 新建一个目录分组并进入改名态 */
  addGroup: () => void
  /** 弹系统文件夹选择框，把选中的目录加入清单 */
  addDir: () => void
}

interface WorkDirsEditorProps {
  dirs: string[]
  groups: WorkDirGroup[]
  onChange: (dirs: string[], groups: WorkDirGroup[]) => void
  /** 点 Git 图标 / 冲突提示：在本页打开该目录的 git 变更页，tab 给定时直达该页卡 */
  onOpenChanges?: (dir: string, tab?: GitTab) => void
  onNav?: (view: View) => void
  onOpenTerminal?: (dir: string) => void
  /** 后台刷新运行态镜像给页头，用来禁用「刷新状态」按钮并切换文案 */
  onInitRunningChange?: (running: boolean) => void
}

/**
 * 工作目录页内容区：分组筛选胶囊 + 两列目录卡 + 底部提示。
 * 标题与「刷新 / 新建分组 / 添加目录」按钮由设置页页头（AppShell actions）承载，
 * 本组件只渲染内容，不再套一层带标题的白色 Section 卡片，让目录卡直接浮在灰页底上。
 */
export const WorkDirsEditor = forwardRef<WorkDirsEditorHandle, WorkDirsEditorProps>(function WorkDirsEditor(props, ref) {
  const [rows, setRows] = useState<string[]>(props.dirs)
  const [groupRows, setGroupRows] = useState<WorkDirGroup[]>(props.groups)
  /** 各目录的改动文件数；查不到的按 0 处理（不是 git 仓库也算 0） */
  const [counts, setCounts] = useState<Record<string, number>>(() => workDirCache.counts)
  /** 各目录的冲突文件数；与改动数同一份快照下发 */
  const [conflictCounts, setConflictCounts] = useState<Record<string, number>>(() => workDirCache.conflicts)
  /** 各目录的当前 Git 分支；null = 不是 Git 仓库 / 还没有提交 */
  const [branches, setBranches] = useState<Record<string, string | null>>(() => workDirCache.branches)
  /** 各目录当前分支的创建来源；没有创建记录时为空 */
  const [branchFrom, setBranchFrom] = useState<Record<string, string | null>>(() => workDirCache.branchFrom)
  /** 本机可用的桌面 IDE：先用上次结果，再后台重新探测 */
  const [editors, setEditors] = useState<ExternalEditorStatus[]>(() => workDirCache.editors)
  /** 待确认移除的目录：移除后这个目录下的便签分组、会话筛选都会跟着变 */
  const [pendingRemove, setPendingRemove] = useState<string | null>(null)
  /** 目录编辑弹窗：新增 / 编辑共用一套表单（选文件夹 + 选分组）；编辑按原路径定位，不依赖行下标 */
  const [dirEditor, setDirEditor] = useState<{ mode: 'add' } | { mode: 'edit'; dir: string } | null>(null)
  const [dirDraftPath, setDirDraftPath] = useState('')
  const [dirDraftGroup, setDirDraftGroup] = useState('')
  const dirPanelRef = useRef<HTMLDivElement>(null)
  const dirOpenerRef = useRef<HTMLElement | null>(null)
  const [sshTarget, setSshTarget] = useState<string | null>(null)
  const [dbTarget, setDbTarget] = useState<string | null>(null)
  /** 正在改名 / 新建的分组 id */
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const [groupDraft, setGroupDraft] = useState('')
  /** 目录分组顶部切换：记住上次选择，分组被删时由下面的 active 计算回落到全部 */
  const [activeGroup, setActiveGroup] = useState<'all' | 'ungrouped' | string>(readDirGroupActive)
  /** 各目录初始化失败的原文；成功后清掉 */
  const [initErrors, setInitErrors] = useState<Record<string, string>>(() => workDirCache.initErrors)
  /** 各目录初始化状态；undefined = 还没进过任何一轮快照 */
  const [initStatus, setInitStatus] = useState<Record<string, WorkDirInitEntry['status']>>(
    () => workDirCache.initStatus
  )
  /** 后台刷新是否在跑：按钮据此禁用，避免连点叠加 git 进程 */
  const [initRunning, setInitRunning] = useState(false)

  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const groupRowsRef = useRef(groupRows)
  groupRowsRef.current = groupRows
  const editingGroupRef = useRef<string | null>(null)

  useEffect(() => {
    let alive = true
    void window.clichilds
      .editorsDetect()
      .then((list) => {
        workDirCache.editors = list
        if (alive) setEditors(list)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])

  const applyInitSnapshot = useCallback((snapshot: WorkDirInitSnapshot): void => {
    setInitRunning(snapshot.running)
    // 先在普通变量里算出下一份缓存，再一次性同步给 state 与模块缓存。
    // 不在 setState 的 updater 里写外部对象：updater 必须是纯函数，StrictMode 下会重复执行。
    const nextStatus = { ...workDirCache.initStatus }
    const nextCounts = { ...workDirCache.counts }
    const nextConflicts = { ...workDirCache.conflicts }
    const nextBranches = { ...workDirCache.branches }
    const nextBranchFrom = { ...workDirCache.branchFrom }
    const nextErrors = { ...workDirCache.initErrors }
    for (const entry of snapshot.entries) {
      const key = groupKey(entry.dir)
      nextStatus[key] = entry.status
      // pending 时保留上一轮结果，避免每次刷新都闪成空白；失败则清掉陈旧值
      if (entry.status === 'done') {
        nextCounts[key] = entry.changeCount
        nextConflicts[key] = entry.conflictCount
        nextBranches[key] = entry.branch
        nextBranchFrom[key] = entry.branchFrom ?? null
      } else if (entry.status === 'error') {
        delete nextCounts[key]
        delete nextConflicts[key]
        delete nextBranches[key]
        delete nextBranchFrom[key]
      }
      if (entry.status === 'error' && entry.error) nextErrors[key] = entry.error
      else delete nextErrors[key]
    }
    workDirCache.initStatus = nextStatus
    workDirCache.counts = nextCounts
    workDirCache.conflicts = nextConflicts
    workDirCache.branches = nextBranches
    workDirCache.branchFrom = nextBranchFrom
    workDirCache.initErrors = nextErrors
    setInitStatus(nextStatus)
    setCounts(nextCounts)
    setConflictCounts(nextConflicts)
    setBranches(nextBranches)
    setBranchFrom(nextBranchFrom)
    setInitErrors(nextErrors)
  }, [])

  const refreshInit = useCallback((): void => {
    const dirs = rowsRef.current.map((dir) => dir.trim()).filter(Boolean)
    if (dirs.length === 0) return
    setInitRunning(true)
    void window.clichilds
      .workDirInitRefresh(dirs)
      .then((snapshot) => applyInitSnapshot(snapshot))
      .catch((error: unknown) => {
        setInitRunning(false)
        toastFail(ipcMessage(error) || '刷新目录状态失败')
      })
  }, [applyInitSnapshot])

  // 分支与变更数统一由主进程的启动任务 / 配置保存后的防抖刷新维护，设置页只订阅快照。
  // 快照还覆盖不到当前目录时补一次刷新，不再自己按 30 秒全量轮询 git。
  useEffect(() => {
    let alive = true
    void window.clichilds
      .workDirInitGet()
      .then((snapshot) => {
        if (!alive) return
        applyInitSnapshot(snapshot)
        const covered = new Set(snapshot.entries.map((entry) => groupKey(entry.dir)))
        const missing = rowsRef.current
          .map((dir) => dir.trim())
          .filter(Boolean)
          .filter((dir) => !covered.has(groupKey(dir)))
        if (!snapshot.running && missing.length > 0) refreshInit()
      })
      .catch(() => undefined)
    const off = window.clichilds.onWorkDirInitChanged((snapshot) => {
      if (alive) applyInitSnapshot(snapshot)
    })
    return () => {
      alive = false
      off()
    }
  }, [applyInitSnapshot, refreshInit])

  useEffect(() => {
    setRows((current) => {
      const mine = current.map((d) => d.trim()).filter(Boolean)
      const incoming = props.dirs.map((d) => d.trim()).filter(Boolean)
      const same = mine.length === incoming.length && mine.every((d, i) => d === incoming[i])
      return same ? current : props.dirs
    })
  }, [props.dirs])

  useEffect(() => {
    setGroupRows((current) => {
      const same =
        current.length === props.groups.length &&
        current.every((group, i) => {
          const next = props.groups[i]
          return (
            next &&
            group.id === next.id &&
            group.name === next.name &&
            group.dirs.length === next.dirs.length &&
            group.dirs.every((dir, j) => dir === next.dirs[j])
          )
        })
      return same ? current : props.groups
    })
  }, [props.groups])

  useEffect(() => {
    if (rows.some((dir) => dir.trim())) return
    setCounts({})
    setConflictCounts({})
    setBranches({})
    setBranchFrom({})
    setInitErrors({})
    setInitStatus({})
    workDirCache.counts = {}
    workDirCache.conflicts = {}
    workDirCache.branches = {}
    workDirCache.branchFrom = {}
    workDirCache.initErrors = {}
    workDirCache.initStatus = {}
  }, [rows])

  /** 分组成员必须仍在目录清单里，且同一个目录只能属于一个分组 */
  const normalizeGroups = (dirs: string[], groups: WorkDirGroup[]): WorkDirGroup[] => {
    const canonical = new Map(dirs.map((dir) => [groupKey(dir), dir]))
    const used = new Set<string>()
    return groups.map((group) => {
      const kept: string[] = []
      for (const dir of group.dirs) {
        const key = groupKey(dir)
        const canonicalDir = canonical.get(key)
        if (!canonicalDir || used.has(key)) continue
        used.add(key)
        kept.push(canonicalDir)
      }
      return { ...group, dirs: kept }
    })
  }

  const commit = (next: string[], nextGroups: WorkDirGroup[] = groupRowsRef.current): void => {
    const dirs = next.map((d) => d.trim()).filter(Boolean)
    const groups = normalizeGroups(dirs, nextGroups)
    // ref 同步落值：同一轮事件里「改名失焦 + 点移除分组」不会再用旧快照覆盖刚提交的名称
    rowsRef.current = next
    groupRowsRef.current = groups
    setRows(next)
    setGroupRows(groups)
    props.onChange(dirs, groups)
  }

  /** 打开新增弹窗：groupId 给定时默认归到该分组 */
  const openAddDir = (groupId = ''): void => {
    dirOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setDirDraftPath('')
    setDirDraftGroup(groupId)
    setDirEditor({ mode: 'add' })
  }

  /** 打开编辑弹窗：预填当前路径与该目录真实分组 */
  const openEditDir = (dir: string): void => {
    dirOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const key = groupKey(dir)
    const group = groupRowsRef.current.find((item) => item.dirs.some((member) => groupKey(member) === key))?.id ?? ''
    setDirDraftPath(dir)
    setDirDraftGroup(group)
    setDirEditor({ mode: 'edit', dir })
  }

  // 弹窗打开期间把焦点收进面板，并在 window 捕获阶段接管 Esc：
  // 面板是 portal 出去的，只挂 onKeyDown 时焦点还留在触发按钮上按 Esc 没反应。
  // 分组下拉展开时 Esc 先交给它自己收起，不能把整个弹窗一起关掉。
  useEffect(() => {
    if (!dirEditor) return
    const opener = dirOpenerRef.current
    dirPanelRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target?.closest('.select-combo[aria-expanded="true"]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      setDirEditor(null)
    }
    window.addEventListener('keydown', onKey, { capture: true })
    return () => {
      window.removeEventListener('keydown', onKey, { capture: true })
      if (opener) opener.focus()
    }
  }, [dirEditor])

  /** 在弹窗里挑文件夹：只改草稿，点保存才落配置 */
  const pickDraftPath = async (): Promise<void> => {
    const picked = await window.clichilds.dirPick()
    if (!picked) return
    setDirDraftPath(picked)
  }

  /** 弹窗保存：替换或新增目录，并把分组归属一次性写进同一份配置 */
  const saveDirDraft = (): void => {
    if (!dirEditor) return
    const picked = dirDraftPath.trim()
    if (!picked) {
      toastFail('请选择文件夹')
      return
    }
    const current = rowsRef.current
    // 编辑按原路径定位：弹窗打开期间若外部广播改了行序，也不会替换到错误的一行
    const ownIndex = dirEditor.mode === 'edit' ? current.findIndex((row) => sameDir(row, dirEditor.dir)) : -1
    if (dirEditor.mode === 'edit' && ownIndex < 0) {
      toastFail('该目录已不在清单中，请重新打开编辑')
      return
    }
    if (current.some((row, index) => index !== ownIndex && sameDir(row, picked))) {
      toastFail('该工作目录已在列表中')
      return
    }
    const previous = ownIndex >= 0 ? current[ownIndex]?.trim() ?? '' : ''
    const next = ownIndex >= 0 ? current.map((row, index) => (index === ownIndex ? picked : row)) : [...current, picked]
    // 分组归属：先清掉旧路径与重复项，再把目录放进目标分组（未分组就只清不加）
    const nextGroups = groupRowsRef.current.map((group) => {
      const dirs = group.dirs.filter(
        (dir) => groupKey(dir) !== groupKey(picked) && (!previous || groupKey(dir) !== groupKey(previous))
      )
      return group.id === dirDraftGroup ? { ...group, dirs: [...dirs, picked] } : { ...group, dirs }
    })
    updateRailOpenDirs((old) => {
      const updated = new Set(old)
      if (previous) updated.delete(dirKey(previous))
      updated.add(dirKey(picked))
      return updated
    })
    commit(next, nextGroups)
    setDirEditor(null)
  }

  const addGroup = (): void => {
    groupSeq += 1
    const groups = groupRowsRef.current
    const used = new Set(groups.map((group) => group.name.trim().toLowerCase()))
    let seq = groups.length + 1
    while (used.has(`分组 ${seq}`.toLowerCase())) seq += 1
    const group: WorkDirGroup = {
      id: `group-${Date.now().toString(36)}-${groupSeq}`,
      name: `分组 ${seq}`,
      dirs: []
    }
    commit(rowsRef.current, [...groups, group])
    editingGroupRef.current = group.id
    setEditingGroupId(group.id)
    setGroupDraft(group.name)
  }

  const startRenameGroup = (group: WorkDirGroup): void => {
    editingGroupRef.current = group.id
    setEditingGroupId(group.id)
    setGroupDraft(group.name)
  }

  const cancelRenameGroup = (): void => {
    editingGroupRef.current = null
    setEditingGroupId(null)
  }

  const finishRenameGroup = (): void => {
    const id = editingGroupRef.current
    if (!id) return
    editingGroupRef.current = null
    setEditingGroupId(null)
    const name = groupDraft.trim()
    if (!name) return
    const groups = groupRowsRef.current
    if (groups.some((group) => group.id !== id && group.name.trim().toLowerCase() === name.toLowerCase())) {
      toastFail('分组名称已存在')
      return
    }
    const next = groups.map((group) => (group.id === id ? { ...group, name } : group))
    if (next.every((group, i) => group === groups[i])) return
    commit(rowsRef.current, next)
  }

  /** 只删分组，不删目录：成员自动回到「未分组」 */
  const removeGroup = (id: string): void => {
    commit(rowsRef.current, groupRowsRef.current.filter((group) => group.id !== id))
  }

  const handleOpenDir = (dir: string): void => {
    if (!dir) {
      toastFail('目录路径为空')
      return
    }
    void window.clichilds.dirOpen(dir).catch((err: unknown) => {
      toastFail(err instanceof Error ? err.message : '打开目录失败')
    })
  }

  const handleOpenEditor = (editor: ExternalEditorId, dir: string): void => {
    if (!dir) {
      toastFail('目录路径为空')
      return
    }
    void window.clichilds.editorOpen({ editor, dir }).catch((err: unknown) => {
      toastFail(ipcMessage(err) || '打开 IDE 失败')
    })
  }

  const renderCard = (d: string, i: number): JSX.Element => {
    const key = groupKey(d)
    const groupId = groupRows.find((group) => group.dirs.some((dir) => groupKey(dir) === key))?.id
    return (
      <WorkDirCard
        key={`${d}-${i}`}
        dir={d}
        count={counts[key] ?? 0}
        conflictCount={conflictCounts[key] ?? 0}
        branch={branches[key] ?? null}
        branchFrom={branchFrom[key] ?? null}
        initStatus={initStatus[key]}
        initError={initErrors[key]}
        editors={editors}
        groups={groupRows}
        group={groupId}
        onEdit={() => openEditDir(d)}
        onRemove={() => setPendingRemove(d)}
        onOpenChanges={props.onOpenChanges}
        onOpenDir={handleOpenDir}
        onOpenTerminal={props.onOpenTerminal}
        onOpenEditor={handleOpenEditor}
        onOpenSsh={(dir) => setSshTarget(dir)}
        onOpenDb={(dir) => setDbTarget(dir)}
      />
    )
  }

  const dirEntries = sortDirEntries(rows.map((d, i) => ({ d, i })))
  const groupIdOf = new Map<string, string>()
  for (const group of groupRows) for (const dir of group.dirs) groupIdOf.set(groupKey(dir), group.id)
  const ungroupedEntries = dirEntries.filter(({ d }) => !groupIdOf.has(groupKey(d)))
  const active =
    activeGroup === 'all' || activeGroup === 'ungrouped' || groupRows.some((group) => group.id === activeGroup)
      ? activeGroup
      : 'all'
  const activeGroupRow = active === 'all' || active === 'ungrouped' ? undefined : groupRows.find((group) => group.id === active)
  const chooseGroup = (key: string): void => {
    setActiveGroup(key)
    rememberDirGroupActive(key)
  }
  // 分组被删或配置被替换：active 已回落到全部，把记住的选择也纠正回来
  useEffect(() => {
    if (active !== activeGroup) {
      setActiveGroup(active)
      rememberDirGroupActive(active)
    }
  }, [active, activeGroup])
  const activeEntries =
    active === 'all'
      ? dirEntries
      : active === 'ungrouped'
        ? ungroupedEntries
        : (() => {
            const memberKeys = new Set((activeGroupRow?.dirs ?? []).map((dir) => groupKey(dir)))
            return dirEntries.filter(({ d }) => memberKeys.has(groupKey(d)))
          })()

  // 页头按钮（刷新 / 新建分组 / 添加目录）由设置页页头渲染，这里把内部命令暴露出去。
  // 不写依赖数组：addGroup/openAddDir 每次渲染都是新闭包，句柄随之刷新，始终拿到最新逻辑。
  useImperativeHandle(ref, () => ({
    refresh: refreshInit,
    addGroup,
    // 添加目录走编辑弹窗：可同时选文件夹与分组；当前正筛某个分组时默认归到它
    addDir: () => openAddDir(activeGroupRow?.id ?? '')
  }))

  useEffect(() => {
    props.onInitRunningChange?.(initRunning)
  }, [initRunning, props.onInitRunningChange])

  return (
    <div className="dir-section oc-wd-page">
      {rows.length === 0 && <div className="empty">还没有工作目录 —— 点右上角「添加目录」挑一个。</div>}
      {rows.length > 0 && (
        <div className="dir-groups">
          {/* 分组统一放到顶部切换：默认「全部」，不再纵向铺开所有分组；
              筛选说明放在 tablist 外侧，避免被横向滚动带出可视区 */}
          <div className="oc-wd-filter">
            <div className="dir-group-tabs" role="tablist" aria-label="按分组筛选工作目录">
              <button
                type="button"
                role="tab"
                aria-selected={active === 'all'}
                className={`dir-group-tab ${active === 'all' ? 'on' : ''}`}
                onClick={() => chooseGroup('all')}
              >
                全部
                <span className="dir-group-count">{dirEntries.length}</span>
              </button>
              {groupRows.map((group) => {
                const memberKeys = new Set(group.dirs.map((dir) => groupKey(dir)))
                const count = dirEntries.filter(({ d }) => memberKeys.has(groupKey(d))).length
                return (
                  <button
                    key={group.id}
                    type="button"
                    role="tab"
                    aria-selected={active === group.id}
                    className={`dir-group-tab ${active === group.id ? 'on' : ''}`}
                    onClick={() => chooseGroup(group.id)}
                    title={group.name}
                  >
                    {group.name}
                    <span className="dir-group-count">{count}</span>
                  </button>
                )
              })}
              {ungroupedEntries.length > 0 && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={active === 'ungrouped'}
                  className={`dir-group-tab ${active === 'ungrouped' ? 'on' : ''}`}
                  onClick={() => chooseGroup('ungrouped')}
                >
                  未分组
                  <span className="dir-group-count">{ungroupedEntries.length}</span>
                </button>
              )}
            </div>
            <span className="oc-wd-filter-hint" role="presentation">按分组筛选工作目录</span>
          </div>

          {/* 选中分组时才显示管理操作；「全部 / 未分组」不是真实分组，没有可管理项 */}
          {activeGroupRow && (
            <div className="dir-group-toolbar">
              {editingGroupId === activeGroupRow.id ? (
                <input
                  className="dir-group-name-input"
                  value={groupDraft}
                  autoFocus
                  onChange={(e) => setGroupDraft(e.target.value)}
                  onBlur={finishRenameGroup}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') finishRenameGroup()
                    else if (e.key === 'Escape') cancelRenameGroup()
                  }}
                />
              ) : (
                <span className="dir-group-name" title="双击重命名" onDoubleClick={() => startRenameGroup(activeGroupRow)}>
                  {activeGroupRow.name}
                </span>
              )}
              <span className="spacer" />
              <button type="button" className="dir-group-action" onClick={() => startRenameGroup(activeGroupRow)}>
                重命名
              </button>
              <button type="button" className="dir-group-action" onClick={() => openAddDir(activeGroupRow.id)}>
                + 目录
              </button>
              <button
                type="button"
                className="dir-group-action danger"
                onClick={() => removeGroup(activeGroupRow.id)}
                title="只删除分组，目录会回到「未分组」"
              >
                移除分组
              </button>
            </div>
          )}

          {activeEntries.length > 0 ? (
            <div className="dir-list">{activeEntries.map(({ d, i }) => renderCard(d, i))}</div>
          ) : active === 'all' ? null : active === 'ungrouped' ? (
            <div className="dir-group-empty">所有目录都已在分组里。</div>
          ) : (
            <div className="dir-group-empty">
              这个分组还没有目录 —— 点「+ 目录」添加，或在卡片上点「编辑」把已有目录移进来。
            </div>
          )}
        </div>
      )}
      {pendingRemove ? (
        <ConfirmDialog
          title="移除工作目录"
          confirmText="移除"
          onCancel={() => setPendingRemove(null)}
          onConfirm={() => {
            commit(rowsRef.current.filter((row) => row !== pendingRemove))
            setPendingRemove(null)
          }}
        >
          <div className="oc-wd-confirm">
            <div className="oc-wd-confirm-lead">将把 <b>{pendingRemove || '（未填写的目录）'}</b> 从工作目录清单里移除</div>
            <ul className="oc-wd-confirm-list">
              <li>删什么：清单里的这条目录配置</li>
              <li>后果：启动页不能再选它作为工作目录</li>
              <li>是否可逆：可重新添加；<b>磁盘上的文件不受影响</b></li>
            </ul>
          </div>
        </ConfirmDialog>
      ) : null}
      {sshTarget && (
        <DirSshModal
          workDir={sshTarget}
          onClose={() => setSshTarget(null)}
          onNavigateToSsh={() => props.onNav?.('ssh')}
        />
      )}
      {dbTarget && (
        <DirDbModal
          workDir={dbTarget}
          onClose={() => setDbTarget(null)}
          onNavigateToDb={() => props.onNav?.('database')}
        />
      )}
      {/* 新增 / 编辑目录共用一个弹窗：文件夹与分组一次选完，分区不再放在卡片里 */}
      {dirEditor ? createPortal(
        <div className="picker-overlay" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setDirEditor(null)
        }}>
          <div
            ref={dirPanelRef}
            tabIndex={-1}
            className="picker-panel oc-wd-edit-panel"
            role="dialog"
            aria-modal="true"
            aria-label={dirEditor.mode === 'add' ? '添加工作目录' : '编辑工作目录'}
          >
            <div className="picker-head">
              <h2>{dirEditor.mode === 'add' ? '添加工作目录' : '编辑工作目录'}</h2>
              <span className="spacer" />
              <button type="button" onClick={() => setDirEditor(null)} aria-label="关闭">✕</button>
            </div>
            <div className="oc-wd-edit-body">
              <label className="oc-wd-edit-label" htmlFor="oc-wd-edit-path">文件夹</label>
              <div className="oc-wd-edit-path-row">
                <input
                  id="oc-wd-edit-path"
                  className="oc-wd-edit-input"
                  value={dirDraftPath}
                  readOnly
                  spellCheck={false}
                  placeholder="还没选择文件夹"
                />
                <button type="button" onClick={() => void pickDraftPath()}>选择文件夹</button>
              </div>
              <label className="oc-wd-edit-label">分组</label>
              <SelectCombo
                className="oc-wd-edit-group"
                value={dirDraftGroup}
                title="把该目录归入一个分组"
                placeholder="未分组"
                ariaLabel={`分组：${groupRows.find((group) => group.id === dirDraftGroup)?.name || '未分组'}`}
                onChange={setDirDraftGroup}
                options={[
                  { value: '', label: '未分组' },
                  ...groupRows.map((group) => ({ value: group.id, label: group.name }))
                ]}
              />
            </div>
            <div className="picker-foot">
              <span className="hint">保存后立即生效，磁盘上的文件不受影响</span>
              <span className="spacer" />
              <button type="button" onClick={() => setDirEditor(null)}>取消</button>
              <button type="button" className="primary" disabled={!dirDraftPath.trim()} onClick={saveDirDraft}>保存</button>
            </div>
          </div>
        </div>, document.body) : null}
    </div>
  )
})
