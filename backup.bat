@echo off
rem Incremental encrypted backup. Change the destination to another drive.
cd /d "%~dp0"
python -m onespace_server.backup "D:\OneSpace-Backup" --data data
