; Only an in-app silent restart presents progress. The independent UI thread
; stays live through the blocking installer calls. Keep the built-in Shell
; dialog for cross-builds or when a native window cannot be created.
!ifndef BUILD_UNINSTALLER
!include "LogicLib.nsh"
Var /GLOBAL OpenH3Progress
Var /GLOBAL OpenH3InAppUpdate
Var /GLOBAL OpenH3Chinese

; The same Unicode NSIS stub installs x64 and ARM64 payloads. Compile the
; plug-in once per installer, outside the checkout and the app payload.
!ifdef PROJECT_DIR & NSIS_WIN32_MAKENSIS
  !tempfile OpenH3ProgressTemp
  !define OpenH3ProgressDir "${OpenH3ProgressTemp}.ui"
  !delfile "${OpenH3ProgressTemp}"
  !system '"${PROJECT_DIR}\resources\windows\support\progress\build.cmd" "${OpenH3ProgressDir}"' = 0
  !if /FileExists "${OpenH3ProgressDir}\OpenH3Progress.dll"
    !addplugindir /x86-unicode "${OpenH3ProgressDir}"
    !define OPENH3_NATIVE_PROGRESS
  !endif
!endif

!define OPENH3_STAGE_PREPARE 0
!define OPENH3_STAGE_ELEVATE 1
!define OPENH3_STAGE_INSTALL 2
!define OPENH3_STAGE_VERIFY 3
!define OPENH3_STAGE_RESTART 4

!ifdef OPENH3_NATIVE_PROGRESS
  Var /GLOBAL OpenH3Native
  !macro OpenH3StartWindow _LANG
    OpenH3Progress::Start /NOUNLOAD "OpenH3 ${VERSION}" \
      "${AIONUI_MSG_UPDATE_PREPARE_${_LANG}}" "${AIONUI_MSG_UPDATE_ELEVATE_${_LANG}}" \
      "${AIONUI_MSG_UPDATE_INSTALL_${_LANG}}" "${AIONUI_MSG_UPDATE_VERIFY_${_LANG}}" \
      "${AIONUI_MSG_UPDATE_RESTART_${_LANG}}" "${AIONUI_MSG_UPDATE_WAIT_${_LANG}}" \
      "${AIONUI_MSG_UPDATE_APPROVAL_${_LANG}}" "${AIONUI_MSG_UPDATE_FINISH_${_LANG}}" \
      "${AIONUI_MSG_STEP_PREPARE_${_LANG}}" "${AIONUI_MSG_STEP_INSTALL_${_LANG}}" \
      "${AIONUI_MSG_STEP_VERIFY_${_LANG}}" "${AIONUI_MSG_STEP_RESTART_${_LANG}}" "0"
    Pop $OpenH3Native
  !macroend

  Function OpenH3StartProgress
    ${If} $OpenH3Chinese == 4
      !insertmacro OpenH3StartWindow ZH
    ${Else}
      !insertmacro OpenH3StartWindow EN
    ${EndIf}
  FunctionEnd
  ; Start, Stage and Stop share a single DLL already embedded by the compiler.
  !delfile "${OpenH3ProgressDir}\OpenH3Progress.dll"
  !delfile "${OpenH3ProgressDir}\progress.obj"
  !system 'rmdir "${OpenH3ProgressDir}"' = 0
!endif

!include "Win\COM.nsh"
!define CLSID_ProgressDialog {F8383852-FCD3-11D1-A6B9-006097DF5BD4}
!define IID_IProgressDialog {EBBC7C04-315E-11D2-B62F-006097DF5BD4}
${NSISCOMIFACEDECL}IProgressDialog StartProgressDialog 3 (p,p,i,p)i
${NSISCOMIFACEDECL}IProgressDialog StopProgressDialog 4 ()i
${NSISCOMIFACEDECL}IProgressDialog SetTitle 5 (w)i
${NSISCOMIFACEDECL}IProgressDialog SetLine 10 (i,w,i,p)i

!macro AIONUI_UPDATE_TEXT _NAME
  ${If} $OpenH3Chinese == 4
    StrCpy $9 "${AIONUI_MSG_UPDATE_${_NAME}_ZH}"
  ${Else}
    StrCpy $9 "${AIONUI_MSG_UPDATE_${_NAME}_EN}"
  ${EndIf}
!macroend

Function OpenH3StopProgress
  !ifdef OPENH3_NATIVE_PROGRESS
    ${If} $OpenH3Native == 1
      OpenH3Progress::Stop
      StrCpy $OpenH3Native 0
      Return
    ${EndIf}
  !endif
  ${If} $OpenH3Progress P<> 0
    ${IProgressDialog::StopProgressDialog} $OpenH3Progress ""
    !insertmacro ComHlpr_SafeReleaseAndNull $OpenH3Progress
  ${EndIf}
FunctionEnd

Function OpenH3SetProgressLine
  !ifdef OPENH3_NATIVE_PROGRESS
    ${If} $OpenH3Native == 1
      OpenH3Progress::Stage /NOUNLOAD "$8"
      Return
    ${EndIf}
  !endif
  ${If} $OpenH3Progress P<> 0
    ${IProgressDialog::SetLine} $OpenH3Progress '(1,r9,0,0)'
    ${If} $8 == ${OPENH3_STAGE_ELEVATE}
      !insertmacro AIONUI_UPDATE_TEXT APPROVAL
    ${ElseIf} $8 == ${OPENH3_STAGE_RESTART}
      !insertmacro AIONUI_UPDATE_TEXT FINISH
    ${Else}
      !insertmacro AIONUI_UPDATE_TEXT WAIT
    ${EndIf}
    ${IProgressDialog::SetLine} $OpenH3Progress '(2,r9,0,0)'
  ${EndIf}
FunctionEnd

; The elevated child reports phases to the existing window. Never pass
; the COM pointer across processes or create two simultaneous dialogs.
!macro AIONUI_UPDATE_STAGE _NAME
  ${If} $OpenH3InAppUpdate == 1
    Push $9
    Push $8
    StrCpy $8 "${OPENH3_STAGE_${_NAME}}"
    !insertmacro AIONUI_UPDATE_TEXT ${_NAME}
    ${If} ${UAC_IsInnerInstance}
      !insertmacro UAC_AsUser_Call Function OpenH3SetProgressLine ${UAC_SYNCREGISTERS}
    ${Else}
      Call OpenH3SetProgressLine
    ${EndIf}
    Pop $8
    Pop $9
  ${EndIf}
!macroend

Function OpenH3ShowProgress
  !ifdef OPENH3_NATIVE_PROGRESS
    Call OpenH3StartProgress
    ${If} $OpenH3Native == 1
      Return
    ${EndIf}
    ; Drop the /NOUNLOAD reference even if the window could not be created.
    OpenH3Progress::Stop
  !endif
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
FunctionEnd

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
      Call OpenH3ShowProgress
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
