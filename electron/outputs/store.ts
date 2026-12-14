import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path'
import { CH } from '../../shared/types'
import type { OutputArtifact, OutputBundle, OutputMedia, OutputProducer, PresentRequest, TerminalInfo } from '../../shared/types'
import type { TerminalManager } from '../pty/terminals'
import { getAdapter } from '../cli/registry'
import { getDataDirectory } from '../config/dataDirectory'
import { IMAGES, VIDEOS, toDataUrl } from '../media'
import { OUTPUT_SCHEME } from './protocol'

type Emitter = (channel: string, payload: unknown) => void
const MARKDOWN = new Set(['.md', '.markdown'])
const URL_RE = /^https?:\/\//i
/** 归属键要拼进文件名：只放行 UUID 那类字符，挡掉来自渲染层与 bridge 的路径穿越 */
const SAFE_KEY = /^[A-Za-z0-9_-]{1,80}$/
/** 落盘清单里允许出现的产物类型 */
const MEDIA_KINDS = new Set(['markdown', 'image', 'video', 'url'])
/** 单个会话最多保留多少组产出 */
const KEEP_BUNDLES = 100

/** 落盘清单里的一条产物是否还能用：读回来的旧文件不能把输出区搞崩 */
function isArtifact(value: unknown): value is OutputArtifact {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<OutputArtifact>
  return (
    typeof item.id === 'string' &&
    typeof item.path === 'string' &&
    typeof item.label === 'string' &&
    typeof item.media === 'string' &&
    MEDIA_KINDS.has(item.media) &&
    typeof item.bytes === 'number' &&
    typeof item.mtime === 'number'
  )
}

/** 落盘清单里的产物路径是否仍落在该会话的工作目录内（网址产出没有本地文件，不参与校验） */
function withinWorkDir(workDir: string, target: string): boolean {
  const rel = relative(resolve(workDir), resolve(target))
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

/** 落盘清单里的一条是否还是能用的 bundle：读回来的旧文件不能把输出区搞崩 */
function isBundle(value: unknown): value is OutputBundle {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<OutputBundle>
  return (
    typeof item.id === 'string' &&
    typeof item.workDir === 'string' &&
    typeof item.title === 'string' &&
    typeof item.createdAt === 'number' &&
    (item.source === 'main-cli' || item.source === 'reviewer') &&
    typeof item.producer?.cliLabel === 'string' &&
    Array.isArray(item.artifacts) &&
    item.artifacts.length > 0 &&
    item.artifacts.every(isArtifact) &&
    // 清单在用户数据目录里，可能被手改：定位与视频播放都直接吃这里的路径，越界的整组丢掉
    item.artifacts.every((artifact) => artifact.media === 'url' || withinWorkDir(item.workDir as string, artifact.path))
  )
}

export class OutputStore {
  private bundles = new Map<string, OutputBundle[]>()
  /** 清单读失败（不是不存在）的会话：本次运行内不落盘，免得用空清单覆盖掉盘上原有产出 */
  private unreadable = new Set<string>()

  constructor(private terminals: TerminalManager, private emit: Emitter) {}

  /**
   * 归属键：优先用 workspaceSessionId（恢复历史会话后不变），没有才退回本次 pty id。
   * 传入的既可能是 pty id 也可能是 workspaceSessionId，两种都能落到同一份清单上。
   */
  private keyOf(sessionId: string): string {
    return this.terminals.get(sessionId)?.workspaceSessionId?.trim() || sessionId
  }

  /** 清单落在数据目录里：按会话身份一个文件，不做工作目录级共享清单（那会让新会话顶出别人的文档） */
  private fileOf(key: string): string | undefined {
    return SAFE_KEY.test(key) ? join(getDataDirectory(), 'outputs', `${key}.json`) : undefined
  }

  /** 内存未命中就按需读盘：重启应用后继续历史会话，之前的产出仍能在输出区看到 */
  private ensure(key: string): OutputBundle[] {
    const cached = this.bundles.get(key)
    if (cached) return cached
    // 读失败过的会话每次都重试：文件修好或删掉后要能恢复，不能一次失败就永久当没有
    const loaded = this.load(key, !this.unreadable.has(key))
    if (!loaded) {
      this.unreadable.add(key)
      return []
    }
    this.unreadable.delete(key)
    this.bundles.set(key, loaded)
    return loaded
  }

  /** 读不出来时返回 undefined，与「清单确实为空」区分开 */
  private load(key: string, report: boolean): OutputBundle[] | undefined {
    const file = this.fileOf(key)
    if (!file || !existsSync(file)) return []
    try {
      const raw = JSON.parse(readFileSync(file, 'utf-8')) as unknown
      return Array.isArray(raw) ? raw.filter(isBundle).slice(-KEEP_BUNDLES) : undefined
    } catch (error) {
      // 单个坏文件只影响它自己那个会话；同一个坏文件只在第一次报错，免得轮询时刷屏
      if (report) console.error(`读取输出清单失败：${file}`, error)
      return undefined
    }
  }

  private flush(key: string, list: OutputBundle[]): void {
    const file = this.fileOf(key)
    if (!file) return
    try {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(list), 'utf-8')
      renameSync(tmp, file)
    } catch (error) {
      console.error(`写输出清单失败：${file}`, error)
    }
  }

  publish(
    request: PresentRequest,
    source: OutputBundle['source'] = 'main-cli',
    sessionId?: string,
    producer?: OutputProducer
  ): OutputBundle {
    const given = request.workDir.trim()
    const want = (sessionId ?? request.session)?.trim()
    if (!given && !want) throw new Error('缺少 workDir（发布地址也没带会话 id）')
    // 会话标识命中就用它，产物根目录也以该会话的工作目录为准；否则按目录回退
    const main = this.terminals.mainForWorkDir(given, want)
    const workDir = resolve(main.workDir)
    const key = this.keyOf(main.id)
    // 同一路径已在输出区就不再重复成组：主 CLI 汇总时把子 CLI 结果文件二次 /present 会撞到这里
    const existing = this.ensure(key)
    const known = new Set(existing.flatMap((b) => b.artifacts.map((a) => a.path)))
    const artifacts = request.files
      .slice(0, 50)
      .map((file) => this.resolveArtifact(workDir, file.path, file.label))
      .filter((a) => !known.has(a.path))
    if (artifacts.length === 0) {
      // 全是已发布过的路径：幂等返回最近一组，不新建、不覆盖既有来源与命名
      const last = existing.at(-1)
      if (last) return this.copies([last])[0]
      throw new Error('files 至少要包含一个 Markdown、图片或网址')
    }
    const bundle: OutputBundle = {
      id: randomUUID(),
      sessionId: main.id,
      workDir,
      title: request.title?.trim() || artifacts[0].label,
      createdAt: Date.now(),
      source,
      // 子 CLI 发布时由调用方传入它自己的档案，主 CLI 发布就看主会话自己
      producer: producer ?? this.producerOf(main),
      artifacts
    }
    const list = [...existing, bundle].slice(-KEEP_BUNDLES)
    if (this.unreadable.has(key)) {
      // 清单读失败时既不缓存也不落盘：缓存会让修好后的文件读不回来，落盘会用空清单覆盖盘上产出
      console.error(`输出清单不可读，本次产出只显示不落盘：${key}`)
    } else {
      this.bundles.set(key, list)
      this.flush(key, list)
    }
    this.emit(CH.outputsChanged, { sessionId: main.id, bundles: this.copies(list) })
    return bundle
  }

  publishReviewer(
    parentSessionId: string,
    input: { title: string; file: string; label: string; producer: OutputProducer }
  ): void {
    const main = this.terminals.get(parentSessionId)
    if (!main) return
    this.publish(
      { workDir: main.workDir, title: input.title, files: [{ path: input.file, label: input.label }] },
      'reviewer',
      parentSessionId,
      input.producer
    )
  }

  /** 产物列表第二行要用的产生者身份：模型留空时由渲染层显示「默认」 */
  private producerOf(info: TerminalInfo): OutputProducer {
    const adapter = info.cli === 'shell' ? undefined : getAdapter(info.cli)
    return { cliLabel: adapter?.label ?? info.cli, model: info.model?.trim() || undefined }
  }

  /** 输出只属于产生它的那个会话：按会话身份分文件落盘，不做跨会话回填，否则新会话会顶出别人的文档 */
  list(sessionId: string): OutputBundle[] {
    return this.copies(this.ensure(this.keyOf(sessionId)))
  }

  /** 交出去的永远是副本：渲染层改了也不许写回主进程的清单 */
  private copies(list: OutputBundle[]): OutputBundle[] {
    return list.map((item) => ({ ...item, artifacts: item.artifacts.map((a) => ({ ...a })) }))
  }

  read(sessionId: string, artifactId: string): { media: OutputMedia; text?: string; dataUrl?: string; url?: string } {
    const bundle = this.list(sessionId).find((item) => item.artifacts.some((a) => a.id === artifactId))
    const artifact = bundle?.artifacts.find((item) => item.id === artifactId)
    if (!bundle || !artifact) throw new Error('输出文件不存在')
    if (artifact.media === 'url') return { media: 'url', text: artifact.path }
    if (artifact.media === 'video') return { media: 'video', url: `${OUTPUT_SCHEME}://artifact/${artifact.id}` }
    const checked = this.resolveArtifact(bundle.workDir, artifact.path, artifact.label)
    if (checked.media === 'markdown') return { media: 'markdown', text: readFileSync(checked.path, 'utf-8') }
    return { media: 'image', dataUrl: toDataUrl(checked.path) }
  }

  /** 播放协议按 id 反查视频路径：只认已发布的视频产物，找不到就返回 undefined */
  videoPath(artifactId: string): string | undefined {
    for (const list of this.bundles.values()) {
      for (const bundle of list) {
        const hit = bundle.artifacts.find((item) => item.id === artifactId)
        if (hit) return hit.media === 'video' ? hit.path : undefined
      }
    }
    return undefined
  }

  /** 资源管理器定位用：返回产物在本机的绝对路径（渲染层不自己拼路径）；网址产出没有本地文件 */
  locate(sessionId: string, artifactId: string): string {
    const bundle = this.list(sessionId).find((item) => item.artifacts.some((a) => a.id === artifactId))
    const artifact = bundle?.artifacts.find((item) => item.id === artifactId)
    if (!artifact) throw new Error('输出文件不存在')
    if (artifact.media === 'url') throw new Error('网址产出没有本地文件')
    return artifact.path
  }

  /** Markdown 内嵌图片：相对路径以该 md 所在目录为基准，且仍不得越出工作目录。 */
  readAsset(sessionId: string, artifactId: string, src: string): { dataUrl: string } {
    const bundle = this.list(sessionId).find((item) => item.artifacts.some((a) => a.id === artifactId))
    const artifact = bundle?.artifacts.find((item) => item.id === artifactId)
    if (!bundle || !artifact || artifact.media !== 'markdown') throw new Error('输出文件不存在或不是 Markdown')
    return { dataUrl: toDataUrl(this.resolveEmbeddedImage(bundle.workDir, dirname(artifact.path), src)) }
  }

  private resolveArtifact(workDir: string, given: string, label?: string): OutputArtifact {
    // 网址产出：跳过文件校验
    if (URL_RE.test(given)) {
      return { id: randomUUID(), label: label?.trim() || given, path: given, media: 'url', bytes: 0, mtime: Date.now() }
    }
    const root = realpathSync(workDir)
    const candidate = resolve(isAbsolute(given) ? given : join(workDir, given))
    if (!existsSync(candidate)) throw new Error(`输出文件不存在：${candidate}`)
    const actual = realpathSync(candidate)
    const rel = relative(root, actual)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`输出文件必须位于当前工作目录内：${candidate}`)
    }
    const stat = statSync(actual)
    if (!stat.isFile()) throw new Error(`输出路径不是文件：${candidate}`)
    const ext = extname(actual).toLowerCase()
    const media = MARKDOWN.has(ext)
      ? 'markdown'
      : IMAGES.has(ext)
        ? 'image'
        : VIDEOS.has(ext)
          ? 'video'
          : undefined
    if (!media) throw new Error(`不支持的输出文件类型：${ext || '无扩展名'}`)
    // 视频按流式播放（走自定义协议），只在这里挡住离谱的体积
    const cap = media === 'markdown' ? 5 * 1024 * 1024 : media === 'image' ? 20 * 1024 * 1024 : 200 * 1024 * 1024
    if (stat.size > cap) throw new Error(`输出文件过大：${candidate}`)
    return { id: randomUUID(), label: label?.trim() || basename(actual), path: actual, media, bytes: stat.size, mtime: stat.mtimeMs }
  }

  private resolveEmbeddedImage(workDir: string, baseDir: string, src: string): string {
    const raw = src.split(/[?#]/)[0].trim()
    let clean = raw
    try {
      clean = decodeURIComponent(raw)
    } catch {
      // 非法转义时按原样处理，交给边界校验兜底
    }
    if (!clean) throw new Error('图片路径为空')
    if (isAbsolute(clean) || /^[a-z][a-z0-9+.-]*:/i.test(clean)) {
      throw new Error(`只支持 Markdown 内的相对图片路径：${raw}`)
    }
    const candidate = resolve(baseDir, clean)
    if (!existsSync(candidate)) throw new Error(`图片不存在：${clean}`)
    const root = realpathSync(workDir)
    const actual = realpathSync(candidate)
    const rel = relative(root, actual)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`图片必须位于当前工作目录内：${clean}`)
    }
    if (!statSync(actual).isFile()) throw new Error(`图片路径不是文件：${clean}`)
    if (!IMAGES.has(extname(actual).toLowerCase())) throw new Error(`不支持的图片类型：${clean}`)
    if (statSync(actual).size > 20 * 1024 * 1024) throw new Error(`图片过大：${clean}`)
    return actual
  }
}
