@echo off
rem  Stops OneSpace starting by itself at login. Doesn't stop it now - use "Stop OneSpace.cmd" for that.
powershell -NoProfile -Command "Remove-Item -ErrorAction SilentlyContinue ([Environment]::GetFolderPath('Startup')+'\OneSpace.lnk')"
echo   Auto-start is OFF. Open OneSpace from the Desktop icon when you want it.
>nul ping -n 4 127.0.0.1
