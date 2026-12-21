Unicode true
RequestExecutionLevel user
ManifestDPIAware true
SetCompressor /SOLID lzma
SetCompressorDictSize 16
SetDatablockOptimize on
CRCCheck force
!include MUI2.nsh
!include x64.nsh
!include LogicLib.nsh
!include "config.nsh"

!define PUBLISHER "彗心（Huixin）项目著作权人"
!define LOCATION "$LOCALAPPDATA\Programs\Huixin"
!define APPKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Huixin"
!define MENU "$SMPROGRAMS\彗心 (Huixin).lnk"
!define LINK "$DESKTOP\彗心 (Huixin).lnk"
Name "彗心"
Caption "彗心 · 安装"
BrandingText "Huixin  ${VERSION}"
InstallDir "${LOCATION}"
OutFile "${OUT}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "彗心"
VIAddVersionKey "FileDescription" "彗心安装程序"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "Copyright © 2026 ${PUBLISHER}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "OriginalFilename" "Huixin-Setup.exe"

!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_WELCOMEFINISHPAGE_BITMAP "brand.bmp"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装或升级彗心"
!define MUI_WELCOMEPAGE_TEXT "在同一个工作台管理项目、任务和多个智能体。$\r$\n$\r$\n程序仅安装到当前用户的账户，包含桌面端和本地运行环境。如检测到旧版本彗心，将自动执行覆盖升级并完整保留你的个人数据与凭据。$\r$\n$\r$\n安装位置$\r$\n$INSTDIR"
!insertmacro MUI_PAGE_WELCOME
!define MUI_LICENSEPAGE_CHECKBOX
!insertmacro MUI_PAGE_LICENSE "license.txt"
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "彗心已安装"
!define MUI_FINISHPAGE_TEXT "现在可以从开始菜单打开彗心。首次启动后，请添加项目并选择自己的模型来源。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\Huixin.exe"
!define MUI_FINISHPAGE_RUN_TEXT "打开彗心"
!define MUI_FINISHPAGE_SHOWREADME ""
!define MUI_FINISHPAGE_SHOWREADME_TEXT "创建桌面快捷方式"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION AddDesktopLink
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Var IS_UPGRADE
Var OLD_VERSION

Function .onInit
  SetShellVarContext current
  StrCpy $INSTDIR "${LOCATION}"
  StrCpy $IS_UPGRADE "0"
  StrCpy $OLD_VERSION ""
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "此版本需要 64 位 Windows。" /SD IDOK
    Abort
  ${EndIf}
  SetRegView 64
  IfFileExists "$INSTDIR\*.*" 0 done
    ; Allow safe in-place upgrade over a verified existing Huixin installation
    ; while preserving all personal data under %LOCALAPPDATA%\Huixin\standalone.
    ReadRegStr $0 HKCU "${APPKEY}" "InstallLocation"
    ReadRegStr $OLD_VERSION HKCU "${APPKEY}" "DisplayVersion"
    StrCmp $0 "$INSTDIR" 0 foreign
    IfFileExists "$INSTDIR\package-manifest.json" upgrade
    IfFileExists "$INSTDIR\Huixin.exe" upgrade foreign
  upgrade:
    StrCpy $IS_UPGRADE "1"
    Goto done
  foreign:
    MessageBox MB_ICONSTOP "安装目录已有非彗心程序文件。请先检查目录中的文件后再试。升级彗心会保留你的个人数据。" /SD IDOK
    Abort
  done:
FunctionEnd

Function CheckDirectory
  Pop $0
  System::Call 'kernel32::GetFileAttributesW(w r0)i.r1 ?e'
  Pop $2
  IntCmp $1 -1 unavailable
  ; FILE_ATTRIBUTE_REPARSE_POINT includes junctions and symbolic links.
  IntOp $2 $1 & 0x400
  IntCmp $2 0 safe unsafe unsafe
  unavailable:
    ; Missing directories will be created during install or upgrade.
    StrCmp $2 2 safe
    StrCmp $2 3 safe
  unsafe:
    MessageBox MB_ICONSTOP "程序目录已被链接或无法核实，请检查安装位置后重试。未写入任何文件。" /SD IDOK
    Abort
  safe:
FunctionEnd

Function AddDesktopLink
  IfFileExists "${LINK}" done
  CreateShortcut "${LINK}" "$INSTDIR\Huixin.exe"
  IfErrors done
  WriteRegDWORD HKCU "${APPKEY}" "DesktopLink" 1
  done:
FunctionEnd

Section "彗心"
  SetShellVarContext current
  SetRegView 64
  CreateDirectory "$LOCALAPPDATA\Programs"
  StrCmp $IS_UPGRADE "1" upgrade_prepare fresh_prepare
  fresh_prepare:
    ; Do not merge with an unrelated folder or a concurrent fresh installation.
    System::Call 'kernel32::CreateDirectoryW(w "$INSTDIR", p 0)i.r0'
    StrCmp $0 0 failed
    SetOverwrite off
    Goto extract_files
  upgrade_prepare:
    ; Verify every target directory before overwriting any file during upgrade.
    !include "install-preflight.nsh"
    ; Never terminate a running workspace, including a detached task host.
    ${For} $1 0 1
      StrCpy $2 "$INSTDIR\Huixin.exe"
      StrCmp $1 0 +2
        StrCpy $2 "$INSTDIR\resources\app\runtime\node.exe"
      IfFileExists "$2" 0 skip_upgrade_lock
      System::Call 'kernel32::CreateFileW(w r2,i 0x40000000,i 0,p 0,i 3,i 0,p 0)p.r0'
      StrCmp $0 -1 upgrade_busy
      System::Call 'kernel32::CloseHandle(p r0)'
      skip_upgrade_lock:
    ${Next}
    SetOverwrite on
  extract_files:
    ClearErrors
    !include "install.nsh"
    SetOutPath "$INSTDIR"
    WriteUninstaller "$INSTDIR\Uninstall.exe"
    WriteRegStr HKCU "${APPKEY}" "DisplayName" "彗心"
    WriteRegStr HKCU "${APPKEY}" "DisplayVersion" "${VERSION}"
    WriteRegStr HKCU "${APPKEY}" "Publisher" "${PUBLISHER}"
    WriteRegStr HKCU "${APPKEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${APPKEY}" "DisplayIcon" "$INSTDIR\Huixin.exe,0"
    WriteRegStr HKCU "${APPKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegDWORD HKCU "${APPKEY}" "NoModify" 1
    WriteRegDWORD HKCU "${APPKEY}" "NoRepair" 1
    WriteRegDWORD HKCU "${APPKEY}" "EstimatedSize" ${SIZE_KB}
    IfErrors failed
    IfFileExists "${MENU}" done
    CreateShortcut "${MENU}" "$INSTDIR\Huixin.exe"
    IfErrors done
    WriteRegDWORD HKCU "${APPKEY}" "StartLink" 1
    Goto done
  upgrade_busy:
    MessageBox MB_ICONSTOP "检测到彗心正在运行。请等待任务结束并退出彗心后重新运行安装程序完成升级（个人数据将完整保留）。" /SD IDOK
    Abort
  failed:
    MessageBox MB_ICONSTOP "无法完成安装，请检查安装目录、可用空间和写入权限。" /SD IDOK
    Abort
  done:
SectionEnd

Function un.onInit
  SetShellVarContext current
  SetRegView 64
  ReadRegStr $0 HKCU "${APPKEY}" "InstallLocation"
  StrCmp $0 "${LOCATION}" 0 invalid
  StrCmp $INSTDIR $0 valid
  invalid:
    MessageBox MB_ICONSTOP "未能确认彗心安装位置，已停止卸载。" /SD IDOK
    Abort
  valid:
FunctionEnd

Function un.CheckDirectory
  Pop $0
  System::Call 'kernel32::GetFileAttributesW(w r0)i.r1 ?e'
  Pop $2
  IntCmp $1 -1 unavailable
  ; FILE_ATTRIBUTE_REPARSE_POINT includes junctions and symbolic links.
  IntOp $2 $1 & 0x400
  IntCmp $2 0 safe unsafe unsafe
  unavailable:
    ; A missing directory from an interrupted uninstall is safe to skip.
    StrCmp $2 2 safe
    StrCmp $2 3 safe
  unsafe:
    MessageBox MB_ICONSTOP "程序目录已被链接或无法核实，请检查安装位置后重试。未删除任何文件。" /SD IDOK
    Abort
  safe:
FunctionEnd

Function un.CleanupScheduledTasks
  ; Remove residual Windows Scheduled Tasks registered strictly under \Huixin-Schedules
  ; for the current user without affecting other applications or personal data.
  nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$s=New-Object -ComObject Schedule.Service;$$s.Connect();try{$$r=$$s.GetFolder('\');$$f=$$s.GetFolder('\Huixin-Schedules');foreach($$t in @($$f.GetTasks(1))){$$f.DeleteTask($$t.Name,0)};$$r.DeleteFolder('Huixin-Schedules',0)}catch{}"`
  Pop $0
  Pop $1
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  SetRegView 64
  !include "preflight.nsh"
  ; Never terminate a running workspace, including a detached task host.
  ${For} $1 0 1
    StrCpy $2 "$INSTDIR\Huixin.exe"
    StrCmp $1 0 +2
      StrCpy $2 "$INSTDIR\resources\app\runtime\node.exe"
    IfFileExists "$2" 0 skip
    System::Call 'kernel32::CreateFileW(w r2,i 0x40000000,i 0,p 0,i 3,i 0,p 0)p.r0'
    StrCmp $0 -1 busy
    System::Call 'kernel32::CloseHandle(p r0)'
    skip:
  ${Next}
  SetOutPath "$TEMP"
  ClearErrors
  !include "uninstall.nsh"
  IfErrors busy
  Call un.CleanupScheduledTasks
  ReadRegDWORD $0 HKCU "${APPKEY}" "StartLink"
  StrCmp $0 1 0 +2
    Delete "${MENU}"
  ReadRegDWORD $0 HKCU "${APPKEY}" "DesktopLink"
  StrCmp $0 1 0 +2
    Delete "${LINK}"
  DeleteRegKey HKCU "${APPKEY}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Goto done
  busy:
    MessageBox MB_ICONSTOP "有文件仍在使用。请等待任务结束并退出彗心后重试。" /SD IDOK
    Abort
  done:
SectionEnd
