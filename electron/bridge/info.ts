import { mkdirSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { BRIDGE_INFO_FILE } from '../../shared/skillPrompts'

/**
 * 把当前 bridge 地址写进工作目录的兜底文件（<workDir>/.clichilds/bridge.json）。
 *
 * bridge 端口是随机端口，每次应用启动都会变：恢复历史会话时，旧对话里的旧端口必然已失效。
 * 注入要求 CLI 在连不上时读这份文件取当前地址，所以每次会话启动都要重写一遍。
 */
export function writeBridgeInfo(workDir: string, bridgeUrl: string): void {
  try {
    const file = join(workDir, BRIDGE_INFO_FILE)
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ url: bridgeUrl }, null, 2)}\n`, 'utf-8')
    renameSync(tmp, file)
  } catch (error) {
    console.error('写 bridge 地址兜底文件失败', error)
  }
}
