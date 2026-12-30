@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo === Запуск Vrach42Bot (с защитой от сна Windows) ===
powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\keep-awake.ps1" %*
set EXIT_CODE=%ERRORLEVEL%
pause
exit /b %EXIT_CODE%
