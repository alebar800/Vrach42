@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo === Запуск панели управления Vrach42Bot ===
where node >nul 2>nul
if errorlevel 1 (
    echo [ОШИБКА] Node.js не найден. Сначала установите Node.js и запустите setup.bat.
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo [ОШИБКА] Зависимости не установлены. Сначала запустите setup.bat.
    pause
    exit /b 1
)

node src/gui.js
set EXIT_CODE=%ERRORLEVEL%
if not "%EXIT_CODE%"=="0" pause
exit /b %EXIT_CODE%
