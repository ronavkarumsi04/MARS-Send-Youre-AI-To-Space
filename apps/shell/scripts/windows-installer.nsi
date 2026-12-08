Unicode true
Name "MARS"
OutFile "${INSTALLER}"
InstallDir "$LOCALAPPDATA\Programs\MARS"
RequestExecutionLevel user
SetCompressor lzma
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\MARS"

Function .onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\MARS"
FunctionEnd

Section
  SetOutPath "$INSTDIR"
  File /r "${PAYLOAD}\*"
  nsExec::Exec '"$INSTDIR\resources\workbench\bun.exe" --no-env-file "$INSTDIR\resources\workbench\windows-junctions.ts"'
  Pop $0
  StrCmp $0 "0" +3
    SetErrorLevel 1
    Abort "Could not set up the bundled MARS workbench."
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortCut "$SMPROGRAMS\MARS.lnk" "$INSTDIR\MARS.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "MARS"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetOutPath "$TEMP"
  ClearErrors
  Delete "$INSTDIR\MARS.exe"
  IfErrors remove_failed

  IfFileExists "$INSTDIR\resources\workbench\bun.exe" 0 find_payload
  IfFileExists "$INSTDIR\resources\workbench\windows-junctions.ts" 0 find_payload
  nsExec::Exec '"$INSTDIR\resources\workbench\bun.exe" --no-env-file "$INSTDIR\resources\workbench\windows-junctions.ts" --remove'
  Pop $0
  StrCmp $0 "0" 0 remove_failed

find_payload:
  ClearErrors
  FindFirst $0 $1 "$INSTDIR\*"
  IfErrors remove_failed
remove_payload:
  StrCmp $1 "." next_entry
  StrCmp $1 ".." next_entry
  StrCmp $1 "Uninstall.exe" next_entry
  ClearErrors
  IfFileExists "$INSTDIR\$1\*" 0 remove_file
  RMDir /r "$INSTDIR\$1"
  Goto check_removed
remove_file:
  Delete "$INSTDIR\$1"
check_removed:
  IfErrors close_failed
  IfFileExists "$INSTDIR\$1" close_failed
next_entry:
  ClearErrors
  FindNext $0 $1
  IfErrors payload_removed remove_payload
close_failed:
  FindClose $0
  Goto remove_failed

payload_removed:
  FindClose $0
  ClearErrors
  Delete "$INSTDIR\Uninstall.exe"
  IfErrors remove_failed
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Delete "$SMPROGRAMS\MARS.lnk"
  Goto uninstall_done

remove_failed:
  MessageBox MB_OK|MB_ICONEXCLAMATION "Could not remove MARS. Close MARS and try uninstalling again." /SD IDOK
  SetErrorLevel 1
  Abort
uninstall_done:
SectionEnd
