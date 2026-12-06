; ============================================================
; InfoCard NSIS 安装/卸载钩子（配合 Tauri 出厂 NSIS 模板使用）
;
; 1. 安装/卸载前静默结束可能锁住安装目录文件的进程。
;    起因：InfoCard 的本地识别服务 llama-server.exe 会常驻后台，
;          锁住 <安装目录>\vlm\bin\*.dll，导致覆盖安装时报
;          "无法打开要写入的文件 ... ggml-base.dll"。
;    用 nsExec::ExecToLog 调用 taskkill：无黑窗、输出进安装日志。
;
; 2. 卸载前询问是否一并删除本地数据（剪贴板历史、信息卡片、资料夹）。
;    默认按钮是「是」；选「否」则只卸载程序，数据原样保留。
;    删除前会读 data\custom-root.txt，用户在设置里把数据挪到别的盘时，
;    删的是那个真实目录，而不是只删 <安装目录>\data。
; ============================================================

!include "LogicLib.nsh"

; 装完是否要打开说明书。POSTINSTALL 里置 "1"，.onGUIEnd 里消费，
; 这样「装完立即弹」变成「点完成之后再弹」。
Var IcManualPending

!macro KillInfoCardProcesses
  nsExec::ExecToLog 'taskkill /F /IM "infocard.exe" /T'
  nsExec::ExecToLog 'taskkill /F /IM "llama-server.exe" /T'
  Sleep 800
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro KillInfoCardProcesses
!macroend

; 装完只留一个快捷方式。
; perMachine 安装时 Tauri 把快捷方式写在公共位置（公共桌面 / ProgramData 开始菜单），
; 而早前那套自绘安装器写在当前用户位置（用户桌面 / AppData 开始菜单），
; 两份指向同一个 infocard.exe，桌面上就会看到两个图标。
; 这里检测"公共位置已存在"，存在就删掉当前用户位置的两份。
!macro NSIS_HOOK_POSTINSTALL
  SetShellVarContext all
  StrCpy $R6 ""
  ${If} ${FileExists} "$DESKTOP\InfoCard.lnk"
    StrCpy $R6 "all"
  ${EndIf}
  SetShellVarContext current
  ${If} $R6 == "all"
    Delete "$DESKTOP\InfoCard.lnk"
    Delete "$SMPROGRAMS\InfoCard.lnk"
  ${EndIf}
  SetShellVarContext all

  ; 说明书留到用户点「完成」、安装向导真正关闭时再打开。
  ; POSTINSTALL 阶段向导还在前台，此时 ExecShell 会把浏览器压到安装窗口后面，
  ; 所以这里只打标记，真正的打开动作交给下面的 .onGUIEnd。
  StrCpy $IcManualPending "1"
!macroend

; 安装向导关闭时触发（点「完成」或右上角关闭都会走到这里）。
; $IcManualPending 只在安装流程完整跑完 POSTINSTALL 后才为 "1"，
; 中途取消 / 静默安装都不会弹。
Function .onGUIEnd
  ${If} $IcManualPending == "1"
    IfSilent ic_manual_done
    ${If} ${FileExists} "$INSTDIR\InfoCard-使用说明书.html"
      ExecShell "open" "$INSTDIR\InfoCard-使用说明书.html"
    ${EndIf}
  ${EndIf}
  ic_manual_done:
FunctionEnd

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro KillInfoCardProcesses

  ; 两处快捷方式都清掉（卸载器自己只删它建的那一份）
  SetShellVarContext all
  Delete "$DESKTOP\InfoCard.lnk"
  Delete "$SMPROGRAMS\InfoCard.lnk"
  SetShellVarContext current
  Delete "$DESKTOP\InfoCard.lnk"
  Delete "$SMPROGRAMS\InfoCard.lnk"
  SetShellVarContext all

  ; 解析真实数据目录：默认 <安装目录>\data，被 custom-root.txt 指走就用指针里的路径
  StrCpy $R1 "$INSTDIR\data"
  ${If} ${FileExists} "$INSTDIR\data\custom-root.txt"
    FileOpen $R2 "$INSTDIR\data\custom-root.txt" r
    FileRead $R2 $R1
    FileClose $R2
    ; 去掉行尾的 CR / LF
    ic_trim:
      StrCpy $R3 $R1 1 -1
      ${If} $R3 == "$\r"
      ${OrIf} $R3 == "$\n"
        StrCpy $R1 $R1 -1
        Goto ic_trim
      ${EndIf}
  ${EndIf}

  MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON1 \
    "卸载前是否同时删除 InfoCard 的本地数据？$\r$\n$\r$\n包含：剪贴板历史、信息卡片、资料夹。$\r$\n位置：$R1$\r$\n$\r$\n删除后无法恢复。选「否」则只卸载程序，数据保留。" \
    IDNO ic_keep_data

  StrLen $R4 "$R1"
  ${If} $R4 > 3
    RMDir /r "$R1"
  ${EndIf}

  ic_keep_data:
!macroend