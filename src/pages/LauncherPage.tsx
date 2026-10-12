import { useSettings } from '../store'
import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { LaunchPanel, type LaunchHandler } from '../components/LaunchModal'
import { LoadingOverlay } from '../components/LoadingOverlay'

interface Props {
  onNav: (v: View) => void
  /** initialPrompt：新会话就绪后自动投递的提示词（「用其他 CLI 继续」用） */
  onLaunch: LaunchHandler
}

/** 启动页：共用左侧导轨 + 启动面板；面板本体与目录行「+」弹出的启动弹窗是同一份 */
export default function LauncherPage({ onNav, onLaunch }: Props): JSX.Element {
  const { cfg, loadError } = useSettings()

  if (loadError) return <div className="launch"><div className="boot"><p className="error">加载失败：{loadError}</p></div></div>
  if (!cfg) return <LoadingOverlay text="正在加载配置…" sub="读完配置就能选择项目与 CLI" full />

  return (
    <AppShell
      view="launch"
      onNav={onNav}
      title="启动工作台"
      desc="选择项目目录（可多选，第一个为主项目）与主 CLI，点击下方「启动」进入嵌入式终端"
    >
      <LaunchPanel onNav={onNav} onLaunch={onLaunch} />
    </AppShell>
  )
}
