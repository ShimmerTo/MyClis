import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AppConfig } from '@shared/types'
import { saveConfig } from '../store'
import { sameDir, sortWorkDirs } from '../notes'
import { toastFail } from './ToastHost'

/** 工作目录管理弹窗标题栏的文件夹图标：纯装饰，沿用 13-dirs 的文件夹语汇 */
function WdmFolderIcon(): JSX.Element {
  return (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.5 13.5h13a1 1 0 0 0 1-1V5.5a1 1 0 0 0-1-1h-6.2l-1.6-1.6A1 1 0 0 0 6 2.5H2.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1Z" />
    </svg>
  )
}

interface Props {
  cfg: AppConfig
  onClose: () => void
  /** 打开设置页的完整目录管理（分组、Git、SSH / DB 关联都在那里） */
  onOpenSettings?: () => void
}

/**
 * 启动页「项目目录 → 管理」弹窗：只看清单与增删，不承载分组/关联等重配置。
 * 改动立即写配置并广播，关闭后启动面板能直接看到新的目录。
 */
export function WorkDirManageModal({ cfg, onClose, onOpenSettings }: Props): JSX.Element {
  const panel = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState(false)
  /** 已点过一次「移除」的目录：弹层内就地二次确认，不另开 ConfirmDialog（会被弹层遮罩盖住） */
  const [pendingRemove, setPendingRemove] = useState<string | null>(null)

  useEffect(() => {
    const opener = document.activeElement
    panel.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      // 本弹窗可能套在带 Esc 监听的浮层里：两层都在 window 上监听 Escape，
      // 用捕获阶段先处理并阻断，否则一次 ESC 会把内外两层一起关掉。
      e.stopImmediatePropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, { capture: true })
    return () => {
      window.removeEventListener('keydown', onKey, { capture: true })
      if (opener instanceof HTMLElement) opener.focus()
    }
  }, [onClose])

  const dirs = sortWorkDirs(cfg.workDirs.filter((dir) => dir.trim()))
  /** 目录 → 所属分组名：同一个目录只会属于一个分组，按归一化路径比较 */
  const groupNameOf = (dir: string): string => {
    const group = cfg.workDirGroups.find((item) => item.dirs.some((member) => sameDir(member, dir)))
    return group?.name ?? ''
  }

  const persist = async (next: AppConfig): Promise<void> => {
    setBusy(true)
    try {
      await saveConfig(next)
    } catch (error: unknown) {
      toastFail(`保存工作目录失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusy(false)
    }
  }

  const addDir = async (): Promise<void> => {
    let picked = ''
    try {
      picked = (await window.clichilds.dirPick()) || ''
    } catch (error: unknown) {
      toastFail(`选择目录失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (!picked) return
    if (dirs.some((dir) => sameDir(dir, picked))) {
      toastFail('该工作目录已在列表中')
      return
    }
    await persist({ ...cfg, workDirs: [...cfg.workDirs, picked] })
  }

  const removeDir = async (dir: string): Promise<void> => {
    const kept = cfg.workDirs.filter((item) => !sameDir(item, dir))
    // 与设置页同一口径：分组里的成员、启动页已选项目都要跟着摘掉，否则保存时会校验不过
    const groups = cfg.workDirGroups.map((group) => ({
      ...group,
      dirs: group.dirs.filter((member) => !sameDir(member, dir))
    }))
    const launchDirs = cfg.launch.workDirs.filter((item) => kept.some((next) => sameDir(next, item)))
    setPendingRemove(null)
    await persist({
      ...cfg,
      workDirs: kept,
      workDirGroups: groups,
      launch: { ...cfg.launch, workDirs: launchDirs, workDir: launchDirs[0] ?? '' }
    })
  }

  const openDir = async (dir: string): Promise<void> => {
    try {
      await window.clichilds.dirOpen(dir)
    } catch (error: unknown) {
      toastFail(`打开目录失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return createPortal(
    <div
      className="picker-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose()
      }}
    >
      <div
        className="picker-panel"
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="工作目录管理"
        style={{ maxWidth: 640 }}
      >
        <div className="picker-head oc-wdm-head">
          <span className="oc-wdm-icon" aria-hidden="true"><WdmFolderIcon /></span>
          <div className="oc-wdm-head-main">
            <h2>工作目录管理</h2>
            <span className="hint oc-wdm-sub">清单里的目录才能在启动页被选中；移除不影响磁盘文件</span>
          </div>
          <span className="spacer" />
          <button type="button" onClick={onClose} aria-label="关闭目录管理">
            ✕
          </button>
        </div>

        <div className="oc-wdm-list">
          {dirs.length === 0 ? (
            <div className="empty oc-wdm-empty">还没有工作目录 —— 点下方「新增目录」挑一个。</div>
          ) : (
            dirs.map((dir) => {
              const group = groupNameOf(dir)
              const removing = pendingRemove === dir
              return (
                <div key={dir} className={`oc-wdm-row${removing ? ' is-removing' : ''}`}>
                  <div className="oc-wdm-row-main">
                    <div className="oc-wdm-row-path" title={dir}>{dir}</div>
                    {group && <div className="oc-wdm-row-group">分组：{group}</div>}
                  </div>
                  {removing ? (
                    <>
                      <span className="oc-wdm-remove-tip">删什么：该目录配置；后果：启动页不能再选；可逆：可重新添加，磁盘文件不受影响</span>
                      <button type="button" onClick={() => setPendingRemove(null)} disabled={busy}>
                        取消
                      </button>
                      <button
                        type="button"
                        className="primary"
                        style={{ background: 'var(--err)', borderColor: 'var(--err)' }}
                        onClick={() => void removeDir(dir)}
                        disabled={busy}
                      >
                        确认移除
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" className="secondary" onClick={() => void openDir(dir)} disabled={busy}>
                        打开
                      </button>
                      <button type="button" className="secondary" onClick={() => setPendingRemove(dir)} disabled={busy}>
                        移除
                      </button>
                    </>
                  )}
                </div>
              )
            })
          )}
        </div>

        {cfg.workDirGroups.length > 0 && (
          <div className="oc-wdm-groups">
            <span className="oc-wdm-groups-label">分组</span>
            {cfg.workDirGroups.map((item) => (
              <span className="oc-wdm-group-pill" key={item.id}>
                {item.name}<span className="oc-wdm-group-count">{item.dirs.length}</span>
              </span>
            ))}
          </div>
        )}
        <div className="oc-wdm-meta"><span className="hint">共 {dirs.length} 个目录 · 新增后立刻可在启动页勾选</span></div>
        <div className="oc-wd-callout">
          <span className="oc-wd-callout-icon" aria-hidden="true">i</span>
          <span>分组在设置页管理；从清单里移除目录需二次确认，磁盘上的文件不受影响。</span>
        </div>

        <div className="picker-foot oc-wdm-foot">
          <span className="hint">分组、Git 与 SSH / Database 关联在设置页管理</span>
          <span className="spacer" />
          {onOpenSettings && (
            <button type="button" className="secondary" onClick={onOpenSettings}>
              完整管理
            </button>
          )}
          <button type="button" onClick={onClose}>
            关闭
          </button>
          <button type="button" className="primary" onClick={() => void addDir()} disabled={busy}>
            {busy ? '保存中…' : '+ 新增目录'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
