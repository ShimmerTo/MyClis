/**
 * 便签页「执行」带到新版启动工作台的预填参数。
 * 由 App 以 state 传给 LauncherPage → LaunchHome；LaunchHome 读取后标记已消费，
 * 避免离开工作台再回来重复带入同一批便签。
 * 每次执行必须传入新对象：使用方按对象引用去重，父级禁止每次渲染重建同一批次。
 */
export interface LaunchPrefill {
  /** 预勾选的便签；允许跨工作目录 */
  noteIds: string[]
  /** 主项目目录；空 = 沿用启动页当前选择（便签落在逻辑分组时） */
  workDir: string
  /** 便签上次执行用的 CLI 档案；空或不可用时回落到启动页默认 */
  profileId?: string
}
