/**
 * 在 WSL 发行版内装 Linux 版 Node.js。
 *
 * 为什么要有这一步：发行版里常常只有 Windows 侧 nvm4w 留下的 `npm` 垫片（`/mnt/c/...`），
 * 那是 `#!/bin/sh` + `exec node`，在 bash 里直接 `exec: node: not found`。CLI 装不上，
 * 点「安装」只能报错让用户自己去装 —— 这里把它变成一键。
 *
 * 装法就是社区通用的那套 nvm 流程：官方 install.sh 装好 nvm（版本管理与 rc 写入都由它负责），
 * 再 `nvm install --lts`。落选的是我们自己下官方 tarball 落到 `~/.local` 那套，实测踩了三个坑：
 *   1. `bash -lc` 是非交互 shell，读不到 `~/.bashrc` 里的 nvm 加载段（见 wslenv.ts），用户在自己
 *      终端里装好的 node 被判成「没装」，于是每次都被拉着重新下载一遍 tarball；
 *   2. 两份 node 并存，GUI 检测到一个、用户终端里跑的是另一个，命令行工具装到哪边都可能错位；
 *   3. 为了把全局命令塞进 PATH，强行往 rc 里写 `NPM_CONFIG_PREFIX=~/.local`，反过来盖掉用户自设的
 *      npm prefix，还给用户留下一段摘不干净的托管配置。
 * 交给 nvm 统一管之后，装完就是用户自己敲 `curl … | bash` + `nvm install --lts` 得到的状态，
 * 不再有两套安装体系打架；检测那边也走同一份引导，认的就是他正在用的那份 node。
 *
 * 下载与执行都在发行版里跑（curl/wget），主进程只负责挑 URL。
 */
import type { CliEnv } from './env'
import { execInEnv, envLabelOf, pickFailureLine } from './env'

/** nvm 版本：pin 到一个确定的 tag，`master` 的 install.sh 会跟着上游随时变 */
const NVM_VERSION = 'v0.40.8'

/** 安装脚本优先取官方地址，拿不到再走 CDN 镜像（raw.githubusercontent.com 在不少网络里不通） */
const NVM_INSTALLER_PRIMARY = `https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_VERSION}/install.sh`
const NVM_INSTALLER_MIRROR = `https://fastly.jsdelivr.net/gh/nvm-sh/nvm@${NVM_VERSION}/install.sh`

/** nvm 取 Node 包同样会遇到 nodejs.org 不通，重试一次时换这个镜像 */
const NODE_MIRROR = 'https://npmmirror.com/mirrors/node'

const versionPattern = /^v\d+\.\d+\.\d+$/
let nodeBusy = false

/** 装完之后在新登录 shell 里验收：node 路径、node 版本、npm 版本一次取回 */
function verifyNode(env: CliEnv): Promise<{ path: string; version: string; npm: string }> {
  const line = 'printf \'%s\\t%s\\t%s\\n\' "$(command -v node || true)" "$(node -v 2>/dev/null || true)" "$(npm -v 2>/dev/null || true)"'
  return execInEnv(env, line, 60_000).then((result) => {
    const [path = '', version = '', npm = ''] = result.stdout.split('\t')
    return { path: path.trim(), version: version.trim(), npm: npm.trim() }
  })
}

/** 把值包成 shell 单引号字面量：我们下发的只有 URL 与标记串，仍然按最严的写法转义 */
function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 安装脚本正文。除最后一行的结果外不许向 stdout 写任何东西 —— 返回值靠制表符分字段解析。
 *
 * 开头先问「是不是已经有一份能跑的 Linux 版 node」：有就原样沿用（REUSE），一份字节都不下载。
 * 用户自己装过的必须优先用他的，这是这一版相对上一版最实质的变化 —— 上一版不知道用户已经有，
 * 只认自己落在 `~/.local` 的那份，于是永远再装一遍。
 * `/mnt/` 开头的是 Windows 侧垫片，在 bash 里跑不起来，不算「已装」。
 */
function installScript(primary: string, mirror: string): string {
  return `set -e
node_now=$(command -v node || true)
if [ -n "$node_now" ]; then
  case "$node_now" in
    /mnt/*) ;;
    *) printf 'REUSE\\t%s\\t%s\\n' "$node_now" "$(node -v 2>/dev/null || true)"; exit 0 ;;
  esac
fi
fetch_script() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 1 --connect-timeout 15 "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O - "$1"
  else
    return 1
  fi
}
installer=""
for url in ${quote(primary)} ${quote(mirror)}; do
  if installer=$(fetch_script "$url") && [ -n "$installer" ]; then
    break
  fi
done
if [ -z "$installer" ]; then
  echo "REFUSE_NO_NVM_INSTALLER" >&2
  exit 30
fi
NVM_DIR="$HOME/.nvm"
export NVM_DIR
if ! printf '%s\\n' "$installer" | bash; then
  echo "NVM_SETUP_FAILED" >&2
  exit 31
fi
. "$NVM_DIR/nvm.sh" >/dev/null 2>&1
if ! nvm install --lts; then
  NVM_NODEJS_ORG_MIRROR=${quote(NODE_MIRROR)} nvm install --lts || { echo "NVM_NODE_FAILED" >&2; exit 32; }
fi
nvm alias default "$(nvm current)" >/dev/null 2>&1 || true
printf '%s\\t%s\\n' "$(command -v node)" "$(node -v)"`
}

/** 安装失败的原因：先把 wsl.exe 自己的告警剥掉，再看脚本吐出来的那几个哨兵词 */
function failureNote(distroName: string, code: number | null, reason?: string): string {
  if (reason?.startsWith('REFUSE_NO_NVM_INSTALLER')) {
    return `${distroName} 内没能取到 nvm 安装脚本，未执行安装。可能连不上 GitHub 与镜像；请在发行版里先确认网络，或手动装好 curl/wget 后重试`
  }
  if (reason?.startsWith('NVM_SETUP_FAILED')) {
    return `${distroName} 内 nvm 安装脚本执行失败，未改动 Node.js。脚本通常需要 git 或 curl 之一`
  }
  if (reason?.startsWith('NVM_NODE_FAILED')) {
    return `${distroName} 内 nvm 已就位，但 LTS 版 Node.js 下载失败（官方源与 npmmirror 都试过），未执行 CLI 安装`
  }
  console.error('WSL 内安装 Node.js 失败', { distro: distroName, code, reason })
  return `${distroName} 内安装 Node.js 失败${reason ? `：${reason.slice(0, 200)}` : ''}。网络不通或该发行版缺下载工具时会卡在这一步，未执行 CLI 安装`
}

/**
 * 在指定发行版内安装 Linux 版 Node.js（nvm → LTS）。
 * 返回验收过的 node 路径与版本；任何一步没成都抛错，绝不回报「已安装」。
 */
export async function installNodeInWsl(env: CliEnv): Promise<{ version: string; path: string }> {
  const distroName = env.resolvedDistro || env.distro || '该发行版'
  if (env.runtime !== 'wsl') throw new Error(`${envLabelOf(env)} 不需要在发行版内安装 Node.js`)
  if (!env.home) throw new Error(`无法进入 ${envLabelOf(env)}：${env.resolveError ?? '家目录未解析'}，未执行安装`)
  if (nodeBusy) throw new Error(`${distroName} 内正在安装 Node.js，请等它结束`)
  nodeBusy = true
  try {
    const tools = await execInEnv(
      env,
      'printf \'%s\\t%s\\t%s\\n\' "$(command -v curl || true)" "$(command -v wget || true)" "$(command -v tar || true)"',
      60_000
    )
    if (tools.timedOut) throw new Error(`进入 ${distroName} 检查安装工具超时，未执行安装`)
    const [curlPath = '', wgetPath = '', tarPath = ''] = tools.stdout.split('\t')
    if (!curlPath.trim() && !wgetPath.trim()) throw new Error(`${distroName} 内既没有 curl 也没有 wget，无法下载安装脚本；请先安装其中之一`)
    if (!tarPath.trim()) throw new Error(`${distroName} 内没有 tar，无法完成后续安装；请先安装 tar`)

    const result = await execInEnv(env, installScript(NVM_INSTALLER_PRIMARY, NVM_INSTALLER_MIRROR), 900_000)
    if (result.timedOut) throw new Error(`${distroName} 内安装 Node.js 超时（15 分钟），请检查网络后重试`)
    if (result.code !== 0) {
      throw new Error(failureNote(distroName, result.code, pickFailureLine(result.stderr, result.stdout)))
    }

    const checked = await verifyNode(env)
    if (!checked.path || checked.path.startsWith('/mnt/')) {
      throw new Error(
        `Node.js 安装已完成，但新开的登录 shell 里 node 仍是「${checked.path || '未找到'}」：` +
          `PATH 未生效。请检查 ${distroName} 内的 ~/.profile / ~/.bashrc 是否被覆盖了`
      )
    }
    if (!versionPattern.test(checked.version) || !checked.npm) {
      throw new Error(`Node.js 已落在 ${checked.path}，但验收没跑通（node=${checked.version || '无输出'}，npm=${checked.npm || '无输出'}），未执行 CLI 安装`)
    }
    return { version: checked.version, path: checked.path }
  } finally {
    nodeBusy = false
  }
}
