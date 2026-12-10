; Installer hooks for keerow-terminal (bundle.windows.nsis.installerHooks in tauri.conf.json).

; Uninstalling always removes the app's data: the WebView2 profile with the cache and the saved
; prompt history, in %LOCALAPPDATA%\<identifier> (and %APPDATA%\<identifier> if it exists).
; Tauri's uninstaller only does this when its "Delete the application data" box is ticked, which
; it isn't by default. An update (which uninstalls the old version first) keeps the data.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    SetShellVarContext current
    RmDir /r "$APPDATA\${BUNDLEID}"
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}
!macroend
