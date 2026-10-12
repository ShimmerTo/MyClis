!include "nsProcess.nsh"

; ==============================================================================
; 检测并关闭已运行的 MyClis 进程
; 覆盖两个时机：
; 1. customInit: 双击打开安装程序时立即检测，弹出提示让用户确认关闭；
; 2. customCheckAppRunning: 点击安装正式解压写入文件前做二次兜底保障。
; ==============================================================================

!macro ENSURE_MYCLIS_CLOSED _SUFFIX
  Push $0
  Push $1

  ; 如果当前安装程序自身被重命名为 myclis.exe，跳过自查防死锁
  StrCmp "$EXEFILE" "myclis.exe" .not_running_${_SUFFIX}

  ${nsProcess::FindProcess} "myclis.exe" $0
  ; $0 == 0 说明系统中检测到了正在运行的 myclis.exe
  StrCmp $0 0 0 .not_running_${_SUFFIX}

  ; 弹窗提示用户是否关闭（静默模式下默认选 IDOK）
  MessageBox MB_OKCANCEL|MB_ICONQUESTION \
    "检测到 MyClis 正在运行。$\r$\n$\r$\n点击【确定】将自动关闭 MyClis 并继续安装；$\r$\n点击【取消】将退出安装程序。" \
    /SD IDOK IDOK .do_close_${_SUFFIX} IDCANCEL .abort_${_SUFFIX}

.abort_${_SUFFIX}:
  ${nsProcess::Unload}
  Pop $1
  Pop $0
  Quit

.do_close_${_SUFFIX}:
  DetailPrint "正在尝试关闭已运行的 MyClis..."
  ; 优先尝试优雅关闭（向主窗口发送 WM_CLOSE 消息）
  ${nsProcess::CloseProcess} "myclis.exe" $0

  ; 轮询等待退出，每 500ms 检查一次，最多等待约 2 秒
  StrCpy $1 0
.wait_loop_${_SUFFIX}:
  Sleep 500
  ${nsProcess::FindProcess} "myclis.exe" $0
  StrCmp $0 0 0 .success_${_SUFFIX}
  IntOp $1 $1 + 1
  IntCmp $1 4 0 .wait_loop_${_SUFFIX} .wait_loop_${_SUFFIX}

  ; 若超过 2 秒仍未退出，则强制结束进程（TerminateProcess）
  DetailPrint "正在强制结束 MyClis 进程..."
  ${nsProcess::KillProcess} "myclis.exe" $0
  Sleep 500

  ; 再次确认是否已完全退出
  ${nsProcess::FindProcess} "myclis.exe" $0
  StrCmp $0 0 0 .success_${_SUFFIX}

  ; 极端情况下若仍无法关闭（例如权限不足），提示用户重试或手动关闭
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
    "未能关闭正在运行的 MyClis，请手动关闭后重试。" \
    /SD IDCANCEL IDRETRY .do_close_${_SUFFIX}
  ${nsProcess::Unload}
  Pop $1
  Pop $0
  Quit

.success_${_SUFFIX}:
  ${nsProcess::Unload}

.not_running_${_SUFFIX}:
  Pop $1
  Pop $0
!macroend

!macro customInit
  !insertmacro ENSURE_MYCLIS_CLOSED "init"
!macroend

!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    !insertmacro ENSURE_MYCLIS_CLOSED "un"
  !else
    !insertmacro ENSURE_MYCLIS_CLOSED "inst"
  !endif
!macroend
