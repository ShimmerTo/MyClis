import type { CliConfig, CliStatus } from '@shared/types'
import { profileLabels } from '@shared/profile'

interface Props {
  profiles: CliConfig[]
  clis: CliStatus[]
  selectedIds: string[]
  /** true = 多选；false = 单选 */
  multiple?: boolean
  /** 单选时再点一次可取消 */
  allowEmpty?: boolean
  /** 左侧用真复选框（整块变成 label，点哪都只切一次）；不传则沿用原来的 ✓ 方块 */
  checkbox?: boolean
  /** list = 单列列表（CLI 名 / 模型 / 权限分行）；默认网格卡片 */
  layout?: 'grid' | 'list'
  /** 整体锁定（如团队模式）：所有行不可点 */
  disabled?: boolean
  onChange: (ids: string[]) => void
}

/** CLI 档案选择网格/列表：启动页主 CLI 栏与「添加 CLI」弹窗共用 */
export function ProfileChoiceGrid(props: Props): JSX.Element {
  if (props.profiles.length === 0) {
    return <div className="empty">暂无已配置 CLI，请先到设置页添加。</div>
  }
  const list = props.layout === 'list'
  return (
    <div className={`profile-choice-grid ${list ? 'list' : ''}`}>
      {props.profiles.map((profile) => {
        const status = props.clis.find((cli) => cli.id === profile.cli)
        const available = !!status?.installed
        const selected = props.selectedIds.includes(profile.id)
        const { cliLabel, permissionLabel, label } = profileLabels(profile, props.clis)
        const dangerous = !!status?.permissionOptions.find((opt) => opt.id === profile.permissionMode)?.dangerous
        // 没装上的不能新勾选；已经选中的留着，好让人把它取消掉
        const disabled = props.disabled || (!available && !selected)
        const className = `profile-choice ${selected ? 'on' : ''} ${available ? '' : 'missing'}`
        const toggle = (): void => {
          if (props.multiple) {
            props.onChange(
              selected
                ? props.selectedIds.filter((id) => id !== profile.id)
                : [...props.selectedIds, profile.id]
            )
          } else if (selected && props.allowEmpty) {
            props.onChange([])
          } else {
            props.onChange([profile.id])
          }
        }
        const body = (
          <span>
            <b>{label}</b>
            <small>
              {profile.model || '默认模型'} · {permissionLabel}
              {!available ? ' · 未检测到' : ''}
            </small>
          </span>
        )
        // 复选框形态必须是 label 包 input：input 嵌在 button 里会一次点击触发两回，等于没切
        if (props.checkbox) {
          return (
            <label key={profile.id} className={className}>
              <input type="checkbox" checked={selected} disabled={disabled} onChange={toggle} />
              {body}
            </label>
          )
        }
        if (list) {
          return (
            <button
              key={profile.id}
              type="button"
              className={`${className} list`}
              disabled={disabled}
              aria-pressed={selected}
              onClick={toggle}
              title={label}
            >
              <span className={`choice-dot ${selected ? 'on' : ''}`} aria-hidden="true">
                {selected ? '✓' : ''}
              </span>
              <span className="choice-line">
                <b className="choice-name">{profile.alias?.trim() || cliLabel}</b>
                <span className="choice-meta">
                  <span className="choice-tag">{profile.model || '默认模型'}</span>
                  <span className={`choice-tag perm ${dangerous ? 'danger' : ''}`}>{permissionLabel}</span>
                  {!available && <span className="choice-tag missing">未检测到</span>}
                </span>
              </span>
            </button>
          )
        }
        return (
          <button
            key={profile.id}
            type="button"
            className={className}
            disabled={disabled}
            aria-pressed={selected}
            onClick={toggle}
          >
            <span className={`choice-check ${selected ? 'on' : ''}`}>{selected ? '✓' : ''}</span>
            {body}
          </button>
        )
      })}
    </div>
  )
}
