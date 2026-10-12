import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ReactNode } from 'react'
import type { CliConfig, CliId, CliModelLists, CliStatus } from '@shared/types'
import { autoAlias, permissionLabelOf } from '@shared/profile'
import { ConfirmDialog } from './ConfirmDialog'
import { IconChanges } from './ChangesDrawer'
import { toast } from './ToastHost'
import { DirSshModal, DirDbModal } from './DirAccessModal'
import { dirKey, sameDir } from '../notes'
import { updateRailOpenDirs } from '../railState'
import { useSshScope, useSshStore } from '../ssh/store'
import { useDatabase } from '../database/store'
import type { View } from './AppShell'

export function Section(props: {
  title: string
  hint?: string
  action?: ReactNode
  children: ReactNode
}): JSX.Element {
  return (
    <section className="section">
      <div className="section-head">
        <h2>{props.title}</h2>
        {props.hint && <span className="hint">{props.hint}</span>}
        <span className="spacer" />
        {props.action}
      </div>
      {props.children}
    </section>
  )
}

let seq = 0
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
      const res = await window.clichilds.cliModelTest({ cli: item.cli, model: item.model ?? '' })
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

  // 只给当前用到的 CLI 渲染候选表，避免同名 datalist 重复
  const listIds = [...new Set(items.map((item) => item.cli))].filter(
    (id) => (cliModels[id] ?? []).length > 0
  )
  const pendingLabel = pendingRemove
    ? `${pendingRemove.alias?.trim() || clis.find((cli) => cli.id === pendingRemove.cli)?.label || pendingRemove.cli}${pendingRemove.model ? ` · ${pendingRemove.model}` : ''}`
    : ''

  return (
    <Section
      title="CLI 设置"
      hint="别名留空 = CLI名-模型名-权限名；▶ = 用该行的模型实跑一次测试"
      action={
        <button
          className="add"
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
          <div className={`settings-toast cli-test-toast ${toast.ok ? 'ok' : 'error'}`} role="status">
            <span className="toast-text">{toast.text}</span>
            <button type="button" onClick={() => setToast(null)} aria-label="关闭提示">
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
        const listId = candidates.length > 0 ? `cli-model-${item.cli}` : undefined
        const modelTitle = candidates.length > 0
          ? `${candidates.length} 条候选来自「可用模型」卡片；也可直接手输；留空 = CLI 默认模型`
          : '「可用模型」卡片里还没有这个 CLI 的候选，直接手输；留空 = CLI 默认模型'
        const test = tests[item.id]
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
            <select
              value={item.cli}
              onChange={(e) => {
                clearTest(item.id)
                update({ cli: e.target.value as CliId, permissionMode: 'default' })
              }}
            >
              {cliOptions.map((cli) => (
                <option key={cli.id} value={cli.id}>
                  {cli.label}{cli.installed ? '' : '（未检测到）'}
                </option>
              ))}
            </select>
            <input
              placeholder="模型（留空 = CLI 默认）"
              list={listId}
              title={modelTitle}
              value={item.model ?? ''}
              onChange={(e) => {
                clearTest(item.id)
                update({ model: e.target.value })
              }}
            />
            <label className="permission-cell">
              <select
                className={permission?.dangerous ? 'danger-select' : ''}
                value={permission?.id ?? 'default'}
                title={permission?.description}
                onChange={(e) => update({ permissionMode: e.target.value })}
              >
                {permissionOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <span className="cli-row-actions">
              <button
                className={`cli-test ${test?.running ? 'running' : test?.ok ? 'ok' : ''}`}
                disabled={testDisabled}
                title={testTitle}
                aria-label="测试该模型"
                onClick={() => void runTest(item)}
              >
                {test?.running ? <span className="cli-test-spin" /> : test?.ok ? TEST_ICON.ok : TEST_ICON.idle}
              </button>
              <button
                className="danger"
                onClick={() => setPendingRemove(item)}
                title="删除这个 CLI 档案"
              >
                ✕
              </button>
            </span>
          </div>
        )
      })}
      {listIds.map((id) => (
        <datalist id={`cli-model-${id}`} key={id}>
          {cliModels[id].map((model) => (
            <option key={model} value={model} />
          ))}
        </datalist>
      ))}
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

  return (
    <Section
      title="可用模型"
      hint="每行一个，CLI 设置里的模型输入用它做候选；某类清空后会回到内置默认清单"
    >
      <div className="cli-grid">
        {clis.map((cli) => (
          <div className={`cli-card model-card ${cli.installed ? 'ok' : ''}`} key={cli.id}>
            <div className="cli-top">
              <span className="dot" />
              <span className="cli-name">{cli.label}</span>
              <span className="cli-ver">{cli.installed ? `${(models[cli.id] ?? []).length} 条` : '未检测到'}</span>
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
        ))}
      </div>
    </Section>
  )
}

/** 目录卡片上的改动数重查间隔：git status 不便宜，目录多时不该比这更频繁 */
const DIR_CHANGES_POLL_MS = 30_000
/** 停手多久才去查改动数：输入过程中每敲一个字符都跑一次 git status 太浪费 */
const DIR_CHANGES_DEBOUNCE_MS = 400

/** 卡片标题只显示最后一段，完整路径放在副标题里 */
function dirName(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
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

function WorkDirCard(props: {
  dir: string
  index: number
  editing: boolean
  count: number
  onStartEdit: () => void
  onDoneEdit: () => void
  onPick: () => void
  onChangeText: (text: string) => void
  onRemove: () => void
  onOpenChanges?: (dir: string) => void
  onOpenDir: (dir: string) => void
  onOpenTerminal?: (dir: string) => void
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

  return (
    <div className={`dir-card${props.editing ? ' editing' : ''}`}>
      {props.editing ? (
        <div className="dir-card-edit-row">
          <input
            className="dir"
            value={props.dir}
            autoFocus
            placeholder="如 D:\work\my-project"
            onChange={(e) => props.onChangeText(e.target.value)}
          />
          <div className="dir-card-actions">
            <button type="button" onClick={props.onPick}>浏览</button>
            <button type="button" className="danger" onClick={props.onRemove} title="从清单里移除这个目录">
              ✕
            </button>
            <span className="spacer" />
            <button type="button" className="primary" onClick={props.onDoneEdit}>完成</button>
          </div>
        </div>
      ) : (
        <div className="dir-card-body">
          <div className="dir-card-info" onClick={props.onStartEdit} title="点击修改路径">
            <span className="dir-card-name">{dirName(props.dir) || '未命名目录'}</span>
            <span className="dir-card-path">{props.dir || '点击填写目录路径'}</span>
          </div>

          <div className="dir-card-tools">
            {/* 1. 固定显示 Git 图标 */}
            <button
              type="button"
              className={`dir-tool-btn dir-git-btn${props.count > 0 ? ' has-changes' : ''}`}
              title={props.count > 0 ? `${props.count} 个文件有改动，点击查看变更内容` : '当前暂无未提交改动，点击打开变更面板'}
              aria-label={props.count > 0 ? `${props.count} 个文件有改动，查看变更` : '查看变更面板'}
              onClick={() => props.onOpenChanges?.(props.dir.trim())}
            >
              <IconChanges />
              {props.count > 0 && <span className="dir-git-count">{props.count}</span>}
            </button>

            {/* 2. 打开目录按钮 */}
            <button
              type="button"
              className="dir-tool-btn"
              title="在系统资源管理器中打开该目录"
              aria-label="在系统资源管理器中打开该目录"
              onClick={() => props.onOpenDir(props.dir.trim())}
            >
              <IconFolderOpen />
            </button>

            {/* 3. 打开终端按钮 */}
            <button
              type="button"
              className="dir-tool-btn"
              title="在此目录下打开 PowerShell 终端"
              aria-label="在此目录下打开 PowerShell 终端"
              onClick={() => props.onOpenTerminal?.(props.dir.trim())}
            >
              <IconTerminal />
            </button>

            {/* 4. 关联 SSH 按钮 */}
            <button
              type="button"
              className={`dir-tool-btn dir-link-btn${sshCount > 0 ? ' is-linked' : ''}`}
              title={`关联 SSH 服务器（已关联 ${sshCount} 台，点击选择）`}
              aria-label="关联 SSH 服务器"
              onClick={() => props.onOpenSsh(props.dir.trim())}
            >
              <IconSshMini />
              <span>SSH{sshCount > 0 ? ` · ${sshCount}` : ''}</span>
            </button>

            {/* 4. 关联 DB 按钮 */}
            <button
              type="button"
              className={`dir-tool-btn dir-link-btn${dbCount > 0 ? ' is-linked' : ''}`}
              title={`关联 Database 数据库（已关联 ${dbCount} 个，点击选择）`}
              aria-label="关联 Database 数据库"
              onClick={() => props.onOpenDb(props.dir.trim())}
            >
              <IconDbMini />
              <span>DB{dbCount > 0 ? ` · ${dbCount}` : ''}</span>
            </button>

            {/* 编辑与删除按钮 */}
            <button
              type="button"
              className="dir-tool-btn dir-edit-btn"
              title="修改路径"
              onClick={props.onStartEdit}
            >
              编辑
            </button>
            <button
              type="button"
              className="dir-tool-btn dir-remove-btn danger"
              title="从清单里移除这个目录"
              onClick={props.onRemove}
            >
              ✕
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 工作目录编辑器：一张通栏卡片一个目录。
 * 块内固定显示 Git 图标（改动数与入口）、打开目录按钮、关联 SSH 按钮与关联 DB 按钮。
 */
export function WorkDirsEditor(props: {
  dirs: string[]
  onChange: (dirs: string[]) => void
  /** 点 Git 图标：在本页打开该目录的 git 变更页 */
  onOpenChanges?: (dir: string) => void
  onNav?: (view: View) => void
  onOpenTerminal?: (dir: string) => void
}): JSX.Element {
  const [rows, setRows] = useState<string[]>(props.dirs)
  /** 正在编辑的卡片下标；null = 全部收起为只读卡片 */
  const [editing, setEditing] = useState<number | null>(null)
  /** 各目录的改动文件数；查不到的按 0 处理（不是 git 仓库也算 0） */
  const [counts, setCounts] = useState<Record<string, number>>({})
  /** 待确认移除的目录：移除后这个目录下的便签分组、会话筛选都会跟着变 */
  const [pendingRemove, setPendingRemove] = useState<string | null>(null)
  const [sshTarget, setSshTarget] = useState<string | null>(null)
  const [dbTarget, setDbTarget] = useState<string | null>(null)

  const watched = rows.map((d) => d.trim()).filter(Boolean).join('\n')
  useEffect(() => {
    setRows((current) => {
      const mine = current.map((d) => d.trim()).filter(Boolean)
      const incoming = props.dirs.map((d) => d.trim()).filter(Boolean)
      const same = mine.length === incoming.length && mine.every((d, i) => d === incoming[i])
      return same ? current : props.dirs
    })
  }, [props.dirs])

  useEffect(() => {
    if (!watched) {
      setCounts({})
      return
    }
    const list = watched.split('\n')
    let alive = true
    let poll: number | undefined
    const run = (): void => {
      void Promise.all(
        list.map((dir) =>
          window.clichilds
            .gitChangesList(dir)
            .then((files) => [dir, files.length] as const)
            .catch(() => [dir, 0] as const)
        )
      ).then((pairs) => {
        if (alive) setCounts(Object.fromEntries(pairs))
      })
    }
    const kick = window.setTimeout(() => {
      if (!alive) return
      run()
      poll = window.setInterval(run, DIR_CHANGES_POLL_MS)
    }, DIR_CHANGES_DEBOUNCE_MS)
    return () => {
      alive = false
      window.clearTimeout(kick)
      if (poll !== undefined) window.clearInterval(poll)
    }
  }, [watched])

  const commit = (next: string[]): void => {
    setRows(next)
    props.onChange(next.map((d) => d.trim()).filter(Boolean))
  }
  const pickInto = async (i: number): Promise<void> => {
    const picked = await window.clichilds.dirPick()
    if (!picked) return
    const next = [...rows]
    next[i] = picked
    commit(next)
  }

  const handleOpenDir = (dir: string): void => {
    if (!dir) {
      toast('目录路径为空')
      return
    }
    void window.clichilds.dirOpen(dir).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : '打开目录失败')
    })
  }

  return (
    <Section
      title="工作目录"
      hint="主终端与子任务使用的工作目录清单；每个目录可查看 Git 变更、打开目录、关联 SSH 服务器与数据库连接"
      action={
        <button
          className="add"
          onClick={async () => {
            const picked = await window.clichilds.dirPick()
            if (!picked) return
            if (rows.some((r) => sameDir(r, picked))) {
              toast('该工作目录已在列表中')
              return
            }
            updateRailOpenDirs((old) => new Set([...old, dirKey(picked)]))
            commit([...rows, picked])
          }}
        >
          + 添加目录
        </button>
      }
    >
      {rows.length === 0 && <div className="empty">还没有工作目录 —— 点右上角「添加目录」挑一个。</div>}
      <div className="dir-list">
        {rows.map((d, i) => {
          const count = counts[d.trim()] ?? 0
          return (
            <WorkDirCard
              key={`${d}-${i}`}
              dir={d}
              index={i}
              editing={editing === i}
              count={count}
              onStartEdit={() => setEditing(i)}
              onDoneEdit={() => setEditing(null)}
              onPick={() => void pickInto(i)}
              onChangeText={(text) => {
                const next = [...rows]
                next[i] = text
                commit(next)
              }}
              onRemove={() => setPendingRemove(d)}
              onOpenChanges={props.onOpenChanges}
              onOpenDir={handleOpenDir}
              onOpenTerminal={props.onOpenTerminal}
              onOpenSsh={(dir) => setSshTarget(dir)}
              onOpenDb={(dir) => setDbTarget(dir)}
            />
          )
        })}
      </div>
      {pendingRemove ? (
        <ConfirmDialog
          title="移除工作目录"
          confirmText="移除"
          onCancel={() => setPendingRemove(null)}
          onConfirm={() => {
            commit(rows.filter((row) => row !== pendingRemove))
            setEditing(null)
            setPendingRemove(null)
          }}
        >
          将把 <b>{pendingRemove || '（未填写的目录）'}</b> 从工作目录清单里移除，启动页不能再选它（磁盘上的文件不受影响）。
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
    </Section>
  )
}
