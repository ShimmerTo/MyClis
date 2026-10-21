// 长期记忆文件写入：原子落盘 + 上一版备份
//
// 只解决「写到一半断电/被占用」这类单次写入的完整性问题，不承担并发调度：
// 记忆写入函数全部是同步的，Node 单线程下读与写之间没有 await，不存在交错。
// 因此修改这些函数时禁止在 read 与 write 之间插入 await —— 那会让下面的原子性失去意义。
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { dirname } from 'path'

/** 生成同目录临时文件名：带 pid 与时间戳，避免两个写者共用同一个 tmp */
function tmpPathOf(path: string): string {
  return `${path}.clichilds-tmp.${process.pid}.${Date.now()}`
}

/** 同步小睡：只在写入失败的重试路径用，代价是几十毫秒主线程阻塞，可接受 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * 原子写入文本文件。
 *
 * - 先把旧文件复制成 `<file>.bak`（只保留一份，供误覆盖后人工兜底）；
 * - 写到同目录临时文件，再 rename 覆盖目标；
 * - Windows 下 rename 偶发 EPERM/EBUSY，失败重试一次，仍失败则清理临时文件并抛错。
 *
 * 调用方必须保证传进来的是完整内容，本函数不做内容校验。
 */
export function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  if (existsSync(path)) {
    try {
      copyFileSync(path, `${path}.bak`)
    } catch {
      // 备份失败不应阻断主写入：最坏情况是没有回滚副本，比写不进去好
    }
  }
  const tmp = tmpPathOf(path)
  try {
    writeFileSync(tmp, content, 'utf-8')
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
  // Windows 被杀毒/编辑器短暂占用时 rename 会 EPERM/EBUSY；隔开几十毫秒再试，
  // 立即重试基本会落在同一个占用窗口里。
  const delays = [40, 120]
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmp, path)
      return
    } catch (error) {
      if (attempt >= delays.length) {
        rmSync(tmp, { force: true })
        throw error
      }
      sleepSync(delays[attempt])
    }
  }
}
