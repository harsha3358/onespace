@echo off
rem Keeps your synced folders up to date. Sign in once first (see README).
cd /d "%~dp0"
python -m onespace_client run
pause
