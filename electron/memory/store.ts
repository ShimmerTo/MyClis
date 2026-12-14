// 长期记忆 SQLite 存储
//
// 存储形态：memory_entries（条目）+ memory_usage（被 AI 引用记录）+ memory_meta（迁移标记与镜像放行标记 mirror-ok）。
// Markdown 文件（PITFALLS.md / USER.md）从这里导出，只作为人可读备份与全文检索的数据源，
// 任何写操作都以数据库为准，导出失败不影响入库。
//
// better-sqlite3 是同步 API：写入集中在用户点击 / bridge 请求这些低频路径上，
// 这里用 timeout: 2000，锁冲突时尽快失败而不是把窗口卡住几秒。
import { createHash, randomUUID } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import type {
  MemoryEntry,
  MemoryEntryInput,
  MemoryEntryKind,
  MemoryEntryReplaceResult,
  MemoryFeedbackSource,
  MemoryScope
} from '../../shared/types'
import { USER_PROFILE_CATEGORIES } from './candidates'
import { writeFileAtomic } from './atomic'
import {
  DEFAULT_PROJECT_PITFALLS_HEADER,
  DEFAULT_USER_PROFILE,
  getLegacyHashProjectFolderSlug,
  getLegacyProjectFolderSlug,
  getProjectFolderSlug,
  migrateLegacyProjectDir,
  takeLegacyAdoption
} from './paths'
import { canonWorkDir } from '../cli/env'
import { RULE_HARD_MAX } from './limits'

type SqliteDb = import('better-sqlite3').Database

const DB_NAME = 'memory.db'
/** 单次整组替换的条目上限：防止一次异常调用把库撑爆（仅精简回写，新增/编辑不受此限） */
const REPLACE_MAX_ENTRIES = 300
/** 整组替换的单条正文上限：只防异常超长，统一取自 shared/memoryLimits 的硬上限 */
const REPLACE_CONTENT_MAX = RULE_HARD_MAX
const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_entries (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  project_key TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS entries_lookup ON memory_entries(scope, project_key, kind, category);
CREATE TABLE IF NOT EXISTS memory_usage (
  entry_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'self',
  used_at INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY(entry_id, session_id, source)
);
CREATE INDEX IF NOT EXISTS usage_entry ON memory_usage(entry_id);
CREATE INDEX IF NOT EXISTS usage_session ON memory_usage(session_id);
CREATE TABLE IF NOT EXISTS memory_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

/** 进程内复用连接；数据目录切换（路径变化）时重开 */
const cache = new Map<string, SqliteDb>()

/** 记忆库文件路径：与全局记忆目录同级，随记忆目录一起迁移 */
export function memoryStorePath(globalDir: string): string {
  return join(globalDir, DB_NAME)
}

/**
 * 旧库升级：memory_usage 早期版本没有 source 列、主键是 (entry_id, session_id)。
 * SQLite 不能直接改主键，只能重建表；历史记录按 self 迁移，升级后自主评价与总结不再互相覆盖。
 */
function ensureUsageSourceColumn(db: SqliteDb): void {
  const columns = db.prepare('PRAGMA table_info(memory_usage)').all() as { name: string }[]
  if (columns.some((column) => column.name === 'source')) return
  const upgrade = db.transaction(() => {
    db.exec(`CREATE TABLE memory_usage_upgrade (
      entry_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'self',
      used_at INTEGER NOT NULL,
      note TEXT,
      PRIMARY KEY(entry_id, session_id, source)
    )`)
    db.exec(
      "INSERT INTO memory_usage_upgrade(entry_id, session_id, source, used_at, note) " +
        "SELECT entry_id, session_id, 'self', used_at, note FROM memory_usage"
    )
    db.exec('DROP TABLE memory_usage')
    db.exec('ALTER TABLE memory_usage_upgrade RENAME TO memory_usage')
    db.exec('CREATE INDEX IF NOT EXISTS usage_entry ON memory_usage(entry_id)')
    db.exec('CREATE INDEX IF NOT EXISTS usage_session ON memory_usage(session_id)')
  })
  upgrade()
}

/**
 * 打开（或复用）记忆库连接。
 * 原生模块缺失、库文件损坏等情况返回 undefined：调用方退回 Markdown 读取，写操作则明确失败。
 */
function openDb(globalDir: string): SqliteDb | undefined {
  const path = memoryStorePath(globalDir)
  const cached = cache.get(path)
  if (cached) return cached
  try {
    const Database = require('better-sqlite3') as typeof import('better-sqlite3')
    const db = new Database(path, { timeout: 2000 })
    db.pragma('journal_mode = WAL')
    db.exec(SCHEMA)
    ensureUsageSourceColumn(db)
    cache.set(path, db)
    return db
  } catch (error) {
    console.error('长期记忆库打开失败', error)
    return undefined
  }
}

/** 数据库是否可用：页面与快照据此决定是否退回 Markdown 读取 */
export function memoryStoreAvailable(globalDir: string): boolean {
  return !!openDb(globalDir)
}

interface Row {
  id: string
  scope: string
  project_key: string
  kind: string
  category: string
  content: string
  created_at: number
  updated_at: number
  used_count: number | null
  last_used_at: number | null
}

/** 条目的归属信息：校验跨项目编辑/删除与使用记录回查时用 */
export interface MemoryEntryRecord {
  id: string
  scope: MemoryScope
  projectKey: string
  kind: MemoryEntryKind
}

function toEntry(row: Row): MemoryEntry {
  return {
    id: row.id,
    scope: row.scope as MemoryScope,
    kind: row.kind as MemoryEntryKind,
    category: row.category,
    content: row.content,
    usedCount: row.used_count ?? 0,
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : undefined,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  }
}

function projectKeyOf(workDir: string): string {
  return workDir ? getProjectFolderSlug(workDir) : ''
}

/**
 * 条目正文清洗：折叠空白，并去掉 AI 习惯加在行首的 [标签] 前缀。
 * 分组已由 category 表达，标签只重复一遍且挤占快照预算。
 * 入参收 unknown：bridge 透传的 JSON 可能是数字/对象，这里统一兜底为空串，
 * 由入口按业务错误（BAD_REQUEST）拒绝，而不是抛 TypeError 变成 500。
 */
export function normalizeEntryContent(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return ''
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/^[\s]*[\[【][^\]】\n]{1,40}[\]】]\s*/, '')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** 分类清洗：空值按条目类型回落，限制长度，避免脏标题破坏分组渲染 */
export function normalizeEntryCategory(kind: MemoryEntryKind, raw: unknown): string {
  const category = (typeof raw === 'string' ? raw : '').replace(/\s+/g, ' ').trim().slice(0, 40)
  if (category) return category
  return kind === 'user' ? USER_PROFILE_CATEGORIES[2] : '其他经验'
}

/**
 * 旧 Markdown 解析：## 分组 + 列表行条目，兼容 - / * / + / 1. 四种写法。
 * 列表项下方的缩进续行并入上一条（用户手写的说明段落不要丢）；
 * 同时返回列表行总数与被跳过的说明正文行数（strayLines），
 * 供迁移时判断「有内容没被识别出来」，避免混合文件静默丢段落。
 */
function parseMarkdownEntries(
  text: string,
  kind: MemoryEntryKind
): { entries: { category: string; content: string }[]; listLines: number; strayLines: number } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const out: { category: string; content: string }[] = []
  let category = ''
  let listLines = 0
  let strayLines = 0
  for (const raw of lines) {
    const line = raw.trim()
    if (line.startsWith('## ')) {
      category = line.slice(3).trim()
      continue
    }
    const match = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line)
    if (match) {
      listLines += 1
      const content = normalizeEntryContent(match[1])
      if (content) out.push({ category: normalizeEntryCategory(kind, category), content })
      continue
    }
    // 缩进续行：接在上一条正文后面，而不是当作无关段落丢掉
    const continuation = raw.replace(/^\s+/, '').trim()
    const last = out[out.length - 1]
    if (continuation && last && raw !== raw.trimStart() && !/^[-*+>#|`]/.test(continuation)) {
      last.content = normalizeEntryContent(`${last.content} ${continuation}`)
      continue
    }
    // 既不是标题也不是列表项、又没法并入条目的实质正文：迁移时必须提示「未导入」
    if (isSubstantiveLine(line)) strayLines += 1
  }
  return { entries: out.filter((item) => item.content), listLines, strayLines }
}

/**
 * 读源文件的三态结果。
 * 读失败（权限、占用、网络盘掉线）绝不能退化成「空文件」：那会让同步逻辑认为用户清空了内容，
 * 进而把库内容写回镜像，静默丢掉文件里尚未读到的用户手写条目。
 */
type SourceRead = { kind: 'ok'; text: string } | { kind: 'missing' } | { kind: 'error'; error: string }

function readSource(path: string): SourceRead {
  try {
    return { kind: 'ok', text: readFileSync(path, 'utf-8') }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' }
    return { kind: 'error', error: error instanceof Error ? error.message : String(error) }
  }
}

/** 降级读取（库不可用时解析旧文件）：读不到就按空文件处理 */
function readTextOrEmpty(path: string): string {
  const result = readSource(path)
  return result.kind === 'ok' ? result.text : ''
}

/** 生成短 id：可读前缀 + 随机串，AI 在评价里引用时长度可控 */
function newEntryId(kind: MemoryEntryKind, db: SqliteDb): string {
  const prefix = kind === 'pitfall' ? 'p' : 'u'
  for (let i = 0; i < 20; i += 1) {
    const id = `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 10)}`
    const hit = db.prepare('SELECT 1 FROM memory_entries WHERE id = ?').get(id)
    if (!hit) return id
  }
  return `${prefix}-${randomUUID()}`
}

function metaGet(db: SqliteDb, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM memory_meta WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value
}

function metaSet(db: SqliteDb, key: string, value: string): void {
  db.prepare(
    'INSERT INTO memory_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value)
}

function metaDel(db: SqliteDb, key: string): void {
  db.prepare('DELETE FROM memory_meta WHERE key = ?').run(key)
}

/**
 * 全局规则层已废弃：一次性删除库里残留的全局防错规则条目及其使用记录。
 * 用 meta 标记保证只跑一次；项目规则与用户画像（kind = user）都不受影响。
 */
function purgeGlobalPitfallEntries(db: SqliteDb): void {
  const key = 'purge:global-pitfall'
  if (metaGet(db, key) === '1') return
  try {
    const run = db.transaction(() => {
      db.prepare(
        "DELETE FROM memory_usage WHERE entry_id IN (SELECT id FROM memory_entries WHERE scope = 'global' AND kind = 'pitfall')"
      ).run()
      db.prepare("DELETE FROM memory_entries WHERE scope = 'global' AND kind = 'pitfall'").run()
      // 该组已不存在，镜像相关的元数据一并清掉，避免继续参与同步判定
      for (const prefix of ['imported', 'mirror-ok', 'mirror-block', 'mirror-conflict', 'ever-mirrored', 'mirror-hash']) {
        db.prepare('DELETE FROM memory_meta WHERE key = ?').run(`${prefix}:global::pitfall`)
      }
      metaSet(db, key, '1')
    })
    run()
  } catch (error) {
    console.error('清理全局规则条目失败', error)
  }
}

function countEntries(db: SqliteDb, scope: MemoryScope, projectKey: string, kind: MemoryEntryKind): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM memory_entries WHERE scope = ? AND project_key = ? AND kind = ?')
    .get(scope, projectKey, kind) as { n: number }
  return row.n
}

function insertEntries(
  db: SqliteDb,
  scope: MemoryScope,
  projectKey: string,
  kind: MemoryEntryKind,
  parsed: { category: string; content: string }[]
): number {
  const seen = new Set<string>()
  const now = Date.now()
  const insert = db.prepare(
    'INSERT INTO memory_entries(id, scope, project_key, kind, category, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
  let count = 0
  for (const item of parsed) {
    if (seen.has(item.content)) continue
    seen.add(item.content)
    insert.run(newEntryId(kind, db), scope, projectKey, kind, item.category, item.content, now, now)
    count += 1
  }
  return count
}

function importedKeyOf(scope: MemoryScope, projectKey: string, kind: MemoryEntryKind): string {
  return `imported:${scope}:${projectKey}:${kind}`
}

function mirrorKeyOf(scope: MemoryScope, projectKey: string, kind: MemoryEntryKind): string {
  return `mirror-ok:${scope}:${projectKey}:${kind}`
}

/** 临时的镜像阻断位：本轮读失败时置位，读成功即清除 */
function mirrorBlockKeyOf(scope: MemoryScope, projectKey: string, kind: MemoryEntryKind): string {
  return `mirror-block:${scope}:${projectKey}:${kind}`
}

/** 冲突屏蔽位：外部文件含库内没有的条目时置位，只有显式事实（删除文件、恢复本库镜像/模板/空文件）才能解除 */
function mirrorConflictKeyOf(scope: MemoryScope, projectKey: string, kind: MemoryEntryKind): string {
  return `mirror-conflict:${scope}:${projectKey}:${kind}`
}

/** 「曾经成功导出过镜像」标记：只写不清，与 mirror-ok（本次是否允许导出）拆开 */
function everMirroredKeyOf(scope: MemoryScope, projectKey: string, kind: MemoryEntryKind): string {
  return `ever-mirrored:${scope}:${projectKey}:${kind}`
}

/** 上一次成功导出镜像的正文哈希：用来判定当前文件「是不是本库自己写的」 */
function mirrorHashKeyOf(scope: MemoryScope, projectKey: string, kind: MemoryEntryKind): string {
  return `mirror-hash:${scope}:${projectKey}:${kind}`
}

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex')
}

/** 只有明确的 imported 才算完成；missing / empty / pending-import / unreadable 都要重试，也不能作为镜像来源 */
function isImportedMark(mark: string | undefined): boolean {
  return !!mark && !/^(missing|empty|pending-import|unreadable):/.test(mark)
}

/**
 * 单行是否属于「用户写下的正文」：标题、引用、分隔线、代码围栏与表格分隔行都不算。
 * 迁移与混合文件告警共用同一判据，避免两处口径漂移。
 */
function isSubstantiveLine(line: string): boolean {
  if (!line) return false
  if (/^#{1,6}\s/.test(line)) return false
  if (/^>/.test(line)) return false
  if (/^```/.test(line)) return false
  if (/^([-*_]\s*){3,}$/.test(line)) return false
  if (/^\|?[\s:|-]+\|$/.test(line)) return false
  return true
}

/**
 * 去掉标题、引用、分隔线与代码围栏后是否还有正文。
 * 用来区分「只有模板标题的空壳」与「用户手写的说明段落」：后者不能被当作无可导入。
 */
function hasSubstantiveText(text: string): boolean {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .some((raw) => isSubstantiveLine(raw.trim()))
}

/** 程序自带模板只有说明与空分组，不属于用户数据：允许直接标记完成 */
function isBuiltinTemplate(text: string): boolean {
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  return [DEFAULT_PROJECT_PITFALLS_HEADER, DEFAULT_USER_PROFILE].some(
    (template) => template.replace(/\r\n?/g, '\n').trim() === normalized
  )
}

/** 旧版「目录名键 → 实际项目」的归属登记：同名目录第二次认领时标为歧义，不能再猜 */
const LEGACY_OWNER_PREFIX = 'legacy-owner:'

function recordLegacyOwner(db: SqliteDb, workDir: string): void {
  const key = getLegacyProjectFolderSlug(workDir)
  const canon = canonWorkDir(workDir)
  if (!key || !canon) return
  const metaKey = `${LEGACY_OWNER_PREFIX}${key}`
  const current = metaGet(db, metaKey)
  if (current === '*') return
  let owners: string[] = []
  if (current) {
    try {
      const parsed = JSON.parse(current) as unknown
      if (Array.isArray(parsed)) owners = parsed.filter((item): item is string => typeof item === 'string')
    } catch {
      owners = []
    }
  }
  if (owners.includes(canon)) return
  metaSet(db, metaKey, owners.length > 0 ? '*' : JSON.stringify([canon]))
}

/**
 * 旧版目录名键的收编只在「能唯一确认归属当前项目」时放行：
 * 两个同名不同路径的项目都能匹配同一个目录名键，直接放行会互相回滚并改挂归属。
 */
function legacyKeyOwnedBy(db: SqliteDb | undefined, key: string, workDir: string): boolean {
  if (!db || !key || !workDir) return false
  const value = metaGet(db, `${LEGACY_OWNER_PREFIX}${key}`)
  if (!value || value === '*') return false
  try {
    const owners = JSON.parse(value) as unknown
    return Array.isArray(owners) && owners.length === 1 && owners[0] === canonWorkDir(workDir)
  } catch {
    return false
  }
}

/**
 * 镜像放行判定（只读，不改任何标记）。
 *
 * - 待导入 / 读失败：无论库里有没有条目都不放行，原文件必须保持原样；
 * - 冲突阻断：不放行，等用户处理；
 * - 库内已有条目：库就是唯一数据源，文件为空或被删除都可以重建（空文件不能永久锁死镜像）；
 * - 库内为空：只有明确 imported 且曾成功导出过镜像才放行。
 */
function mirrorReady(db: SqliteDb, scope: MemoryScope, projectKey: string, kind: MemoryEntryKind): boolean {
  const mark = metaGet(db, importedKeyOf(scope, projectKey, kind))
  if (mark && /^(pending-import|unreadable):/.test(mark)) return false
  if (metaGet(db, mirrorBlockKeyOf(scope, projectKey, kind)) === '1') return false
  if (metaGet(db, mirrorConflictKeyOf(scope, projectKey, kind)) === '1') return false
  if (countEntries(db, scope, projectKey, kind) > 0) return true
  if (!isImportedMark(mark)) return false
  return metaGet(db, mirrorKeyOf(scope, projectKey, kind)) === '1'
}

/** 一次分组同步的显式状态：镜像放行与导出共用这一套口径，避免再长出分支空洞 */
type GroupSyncState =
  | 'ready'
  | 'pending-import'
  | 'empty-retry'
  | 'conflict-blocked'
  | 'unreadable'
  | 'missing'
  | 'skipped'

/** 一次分组同步的结论：mirrorOk 决定本次能否导出镜像，changed 决定要不要立刻导出 */
interface GroupSyncResult {
  state: GroupSyncState
  mirrorOk: boolean
  changed: boolean
}

/** 该组当前已有的正文集合：迁移/合并时按集合差异判断「文件里有没有库内没有的条目」 */
function contentsOf(db: SqliteDb, scope: MemoryScope, projectKey: string, kind: MemoryEntryKind): Set<string> {
  const rows = db
    .prepare('SELECT content FROM memory_entries WHERE scope = ? AND project_key = ? AND kind = ?')
    .all(scope, projectKey, kind) as { content: string }[]
  return new Set(rows.map((row) => row.content))
}

/**
 * Markdown 文件 ↔ 数据库的**唯一**同步判定（迁移、镜像放行、写操作导出共用同一套状态）。
 *
 * 判定输入：迁移标记 mark、库内条目数、镜像放行标记 mirror-ok、只写不清的曾导出标记 ever-mirrored、
 * 上次导出的文件哈希、临时阻断位（读失败）、冲突屏蔽位（外部文件含库内没有的条目）。
 *
 * - `pending-import:` 粘性：文件仍是自由文本时保持待导入、不放行镜像；
 *   即使库内新增了条目也不能把标记改成 imported（否则旧正文会被镜像覆盖）。
 *   只有文件被整理成列表（导入）、被删除或被清空（视为用户显式放弃）才解除。
 * - 库为 0 条但曾导出过镜像：用户主动清空了库，外部拷回的文件不复活（防止已删规则带新 id 回来）；
 *   `empty` / `missing` 标记不会覆盖这个保护事实。
 * - 库非空 + 冲突屏蔽中 + 文件仍有库内不存在的条目：禁止合并与导出；
 *   屏蔽只能被显式事实解除（删除文件、文件等于本库导出哈希、恢复模板/空文件）。
 * - 库非空 + 未屏蔽 + 文件里有库内不存在的条目：按正文差异合并入库，禁止无痕覆盖。
 * - 0 列表项的旧文件：内置模板/纯标题直接完成；仍有说明文字则待导入。
 * - 混合文件（列表 + 说明段落）：导入列表，忽略未被识别的说明行。
 *
 * @returns mirrorOk 本组镜像是否可写；changed 本次是否改了库内容（需要立即导出）
 */
function syncGroup(
  db: SqliteDb,
  scope: MemoryScope,
  projectKey: string,
  kind: MemoryEntryKind,
  filePath: string | undefined
): GroupSyncResult {
  const importedKey = importedKeyOf(scope, projectKey, kind)
  const mirrorKey = mirrorKeyOf(scope, projectKey, kind)
  const blockKey = mirrorBlockKeyOf(scope, projectKey, kind)
  const conflictKey = mirrorConflictKeyOf(scope, projectKey, kind)
  const hashKey = mirrorHashKeyOf(scope, projectKey, kind)
  const everKey = everMirroredKeyOf(scope, projectKey, kind)
  const mark = metaGet(db, importedKey)
  const pending = !!mark && mark.startsWith('pending-import:')
  // 「曾导出过」只写不清：mirror-ok 表示本次允许导出，不能因一次读失败/空文件把保护事实一起抹掉
  const everMirrored = metaGet(db, mirrorKey) === '1' || metaGet(db, everKey) === '1'
  const conflicted = metaGet(db, conflictKey) === '1'
  const now = new Date().toISOString()

  // 放行镜像：只有库确实是唯一数据源时才允许写文件
  const ready = (changed: boolean): GroupSyncResult => {
    // ready 只会在「显式解除」路径上调用：文件删除、恢复模板/空文件、本库镜像、导入完成
    metaDel(db, blockKey)
    metaDel(db, conflictKey)
    const total = countEntries(db, scope, projectKey, kind)
    if (total > 0 || everMirrored) {
      metaSet(db, mirrorKey, '1')
      return { state: 'ready', mirrorOk: true, changed }
    }
    metaDel(db, mirrorKey)
    return { state: 'ready', mirrorOk: false, changed }
  }
  // 待导入 / 空文件待写：原文件保持原样，库内新增条目也不能触发覆盖
  const held = (state: 'pending-import' | 'empty-retry'): GroupSyncResult => {
    // 文件已是模板/自由文本/空文件，外部条目冲突随之解除；mirror-ok 保留不动
    metaDel(db, blockKey)
    metaDel(db, conflictKey)
    return { state, mirrorOk: false, changed: false }
  }
  // 读失败：只阻断本轮导出，不删 mirror-ok、不改 imported 标记，保留「曾导出」事实
  const unreadable = (): GroupSyncResult => {
    metaSet(db, blockKey, '1')
    return { state: 'unreadable', mirrorOk: false, changed: false }
  }
  const missing = (): GroupSyncResult => {
    // 源文件缺失：允许下次启动重试，不能永久标记已导入
    metaSet(db, importedKey, `missing:${now}`)
    // 文件被删除是显式事实：读失败阻断与冲突一并解除
    metaDel(db, blockKey)
    metaDel(db, conflictKey)
    return { state: 'missing', mirrorOk: false, changed: false }
  }

  // 待导入的旧文件消失或被清空：用户显式放弃这份自由文本，库内条目成为唯一数据源
  const abandonPending = (): GroupSyncResult | undefined => {
    if (!pending) return undefined
    const total = countEntries(db, scope, projectKey, kind)
    metaSet(db, importedKey, `imported:${now}`)
    return ready(total > 0)
  }

  if (!filePath) {
    const abandoned = abandonPending()
    if (abandoned) return abandoned
    if (isImportedMark(mark)) {
      // 文件被删除是显式事实：用库内容重建镜像（changed=true 触发本次导出）
      return ready(true)
    }
    return missing()
  }
  const sourcePath = filePath
  const source = readSource(sourcePath)
  if (source.kind === 'missing') {
    const abandoned = abandonPending()
    if (abandoned) return abandoned
    if (isImportedMark(mark)) return ready(true)
    return missing()
  }
  // 读失败绝不是「文件为空」：必须保留库与文件双方的内容，本轮不导出镜像
  if (source.kind === 'error') return unreadable()
  const text = source.text
  // 本轮读成功：unreadable 的临时导出阻断自动解除；冲突屏蔽由独立的 conflict 键维护
  metaDel(db, blockKey)
  if (!text.trim()) {
    const abandoned = abandonPending()
    if (abandoned) return abandoned
    if (countEntries(db, scope, projectKey, kind) > 0) {
      // 库是唯一数据源：文件被清空时用库内容重建镜像（空文件不能永久锁死镜像）
      metaSet(db, importedKey, `imported:${now}`)
      return ready(true)
    }
    // 文件空且库也空：保留重试标记，等用户写入或从页面新增条目
    metaSet(db, importedKey, `empty:${now}`)
    return held('empty-retry')
  }

  const parsed = parseMarkdownEntries(text, kind)
  const existing = contentsOf(db, scope, projectKey, kind)
  // 文件是否就是本库上一次导出的镜像：哈希一致说明没有外部修改，可以安全覆盖
  const lastHash = metaGet(db, hashKey)
  const ownFile = lastHash !== undefined && lastHash === hashText(text)
  // 文件里有、库里没有的条目：合并的唯一依据（insertEntries 自身也按正文去重）。
  // 本库自己导出的镜像不是外部内容：回滚后库里可能刚少了这些条目，不能把它们当成
  // 「文件里还有的新规则」重新合并回来，否则回滚会被自己的镜像抵消。
  // 内置模板可按常量重建：模板自带的说明段落与示例条目都不算「用户内容」，既不合并也不入库
  const builtin = isBuiltinTemplate(text)
  const foreign = ownFile || builtin ? [] : parsed.entries.filter((item) => !existing.has(item.content))

  // 1. 待导入组：按「整理成列表 / 变成模板 / 仍是自由文本」三种情况收敛
  if (pending) {
    if (builtin) {
      // 文件恢复成模板（含旧版带示例的模板）：示例不是用户数据，直接完成
      metaSet(db, importedKey, `imported:${now}`)
      return ready(countEntries(db, scope, projectKey, kind) > 0)
    }
    if (parsed.entries.length > 0) {
      // 用户已把自由文本整理成条目：正式导入；库里已有条目时只补差异，不重复插入
      const toInsert = existing.size > 0 ? foreign : parsed.entries
      if (toInsert.length > 0) {
        db.transaction(() => insertEntries(db, scope, projectKey, kind, toInsert))()
      }
      metaSet(db, importedKey, `imported:${now}`)
      return ready(true)
    }
    if (!hasSubstantiveText(text)) {
      // 自由文本已被清空：没有任何正文会丢，直接完成
      metaSet(db, importedKey, `imported:${now}`)
      return ready(countEntries(db, scope, projectKey, kind) > 0)
    }
    // 粘性：保持 pending，镜像继续被挡——库内新增条目也绝不能触发覆盖
    return held('pending-import')
  }

  // 2. 库内已有条目：文件只可能是「本库镜像」或「外部/其它机器的文件」，按集合差异处理
  if (existing.size > 0) {
    // 冲突屏蔽必须粘性：用户新增一条规则不能让此前判定的外部旧文件重新合并入库。
    // 只要文件里仍有库内不存在的条目，就绝不合并、绝不导出。
    if (conflicted && foreign.length > 0) {
      // 重新置位，保证旧库/异常情况下屏蔽位仍然存在
      metaSet(db, conflictKey, '1')
      return { state: 'conflict-blocked', mirrorOk: false, changed: false }
    }
    // 屏蔽尚未解除、文件又不是本库导出的镜像/模板：不自行清屏蔽，等显式事实
    if (conflicted && !ownFile && !builtin) {
      metaSet(db, conflictKey, '1')
      return { state: 'conflict-blocked', mirrorOk: false, changed: false }
    }
    let added = 0
    if (foreign.length > 0) {
      added = db.transaction(() => insertEntries(db, scope, projectKey, kind, foreign))()
    }
    metaSet(db, importedKey, `imported:${now}`)
    return ready(added > 0)
  }

  // 3. 库为 0 条但曾导出过镜像：用户主动清空了库，外部文件不得复活已删规则。
  //    即使 imported 标记被 empty/missing 覆盖，曾导出事实仍足以拦截首次导入。
  if (everMirrored) {
    // 内置模板不算外部数据：用户清空规则后程序重建的模板不应被当成冲突文件
    if (foreign.length > 0 && !ownFile && !builtin) {
      metaSet(db, conflictKey, '1')
      return { state: 'conflict-blocked', mirrorOk: false, changed: false }
    }
    metaSet(db, importedKey, `imported:${now}`)
    return ready(false)
  }

  // 4. 首次导入（未标记 / missing / empty / 历史误标 imported 但从未导出）
  if (parsed.listLines === 0) {
    if (builtin || !hasSubstantiveText(text)) {
      // 默认模板或只有标题：没有会被镜像覆盖丢掉的用户正文，标记完成即可
      metaSet(db, importedKey, `imported:${now}`)
      return ready(false)
    }
    // 旧版允许整页自由文本：说明段落必须保住，标记待导入，禁止镜像覆盖
    metaSet(db, importedKey, `pending-import:${now}`)
    return held('pending-import')
  }
  // 识别到列表行却没解析出有效条目：同样按待导入处理，原文件保持原样
  if (parsed.entries.length === 0) {
    metaSet(db, importedKey, `pending-import:${now}`)
    return held('pending-import')
  }
  // 内置模板只标记完成：它自带的示例条目绝不能进入库与启动注入
  if (builtin) {
    metaSet(db, importedKey, `imported:${now}`)
    return ready(false)
  }
  db.transaction(() => insertEntries(db, scope, projectKey, kind, parsed.entries))()
  metaSet(db, importedKey, `imported:${now}`)
  return ready(true)
}

/**
 * 把一个旧 project_key 的迁移标记整体改名到新键。
 * 主键里嵌了 project_key（imported / mirror-ok / mirror-hash），必须一并改名；
 * 目标键可能已存在（旧版曾写过 mirror-ok 但没有条目），覆盖后删旧键，避免主键冲突中断迁移。
 *
 * move=false 是「新键已有数据」的合并分支：这些标记描述的是旧键的条目集合与旧镜像文件，
 * 搬给新键会让 mirror-hash 对不上、ownFile 判定失效，甚至被旧键的 mirror-conflict 永久冻结导出；
 * 合并后同步会按新键重新计算，所以只清理旧键标记，不搬值。
 */
function migrateProjectMetaKeys(db: SqliteDb, oldKey: string, newKey: string, move = true): void {
  const needle = `:project:${oldKey}:`
  const keys = db.prepare('SELECT key, value FROM memory_meta').all() as { key: string; value: string }[]
  const put = db.prepare(
    'INSERT INTO memory_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  )
  const drop = db.prepare('DELETE FROM memory_meta WHERE key = ?')
  for (const row of keys) {
    if (!row.key.includes(needle)) continue
    if (move) put.run(row.key.replace(needle, `:project:${newKey}:`), row.value)
    drop.run(row.key)
  }
}

/**
 * 旧版 project_key 迁移：把上一代「路径哈希键」和更早的「纯目录名键」迁到当前键。
 *
 * 新键为空时整体 UPDATE 即可；新键已有条目时不能再静默跳过——
 * 典型场景是两代旧键同时有数据，第二个旧键会被孤立，页面只查新键、用户看不到任何提示。
 * 此时按正文做内容级合并：新键没有同正文的条目直接改归属；
 * 已有同正文的条目则把旧条目的使用记录并入新条目（冲突保留较大的 used_at）后删除旧条目。
 *
 * 纯目录名键可能被同名不同路径的项目共用，只有归属登记确认唯一时才允许合并，
 * 否则会把别的项目条目并进来；跳过合并时旧数据仍保留在库中。
 */
function migrateProjectKeys(db: SqliteDb, workDir: string): void {
  const newKey = projectKeyOf(workDir)
  if (!newKey) return
  try {
    const countOf = (key: string): number =>
      (db
        .prepare("SELECT COUNT(*) AS n FROM memory_entries WHERE scope = 'project' AND project_key = ?")
        .get(key) as { n: number }).n
    // 两代旧键：最老的「纯目录名」与上一代「目录名 + 原始路径哈希」；
    // 旧目录名键可能被同名项目共用，合并前必须确认归属唯一。
    const legacyDirKey = getLegacyProjectFolderSlug(workDir)
    const candidates = [getLegacyHashProjectFolderSlug(workDir), legacyDirKey]
    for (const oldKey of candidates) {
      if (!oldKey || oldKey === newKey) continue
      if (countOf(oldKey) === 0) continue
      const isLegacyDirKey = oldKey === legacyDirKey
      // 只有目录名键需要归属登记：哈希键由完整路径唯一决定，
      // 若跟着登记，会把「只有哈希键数据」的项目也算成目录名键的认领者，抢走真正主人的资格
      if (isLegacyDirKey) recordLegacyOwner(db, workDir)
      if (countOf(newKey) === 0) {
        const migrate = db.transaction(() => {
          db.prepare("UPDATE memory_entries SET project_key = ? WHERE scope = 'project' AND project_key = ?").run(
            newKey,
            oldKey
          )
          migrateProjectMetaKeys(db, oldKey, newKey)
        })
        migrate()
        continue
      }
      // 纯目录名键无法从路径反推归属：同名项目共用时禁止合并，避免跨项目串数据
      if (isLegacyDirKey && !legacyKeyOwnedBy(db, legacyDirKey, workDir)) {
        continue
      }
      const merge = db.transaction(() => {
        const oldEntries = db
          .prepare(
            "SELECT id, kind, content FROM memory_entries WHERE scope = 'project' AND project_key = ? ORDER BY created_at ASC"
          )
          .all(oldKey) as { id: string; kind: string; content: string }[]
        const findSame = db.prepare(
          "SELECT id FROM memory_entries WHERE scope = 'project' AND project_key = ? AND kind = ? AND content = ? LIMIT 1"
        )
        const moveEntry = db.prepare('UPDATE memory_entries SET project_key = ? WHERE id = ?')
        const oldUsage = db.prepare('SELECT session_id, source, used_at, note FROM memory_usage WHERE entry_id = ?')
        const putUsage = db.prepare(
          'INSERT INTO memory_usage(entry_id, session_id, source, used_at, note) VALUES (?, ?, ?, ?, ?) ' +
            'ON CONFLICT(entry_id, session_id, source) DO UPDATE SET ' +
            'used_at = MAX(used_at, excluded.used_at), ' +
            'note = CASE WHEN excluded.used_at > used_at THEN excluded.note ELSE note END'
        )
        const dropUsage = db.prepare('DELETE FROM memory_usage WHERE entry_id = ?')
        const dropEntry = db.prepare('DELETE FROM memory_entries WHERE id = ?')
        let mergedEntries = 0
        let mergedUsage = 0
        for (const entry of oldEntries) {
          const same = findSame.get(newKey, entry.kind, entry.content) as { id: string } | undefined
          if (!same) {
            moveEntry.run(newKey, entry.id)
            mergedEntries += 1
            continue
          }
          const usages = oldUsage.all(entry.id) as {
            session_id: string
            source: string
            used_at: number
            note: string | null
          }[]
          for (const usage of usages) {
            putUsage.run(same.id, usage.session_id, usage.source, usage.used_at, usage.note)
            mergedUsage += 1
          }
          dropUsage.run(entry.id)
          dropEntry.run(entry.id)
          mergedEntries += 1
        }
        // 合并后新键有自己的一套镜像事实，旧键标记只清理不搬运，避免把新键拖进冲突阻断
        migrateProjectMetaKeys(db, oldKey, newKey, false)
      })
      merge()
    }
  } catch (error) {
    console.error('旧版项目记忆键迁移失败', error)
  }
}

/**
 * 打开库并完成一次文件↔库同步（全部判定集中在 syncGroup）。
 * 只有同步确实改了库内容时才导出 Markdown 镜像；
 * 纯读取路径不再触发镜像重写（一次页面加载会调多次，旧实现每次都在主线程写 3 个文件）。
 * 导出按本次同步算出的放行结果执行：待导入 / 冲突阻断的组始终留在导出之外。
 */
export function ensureMemoryStore(globalDir: string, projectDir?: string, workDir?: string): boolean {
  const db = openDb(globalDir)
  if (!db) return false
  try {
    // 全局规则层已移除：先清掉旧库里的全局规则条目，后续同步只剩画像与项目规则两组
    purgeGlobalPitfallEntries(db)
    // 目录与 project_key 的旧版迁移必须先于同步：否则同步会把旧数据当成「另一个项目」而看不见
    if (projectDir && workDir) {
      // ensureMemoryFiles 通常先于本函数执行，旧目录此时已被收编：认领事实由标记文件带过来
      const adopted = takeLegacyAdoption(projectDir)
      if (adopted && adopted === getLegacyProjectFolderSlug(workDir)) recordLegacyOwner(db, workDir)
      // 旧目录是否属于当前项目的证据必须在收编前读取：收编后旧路径就消失了
      const legacyDir = join(dirname(projectDir), getLegacyProjectFolderSlug(workDir))
      if (legacyDir !== projectDir && existsSync(legacyDir)) recordLegacyOwner(db, workDir)
    }
    if (projectDir) migrateLegacyProjectDir(projectDir, workDir)
    if (projectDir && workDir) migrateProjectKeys(db, workDir)
    const globalUser = syncGroup(db, 'global', '', 'user', join(globalDir, 'USER.md'))
    const projectKey = projectDir && workDir ? projectKeyOf(workDir) : ''
    const projectPitfall = projectDir && workDir
      ? syncGroup(db, 'project', projectKey, 'pitfall', join(projectDir, 'PITFALLS.md'))
      : { state: 'skipped' as const, mirrorOk: false, changed: false }
    if (globalUser.changed || projectPitfall.changed) {
      exportMemoryMirror(globalDir, projectDir, workDir, {
        globalUser: globalUser.mirrorOk,
        projectPitfall: projectPitfall.mirrorOk
      })
    }
    return true
  } catch (error) {
    console.error('长期记忆库初始化失败', error)
    return false
  }
}

/**
 * 读取条目（含使用次数）。
 * 库不可用时返回 undefined，由调用方退回解析 Markdown 文件。
 */
export function listMemoryEntries(
  globalDir: string,
  workDir: string,
  filter?: { scope?: MemoryScope; kind?: MemoryEntryKind }
): MemoryEntry[] | undefined {
  const db = openDb(globalDir)
  if (!db) return undefined
  try {
    const clauses: string[] = []
    const params: unknown[] = []
    if (filter?.scope) {
      clauses.push('e.scope = ?')
      params.push(filter.scope)
      if (filter.scope === 'project') {
        clauses.push('e.project_key = ?')
        params.push(projectKeyOf(workDir))
      } else {
        clauses.push("e.project_key = ''")
      }
    } else {
      // 不限定 scope 时只回「用户画像 + 当前项目规则」，绝不把别的项目规则带出来
      clauses.push("((e.scope = 'global' AND e.project_key = '' AND e.kind = 'user') OR (e.scope = 'project' AND e.project_key = ?))")
      params.push(projectKeyOf(workDir))
    }
    if (filter?.kind) {
      clauses.push('e.kind = ?')
      params.push(filter.kind)
    }
    const rows = db
      .prepare(
        'SELECT e.id, e.scope, e.project_key, e.kind, e.category, e.content, e.created_at, e.updated_at, ' +
          'COUNT(DISTINCT u.session_id) AS used_count, MAX(u.used_at) AS last_used_at ' +
          'FROM memory_entries e LEFT JOIN memory_usage u ON u.entry_id = e.id ' +
          `WHERE ${clauses.join(' AND ')} ` +
          'GROUP BY e.id ORDER BY e.category COLLATE NOCASE, e.created_at ASC'
      )
      .all(...params) as Row[]
    return rows.map(toEntry)
  } catch (error) {
    console.error('长期记忆条目读取失败', error)
    return undefined
  }
}

function findById(db: SqliteDb, id: string): Row | undefined {
  return db
    .prepare(
      'SELECT e.id, e.scope, e.project_key, e.kind, e.category, e.content, e.created_at, e.updated_at, ' +
        'COUNT(DISTINCT u.session_id) AS used_count, MAX(u.used_at) AS last_used_at ' +
        'FROM memory_entries e LEFT JOIN memory_usage u ON u.entry_id = e.id WHERE e.id = ? GROUP BY e.id'
    )
    .get(id) as Row | undefined
}

/** 只取归属信息：编辑/删除/记录使用次数前校验条目是否属于当前项目 */
export function findEntryRecord(globalDir: string, id: string): MemoryEntryRecord | undefined {
  const db = openDb(globalDir)
  if (!db) return undefined
  try {
    const row = db
      .prepare('SELECT id, scope, project_key, kind FROM memory_entries WHERE id = ?')
      .get(id) as { id: string; scope: string; project_key: string; kind: string } | undefined
    if (!row) return undefined
    return {
      id: row.id,
      scope: row.scope as MemoryScope,
      projectKey: row.project_key,
      kind: row.kind as MemoryEntryKind
    }
  } catch {
    return undefined
  }
}

function findByContent(
  db: SqliteDb,
  scope: MemoryScope,
  projectKey: string,
  kind: MemoryEntryKind,
  content: string
): Row | undefined {
  return db
    .prepare(
      'SELECT e.id, e.scope, e.project_key, e.kind, e.category, e.content, e.created_at, e.updated_at, ' +
        'COUNT(DISTINCT u.session_id) AS used_count, MAX(u.used_at) AS last_used_at ' +
        'FROM memory_entries e LEFT JOIN memory_usage u ON u.entry_id = e.id ' +
        'WHERE e.scope = ? AND e.project_key = ? AND e.kind = ? AND e.content = ? GROUP BY e.id'
    )
    .get(scope, projectKey, kind, content) as Row | undefined
}

/**
 * 新增或编辑条目；同分组下正文完全相同的条目视为重复，直接复用已有条目。
 *
 * 新增与编辑都不因正文长度或条目数量被拒绝（超长/超量交给人或 AI 在精简流程中处理），
 * 只保留空正文、类型、scope/kind、归属与项目层校验。
 *
 * 编辑默认只改 category / content / updated_at，保留条目原归属：
 * 调用方传错 workDir 时条目不会“搬家”成另一个项目看不见的孤儿。
 * 只有显式 moveScope 时才采用请求里的 scope / kind。
 */
export function upsertMemoryEntry(
  globalDir: string,
  workDir: string,
  input: MemoryEntryInput
): { ok: true; entry: MemoryEntry } | { ok: false; code: 'NOT_FOUND' | 'BAD_REQUEST' | 'MEMORY_WRITE_FAILED'; message: string } {
  const db = openDb(globalDir)
  if (!db) return { ok: false, code: 'MEMORY_WRITE_FAILED', message: '长期记忆库不可用' }
  // 入参类型守卫：id / category 非字符串属于调用方错误，不能静默改写成分组或误判 NOT_FOUND
  if (input.id != null && typeof input.id !== 'string') {
    return { ok: false, code: 'BAD_REQUEST', message: '条目的 id 必须是字符串' }
  }
  if (input.category != null && typeof input.category !== 'string') {
    return { ok: false, code: 'BAD_REQUEST', message: '条目的 category 必须是字符串' }
  }
  const content = normalizeEntryContent(input.content)
  // 正文缺失或类型不对属于调用方入参错误，必须回 BAD_REQUEST，不能当成写库失败。
  // 这里不校验长度与数量：新增/编辑一律放行，超限由人或 AI 在精简流程中处理。
  if (!content) return { ok: false, code: 'BAD_REQUEST', message: '条目正文不能为空或格式不正确' }
  try {
    const now = Date.now()
    if (input.id) {
      const existing = findById(db, input.id)
      if (!existing) return { ok: false, code: 'NOT_FOUND', message: '条目不存在或已被删除' }
      // 默认沿用原归属；moveScope 时才采用请求里的 scope/kind
      const scope: MemoryScope = input.moveScope ? input.scope : (existing.scope as MemoryScope)
      const kind: MemoryEntryKind = input.moveScope ? input.kind : (existing.kind as MemoryEntryKind)
      const projectKey = scope === 'project' ? projectKeyOf(workDir) : ''
      if (kind === 'user' && scope !== 'global') {
        return { ok: false, code: 'BAD_REQUEST', message: '用户画像只能存在全局层' }
      }
      // 全局规则层已移除：防错规则只能挂在项目下
      if (kind === 'pitfall' && scope === 'global') {
        return { ok: false, code: 'BAD_REQUEST', message: '防错规则只能存在项目层' }
      }
      if (scope === 'project' && !projectKey) {
        return { ok: false, code: 'BAD_REQUEST', message: '项目条目缺少 workDir' }
      }
      // 编辑时省略 category 沿用原分组：调用方只改正文不该被静默改成默认分组
      const inputCategory = typeof input.category === 'string' ? input.category.trim() : ''
      const category = inputCategory ? normalizeEntryCategory(kind, inputCategory) : existing.category
      db.prepare(
        'UPDATE memory_entries SET scope = ?, project_key = ?, kind = ?, category = ?, content = ?, updated_at = ? WHERE id = ?'
      ).run(scope, projectKey, kind, category, content, now, input.id)
      return { ok: true, entry: toEntry(findById(db, input.id)!) }
    }
    if (input.kind === 'user' && input.scope !== 'global') {
      return { ok: false, code: 'BAD_REQUEST', message: '用户画像只能存在全局层' }
    }
    if (input.kind === 'pitfall' && input.scope === 'global') {
      return { ok: false, code: 'BAD_REQUEST', message: '防错规则只能存在项目层' }
    }
    const scope = input.scope
    const kind = input.kind
    const projectKey = scope === 'project' ? projectKeyOf(workDir) : ''
    if (scope === 'project' && !projectKey) {
      return { ok: false, code: 'BAD_REQUEST', message: '项目条目缺少 workDir' }
    }
    const category = normalizeEntryCategory(kind, input.category)
    const duplicate = findByContent(db, scope, projectKey, kind, content)
    if (duplicate) {
      db.prepare('UPDATE memory_entries SET category = ?, updated_at = ? WHERE id = ?').run(
        category,
        now,
        duplicate.id
      )
      return { ok: true, entry: toEntry(findById(db, duplicate.id)!) }
    }
    const id = newEntryId(kind, db)
    db.prepare(
      'INSERT INTO memory_entries(id, scope, project_key, kind, category, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, scope, projectKey, kind, category, content, now, now)
    return { ok: true, entry: toEntry(findById(db, id)!) }
  } catch (error) {
    return {
      ok: false,
      code: 'MEMORY_WRITE_FAILED',
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

/** 删除条目；使用记录一并清掉，避免优化统计里出现幽灵条目 */
export function deleteMemoryEntry(globalDir: string, id: string): { ok: boolean; message?: string } {
  const db = openDb(globalDir)
  if (!db) return { ok: false, message: '长期记忆库不可用' }
  try {
    const existing = findById(db, id)
    if (!existing) return { ok: false, message: '条目不存在或已被删除' }
    const run = db.transaction(() => {
      db.prepare('DELETE FROM memory_usage WHERE entry_id = ?').run(id)
      db.prepare('DELETE FROM memory_entries WHERE id = ?').run(id)
    })
    run()
    return { ok: true }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 整组替换某个 scope + kind 下的条目（CLI 精简回写用）。
 * 保留提交里带 id 的旧条目及其使用次数；同正文的旧条目按内容吸附；未出现的旧条目删除。
 *
 * 安全阀：空提交、全部正文为空、以及一次删除超过一半旧条目时都要求显式确认，
 * 防止字段名写错或 GET 失败后误传空对象就把整组规则清空。
 * 这些安全阀只属于精简回写，不影响 upsertMemoryEntry 的新增/编辑。
 */
export function replaceMemoryEntries(
  globalDir: string,
  workDir: string,
  scope: MemoryScope,
  kind: MemoryEntryKind,
  inputs: MemoryEntryInput[],
  options: { confirmDeleteAll?: boolean; confirmLargeDelete?: boolean } = {}
): MemoryEntryReplaceResult {
  const db = openDb(globalDir)
  if (!db) return { ok: false, count: 0, code: 'MEMORY_WRITE_FAILED', message: '长期记忆库不可用' }
  if (kind === 'user' && scope !== 'global') {
    return { ok: false, count: 0, code: 'BAD_REQUEST', message: '用户画像只能存在全局层' }
  }
  // 全局规则层已移除：整组替换只对项目防错规则开放
  if (kind === 'pitfall' && scope === 'global') {
    return { ok: false, count: 0, code: 'BAD_REQUEST', message: '防错规则只能存在项目层' }
  }
  if (inputs.length > REPLACE_MAX_ENTRIES) {
    return { ok: false, count: 0, code: 'BAD_REQUEST', message: `单次最多提交 ${REPLACE_MAX_ENTRIES} 条条目` }
  }
  const projectKey = scope === 'project' ? projectKeyOf(workDir) : ''
  if (scope === 'project' && !projectKey) {
    return { ok: false, count: 0, code: 'NO_WORKDIR', message: '项目条目缺少 workDir' }
  }
  const oldRows = db
    .prepare(
      'SELECT id, scope, project_key, kind, category, content, created_at, updated_at FROM memory_entries WHERE scope = ? AND project_key = ? AND kind = ? ORDER BY created_at ASC'
    )
    .all(scope, projectKey, kind) as Row[]

  // 先在内存里算出保留/删除计划，全部校验通过后再动数据库
  // bridge 透传的 JSON 不受类型约束：条目不是对象、content/category 不是字符串时必须
  // 整单拒绝（BAD_REQUEST），既不能抛异常变 500，也不能静默跳过导致整组替换丢条目
  const normalized: { id?: string; category: string; content: string }[] = []
  for (const raw of inputs as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, count: 0, code: 'BAD_REQUEST', message: 'entries 里的条目必须是对象，且 content 为字符串' }
    }
    const item = raw as Record<string, unknown>
    if (typeof item.content !== 'string') {
      return { ok: false, count: 0, code: 'BAD_REQUEST', message: 'entries 里的条目缺少字符串类型的 content，已拒绝替换' }
    }
    if (item.id != null && typeof item.id !== 'string') {
      return { ok: false, count: 0, code: 'BAD_REQUEST', message: '条目的 id 必须是字符串' }
    }
    if (item.category != null && typeof item.category !== 'string') {
      return { ok: false, count: 0, code: 'BAD_REQUEST', message: '条目的 category 必须是字符串' }
    }
    const content = normalizeEntryContent(item.content)
    if (!content) continue
    if (content.length > REPLACE_CONTENT_MAX) {
      return {
        ok: false,
        count: 0,
        code: 'BAD_REQUEST',
        message: `条目正文过长（上限 ${REPLACE_CONTENT_MAX} 字）：${content.slice(0, 20)}…`
      }
    }
    normalized.push({
      id: item.id as string | undefined,
      category: normalizeEntryCategory(kind, item.category),
      content
    })
  }
  if (normalized.length === 0) {
    if (inputs.length > 0) {
      return { ok: false, count: 0, code: 'BAD_REQUEST', message: '提交里没有有效条目（缺正文或字段名不对），已拒绝替换' }
    }
    if (oldRows.length > 0 && options.confirmDeleteAll !== true) {
      return {
        ok: false,
        count: 0,
        code: 'BAD_REQUEST',
        message: `entries 为空会清空整组 ${oldRows.length} 条规则；确需清空请显式传 confirmDeleteAll=true`
      }
    }
  }
  const byId = new Map(oldRows.map((row) => [row.id, row]))
  const byContent = new Map(oldRows.map((row) => [row.content, row]))
  const kept = new Set<string>()
  // 提交里可能有同正文的重复项：库里没有唯一约束，不去重会写进两条一模一样的规则
  const plannedContents = new Set<string>()
  const planned: { target?: Row; category: string; content: string }[] = []
  for (const input of normalized) {
    const sameId = input.id ? byId.get(input.id) : undefined
    const sameContent = byContent.get(input.content)
    const target = sameId || sameContent
    if (target && !kept.has(target.id)) {
      kept.add(target.id)
      plannedContents.add(input.content)
      planned.push({ target, category: input.category, content: input.content })
    } else if (!target && !plannedContents.has(input.content)) {
      plannedContents.add(input.content)
      planned.push({ category: input.category, content: input.content })
    }
  }
  const deleted = oldRows.filter((row) => !kept.has(row.id)).length
  // confirmDeleteAll 是「清空整组」的显式授权，本身就包含删除过半；不能再要求额外传 confirmLargeDelete
  const clearingAll = inputs.length === 0 && options.confirmDeleteAll === true
  if (oldRows.length > 0 && deleted / oldRows.length > 0.5 && options.confirmLargeDelete !== true && !clearingAll) {
    return {
      ok: false,
      count: 0,
      code: 'BAD_REQUEST',
      message: `本次会删除 ${deleted}/${oldRows.length} 条（超过一半）；确需这样做请显式传 confirmLargeDelete=true`
    }
  }

  try {
    const now = Date.now()
    const run = db.transaction(() => {
      const insert = db.prepare(
        'INSERT INTO memory_entries(id, scope, project_key, kind, category, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      const update = db.prepare('UPDATE memory_entries SET category = ?, content = ?, updated_at = ? WHERE id = ?')
      for (const item of planned) {
        if (item.target) update.run(item.category, item.content, now, item.target.id)
        else insert.run(newEntryId(kind, db), scope, projectKey, kind, item.category, item.content, now, now)
      }
      const remove = db.prepare('DELETE FROM memory_entries WHERE id = ?')
      const clearUsage = db.prepare('DELETE FROM memory_usage WHERE entry_id = ?')
      for (const row of oldRows) {
        if (kept.has(row.id)) continue
        clearUsage.run(row.id)
        remove.run(row.id)
      }
    })
    run()
    return { ok: true, count: planned.length, deleted }
  } catch (error) {
    return { ok: false, count: 0, message: error instanceof Error ? error.message : String(error) }
  }
}

export interface MemoryUsageInput {
  entryId?: string
  scope?: MemoryScope
  kind?: MemoryEntryKind
  content: string
  note?: string
}

/** 一次使用记录回写的结果：命中的条目与没能匹配的原始输入 */
export interface MemoryUsageResult {
  matched: string[]
  unmatched: MemoryUsageInput[]
  /** 本次没有写入新记录（used 为空或全不命中），旧使用记录被原样保留 */
  retained: boolean
}

export interface MemoryUsageOptions {
  /** 记录来源：自主评价（self）与会话总结（summary）分开保存，互不覆盖 */
  source?: MemoryFeedbackSource
  /** 显式清空该来源在本会话下的旧记录；仅用于纠错，缺省一律不删 */
  overwrite?: boolean
}

/** 回查候选顺序：显式 id → 提示的 scope/kind → 项目规则 → 全局画像 */
function findUsageTarget(
  db: SqliteDb,
  workDir: string,
  item: MemoryUsageInput,
  content: string
): Row | undefined {
  const projectKey = projectKeyOf(workDir)
  if (item.entryId) {
    const byId = findById(db, item.entryId)
    // 归属校验：项目条目只能被当前项目使用，避免别的项目 id 串进来把次数记到别处
    if (byId && (byId.scope === 'global' || byId.project_key === projectKey)) return byId
  }
  if (!content) return undefined
  if (item.scope && item.kind) {
    const scope = item.scope
    const key = scope === 'project' ? projectKey : ''
    const hit = findByContent(db, scope, key, item.kind, content)
    if (hit) return hit
  }
  return (
    findByContent(db, 'project', projectKey, 'pitfall', content) ||
    findByContent(db, 'global', '', 'user', content)
  )
}

/**
 * 记录一次「本轮用到」：同一会话对同一条目只算一次（覆盖时间与说明）。
 *
 * 只有本轮确实命中、或调用方显式传 overwrite 时，才回收该来源在本会话下的旧记录。
 * 总结流程里 AI 漏填 used 是常态，无条件「先删后插」会把自主评价记下的使用次数清零，
 * 直接击穿按使用次数精简的数据基础；全不命中时保留旧记录，只回 unmatched 让调用方提示。
 * aliases 是同一段对话在其它命名空间的 id（终端 id、原生 id），一并回收才能保证同一会话只有一份。
 *
 * 非 overwrite 时绝不能按 session 整段删：同一长会话会多次提交评价，
 * 第二轮没列出的条目如果被删，第一轮的使用事实就丢了（usedCount 低估，按次数精简会删掉仍在用的规则）。
 * 因此只回收「本轮明确写出的 entry_id × 别名会话」的旧行，未列出的条目原样保留。
 */
export function recordMemoryUsage(
  globalDir: string,
  workDir: string,
  sessionId: string,
  used: MemoryUsageInput[],
  aliases: string[] = [],
  options: MemoryUsageOptions = {}
): MemoryUsageResult {
  const db = openDb(globalDir)
  if (!db || !sessionId.trim()) return { matched: [], unmatched: [], retained: true }
  const source: MemoryFeedbackSource = options.source === 'summary' ? 'summary' : 'self'
  const matched: string[] = []
  const unmatched: MemoryUsageInput[] = []
  try {
    const hits = used.map((item) => {
      const content = normalizeEntryContent(item.content || '')
      const hit = findUsageTarget(db, workDir, item, content)
      if (!hit) {
        unmatched.push(item)
        return undefined
      }
      if (!matched.includes(hit.id)) matched.push(hit.id)
      return { hit, note: item.note?.trim() || null }
    })
    const written = hits.filter((item): item is { hit: Row; note: string | null } => !!item)
    // 没有可写内容、又不是显式纠错：旧记录必须原样保留
    if (written.length === 0 && options.overwrite !== true) {
      return { matched, unmatched, retained: true }
    }
    const run = db.transaction(() => {
      const ids = Array.from(new Set([sessionId, ...aliases].map((id) => id.trim()).filter(Boolean)))
      // 只回收同一来源的记录：总结不能覆盖「干活时用到」，反之亦然
      if (options.overwrite === true) {
        // 显式纠错：整段清空该来源在本会话下的旧记录，以本次提交为准
        db.prepare(
          `DELETE FROM memory_usage WHERE source = ? AND session_id IN (${ids.map(() => '?').join(',')})`
        ).run(source, ...ids)
      } else {
        const writtenIds = Array.from(new Set(written.map((item) => item.hit.id)))
        // 只删本轮写到的条目：未列出的条目属于上一轮已生效的事实，必须留到下次
        db.prepare(
          `DELETE FROM memory_usage WHERE source = ? AND session_id IN (${ids.map(() => '?').join(',')}) ` +
            `AND entry_id IN (${writtenIds.map(() => '?').join(',')})`
        ).run(source, ...ids, ...writtenIds)
      }
      const insert = db.prepare(
        'INSERT INTO memory_usage(entry_id, session_id, source, used_at, note) VALUES (?, ?, ?, ?, ?) ' +
          'ON CONFLICT(entry_id, session_id, source) DO UPDATE SET used_at = excluded.used_at, note = excluded.note'
      )
      const now = Date.now()
      for (const item of written) insert.run(item.hit.id, sessionId, source, now, item.note)
    })
    run()
  } catch (error) {
    console.error('长期记忆使用记录写入失败', error)
    return { matched, unmatched, retained: true }
  }
  return { matched, unmatched, retained: false }
}

/** 按分组渲染 Markdown：快照、/memory/context 与镜像导出共用 */
export function renderEntriesMarkdown(entries: MemoryEntry[], kind: MemoryEntryKind): string {
  const title = kind === 'pitfall' ? '# 踩坑与防错铁律 (PITFALLS)' : '# 用户画像 (User Profile)'
  const groups = new Map<string, MemoryEntry[]>()
  for (const entry of entries) {
    const list = groups.get(entry.category) ?? []
    list.push(entry)
    groups.set(entry.category, list)
  }
  const lines = [title, '']
  for (const [category, list] of groups) {
    lines.push(`## ${category}`)
    for (const entry of list) lines.push(`- ${entry.content}`)
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

/** 镜像导出范围：只导出指定组，避免把未完成迁移的组用空内容覆盖 */
export interface MemoryMirrorGroups {
  globalUser: boolean
  projectPitfall: boolean
}

/**
 * 导出 Markdown 镜像（仅供人查看、全文检索与回滚），数据库才是唯一数据源。
 * 导出失败只记日志：不能因为写不了备份文件就让一次成功的入库变成失败。
 *
 * 不传 groups 时按 mirrorReady（只读投影）逐组过滤：导入完成、未被冲突阻断，
 * 且「库内有条目 或 曾成功导出过镜像」的组才允许重写。写操作后的无参导出因此不会
 * 绕过守卫：待导入 / 冲突阻断的原文件保持原样。
 */
export function exportMemoryMirror(
  globalDir: string,
  projectDir?: string,
  workDir?: string,
  groups?: MemoryMirrorGroups
): void {
  const db = openDb(globalDir)
  if (!db) return
  const projectKey = projectDir && workDir ? projectKeyOf(workDir) : ''
  const ready: MemoryMirrorGroups = groups ?? {
    globalUser: mirrorReady(db, 'global', '', 'user'),
    projectPitfall: !!projectKey && mirrorReady(db, 'project', projectKey, 'pitfall')
  }
  // 每个文件独立容错：一个文件被占用不能连累另外两组镜像。
  // 写入成功后记录正文哈希与「曾导出」标记：前者判定文件是否本库写的，后者只写不清，
  // 保证用户清空规则后，即使经历读失败/空文件也不会把外部旧文件误当首次导入。
  const writeMirror = (path: string, text: string, hashKey: string, everKey: string): void => {
    try {
      writeFileAtomic(path, text)
      metaSet(db, hashKey, hashText(text))
      metaSet(db, everKey, '1')
    } catch (error) {
      console.error(`长期记忆镜像导出失败：${path}`, error)
    }
  }
  try {
    const allEntries = listMemoryEntries(globalDir, workDir || '')
    if (allEntries) {
      const userEntries = allEntries.filter((entry) => entry.scope === 'global' && entry.kind === 'user')
      const projectEntries = projectDir && workDir
        ? allEntries.filter((entry) => entry.scope === 'project' && entry.kind === 'pitfall')
        : []
      const note = '> 本文件由 MyClis 长期记忆库自动导出，仅作备份与检索；修改请走记忆页或 Bridge 条目接口。\n\n'
      const mirrorText = (text: string): string => text.replace('# ', `${note}# `)
      if (ready.globalUser) {
        const text = mirrorText(renderEntriesMarkdown(userEntries, 'user'))
        writeMirror(
          join(globalDir, 'USER.md'),
          text,
          mirrorHashKeyOf('global', '', 'user'),
          everMirroredKeyOf('global', '', 'user')
        )
      }
      if (projectDir && workDir && ready.projectPitfall) {
        const projectText = renderEntriesMarkdown(projectEntries, 'pitfall').replace(
          '# 踩坑与防错铁律 (PITFALLS)',
          '# 项目踩坑与防错规则 (Project PITFALLS)'
        )
        const text = mirrorText(projectText)
        writeMirror(
          join(projectDir, 'PITFALLS.md'),
          text,
          mirrorHashKeyOf('project', projectKey, 'pitfall'),
          everMirroredKeyOf('project', projectKey, 'pitfall')
        )
      }
    }
  } catch (error) {
    console.error('长期记忆镜像导出失败', error)
  }
}

/** 库不可用时退回解析 Markdown：与迁移解析同口径，保证页面与快照不至于整块空白 */
export function legacyEntriesFromFiles(
  globalDir: string,
  projectDir: string,
  workDir: string
): MemoryEntry[] {
  const now = new Date().toISOString()
  const make = (scope: MemoryScope, kind: MemoryEntryKind, filePath: string): MemoryEntry[] =>
    parseMarkdownEntries(readTextOrEmpty(filePath), kind).entries.map((item, index) => ({
      id: `legacy-${scope}-${kind}-${index}`,
      scope,
      kind,
      category: item.category,
      content: item.content,
      usedCount: 0,
      createdAt: now,
      updatedAt: now
    }))
  const entries = [
    ...make('global', 'user', join(globalDir, 'USER.md')),
    ...(projectDir && workDir ? make('project', 'pitfall', join(projectDir, 'PITFALLS.md')) : [])
  ]
  return entries
}
