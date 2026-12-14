import { useEffect, useState } from 'react'
import { DEFAULT_NOTES_DIR, NOTE_STATUSES } from '@shared/types'
import type { Note, NoteKind, NoteStatus } from '@shared/types'

/** 取路径最后一段：提示文案与分组标题都用它 */
export const dirBase = (p: string): string => p === DEFAULT_NOTES_DIR ? '默认便签' : p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p

/** 工作目录名：末尾分隔符先去掉，根目录等取不到最后一段时退回原文 */
export function workDirName(dir: string): string {
  const trimmed = dir.replace(/[\\/]+$/, '')
  return trimmed.split(/[\\/]/).pop() || dir
}

/**
 * 工作目录统一排序口径：按目录名升序，numeric 让 project-2 排在 project-10 前，
 * sensitivity: base 让大小写差异不参与比较；同名再按完整路径兜底。
 */
export function compareWorkDirNames(a: string, b: string): number {
  const byName = workDirName(a).localeCompare(workDirName(b), 'zh-CN', { numeric: true, sensitivity: 'base' })
  return byName !== 0 ? byName : a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' })
}

/** 展示层排序，不改配置里的原始顺序 */
export function sortWorkDirs(dirs: string[]): string[] {
  return [...dirs].sort(compareWorkDirNames)
}

const STATUS_LABEL: Record<NoteStatus, string> = { todo: '未处理', doing: '进行中', testing: '待测试', done: '已完成' }

export const noteStatusLabel = (status: NoteStatus): string => STATUS_LABEL[status]

/**
 * 是否显示已完成的便签：浮窗与管理页共用一份开关，且要能跨视图实时同步。
 * 只记在前端（localStorage），不进配置 —— 它是「这次看列表」的临时视图，不是产品设置。
 * 各视图不能再各自拷一份本地 state：一边标「已完成」时另一边要么消失要么留下，
 * 状态看着「没同步」其实只是显隐口径分叉，所以这里改成订阅式共享值。
 */
const SHOW_DONE_KEY = 'clichilds.notesShowDone'
let showDoneCache: boolean | null = null
const showDoneSubs = new Set<(value: boolean) => void>()

function readShowDone(): boolean {
  if (showDoneCache !== null) return showDoneCache
  try {
    showDoneCache = localStorage.getItem(SHOW_DONE_KEY) === '1'
  } catch {
    showDoneCache = false
  }
  return showDoneCache
}

export function notesShowDone(): boolean {
  return readShowDone()
}

export function rememberNotesShowDone(value: boolean): void {
  showDoneCache = value
  try {
    localStorage.setItem(SHOW_DONE_KEY, value ? '1' : '0')
  } catch {
    // 存不下就算了，不影响功能
  }
  for (const fn of [...showDoneSubs]) fn(value)
}

/** 订阅式读取「显示已完成」开关：任一处切换，其它视图立即跟着变。 */
export function useNotesShowDone(): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState(readShowDone)
  useEffect(() => {
    showDoneSubs.add(setValue)
    setValue(readShowDone())
    return () => {
      showDoneSubs.delete(setValue)
    }
  }, [])
  return [value, rememberNotesShowDone]
}

/**
 * 每个目录分组各自的状态筛选（多选，未处理 / 进行中 / 待测试 / 已完成）。
 * 与「显示已完成」一样只记在前端（localStorage）：它决定的是「这次看哪些」，不是产品设置。
 * 按目录分别记 —— 不同项目关注的状态不一样，上次看这个分组的选择就是下次的默认值。
 */
const STATUS_FILTER_KEY = 'clichilds.notesStatusFilter'
/** 目录 -> 选中的状态；值为空数组视为「没存过」，走默认 */
export type NoteStatusFilterMap = Partial<Record<string, NoteStatus[]>>

/** 没存过时的默认：只看到手上的活，已完成要显式勾（与全局「显示已完成」一致） */
export function defaultStatusFilter(showDone: boolean): NoteStatus[] {
  return showDone ? [...NOTE_STATUSES] : NOTE_STATUSES.filter((status) => status !== 'done')
}

/** 目录归一 key：去掉尾部分隔符 + 统一正斜杠 + 忽略大小写 */
export function dirKey(dir: string): string {
  return dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 读整张筛选表；坏数据（非法状态、空数组）按没存过处理 */
export function readStatusFilters(): NoteStatusFilterMap {
  try {
    const raw = localStorage.getItem(STATUS_FILTER_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const map: NoteStatusFilterMap = {}
    for (const [dir, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue
      const kept = list.filter((item): item is NoteStatus => NOTE_STATUSES.includes(item as NoteStatus))
      if (kept.length > 0) map[dirKey(dir)] = kept
    }
    return map
  } catch {
    return {}
  }
}

export function rememberStatusFilters(map: NoteStatusFilterMap): void {
  try {
    localStorage.setItem(STATUS_FILTER_KEY, JSON.stringify(map))
  } catch {
    // 存不下就算了，不影响功能
  }
}

/** 某个目录分组当前选中的状态；没存过就给默认 */
export function statusFilterOf(map: NoteStatusFilterMap, dir: string, showDone: boolean): NoteStatus[] {
  return map[dirKey(dir)] ?? defaultStatusFilter(showDone)
}

/** 改写某个目录的筛选：key 一律走 dirKey，读的时候才对得上 */
export function withStatusFilter(
  map: NoteStatusFilterMap,
  dir: string,
  list: NoteStatus[]
): NoteStatusFilterMap {
  return { ...map, [dirKey(dir)]: list }
}

/**
 * 便签管理页里「目录分组」的排列顺序。
 * 只决定这一页怎么摆，不改工作目录清单本身 —— 启动页、新建会话仍按 `cfg.workDirs` 的顺序，
 * 所以与状态筛选一样记在 localStorage，不进配置。没排过的目录按原相对顺序落在末尾。
 */
const DIR_ORDER_KEY = 'clichilds.notesDirOrder'

export function readDirOrder(): string[] {
  try {
    const raw = localStorage.getItem(DIR_ORDER_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(dirKey)
  } catch {
    return []
  }
}

export function rememberDirOrder(dirs: string[]): void {
  try {
    localStorage.setItem(DIR_ORDER_KEY, JSON.stringify(dirs.map(dirKey)))
  } catch {
    // 存不下就算了，不影响功能
  }
}

/** 按记下来的顺序排目录；没记过的按原相对顺序留在末尾（sort 稳定，未排序项不会互相打乱） */
export function sortDirsByOrder(dirs: string[], order: string[]): string[] {
  const rank = new Map(order.map((dir, index) => [dirKey(dir), index]))
  const unknown = Number.MAX_SAFE_INTEGER
  return [...dirs].sort((a, b) => (rank.get(dirKey(a)) ?? unknown) - (rank.get(dirKey(b)) ?? unknown))
}

/**
 * 便签页顶部当前选中的工作目录分组；null = 全部。
 * 与目录顺序同一口径记在 localStorage：它只是「这次看哪个目录」的视图状态，不是产品设置。
 * 存原文，读回时用 sameDir 匹配，避免大小写 / 尾分隔符差异导致选不中。
 */
const NOTES_ACTIVE_DIR_KEY = 'clichilds.notesActiveDir'

export function readNotesActiveDir(): string | null {
  try {
    const raw = localStorage.getItem(NOTES_ACTIVE_DIR_KEY)
    return raw && raw.trim() ? raw : null
  } catch {
    return null
  }
}

export function rememberNotesActiveDir(dir: string | null): void {
  try {
    if (dir === null) localStorage.removeItem(NOTES_ACTIVE_DIR_KEY)
    else localStorage.setItem(NOTES_ACTIVE_DIR_KEY, dir)
  } catch {
    // 存不下就算了，不影响功能
  }
}

/**
 * 便签页「执行便签」弹窗上次选的工作目录与 CLI。
 * 它是「上次怎么发」的记忆，不是产品设置，所以与状态筛选同路走 localStorage；
 * 目录被删、CLI 档案被删或没装时读出来用不上，就回落到弹窗原有的默认值。
 */
const NOTE_EXEC_PREF_KEY = 'clichilds.noteExecPref'

export interface NoteExecPref {
  workDir: string
  profileId: string
}

export function readNoteExecPref(): NoteExecPref {
  try {
    const raw = localStorage.getItem(NOTE_EXEC_PREF_KEY)
    if (!raw) return { workDir: '', profileId: '' }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return { workDir: '', profileId: '' }
    const { workDir, profileId } = parsed as Record<string, unknown>
    return {
      workDir: typeof workDir === 'string' ? workDir : '',
      profileId: typeof profileId === 'string' ? profileId : ''
    }
  } catch {
    return { workDir: '', profileId: '' }
  }
}

export function rememberNoteExecPref(pref: NoteExecPref): void {
  try {
    localStorage.setItem(NOTE_EXEC_PREF_KEY, JSON.stringify(pref))
  } catch {
    // 存不下就算了，不影响功能
  }
}

/** IPC 错误文案归一：去掉 Electron 包的「Error invoking remote method …」前缀 */
export function ipcErrorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i,
    ''
  )
}

/** 字节数按量级给人类可读值 */
export function bytesText(bytes?: number): string {
  if (bytes === undefined) return ''
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/**
 * 工作目录比较口径：去掉尾部分隔符 + 忽略大小写。
 * 与 historyCards.ts 里的同名判定保持一致 —— 口径分叉会让 `d:\X` 与 `D:\X\`
 * 被算成两个目录，浮窗里就看不到自己刚加的便签。
 */
export function sameDir(a: string, b: string): boolean {
  return a.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === b.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 某个工作目录下的便签（主进程已按加入时间倒序，这里保持原序） */
export function notesForDir(notes: Note[], workDir: string): Note[] {
  if (!workDir) return []
  return notes.filter((note) => sameDir(note.workDir, workDir))
}

/** 标题：主进程写入时已给过，这里只兜旧数据 */
export function noteTitle(note: Note): string {
  const given = note.title?.trim()
  if (given) return given
  const flat = note.content.replace(/\s+/g, ' ').trim()
  return flat.length > 20 ? `${flat.slice(0, 20)}…` : flat
}

/**
 * 便签作为编排任务时的名称：标题优先，标题为空才取正文首个非空行。
 * 不能从投递文案首行反推：便签投递的固定表头会让所有任务叫同一个名字。
 */
export function noteTaskName(note: Note): string | undefined {
  const title = note.title?.trim()
  if (title) return title
  const line = note.content.split('\n').map((item) => item.trim()).find(Boolean)
  return line || undefined
}

const TIME_OPTS: Intl.DateTimeFormatOptions = {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
}

/** 添加时间：列表里按本地时区展示 */
export const noteStamp = (ts: number): string => new Date(ts).toLocaleString('zh-CN', TIME_OPTS)

const KIND_LABEL: Record<NoteKind, string> = { text: '文本', remark: '备注' }

export const noteKindLabel = (kind: NoteKind): string => KIND_LABEL[kind]

/**
 * 注入新会话的总长上限。
 * 投递靠「首 32 + 末 32 字符」两个回显探针确认，超长文本经 pty 投递本身就不是可靠通道，
 * 所以宁可在产品侧限长，也不让状态机走进「回车后再重贴」的回退。
 */
export const NOTES_PROMPT_LIMIT = 8000

/**
 * 把勾选的便签拼成投递文本。超出上限时截断当前一条并省略其余，返回被省略的条数。
 */
export function buildNotesPrompt(notes: Note[], execute = false): { text: string; omitted: number } {
  if (notes.length === 0) return { text: '', omitted: 0 }
  let text = execute
    ? `请执行以下便签中的任务（共 ${notes.length} 条），需要澄清时再向我提问：`
    : `以下是我加入便签的内容（共 ${notes.length} 条），请作为本次对话的背景参考：`
  let omitted = 0
  for (const [index, note] of notes.entries()) {
    const block = `\n\n【${index + 1}】${noteTitle(note)}\n${note.content}`
    if (text.length + block.length <= NOTES_PROMPT_LIMIT) {
      text += block
      continue
    }
    // 放不下就截断这一条，后面的全部省略；剩余空间太小时直接整条略过
    const room = NOTES_PROMPT_LIMIT - text.length
    if (room > 200) {
      const suffix = '\n…（本条已截断）'
      text += `${block.slice(0, room - suffix.length)}${suffix}`
      omitted = notes.length - index - 1
    } else {
      omitted = notes.length - index
    }
    break
  }
  return { text, omitted }
}

/** 「复制所有」的文本：标题 + 内容，条与条之间空行分隔 */
export function buildNotesCopyText(notes: Note[]): string {
  return notes.map((note) => `【${noteTitle(note)}】\n${note.content}`).join('\n\n')
}

/** 粘贴图片写进正文的 Markdown 形式：反斜杠换成正斜杠，含空格时用尖括号包裹 */
export function markdownImagePath(path: string): string {
  const target = path.replace(/\\/g, '/')
  const name = (target.split('/').pop() ?? '图片').replace(/[[\]]/g, '')
  // 统一用 <> 包裹：路径带空格或括号（截图 (1).png / 副本(2).jpg）时不包裹会被 Markdown 截断
  return `![${name}](<${target}>)`
}

/** 图片扩展名：附件写正文时图片走内嵌 Markdown，其余按路径行 */
const INLINE_IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|avif|svg)$/i

/** 附件是否图片：决定预览时直接出图还是按文件信息展示 */
export function isImagePath(path: string): boolean {
  return INLINE_IMAGE_EXT.test(path)
}

/**
 * 附件路径列表 -> 便签正文：一律写成绝对路径行。
 * 图片的预览由 MarkdownView 的 inlineImages（promoteImagePaths）负责，正文保持干净路径，
 * 投递给 CLI 的提示词里也不会多出 Markdown 图片语法。
 */
export function noteContentForPaths(paths: string[]): string {
  return paths.join('\n')
}

/** 独占一行的本地图片路径：历史便签粘贴的是裸路径，渲染前补成 Markdown 图片 */
const LOCAL_IMAGE_LINE =
  /^(?:[A-Za-z]:[\\/]|\/mnt\/[A-Za-z]\/|\\\\[^\\]+\\|file:\/\/).+\.(?:png|jpe?g|gif|webp|bmp|avif|svg)$/i

/**
 * 把「整行就是一个本地图片路径」的正文转成 Markdown 图片。
 * 只认绝对路径与 file://：相对路径可能只是普通文字，贸然转换会把正文改成图片。
 */
export function promoteImagePaths(text: string): string {
  if (!text) return text
  return text
    .split(/\r?\n/)
    .map((line) => {
      const value = line.trim()
      if (!value || /^!\[/.test(value) || !LOCAL_IMAGE_LINE.test(value)) return line
      // 反斜杠在 Markdown 链接里是转义符，统一换成 Windows 也认的正斜杠
      const target = value.replace(/\\/g, '/')
      const name = (target.split('/').pop() ?? '图片').replace(/[[\]]/g, '')
      return `![${name}](<${target}>)`
    })
    .join('\n')
}
