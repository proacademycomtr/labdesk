; Runs at the end of the Windows install (installer is already elevated).
; The app creates its elevated auto-start task and the SYSTEM safety-reset task.
!macro customInstall
  ExecWait '"$INSTDIR\ProDeskStudent.exe" --setup-autostart'
!macroend
