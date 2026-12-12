@echo off
rem  Opens OneSpace on this laptop (starts it first if it isn't running).
cd /d "%~dp0"
set "PAGE=http://localhost:8750/"
if /i "%~1"=="phone" set "PAGE=http://localhost:8750/connect"
curl.exe -s -o nul --max-time 2 http://127.0.0.1:8750/
if not errorlevel 1 goto open
set "PYW=pythonw"
if exist "pythonw.txt" set /p PYW=<"pythonw.txt"
start "" "%PYW%" "%~dp0autostart.py"
for /l %%i in (1,1,90) do (
  curl.exe -s -o nul --max-time 1 http://127.0.0.1:8750/
  if not errorlevel 1 goto open
  >nul ping -n 2 127.0.0.1
)
echo OneSpace did not start. Details are in "%~dp0data\server.log".
pause
exit /b 1
:open
if /i "%~1"=="phone" ( start "" "%PAGE%" & exit /b 0 )
start "" msedge --app=%PAGE% --window-size=1280,860 2>nul || start "" "%PAGE%"
exit /b 0
