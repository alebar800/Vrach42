@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo === Безопасный тестовый прогон (DRY-RUN) ===
echo Скрипт проверит заполнение формы и поиск слотов, но НЕ отправит реальную запись.
node src/index.js --dry-run --now
set EXIT_CODE=%ERRORLEVEL%
pause
exit /b %EXIT_CODE%
