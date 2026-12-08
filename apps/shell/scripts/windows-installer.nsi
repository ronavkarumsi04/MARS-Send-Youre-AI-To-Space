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
  nsExec::Exec '"$INSTDIR\resources\workbench\bun.exe" --no-env-file "$INSTDIR\resources\workbench\windows-junctions.ts" --remove'
  Pop $0
  StrCmp $0 "0" +2
    Abort "Could not remove the bundled MARS workbench."
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Delete "$SMPROGRAMS\MARS.lnk"
  RMDir /r "$INSTDIR"
SectionEnd
