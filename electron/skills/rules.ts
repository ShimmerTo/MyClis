/**
 * 用户级规则文件注入。
 *
 * 没有追加系统提示参数的 CLI（agy）拿不到 `--append-system-prompt` 那一路的启动注入，
 * 但它们每次会话都会自动加载一份用户级 md（agy 是 `~/.gemini/GEMINI.md`，进的是
 * `<user_rules>` 里优先级最高的那一段）。这一路由适配器用 rulesFile 声明，
 * 由这里按「整块替换」的方式写：
 *
 * - 重复启动不会叠两份：写入前先摘掉上一块；
 * - 内容变了就是替换：只有本应用标记之间的那一段会被换掉，用户自己写的正文一个字不动；
 * - 卸载时整块摘掉：摘完文件只剩空白就把文件删了，不留一个空壳给 CLI 加载。
 *
 * 注意这份文件对该 CLI 的所有会话生效，不局限于本应用拉起的那些 —— 所以应用退出必须清干净，
 * 别把带着失效端口的协议留在用户机器上的用户级 rules 文件里。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { CliAdapter } from '../cli/types'
import { adapters } from '../cli/registry'

const BEGIN = '<!-- myclis:rules:begin -->'
const END = '<!-- myclis:rules:end -->'
/** 匹配本应用那一块（连同它两侧的空行），非贪婪换行都吃进来 */
const BLOCK = new RegExp(`${BEGIN}[\\s\\S]*?${END}\\n?`, 'm')

function block(body: string): string {
  return `${BEGIN}\n${body.trim()}\n${END}\n`
}

/** 原子写：先落 tmp 再改名，半截文件不会被 CLI 读到 */
function writeText(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, text, 'utf-8')
  renameSync(tmp, path)
}

/** 摘完块的收尾：还有正文就写回去（保持行尾一个换行），正文已空就把文件删掉 */
function saveWithoutBlock(path: string, kept: string): void {
  if (!existsSync(path)) return
  if (!kept.trim()) {
    rmSync(path, { force: true })
    return
  }
  writeText(path, kept.replace(/\s*$/, '\n'))
}

/**
 * 把一个 CLI 的规则写进它会自动加载的那份 md。
 * body 为空（用户把注入都关了）等于撤掉：这时候留着上一版带着旧端口和旧会话目录的协议，
 * 只会让 CLI 按过期的指引去调一个已经不存在的地址。
 */
export function writeCliRules(adapter: CliAdapter, home: string, body: string): void {
  const path = adapter.rulesFile?.(home)
  if (!path || !home) return
  const existing = existsSync(path) ? readFileSync(path, 'utf-8') : ''
  const kept = existing.replace(BLOCK, '')
  if (!body.trim()) {
    saveWithoutBlock(path, kept)
    return
  }
  const head = kept.trim() ? `${kept.replace(/\s*$/, '')}\n\n` : ''
  writeText(path, `${head}${block(body)}`)
}

/** 摘掉所有 CLI 规则文件里的本应用块；只在明确要撤的时候调用 */
export function clearCliRules(homes: string[]): void {
  for (const adapter of adapters) {
    if (!adapter.rulesFile) continue
    for (const home of homes) {
      if (!home) continue
      const path = adapter.rulesFile(home)
      if (!path || !existsSync(path)) continue
      saveWithoutBlock(path, readFileSync(path, 'utf-8').replace(BLOCK, ''))
    }
  }
}
