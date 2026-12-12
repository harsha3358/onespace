@echo off
rem  Makes OneSpace start by itself, with no window, whenever you log in to Windows.
cd /d "%~dp0"
set "PYW=pythonw"
if exist "pythonw.txt" set /p PYW=<"pythonw.txt"
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Startup')+'\OneSpace.lnk'); $s.TargetPath=$env:PYW; $s.Arguments='\"%CD%\autostart.py\"'; $s.WorkingDirectory='%CD%'; $s.IconLocation='%CD%\onespace.ico'; $s.Save()"
start "" "%PYW%" "%CD%\autostart.py"
echo   Auto-start is ON. OneSpace starts by itself whenever you log in.
>nul ping -n 4 127.0.0.1
