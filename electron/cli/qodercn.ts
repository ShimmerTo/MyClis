import { join } from 'path'
import { createQoderAdapter } from './qoder'

/**
 * 国内版 Qoder CLI（qoderclicn）：与 qodercli 同一套命令行与会话目录，
 * 配置根换成 ~/.qoder-cn。安装器落在 ~/.qoder-cn/bin/qoderclicn，走原生 update 升级。
 */
export const qoderCnAdapter = createQoderAdapter({
  id: 'qodercn',
  label: 'Qoder CLI CN',
  candidates: ['qoderclicn'],
  configDir: '.qoder-cn',
  knownExes: (home) => [
    join(home, '.qoder-cn', 'bin', 'qoderclicn', 'qoderclicn.exe'),
    join(home, '.qoder-cn', 'entry', 'qoder-cn.cmd'),
    join(home, '.qoder-cn', 'entry', 'qodercn.cmd')
  ]
})
