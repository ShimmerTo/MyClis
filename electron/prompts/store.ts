import { randomBytes } from 'crypto'
import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import type { PromptContent, PromptHistoryContent, PromptHistoryEntry, PromptInfo, PromptOpResult, PromptTag } from '../../shared/types'
import { PROMPT_HISTORY_MAX_VERSIONS, PROMPT_HISTORY_MERGE_WINDOW_MS } from '../../shared/types'
import { getDataDirectory } from '../config/dataDirectory'
import { writeFileAtomic } from './atomicWrite'
import {
  createPromptTag as createTag,
  deletePromptTag as deleteTag,
  forgetPromptMeta,
  listPromptTags as readTagCatalog,
  readPromptMeta,
  renamePromptMeta,
  renamePromptTag as renameTag,
  setPromptTags as writePromptTags,
  syncPromptTags
} from './meta'

const PROMPT_DIR = 'prompts'
const PROMPT_EXT = '.md'
const MAX_NAME_LENGTH = 80
const MAX_CONTENT_BYTES = 2 * 1024 * 1024
/** 历史版本放独立子目录，listPrompts 只收 .md 文件，不会把它们当成提示词 */
const HISTORY_DIR = '.history'
/** 历史 id = 13 位毫秒时间戳 + 6 位随机串；同时也是历史文件名（不含 .md） */
const HISTORY_ID_PATTERN = /^\d{13}-[a-z0-9]{6}$/
const HISTORY_FILE_PATTERN = /^\d{13}-[a-z0-9]{6}\.md$/

/** 提示词统一存放目录：跟随应用数据目录迁移，与工作目录无关 */
function promptDir(): string {
  return join(getDataDirectory(), PROMPT_DIR)
}

/**
 * 把用户输入归一成安全的 .md 文件名。
 * 只接受单层文件名：拒绝路径分隔符、控制字符、Windows 非法字符与保留设备名，
 * 避免知识库被用来读写数据目录之外的文件。
 */
export function safePromptName(raw: string): string {
  const input = String(raw ?? '').trim()
  if (!input) throw new Error('提示词名称不能为空')
  const base = (input.toLowerCase().endsWith(PROMPT_EXT) ? input.slice(0, -PROMPT_EXT.length) : input).trim()
  if (!base) throw new Error('提示词名称不能为空')
  if (base.length > MAX_NAME_LENGTH) throw new Error(`提示词名称不能超过 ${MAX_NAME_LENGTH} 个字符`)
  if (base.startsWith('.') || base.endsWith('.')) throw new Error('提示词名称不能以点开头或结尾')
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(base)) {
    throw new Error('提示词名称不能包含 < > : " / \\ | ? * 等字符')
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) throw new Error('该名称是系统保留名，请换一个')
  return base + PROMPT_EXT
}

/** 校验正文体积：提示词会在执行时整段内联进任务，过大容易撑爆命令行与模型上下文 */
function assertContentSize(content: string): void {
  if (Buffer.byteLength(content, 'utf-8') > MAX_CONTENT_BYTES) {
    throw new Error(`提示词正文不能超过 ${MAX_CONTENT_BYTES / 1024 / 1024} MB`)
  }
}

/** 文件不存在时给出统一的中文错误，避免把 ENOENT 直接抛给界面 */
function missingError(name: string): Error {
  return new Error(`提示词不存在或已被删除：${name}`)
}

/** 某份提示词的历史版本目录：prompts/.history/<文件名>/ */
function historyDir(fileName: string): string {
  return join(promptDir(), HISTORY_DIR, fileName)
}

/** 历史 id 只允许主进程生成的时间戳-随机串，防止用 id 拼出越界路径 */
function safeHistoryId(raw: string): string {
  const id = String(raw ?? '').trim()
  if (!HISTORY_ID_PATTERN.test(id)) throw new Error('提示词历史版本无效')
  return id
}

/** 从历史 id 前缀还原保存时间（毫秒） */
function historySavedAt(id: string): number {
  const value = Number(id.slice(0, 13))
  return Number.isFinite(value) ? value : 0
}

/** 历史文件名前 13 位是毫秒时间戳：按名称升序即版本时间顺序，超限时从最旧的开始删 */
async function trimPromptHistory(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const versions = entries
    .filter((entry) => entry.isFile() && HISTORY_FILE_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort()
  const extra = versions.length - PROMPT_HISTORY_MAX_VERSIONS
  if (extra <= 0) return
  await Promise.all(versions.slice(0, extra).map((name) => unlink(join(dir, name)).catch(() => undefined)))
}

/** 历史版本文件与它的记录时间（文件 mtime 就是留档时刻，与版本自身的 savedAt 无关） */
async function listHistoryFiles(dir: string): Promise<{ name: string; recordedAt: number }[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && HISTORY_FILE_PATTERN.test(entry.name))
      .map(async (entry) => {
        try {
          const info = await stat(join(dir, entry.name))
          return { name: entry.name, recordedAt: info.mtimeMs }
        } catch {
          return null
        }
      })
  )
  return files.filter((file): file is { name: string; recordedAt: number } => file !== null)
}

/** 生成历史版本文件名：时间戳补足 13 位，随机串固定 6 位十六进制，保证始终匹配过滤正则 */
function newHistoryId(stamp: number): string {
  return `${String(Math.max(0, Math.floor(stamp))).padStart(13, '0')}-${randomBytes(3).toString('hex')}`
}

/**
 * 把一版正文留档到历史目录，并只保留最近 PROMPT_HISTORY_MAX_VERSIONS 版。
 * 同一提示词在 PROMPT_HISTORY_MERGE_WINDOW_MS 内的连续保存会合并：只留窗口内最早一版，
 * 避免 700ms 自动保存产生大量几乎相同的中间态，把真正有效的旧版本挤出上限。
 * 与最新一版正文完全相同时跳过，避免恢复/重复保存堆出同内容版本。
 * 历史写入失败不应让用户正在进行的保存失败，调用方负责接住并记录日志。
 */
async function recordPromptHistory(
  fileName: string,
  content: string,
  options: { savedAt?: number; force?: boolean } = {}
): Promise<void> {
  const dir = historyDir(fileName)
  await mkdir(dir, { recursive: true })
  const existing = await listHistoryFiles(dir)
  const latest = existing.sort((a, b) => b.recordedAt - a.recordedAt)[0]
  if (latest) {
    if (!options.force && Date.now() - latest.recordedAt < PROMPT_HISTORY_MERGE_WINDOW_MS) return
    const latestContent = await readFile(join(dir, latest.name), 'utf-8').catch(() => null)
    if (latestContent === content) return
  }
  const savedAt = options.savedAt !== undefined && Number.isFinite(options.savedAt) ? options.savedAt : Date.now()
  let id = newHistoryId(savedAt)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeFile(join(dir, `${id}${PROMPT_EXT}`), content, { encoding: 'utf-8', flag: 'wx' })
      await trimPromptHistory(dir)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      id = newHistoryId(savedAt)
    }
  }
  throw new Error('提示词历史版本写入失败')
}

/**
 * 重命名提示词后把历史目录一并搬过去。
 * 同名历史文件（同一毫秒 + 同一随机串）由 rename 覆盖目标版本；只要有一条没搬成功
 * 就保留源目录并报错，交给调用方记录，避免把没搬走的版本随源目录一起删掉。
 */
async function movePromptHistory(from: string, to: string): Promise<void> {
  const fromDir = historyDir(from)
  let names: string[]
  try {
    names = await readdir(fromDir)
  } catch {
    return
  }
  const toDir = historyDir(to)
  await mkdir(toDir, { recursive: true })
  let failed = 0
  for (const name of names) {
    if (!HISTORY_FILE_PATTERN.test(name)) continue
    try {
      await rename(join(fromDir, name), join(toDir, name))
    } catch {
      failed += 1
    }
  }
  await trimPromptHistory(toDir)
  if (failed > 0) throw new Error(`有 ${failed} 个历史版本迁移失败，已保留原目录`)
  await rm(fromDir, { recursive: true, force: true }).catch(() => undefined)
}

/** 标签按名称排序：列表徽标与编辑器选择共用同一口径，避免两处排序规则漂移 */
function sortTagsByName(tags: PromptTag[]): PromptTag[] {
  return [...tags].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
}

/** 列表展示用的标签归属：只保留元数据里存在、且仍挂在标签表中的标签，按名称排序 */
function promptTagsOf(name: string, meta: { tags: PromptTag[]; items: Record<string, { tagIds: string[] }> }): PromptTag[] {
  const tagIds = meta.items[name]?.tagIds ?? []
  if (tagIds.length === 0) return []
  const byId = new Map(meta.tags.map((tag) => [tag.id, tag]))
  return sortTagsByName(
    tagIds
      .map((id) => byId.get(id))
      .filter((tag): tag is PromptTag => tag !== undefined)
  )
}

/** 列出提示词目录下所有 .md 文件（按名称排序；目录不存在时自动创建），并合并标签元数据 */
export async function listPrompts(): Promise<PromptInfo[]> {
  const dir = promptDir()
  await mkdir(dir, { recursive: true })
  // 元数据读失败按空表处理：文件是唯一事实来源，meta 缺了只是都没有标签
  const meta = await readPromptMeta()
  const entries = await readdir(dir, { withFileTypes: true })
  const items = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(PROMPT_EXT))
      .map(async (entry): Promise<PromptInfo> => {
        const path = join(dir, entry.name)
        const info = await stat(path)
        return {
          name: entry.name,
          size: info.size,
          updatedAt: info.mtimeMs,
          path,
          tags: promptTagsOf(entry.name, meta)
        }
      })
  )
  return items.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
}

/** 读取一份提示词正文；文件名非法或文件不存在都会抛出可读错误 */
export async function readPrompt(name: string): Promise<PromptContent> {
  const fileName = safePromptName(name)
  const path = join(promptDir(), fileName)
  let content: string
  try {
    content = await readFile(path, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missingError(fileName)
    throw error
  }
  const info = await stat(path)
  return { name: fileName, content, updatedAt: info.mtimeMs, path }
}

/** 新建提示词；用 wx 独占创建，同名文件已存在时直接报错而不是覆盖 */
export async function createPrompt(payload: {
  name: string
  content?: string
  tagIds?: string[]
}): Promise<PromptContent> {
  const fileName = safePromptName(payload.name)
  const content = String(payload.content ?? '')
  assertContentSize(content)
  const dir = promptDir()
  await mkdir(dir, { recursive: true })
  try {
    await writeFile(join(dir, fileName), content, { encoding: 'utf-8', flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`同名提示词已存在：${fileName}`)
    throw error
  }
  // 文件创建成功后再写元数据：有值写入、无值删除，同名旧文件留下的孤儿键不会复活
  const tagsPersisted = await syncPromptTags(fileName, payload.tagIds ?? [])
  const created = await readPrompt(fileName)
  // 标签没写进去不能算新建失败（文件已落盘），但必须让界面提示，否则用户以为已打标签
  return tagsPersisted ? created : { ...created, warning: '标签写入失败，可稍后在编辑器里重新设置' }
}

/** 覆盖保存提示词正文；文件已被别处删除时返回错误，不静默重建 */
export async function savePrompt(payload: { name: string; content: string }): Promise<PromptContent> {
  const fileName = safePromptName(payload.name)
  const content = String(payload.content ?? '')
  assertContentSize(content)
  const path = join(promptDir(), fileName)
  let previous: string
  let previousMtime: number
  try {
    const info = await stat(path)
    previousMtime = info.mtimeMs
    previous = await readFile(path, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missingError(fileName)
    throw error
  }
  if (previous === content) return readPrompt(fileName)
  // 先留档再覆盖：即使进程在覆盖后立刻退出，上一版也已经写入历史目录
  // 留档时间取旧文件 mtime，历史列表显示的是这一版真正最后一次保存的时间
  await recordPromptHistory(fileName, previous, { savedAt: previousMtime }).catch((error: unknown) => {
    console.error('提示词历史版本写入失败', error)
  })
  // 原子替换：并发读取方只会看到完整的旧版或完整的新版
  await writeFileAtomic(path, content)
  return readPrompt(fileName)
}

/**
 * 强制留档后覆盖正文（一次性任务应用用）：留档失败即抛错，不写入新内容。
 * 与 savePrompt 的区别是不受自动保存合并窗口影响，也不会吞掉留档异常 ——
 * 优化结果覆盖的是用户原文，必须保证旧内容一定能从「历史」找回。
 */
export async function savePromptForced(payload: { name: string; content: string }): Promise<PromptContent> {
  const fileName = safePromptName(payload.name)
  const content = String(payload.content ?? '')
  assertContentSize(content)
  const path = join(promptDir(), fileName)
  let previous: string
  let previousMtime: number
  try {
    const info = await stat(path)
    previousMtime = info.mtimeMs
    previous = await readFile(path, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missingError(fileName)
    throw error
  }
  if (previous === content) return readPrompt(fileName)
  await recordPromptHistory(fileName, previous, { savedAt: previousMtime, force: true })
  await writeFileAtomic(path, content)
  return readPrompt(fileName)
}

/** 重命名提示词；只允许 .md 文件名，目标重名时拒绝覆盖 */
export async function renamePrompt(payload: { from: string; to: string }): Promise<PromptContent> {
  const from = safePromptName(payload.from)
  const to = safePromptName(payload.to)
  const dir = promptDir()
  if (from === to) return readPrompt(from)
  if (from.toLowerCase() !== to.toLowerCase()) {
    try {
      await stat(join(dir, to))
      throw new Error(`同名提示词已存在：${to}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  try {
    await rename(join(dir, from), join(dir, to))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missingError(from)
    throw error
  }
  // 仅大小写变化时，Windows 上两个历史目录其实是同一个，搬运会把整目录误删
  if (from.toLowerCase() !== to.toLowerCase()) {
    await movePromptHistory(from, to).catch((error: unknown) => {
      console.error('提示词历史目录迁移失败', error)
    })
  }
  // 仅大小写变化也要迁移元数据键：文件在 Windows 上是同一个，键名却对不上
  // 元数据迁移失败不回滚文件改名（历史目录已搬走），改为在返回值里告警，界面提示用户重新设置标签
  let warning: string | undefined
  try {
    await renamePromptMeta(from, to)
  } catch (error) {
    console.error('知识元数据迁移失败', error)
    warning = `标签归属迁移失败，请在编辑器里重新设置（${error instanceof Error ? error.message : String(error)}）`
  }
  const renamed = await readPrompt(to)
  return warning ? { ...renamed, warning } : renamed
}

/**
 * 删除提示词；不可恢复，调用方必须先做二次确认。
 * 删文件失败直接抛错；文件已删除后标签归属清理失败只回传告警，不把用户困在「删除失败」里。
 */
export async function deletePrompt(name: string): Promise<PromptOpResult> {
  const fileName = safePromptName(name)
  try {
    await unlink(join(promptDir(), fileName))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missingError(fileName)
    throw error
  }
  // 文件已按用户确认删除，孤立的版本历史没有归属，一并清理
  await rm(historyDir(fileName), { recursive: true, force: true }).catch((error: unknown) => {
    console.error('提示词历史目录清理失败', error)
  })
  const metaCleared = await forgetPromptMeta(fileName)
  return metaCleared ? {} : { warning: '标签归属清理失败（文档已删除，不影响列表显示）' }
}

/** 列出全部标签（含还没有文档使用的标签），供首页统计与编辑器选择 */
export async function listPromptTags(): Promise<PromptTag[]> {
  return readTagCatalog()
}

/** 新建标签；名称为空、超长或重名会报错 */
export async function createPromptTag(name: string): Promise<PromptTag> {
  return createTag(name)
}

/** 标签改名；id 与文档归属保持不变 */
export async function renamePromptTag(payload: { id: string; name: string }): Promise<PromptTag> {
  const id = String(payload?.id ?? '').trim()
  if (!id) throw new Error('标签标识不能为空')
  return renameTag({ id, name: String(payload?.name ?? '') })
}

/** 删除标签；所有文档上的该标签一并移除，文档文件不受影响 */
export async function deletePromptTag(id: string): Promise<void> {
  const value = String(id ?? '').trim()
  if (!value) throw new Error('标签标识不能为空')
  await deleteTag(value)
}

/** 设置知识的标签集合，返回合并后的完整条目：渲染层用它就地更新列表徽标 */
export async function setPromptTags(payload: { name: string; tagIds: string[] }): Promise<PromptInfo> {
  const fileName = safePromptName(payload.name)
  const path = join(promptDir(), fileName)
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missingError(fileName)
    throw error
  }
  const tagIds = Array.isArray(payload.tagIds) ? [...new Set(payload.tagIds.map((id) => String(id ?? '')).filter(Boolean))] : []
  // 直接用写入结果回填：损坏时二次读盘会拿到空表，界面会误以为「标签全没了」
  const tags = await writePromptTags(fileName, tagIds)
  return {
    name: fileName,
    size: info.size,
    updatedAt: info.mtimeMs,
    path,
    tags: sortTagsByName(tags)
  }
}

/** 列出某份提示词的历史版本，最新在前；没有历史时返回空数组 */
export async function listPromptHistory(name: string): Promise<PromptHistoryEntry[]> {
  const fileName = safePromptName(name)
  const dir = historyDir(fileName)
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })
  const items = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && HISTORY_FILE_PATTERN.test(entry.name))
      .map(async (entry): Promise<PromptHistoryEntry | null> => {
        const id = entry.name.slice(0, -PROMPT_EXT.length)
        try {
          const info = await stat(join(dir, entry.name))
          return { id, savedAt: historySavedAt(id), size: info.size }
        } catch (error) {
          // 列表读取期间被其它进程删掉的版本直接跳过，不让整张历史列表失败
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
          throw error
        }
      })
  )
  return items
    .filter((item): item is PromptHistoryEntry => item !== null)
    .sort((a, b) => b.id.localeCompare(a.id))
}

/** 读取某个历史版本的正文，用于恢复前的预览 */
export async function readPromptHistory(payload: { name: string; id: string }): Promise<PromptHistoryContent> {
  const fileName = safePromptName(payload.name)
  const id = safeHistoryId(payload.id)
  const path = join(historyDir(fileName), `${id}${PROMPT_EXT}`)
  try {
    const content = await readFile(path, 'utf-8')
    const info = await stat(path)
    return { id, savedAt: historySavedAt(id), size: info.size, content }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`历史版本不存在：${id}`)
    throw error
  }
}

/**
 * 恢复到某个历史版本：当前内容先留档（恢复本身也可以再撤销），再原子覆盖正文。
 * 当前文件已被删除时按「提示词不存在」报错，不静默重建。
 */
export async function restorePromptHistory(payload: { name: string; id: string }): Promise<PromptContent> {
  const fileName = safePromptName(payload.name)
  const history = await readPromptHistory({ name: fileName, id: payload.id })
  assertContentSize(history.content)
  const path = join(promptDir(), fileName)
  let current: string
  let currentMtime: number
  try {
    const info = await stat(path)
    currentMtime = info.mtimeMs
    current = await readFile(path, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missingError(fileName)
    throw error
  }
  if (current !== history.content) {
    // 恢复是显式动作，强制留档当前内容（不受自动保存合并窗口影响），恢复本身仍可撤销
    await recordPromptHistory(fileName, current, { savedAt: currentMtime, force: true }).catch((error: unknown) => {
      console.error('提示词历史版本写入失败', error)
    })
  }
  await writeFileAtomic(path, history.content)
  return readPrompt(fileName)
}

/**
 * 批量读取编排节点引用的提示词正文。
 * 返回顺序与引用顺序一致并自动去重；任一份缺失都整体报错，
 * 让节点以可读原因失败，而不是让子 CLI 带着残缺提示词开工。
 */
export async function readPromptContents(names: string[]): Promise<{ name: string; content: string }[]> {
  const unique = [...new Set(names.map((name) => String(name ?? '').trim()).filter(Boolean))]
  const results = await Promise.all(
    unique.map(async (name): Promise<{ name: string; content: string } | { missing: string }> => {
      try {
        const prompt = await readPrompt(name)
        return { name: prompt.name, content: prompt.content }
      } catch {
        return { missing: name }
      }
    })
  )
  const missing: string[] = []
  const loaded: { name: string; content: string }[] = []
  for (const result of results) {
    if ('missing' in result) missing.push(result.missing)
    else loaded.push(result)
  }
  if (missing.length > 0) throw new Error(`引用的知识不存在或不可读：${missing.join('、')}`)
  return loaded
}
