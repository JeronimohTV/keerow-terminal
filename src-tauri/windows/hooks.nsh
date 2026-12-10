; Installer hooks for keerow-terminal (bundle.windows.nsis.installerHooks in tauri.conf.json).

; Uninstalling removes the app's data: the WebView2 profile with the cache and the saved prompt
; history, in %LOCALAPPDATA%\<identifier> (and %APPDATA%\<identifier> if it exists). Tauri's
; uninstaller only does this when its "Delete the application data" box is ticked, which it isn't
; by default.
;
; The data is kept when a newer installer replaces this version. The installer runs the old
; uninstaller in place from the install folder (`uninstall.exe _?=<install dir>`, plus /UPDATE
; when an updater started it), while Add/Remove programs runs a copy from the temp folder. NSIS
; strips `_?=` from $CMDLINE, so the folder the uninstaller runs from tells the two apart. Without
; this check, "Uninstall before installing" (the default choice for an upgrade) wiped the data.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $EXEDIR != $INSTDIR
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    RmDir /r "$APPDATA\${BUNDLEID}"
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}
!macroend