import { diffArrays } from 'diff'
import type { GitMergeChunk } from '../../shared/types'

/** 一侧相对 base 的一处连续变化：base 区间 [start,end)，新内容区间 [newStart,newEnd) */
interface Hunk {
  start: number
  end: number
  newStart: number
  newEnd: number
}

interface TaggedHunk {
  side: 'ours' | 'theirs'
  hunk: Hunk
}

/** 把行级 diff 结果压成连续变化块：相邻的删除 + 新增合成一处替换 */
function toHunks(base: string[], next: string[]): Hunk[] {
  const hunks: Hunk[] = []
  let basePos = 0
  let nextPos = 0
  let current: Hunk | null = null

  const flush = (): void => {
    if (current) {
      hunks.push(current)
      current = null
    }
  }

  for (const part of diffArrays(base, next)) {
    const len = part.value.length
    if (!part.added && !part.removed) {
      flush()
      basePos += len
      nextPos += len
      continue
    }
    if (!current) {
      current = { start: basePos, end: basePos, newStart: nextPos, newEnd: nextPos }
    }
    if (part.removed) {
      basePos += len
      current.end = basePos
    } else {
      nextPos += len
      current.newEnd = nextPos
    }
  }
  flush()
  return hunks
}

/** 同一侧被合并进同一冲突组的多个 hunk，取最外层的区间 */
function combineHunks(list: Hunk[]): Hunk | null {
  if (list.length === 0) return null
  let start = Infinity
  let end = -Infinity
  let newStart = Infinity
  let newEnd = -Infinity
  for (const hunk of list) {
    start = Math.min(start, hunk.start)
    end = Math.max(end, hunk.end)
    newStart = Math.min(newStart, hunk.newStart)
    newEnd = Math.max(newEnd, hunk.newEnd)
  }
  return { start, end, newStart, newEnd }
}

function linesEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * 三路合并：base / ours / theirs 三份行数组，输出稳定块与冲突块。
 *
 * 做法是先分别算出 base→ours、base→theirs 的行级变化块，再按 base 区间把两边变化对齐：
 * 只有一侧变化 → 稳定块；两侧变化区间重叠 → 冲突块；两侧改动内容恰好一致 → 稳定块。
 * 相邻但不重叠的两侧修改不会被误判成冲突。
 *
 * 纯函数，不做任何 IO；行尾已在调用前归一为 LF。
 */
export function merge3(baseLines: string[], oursLines: string[], theirsLines: string[]): GitMergeChunk[] {
  const oursHunks = toHunks(baseLines, oursLines)
  const theirsHunks = toHunks(baseLines, theirsLines)
  const all: TaggedHunk[] = [
    ...oursHunks.map((hunk) => ({ side: 'ours' as const, hunk })),
    ...theirsHunks.map((hunk) => ({ side: 'theirs' as const, hunk }))
  ].sort((a, b) => a.hunk.start - b.hunk.start || a.hunk.end - b.hunk.end)

  const chunks: GitMergeChunk[] = []
  let baseLoc = 0
  let oursLoc = 0
  let theirsLoc = 0
  let index = 0

  while (index < all.length) {
    const first = all[index]
    // 变化块之前的一段：三边都没有改动，直接整段稳定输出
    if (first.hunk.start > baseLoc) {
      const len = first.hunk.start - baseLoc
      chunks.push({
        kind: 'stable',
        baseStart: baseLoc,
        baseEnd: first.hunk.start,
        oursStart: oursLoc,
        oursEnd: oursLoc + len,
        theirsStart: theirsLoc,
        theirsEnd: theirsLoc + len,
        oursLines: oursLines.slice(oursLoc, oursLoc + len),
        theirsLines: theirsLines.slice(theirsLoc, theirsLoc + len),
        resultLines: oursLines.slice(oursLoc, oursLoc + len)
      })
      baseLoc = first.hunk.start
      oursLoc += len
      theirsLoc += len
    }

    // 收集在 base 区间上重叠（或同点插入）的一组变化
    const groupStart = first.hunk.start
    let groupEnd = first.hunk.end
    const oursGroup: Hunk[] = []
    const theirsGroup: Hunk[] = []
    const collect = (item: TaggedHunk): void => {
      if (item.side === 'ours') oursGroup.push(item.hunk)
      else theirsGroup.push(item.hunk)
    }

    collect(first)
    index += 1
    while (index < all.length) {
      const next = all[index].hunk
      const overlap = next.start < groupEnd || (groupStart === groupEnd && next.start === groupStart)
      if (!overlap) break
      collect(all[index])
      if (next.end > groupEnd) groupEnd = next.end
      index += 1
    }

    const oursCombined = combineHunks(oursGroup)
    const theirsCombined = combineHunks(theirsGroup)
    const baseLen = groupEnd - groupStart
    const oursStart = oursCombined ? oursCombined.newStart : oursLoc
    const oursEnd = oursCombined ? oursCombined.newEnd : oursLoc + baseLen
    const theirsStart = theirsCombined ? theirsCombined.newStart : theirsLoc
    const theirsEnd = theirsCombined ? theirsCombined.newEnd : theirsLoc + baseLen
    const oursPart = oursLines.slice(oursStart, oursEnd)
    const theirsPart = theirsLines.slice(theirsStart, theirsEnd)
    const conflicting = Boolean(oursCombined && theirsCombined && !linesEqual(oursPart, theirsPart))

    if (conflicting) {
      chunks.push({
        kind: 'conflict',
        baseStart: groupStart,
        baseEnd: groupEnd,
        oursStart,
        oursEnd,
        theirsStart,
        theirsEnd,
        oursLines: oursPart,
        theirsLines: theirsPart,
        resultLines: []
      })
    } else {
      // 只有一侧变化时，中栏必须取变化侧；两侧内容一致时取我们的
      const result = oursCombined ? oursPart : theirsPart
      chunks.push({
        kind: 'stable',
        baseStart: groupStart,
        baseEnd: groupEnd,
        oursStart,
        oursEnd,
        theirsStart,
        theirsEnd,
        oursLines: oursPart,
        theirsLines: theirsPart,
        resultLines: result
      })
    }

    baseLoc = groupEnd
    oursLoc = oursEnd
    theirsLoc = theirsEnd
  }

  if (baseLoc < baseLines.length) {
    const len = baseLines.length - baseLoc
    chunks.push({
      kind: 'stable',
      baseStart: baseLoc,
      baseEnd: baseLines.length,
      oursStart: oursLoc,
      oursEnd: oursLoc + len,
      theirsStart: theirsLoc,
      theirsEnd: theirsLoc + len,
      oursLines: oursLines.slice(oursLoc, oursLoc + len),
      theirsLines: theirsLines.slice(theirsLoc, theirsLoc + len),
      resultLines: oursLines.slice(oursLoc, oursLoc + len)
    })
  }

  return chunks
}