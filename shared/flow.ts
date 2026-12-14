/** CLI 编排：图的校验、展平与渲染。纯函数，主进程与渲染层共用，不碰任何 IO。 */
import type {
  FlowBranch,
  FlowCliTarget,
  FlowConfig,
  FlowDocRef,
  FlowEdge,
  FlowNode,
  FlowNodeKind
} from './types'
import { CONTEXT_WINDOW_MAX, CONTEXT_WINDOW_MIN } from './types'

/** start / end 在一个编排里只能各有一个，且不可删除 */
const KIND_LABEL: Record<FlowNodeKind, string> = {
  start: '开始', cli: 'CLI 执行', judge: '判断', confirm: '用户确认', summary: '总结', end: '结束'
}

/** 判断节点默认最多执行次数 */
export const DEFAULT_JUDGE_MAX_RUNS = 5

/** 判断节点实际生效的执行次数上限：未配置时用默认值，至少 1 次 */
export function judgeMaxRuns(value: { maxRuns?: number } | undefined): number {
  const raw = value?.maxRuns
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_JUDGE_MAX_RUNS
  return Math.max(1, Math.floor(raw))
}

/** 判断结论协议：结果文件的最后一行必须严格等于这两行之一 */
export const JUDGE_PASS_LINE = 'JUDGE_RESULT: PASS'
export const JUDGE_FAIL_LINE = 'JUDGE_RESULT: FAIL'

/**
 * 严格解析一行判断结论：去掉列表符 / 引用符 / 代码标记后必须整行相等。
 * 正文里复述协议示例（如「通过：JUDGE_RESULT: PASS」）不会命中。
 */
export function judgeVerdictOfLine(line: string): FlowBranch | null {
  const clean = line
    .trim()
    .replace(/^(?:[-*>]\s*)+/, '')
    .replace(/^`+/, '')
    .replace(/`+$/, '')
    .trim()
  if (!clean) return null
  if (/^JUDGE_RESULT\s*[:：]\s*PASS$/i.test(clean)) return 'pass'
  if (/^JUDGE_RESULT\s*[:：]\s*FAIL$/i.test(clean)) return 'fail'
  if (/^(?:判断结果|判定结果|结论)\s*[:：]\s*通过$/.test(clean)) return 'pass'
  if (/^(?:判断结果|判定结果|结论)\s*[:：]\s*(?:不通过|未通过)$/.test(clean)) return 'fail'
  return null
}

/** 只认结果文件最后一个非空行（跳过纯代码围栏行）：不全文搜索，避免被正文里的示例污染 */
export function parseJudgeVerdict(text: string): FlowBranch | null {
  const lines = text.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (!line || /^```/.test(line)) continue
    return judgeVerdictOfLine(line)
  }
  return null
}

/** 节点的前序产出引用：CLI 节点与判断节点共用同一套逐文档引用 */
export function referencesOf(node: FlowNode): FlowDocRef[] {
  return node.kind === 'judge' ? node.judge?.references ?? [] : node.cli?.references ?? []
}

/**
 * 知识引用归一化：只接受单层文件名，统一补齐 .md 后缀并按大小写去重。
 * 配置读取与导入解析共用这一份规则，避免同一份引用在不同入口得到不同结果。
 * 纯函数不查文件是否存在，执行到节点时再由主进程读取并校验。
 */
export function normalizePromptRefList(value: unknown): string[] {
  const seen = new Set<string>()
  const refs: string[] = []
  for (const rawRef of Array.isArray(value) ? value : []) {
    if (typeof rawRef !== 'string') continue
    let name = rawRef.trim()
    if (!name) continue
    if (!name.toLowerCase().endsWith('.md')) name += '.md'
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    refs.push(name)
  }
  return refs
}

/** 判断节点的出边是否缺失或重复：通过 / 不通过各有且只有一条 */
export function branchEdgeCounts(edges: FlowEdge[], nodeId: string): { pass: number; fail: number; untagged: number } {
  let pass = 0
  let fail = 0
  let untagged = 0
  for (const edge of edges) {
    if (edge.from !== nodeId) continue
    if (edge.branch === 'pass') pass += 1
    else if (edge.branch === 'fail') fail += 1
    else untagged += 1
  }
  return { pass, fail, untagged }
}

/** 每个节点的入边列表 */
export function predsMap(nodes: FlowNode[], edges: FlowEdge[]): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const node of nodes) map.set(node.id, [])
  for (const edge of edges) {
    const list = map.get(edge.to)
    if (list) list.push(edge.from)
  }
  return map
}

/** 每个节点的后继，按边上的显式 rank 升序（rank 相同时按边 id 兜底，保证确定性） */
export function nextsMap(nodes: FlowNode[], edges: FlowEdge[]): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const node of nodes) map.set(node.id, [])
  const sorted = [...edges].sort((a, b) => (a.rank - b.rank) || a.id.localeCompare(b.id))
  for (const edge of sorted) {
    const list = map.get(edge.from)
    if (list) list.push(edge.to)
  }
  return map
}

/**
 * 把图展平成一条执行序列：每个节点取其出边里 rank 最小的那条深入（DFS）。
 * 运行时照这个顺序推进；多入边的汇合节点执行前还要等所有前驱完成。
 */
export function flattenOrder(flow: FlowConfig): string[] {
  const nexts = nextsMap(flow.nodes, flow.edges)
  const start = flow.nodes.find((node) => node.kind === 'start')
  if (!start) return []
  const order: string[] = []
  const seen = new Set<string>()
  const walk = (id: string): void => {
    if (seen.has(id)) return
    seen.add(id)
    order.push(id)
    for (const next of nexts.get(id) ?? []) walk(next)
  }
  walk(start.id)
  return order
}

/** 该节点是不是汇合点（入边多于一条） */
export function isJoin(flow: FlowConfig, nodeId: string): boolean {
  return (predsMap(flow.nodes, flow.edges).get(nodeId) ?? []).length > 1
}

/**
 * 所有能走到该节点的前序节点 id（顺着正向边反向遍历，不含自身）。
 * 判断节点的「不通过」回边不算前序：它指向的节点在首轮还没执行，
 * 若把它算作上游，引用校验会放行「引用首轮不存在的产出」。
 */
export function upstreamIds(flow: FlowConfig, nodeId: string): Set<string> {
  const forwardEdges = (flow.edges ?? []).filter((edge) => edge.branch !== 'fail')
  const preds = predsMap(flow.nodes, forwardEdges)
  const seen = new Set<string>()
  const stack = [...(preds.get(nodeId) ?? [])]
  while (stack.length > 0) {
    const current = stack.pop() as string
    if (current === nodeId || seen.has(current)) continue
    seen.add(current)
    for (const previous of preds.get(current) ?? []) stack.push(previous)
  }
  return seen
}

/** 产出文档路径归一化：统一正斜杠并去掉开头的 ./；空串表示不固定产出 */
export function normalizeDocPath(value: string | undefined): string {
  return (value ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

/** 目标是否配置了固定产出文档：只有固定产出的文档才能被后续节点引用 */
export function hasFixedOutput(target: FlowCliTarget | undefined): boolean {
  return normalizeDocPath(target?.outputFile).length > 0
}

/** 目标文档的可读名字：配置了固定产出用路径，否则说明没有可引用的产出文档 */
export function docLabelOfTarget(target: FlowCliTarget | undefined): string {
  return normalizeDocPath(target?.outputFile) || '未配置产出文档'
}

/** 提示词引用的一行展示文案；没有引用时返回空串 */
function promptRefsLabel(refs: string[] | undefined): string {
  return refs && refs.length > 0 ? '（引用知识：' + refs.join('、') + '）' : ''
}

/** 自动产出文件名：节点标题做可读前缀，目标 id 的随机尾巴保证同一编排内不重名 */
export function defaultOutputFile(title: string, targetId: string): string {
  const base =
    title
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 20) || '产出'
  const suffix = targetId.split('-').pop()?.slice(-4) ?? ''
  return suffix ? `${base}-${suffix}.md` : `${base}.md`
}

/** 校验固定产出路径：必须是任务目录内可稳定覆盖的相对 .md，且不能与引擎运行文件或轮次目录同名 */
function docPathProblem(path: string): string {
  if (!path) return ''
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return '不能用绝对路径'
  const parts = path.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) return '不能包含 . / .. / 空段'
  if (!/\.md$/i.test(path)) return '必须是 .md 文件'
  if (parts[0].toLowerCase() === 'rounds') return '与轮次目录重名'
  if (/^(snapshot\.json|run\.json|flow\.md|input\.md|node-\d+\.md)$/i.test(path)) return '与任务运行文件重名'
  return ''
}

/** 校验一份编排，返回可读的中文原因数组；空数组表示通过。保存前与启动前各走一次。 */
export function validateFlow(flow: FlowConfig, opts?: { cliIds?: string[] }): string[] {
  const errors: string[] = []
  const nodes = flow.nodes ?? []
  const edges = flow.edges ?? []
  const byId = new Map<string, FlowNode>()
  for (const node of nodes) {
    if (byId.has(node.id)) errors.push('节点 id 重复：' + node.id)
    byId.set(node.id, node)
  }
  for (const kind of ['start', 'end'] as FlowNodeKind[]) {
    const count = nodes.filter((node) => node.kind === kind).length
    if (count !== 1) errors.push(KIND_LABEL[kind] + '节点必须且只能有一个（当前 ' + count + ' 个）')
  }
  const rankSeen = new Set<string>()
  for (const edge of edges) {
    const fromNode = byId.get(edge.from)
    if (!fromNode || !byId.has(edge.to)) {
      errors.push('连线 ' + edge.id + ' 指向了不存在的节点')
      continue
    }
    const key = edge.from + '#' + edge.rank
    if (rankSeen.has(key)) errors.push('节点「' + (byId.get(edge.from)?.title ?? edge.from) + '」有两条 rank 相同的出边（' + edge.rank + '）')
    rankSeen.add(key)
    if (fromNode.kind === 'judge') {
      if (edge.branch !== 'pass' && edge.branch !== 'fail') {
        errors.push('判断节点「' + fromNode.title + '」的每条出边都必须标记为通过或不通过')
      }
    } else if (edge.branch) {
      errors.push('只有判断节点可以使用通过 / 不通过分支，「' + fromNode.title + '」的连线不能带分支标记')
    }
  }
  const preds = predsMap(nodes, edges)
  const nexts = nextsMap(nodes, edges)
  // 固定产出路径在整张图里必须唯一，否则后一个节点会静默覆盖前一个节点的成果
  const docOwners = new Map<string, string>()
  for (const node of nodes) {
    if (node.kind !== 'start' && (preds.get(node.id) ?? []).length === 0) errors.push('节点「' + node.title + '」没有前驱，永远不会被执行')
    if (node.kind !== 'end' && (nexts.get(node.id) ?? []).length === 0) errors.push('节点「' + node.title + '」没有后继，走到这里就断了')
  }
  // 判断节点的「不通过」回边是唯一允许的环；其余边仍必须构成有向无环图
  const forwardEdges = edges.filter((edge) => edge.branch !== 'fail')
  if (hasCycle(nodes, forwardEdges)) errors.push('编排里有环：除判断节点的「不通过」回边外，其余连线必须是有向无环图')
  const start = nodes.find((node) => node.kind === 'start')
  const end = nodes.find((node) => node.kind === 'end')
  if (start && end && !hasCycle(nodes, forwardEdges)) {
    const reachable = reachableFrom(start.id, nexts)
    const finishable = canReachTo(end.id, preds)
    for (const node of nodes) {
      if (!reachable.has(node.id)) errors.push('节点「' + node.title + '」从开始节点走不到')
      else if (!finishable.has(node.id)) errors.push('节点「' + node.title + '」走不到结束节点')
    }
  }
  const validateReferences = (node: FlowNode): void => {
    const upstream = upstreamIds(flow, node.id)
    for (const ref of referencesOf(node)) {
      if (ref.nodeId === node.id) {
        errors.push('节点「' + node.title + '」不能引用自己的产出')
        continue
      }
      const refNode = byId.get(ref.nodeId)
      if (!refNode) {
        errors.push('节点「' + node.title + '」引用的节点已不存在')
        continue
      }
      if (refNode.kind !== 'cli') {
        errors.push('节点「' + node.title + '」只能引用 CLI 执行节点的产出')
        continue
      }
      if (!upstream.has(ref.nodeId)) {
        errors.push('节点「' + node.title + '」只能引用排在自己前面的节点（' + refNode.title + '）')
        continue
      }
      const refTarget = (refNode.cli?.targets ?? []).find((target) => target.id === ref.targetId)
      if (!refTarget) {
        errors.push('节点「' + node.title + '」引用的前序文档已不存在（「' + refNode.title + '」对应执行目标已被移除）')
        continue
      }
      if (!hasFixedOutput(refTarget)) {
        errors.push('节点「' + node.title + '」引用的「' + refNode.title + '」执行目标没有填写产出文档名，不能引用')
      }
    }
  }
  // 知识引用只做结构校验；文件是否存在由执行引擎在读取时判断
  const validatePromptRefs = (node: FlowNode, refs: string[] | undefined): void => {
    if (!refs) return
    const seen = new Set<string>()
    for (const ref of refs) {
      const name = ref.trim()
      if (!name) {
        errors.push('节点「' + node.title + '」有空的知识引用')
        continue
      }
      if (!/\.md$/i.test(name)) errors.push('节点「' + node.title + '」的知识引用必须是 .md 文件名：' + name)
      const key = name.toLowerCase()
      if (seen.has(key)) errors.push('节点「' + node.title + '」重复引用了知识：' + name)
      seen.add(key)
    }
  }
  for (const node of nodes) {
    if (node.kind === 'cli') {
      const targets = node.cli?.targets ?? []
      if (targets.length === 0) errors.push('节点「' + node.title + '」至少要选择一个执行 CLI')
      const seenTarget = new Set<string>()
      for (const target of targets) {
        if (!target.profileId?.trim()) errors.push('节点「' + node.title + '」有目标没选 CLI')
        else if (seenTarget.has(target.profileId)) errors.push('节点「' + node.title + '」重复选择了同一个 CLI（现有分发逻辑不允许）')
        seenTarget.add(target.profileId)
        if (opts?.cliIds && target.profileId && !opts.cliIds.includes(target.profileId)) errors.push('节点「' + node.title + '」引用的 CLI 档案已不存在：' + target.profileId)
        if (target.contextWindow !== undefined &&
          (!Number.isSafeInteger(target.contextWindow) ||
            target.contextWindow < CONTEXT_WINDOW_MIN ||
            target.contextWindow > CONTEXT_WINDOW_MAX)) {
          errors.push('节点「' + node.title + '」的上下文长度必须是 ' + CONTEXT_WINDOW_MIN + '~' + CONTEXT_WINDOW_MAX + ' 之间的整数')
        }
        // 正文与引用至少有一项：允许只引用知识、正文留空，执行时由引擎内联全文
        if (!target.prompt?.trim() && !target.promptRefs?.length) {
          errors.push('节点「' + node.title + '」有目标没写步骤提示词，也没有引用知识')
        }
        validatePromptRefs(node, target.promptRefs)
        const docPath = normalizeDocPath(target.outputFile)
        if (!docPath) continue
        const problem = docPathProblem(docPath)
        if (problem) {
          errors.push('节点「' + node.title + '」的产出文档「' + docPath + '」不合法：' + problem)
          continue
        }
        const key = docPath.toLowerCase()
        const owner = docOwners.get(key)
        if (owner) errors.push('产出文档路径重复：' + docPath + '（' + owner + ' 与「' + node.title + '」）')
        else docOwners.set(key, '节点「' + node.title + '」')
      }
      validateReferences(node)
    }
    if (node.kind === 'judge') {
      const judge = node.judge
      const profileId = judge?.profileId ?? ''
      if (!profileId.trim()) errors.push('判断节点「' + node.title + '」没有选择判断 CLI')
      else if (opts?.cliIds && !opts.cliIds.includes(profileId)) {
        errors.push('判断节点「' + node.title + '」引用的 CLI 档案已不存在：' + profileId)
      }
      if (!judge?.prompt?.trim() && !judge?.promptRefs?.length) {
        errors.push('判断节点「' + node.title + '」没写判断提示词，也没有引用知识')
      }
      validatePromptRefs(node, judge?.promptRefs)
      if (judge?.maxRuns !== undefined && (!Number.isInteger(judge.maxRuns) || judge.maxRuns < 1 || judge.maxRuns > 50)) {
        errors.push('判断节点「' + node.title + '」的执行次数上限必须是 1–50 之间的整数')
      }
      const counts = branchEdgeCounts(edges, node.id)
      if (counts.pass !== 1) errors.push('判断节点「' + node.title + '」必须且只能有一条「通过」出边（当前 ' + counts.pass + ' 条）')
      if (counts.fail !== 1) errors.push('判断节点「' + node.title + '」必须且只能有一条「不通过」出边（当前 ' + counts.fail + ' 条）')
      if (counts.untagged > 0) errors.push('判断节点「' + node.title + '」有 ' + counts.untagged + ' 条出边没有标记通过 / 不通过')
      for (const edge of edges) {
        if (edge.from === node.id && edge.to === node.id) errors.push('判断节点「' + node.title + '」的出口不能连回自己')
      }
      validateReferences(node)
    }
    if (node.kind === 'confirm' && !node.confirm?.question?.trim()) errors.push('节点「' + node.title + '」没写确认文案')
    if (node.kind === 'summary' && !node.summary?.prompt?.trim()) errors.push('节点「' + node.title + '」没写总结提示词')
  }
  return [...new Set(errors)]
}

/**
 * 整份流程说明（会话启动时渲染成 flow/flow.md）。
 * 只给界面排障与人工查看：不要投给主 CLI，里面有各节点的任务正文，
 * 模型读到后会自行开工，破坏「主 CLI 只调度、子 CLI 执行」的分工。
 */
export function renderFlowDoc(flow: FlowConfig): string {
  const nexts = nextsMap(flow.nodes, flow.edges)
  const lines: string[] = ['# ' + flow.name, '', '这是一份 MyClis CLI 编排，应用会按下面的顺序逐步推进。', '']
  let seq = 0
  for (const id of flattenOrder(flow)) {
    const node = flow.nodes.find((item) => item.id === id)
    if (!node || node.kind === 'start' || node.kind === 'end') continue
    seq += 1
    lines.push('## ' + seq + '. ' + node.title + '（' + KIND_LABEL[node.kind] + '）')
    if (node.kind === 'cli') {
      lines.push('执行方式：' + (node.cli?.readOnly ? '只读检查，不改业务代码' : '允许改动代码') + '；共 ' + (node.cli?.targets?.length ?? 0) + ' 个 CLI 并行。')
      for (const target of node.cli?.targets ?? []) {
        const docPath = normalizeDocPath(target.outputFile)
        lines.push('- ' + target.profileId + '：' + target.prompt + promptRefsLabel(target.promptRefs) + (docPath ? '（固定产出：' + docPath + '，保存于本次任务目录）' : ''))
      }
      const refs = referencesOf(node).map((ref) => {
        const refNode = flow.nodes.find((item) => item.id === ref.nodeId)
        const target = refNode?.cli?.targets.find((item) => item.id === ref.targetId)
        return (refNode?.title ?? ref.nodeId) + ' · ' + docLabelOfTarget(target)
      })
      if (refs.length > 0) lines.push('引用前序产出：' + refs.join('、') + '（这些文档会一并交给上面的 CLI 阅读）')
    } else if (node.kind === 'judge') {
      lines.push(
        '判断方式：单个 CLI 按提示词要求给出通过 / 不通过结论。MyClis 不会强制只读权限，实际权限由所选 CLI 档案决定，建议为判断节点选择只读权限的档案。'
      )
      lines.push('判断 CLI：' + (node.judge?.profileId ?? ''))
      lines.push('判断标准：' + (node.judge?.prompt ?? ''))
      if (node.judge?.promptRefs?.length) {
        lines.push('引用知识：' + node.judge.promptRefs.join('、') + '（执行时自动内联全文）')
      }
      lines.push(
        '执行次数上限：最多 ' +
          judgeMaxRuns(node.judge) +
          ' 次；「不通过」出口能回到本判断节点时按回环处理，达到上限后停在失败态，等待用户重试或跳过；若「不通过」出口不构成回环，则按普通分支继续。'
      )
      const refs = referencesOf(node).map((ref) => {
        const refNode = flow.nodes.find((item) => item.id === ref.nodeId)
        const target = refNode?.cli?.targets.find((item) => item.id === ref.targetId)
        return (refNode?.title ?? ref.nodeId) + ' · ' + docLabelOfTarget(target)
      })
      if (refs.length > 0) lines.push('引用前序产出：' + refs.join('、'))
    } else if (node.kind === 'confirm') {
      lines.push('停下来向用户确认：' + (node.confirm?.question ?? ''))
    } else if (node.kind === 'summary') {
      lines.push('总结指令：' + (node.summary?.prompt ?? ''))
    }
    const succ = flow.edges
      .filter((edge) => edge.from === id)
      .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))
      .map((edge) => {
        const title = flow.nodes.find((one) => one.id === edge.to)?.title ?? edge.to
        if (edge.branch === 'pass') return '通过 → ' + title
        if (edge.branch === 'fail') return '不通过 → ' + title
        return title
      })
    if (succ.length > 0) lines.push('后继：' + succ.join('；'))
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * 单个 CLI 执行节点的任务文档：拉起子终端前写在会话目录里，
 * 既给子 CLI 一份可读的总览，也决定结果文件的命名。
 * loop 存在时说明本轮是回环重跑，并指明上一轮判断报告已随任务附上。
 */
export interface FlowLoopContext {
  /** 触发本次回环的判断是第几次执行 */
  attempt: number
  judgeTitle: string
  /** 上一轮判断结果文件（绝对路径），渲染时只取文件名 */
  docPath: string
}

export function renderNodeDoc(flow: FlowConfig, node: FlowNode, seq: number, loop?: FlowLoopContext): string {
  const head = '# ' + flow.name + ' · 第 ' + seq + ' 步：' + node.title
  const scope = node.kind === 'judge'
    ? '本步只读判断：按提示词检查前序产出并给出通过 / 不通过结论，不要改动任何文件。'
    : node.cli?.readOnly
      ? '本步只读：检查并给出结论，不要改动任何业务代码。'
      : '本步需要实际改动代码，范围内的文件按步骤改，范围外一律不许动。'
  const lines: string[] = [head, '', scope, '']
  if (loop) {
    const docName = loop.docPath.split(/[\\/]/).pop() || loop.docPath
    lines.push('## 回环修复上下文', '')
    if (node.kind === 'judge') {
      lines.push(
        `这是上一轮判断之后的复判：第 ${loop.attempt} 次判断的不通过结论已随任务附上（${docName}）。`,
        '请先核对该报告里列出的问题是否已经修复，再按同一判断标准给出本轮结论。'
      )
    } else {
      lines.push(
        `本轮是第 ${loop.attempt} 次回环重跑：上一轮判断节点「${loop.judgeTitle}」给出了不通过结论，报告已随任务附上（${docName}）。`,
        '请先读这份报告，针对其中列出的问题修改；不要重复上一轮已经验证无效的做法。'
      )
    }
    lines.push('')
  }
  const refs = referencesOf(node)
  if (refs.length > 0) {
    const steps = stepNumbers(flow)
    lines.push('## 引用的前序产出', '')
    for (const ref of refs) {
      const refNode = flow.nodes.find((item) => item.id === ref.nodeId)
      if (!refNode) continue
      const target = refNode.cli?.targets.find((item) => item.id === ref.targetId)
      const label = '第 ' + (steps.get(ref.nodeId) ?? '?') + ' 步「' + refNode.title + '」：' + docLabelOfTarget(target)
      lines.push('- ' + label)
    }
    lines.push('', '上面这些文档会和本节点的任务说明一起发给 CLI，先读完再动手。', '')
  }
  if (node.kind === 'judge') {
    lines.push('## 判断标准', '', node.judge?.prompt ?? '', '')
    if (node.judge?.promptRefs?.length) {
      lines.push(
        '## 引用知识',
        '',
        '执行时已把以下知识的全文内联进本任务，不需要再去读取文件：',
        '',
        ...node.judge.promptRefs.map((name) => '- ' + name),
        ''
      )
    }
    lines.push(
      '## 结论协议',
      '',
      `完成判断后，把结论作为结果文件的最后一行：通过写 ${JUDGE_PASS_LINE}，不通过写 ${JUDGE_FAIL_LINE}。`,
      '这一行必须单独成行，不要添加其它前后缀，也不要在结论之后再写别的内容。',
      '不通过时必须在结论之前说明问题原因、需要回到哪一步修复以及修复建议。',
      '本判断节点最多执行 ' + judgeMaxRuns(node.judge) + ' 次。',
      ''
    )
    return lines.join('\n')
  }
  for (const target of node.cli?.targets ?? []) {
    const docPath = normalizeDocPath(target.outputFile)
    lines.push('## ' + target.profileId, '', target.prompt, '')
    if (target.promptRefs?.length) {
      lines.push('引用知识（全文已内联进本任务，无需再读文件）：' + target.promptRefs.join('、'), '')
    }
    if (docPath) lines.push('本目标的最终结论会被 MyClis 复制到本次任务目录下的 ' + docPath + '，供后续节点引用。', '')
  }
  return lines.join('\n')
}

/** 节点在执行序列里的步号（start / end 不计入） */
function stepNumbers(flow: FlowConfig): Map<string, number> {
  const map = new Map<string, number>()
  let seq = 0
  for (const id of flattenOrder(flow)) {
    const node = flow.nodes.find((item) => item.id === id)
    if (!node || node.kind === 'start' || node.kind === 'end') continue
    seq += 1
    map.set(id, seq)
  }
  return map
}

function reachableFrom(startId: string, nexts: Map<string, string[]>): Set<string> {
  const seen = new Set<string>()
  const stack = [startId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    if (seen.has(current)) continue
    seen.add(current)
    for (const next of nexts.get(current) ?? []) stack.push(next)
  }
  return seen
}

/** 反向可达：哪些节点能走到 end（顺着前驱图从 end 倒着走） */
function canReachTo(endId: string, preds: Map<string, string[]>): Set<string> {
  const seen = new Set<string>()
  const stack = [endId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    if (seen.has(current)) continue
    seen.add(current)
    for (const previous of preds.get(current) ?? []) stack.push(previous)
  }
  return seen
}

function hasCycle(nodes: FlowNode[], edges: FlowEdge[]): boolean {
  const nexts = nextsMap(nodes, edges)
  const state = new Map<string, 0 | 1 | 2>()
  const dfs = (id: string): boolean => {
    const current = state.get(id) ?? 0
    if (current === 1) return true
    if (current === 2) return false
    state.set(id, 1)
    for (const next of nexts.get(id) ?? []) {
      if (dfs(next)) return true
    }
    state.set(id, 2)
    return false
  }
  for (const node of nodes) {
    if (dfs(node.id)) return true
  }
  return false
}