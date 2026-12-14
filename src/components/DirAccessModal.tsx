import { useEffect, useState } from 'react'
import { ModalFrame } from './approval'
import { useSshAction, useSshScope, useSshStore, saveSshAction } from '../ssh/store'
import { useDatabase, useDatabaseAction, saveDatabase } from '../database/store'
import { kindLabels } from '../database/ConnectionEditor'
import DbKindIcon from '../database/DbKindIcon'
import { dirBase } from '../notes'

/** 目录关联 SSH 弹窗：针对特定工作目录快速勾选允许访问的 SSH 服务器连接 */
export function DirSshModal(props: {
  workDir: string
  onClose: () => void
  onNavigateToSsh?: () => void
}): JSX.Element {
  const { snapshot, loadError } = useSshStore()
  const { scope, error: scopeError } = useSshScope(props.workDir)
  const action = useSshAction()

  const access = snapshot?.config.scopes.find((item) => item.scopeId === scope?.scopeId)
  const currentConnectionIds = access?.connectionIds ?? []
  const connections = snapshot?.config.connections ?? []

  const toggleConnection = (connectionId: string, enabled: boolean): void => {
    if (!scope || !snapshot) return
    void action.run(async () => {
      await saveSshAction(
        {
          type: 'setAccess',
          scopeId: scope.scopeId,
          scopeLabel: scope.label,
          connectionId,
          enabled
        },
        snapshot.config.revision
      )
    }, enabled ? '已关联该服务器' : '已取消关联该服务器')
  }

  return (
    <ModalFrame
      title={`关联 SSH · ${dirBase(props.workDir)}`}
      className="dir-access-modal oc-dir-access"
      backdropClose
      onClose={props.onClose}
    >
      <div className="dir-access-dialog">
        <p className="dir-access-hint oc-wd-hint">
          勾选允许在此项目目录下使用的 SSH 服务器。AI 执行任务时仅可访问已关联的服务器。
        </p>
        {(loadError || scopeError || action.error) && (
          <p className="error" role="alert">
            {loadError || scopeError || action.error}
          </p>
        )}
        {connections.length === 0 ? (
          <div className="dir-access-empty">
            <p>当前尚未配置任何 SSH 服务器连接。</p>
            {props.onNavigateToSsh && (
              <button
                type="button"
                className="primary"
                onClick={() => {
                  props.onClose()
                  props.onNavigateToSsh?.()
                }}
              >
                前往 SSH 页面新建连接
              </button>
            )}
          </div>
        ) : (
          <div className="dir-access-list" role="group" aria-label="SSH 连接列表">
            {connections.map((conn) => {
              const checked = currentConnectionIds.includes(conn.id)
              return (
                <label key={conn.id} className={`dir-access-item${checked ? ' checked' : ''}`}>
                  <input
                    type="checkbox"
                    disabled={action.busy || !scope}
                    checked={checked}
                    onChange={(e) => toggleConnection(conn.id, e.target.checked)}
                  />
                  <div className="dir-access-info">
                    <div className="dir-access-name">
                      <strong>{conn.name}</strong>
                      <span className="dir-access-target">
                        {conn.username}@{conn.host}:{conn.port}
                      </span>
                    </div>
                    <div className="dir-access-meta">
                      <span className="hint">
                        {conn.commandPolicy === 'allow' ? '免审批' : '每条询问'}
                        {conn.templates.length > 0 ? ` · 只读模板 (${conn.templates.length})` : ''}
                      </span>
                    </div>
                  </div>
                </label>
              )
            })}
          </div>
        )}
        <div className="dir-access-footer">
          <span className="hint">已关联 {currentConnectionIds.length} / {connections.length} 台服务器</span>
          <span className="spacer" />
          <button type="button" onClick={props.onClose}>
            完成
          </button>
        </div>
      </div>
    </ModalFrame>
  )
}

/** 目录关联 Database 弹窗：针对特定工作目录快速勾选允许查询的数据库连接 */
export function DirDbModal(props: {
  workDir: string
  onClose: () => void
  onNavigateToDb?: () => void
}): JSX.Element {
  const { snapshot, error: dbError } = useDatabase()
  const action = useDatabaseAction()
  const [scope, setScope] = useState<{ scopeId: string; label: string } | null>(null)
  const [scopeError, setScopeError] = useState('')

  useEffect(() => {
    let alive = true
    void window.clichilds
      .databaseResolveScope(props.workDir)
      .then((res) => {
        if (alive) {
          setScope(res)
          setScopeError('')
        }
      })
      .catch(() => {
        if (alive) {
          setScope(null)
          setScopeError('无法解析该工作目录的数据库权限范围')
        }
      })
    return () => {
      alive = false
    }
  }, [props.workDir])

  const access = snapshot?.config.scopes.find((item) => item.scopeId === scope?.scopeId)
  const currentConnectionIds = access?.connectionIds ?? []
  const connections = snapshot?.config.connections ?? []

  const toggleConnection = (connectionId: string, enabled: boolean): void => {
    if (!scope || !snapshot) return
    void action.run(async () => {
      await saveDatabase(
        {
          type: 'setAccess',
          connectionId,
          scopeId: scope.scopeId,
          scopeLabel: scope.label,
          enabled
        },
        snapshot.config.revision
      )
    })
  }

  return (
    <ModalFrame
      title={`关联 Database · ${dirBase(props.workDir)}`}
      className="dir-access-modal oc-dir-access"
      backdropClose
      onClose={props.onClose}
    >
      <div className="dir-access-dialog">
        <p className="dir-access-hint oc-wd-hint">
          勾选允许在此项目目录下使用的数据库连接。AI 执行任务时仅可查询已关联的数据库。
        </p>
        {(dbError || scopeError || action.error) && (
          <p className="error" role="alert">
            {dbError || scopeError || action.error}
          </p>
        )}
        {connections.length === 0 ? (
          <div className="dir-access-empty">
            <p>当前尚未配置任何数据库连接。</p>
            {props.onNavigateToDb && (
              <button
                type="button"
                className="primary"
                onClick={() => {
                  props.onClose()
                  props.onNavigateToDb?.()
                }}
              >
                前往 Database 页面新建连接
              </button>
            )}
          </div>
        ) : (
          <div className="dir-access-list" role="group" aria-label="Database 连接列表">
            {connections.map((conn) => {
              const checked = currentConnectionIds.includes(conn.id)
              return (
                <label key={conn.id} className={`dir-access-item${checked ? ' checked' : ''}`}>
                  <input
                    type="checkbox"
                    disabled={action.busy || !scope}
                    checked={checked}
                    onChange={(e) => toggleConnection(conn.id, e.target.checked)}
                  />
                  <div className="dir-access-info">
                    <div className="dir-access-name">
                      <DbKindIcon kind={conn.kind} />
                      <strong>{conn.name}</strong>
                      <span className="dir-access-target">
                        {kindLabels[conn.kind]} · {conn.kind === 'sqlite' ? conn.filename : `${conn.database} (${conn.host}:${conn.port})`}
                      </span>
                    </div>
                    <div className="dir-access-meta">
                      <span className="hint">
                        {conn.approvalTables.length > 0 ? `受限表: ${conn.approvalTables.join(', ')}` : 'SELECT 默认允许'}
                      </span>
                    </div>
                  </div>
                </label>
              )
            })}
          </div>
        )}
        <div className="dir-access-footer">
          <span className="hint">已关联 {currentConnectionIds.length} / {connections.length} 个数据库</span>
          <span className="spacer" />
          <button type="button" onClick={props.onClose}>
            完成
          </button>
        </div>
      </div>
    </ModalFrame>
  )
}
