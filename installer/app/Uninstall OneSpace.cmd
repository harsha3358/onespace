@echo off
rem  Removes OneSpace's shortcuts and stops it. Your files in the "data" folder are KEPT.
call "%~dp0Stop OneSpace.cmd"
powershell -NoProfile -Command "foreach($p in @([Environment]::GetFolderPath('Startup')+'\OneSpace.lnk',[Environment]::GetFolderPath('Desktop')+'\OneSpace.lnk',[Environment]::GetFolderPath('Desktop')+'\OneSpace - connect a phone.lnk',[Environment]::GetFolderPath('Programs')+'\OneSpace.lnk')){Remove-Item -ErrorAction SilentlyContinue $p}"
echo.
echo   OneSpace is removed from startup and the Desktop.
echo   Your files are still in "%~dp0data". To remove OneSpace completely, delete the folder:
echo     %~dp0
pause
