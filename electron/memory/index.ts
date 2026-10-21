// 长期记忆检索索引（SQLite FTS5）
//
// 只解决一件事：任务归档和规则变多以后，逐文件 includes 既慢又只回文件开头。
// 索引是纯派生数据：删掉 index.db 不影响任何记忆内容，查询失败自动退回原扫描。
//
// 注意：better-sqlite3 是同步 API，默认 busy timeout 5 秒会把主线程硬卡住。
// 这里用 timeout: 0，遇到锁冲突立即失败并降级，绝不让窗口卡死。
import { createHash } from 'crypto'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { basename, join } from 'path'
import type { AppConfig } from '../../shared/types'
import { getProjectFolderSlug, resolveGlobalMemoryDir, resolveProjectMemoryDir } from './paths'

type SqliteDb = import('better-sqlite3').Database

/** 全局记忆在索引里的归属键（项目键用目录 slug） */
const GLOBAL_KEY = '__global__'
const DB_NAME = 'index.db'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS docs_project ON docs(project_key, path);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(title, body, tokenize='trigram');
CREATE TABLE IF NOT EXISTS files (
  project_key TEXT NOT NULL,
  path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(project_key, path)
);
`

/** 进程内复用同一个连接；路径变化（切换数据目录）时重开 */
let cached: { path: string; db: SqliteDb } | undefined

function openDb(path: string): SqliteDb | undefined {
  if (cached?.path === path) return cached.db
  try {
    const Database = require('better-sqlite3') as typeof import('better-sqlite3')
    const db = new Database(path, { timeout: 0 })
    db.pragma('journal_mode = WAL')
    db.exec(SCHEMA)
    cached = { path, db }
    return db
  } catch {
    return undefined
  }
}

function readSafe(path: string): string {
  try {
    return readFileSync(path, 'utf-8')
  } catch {
    return ''
  }
}

function hashOf(text: string): string {
  return createHash('sha1').update(text, 'utf-8').digest('hex')
}

/** 把一份记忆文件切成可检索的小块：规则按条目、任务按二级标题 */
function chunkOf(kind: string, filePath: string, text: string): { title: string; body: string }[] {
  const name = basename(filePath)
  if (kind === 'task') {
    const parts = text.split(/^##\s+/m).map((part) => part.trim()).filter(Boolean)
    if (parts.length === 0) return text.trim() ? [{ title: name, body: text.trim() }] : []
    return parts.map((part) => {
      const firstLine = part.split('\n')[0]?.trim() || name
      return { title: `${name} / ${firstLine}`, body: part }
    })
  }

  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const out: { title: string; body: string }[] = []
  let category = name
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('## ')) {
      category = trimmed.slice(3).trim() || name
      continue
    }
    if (trimmed.startsWith('- ')) out.push({ title: category, body: trimmed })
  }
  // 画像模板没有条目时不要退化成「整篇模板」索引，那只会给检索添噪声
  if (kind === 'user') return out
  return out.length > 0 ? out : (text.trim() ? [{ title: name, body: text.trim() }] : [])
}

/** 清掉某个文件在索引里的全部痕迹（文件删除、变空、重建时都用它） */
function dropFileDocs(db: SqliteDb, projectKey: string, filePath: string): void {
  db.prepare('DELETE FROM docs_fts WHERE rowid IN (SELECT id FROM docs WHERE project_key = ? AND path = ?)').run(projectKey, filePath)
  db.prepare('DELETE FROM docs WHERE project_key = ? AND path = ?').run(projectKey, filePath)
  db.prepare('DELETE FROM files WHERE project_key = ? AND path = ?').run(projectKey, filePath)
}

/** 重建单个文件的索引；内容未变时直接跳过 */
function indexFile(db: SqliteDb, projectKey: string, kind: string, filePath: string): number {
  const text = readSafe(filePath)
  if (!text.trim()) {
    dropFileDocs(db, projectKey, filePath)
    return 0
  }
  const hash = hashOf(text)
  const known = db.prepare('SELECT content_hash FROM files WHERE project_key = ? AND path = ?').get(projectKey, filePath) as
    | { content_hash: string }
    | undefined
  if (known?.content_hash === hash) return 0

  const transaction = db.transaction(() => {
    dropFileDocs(db, projectKey, filePath)
    const insertDoc = db.prepare(
      'INSERT INTO docs(project_key, kind, path, title, body, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    const insertFts = db.prepare('INSERT INTO docs_fts(rowid, title, body) VALUES (?, ?, ?)')
    const now = Date.now()
    for (const chunk of chunkOf(kind, filePath, text)) {
      const info = insertDoc.run(projectKey, kind, filePath, chunk.title, chunk.body, now)
      insertFts.run(info.lastInsertRowid, chunk.title, chunk.body)
    }
    db.prepare(
      'INSERT INTO files(project_key, path, content_hash, updated_at) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT(project_key, path) DO UPDATE SET content_hash = excluded.content_hash, updated_at = excluded.updated_at'
    ).run(projectKey, filePath, hash, now)
  })
  transaction()
  return 1
}

/** 收集要索引的文件：全局规则/画像 + 当前项目规则/任务归档 */
function collectFiles(cfg: AppConfig, workDir: string): { projectKey: string; kind: string; path: string }[] {
  const globalDir = resolveGlobalMemoryDir(cfg)
  const projectDir = workDir ? resolveProjectMemoryDir(cfg, workDir) : ''
  const out: { projectKey: string; kind: string; path: string }[] = [
    { projectKey: GLOBAL_KEY, kind: 'pitfall', path: join(globalDir, 'PITFALLS.md') },
    { projectKey: GLOBAL_KEY, kind: 'user', path: join(globalDir, 'USER.md') }
  ]
  if (projectDir) {
    const projectKey = getProjectFolderSlug(workDir)
    out.push({ projectKey, kind: 'pitfall', path: join(projectDir, 'PITFALLS.md') })
    const tasksDir = join(projectDir, 'tasks')
    if (existsSync(tasksDir)) {
      for (const name of readdirSync(tasksDir)) {
        if (name.endsWith('.md') && name !== 'INDEX.md') {
          out.push({ projectKey, kind: 'task', path: join(tasksDir, name) })
        }
      }
    }
  }
  return out
}

/** 增量补索引；返回本次更新的文件数与文档总数 */
export function ensureMemoryIndex(cfg: AppConfig, workDir: string): { ok: boolean; updated: number; docs: number; path: string } {
  const path = join(resolveGlobalMemoryDir(cfg), DB_NAME)
  const db = openDb(path)
  if (!db) return { ok: false, updated: 0, docs: 0, path }
  let updated = 0
  try {
    // 文件被删除或改名后，files 表里的旧行会让索引永远留着已经不存在的内容
    const projectKey = workDir ? getProjectFolderSlug(workDir) : ''
    const known = db.prepare('SELECT project_key, path FROM files WHERE project_key IN (?, ?)').all(
      GLOBAL_KEY,
      projectKey
    ) as { project_key: string; path: string }[]
    for (const row of known) {
      if (!existsSync(row.path)) {
        dropFileDocs(db, row.project_key, row.path)
        updated += 1
      }
    }
    for (const file of collectFiles(cfg, workDir)) {
      if (!existsSync(file.path)) continue
      updated += indexFile(db, file.projectKey, file.kind, file.path)
    }
    const docs = (db.prepare('SELECT COUNT(*) AS n FROM docs').get() as { n: number }).n
    return { ok: true, updated, docs, path }
  } catch {
    return { ok: false, updated, docs: 0, path }
  }
}

/** 索引状态：页面展示与「重建索引」使用 */
export function memoryIndexStatus(cfg: AppConfig, workDir: string): {
  ok: boolean
  docs: number
  files: number
  path: string
  updatedAt: number
} {
  const path = join(resolveGlobalMemoryDir(cfg), DB_NAME)
  const db = openDb(path)
  if (!db) return { ok: false, docs: 0, files: 0, path, updatedAt: 0 }
  try {
    const projectKey = workDir ? getProjectFolderSlug(workDir) : ''
    const docs = (db.prepare('SELECT COUNT(*) AS n FROM docs WHERE project_key IN (?, ?)').get(GLOBAL_KEY, projectKey) as { n: number }).n
    const files = (db.prepare('SELECT COUNT(*) AS n FROM files WHERE project_key IN (?, ?)').get(GLOBAL_KEY, projectKey) as { n: number }).n
    const updated = (db.prepare('SELECT MAX(updated_at) AS t FROM files WHERE project_key IN (?, ?)').get(GLOBAL_KEY, projectKey) as { t: number | null }).t ?? 0
    return { ok: true, docs, files, path, updatedAt: updated }
  } catch {
    return { ok: false, docs: 0, files: 0, path, updatedAt: 0 }
  }
}

/** 清掉当前项目（含全局）的索引后全量重建；不动其它项目 */
export function rebuildMemoryIndex(cfg: AppConfig, workDir: string): { ok: boolean; docs: number; updated: number; path: string } {
  const path = join(resolveGlobalMemoryDir(cfg), DB_NAME)
  const db = openDb(path)
  if (!db) return { ok: false, docs: 0, updated: 0, path }
  try {
    const projectKey = workDir ? getProjectFolderSlug(workDir) : ''
    db.prepare('DELETE FROM docs_fts WHERE rowid IN (SELECT id FROM docs WHERE project_key IN (?, ?))').run(GLOBAL_KEY, projectKey)
    db.prepare('DELETE FROM docs WHERE project_key IN (?, ?)').run(GLOBAL_KEY, projectKey)
    db.prepare('DELETE FROM files WHERE project_key IN (?, ?)').run(GLOBAL_KEY, projectKey)
  } catch {
    return { ok: false, docs: 0, updated: 0, path }
  }
  const result = ensureMemoryIndex(cfg, workDir)
  return { ok: result.ok, docs: result.docs, updated: result.updated, path }
}

export interface IndexedHit {
  source: string
  file: string
  matchText: string
  kind: 'pitfall' | 'user' | 'task'
  score: number
}

const KIND_LABEL: Record<string, string> = { pitfall: '防错规则', user: '用户画像', task: '任务归档' }

/** 查询索引；短查询（<3 字）退化为 LIKE，索引不可用时返回 undefined 由调用方降级扫描 */
export function searchMemoryFts(
  cfg: AppConfig,
  workDir: string,
  query: string,
  limit = 10
): { engine: 'fts'; results: IndexedHit[] } | undefined {
  const q = query.trim()
  if (!q) return { engine: 'fts', results: [] }
  // 与扫描路径同口径：单字查询回 10 条噪音比没有结果更糟，索引态和降级态必须一致
  if (Array.from(q).length < 2) return { engine: 'fts', results: [] }
  const ensured = ensureMemoryIndex(cfg, workDir)
  if (!ensured.ok) return undefined
  const db = openDb(ensured.path)
  if (!db) return undefined
  const projectKey = workDir ? getProjectFolderSlug(workDir) : ''
  try {
    if (Array.from(q).length < 3) {
      const like = `%${q.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`
      const rows = db
        .prepare(
          'SELECT kind, path, title, body FROM docs WHERE project_key IN (?, ?) AND (title LIKE ? ESCAPE \'\\\' OR body LIKE ? ESCAPE \'\\\') ORDER BY updated_at DESC LIMIT ?'
        )
        .all(GLOBAL_KEY, projectKey, like, like, limit) as { kind: string; path: string; title: string; body: string }[]
      return {
        engine: 'fts',
        results: rows.map((row) => ({
          source: `${KIND_LABEL[row.kind] ?? row.kind}: ${row.title}`,
          file: row.path,
          matchText: row.body.slice(0, 400),
          kind: row.kind as IndexedHit['kind'],
          score: 0
        }))
      }
    }
    const phrase = `"${q.replace(/"/g, '""')}"`
    const rows = db
      .prepare(
        'SELECT d.kind AS kind, d.path AS path, d.title AS title, ' +
          'snippet(docs_fts, 1, \'<<\', \'>>\', \'…\', 12) AS snip, bm25(docs_fts) AS score ' +
          'FROM docs_fts JOIN docs d ON d.id = docs_fts.rowid ' +
          'WHERE docs_fts MATCH ? AND d.project_key IN (?, ?) ORDER BY score LIMIT ?'
      )
      .all(phrase, GLOBAL_KEY, projectKey, limit) as {
      kind: string
      path: string
      title: string
      snip: string
      score: number
    }[]
    return {
      engine: 'fts',
      results: rows.map((row) => ({
        source: `${KIND_LABEL[row.kind] ?? row.kind}: ${row.title}`,
        file: row.path,
        matchText: row.snip || row.title,
        kind: row.kind as IndexedHit['kind'],
        score: row.score
      }))
    }
  } catch {
    return undefined
  }
}
