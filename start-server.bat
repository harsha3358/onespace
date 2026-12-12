@echo off
rem Starts the OneSpace server. This PC: http://localhost:8750   iPhone: https://<this PC's IP>:8751
rem (Easier: double-click "For You\1 - Laptop (Windows)\Start OneSpace (Windows).cmd".)
cd /d "%~dp0"
python serve.py --port 8750 --lan-https
pause
