import { useState } from 'react'
import type { SshProfile, SshReadResources, SshTemplateDefinition } from '../../packages/ssh/src/contracts'
import { pushSshToast, saveSshAction, useSshAction } from './store'
import { ActionFeedback } from './ui'

/** 命令分组在界面上的中文标题；分组代码来自模板 ID 前缀。 */
const groupTitles: Record<string, string> = {
  system: '系统与硬件', process: '进程', disk: '磁盘', network: '网络', fs: '文件和目录', service: 'systemd 服务', nginx: 'Nginx', docker: 'Docker 容器', git: 'Git 仓库'
}
function groupTitle(group: string): string {
  return groupTitles[group] ?? group
}
function validate(resources: SshReadResources, catalog: SshTemplateDefinition[]): string {
  if (resources.templates.some((template) => !catalog.some((item) => item.id === template.id && item.version === template.version))) return '有命令已经下线或换了版本，请先去掉旧的那几项，再重新勾选。'
  return ''
}

/** 只读权限编辑器：绑定到这台服务器，对所有关联项目统一生效。界面只暴露中文命令名，模板 ID 与版本由代码维护。 */
export function SshResourcesEditor({ profile, catalog, revision, disabled }: {
  profile: SshProfile; catalog: SshTemplateDefinition[]; revision: number; disabled: boolean
}): JSX.Element {
  const [draft, setDraft] = useState<SshReadResources>(() => ({ templates: profile.templates }))
  const [baseRevision, setBaseRevision] = useState(revision)
  const [baseGrantRevision, setBaseGrantRevision] = useState(profile.grantRevision)
  const [validation, setValidation] = useState('')
  const action = useSshAction()
  const groups = [...new Set(catalog.map((template) => template.group))]
  const stale = baseGrantRevision !== profile.grantRevision
  function patch(value: Partial<SshReadResources>): void { setDraft((current) => ({ ...current, ...value })) }
  function choose(template: SshTemplateDefinition, checked: boolean): void {
    patch({ templates: [...draft.templates.filter((item) => item.id !== template.id), ...(checked ? [{ id: template.id, version: template.version }] : [])] })
  }
  function save(): void {
    const resources: SshReadResources = { templates: draft.templates }
    const error = validate(resources, catalog)
    setValidation(error)
    if (error) return
    void action.run(async () => {
      await saveSshAction({ type: 'setConnectionResources', connectionId: profile.id, resources }, baseRevision)
    }).then((ok) => { if (ok) pushSshToast('success', '只读权限已保存') })
  }
  function reload(): void {
    setDraft({ templates: profile.templates })
    setBaseRevision(revision); setBaseGrantRevision(profile.grantRevision); setValidation('')
  }
  return <div className="ssh-resources">
    <h4>默认只读权限</h4>
    {stale && <p className="ssh-warning">这台服务器的权限在别处已经被改过了，手上的草稿不能直接盖掉新版本。请先点「取消」丢掉草稿再核对一遍。</p>}
    <fieldset disabled={disabled || action.busy || stale}>
      {!catalog.length && <p>服务还没给出可勾选的命令列表；这种情况下只能保存成「一条都不给」。</p>}
      {groups.map((group) => <div className="ssh-template-group" key={group}><h5>{groupTitle(group)}</h5><div className="ssh-actions">
        <button type="button" onClick={() => patch({ templates: [...draft.templates.filter((item) => !catalog.some((template) => template.group === group && template.id === item.id)), ...catalog.filter((template) => template.group === group).map(({ id, version }) => ({ id, version }))] })}>这一组全选</button>
        <button type="button" onClick={() => patch({ templates: draft.templates.filter((item) => !catalog.some((template) => template.group === group && template.id === item.id)) })}>这一组全不选</button>
      </div>{catalog.filter((template) => template.group === group).map((template) => <label className="ssh-template-choice" key={`${template.id}:${template.version}`}>
        <input type="checkbox" checked={draft.templates.some((item) => item.id === template.id && item.version === template.version)} onChange={(event) => choose(template, event.target.checked)} />
        <span><strong>{template.label}</strong><small>{template.description}</small></span>
      </label>)}</div>)}
      {draft.templates.filter((item) => !catalog.some((template) => template.id === item.id && template.version === item.version)).map((item) => <p key={`${item.id}:${item.version}`} className="ssh-warning">之前授权的「{catalog.find((template) => template.id === item.id)?.label ?? item.id}」（{item.id} 第 {item.version} 版）已经不能用了 <button type="button" onClick={() => patch({ templates: draft.templates.filter((template) => template !== item) })}>去掉这条</button></p>)}
    </fieldset>
    {validation && <p className="ssh-error" role="alert">{validation}</p>}<ActionFeedback {...action} />
    <div className="ssh-actions"><button type="button" disabled={action.busy} onClick={reload}>取消</button><button className="primary" type="button" disabled={disabled || stale || action.busy} onClick={save}>保存</button></div>
  </div>
}
