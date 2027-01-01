; PET_DATA_DIR is overridden by the isolated update QA include.
!ifndef PET_DATA_DIR
  !define PET_DATA_DIR "desktop-pet"
!endif

; Lives beside the old install on the same volume, outside the directory
; electron-builder removes during an update. Never reuse unknown residue.
Var petResourceStage

!macro petResourceFailure MESSAGE
  DetailPrint "${MESSAGE}"
  MessageBox MB_OK|MB_ICONSTOP "${MESSAGE}$\r$\n旧角色资源仍在安装目录或 $petResourceStage，请勿手动删除。" /SD IDOK
  SetErrorLevel 2
  Abort
!macroend

; initMultiUser read the old InstallLocation before customInit. The directory
; page can later change $INSTDIR, so save this source path. Copying is needed
; for the first upgrade from an old uninstaller without a resource hook.
!macro customInit
  StrCpy $petResourceStage "$INSTDIR.dpet-resource-update"
  IfFileExists "$petResourceStage" 0 petStageNew
    !insertmacro petResourceFailure "发现未完成的角色资源暂存，更新已停止。请先核对旧安装目录与暂存目录。"
  petStageNew:
    IfFileExists "$INSTDIR\resources\packs" petStageCopy 0
    IfFileExists "$INSTDIR\resources\characters" petStageCopy petStageDone
  petStageCopy:
    ClearErrors
    CreateDirectory "$petResourceStage"
    IfErrors petStageCopyFailed
    IfFileExists "$INSTDIR\resources\packs" 0 +4
      ClearErrors
      CopyFiles /SILENT "$INSTDIR\resources\packs" "$petResourceStage"
      IfErrors petStageCopyFailed
    IfFileExists "$INSTDIR\resources\characters" 0 +4
      ClearErrors
      CopyFiles /SILENT "$INSTDIR\resources\characters" "$petResourceStage"
      IfErrors petStageCopyFailed
    ClearErrors
    FileOpen $R0 "$petResourceStage\ready" w
    IfErrors petStageCopyFailed
    FileWrite $R0 "desktop-pet resource update staging v1$\r$\n"
    FileClose $R0
    IfErrors petStageCopyFailed
    Goto petStageDone
  petStageCopyFailed:
    !insertmacro petResourceFailure "无法完整暂存旧角色资源，更新已停止。"
  petStageDone:
!macroend

; This hook runs from the PREVIOUS installation's uninstaller, before its
; default removal of $INSTDIR. Later upgrades can move instead of copying.
!macro customUnInstall
  ${If} ${isUpdated}
    StrCpy $petResourceStage "$INSTDIR.dpet-resource-update"
    IfFileExists "$petResourceStage" 0 petUnStageNew
      IfFileExists "$petResourceStage\ready" petUnDone petUnFail
    petUnStageNew:
      IfFileExists "$INSTDIR\resources\packs" petUnMove 0
      IfFileExists "$INSTDIR\resources\characters" petUnMove petUnDone
    petUnMove:
      ClearErrors
      CreateDirectory "$petResourceStage"
      IfErrors petUnFail
      IfFileExists "$INSTDIR\resources\packs" 0 +4
        ClearErrors
        Rename "$INSTDIR\resources\packs" "$petResourceStage\packs"
        IfErrors petUnFail
      IfFileExists "$INSTDIR\resources\characters" 0 +4
        ClearErrors
        Rename "$INSTDIR\resources\characters" "$petResourceStage\characters"
        IfErrors petUnRollback
      ClearErrors
      FileOpen $R0 "$petResourceStage\ready" w
      IfErrors petUnRollback
      FileWrite $R0 "desktop-pet resource update staging v1$\r$\n"
      FileClose $R0
      IfErrors petUnRollback
      Goto petUnDone
    petUnRollback:
      IfFileExists "$petResourceStage\packs" 0 +2
        Rename "$petResourceStage\packs" "$INSTDIR\resources\packs"
      IfFileExists "$petResourceStage\characters" 0 +2
        Rename "$petResourceStage\characters" "$INSTDIR\resources\characters"
    petUnFail:
      !insertmacro petResourceFailure "旧角色资源无法移出安装目录，卸载已停止。"
    petUnDone:
  ${Else}
    MessageBox MB_YESNO|MB_ICONQUESTION "是否同时删除设置、聊天、记忆、导入角色包、备份和会话缓存？$\r$\n选择「否」会保留这些数据。" /SD IDNO IDYES petDeleteData IDNO petKeepData
    petDeleteData:
      RMDir /r "$APPDATA\${PET_DATA_DIR}"
      RMDir /r "$APPDATA\${PET_DATA_DIR}-backups"
      RMDir /r "$APPDATA\${PET_DATA_DIR}-session"
      Goto petUnDoneNormal
    petKeepData:
    petUnDoneNormal:
  ${EndIf}
!macroend

; New application files are already unpacked. Move bundled trees aside so
; the old complete trees, including same-name user edits, take precedence.
!macro customInstall
  IfFileExists "$petResourceStage" 0 petInstallDone
  IfFileExists "$petResourceStage\ready" 0 petInstallFail
  IfFileExists "$petResourceStage\bundled-packs" petInstallFail 0
  IfFileExists "$petResourceStage\bundled-characters" petInstallFail 0
  IfFileExists "$petResourceStage\packs" 0 petInstallCharacters
    IfFileExists "$INSTDIR\resources\packs" 0 +4
      ClearErrors
      Rename "$INSTDIR\resources\packs" "$petResourceStage\bundled-packs"
      IfErrors petInstallFail
    ClearErrors
    Rename "$petResourceStage\packs" "$INSTDIR\resources\packs"
    IfErrors petInstallRollbackPacks
  petInstallCharacters:
  IfFileExists "$petResourceStage\characters" 0 petInstallSuccess
    IfFileExists "$INSTDIR\resources\characters" 0 +4
      ClearErrors
      Rename "$INSTDIR\resources\characters" "$petResourceStage\bundled-characters"
      IfErrors petInstallRollbackAll
    ClearErrors
    Rename "$petResourceStage\characters" "$INSTDIR\resources\characters"
    IfErrors petInstallRollbackAll
  petInstallSuccess:
    ; On cleanup failure, the next update stops on residue instead of
    ; interpreting it as a new backup.
    RMDir /r "$petResourceStage"
    IfFileExists "$petResourceStage" petInstallFail petInstallDone
  petInstallRollbackAll:
    IfFileExists "$INSTDIR\resources\characters" 0 +2
      Rename "$INSTDIR\resources\characters" "$petResourceStage\characters"
    IfFileExists "$petResourceStage\bundled-characters" 0 +2
      Rename "$petResourceStage\bundled-characters" "$INSTDIR\resources\characters"
    IfFileExists "$INSTDIR\resources\packs" 0 petInstallRollbackPacks
      Rename "$INSTDIR\resources\packs" "$petResourceStage\packs"
  petInstallRollbackPacks:
    IfFileExists "$petResourceStage\bundled-packs" 0 petInstallFail
      Rename "$petResourceStage\bundled-packs" "$INSTDIR\resources\packs"
  petInstallFail:
    !insertmacro petResourceFailure "角色资源未能完整恢复，安装已停止。"
  petInstallDone:
!macroend
