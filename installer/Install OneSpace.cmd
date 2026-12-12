@echo off
rem  Double-click to install OneSpace on this laptop. It starts OneSpace, makes it start by itself
rem  at login, adds a Desktop icon, and shows a code to scan with your phone.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0OneSpace\installer\install.ps1" %*
