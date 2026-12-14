import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { DbProfile, DbSnapshot, DbTableDetail, DbUiRequest } from '@shared/database'
import { formatLocalDate, ModalFrame } from '../components/approval'
import { setSshUi, useSshStore } from '../ssh/store'
import { dirBase } from '../notes'
import DbKindIcon from './DbKindIcon'
import SqlEditor from './SqlEditor'
import { dbError, refreshDatabase, requestKey, saveDatabase, stateLabels, useDatabaseAction } from './store'
import {
  DataGrid,
  RequestStatus,
  TableData,
  TableDefinition,
  groupTables,
  isSystemTable,
  tableKey,
  usePanelRequest,
  useTableCatalog
} from './DatabaseManager'

const kindShort: Record<DbProfile['kind'], string> = { mysql: 'MySQL', postgres: 'PostgreSQL', mssql: 'SQL Server', sqlite: 'SQLite' }
const stateTone: Record<DbUiRequest['state'], 'ok' | 'warn' | 'err'> = {
  checking: 'warn', pending_approval: 'warn', executing: 'warn',
  succeeded: 'ok', failed: 'err', unknown: 'err', rejected: 'err', expired: 'err', cancelled: 'err'
}

/** 卡头图标盒：28px 品牌柔光底 + 品牌色图标，与原型 .icon-box 同形；图标全部内联。 */
function IconBox({ children }: { children: ReactNode }): JSX.Element {
  return <span className="db-ws-icon-box" aria-hidden="true">{children}</span>
}

function IconDatabase(): JSX.Element {
  return <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" aria-hidden="true"><ellipse cx="8" cy="3.6" rx="5.3" ry="1.85" /><path d="M2.7 3.6v8.8c0 1 2.37 1.85 5.3 1.85s5.3-.85 5.3-1.85V3.6" /><path d="M2.7 8c0 1 2.37 1.85 5.3 1.85S13.3 9 13.3 8" /></svg>
}

function IconTable(): JSX.Element {
  return <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" aria-hidden="true"><rect x="2.2" y="3" width="11.6" height="10" rx="1.6" /><path d="M2.2 6.4h11.6M6.4 6.4V13M2.2 9.7h11.6" /></svg>
}

function IconCode(): JSX.Element {
  return <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5.6 4.4 2.4 8l3.2 3.6M10.4 4.4 13.6 8l-3.2 3.6" /></svg>
}

function IconGrid(): JSX.Element {
  return <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true"><rect x="2.4" y="2.6" width="11.2" height="10.8" rx="1.5" /><path d="M2.4 6h11.2M2.4 9.6h11.2M6.3 6v7.4M10.1 6v7.4" /></svg>
}

function IconRefresh(): JSX.Element {
  return <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.77" /><path d="M13.4 2.6v3.1h-3.1" /></svg>
}

function IconPlay(): JSX.Element {
  return <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M5.2 3.2 12 8l-6.8 4.8z" /></svg>
}

/** 连接上的关联项目入口：与 SSH 一个口径，按钮显示已关联数量，勾选放进弹窗。 */
function ProjectLinks({ profile, snapshot, projects, projectsHint }: { profile: DbProfile; snapshot: DbSnapshot; projects: { scopeId: string; label: string }[]; projectsHint: string }): JSX.Element {
  const action = useDatabaseAction()
  const [open, setOpen] = useState(false)
  const checkedOf = (scopeId: string): boolean =>
    snapshot.config.scopes.find(scope => scope.scopeId === scopeId)?.connectionIds.includes(profile.id) ?? false
  const linkedProjects = projects.filter(project => checkedOf(project.scopeId))
  const linkedNames = linkedProjects.map(project => dirBase(project.label)).filter(Boolean)
  return <>
    <div className="db-project-line" role="group" aria-label={`${profile.name} 关联项目`}>
      <button type="button" className="link-pill" onClick={() => setOpen(true)} title="勾选允许查询这个数据库的项目">
        <span className="link-pill-count">{linkedProjects.length}</span>
        关联项目
      </button>
      <span className="hint db-project-summary" title={linkedNames.join('、') || undefined}>
        {linkedProjects.length
          ? `${linkedNames.slice(0, 2).join('、')}${linkedProjects.length > 2 ? ` 等 ${linkedProjects.length} 个` : ''}`
          : '未关联项目'}
      </span>
    </div>
    {open && <ModalFrame title="关联项目" className="dir-access-modal" backdropClose onClose={() => setOpen(false)}>
      <div className="dir-access-dialog">
        <p className="dir-access-hint">勾选允许查询这个数据库的项目。AI 执行任务时仅能使用已关联的连接；SELECT 与外键等限制按连接统一生效。</p>
        {!projects.length && projectsHint && <p className="hint">{projectsHint}</p>}
        {projects.length > 0 && <div className="dir-access-list" role="group" aria-label="项目列表">
          {projects.map(project => {
            const checked = checkedOf(project.scopeId)
            return <label key={project.scopeId} className={`dir-access-item${checked ? ' checked' : ''}`} title={project.label}>
              <input type="checkbox" disabled={action.busy} checked={checked}
                onChange={event => { const enabled = event.target.checked; void action.run(() => saveDatabase({ type: 'setAccess', connectionId: profile.id, scopeId: project.scopeId, scopeLabel: project.label, enabled }, snapshot.config.revision)) }} />
              <div className="dir-access-info">
                <div className="dir-access-name">
                  <strong>{dirBase(project.label)}</strong>
                  <span className="dir-access-target">{project.label}</span>
                </div>
                <div className="dir-access-meta">
                  <span className="hint">{checked ? '已关联' : '未关联'}</span>
                </div>
              </div>
            </label>
          })}
        </div>}
        {action.error && <p className="error" role="alert">{action.error}</p>}
        <div className="dir-access-footer">
          <span className="hint">已关联 {linkedProjects.length} / {projects.length} 个项目</span>
          <span className="spacer" />
          <button type="button" onClick={() => setOpen(false)}>完成</button>
        </div>
      </div>
    </ModalFrame>}
  </>
}

/**
 * 左侧一条连接：整行是选择按钮，选中后在下方展开地址、审批提示、关联项目与测试/编辑/复制/删除。
 * 删除走二次确认，文案写明删什么、后果与是否可逆。
 */
function ConnectionRow({ profile, snapshot, projects, projectsHint, selected, onSelect, onEdit, onCopy }: {
  profile: DbProfile
  snapshot: DbSnapshot
  projects: { scopeId: string; label: string }[]
  projectsHint: string
  selected: boolean
  onSelect: () => void
  onEdit: () => void
  onCopy: () => void
}): JSX.Element {
  const action = useDatabaseAction(), ssh = useSshStore()
  const [deleting, setDeleting] = useState(false), [testing, setTesting] = useState(false)
  const test = snapshot.tests.find(item => item.connectionId === profile.id)
  const sshProfile = ssh.snapshot?.config.connections.find(item => item.id === profile.sshConnectionId)
  const challenges = ssh.snapshot?.challenges.filter(item => item.connectionId === profile.sshConnectionId) ?? []
  const endpoint = profile.kind === 'sqlite' ? profile.filename : `${profile.username}@${profile.host}:${profile.port} / ${profile.database}`
  const dot = test ? (test.ok ? 'ok' : 'err') : challenges.length ? 'warn' : ''
  const dotTitle = test ? (test.ok ? `上次测试成功 · ${test.durationMs} ms` : test.error?.message ?? '连接失败') : challenges.length ? '需要完成 SSH 认证' : '尚未测试连接'
  const sub = `${kindShort[profile.kind]} · ${profile.approvalTables.length ? `${profile.approvalTables.length} 张表需批准` : 'SELECT 放行'}`
  return <div className={`db-ws-conn${selected ? ' on' : ''}`}>
    <button type="button" className="db-ws-conn-pick" aria-pressed={selected} onClick={onSelect} title={endpoint}>
      <span className="db-ws-conn-icon"><DbKindIcon kind={profile.kind} size={15} /></span>
      <span className="db-ws-conn-main">
        <span className="db-ws-conn-name">{profile.name}</span>
        <span className="db-ws-conn-sub">{sub}</span>
      </span>
      <span className={`db-dot ${dot}`.trim()} title={dotTitle} />
    </button>
    {selected && <div className="db-ws-conn-detail">
      <p className="db-ws-endpoint" title={endpoint}>{endpoint}</p>
      <p className="hint">{profile.sshConnectionId ? `SSH · ${sshProfile?.name ?? '连接已删除，请重新配置'}` : profile.kind === 'sqlite' ? '本机文件' : '直接连接'}{profile.tls ? ' · TLS' : ''}</p>
      <p className="hint">{profile.approvalTables.length ? `查询需批准：${profile.approvalTables.join('、')}` : 'SELECT 默认允许'} · 其他操作逐次批准</p>
      {test && <p role="status" className={test.ok ? 'db-success db-ws-status' : 'error db-ws-status'}>{test.ok ? `连接成功 · ${test.durationMs} ms` : test.error?.message ?? '连接失败'}</p>}
      {challenges.map(challenge => <button key={challenge.id} type="button" className="db-ws-challenge" onClick={() => setSshUi({ challengeId: challenge.id })}>{challenge.kind === 'host_key' ? '确认 SSH 指纹' : '输入 SSH 密码或口令'}</button>)}
      <ProjectLinks profile={profile} snapshot={snapshot} projects={projects} projectsHint={projectsHint} />
      {action.error && <p role="alert" className="error db-ws-status">{action.error}</p>}
      <div className="db-ws-conn-actions">
        <button type="button" disabled={action.busy} onClick={() => { setTesting(true); void action.run(async () => { await window.clichilds.database.testConnection(profile.id); await refreshDatabase() }).finally(() => setTesting(false)) }}>{testing && <span className="db-spinner" />}{action.busy ? '处理中…' : '测试连接'}</button>
        <button type="button" disabled={action.busy} onClick={onEdit}>编辑</button>
        <button type="button" disabled={action.busy} onClick={onCopy}>复制</button>
        <button type="button" disabled={action.busy} onClick={() => setDeleting(true)}>删除</button>
      </div>
    </div>}
    {deleting && <ModalFrame title="删除 Database 连接" onClose={() => setDeleting(false)}>
      <p>删除「{profile.name}」及其项目关联？未执行的申请将作废，所有项目对它的访问授权一并撤销；删除后无法恢复，需重新新建连接并重新关联项目，不会删除数据库本身。</p>
      {action.error && <p className="error">{action.error}</p>}
      <div className="db-actions">
        <button type="button" onClick={() => setDeleting(false)}>取消</button>
        <button type="button" className="danger" disabled={action.busy} onClick={() => { void action.run(async () => { await saveDatabase({ type: 'deleteConnection', connectionId: profile.id }, snapshot.config.revision); setDeleting(false) }) }}>确认删除连接</button>
      </div>
    </ModalFrame>}
  </div>
}

type ResultTab = 'result' | 'data' | 'structure' | 'ddl'

const resultTabs: { id: ResultTab; label: string }[] = [
  { id: 'result', label: '查询结果' },
  { id: 'data', label: '表数据' },
  { id: 'structure', label: '表结构' },
  { id: 'ddl', label: '建表语句' }
]

/**
 * Database 工作台：左 260px 连接列表 + 表树，右栏 SQL 编辑器 + 查询结果。
 * 原「连接卡片网格 + 独立管理页」的两步操作收敛到一屏，所有审批/取消/浏览/排序分页/复制行/删除行语义
 * 仍由 database.store 与 DatabaseManager 里导出的同一批组件承担，这里只改呈现与布局。
 */
export default function DatabaseWorkspace({ snapshot, projects, projectsHint, onEdit, onCopy }: {
  snapshot: DbSnapshot
  projects: { scopeId: string; label: string }[]
  projectsHint: string
  onEdit: (profile: DbProfile) => void
  onCopy: (profile: DbProfile) => void
}): JSX.Element {
  const [selectedId, setSelectedId] = useState<string>()
  const profile = snapshot.config.connections.find(item => item.id === selectedId)
  const { catalog, error: catalogError, loading: catalogLoading, load } = useTableCatalog(profile)
  const [selectedTableKey, setSelectedTableKey] = useState<string>()
  const [tab, setTab] = useState<ResultTab>('result')
  const [search, setSearch] = useState('')
  const [showSystemObjects, setShowSystemObjects] = useState(false)
  const [expandedSchemas, setExpandedSchemas] = useState(() => new Map<string, boolean>())
  // 搜索只临时展开匹配组，不覆盖用户在普通列表中的折叠选择。
  const [searchExpandedSchemas, setSearchExpandedSchemas] = useState(() => new Map<string, boolean>())
  const [detail, setDetail] = useState<DbTableDetail>()
  const [detailError, setDetailError] = useState(''), [detailLoading, setDetailLoading] = useState(false)
  // SQL 文本按连接各存一份：切回来还在，但绝不会带到别的库上执行
  const [sqlByConn, setSqlByConn] = useState<Record<string, string>>({})
  const sqlExecution = usePanelRequest()

  // 连接被删掉后不要让右侧停在已经不存在的对象上
  useEffect(() => {
    if (selectedId && !snapshot.config.connections.some(item => item.id === selectedId)) setSelectedId(undefined)
  }, [snapshot.config.connections, selectedId])
  // 换连接：表选中、搜索词与结果标签页回到初始态
  useEffect(() => {
    setSelectedTableKey(undefined); setSearch(''); setSearchExpandedSchemas(new Map()); setTab('result')
  }, [selectedId])

  // 目录必须属于当前连接：换库当帧也不能拿上一个库的表去查表结构
  const currentCatalog = catalog && catalog.connectionId === profile?.id ? catalog : undefined
  const selectedTable = currentCatalog?.tables.find(table => tableKey(table) === selectedTableKey)
  const includeDdl = tab === 'ddl'
  useEffect(() => {
    setDetail(undefined); setDetailError('')
    if (!profile || !selectedTable || !currentCatalog) { setDetailLoading(false); return }
    let alive = true
    setDetailLoading(true)
    void window.clichilds.database.tableDetail({ connectionId: profile.id, schema: selectedTable.schema, name: selectedTable.name, includeDdl })
      .then(value => { if (alive) setDetail(value) })
      .catch(cause => { if (alive) setDetailError(dbError(cause)) })
      .finally(() => { if (alive) setDetailLoading(false) })
    return () => { alive = false }
  }, [profile?.id, selectedTable, catalog?.fetchedAt, includeDdl])

  const sql = profile ? sqlByConn[profile.id] ?? '' : ''
  const setSql = (value: string) => { if (profile) setSqlByConn(old => ({ ...old, [profile.id]: value })) }
  const execute = () => {
    if (!profile || !sql.trim() || sqlExecution.busy) return
    void sqlExecution.run(() => window.clichilds.database.submitQuery({ requestId: crypto.randomUUID(), connectionId: profile.id, sql, params: [], reason: '本机管理面板：手动执行 SQL' }))
  }
  // 结果只属于发起它的那个连接：切到别的库时不展示上一个库的行
  const sqlRequest = sqlExecution.current && sqlExecution.current.connectionId === profile?.id ? sqlExecution.current : undefined
  // 执行成功后自动切回结果页：写语句也能立刻看到影响行数
  const completed = sqlRequest?.state === 'succeeded' ? requestKey(sqlRequest) : undefined
  useEffect(() => { if (completed) setTab('result') }, [completed])

  const query = search.trim().toLocaleLowerCase()
  const { groups, visibleCount, hiddenSystemCount } = useMemo(
    () => groupTables(profile?.kind ?? 'mysql', currentCatalog?.tables ?? [], query, showSystemObjects),
    [profile?.kind, currentCatalog, query, showSystemObjects]
  )

  const result = sqlRequest?.result
  const readOnly = sqlRequest?.state === 'succeeded' && sqlRequest.authorizationSource === 'select'
  const tag = sqlRequest ? { text: readOnly ? '只读' : stateLabels[sqlRequest.state], tone: readOnly ? 'ok' : stateTone[sqlRequest.state] } : undefined
  const resultSub = (() => {
    if (tab !== 'result') {
      if (!selectedTable) return '还没有结果'
      if (tab === 'structure' && detail) return `${selectedTable.schema}.${selectedTable.name} · ${detail.columns.length} 个字段`
      if (tab === 'ddl') return `${selectedTable.schema}.${selectedTable.name} · 建表语句`
      return `${selectedTable.schema}.${selectedTable.name}`
    }
    if (!result) return '还没有结果'
    return `${result.rows.length} 行 · 用时 ${result.durationMs} ms${result.affectedRows ? ` · 影响 ${result.affectedRows} 行` : ''}`
  })()

  return <div className="db-ws">
    <div className="db-ws-side">
      <section className="unit-card db-ws-card db-ws-card-conns" aria-label="数据库连接">
        <header className="db-ws-head">
          <IconBox><IconDatabase /></IconBox>
          <div className="db-ws-title">
            <h3>连接</h3>
            <span className="db-ws-sub">{snapshot.config.connections.length} 个已配置</span>
          </div>
        </header>
        <div className="db-ws-body db-ws-conn-list">
          {!snapshot.config.connections.length && <div className="empty db-ws-empty">还没有数据库连接，点右上角「新建连接」添加。</div>}
          {snapshot.config.connections.map(item => <ConnectionRow
            key={item.id}
            profile={item}
            snapshot={snapshot}
            projects={projects}
            projectsHint={projectsHint}
            selected={item.id === selectedId}
            onSelect={() => setSelectedId(item.id === selectedId ? undefined : item.id)}
            onEdit={() => onEdit(item)}
            onCopy={() => onCopy(item)}
          />)}
        </div>
      </section>

      {profile && <section className="unit-card db-ws-card db-ws-card-tables" aria-label="数据表">
        <header className="db-ws-head">
          <IconBox><IconTable /></IconBox>
          <div className="db-ws-title">
            <h3>表</h3>
            <span className="db-ws-sub">{currentCatalog ? `${visibleCount} / ${currentCatalog.tables.length} 个对象` : catalogLoading ? '正在读取…' : '未读取到表'}</span>
          </div>
          <span className="spacer" />
          <button type="button" className="db-ws-icon-btn" disabled={catalogLoading} onClick={() => { void load(true) }} title={currentCatalog ? `表信息在内存缓存 · 读取于 ${formatLocalDate(currentCatalog.fetchedAt)}` : '读取表信息'} aria-label="刷新表信息">
            {catalogLoading ? <span className="db-spinner" /> : <IconRefresh />}
          </button>
        </header>
        <div className="db-ws-body db-ws-tables">
          <input type="search" className="db-ws-search" aria-label="搜索表" placeholder="搜索表名、schema、说明" value={search} onChange={event => { setSearch(event.target.value); setSearchExpandedSchemas(new Map()) }} />
          <label className="db-check db-ws-system"><input type="checkbox" checked={showSystemObjects} onChange={event => {
            const show = event.target.checked
            setShowSystemObjects(show)
            if (!show && selectedTable && isSystemTable(profile.kind, selectedTable)) setSelectedTableKey(undefined)
          }} />显示系统对象</label>
          {hiddenSystemCount > 0 && <p className="hint db-ws-hint">已隐藏 {hiddenSystemCount} 个系统对象</p>}
          {catalogError && <p className="error db-ws-status" role="alert">{catalogError}{currentCatalog && '；当前仍显示上次缓存的信息。'}</p>}
          <nav className="db-ws-table-list" aria-label="数据库表列表">
            {groups.map(group => {
              const expanded = query ? searchExpandedSchemas.get(group.schema) ?? true : expandedSchemas.get(group.schema) ?? false
              return <div className="db-ws-schema" key={group.schema}>
                <button type="button" className="db-ws-schema-toggle" aria-expanded={expanded} onClick={() => {
                  const update = query ? setSearchExpandedSchemas : setExpandedSchemas
                  update(previous => new Map(previous).set(group.schema, !expanded))
                }}>
                  <span className="db-ws-chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
                  <strong title={group.schema}>{group.schema || '默认 schema'}</strong>
                  {group.system && <span className="db-ws-badge">系统</span>}
                  <span className="db-ws-count">{group.tables.length}</span>
                </button>
                {expanded && <div className="db-ws-table-group">
                  {group.tables.map(table => <button type="button" key={tableKey(table)} className={`db-ws-table${tableKey(table) === selectedTableKey ? ' on' : ''}`} title={`${table.schema}.${table.name}\n${table.comment}`} onClick={() => { setSelectedTableKey(tableKey(table)); setTab('data') }}>
                    <span className="db-ws-table-name">{table.name}</span>
                    {table.estimatedRows && <span className="db-ws-table-rows">{table.estimatedRows}</span>}
                  </button>)}
                </div>}
              </div>
            })}
            {currentCatalog && !visibleCount && <div className="empty db-ws-empty">{query ? '没有匹配的表。' : '没有可见的表或视图。'}{hiddenSystemCount > 0 && ' 可勾选「显示系统对象」查看系统表。'}</div>}
          </nav>
        </div>
      </section>}
    </div>

    <div className="db-ws-main">
      {!profile ? <section className="unit-card db-ws-card db-ws-placeholder">
        <div className="empty">从左侧选择一个连接开始编写 SQL，或点右上角「新建连接」添加连接。</div>
      </section> : <>
        <section className="unit-card db-ws-card db-ws-sql" aria-label="SQL 编辑器">
          <header className="db-ws-head">
            <IconBox><IconCode /></IconBox>
            <div className="db-ws-title">
              <h3>SQL 编辑器</h3>
              <span className="db-ws-sub">查询走授权连接；非只读操作申请人工批准</span>
            </div>
            <span className="spacer" />
            <button type="button" className="primary db-ws-run" disabled={!sql.trim() || sqlExecution.busy} onClick={execute}>
              {sqlExecution.busy ? <span className="db-spinner" /> : <IconPlay />}
              {sqlExecution.busy ? '处理中…' : '执行'}
            </button>
          </header>
          <div className="db-ws-body db-ws-sql-body">
            <SqlEditor profile={profile} catalog={currentCatalog} currentTable={selectedTable} value={sql} disabled={sqlExecution.busy} onChange={setSql} onExecute={execute} />
            <div className="db-ws-sql-foot"><span className="hint">Ctrl+Enter 执行 · 结果最多 1000 行 / 256 KiB</span></div>
            <RequestStatus execution={sqlExecution} />
          </div>
        </section>

        <section className="unit-card db-ws-card db-ws-result" aria-label="查询结果">
          <header className="db-ws-head">
            <IconBox><IconGrid /></IconBox>
            <div className="db-ws-title">
              <h3>查询结果</h3>
              <span className="db-ws-sub">{resultSub}</span>
            </div>
            <span className="spacer" />
            {tag && <span className={`tag db-tag-${tag.tone}`}>{tag.text}</span>}
          </header>
          <div className="db-ws-tabs" role="tablist" aria-label="结果视图">
            {resultTabs.map(item => <button type="button" role="tab" key={item.id} aria-selected={tab === item.id} className={tab === item.id ? 'on' : ''} onClick={() => setTab(item.id)}>{item.label}</button>)}
          </div>
          <div className="db-ws-body db-ws-result-body">
            {tab === 'result' && (result
              ? <div className="db-ws-grid-host"><DataGrid result={result} /></div>
              : <div className="empty">执行 SQL 后，结果会显示在这里。</div>)}
            {tab !== 'result' && (!selectedTable
              ? <div className="empty">从左侧选择一张表查看数据，或在上方执行 SQL。</div>
              : tab === 'data'
                ? <TableData key={`${profile.id}:${selectedTableKey}`} profile={profile} table={selectedTable} detail={detailLoading || detailError ? undefined : detail} detailError={detailError} />
                : detailLoading
                  ? <p className="hint db-ws-status" role="status"><span className="db-spinner" />正在读取表结构…</p>
                  : detailError
                    ? <p className="error db-ws-status" role="alert">{detailError}</p>
                    : detail
                      ? <TableDefinition key={`${selectedTableKey}:${detail.fetchedAt}:${tab}`} detail={detail} tab={tab} />
                      : null)}
          </div>
        </section>
      </>}
    </div>
  </div>
}
