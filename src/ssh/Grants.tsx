import { useState } from 'react'
import type { SshProfile, SshSnapshot } from '../../packages/ssh/src/contracts'
import { ModalFrame } from '../components/approval'
import { saveSshAction, useSshAction } from './store'
import { SshResourcesEditor } from './Resources'
import { ActionFeedback, sshTarget } from './ui'

/** 一台服务器的连接级权限：非默认命令怎么处理 + 只读清单，对所有关联项目统一生效。 */
export function ConnectionPermissionsEditor({ snapshot, profile }: { snapshot: SshSnapshot; profile: SshProfile }): JSX.Element {
  const action = useSshAction()
  const [risk, setRisk] = useState<{ revision: number }>()
  const [accepted, setAccepted] = useState(false)
  const loadBlocked = !!snapshot.error
  return <div className="ssh-grant">
    <h4>{sshTarget(profile)}</h4>
    <div className="ssh-policy">
      <h4>非默认命令怎么处理</h4>
      {profile.commandPolicy === 'allow' ? <><p className="ssh-warning">「不再询问」对所有关联这台服务器的项目都有效，重启也还在。改回询问不会打断已经发出去的命令。</p><button type="button" disabled={action.busy} onClick={() => { void action.run(async () => { await saveSshAction({ type: 'setConnectionPolicy', connectionId: profile.id, policy: 'ask' }, snapshot.config.revision) }, '已改回每条都问。') }}>改回每条都问</button></> : <><p>默认每条都要你在弹出的卡片上点一次同意。</p><button type="button" disabled={action.busy || loadBlocked} onClick={() => { setAccepted(false); setRisk({ revision: snapshot.config.revision }) }}>设为不再询问（高风险）</button></>}
    </div>
    <SshResourcesEditor key={profile.grantRevision} profile={profile} catalog={snapshot.templates} revision={snapshot.config.revision} disabled={loadBlocked || action.busy} />
    <ActionFeedback {...action} />
    {risk && <ModalFrame title="确认设为不再询问" onClose={() => setRisk(undefined)}><div className="ssh-ui">
      <p>服务器：<strong>{sshTarget(profile)}</strong></p>
      <ul className="ssh-warning">
        <li>所有关联这台服务器的项目，其 AI 会话都能直接执行任意命令，不再逐条问你。</li>
        <li>包括删数据、改配置、下载并运行脚本这类危险命令。</li>
        <li>只读命令和资源清单不限制任意命令，执行范围由 SSH 登录账号权限决定。</li>
        <li>这个设置长期保存，重启应用还在。</li>
        <li>要输登录密码、要确认服务器指纹、SSH 总开关，这些照样要过；之前过期或作废的申请不会被顺手放行。</li>
      </ul>
      <label className="ssh-check"><input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />以上我都看过了，确认对这台服务器的所有项目不再询问</label>
      {snapshot.config.revision !== risk.revision && <p className="ssh-error">设置在你核对期间被别人改过了，请先关掉重新核对。</p>}
      <ActionFeedback {...action} /><div className="ssh-actions"><button type="button" onClick={() => setRisk(undefined)}>还是每条都问</button><button type="button" disabled={!accepted || action.busy || loadBlocked || snapshot.config.revision !== risk.revision} onClick={() => { void action.run(async () => {
        await saveSshAction({ type: 'setConnectionPolicy', connectionId: profile.id, policy: 'allow', confirmRisk: true }, risk.revision)
        setRisk(undefined)
      }, '已设为不再询问，随时可以改回每条都问。') }}>确认不再询问</button></div>
    </div></ModalFrame>}
  </div>
}
