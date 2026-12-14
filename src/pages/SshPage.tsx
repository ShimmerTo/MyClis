import { AppShell } from '../components/AppShell'
import type { View } from '../components/AppShell'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { useSettings } from '../store'
import { setSshUi } from '../ssh/store'
import { SshPageContent } from '../ssh'

export default function SshPage({ onNav }: { onNav: (view: View) => void }): JSX.Element {
  const { loadError } = useSettings()
  return (
    <AppShell
      view="ssh"
      onNav={onNav}
      title="SSH"
      desc="添加服务器、测试连接、打开终端；并决定哪个项目的 AI 可以用哪台服务器"
      actions={<button className="primary" type="button" onClick={() => setSshUi({ newConnection: true })}>添加服务器</button>}
    >
      {loadError && <p className="error" role="alert">{loadError}</p>}
      <ErrorBoundary label="SSH 页面">
        <SshPageContent />
      </ErrorBoundary>
    </AppShell>
  )
}
