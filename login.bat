@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo === Вход через Госуслуги (ЕСИА) ===
echo Откроется окно браузера. Войдите вручную, профиль сохранится в папке user-data.
node src/index.js --login
set EXIT_CODE=%ERRORLEVEL%
pause
exit /b %EXIT_CODE%
