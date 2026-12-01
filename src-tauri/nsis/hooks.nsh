; ============================================================
; InfoCard NSIS 安装/卸载钩子
;
; 目的：安装或卸载前静默结束可能锁住安装目录文件的进程。
; 起因：InfoCard 的本地识别服务 llama-server.exe 会常驻后台，
;       锁住 C:\InfoCard\vlm\bin\*.dll，导致覆盖安装时报
;       "无法打开要写入的文件 ... ggml-base.dll"。
;       主程序 infocard.exe 也可能未从托盘完全退出。
;
; 通过 tauri.conf.json 的 bundle.windows.nsis.installerHooks 引入，
; 不修改 installer.nsi 模板本体，Tauri 升级模板时不受影响。
; 使用 nsExec::ExecToLog 调用 taskkill：无黑窗、输出进安装日志。
; 进程不存在时 taskkill 返回非 0，此处忽略返回值，不影响安装流程。
; ============================================================

!macro KillInfoCardProcesses
  ; 结束主程序（可能仍从托盘运行）
  nsExec::ExecToLog 'taskkill /F /IM "infocard.exe" /T'
  ; 结束本地识别服务（锁住 vlm\bin\*.dll 的元凶）
  nsExec::ExecToLog 'taskkill /F /IM "llama-server.exe" /T'
  ; 给系统一点时间释放文件句柄
  Sleep 800
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro KillInfoCardProcesses
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro KillInfoCardProcesses
!macroend
