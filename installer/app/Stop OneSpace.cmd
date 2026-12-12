@echo off
rem  Stops OneSpace until you open it again (or until your next login, if auto-start is on). Your files are safe.
set "RUNNING="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:"127.0.0.1:8750 .*LISTENING"') do set "RUNNING=%%p"
if defined RUNNING taskkill /pid %RUNNING% /t /f >nul 2>nul
if defined RUNNING (echo OneSpace stopped.) else (echo OneSpace was not running.)
>nul ping -n 3 127.0.0.1
