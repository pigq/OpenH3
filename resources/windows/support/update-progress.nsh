; The Windows shell owns the animation on its own thread while NSIS replaces
; files. Keep the wizard silent, including the assisted installer's restart.
!ifndef BUILD_UNINSTALLER
!include "LogicLib.nsh"
!include "Win\COM.nsh"
!define CLSID_ProgressDialog {F8383852-FCD3-11D1-A6B9-006097DF5BD4}
!define IID_IProgressDialog {EBBC7C04-315E-11D2-B62F-006097DF5BD4}
${NSISCOMIFACEDECL}IProgressDialog StartProgressDialog 3 (p,p,i,p)i
${NSISCOMIFACEDECL}IProgressDialog StopProgressDialog 4 ()i
${NSISCOMIFACEDECL}IProgressDialog SetTitle 5 (w)i
${NSISCOMIFACEDECL}IProgressDialog SetLine 10 (i,w,i,p)i

Var /GLOBAL OpenH3Progress
Var /GLOBAL OpenH3InAppUpdate
Var /GLOBAL OpenH3Chinese

!macro AIONUI_UPDATE_TEXT _NAME
  ${If} $OpenH3Chinese == 4
    StrCpy $9 "${AIONUI_MSG_UPDATE_${_NAME}_ZH}"
  ${Else}
    StrCpy $9 "${AIONUI_MSG_UPDATE_${_NAME}_EN}"
  ${EndIf}
!macroend

Function OpenH3StopProgress
  ${If} $OpenH3Progress P<> 0
    ${IProgressDialog::StopProgressDialog} $OpenH3Progress ""
    !insertmacro ComHlpr_SafeReleaseAndNull $OpenH3Progress
  ${EndIf}
FunctionEnd

Function OpenH3SetProgressLine
  ${If} $OpenH3Progress P<> 0
    ${IProgressDialog::SetLine} $OpenH3Progress '(1,r9,0,0)'
  ${EndIf}
FunctionEnd

; The elevated child reports phases to the existing window. Never pass
; the COM pointer across processes or create two simultaneous dialogs.
!macro AIONUI_UPDATE_STAGE _NAME
  ${If} $OpenH3InAppUpdate == 1
    Push $9
    !insertmacro AIONUI_UPDATE_TEXT ${_NAME}
    ${If} ${UAC_IsInnerInstance}
      !insertmacro UAC_AsUser_Call Function OpenH3SetProgressLine ${UAC_SYNCREGISTERS}
    ${Else}
      Call OpenH3SetProgressLine
    ${EndIf}
    Pop $9
  ${EndIf}
!macroend

!macro AIONUI_UPDATE_BEGIN
  StrCpy $OpenH3Progress 0
  ${If} ${Silent}
  ${AndIf} ${isUpdated}
  ${AndIf} ${isForceRun}
    StrCpy $OpenH3InAppUpdate 1
    Push $9
    System::Call 'kernel32::GetUserDefaultUILanguage() i .r9'
    IntOp $OpenH3Chinese $9 & 0x3ff
    ${IfNot} ${UAC_IsInnerInstance}
      !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ProgressDialog} ${IID_IProgressDialog} r9 ""
      StrCpy $OpenH3Progress $9
      ${If} $OpenH3Progress P<> 0
        ${IProgressDialog::SetTitle} $OpenH3Progress '("OpenH3 ${VERSION}")'
        !insertmacro AIONUI_UPDATE_TEXT WAIT
        ${IProgressDialog::SetLine} $OpenH3Progress '(2,r9,0,0)'
        ; PROGDLG_NOTIME | PROGDLG_MARQUEEPROGRESS | PROGDLG_NOCANCEL
        ${IProgressDialog::StartProgressDialog} $OpenH3Progress '(0,0,0x64,0).r9'
        ${If} $9 != 0
          Call OpenH3StopProgress
        ${EndIf}
      ${EndIf}
    ${EndIf}
    Pop $9
    !insertmacro AIONUI_UPDATE_STAGE PREPARE
  ${EndIf}
!macroend

!macro AIONUI_UPDATE_ELEVATION_RESULT
  ${If} $OpenH3InAppUpdate == 1
    ${If} $0 == 1223
      !insertmacro AIONUI_CLEAR_ACTIVE_INSTALLER_MARKER
    ${EndIf}
    Call OpenH3StopProgress
    ${If} $0 == 1223
      Push $9
      !insertmacro AIONUI_UPDATE_TEXT CANCELLED
      MessageBox MB_OK|MB_ICONINFORMATION|MB_SETFOREGROUND "$9"
      Pop $9
    ${EndIf}
  ${EndIf}
!macroend

!macro AIONUI_UPDATE_FAILURE _CODE _MSG_ZH _MSG_EN _ACTION_ZH _ACTION_EN
  ${If} $OpenH3InAppUpdate == 1
    ${If} ${UAC_IsInnerInstance}
      !insertmacro UAC_AsUser_Call Function OpenH3StopProgress 0
    ${Else}
      Call OpenH3StopProgress
    ${EndIf}
    ${If} $OpenH3Chinese == 4
      MessageBox MB_OK|MB_ICONSTOP|MB_SETFOREGROUND "${AIONUI_MSG_INSTALL_FAILED_ZH} (${_CODE})$\r$\n${_MSG_ZH}$\r$\n${_ACTION_ZH}$\r$\n$\r$\n${AIONUI_MSG_INSTALLER_LOG_ZH}$\r$\n$AionUiSessionLogPath"
    ${Else}
      MessageBox MB_OK|MB_ICONSTOP|MB_SETFOREGROUND "${AIONUI_MSG_INSTALL_FAILED_EN} (${_CODE})$\r$\n${_MSG_EN}$\r$\n${_ACTION_EN}$\r$\n$\r$\n${AIONUI_MSG_INSTALLER_LOG_EN}$\r$\n$AionUiSessionLogPath"
    ${EndIf}
  ${EndIf}
!macroend

Function .onInstSuccess
  Call OpenH3StopProgress
FunctionEnd

Function .onInstFailed
  Call OpenH3StopProgress
FunctionEnd
!endif
