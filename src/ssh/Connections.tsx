import { useEffect, useRef, useState } from 'react'
import type { SshAuth, SshChallenge, SshConnectionInfo, SshProfile, SshProfileInput, SshSnapshot } from '../../packages/ssh/src/contracts'
import { dirBase } from '../notes'
import { isExpired, ModalFrame } from '../components/approval'
import { SelectCombo } from '../components/SelectCombo'
import { pushSshToast, refreshSsh, saveSshAction, setSshUi, sshApi, useSshAction, useSshStore, type SshScopeInfo } from './store'
import { ConnectionPermissionsEditor } from './Grants'
import { ActionFeedback, authKindLabel, Field, runtimeLabel, sshTarget } from './ui'

/** SSH 页内联图标形状：24×24 细线，逐字取自 Octop 原型 assets/mock.js，颜色随 currentColor 联动。 */
const SSH_ICON_PATHS = {
  server: <><rect x="2" y="3" width="20" height="7" rx="2" /><rect x="2" y="14" width="20" height="7" rx="2" /><path d="M6 6.5h.01M6 17.5h.01" /></>,
  shield: <><path d="M12 2 4 5v6c0 5 3.5 8.5 8 11 4.5-2.5 8-6 8-11V5z" /><path d="m9 12 2 2 4-4" /></>,
  link: <><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></>,
  edit: <><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" /><path d="M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4Z" /></>,
  copy: <><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>,
  trash: <><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /></>,
  terminal: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 3 3-3 3M13 15h4" /></>,
  play: <><path d="m6 4 14 8-14 8V4z" /></>,
  key: <><circle cx="8" cy="15" r="4" /><path d="m10.8 12.2 8-8 2 2-2 2 1.5 1.5-2.5 2.5-1.5-1.5-2 2" /></>
}

/** 渲染一个 SSH 内联图标；size 默认 14，图标盒/按钮可按需放大。 */
function SshIcon({ name, size = 14 }: { name: keyof typeof SSH_ICON_PATHS; size?: number }): JSX.Element {
  return <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{SSH_ICON_PATHS[name]}</svg>
}

/** 卡头状态标签：以卡片上全部运行时（含项目发起的连接）为准，按优先级给出语义色与文案。 */
function sshCardStatus(runtimes: SshConnectionInfo[]): { tone: 'ok' | 'warn' | 'err' | 'idle'; text: string } {
  if (runtimes.some((runtime) => runtime.state === 'connected')) return { tone: 'ok', text: '在线' }
  if (runtimes.some((runtime) => runtime.state === 'failed')) return { tone: 'err', text: '连接失败' }
  if (runtimes.some((runtime) => runtime.state === 'auth_required' || runtime.state === 'host_key_required')) return { tone: 'warn', text: '等待认证' }
  if (runtimes.some((runtime) => runtime.state === 'connecting')) return { tone: 'warn', text: '连接中' }
  return { tone: 'idle', text: '未测试' }
}

/** 新建 / 编辑 / 复制一台服务器的连接信息；保存只是写下来，不会去连，也不会给 AI 任何权限。 */
export function SshConnectionEditor({ profile, duplicate, revision, onClose }: { profile?: SshProfile; duplicate?: SshProfile; revision: number; onClose: () => void }): JSX.Element {
  const source = profile ?? duplicate
  const ssh = useSshStore()
  const existing = ssh.snapshot?.config.connections ?? []
  const hostChoices = [...new Set(existing.map((item) => item.host).filter(Boolean))]
  const portChoices = [...new Set(existing.map((item) => String(item.port)))]
  const userChoices = [...new Set(existing.map((item) => item.username).filter(Boolean))]
  const [name, setName] = useState(profile?.name ?? (duplicate ? `${duplicate.name}（副本）` : ''))
  const [environment, setEnvironment] = useState(source?.environment ?? '')
  const [host, setHost] = useState(source?.host ?? '')
  const [port, setPort] = useState(String(source?.port ?? 22))
  const [username, setUsername] = useState(source?.username ?? '')
  const [kind, setKind] = useState<Extract<SshAuth['kind'], 'password' | 'key'>>(source?.auth.kind === 'key' ? 'key' : 'password')
  const [keyPath, setKeyPath] = useState(source?.auth.kind === 'key' ? source.auth.keyPath : '')
  const [password, setPassword] = useState(source?.auth.kind === 'password' ? source.auth.password ?? '' : '')
  const [expectedRevision] = useState(revision)
  const [validation, setValidation] = useState('')
  const action = useSshAction()
  function submit(): void {
    const number = Number(port)
    if (!name.trim() || !host.trim() || !username.trim() || !Number.isInteger(number) || number < 1 || number > 65535) {
      setValidation('名称、主机、用户名都要填，端口是 1–65535 的整数。')
      return
    }
    if (/[\s\x00-\x1f]/.test(host.trim()) || /[\s\x00-\x1f]/.test(username.trim())) {
      setValidation('主机和用户名里不能有空格或换行。')
      return
    }
    if (kind === 'key' && !keyPath.trim()) {
      setValidation('请先选择本机上的私钥文件。')
      return
    }
    const auth: SshAuth = kind === 'key' ? { kind: 'key', keyPath: keyPath.trim() } : { kind: 'password', ...(password.trim() ? { password: password.trim() } : {}) }
    const input: SshProfileInput = { name: name.trim(), environment: environment.trim(), host: host.trim(), port: number, username: username.trim(), auth }
    setValidation('')
    void action.run(async () => {
      await saveSshAction({ type: 'saveConnection', id: profile?.id, profile: input }, expectedRevision)
      onClose()
    })
  }
  return <ModalFrame className="ssh-editor-modal" title={profile ? '编辑连接' : duplicate ? '复制为新连接' : '新建连接'} backdropClose onClose={onClose}>
    <form className="ssh-ui" onSubmit={(event) => { event.preventDefault(); submit() }}>
      <p className="ssh-muted">主机、端口、用户名可从已有连接里选，也可手动填写；不从 ~/.ssh/config 导入。</p>
      {profile && <p className="ssh-warning">改了主机、端口、用户名或登录方式，等于换了一台服务器：旧连接会断开，之前的审批和「不再询问」都会作废。</p>}
      <fieldset disabled={action.busy} className="ssh-form-grid">
        <Field label="名称"><input required maxLength={120} value={name} onChange={(event) => setName(event.target.value)} /></Field>
        <Field label="备注（可选）" hint="只是给自己看的标记，比如 测试 / 生产，不影响任何权限"><input maxLength={80} placeholder="测试 / 生产" value={environment} onChange={(event) => setEnvironment(event.target.value)} /></Field>
        <Field label="主机地址"><input required maxLength={255} list="ssh-host-choices" placeholder="192.168.1.10 或 server.example.com" value={host} onChange={(event) => setHost(event.target.value)} /><datalist id="ssh-host-choices">{hostChoices.map((item) => <option key={item} value={item} />)}</datalist></Field>
        <Field label="端口"><input required type="number" min={1} max={65535} step={1} list="ssh-port-choices" value={port} onChange={(event) => setPort(event.target.value)} /><datalist id="ssh-port-choices">{portChoices.map((item) => <option key={item} value={item} />)}</datalist></Field>
        <Field label="用户名"><input required maxLength={128} autoComplete="off" list="ssh-user-choices" value={username} onChange={(event) => setUsername(event.target.value)} /><datalist id="ssh-user-choices">{userChoices.map((item) => <option key={item} value={item} />)}</datalist></Field>
        <Field label="登录方式"><SelectCombo value={kind} onChange={(val) => setKind(val as typeof kind)} options={[{ value: 'password', label: '密码' }, { value: 'key', label: '私钥文件' }]} /></Field>
        {kind === 'key' && <div className="ssh-wide"><Field label="私钥文件" hint="这里只记路径，私钥内容和口令都不保存；口令在连接时临时输入。"><input readOnly required value={keyPath} /></Field><button type="button" onClick={() => { void action.run(async () => {
          const picked = await window.clichilds.sshPickIdentity()
          if (picked) setKeyPath(picked)
        }) }}>选择私钥文件</button></div>}
        {kind === 'password' && <div className="ssh-wide"><Field label="登录密码" hint="密码会明文保存在本机 ssh.json（和其它配置一样）。留空则回退到连接时临时输入、不保存。"><input type="password" autoComplete="new-password" spellCheck={false} value={password} onChange={(event) => setPassword(event.target.value)} /></Field></div>}
      </fieldset>
      {kind === 'password' && <p className="ssh-muted">填了密码：保存后点「测试连接」直接连，不再问密码（第一次连仍需确认服务器指纹）。留空：每次点「测试连接」临时输一遍、不保存。</p>}
      {validation && <p role="alert" className="ssh-error">{validation}</p>}
      <ActionFeedback {...action} />
      <div className="ssh-actions"><button type="button" onClick={onClose}>取消</button><button className="primary" type="submit" disabled={action.busy}>保存</button></div>
    </form>
  </ModalFrame>
}

/** 就地完成登录密码 / 私钥口令 / 服务器指纹确认，不用再去右上角的待办里找。 */
function InlineChallenge({ challenge }: { challenge: SshChallenge }): JSX.Element {
  const action = useSshAction()
  const [secret, setSecret] = useState('')
  const [verified, setVerified] = useState(false)
  const secretInput = useRef<HTMLInputElement>(null)
  function clearSecret(): void {
    setSecret('')
    if (secretInput.current) secretInput.current.value = ''
  }
  if (isExpired(challenge.expiresAt)) {
    return <p className="ssh-warning">这次认证超时了，请重新点「测试连接」。</p>
  }
  if (challenge.kind === 'host_key') {
    function decide(decision: 'trust' | 'reject'): void {
      const fingerprint = challenge.fingerprint
      if (!fingerprint) return
      void action.run(async () => {
        await sshApi().trustHostKey({ challengeId: challenge.id, fingerprint, decision })
        await refreshSsh()
      })
    }
    return <div className="ssh-inline-auth">
      <p>第一次连这台服务器，需要先确认它的指纹：<code className="ssh-fingerprint">{challenge.fingerprint || '服务没给指纹，不能信任'}</code></p>
      {challenge.previousFingerprint && <p className="ssh-warning">指纹和上次记录的不一样（上次：{challenge.previousFingerprint}）。可能是服务器重装了，也可能是中间人，请先跟服务器那边核实。</p>}
      <label className="ssh-check"><input type="checkbox" checked={verified} disabled={action.busy} onChange={(event) => setVerified(event.target.checked)} />这个指纹我核对过了</label>
      <ActionFeedback {...action} />
      <div className="ssh-actions">
        <button type="button" disabled={action.busy} onClick={() => decide('reject')}>拒绝这台服务器</button>
        <button className="primary" type="button" disabled={!verified || !challenge.fingerprint || action.busy} onClick={() => decide('trust')}>信任并继续</button>
      </div>
    </div>
  }
  function submit(): void {
    if (!secret || action.busy) return
    const temporary = secret
    clearSecret()
    void action.run(async () => {
      await sshApi().authRespond({ challengeId: challenge.id, secret: temporary })
      await refreshSsh()
    })
  }
  return <form className="ssh-inline-auth" onSubmit={(event) => { event.preventDefault(); submit() }}>
    <Field label={challenge.kind === 'passphrase' ? '私钥口令' : '登录密码'} hint="只在本次连接中使用，不写入配置、也不会发给 CLI 或模型。">
      <input ref={secretInput} type="password" autoComplete="off" spellCheck={false} value={secret} disabled={action.busy} onChange={(event) => setSecret(event.target.value)} />
    </Field>
    <ActionFeedback {...action} />
    <div className="ssh-actions">
      <button type="button" disabled={action.busy} onClick={() => { void action.run(async () => { await sshApi().disconnect(challenge.runtimeId); await refreshSsh() }) }}>取消连接</button>
      <button className="primary" type="submit" disabled={!secret || action.busy}>提交</button>
    </div>
  </form>
}

/** 一台服务器的一次实际连接：状态、待办和可用操作；scopeName 说明它是谁发起的。 */
function RuntimeRow({ runtime, snapshot, scopeName }: { runtime: SshConnectionInfo; snapshot: SshSnapshot; scopeName: string }): JSX.Element | null {
  const action = useSshAction()
  const challenge = snapshot.challenges.find((item) => item.runtimeId === runtime.id)
  const terminals = snapshot.terminals.filter((terminal) => terminal.runtimeId === runtime.id)
  const connected = runtime.state === 'connected'
  // 自己点的「测试连接」成功后不再显示「本机手动 · 已连接」这种废话行；异常状态仍然要说清楚
  const hideStatusLine = !runtime.scopeId && connected && !challenge
  if (hideStatusLine && !terminals.length) return null
  return <div className="ssh-runtime">
    {!hideStatusLine && <p><strong>{scopeName} · {runtimeLabel(runtime.state, challenge?.kind)}</strong>{runtime.error && runtime.state !== 'disconnected' && <span className="ssh-error">{runtime.error.message}（{runtime.error.code}）</span>}</p>}
    {challenge && <InlineChallenge challenge={challenge} />}
    {!connected && runtime.state !== 'disconnected' && runtime.state !== 'failed' && !challenge && (
      <button type="button" disabled={action.busy} onClick={() => { void action.run(async () => { await sshApi().disconnect(runtime.id); await refreshSsh() }, '已请求断开。已经发到服务器上执行的命令不会被撤回。') }}>断开</button>
    )}
    {connected && terminals.map((terminal, index) => <button type="button" key={terminal.id} onClick={() => setSshUi({ terminalId: terminal.id })}>打开终端 {index + 1}</button>)}
  </div>
}

/**
 * 关联即授权：本组件只负责三个弹窗（关联项目勾选 / 权限设置 / 解除关联二次确认），
 * 显隐由卡片传入；卡体「关联项目」kv 行与卡脚图标是打开入口，功能与文案逐字保留。
 */
function ProjectLinksDialogs({ profile, snapshot, dirs, scopes, linksOpen, onLinksOpenChange, grantOpen, onGrantOpenChange }: {
  profile: SshProfile; snapshot: SshSnapshot; dirs: string[]; scopes: Map<string, SshScopeInfo | null>
  linksOpen: boolean; onLinksOpenChange: (open: boolean) => void
  grantOpen: boolean; onGrantOpenChange: (open: boolean) => void
}): JSX.Element {
  const action = useSshAction()
  const [unlinking, setUnlinking] = useState<{ scopeId: string; name: string } | null>(null)
  const scopeOfDir = (dir: string): SshScopeInfo | null | undefined => scopes.get(dir)
  const accessOf = (scope: SshScopeInfo | null | undefined) => scope ? snapshot.config.scopes.find((item) => item.scopeId === scope.scopeId) : undefined
  function link(scope: SshScopeInfo, label: string): void {
    void action.run(async () => {
      await saveSshAction({ type: 'setAccess', scopeId: scope.scopeId, scopeLabel: label, connectionId: profile.id, enabled: true }, snapshot.config.revision)
    }, '已关联：这个项目的 AI 能用这台服务器；只读清单之外的命令按连接级策略处理。')
  }
  function unlink(scopeId: string): void {
    void action.run(async () => {
      await saveSshAction({ type: 'setAccess', scopeId, scopeLabel: '', connectionId: profile.id, enabled: false }, snapshot.config.revision)
      setUnlinking(null)
    }, '已取消关联并收回使用权。')
  }
  const linkedScopes = snapshot.config.scopes.filter((scope) => scope.connectionIds.includes(profile.id))
  const linked = linkedScopes.length
  return <>
    {linksOpen && <ModalFrame title={`关联项目 · ${profile.name}`} className="dir-access-modal" backdropClose onClose={() => onLinksOpenChange(false)}>
      <div className="ssh-ui dir-access-dialog">
        <p className="dir-access-hint">勾选允许使用这台服务器的项目。关联后这些项目的 AI 才能在授权范围内执行命令，权限规则按服务器统一设置。</p>
        {!dirs.length && <p className="ssh-muted">还没有可选项目：在「工作目录」页添加目录后再来勾选。</p>}
        {dirs.length > 0 && <div className="dir-access-list" role="group" aria-label="项目列表">
          {dirs.map((dir) => {
            const scope = scopeOfDir(dir)
            const access = accessOf(scope)
            const checked = !!access?.connectionIds.includes(profile.id)
            return <label key={dir} className={`dir-access-item${checked ? ' checked' : ''}`} title={dir}>
              <input type="checkbox" checked={checked} disabled={action.busy || !scope} onChange={(event) => {
                if (!scope) return
                if (event.target.checked) link(scope, scope.label)
                else setUnlinking({ scopeId: scope.scopeId, name: dirBase(dir) })
              }} />
              <div className="dir-access-info">
                <div className="dir-access-name">
                  <strong>{dirBase(dir)}</strong>
                  <span className="dir-access-target">{dir}</span>
                </div>
                <div className="dir-access-meta">
                  {checked ? (
                    <span className={profile.commandPolicy === 'allow' ? 'ssh-tag ssh-warning' : 'ssh-tag'}>
                      {profile.commandPolicy === 'allow' ? '不再询问（高风险）' : '每条都问'}
                      {access?.defaultConnectionId === profile.id ? ' · 默认' : ''}
                    </span>
                  ) : !scope ? (
                    <span className="ssh-muted">{scope === null ? '认不出这个目录，请确认项目还在' : '识别中…'}</span>
                  ) : null}
                </div>
              </div>
            </label>
          })}
        </div>}
        <ActionFeedback {...action} />
        <div className="dir-access-footer">
          <span className="hint">已关联 {linked} / {dirs.length} 个项目</span>
          <span className="spacer" />
          <button type="button" className="secondary" onClick={() => onGrantOpenChange(true)}>命令权限设置</button>
          <button type="button" onClick={() => onLinksOpenChange(false)}>完成</button>
        </div>
      </div>
    </ModalFrame>}
    {grantOpen && <ModalFrame title={`权限设置 · ${profile.name}`} className="ssh-grant-modal" backdropClose onClose={() => onGrantOpenChange(false)}>
      <div className="ssh-ui"><ConnectionPermissionsEditor key={`${profile.id}:${profile.grantRevision}:${profile.commandPolicy}`} snapshot={snapshot} profile={profile} /></div>
    </ModalFrame>}
    {unlinking && <ModalFrame title="确认解除关联" onClose={() => setUnlinking(null)}>
      <div className="ssh-ui">
        <p>服务器：<strong>{profile.name}</strong> · {profile.username}@{profile.host}:{profile.port}</p>
        <p>项目：<strong>{unlinking.name}</strong></p>
        <p className="ssh-warning">解除后：这个项目的 AI 立刻用不了这台服务器；还没执行的申请作废，已经在服务器上跑着的命令不会被撤回。之后可以重新勾选恢复关联。</p>
        <ActionFeedback {...action} />
        <div className="ssh-actions"><button type="button" onClick={() => setUnlinking(null)}>先不解除</button><button className="danger" type="button" disabled={action.busy} onClick={() => unlink(unlinking.scopeId)}>确认解除</button></div>
      </div>
    </ModalFrame>}
  </>
}

function ConnectionCard({ profile, snapshot, dirs, scopes, onEdit, onCopy }: {
  profile: SshProfile; snapshot: SshSnapshot; dirs: string[]; scopes: Map<string, SshScopeInfo | null>; onEdit: () => void; onCopy: () => void
}): JSX.Element {
  const action = useSshAction()
  const [deleting, setDeleting] = useState(false)
  const [testing, setTesting] = useState(false)
  const [linksOpen, setLinksOpen] = useState(false)
  const [grantOpen, setGrantOpen] = useState(false)
  const runtimes = snapshot.connections.filter((runtime) => runtime.connectionId === profile.id)
  const humanRuntimes = runtimes.filter((runtime) => !runtime.scopeId)
  const connected = humanRuntimes.find((runtime) => runtime.state === 'connected')
  const scopesWithGrant = snapshot.config.scopes.filter((scope) => scope.connectionIds.includes(profile.id))
  const terminals = snapshot.terminals.filter((terminal) => terminal.connectionId === profile.id)
  const pending = snapshot.requests.filter((request) => request.connectionId === profile.id && request.state === 'pending_approval')
  const active = snapshot.requests.filter((request) => request.connectionId === profile.id && ['ready', 'executing'].includes(request.state))
  const scopeName = (runtime: SshConnectionInfo): string => runtime.scopeId
    ? `项目 ${dirBase(scopesWithGrant.find((scope) => scope.scopeId === runtime.scopeId)?.label ?? runtime.scopeId)}`
    : '本机手动'
  // 只跟踪本次手动「测试连接」或「打开终端」发起的连接，转成 connected/failed 时在右上角提示，并在需要时自动开终端。
  const watching = useRef<Set<string>>(new Set())
  const wantTerminal = useRef(false)
  const seenState = useRef<Map<string, string>>(new Map())
  const openTerminal = (runtimeId: string): void => {
    void action.run(async () => {
      const terminal = await sshApi().terminalOpen(runtimeId)
      await refreshSsh()
      setSshUi({ terminalId: terminal.id })
    })
  }
  const humanSig = humanRuntimes.map((runtime) => `${runtime.id}:${runtime.state}`).join('|')
  useEffect(() => {
    for (const runtime of humanRuntimes) {
      const previous = seenState.current.get(runtime.id)
      seenState.current.set(runtime.id, runtime.state)
      if (!watching.current.has(runtime.id) || previous === runtime.state) continue
      if (runtime.state === 'connected') {
        pushSshToast('success', `${profile.name} 连接成功`)
        watching.current.delete(runtime.id); setTesting(false)
        if (wantTerminal.current) { wantTerminal.current = false; openTerminal(runtime.id) }
      }
      else if (runtime.state === 'failed') { pushSshToast('error', `${profile.name} 连接失败：${runtime.error?.message ?? '连不上，请检查地址、端口和登录方式'}`); watching.current.delete(runtime.id); setTesting(false); wantTerminal.current = false }
      else if (runtime.state === 'disconnected') { watching.current.delete(runtime.id); setTesting(false); wantTerminal.current = false }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [humanSig, profile.name])
  const linkedNames = scopesWithGrant.map((scope) => dirBase(scope.label)).filter(Boolean)
  const status = sshCardStatus(runtimes)
  return <article className="unit-card ssh-connection-card">
    <div className="ssh-card-head">
      <span className="ssh-icon-box"><SshIcon name="server" size={16} /></span>
      <div className="ssh-card-title">
        <b title={profile.name}>{profile.name}</b>
        <span className="ssh-card-sub" title={`${profile.username}@${profile.host}:${profile.port}`}>{profile.username}@{profile.host}:{profile.port}</span>
      </div>
      <span className="spacer" />
      <span className={`tag ssh-state-tag ssh-state-${status.tone}`}>{status.text}</span>
    </div>
    <div className="ssh-card-body">
      <table className="kv ssh-kv"><tbody>
        <tr><th>主机</th><td className="ssh-mono">{profile.username}@{profile.host}:{profile.port}</td></tr>
        <tr><th>认证</th><td>{authKindLabel(profile.auth)}{profile.environment ? ` · ${profile.environment}` : ''}</td></tr>
        <tr><th>关联项目</th><td>
          <button type="button" className="ssh-link-cell" onClick={() => setLinksOpen(true)} title="查看或修改允许使用这台服务器的项目" aria-label={`关联项目：${linkedNames.length ? linkedNames.join('、') : '未关联'}，点击设置`}>
            {linkedNames.length
              ? <>{linkedNames.slice(0, 2).map((name, index) => <span className="chip ssh-chip" key={`${name}-${index}`} title={name}>{name}</span>)}{linkedNames.length > 2 && <span className="chip ssh-chip">等 {linkedNames.length} 个</span>}</>
              : <span className="ssh-muted">未关联</span>}
          </button>
        </td></tr>
      </tbody></table>
      {(pending.length > 0 || active.length > 0) && <p className="ssh-pending-line">
        {pending.length > 0 && <span className="tag ssh-state-tag ssh-state-warn">待批准 {pending.length} 条</span>}
        {active.length > 0 && <span className="tag ssh-state-tag ssh-state-warn">正在执行 {active.length} 条</span>}
      </p>}
      {runtimes.map((runtime) => <RuntimeRow key={runtime.id} runtime={runtime} snapshot={snapshot} scopeName={scopeName(runtime)} />)}
    </div>
    <div className="ssh-card-foot">
      <button type="button" className="ssh-foot-btn ssh-foot-btn-soft" disabled={action.busy || testing} onClick={() => {
        setTesting(true)
        void action.run(async () => {
          try {
            const info = await sshApi().connect({ connectionId: profile.id })
            if (info.state === 'connected') { pushSshToast('success', `${profile.name} 连接成功`); setTesting(false) }
            else if (info.state === 'failed') { pushSshToast('error', `${profile.name} 连接失败：${info.error?.message ?? '连不上，请检查地址、端口和登录方式'}`); setTesting(false) }
            else {
              seenState.current.set(info.id, info.state)
              watching.current.add(info.id)
              // 停在等密码/等指纹这一步时转圈没有意义：先停表让用户去补认证，最终结果仍由右上角提示
              if (info.state !== 'connecting') setTesting(false)
            }
            await refreshSsh()
          } catch (cause: unknown) { setTesting(false); throw cause }
        })
      }}>{testing ? <><span className="ssh-spinner" aria-hidden="true" />连接中…</> : <><SshIcon name="play" size={12} />测试连接</>}</button>
      <button type="button" className="ssh-foot-btn" disabled={action.busy} onClick={() => {
        if (connected) { openTerminal(connected.id); return }
        // 还没连上：先补一次连接，等它连上后由上面的跟踪逻辑自动开终端（要密码/指纹时先在卡片里补齐）。
        wantTerminal.current = true
        void action.run(async () => {
          const info = await sshApi().connect({ connectionId: profile.id })
          if (info.state === 'connected') { wantTerminal.current = false; pushSshToast('success', `${profile.name} 连接成功`); openTerminal(info.id) }
          else if (info.state === 'failed') { wantTerminal.current = false; pushSshToast('error', `${profile.name} 连接失败：${info.error?.message ?? '连不上，请检查地址、端口和登录方式'}`) }
          else { seenState.current.set(info.id, info.state); watching.current.add(info.id); pushSshToast('info', '请先在卡片里完成登录或确认服务器指纹，连上后会自动打开终端。') }
          await refreshSsh()
        })
      }}><SshIcon name="terminal" size={12} />打开终端</button>
      <span className="spacer" />
      <button type="button" className="ssh-icon-btn" title="关联项目" aria-label="关联项目" onClick={() => setLinksOpen(true)}><SshIcon name="link" /></button>
      <button type="button" className="ssh-icon-btn" title="权限设置" aria-label="权限设置" onClick={() => setGrantOpen(true)}><SshIcon name="shield" /></button>
      <button type="button" className="ssh-icon-btn" title="编辑" aria-label="编辑" onClick={onEdit}><SshIcon name="edit" /></button>
      <button type="button" className="ssh-icon-btn" title="复制" aria-label="复制" onClick={onCopy}><SshIcon name="copy" /></button>
      <button type="button" className="ssh-icon-btn ssh-icon-danger" title="删除" aria-label="删除" onClick={() => setDeleting(true)}><SshIcon name="trash" /></button>
    </div>
    <ActionFeedback {...action} />
    <ProjectLinksDialogs profile={profile} snapshot={snapshot} dirs={dirs} scopes={scopes} linksOpen={linksOpen} onLinksOpenChange={setLinksOpen} grantOpen={grantOpen} onGrantOpenChange={setGrantOpen} />
    {deleting && <ModalFrame title="确认删除这条连接" onClose={() => setDeleting(false)}><div className="ssh-ui">
      <p>{sshTarget(profile)}</p>
      <p className="ssh-warning">删掉之后：所有项目对它的访问授权会一起撤销，还没执行的申请作废，正在用的连接断开。已经发到服务器上执行的命令收不回来。</p>
      <p>关联项目 {scopesWithGrant.length} 个；未断开的连接 {snapshot.connections.filter((runtime) => runtime.connectionId === profile.id && !['failed', 'disconnected'].includes(runtime.state)).length} 个；终端 {terminals.length} 个；等你批准的申请 {pending.length} 条；正在执行 {active.length} 条。</p>
      <ul>{scopesWithGrant.map((scope) => <li key={scope.scopeId}>{scope.label}</li>)}</ul>
      <ActionFeedback {...action} /><div className="ssh-actions"><button type="button" onClick={() => setDeleting(false)}>留着</button><button type="button" disabled={action.busy} onClick={() => { void action.run(async () => {
        await saveSshAction({ type: 'deleteConnection', connectionId: profile.id }, snapshot.config.revision)
        setDeleting(false)
      }) }}>确认删除</button></div>
    </div></ModalFrame>}
  </article>
}

/**
 * 项目授权表：数据全部从 snapshot.config.scopes 推导，不新增后端字段。
 * 主机列过滤掉指向已删除连接的幽灵 id；默认权限点开的是既有 ConnectionPermissionsEditor。
 */
function SshGrantsTable({ snapshot, onOpenGrant }: { snapshot: SshSnapshot; onOpenGrant: (profile: SshProfile) => void }): JSX.Element {
  const connections = snapshot.config.connections
  const rows = snapshot.config.scopes.map((scope) => {
    const hosts = scope.connectionIds
      .map((id) => connections.find((item) => item.id === id))
      .filter((item): item is SshProfile => !!item)
    const defaultProfile = hosts.find((item) => item.id === scope.defaultConnectionId)
    const policy = defaultProfile ? (defaultProfile.commandPolicy === 'allow' ? '免审批（高风险）' : '需人工批准') : '未指定'
    const tone = !defaultProfile ? 'idle' : defaultProfile.commandPolicy === 'allow' ? 'err' : 'warn'
    // 没有默认连接时仍可点开权限设置：退到该 scope 第一台允许访问的主机，但不改变「未指定」文案
    const grantTarget = defaultProfile ?? hosts[0]
    return { key: scope.scopeId, project: dirBase(scope.label) || scope.label, fullPath: scope.label, hosts, grantTarget, policy, tone }
  })
  return <section className="unit-card ssh-grants-card">
    <div className="ssh-card-head ssh-grants-head">
      <span className="ssh-icon-box"><SshIcon name="shield" size={16} /></span>
      <div className="ssh-card-title">
        <h3>项目授权</h3>
        <span className="ssh-card-sub">哪个项目的 AI 可以用哪台服务器；非只读或受限操作申请人工批准</span>
      </div>
    </div>
    {!rows.length
      ? <div className="empty ssh-grants-empty">还没有项目授权记录。先到「工作目录」页添加项目，再回到这里关联服务器。</div>
      : <div className="ssh-grants-body">
          <table className="ssh-grant-table">
            <thead><tr><th>项目</th><th>允许访问的主机</th><th>默认权限</th><th aria-label="操作" /></tr></thead>
            <tbody>
              {rows.map((row) => <tr key={row.key}>
                <td className="ssh-grant-project" title={row.fullPath}>{row.project}</td>
                <td>
                  {row.hosts.length
                    ? <span className="ssh-host-tags">{row.hosts.map((host) => <span className="tag ssh-state-tag ssh-host-tag" key={host.id} title={`${host.username}@${host.host}:${host.port}`}>{host.name}</span>)}</span>
                    : <span className="ssh-muted">未关联</span>}
                </td>
                <td>
                  <button type="button" className="ssh-grant-policy" disabled={!row.grantTarget} onClick={() => row.grantTarget && onOpenGrant(row.grantTarget)} title={row.grantTarget ? `打开 ${row.grantTarget.name} 的权限设置` : '没有可设置的连接'}>
                    <span className={`tag ssh-state-tag ssh-state-${row.tone}`}>{row.policy}</span>
                  </button>
                </td>
                <td className="ssh-grant-actions">
                  <button type="button" className="ssh-icon-btn" disabled={!row.grantTarget} title="权限设置" aria-label={`打开 ${row.grantTarget?.name ?? ''} 的权限设置`} onClick={() => row.grantTarget && onOpenGrant(row.grantTarget)}><SshIcon name="key" /></button>
                </td>
              </tr>)}
              <tr className="ssh-grant-unassigned">
                <td className="ssh-grant-project">未分配项目</td>
                <td><span className="ssh-muted">—</span></td>
                <td><span className="tag ssh-state-tag ssh-state-warn">需人工批准</span></td>
                <td />
              </tr>
            </tbody>
          </table>
        </div>}
  </section>
}

/** 连接管理与人工终端入口：三列服务器卡 + 底部项目授权表；「项目的 AI 能不能用」在卡片的项目弹窗与授权表里。 */
export function SshConnections({ snapshot, dirs, scopes }: { snapshot: SshSnapshot; dirs: string[]; scopes: Map<string, SshScopeInfo | null> }): JSX.Element {
  const { ui } = useSshStore()
  const [editing, setEditing] = useState<{ id?: string; copy?: boolean }>()
  const [editorRevision, setEditorRevision] = useState(0)
  const [grantProfile, setGrantProfile] = useState<SshProfile | null>(null)
  const target = snapshot.config.connections.find((item) => item.id === editing?.id)
  function openEditor(id?: string, copy?: boolean): void {
    setEditorRevision(snapshot.config.revision)
    setEditing(id ? { id, copy } : {})
  }
  // 页面标题栏上那个「新建连接」：按钮在 AppShell 里，编辑器还是这里开
  useEffect(() => {
    if (!ui.newConnection) return
    setSshUi({ newConnection: false })
    openEditor()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ui.newConnection])
  // 新建入口只在整页的标题栏上：状态栏弹窗里不放，连接都在整页里建
  return <>
    {!snapshot.config.connections.length && <div className="empty ssh-connections-empty">还没有连接。新建一条只是记下来，不会去连服务器，也不会让 AI 能用。</div>}
    <div className="ssh-connections">{snapshot.config.connections.map((item) => <ConnectionCard key={item.id} profile={item} snapshot={snapshot} dirs={dirs} scopes={scopes} onEdit={() => openEditor(item.id)} onCopy={() => openEditor(item.id, true)} />)}</div>
    <SshGrantsTable snapshot={snapshot} onOpenGrant={setGrantProfile} />
    {editing && (!editing.id || target) && <SshConnectionEditor key={`${editing.id ?? 'new'}:${!!editing.copy}:${editorRevision}`} profile={editing.copy ? undefined : target} duplicate={editing.copy ? target : undefined} revision={editorRevision} onClose={() => setEditing(undefined)} />}
    {grantProfile && <ModalFrame title={`权限设置 · ${grantProfile.name}`} className="ssh-grant-modal" backdropClose onClose={() => setGrantProfile(null)}>
      <div className="ssh-ui"><ConnectionPermissionsEditor key={`${grantProfile.id}:${grantProfile.grantRevision}:${grantProfile.commandPolicy}`} snapshot={snapshot} profile={grantProfile} /></div>
    </ModalFrame>}
  </>
}
