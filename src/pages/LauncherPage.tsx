import { ShellRail } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { LaunchHome } from '../components/LaunchHome'
import type { LaunchHandler } from '../components/useLaunchForm'
import type { LaunchPrefill } from '../launchPrefill'

interface Props {
  onNav: (v: View) => void
  /** initialPrompt：新会话就绪后自动投递的提示词（「用其他 CLI 继续」用） */
  onLaunch: LaunchHandler
  /** 便签页执行带来的预填：预勾选便签并指定主项目目录 */
  prefill?: LaunchPrefill | null
  /** 预填已被工作台读取，调用方据此清空，避免再次进入时重复带入 */
  onPrefillConsumed?: () => void
}

/** 启动首页：左侧导轨 + Qoder 风格的居中工作区（目录行「+」也进这页） */
export default function LauncherPage({ onNav, onLaunch, prefill, onPrefillConsumed }: Props): JSX.Element {
  return (
    <div className="shell">
      <ShellRail view="launch" onNav={onNav} />
      <main className="shell-main launch-home-main">
        <LaunchHome onNav={onNav} onLaunch={onLaunch} prefill={prefill} onPrefillConsumed={onPrefillConsumed} />
      </main>
    </div>
  )
}
