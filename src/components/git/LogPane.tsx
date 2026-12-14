import { useEffect, useMemo, useRef, useState } from 'react'
import { DiffModeEnum, DiffView } from '@git-diff-view/react'
import { generateDiffFile, getLang } from '@git-diff-view/file'
import type {
  GitBranches,
  GitCommitDetail,
  GitCommitFile,
  GitDiffResult,
  GitLogEntry
} from '@shared/types'
import { toastFail, toastOk } from '../ToastHost'
import type { GitSession } from './useGitSession'
import { BranchPane } from './BranchPane'
import { BranchComparePane } from './BranchComparePane'
import { useSplitWidth } from './useSplitWidth'
import { buildGraph, CommitGraph } from './CommitGraph'
import { errorText, formatLogDate, relativeTime, STATUS_BADGE, STATUS_TITLE } from './gitUtils'
import {
  GIT_LOG_BRANCH_WIDTH_DEFAULT,
  GIT_LOG_BRANCH_WIDTH_KEY,
  GIT_LOG_BRANCH_WIDTH_MAX,
  GIT_LOG_BRANCH_WIDTH_MIN,
  GIT_LOG_COMMITS_WIDTH_DEFAULT,
  GIT_LOG_COMMITS_WIDTH_KEY,
  GIT_LOG_COMMITS_WIDTH_MAX,
  GIT_LOG_COMMITS_WIDTH_MIN,
  loadStoredWidth,
  saveStoredWidth
} from '../../gitLogLayoutState'

const PAGE_SIZE = 50
const NARROW_WIDTH = 760

/** 日志里的单文件 diff：与变更面板同一套渲染，数据来自提交的两份快照 */
function CommitFileDiffView({
  diff,
  split,
  dark,
  oldName
}: {
  diff: GitDiffResult
  split: boolean
  dark: boolean
  oldName: string
}): JSX.Element {
  const diffFile = useMemo(() => {
    if (diff.binary) return null
    const lang = getLang(diff.path)
    const generated = generateDiffFile(oldName, diff.oldText, diff.path, diff.newText, lang, lang)
    generated.initTheme(dark ? 'dark' : 'light')
    generated.init()
    generated.buildSplitDiffLines()
    generated.buildUnifiedDiffLines()
    return generated
  }, [diff, dark, oldName])

  if (diff.binary) {
    return <p className="hint git-log-diff-empty">二进制文件，不显示差异</p>
  }
  if (!diffFile) {
    return <p className="hint git-log-diff-empty">该文件没有可展示的改动</p>
  }
  return (
    <article className="output-preview chg-preview git-log-diff-view">
      {diff.truncated ? <p className="hint git-log-diff-empty">文件较大，仅展示前面部分</p> : null}
      <DiffView
        diffFile={diffFile}
        diffViewMode={split ? DiffModeEnum.Split : DiffModeEnum.Unified}
        diffViewTheme={dark ? 'dark' : 'light'}
        diffViewHighlight
        diffViewFontSize={12}
      />
    </article>
  )
}

/**
 * 日志页（参考 PhpStorm）：左侧分支树，点击分支只看该分支的提交；
 * 中间提交列表（信息 / 作者 / 时间 + 分支标签），右侧提交详情与单文件 diff。
 */
export function LogPane({ session, dark }: { session: GitSession; dark: boolean }): JSX.Element {
  const workDir = session.workDir
  const [query, setQuery] = useState('')
  const [author, setAuthor] = useState('')
  const [page, setPage] = useState(1)
  const [entries, setEntries] = useState<GitLogEntry[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState('')
  const [detail, setDetail] = useState<GitCommitDetail | null>(null)
  const [detailFile, setDetailFile] = useState('')
  const [fileDiff, setFileDiff] = useState<GitDiffResult | null>(null)
  const [diffError, setDiffError] = useState('')
  const [detailError, setDetailError] = useState('')
  const [tick, setTick] = useState(0)
  const [diffTick, setDiffTick] = useState(0)
  const [ref, setRef] = useState('')
  const [branches, setBranches] = useState<GitBranches | null>(null)
  const [branchLoading, setBranchLoading] = useState(false)
  const [branchError, setBranchError] = useState('')
  const [branchTick, setBranchTick] = useState(0)
  const [narrow, setNarrow] = useState(false)
  const [compareRight, setCompareRight] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const lowerRef = useRef<HTMLDivElement | null>(null)
  const sequence = useRef(0)
  const detailSequence = useRef(0)
  const diffSequence = useRef(0)

  // 分支栏 / 提交列表宽度：拖动只改内存，松手落盘；窄面板（上下布局）下不启用
  const branchSplit = useSplitWidth({
    initial: loadStoredWidth(
      GIT_LOG_BRANCH_WIDTH_KEY,
      GIT_LOG_BRANCH_WIDTH_DEFAULT,
      GIT_LOG_BRANCH_WIDTH_MIN,
      GIT_LOG_BRANCH_WIDTH_MAX
    ),
    min: GIT_LOG_BRANCH_WIDTH_MIN,
    max: GIT_LOG_BRANCH_WIDTH_MAX,
    // 右侧提交列表（≥220）与详情区（≥280）都要留得下
    reserve: 520,
    containerRef: bodyRef,
    onPersist: (width) => saveStoredWidth(GIT_LOG_BRANCH_WIDTH_KEY, width)
  })
  const commitsSplit = useSplitWidth({
    initial: loadStoredWidth(
      GIT_LOG_COMMITS_WIDTH_KEY,
      GIT_LOG_COMMITS_WIDTH_DEFAULT,
      GIT_LOG_COMMITS_WIDTH_MIN,
      GIT_LOG_COMMITS_WIDTH_MAX
    ),
    min: GIT_LOG_COMMITS_WIDTH_MIN,
    max: GIT_LOG_COMMITS_WIDTH_MAX,
    reserve: 280,
    containerRef: lowerRef,
    onPersist: (width) => saveStoredWidth(GIT_LOG_COMMITS_WIDTH_KEY, width)
  })

  // 换工作目录：筛选、页码与选中全部回到初始，避免拿旧目录的分支 / 搜索词去查新仓库
  useEffect(() => {
    setQuery('')
    setAuthor('')
    setPage(1)
    setSelected('')
    setDetail(null)
    setDetailFile('')
    setFileDiff(null)
    setDiffError('')
    setError('')
    setRef('')
    setCompareRight(null)
  }, [workDir])

  // 窄面板（抽屉 / 分栏）切成上下布局：分支树在上，提交列表与详情在下
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const observer = new ResizeObserver((items) => {
      const width = items[0]?.contentRect.width ?? 0
      setNarrow(width > 0 && width < NARROW_WIDTH)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!workDir) return
    let alive = true
    setBranchLoading(true)
    setBranchError('')
    window.clichilds
      .gitBranchList(workDir)
      .then((list) => {
        if (!alive) return
        setBranches(list)
        setRef((old) => {
          if (old && (list.local.some((item) => item.name === old) || list.remote.some((item) => item.name === old))) {
            return old
          }
          return list.current ?? ''
        })
      })
      .catch((e: unknown) => {
        if (alive) setBranchError(errorText(e))
      })
      .finally(() => {
        if (alive) setBranchLoading(false)
      })
    return () => {
      alive = false
    }
  }, [workDir, branchTick])

  // 搜索输入防抖 300ms；翻页 / 刷新 / 换分支立即查询
  useEffect(() => {
    // 进入 effect 立即自增：防抖窗口内的旧请求随即失效，不会短暂落回旧结果
    const current = ++sequence.current
    if (!workDir || !ref) {
      setEntries([])
      setHasMore(false)
      setError('')
      setLoading(false)
      return
    }
    const timer = window.setTimeout(() => {
      setLoading(true)
      setError('')
      window.clichilds
        .gitLog({
          workDir,
          scope: 'branch',
          branch: ref,
          query,
          author,
          page,
          pageSize: PAGE_SIZE
        })
        .then((result) => {
          if (current !== sequence.current) return
          setEntries(result.entries)
          setHasMore(result.hasMore)
          setSelected((old) =>
            result.entries.some((entry) => entry.hash === old) ? old : result.entries[0]?.hash ?? ''
          )
        })
        .catch((e: unknown) => {
          if (current !== sequence.current) return
          setEntries([])
          setHasMore(false)
          setSelected('')
          setError(errorText(e))
        })
        .finally(() => {
          if (current === sequence.current) setLoading(false)
        })
    }, 300)
    return () => window.clearTimeout(timer)
  }, [workDir, ref, query, author, page, session.logTick, tick])

  useEffect(() => {
    if (!selected || !workDir) {
      setDetail(null)
      setDetailFile('')
      setFileDiff(null)
      return
    }
    const current = ++detailSequence.current
    setDetail(null)
    setDetailError('')
    setDetailFile('')
    setFileDiff(null)
    window.clichilds
      .gitCommitDetail({ workDir, hash: selected })
      .then((info) => {
        if (current !== detailSequence.current) return
        setDetail(info)
        setDetailFile(info.files[0]?.path ?? '')
      })
      .catch((e: unknown) => {
        if (current === detailSequence.current) setDetailError(errorText(e))
      })
  }, [selected, workDir])

  useEffect(() => {
    if (!workDir || !detail || !detailFile) {
      setFileDiff(null)
      setDiffError('')
      return
    }
    const file = detail.files.find((item) => item.path === detailFile)
    const current = ++diffSequence.current
    setDiffError('')
    window.clichilds
      .gitCommitFileDiff({
        workDir,
        hash: detail.hash,
        path: detailFile,
        origPath: file?.origPath
      })
      .then((diff) => {
        if (current === diffSequence.current) setFileDiff(diff)
      })
      .catch((e: unknown) => {
        if (current !== diffSequence.current) return
        setFileDiff(null)
        setDiffError(errorText(e))
      })
  }, [workDir, detail, detailFile, diffTick])

  const copyHash = async (hash: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(hash)
      toastOk('已复制提交 hash')
    } catch {
      toastFail('复制失败')
    }
  }

  const jumpPage = (next: number): void => {
    setPage(next)
    setSelected('')
  }

  const pickRef = (name: string): void => {
    if (name === ref) return
    setRef(name)
    setPage(1)
    setSelected('')
    setDetail(null)
    setDetailFile('')
    setFileDiff(null)
  }

  const refreshBranches = (): void => {
    setBranchTick((value) => value + 1)
    setTick((value) => value + 1)
  }

  const remoteNames = useMemo(
    () => new Set(branches?.remote.map((item) => item.name) ?? []),
    [branches]
  )

  const graph = useMemo(() => buildGraph(entries), [entries])

  const renderRefs = (refs: string[]): JSX.Element[] =>
    refs
      .map((item) => item.replace(/^HEAD -> /, '').trim())
      .filter(Boolean)
      .slice(0, 2)
      .map((name) => {
        const isTag = name.startsWith('tag: ')
        const label = isTag ? name.slice(5) : name
        const kind = isTag ? 'tag' : remoteNames.has(name) ? 'remote' : 'local'
        return (
          <span key={name} className={`git-log-ref ${kind}`} title={name}>
            {label}
          </span>
        )
      })

  const activeFile: GitCommitFile | undefined = detail?.files.find((item) => item.path === detailFile)
  const extraBody = detail ? detail.body.split('\n').slice(1).join('\n').trim() : ''

  return (
    <div ref={rootRef} className={`git-log-pane${narrow ? ' narrow' : ''}`}>
      <div className="git-log-tools">
        <input
          className="git-log-search"
          value={query}
          placeholder="搜索提交信息或哈希"
          spellCheck={false}
          onChange={(e) => {
            setQuery(e.target.value)
            jumpPage(1)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              setQuery('')
              jumpPage(1)
            }
          }}
        />
        <input
          className="git-log-search narrow"
          value={author}
          placeholder="作者"
          spellCheck={false}
          onChange={(e) => {
            setAuthor(e.target.value)
            jumpPage(1)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              setAuthor('')
              jumpPage(1)
            }
          }}
        />
        <button
          type="button"
          className="git-log-icon"
          title="刷新日志"
          onClick={() => setTick((value) => value + 1)}
        >
          ⟳
        </button>
        <span className="spacer" />
        <button
          type="button"
          className="git-log-icon"
          title={session.split ? '当前：并排，点击切换为统一视图' : '当前：统一，点击切换为并排视图'}
          onClick={() => session.setSplit(!session.split)}
        >
          {session.split ? '并排' : '统一'}
        </button>
      </div>

      <div className="git-log-body" ref={bodyRef}>
        <div
          className="git-log-branch-col"
          style={
            narrow
              ? undefined
              : { flex: `0 0 ${branchSplit.width}px`, width: `${branchSplit.width}px` }
          }
        >
          <BranchPane
            workDir={workDir}
            branches={branches}
            loading={branchLoading}
            error={branchError}
            selected={ref}
            onSelect={pickRef}
            onRefresh={refreshBranches}
            onRenamed={(from, to) => {
              setRef((old) => (old === from ? to : old))
            }}
            onSwitched={(name) => {
              setRef(name)
              setPage(1)
              setSelected('')
              setDetail(null)
              setDetailFile('')
              setFileDiff(null)
              refreshBranches()
            }}
            onCompare={(name) => setCompareRight(name)}
          />
        </div>
        {!narrow ? (
          <div
            className="chg-tree-resizer git-log-resizer"
            onPointerDown={branchSplit.startResize}
            title="拖动调整分支栏宽度"
          />
        ) : null}

        <div className="git-log-lower" ref={lowerRef}>
          <div
            className="git-log-commits"
            style={
              narrow
                ? undefined
                : { flex: `0 0 ${commitsSplit.width}px`, width: `${commitsSplit.width}px` }
            }
          >
            <div className="git-log-list">
              {error ? (
                <p className="hint git-log-empty">读取失败：{error}</p>
              ) : !ref ? (
                <p className="hint git-log-empty">选择左侧分支查看提交</p>
              ) : loading && entries.length === 0 ? (
                <p className="hint git-log-empty">读取中…</p>
              ) : entries.length === 0 ? (
                <p className="hint git-log-empty">没有匹配的提交</p>
              ) : (
                entries.map((entry, index) => (
                  <button
                    key={entry.hash}
                    type="button"
                    className={`git-log-row${entry.hash === selected ? ' on' : ''}`}
                    title={`${entry.hash}\n${formatLogDate(entry.date)}\n${entry.author}`}
                    onClick={() => setSelected(entry.hash)}
                  >
                    <CommitGraph row={graph.rows[index]} columns={graph.columns} />
                    <span className="git-log-hash">{entry.shortHash}</span>
                    <span className="git-log-main">
                      <span className="git-log-subject">{entry.subject}</span>
                      {renderRefs(entry.refs)}
                    </span>
                    <span className="git-log-author">{entry.author}</span>
                    <span className="git-log-time">{relativeTime(entry.date)}</span>
                  </button>
                ))
              )}
            </div>

            <div className="git-log-page">
              <button
                type="button"
                disabled={page <= 1 || loading}
                onClick={() => jumpPage(Math.max(1, page - 1))}
              >
                上一页
              </button>
              <span className="git-log-page-no">第 {page} 页</span>
              <button
                type="button"
                disabled={!hasMore || loading || !ref}
                onClick={() => jumpPage(page + 1)}
              >
                下一页
              </button>
              {loading && entries.length > 0 ? <span className="hint">加载中…</span> : null}
            </div>
          </div>
          {!narrow ? (
            <div
              className="chg-tree-resizer git-log-resizer"
              onPointerDown={commitsSplit.startResize}
              title="拖动调整提交列表宽度"
            />
          ) : null}

          <div className="git-log-detail">
            {detailError ? (
              <p className="hint git-log-empty">读取失败：{detailError}</p>
            ) : !selected ? (
              <p className="hint git-log-empty">选择提交查看详情</p>
            ) : !detail ? (
              <p className="hint git-log-empty">读取中…</p>
            ) : (
              <>
                <div className="git-log-detail-head">
                  <div className="git-log-detail-title">{detail.subject}</div>
                  <div className="git-log-detail-meta">
                    <span className="git-log-hash big">{detail.shortHash}</span>
                    <span>{detail.author}</span>
                    <span>{formatLogDate(detail.date)}</span>
                    {detail.parents.length > 0 ? (
                      <span className="git-log-parents">
                        父提交 {detail.parents.map((parent) => parent.slice(0, 7)).join(' + ')}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className="git-log-copy"
                      title="复制完整 hash"
                      onClick={() => void copyHash(detail.hash)}
                    >
                      复制 hash
                    </button>
                  </div>
                  {extraBody ? <pre className="git-log-body-text">{extraBody}</pre> : null}
                </div>

                <div className="git-log-files">
                  {detail.files.length === 0 ? (
                    <p className="hint git-log-empty">该提交没有文件改动</p>
                  ) : (
                    detail.files.map((file) => (
                      <button
                        key={`${file.origPath ?? ''}:${file.path}`}
                        type="button"
                        className={`git-log-file${file.path === detailFile ? ' on' : ''}`}
                        title={STATUS_TITLE[file.status]}
                        onClick={() => setDetailFile(file.path)}
                      >
                        <span className={`chg-badge ${file.status}`}>{STATUS_BADGE[file.status]}</span>
                        <span className="git-log-file-path">
                          {file.status === 'renamed' || file.status === 'copied'
                            ? `${file.origPath} → ${file.path}`
                            : file.path}
                        </span>
                      </button>
                    ))
                  )}
                </div>

                <div className="git-log-diff">
                  {!detailFile ? (
                    <p className="hint git-log-empty">选择文件查看改动</p>
                  ) : fileDiff ? (
                    <CommitFileDiffView
                      diff={fileDiff}
                      split={session.split}
                      dark={dark}
                      oldName={activeFile?.origPath ?? detailFile}
                    />
                  ) : diffError ? (
                    <div className="git-log-empty">
                      <p className="hint">读取失败：{diffError}</p>
                      <button
                        type="button"
                        className="git-log-retry"
                        onClick={() => setDiffTick((value) => value + 1)}
                      >
                        重试
                      </button>
                    </div>
                  ) : (
                    <p className="hint git-log-empty">读取中…</p>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {compareRight ? (
        <BranchComparePane
          workDir={workDir}
          right={compareRight}
          current={branches?.current ?? null}
          onClose={() => setCompareRight(null)}
          onApplied={refreshBranches}
        />
      ) : null}
    </div>
  )
}