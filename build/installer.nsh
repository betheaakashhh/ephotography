; ============================================================================
;  ePhotography Studio - NSIS installer skin
;  electron-builder include script  (package.json -> build.nsis.include)
;
;  Keep this file saved as "UTF-8 with BOM": it contains the glyphs ✓ ● ○ •
;
;  Flow:   Welcome -> License (must accept) -> Options -> Installing -> Finish
;  Uninstall:  Welcome -> Removing -> Done
;
;  The three first pages are all inserted from one electron-builder hook
;  (customWelcomePage), so the order never depends on which other hooks the
;  electron-builder version inserts for a given set of options.
;
;  Look:   dark neutral background, one emerald accent, no neon.
; ============================================================================

!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "WinMessages.nsh"

; ---------------------------------------------------------------------------
;  Palette (RRGGBB)
; ---------------------------------------------------------------------------
!define EP_BG       "0F1412"
!define EP_PANEL    "161C1A"
!define EP_TEXT     "E6EBE8"
!define EP_MUTED    "98A5A0"
!define EP_DIM      "66726D"
!define EP_EMERALD  "10B981"
; Win32 COLORREF (0x00BBGGRR) for the progress bar messages
!define EP_EMERALD_BGR  0x81B910
!define EP_TRACK_BGR    0x25281F

; Text shown on the License step. Plain ASCII .txt, up to ~4000 characters.
; Point this at another file if you want an EULA instead of the MIT LICENSE.
!define EP_LICENSE_FILE "${PROJECT_DIR}\LICENSE"
!if /FileExists "${EP_LICENSE_FILE}"
  !define EP_HAS_LICENSE
!else
  !warning "installer.nsh: ${EP_LICENSE_FILE} not found - the License step will be skipped. Add a LICENSE file to show it."
!endif

; ---------------------------------------------------------------------------
;  Modern UI look (global)
; ---------------------------------------------------------------------------
!define MUI_BGCOLOR   "${EP_BG}"
!define MUI_TEXTCOLOR "${EP_TEXT}"
!ifndef MUI_HEADERIMAGE_RIGHT
  !define MUI_HEADERIMAGE_RIGHT
!endif
!define MUI_INSTFILESPAGE_COLORS "${EP_TEXT} ${EP_BG}"
!ifndef MUI_ABORTWARNING
  !define MUI_ABORTWARNING
!endif
!ifndef MUI_UNABORTWARNING
  !define MUI_UNABORTWARNING
!endif

; Branding strip (bottom left) instead of "Nullsoft Install System"
!ifdef VERSION
  BrandingText "${PRODUCT_NAME}  ·  ${VERSION}"
!else
  BrandingText "${PRODUCT_NAME}"
!endif

; ---------------------------------------------------------------------------
;  Variables (installer only; declaring them in the uninstaller pass would
;  trigger "variable not referenced" warnings)
; ---------------------------------------------------------------------------
!ifndef BUILD_UNINSTALLER
  Var epStep
  Var epBoldFont
  Var epAccepted
  Var epLicense
  Var epChk
  Var epDirEdit
  Var epChkDesktop
  Var epChkMenu
  Var epDesktop
  Var epMenu
!endif

; ---------------------------------------------------------------------------
;  Install mode: always "just me" (no separate all-users page).
;  Both spellings are defined because electron-builder < 27 checked the macro
;  name with a different letter case. If NSIS treats macro names as
;  case-insensitive the second block is skipped automatically.
;  Delete these two blocks to get the stock "Anyone / Only me" page back.
; ---------------------------------------------------------------------------
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend
!ifmacrondef customInstallmode
  !macro customInstallmode
    StrCpy $isForceCurrentInstall "1"
  !macroend
!endif

; ---------------------------------------------------------------------------
;  Defaults for silent installs / auto-updates (the Options page never runs there)
; ---------------------------------------------------------------------------
!macro customInit
  !ifndef BUILD_UNINSTALLER
    StrCpy $epAccepted "0"
    StrCpy $epDesktop "1"
    StrCpy $epMenu "1"
  !endif
!macroend

; electron-builder has already created the shortcuts when this runs; remove the
; ones the user switched off on the Options page.
!macro customInstall
  ${If} $epDesktop == "0"
    Delete "$newDesktopLink"
  ${EndIf}
  ${If} $epMenu == "0"
    Delete "$newStartMenuLink"
  ${EndIf}
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend

; ---------------------------------------------------------------------------
;  Shared skin functions. EP_SKIN_FUNCS "" builds the installer copies,
;  EP_SKIN_FUNCS "un." the uninstaller copies.
; ---------------------------------------------------------------------------
!macro EP_SKIN_FUNCS P
  ; Outer wizard window: background, header text, branding strip, buttons, title bar
  Function ${P}epOuterSkin
    Push $0
    SetCtlColors $HWNDPARENT "" ${EP_BG}
    GetDlgItem $0 $HWNDPARENT 1028
    SetCtlColors $0 ${EP_DIM} ${EP_BG}
    GetDlgItem $0 $HWNDPARENT 1037
    SetCtlColors $0 ${EP_TEXT} ${EP_BG}
    GetDlgItem $0 $HWNDPARENT 1038
    SetCtlColors $0 ${EP_MUTED} ${EP_BG}
    GetDlgItem $0 $HWNDPARENT 1
    System::Call 'uxtheme::SetWindowTheme(i $0, w "DarkMode_Explorer", w n)'
    GetDlgItem $0 $HWNDPARENT 2
    System::Call 'uxtheme::SetWindowTheme(i $0, w "DarkMode_Explorer", w n)'
    GetDlgItem $0 $HWNDPARENT 3
    System::Call 'uxtheme::SetWindowTheme(i $0, w "DarkMode_Explorer", w n)'
    ; dark title bar (Windows 10 2004+ / Windows 11; ignored elsewhere)
    System::Call 'dwmapi::DwmSetWindowAttribute(i $HWNDPARENT, i 20, *i 1, i 4)'
    Pop $0
  FunctionEnd

  ; Body of a standard page (progress page): background, status text, details button/list
  Function ${P}epDarkDialog
    Push $0
    Push $1
    FindWindow $0 "#32770" "" $HWNDPARENT
    SetCtlColors $0 "" ${EP_BG}
    GetDlgItem $1 $0 1006
    SetCtlColors $1 ${EP_MUTED} ${EP_BG}
    GetDlgItem $1 $0 1027
    System::Call 'uxtheme::SetWindowTheme(i $1, w "DarkMode_Explorer", w n)'
    GetDlgItem $1 $0 1016
    System::Call 'uxtheme::SetWindowTheme(i $1, w "DarkMode_Explorer", w n)'
    Pop $1
    Pop $0
  FunctionEnd

  ; Emerald, flat progress bar. Visual styles are switched off for this one
  ; control because themed progress bars ignore custom colours.
  Function ${P}epStyleProgress
    Push $0
    Push $1
    FindWindow $0 "#32770" "" $HWNDPARENT
    GetDlgItem $0 $0 1004
    System::Call 'uxtheme::SetWindowTheme(i $0, w " ", w " ")'
    System::Call 'user32::GetWindowLong(i $0, i -16) i .r1'
    IntOp $1 $1 | 0x1
    System::Call 'user32::SetWindowLong(i $0, i -16, i $1)'
    SendMessage $0 0x409 0 ${EP_EMERALD_BGR}
    SendMessage $0 0x2001 0 ${EP_TRACK_BGR}
    Pop $1
    Pop $0
  FunctionEnd

  Function ${P}epInstFilesShow
    Call ${P}epDarkDialog
    Call ${P}epStyleProgress
  FunctionEnd

  ; Finish page: the "Launch" checkbox needs classic drawing to take our text colour
  Function ${P}epFinishShow
    Push $0
    Push $1
    FindWindow $0 "#32770" "" $HWNDPARENT
    FindWindow $1 "Button" "" $0
    ${If} $1 != 0
      System::Call 'uxtheme::SetWindowTheme(i $1, w " ", w " ")'
      SetCtlColors $1 ${EP_TEXT} ${EP_BG}
    ${EndIf}
    Pop $1
    Pop $0
  FunctionEnd
!macroend

; ---------------------------------------------------------------------------
;  Page helpers (installer only)
; ---------------------------------------------------------------------------
; Sets the title / subtitle in the header band of the current page.
!macro EP_HEADER TITLE SUBTITLE
  GetDlgItem $R7 $HWNDPARENT 1037
  SendMessage $R7 ${WM_SETTEXT} 0 "STR:${TITLE}"
  GetDlgItem $R7 $HWNDPARENT 1038
  SendMessage $R7 ${WM_SETTEXT} 0 "STR:${SUBTITLE}"
!macroend

; One step of the onboarding tracker: ✓ done (emerald), ● current, ○ upcoming
!macro EP_STEP_LABEL IDX NAME XPOS
  ${If} $epStep > ${IDX}
    ${NSD_CreateLabel} ${XPOS}% 0 20% 10u "✓  ${NAME}"
    Pop $R8
    SetCtlColors $R8 ${EP_EMERALD} ${EP_BG}
  ${ElseIf} $epStep == ${IDX}
    ${NSD_CreateLabel} ${XPOS}% 0 20% 10u "●  ${NAME}"
    Pop $R8
    SetCtlColors $R8 ${EP_TEXT} ${EP_BG}
    SendMessage $R8 ${WM_SETFONT} $epBoldFont 0
  ${Else}
    ${NSD_CreateLabel} ${XPOS}% 0 20% 10u "○  ${NAME}"
    Pop $R8
    SetCtlColors $R8 ${EP_DIM} ${EP_BG}
  ${EndIf}
!macroend

; CUR: 1 Welcome, 2 License, 3 Options, 4 Install, 5 Finish
!macro EP_STEPPER CUR
  StrCpy $epStep "${CUR}"
  CreateFont $epBoldFont "$(^Font)" "$(^FontSize)" "700"
  !insertmacro EP_STEP_LABEL 1 "Welcome" 0
  !insertmacro EP_STEP_LABEL 2 "License" 20
  !insertmacro EP_STEP_LABEL 3 "Options" 40
  !insertmacro EP_STEP_LABEL 4 "Install" 60
  !insertmacro EP_STEP_LABEL 5 "Finish" 80
!macroend

; Box-only checkbox plus a clickable label. (A themed checkbox caption cannot be
; recoloured, so the caption is a separate label that toggles the box.)
!macro EP_CHECKROW VARHWND Y TEXT LBLFUNC
  ${NSD_CreateCheckbox} 0 ${Y}u 10u 10u ""
  Pop ${VARHWND}
  nsDialogs::CreateControl STATIC 0x54000100 0 13u ${Y}u 88% 10u "${TEXT}"
  Pop $R6
  SetCtlColors $R6 ${EP_TEXT} ${EP_BG}
  ${NSD_OnClick} $R6 ${LBLFUNC}
!macroend

; ===========================================================================
;  INSTALLER pages
; ===========================================================================

; ---- Step 1 Welcome, Step 2 License ---------------------------------------
!macro customWelcomePage
  !insertmacro EP_SKIN_FUNCS ""

  !ifndef MUI_CUSTOMFUNCTION_GUIINIT
    !define MUI_CUSTOMFUNCTION_GUIINIT epGuiInit
    Function epGuiInit
      Call epOuterSkin
    FunctionEnd
  !endif

  !define MUI_WELCOMEPAGE_TITLE "Welcome to ${PRODUCT_NAME}"
  !define MUI_WELCOMEPAGE_TEXT "Set up the offline photo studio on this computer.$\r$\n$\r$\n•  AI background removal, no internet needed$\r$\n•  Indian passport, visa and PAN sizes$\r$\n•  Prints at the true physical size"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW epWelcomeShow
  !insertmacro MUI_PAGE_WELCOME

  Page custom epLicenseCreate epLicenseLeave

  Function epWelcomeShow
    Push $0
    GetDlgItem $0 $HWNDPARENT 1
    EnableWindow $0 1
    Pop $0
  FunctionEnd

  ; ---- License page (Next stays disabled until the box is ticked) ----------
  Function epLicenseSync
    Push $0
    Push $1
    ${NSD_GetState} $epChk $0
    GetDlgItem $1 $HWNDPARENT 1
    ${If} $0 == ${BST_CHECKED}
      StrCpy $epAccepted "1"
      EnableWindow $1 1
    ${Else}
      StrCpy $epAccepted "0"
      EnableWindow $1 0
    ${EndIf}
    Pop $1
    Pop $0
  FunctionEnd

  Function epLicenseChkClick
    Pop $R9
    Call epLicenseSync
  FunctionEnd

  Function epLicenseLblClick
    Pop $R9
    ${NSD_GetState} $epChk $R9
    ${If} $R9 == ${BST_CHECKED}
      ${NSD_Uncheck} $epChk
    ${Else}
      ${NSD_Check} $epChk
    ${EndIf}
    Call epLicenseSync
  FunctionEnd

  Function epLicenseCreate
    ${If} ${Silent}
      Abort
    ${EndIf}
    ${If} ${isUpdated}
      Abort
    ${EndIf}
    !ifndef EP_HAS_LICENSE
      Abort
    !endif

    !insertmacro EP_HEADER "License agreement" "Please read the terms and accept them to continue."
    ; back from the Options page the button still says "Install"
    GetDlgItem $R1 $HWNDPARENT 1
    SendMessage $R1 ${WM_SETTEXT} 0 "STR:$(^NextBtn)"

    nsDialogs::Create 1018
    Pop $R0
    ${If} $R0 == error
      Abort
    ${EndIf}
    SetCtlColors $R0 "" ${EP_BG}

    !insertmacro EP_STEPPER 2

    ; read the license text once
    ${If} $epLicense == ""
      InitPluginsDir
      !ifdef EP_HAS_LICENSE
        File /oname=$PLUGINSDIR\ep-license.txt "${EP_LICENSE_FILE}"
        ClearErrors
        FileOpen $R1 "$PLUGINSDIR\ep-license.txt" r
        ${IfNot} ${Errors}
          ${Do}
            ClearErrors
            FileRead $R1 $R2
            ${If} ${Errors}
              ${ExitDo}
            ${EndIf}
            StrCpy $R3 $R2 1 -1
            ${If} $R3 == "$\n"
              StrCpy $R2 $R2 -1
            ${EndIf}
            StrCpy $R3 $R2 1 -1
            ${If} $R3 == "$\r"
              StrCpy $R2 $R2 -1
            ${EndIf}
            StrCpy $epLicense "$epLicense$R2$\r$\n"
          ${Loop}
          FileClose $R1
        ${EndIf}
      !endif
    ${EndIf}

    ; multiline, read-only, vertical scrollbar, sunken border
    nsDialogs::CreateControl EDIT 0x50210844 0x200 0 16u 100% 74u ""
    Pop $R1
    SendMessage $R1 ${EM_SETREADONLY} 1 0
    SetCtlColors $R1 ${EP_TEXT} ${EP_PANEL}
    System::Call 'uxtheme::SetWindowTheme(i $R1, w "DarkMode_Explorer", w n)'
    ${NSD_SetText} $R1 "$epLicense"

    ${NSD_CreateCheckbox} 0 95u 10u 10u ""
    Pop $epChk
    ${NSD_OnClick} $epChk epLicenseChkClick
    nsDialogs::CreateControl STATIC 0x54000100 0 13u 95u 88% 10u "I have read and accept the license terms"
    Pop $R2
    SetCtlColors $R2 ${EP_TEXT} ${EP_BG}
    ${NSD_OnClick} $R2 epLicenseLblClick

    ${If} $epAccepted == "1"
      ${NSD_Check} $epChk
    ${EndIf}
    Call epLicenseSync

    nsDialogs::Show
  FunctionEnd

  Function epLicenseLeave
    ${If} $epAccepted != "1"
      MessageBox MB_ICONINFORMATION|MB_OK "Please accept the license terms to continue."
      Abort
    ${EndIf}
  FunctionEnd

  ; ---- Step 3 Options (location + shortcuts) --------------------------------
  Page custom epOptionsCreate epOptionsLeave

  ; settings for the next MUI page = the progress page (Step 4)
  !define MUI_PAGE_HEADER_TEXT "Installing ${PRODUCT_NAME}"
  !define MUI_PAGE_HEADER_SUBTEXT "✓ Welcome   ✓ License   ✓ Options   ● Installing   ○ Finish"
  !define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "Installation complete"
  !define MUI_INSTFILESPAGE_FINISHHEADER_SUBTEXT "✓ Welcome   ✓ License   ✓ Options   ✓ Installed   ○ Finish"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW epInstFilesShow

  ; make sure $INSTDIR ends with the app folder, so uninstalling never removes a user folder
  Function epEnsureAppDir
    Push $0
    Push $1
    StrCpy $0 $INSTDIR 1 -1
    ${If} $0 == "\"
      StrCpy $INSTDIR $INSTDIR -1
    ${EndIf}
    StrLen $0 "\${APP_FILENAME}"
    StrCpy $1 $INSTDIR "" -$0
    ${If} $1 != "\${APP_FILENAME}"
      StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
    ${EndIf}
    Pop $1
    Pop $0
  FunctionEnd

  Function epBrowse
    Pop $R9
    ${NSD_GetText} $epDirEdit $R0
    nsDialogs::SelectFolderDialog "Choose where to install ${PRODUCT_NAME}" "$R0"
    Pop $R0
    ${If} $R0 != error
      StrCpy $INSTDIR "$R0"
      Call epEnsureAppDir
      ${NSD_SetText} $epDirEdit "$INSTDIR"
    ${EndIf}
  FunctionEnd

  Function epOptDesktopLbl
    Pop $R9
    ${NSD_GetState} $epChkDesktop $R9
    ${If} $R9 == ${BST_CHECKED}
      ${NSD_Uncheck} $epChkDesktop
    ${Else}
      ${NSD_Check} $epChkDesktop
    ${EndIf}
  FunctionEnd

  Function epOptMenuLbl
    Pop $R9
    ${NSD_GetState} $epChkMenu $R9
    ${If} $R9 == ${BST_CHECKED}
      ${NSD_Uncheck} $epChkMenu
    ${Else}
      ${NSD_Check} $epChkMenu
    ${EndIf}
  FunctionEnd

  Function epOptionsCreate
    ${If} ${Silent}
      Abort
    ${EndIf}
    ${If} ${isUpdated}
      Abort
    ${EndIf}

    Call epEnsureAppDir
    !insertmacro EP_HEADER "Installation options" "Choose where to install and which shortcuts to create."

    nsDialogs::Create 1018
    Pop $R0
    ${If} $R0 == error
      Abort
    ${EndIf}
    SetCtlColors $R0 "" ${EP_BG}

    !insertmacro EP_STEPPER 3

    ; Next was disabled on the license page; this page ends with "Install"
    GetDlgItem $R1 $HWNDPARENT 1
    EnableWindow $R1 1
    SendMessage $R1 ${WM_SETTEXT} 0 "STR:Install"

    ${NSD_CreateLabel} 0 18u 100% 9u "Install location"
    Pop $R1
    SetCtlColors $R1 ${EP_TEXT} ${EP_BG}

    ${NSD_CreateText} 0 28u 78% 12u "$INSTDIR"
    Pop $epDirEdit
    SetCtlColors $epDirEdit ${EP_TEXT} ${EP_PANEL}

    ${NSD_CreateButton} 80% 27u 20% 14u "Browse..."
    Pop $R1
    System::Call 'uxtheme::SetWindowTheme(i $R1, w "DarkMode_Explorer", w n)'
    ${NSD_OnClick} $R1 epBrowse

    ${NSD_CreateLabel} 0 44u 100% 9u "Installs for your Windows account. Pick a folder you can write to."
    Pop $R1
    SetCtlColors $R1 ${EP_MUTED} ${EP_BG}

    !insertmacro EP_CHECKROW $epChkDesktop 64 "Create a desktop shortcut" epOptDesktopLbl
    !insertmacro EP_CHECKROW $epChkMenu 78 "Create a Start menu shortcut" epOptMenuLbl
    ${If} $epDesktop != "0"
      ${NSD_Check} $epChkDesktop
    ${EndIf}
    ${If} $epMenu != "0"
      ${NSD_Check} $epChkMenu
    ${EndIf}

    ${NSD_CreateLabel} 0 96u 100% 18u "AI models (25-930 MB each) are downloaded later from inside the app, so setup itself stays small and works offline."
    Pop $R1
    SetCtlColors $R1 ${EP_MUTED} ${EP_BG}

    nsDialogs::Show
  FunctionEnd

  Function epOptionsLeave
    Push $0
    ${NSD_GetText} $epDirEdit $INSTDIR
    ${If} $INSTDIR == ""
      MessageBox MB_ICONEXCLAMATION|MB_OK "Please choose an install folder."
      Pop $0
      Abort
    ${EndIf}
    Call epEnsureAppDir
    ${NSD_GetState} $epChkDesktop $0
    ${If} $0 == ${BST_CHECKED}
      StrCpy $epDesktop "1"
    ${Else}
      StrCpy $epDesktop "0"
    ${EndIf}
    ${NSD_GetState} $epChkMenu $0
    ${If} $0 == ${BST_CHECKED}
      StrCpy $epMenu "1"
    ${Else}
      StrCpy $epMenu "0"
    ${EndIf}
    Pop $0
  FunctionEnd
!macroend

; ---- Step 5 Finish ---------------------------------------------------------
!macro customFinishPage
  !define MUI_FINISHPAGE_TITLE "${PRODUCT_NAME} is ready"
  !define MUI_FINISHPAGE_TEXT "✓  Application installed$\r$\n✓  Offline processing engine ready$\r$\n$\r$\nFirst launch: open AI Models and download a model once."
  !ifndef HIDE_RUN_AFTER_FINISH
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION epLaunchApp
    !define MUI_FINISHPAGE_RUN_TEXT "Launch ${PRODUCT_NAME}"
    ; Starts the installed program itself. (electron-builder's own Finish page starts a
    ; shortcut, which is gone when the user switched both shortcuts off on the Options page.)
    Function epLaunchApp
      !ifdef APP_EXECUTABLE_FILENAME
        StrCpy $R8 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      !else
        StrCpy $R8 "$INSTDIR\${PRODUCT_FILENAME}.exe"
      !endif
      ${If} ${isUpdated}
        StrCpy $R9 "--updated"
      ${Else}
        StrCpy $R9 ""
      ${EndIf}
      !ifdef StdUtils.ExecShellAsUser
        ${StdUtils.ExecShellAsUser} $0 "$R8" "open" "$R9"
      !else
        Exec '"$R8" $R9'
      !endif
    FunctionEnd
  !endif
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW epFinishShow
  !insertmacro MUI_PAGE_FINISH
!macroend

; ===========================================================================
;  UNINSTALLER pages  (electron-builder order: welcome, progress, [hook], finish)
; ===========================================================================
!macro customUnWelcomePage
  !insertmacro EP_SKIN_FUNCS "un."

  !ifndef MUI_CUSTOMFUNCTION_UNGUIINIT
    !define MUI_CUSTOMFUNCTION_UNGUIINIT un.epGuiInit
    Function un.epGuiInit
      Call un.epOuterSkin
    FunctionEnd
  !endif

  !define MUI_WELCOMEPAGE_TITLE "Uninstall ${PRODUCT_NAME}"
  !define MUI_WELCOMEPAGE_TEXT "This removes the application and its processing engine from this computer.$\r$\n$\r$\nYour photos and settings are not deleted."
  !insertmacro MUI_UNPAGE_WELCOME

  ; settings for the next MUI page = the removal progress page
  !define MUI_PAGE_HEADER_TEXT "Removing ${PRODUCT_NAME}"
  !define MUI_PAGE_HEADER_SUBTEXT "Please wait while the application is removed."
  !define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "Uninstall complete"
  !define MUI_INSTFILESPAGE_FINISHHEADER_SUBTEXT "✓ ${PRODUCT_NAME} has been removed from this computer."
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.epInstFilesShow
!macroend

!macro customUninstallPage
  !define MUI_FINISHPAGE_TITLE "${PRODUCT_NAME} was removed"
  !define MUI_FINISHPAGE_TEXT "✓  Application files removed$\r$\n$\r$\nThanks for using ${PRODUCT_NAME}."
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.epFinishShow
!macroend
