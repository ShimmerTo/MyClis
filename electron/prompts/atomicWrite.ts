import { rename, unlink, writeFile } from 'fs/promises'

/**
 * 原子覆盖写：先写同目录临时文件，再 rename 替换目标。
 * 编排回环重跑时执行引擎可能同时读取提示词，直接截断目标文件会读到半截正文。
 * 提示词正文与知识元数据（.meta.json）共用这一份实现。
 */
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    await writeFile(temporary, content, { encoding: 'utf-8', flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await unlink(temporary).catch(() => undefined)
  }
}
