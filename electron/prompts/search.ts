import { readFile } from 'fs/promises'
import { listPrompts } from './store'

/** 搜索关键词长度上限：避免超长文本跨 IPC 传入主进程 */
export const PROMPT_SEARCH_MAX_QUERY_LENGTH = 200

const PROMPT_EXT = '.md'

/**
 * 按空白分词搜索知识库：多个词之间是 AND，忽略大小写，同时匹配文件名（去 .md）与正文全文。
 * 空查询返回全部文件名；结果只返回文件名，不把正文跨 IPC 传出去。
 */
export async function searchPrompts(query: string): Promise<string[]> {
  const text = String(query ?? '').trim()
  if (text.length > PROMPT_SEARCH_MAX_QUERY_LENGTH) {
    throw new Error(`搜索关键词不能超过 ${PROMPT_SEARCH_MAX_QUERY_LENGTH} 个字符`)
  }
  const prompts = await listPrompts()
  const terms = expandTerms(text)
  if (terms.length === 0) return prompts.map((prompt) => prompt.name)

  let failed = 0
  const hits = await Promise.all(
    prompts.map(async (prompt): Promise<string | null> => {
      let content: string
      try {
        content = await readFile(prompt.path, 'utf-8')
      } catch {
        // 单文件读取失败按未命中处理；只累计数量，不记录文件名、路径或正文
        failed += 1
        return null
      }
      const stem = prompt.name.slice(0, -PROMPT_EXT.length).toLowerCase()
      const haystack = `${stem}\n${content.toLowerCase()}`
      return terms.every((variants) => variants.some((word) => haystack.includes(word))) ? prompt.name : null
    })
  )
  if (failed > 0) console.warn(`知识库搜索：${failed} 个文件读取失败，已按未命中处理`)
  return hits.filter((name): name is string => name !== null)
}

/** 词项去重并展开：`foo.md` 与 `foo` 等价，原始词与去掉末尾 .md 的词任一命中即可 */
function expandTerms(text: string): string[][] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  return [...new Set(words)].map((word) => {
    const variants = [word]
    if (word.endsWith(PROMPT_EXT)) {
      const base = word.slice(0, -PROMPT_EXT.length)
      if (base) variants.push(base)
    }
    return variants
  })
}

/** 知识库检索结果的摘要：截取最早命中的词附近的一段，未命中就取开头 */
export function knowledgeSnippet(content: string, query: string, max = 160): string {
  const flat = String(content ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  // 检索是多词 AND，摘要取所有词里最靠前的命中，避免只围绕第一个词
  const terms = String(query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  const lower = flat.toLowerCase()
  let index = -1
  for (const term of terms) {
    const hit = lower.indexOf(term)
    if (hit >= 0 && (index < 0 || hit < index)) index = hit
  }
  const start = index < 0 ? 0 : Math.max(0, index - 60)
  const text = flat.slice(start, start + max)
  return `${start > 0 ? '…' : ''}${text}${start + max < flat.length ? '…' : ''}`
}
