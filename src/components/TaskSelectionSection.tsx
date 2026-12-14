import { useState } from 'react'
import type { CliConfig, CliStatus } from '@shared/types'
import { profileLabels } from '@shared/profile'
import { ProfilePickerModal } from './ProfilePickerModal'
import { SelectCombo } from './SelectCombo'

/** 启动页「高级」浮层里的子 CLI 任务选择：方案校验 / 代码编写 / 代码检查等 */
export function TaskSelectionSection(props: {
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
        <button type="button" className="add" onClick={() => setPicking(true)}>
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
                    <SelectCombo
                      className={`row-permission-select ${currentPermission?.dangerous ? 'danger-select' : ''}`}
                      value={profile.permissionMode}
                      title={
                        currentPermission?.description
                          ? `运行权限：${currentPermission.label} · ${currentPermission.description}`
                          : `运行权限：${currentPermission?.label ?? profile.permissionMode}`
                      }
                      onChange={(val) => props.onPermissionChange?.(profile.id, val)}
                      options={permissionOptions.map((opt) => ({
                        value: opt.id,
                        label: `${opt.label}${opt.dangerous ? '（高危）' : ''}`
                      }))}
                    />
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
