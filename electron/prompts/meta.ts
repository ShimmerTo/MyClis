import { randomBytes } from 'crypto'
import { mkdir, readFile } from 'fs/promises'
import { join } from 'path'
import type { PromptTag } from '../../shared/types'
import { getDataDirectory } from '../config/dataDirectory'
import { writeFileAtomic } from './atomicWrite'

/**
 * 知识元数据侧车：与 .history / .optimize 同级放在 prompts/ 下。
 * 文件名以点开头，safePromptName 禁止新建/改名/删除触到它，listPrompts 只收 .md，也不会列出来。
 */
const META_FILE = '.meta.json'
/** 写前备份名：保留上一份有效元数据，损坏或被误写时可手工找回 */
const META_BACKUP_FILE = '.meta.json.bak'
const META_VERSION = 2
/** 标签名长度上限：首页卡片与列表徽标都要放得下 */
const MAX_TAG_NAME_LENGTH = 24
const TAG_ID_PATTERN = /^tag_[a-z0-9]{12}$/

/** 单条知识的元数据：tagIds 为空表示未打标签 */
export interface PromptMetaItem {
  /** 所属标签 id（已去重、按标签表校验过） */
  tagIds: string[]
  updatedAt: number
}

/** 元数据整体结构：标签表 + 每份知识的标签归属 */
export interface PromptMetaMap {
  tags: PromptTag[]
  items: Record<string, PromptMetaItem>
}

/** 元数据与正文同在 prompts/ 目录：这里自己拼路径，避免反向 import store.ts 形成循环依赖 */
function promptDirectory(): string {
  return join(getDataDirectory(), 'prompts')
}

function metaPath(): string {
  return join(promptDirectory(), META_FILE)
}

/**
 * 标签名归一与校验：合并连续空白、去掉首尾空白；
 * 不允许控制字符与路径分隔符，避免标签名出现在文件名/路径语境里时产生歧义。
 */
export function normalizeTagName(raw: string): string {
  const value = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!value) throw new Error('标签名称不能为空')
  if ([...value].length > MAX_TAG_NAME_LENGTH) throw new Error(`标签名称不能超过 ${MAX_TAG_NAME_LENGTH} 个字符`)
  if (/[\u0000-\u001f<>/\\]/.test(value)) throw new Error('标签名称不能包含控制字符或 < > / \\')
  return value
}

/** 标签重名判断口径：忽略大小写（中文直接比较） */
function sameTagName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** 解析标签表：结构损坏的条目直接丢弃，不影响知识点列表加载 */
function parseTags(raw: unknown): PromptTag[] {
  if (!Array.isArray(raw)) return []
  const tags: PromptTag[] = []
  const names = new Set<string>()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as { id?: unknown; name?: unknown; createdAt?: unknown }
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (!TAG_ID_PATTERN.test(id)) continue
    let name: string
    try {
      name = normalizeTagName(typeof record.name === 'string' ? record.name : '')
    } catch {
      continue
    }
    if (tags.some((tag) => tag.id === id) || names.has(name.toLowerCase())) continue
    names.add(name.toLowerCase())
    tags.push({ id, name, createdAt: typeof record.createdAt === 'number' ? record.createdAt : 0 })
  }
  return tags
}

/** 解析每份知识的标签归属：只保留标签表里存在的 id，旧版保存的 workDir 等字段一律忽略 */
function parseItems(raw: unknown, tags: PromptTag[]): Record<string, PromptMetaItem> {
  const items: Record<string, PromptMetaItem> = {}
  if (!raw || typeof raw !== 'object') return items
  const known = new Set(tags.map((tag) => tag.id))
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as { tagIds?: unknown; updatedAt?: unknown }
    const tagIds = Array.isArray(record.tagIds)
      ? [...new Set(record.tagIds.filter((id): id is string => typeof id === 'string' && known.has(id)))]
      : []
    if (tagIds.length === 0) continue
    items[name] = { tagIds, updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0 }
  }
  return items
}

/**
 * 元数据读取三态：
 * - missing：文件不存在（首次使用或用户手工删除），按空表初始化是安全的
 * - invalid：文件存在但读不出来或结构损坏，此时任何写入都必须中止，否则会把用户标签整表覆盖
 * - ok：正常
 */
export type PromptMetaStatus = 'ok' | 'missing' | 'invalid'

/** 三态读取结果：invalid 带可读原因，ok 带原始文本供写前备份复用 */
export interface PromptMetaState {
  status: PromptMetaStatus
  map: PromptMetaMap
  raw?: string
  reason?: string
}

/** 空元数据表：每次返回新对象，避免调用方原地修改污染其它读取结果 */
function emptyMeta(): PromptMetaMap {
  return { tags: [], items: {} }
}

/** 错误转可读文本：非 Error 值（字符串、对象）也要能拼进提示 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 校验已解析的对象结构：根节点、tags、items 类型不符一律按损坏处理 */
function metaFromParsed(parsed: unknown): PromptMetaMap {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('根节点不是对象')
  const record = parsed as { tags?: unknown; items?: unknown }
  if (record.tags !== undefined && !Array.isArray(record.tags)) throw new Error('tags 字段不是数组')
  if (record.items !== undefined && (record.items === null || typeof record.items !== 'object' || Array.isArray(record.items))) {
    throw new Error('items 字段不是对象')
  }
  const tags = parseTags(record.tags)
  return { tags, items: parseItems(record.items, tags) }
}

/** 严格读取：区分文件不存在、内容损坏与正常三种情况，写路径只能用它做判断 */
export async function readPromptMetaState(): Promise<PromptMetaState> {
  let raw: string
  try {
    raw = await readFile(metaPath(), 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing', map: emptyMeta() }
    return { status: 'invalid', map: emptyMeta(), reason: `读取失败：${errorMessage(error)}` }
  }
  try {
    return { status: 'ok', map: metaFromParsed(JSON.parse(raw)), raw }
  } catch (error) {
    return { status: 'invalid', map: emptyMeta(), reason: `文件内容无法解析：${errorMessage(error)}` }
  }
}

/**
 * 宽松读取：供列表等展示路径使用。
 * 损坏时按无标签展示并记日志，绝不因为元数据问题让知识列表打不开；写入路径必须用严格版。
 */
export async function readPromptMeta(): Promise<PromptMetaMap> {
  const state = await readPromptMetaState()
  if (state.status === 'invalid') console.error(`知识元数据不可用，暂按无标签展示：${state.reason}`)
  return state.map
}

async function writePromptMeta(map: PromptMetaMap): Promise<void> {
  const dir = promptDirectory()
  await mkdir(dir, { recursive: true })
  const payload = { version: META_VERSION, tags: map.tags, items: map.items }
  await writeFileAtomic(metaPath(), JSON.stringify(payload, null, 2))
}

/**
 * 写前备份上一份有效元数据。
 * 备份失败就中止本次写入：没有回滚依据的覆盖一旦出问题就无法找回标签表。
 */
async function backupPromptMeta(raw: string): Promise<void> {
  try {
    await writeFileAtomic(join(promptDirectory(), META_BACKUP_FILE), raw)
  } catch (error) {
    throw new Error(`标签元数据备份失败，已阻止写入：${errorMessage(error)}`)
  }
}

/**
 * 元数据写入串行链：读-改-写必须排队，否则两次快速改名/改标签会互相覆盖对方的键。
 * 上一环失败不能阻断下一环，所以链本身永远 resolved。
 */
let chain: Promise<unknown> = Promise.resolve()

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task)
  chain = run.catch(() => undefined)
  return run
}

/**
 * 在队列内部重新读盘再合并：不允许调用方在入队前读，否则并发写仍会丢键。
 * 读取必须用严格版：只有「文件不存在」才允许按空表初始化，
 * 损坏或瞬时读失败一律抛错中止，宁可不写也不能把整张标签表覆盖成空。
 */
function updateMeta<T>(mutate: (map: PromptMetaMap) => T): Promise<T> {
  return enqueue(async () => {
    const state = await readPromptMetaState()
    if (state.status === 'invalid') {
      throw new Error(
        `标签数据暂不可用，本次写入已阻止（原文件未改动），请检查 prompts/${META_FILE}：${state.reason}`
      )
    }
    const map = state.map
    const result = mutate(map)
    if (state.status === 'ok' && state.raw !== undefined) await backupPromptMeta(state.raw)
    await writePromptMeta(map)
    return result
  })
}

/** 生成标签 id：固定前缀 + 12 位十六进制，既能被解析校验，也不会撞上文件名 */
function newTagId(existing: Set<string>): string {
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = `tag_${randomBytes(6).toString('hex')}`
    if (!existing.has(id)) return id
  }
  throw new Error('标签标识生成失败，请重试')
}

/** 列出全部标签（按创建时间升序；创建时间相同按名称） */
export async function listPromptTags(): Promise<PromptTag[]> {
  const map = await readPromptMeta()
  return [...map.tags].sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name, 'zh-CN'))
}

/** 新建标签：名称归一后全局唯一；返回完整标签对象 */
export async function createPromptTag(rawName: string): Promise<PromptTag> {
  const name = normalizeTagName(rawName)
  return updateMeta((map) => {
    if (map.tags.some((tag) => sameTagName(tag.name, name))) throw new Error(`标签已存在：${name}`)
    const tag: PromptTag = { id: newTagId(new Set(map.tags.map((item) => item.id))), name, createdAt: Date.now() }
    map.tags.push(tag)
    return tag
  })
}

/** 标签改名：id 不变，文档归属不受影响；重名（忽略大小写）拒绝 */
export async function renamePromptTag(payload: { id: string; name: string }): Promise<PromptTag> {
  const name = normalizeTagName(payload.name)
  return updateMeta((map) => {
    const tag = map.tags.find((item) => item.id === payload.id)
    if (!tag) throw new Error('标签不存在或已被删除')
    if (map.tags.some((item) => item.id !== tag.id && sameTagName(item.name, name))) {
      throw new Error(`标签已存在：${name}`)
    }
    tag.name = name
    return tag
  })
}

/** 删除标签：同步清掉所有文档上的归属，文档文件本身不动 */
export async function deletePromptTag(id: string): Promise<void> {
  await updateMeta((map) => {
    const index = map.tags.findIndex((tag) => tag.id === id)
    if (index < 0) throw new Error('标签不存在或已被删除')
    map.tags.splice(index, 1)
    for (const [name, item] of Object.entries(map.items)) {
      const tagIds = item.tagIds.filter((tagId) => tagId !== id)
      if (tagIds.length > 0) item.tagIds = tagIds
      else delete map.items[name]
    }
  })
}

/**
 * 设置某份知识的标签集合：过滤未知 id、去重；空集合表示未打标签。
 * 返回本次实际生效的标签，调用方直接用它刷新界面，不要再读一次盘（损坏时会读到空表）。
 */
export async function setPromptTags(name: string, tagIds: string[]): Promise<PromptTag[]> {
  return updateMeta((map) => {
    const known = new Map(map.tags.map((tag) => [tag.id, tag]))
    const next = [...new Set(tagIds.filter((id) => known.has(id)))]
    if (next.length === 0) delete map.items[name]
    else map.items[name] = { tagIds: next, updatedAt: Date.now() }
    return next.map((id) => known.get(id) as PromptTag)
  })
}

/**
 * 新建知识后同步一次标签：知识文件已经创建成功，不能因此报新建失败。
 * 返回是否写入成功，由调用方决定是否在界面上提示「已创建但标签未写入」。
 */
export async function syncPromptTags(name: string, tagIds: string[]): Promise<boolean> {
  try {
    await setPromptTags(name, tagIds)
    return true
  } catch (error) {
    console.error('知识标签写入失败', error)
    return false
  }
}

/**
 * 改名后迁移键：仅大小写变化也要重写键名（Windows 上文件是同一个，键却对不上）。
 * 失败必须抛给调用方：文件已经改名成功，标签归属没迁过去用户只会看到「未打标签」。
 */
export async function renamePromptMeta(from: string, to: string): Promise<void> {
  if (from === to) return
  await updateMeta((map) => {
    const entry = map.items[from]
    delete map.items[from]
    if (entry) map.items[to] = { ...entry, updatedAt: Date.now() }
  })
}

/**
 * 删除后清掉键：返回是否成功。
 * 清不掉也只是孤儿键（列表按磁盘过滤，不会显示），但失败要让调用方可感知。
 */
export async function forgetPromptMeta(name: string): Promise<boolean> {
  try {
    await updateMeta((map) => {
      delete map.items[name]
    })
    return true
  } catch (error) {
    console.error('知识元数据清理失败', error)
    return false
  }
}
